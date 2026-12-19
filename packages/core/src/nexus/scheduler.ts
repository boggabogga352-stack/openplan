/**
 * Adaptive parallelism and rate limiting for the Nexus orchestrator.
 *
 * Subagent fan-out is limited by an AIMD concurrency window that only grows while
 * responses arrive inside the latency target, and by per-key token buckets that
 * smooth bursty calls to a provider. All time is injected so behavior stays
 * deterministic in tests; `Date.now()` is only ever a default argument.
 *
 * Everything is synchronous, dependency free, and never touches Effect services.
 */

export type SchedulerOptions = {
  min?: number
  max?: number
  initial?: number
  latencyTargetMs?: number
  onCongestion?: (limit: number) => void
}

export type BucketOptions = { capacity: number; refillPerSecond: number }

const DEFAULT_MIN = 1
const DEFAULT_MAX = 16
const DEFAULT_LATENCY_TARGET_MS = 20_000
const DEFAULT_JITTER_RATIO = 0.5
const EWMA_ALPHA = 0.3
const FAILURE_DECREASE = 0.5
const TIMEOUT_DECREASE = 0.7
const TOKEN_EPSILON = 1e-9
const MS_EPSILON = 1e-9

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

const finite = (value: number | undefined) => value !== undefined && Number.isFinite(value)

const positiveInt = (value: number | undefined, fallback: number) =>
  finite(value) ? Math.max(1, Math.trunc(value as number)) : fallback

const nonNegative = (value: number | undefined, fallback: number) =>
  finite(value) ? Math.max(0, value as number) : fallback

export class AdaptiveConcurrency {
  min: number
  max: number
  initial: number
  latencyTargetMs: number
  onCongestion: ((limit: number) => void) | undefined

  currentLimit: number
  active: number
  latencyEwmaMs: number
  successes: number
  failures: number
  timeouts: number

  constructor(options: SchedulerOptions = {}) {
    const min = positiveInt(options.min, DEFAULT_MIN)
    const max = Math.max(min, positiveInt(options.max, DEFAULT_MAX))
    this.min = min
    this.max = max
    this.initial = finite(options.initial) ? clamp(Math.trunc(options.initial as number), min, max) : min
    this.latencyTargetMs = positiveInt(options.latencyTargetMs, DEFAULT_LATENCY_TARGET_MS)
    this.onCongestion = options.onCongestion
    this.currentLimit = this.initial
    this.active = 0
    this.latencyEwmaMs = 0
    this.successes = 0
    this.failures = 0
    this.timeouts = 0
  }

  limit(): number {
    return this.currentLimit
  }

  inFlight(): number {
    return this.active
  }

  /** Reserve a slot, or refuse when the window is already full. */
  onStart(): boolean {
    if (this.active >= this.currentLimit) return false
    this.active += 1
    return true
  }

  /** Release a slot. Extra settles are ignored instead of driving the count negative. */
  onSettle(): void {
    this.active = Math.max(0, this.active - 1)
  }

  /**
   * Record a fast response: the window grows by one, capped at `max`. Slow responses
   * still update the EWMA so callers can observe degradation without widening it.
   */
  onSuccess(latencyMs: number): void {
    const sample = nonNegative(latencyMs, 0)
    const first = this.successes === 0
    this.successes += 1
    this.latencyEwmaMs = first ? sample : EWMA_ALPHA * sample + (1 - EWMA_ALPHA) * this.latencyEwmaMs
    if (sample > this.latencyTargetMs) return
    this.currentLimit = Math.min(this.max, this.currentLimit + 1)
  }

  /** Halve the window on a failed request, never below `min`. */
  onFailure(): void {
    this.failures += 1
    this.decrease(Math.ceil(this.currentLimit * FAILURE_DECREASE))
  }

  /** Cut harder than a failure: a timeout usually means the provider is saturated. */
  onTimeout(): void {
    this.timeouts += 1
    this.decrease(Math.ceil(this.currentLimit * TIMEOUT_DECREASE))
  }

  decrease(step: number): void {
    const next = Math.min(this.max, Math.max(this.min, this.currentLimit - step))
    if (next === this.currentLimit) return
    this.currentLimit = next
    this.onCongestion?.(next)
  }

  snapshot() {
    return {
      limit: this.currentLimit,
      inFlight: this.active,
      latencyEwmaMs: this.latencyEwmaMs,
      successes: this.successes,
      failures: this.failures,
      timeouts: this.timeouts,
    }
  }

  reset(): void {
    this.currentLimit = this.initial
    this.active = 0
    this.latencyEwmaMs = 0
    this.successes = 0
    this.failures = 0
    this.timeouts = 0
  }
}

export class TokenBucket {
  capacity: number
  refillPerSecond: number
  tokens: number
  lastRefill: number

  constructor(options: BucketOptions, now: number = Date.now()) {
    this.capacity = nonNegative(options.capacity, 0)
    this.refillPerSecond = nonNegative(options.refillPerSecond, 0)
    this.tokens = this.capacity
    this.lastRefill = Number.isFinite(now) ? now : Date.now()
  }

  /** Refill up to capacity. Out-of-order timestamps are ignored, never rewound. */
  refill(now: number = Date.now()): void {
    if (!Number.isFinite(now)) return
    if (now <= this.lastRefill) return
    const elapsedMs = now - this.lastRefill
    this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSecond)
    this.lastRefill = now
  }

  available(now: number = Date.now()): number {
    this.refill(now)
    return this.tokens
  }

  tryTake(cost = 1, now: number = Date.now()): boolean {
    this.refill(now)
    const wanted = nonNegative(cost, 0)
    if (wanted === 0) return true
    if (this.tokens + TOKEN_EPSILON < wanted) return false
    this.tokens = Math.max(0, this.tokens - wanted)
    return true
  }

  /** Milliseconds until `cost` tokens exist; `0` when they already do. */
  waitMs(cost = 1, now: number = Date.now()): number {
    this.refill(now)
    const wanted = nonNegative(cost, 0)
    const deficit = wanted - this.tokens
    if (deficit <= TOKEN_EPSILON) return 0
    if (this.refillPerSecond <= 0) return Number.POSITIVE_INFINITY
    return Math.ceil((deficit / this.refillPerSecond) * 1000 - MS_EPSILON)
  }
}

export class RateLimiter {
  capacity: number
  refillPerSecond: number
  buckets: Map<string, TokenBucket>

  constructor(options: BucketOptions) {
    this.capacity = nonNegative(options.capacity, 0)
    this.refillPerSecond = nonNegative(options.refillPerSecond, 0)
    this.buckets = new Map()
  }

  bucket(key: string, now: number): TokenBucket {
    const existing = this.buckets.get(key)
    if (existing !== undefined) return existing
    const created = new TokenBucket({ capacity: this.capacity, refillPerSecond: this.refillPerSecond }, now)
    this.buckets.set(key, created)
    return created
  }

  tryAcquire(key: string, cost = 1, now: number = Date.now()): boolean {
    return this.bucket(key, now).tryTake(cost, now)
  }

  waitMs(key: string, cost = 1, now: number = Date.now()): number {
    return this.bucket(key, now).waitMs(cost, now)
  }

  keys(): string[] {
    return [...this.buckets.keys()]
  }
}

/** Symmetric jitter: returns a delay in `[delayMs * (1 - ratio), delayMs * (1 + ratio)]`. */
export const jitter = (delayMs: number, ratio = DEFAULT_JITTER_RATIO, random: () => number = Math.random) => {
  const base = nonNegative(delayMs, 0)
  const spread = base * clamp(nonNegative(ratio, 0), 0, 1)
  if (spread === 0) return base
  const sample = clamp(random(), 0, 1)
  return Math.max(0, base - spread + sample * spread * 2)
}
