/**
 * Retry, backoff and circuit-breaker policy for flaky model providers and
 * subagent runs.
 *
 * The module is synchronous except for `attempt`, which only needs an injected
 * `sleep` so tests stay deterministic. Delays are "full jitter" per AWS: the
 * capped exponential delay is scaled into `[cap * (1 - jitter), cap]`, keeping
 * retries spread out without ever exceeding the ceiling.
 */

export type BackoffOptions = {
  baseMs?: number
  capMs?: number
  factor?: number
  jitter?: number
  random?: () => number
}

const DEFAULT_BASE_MS = 100
const DEFAULT_CAP_MS = 10_000
const DEFAULT_FACTOR = 2
const DEFAULT_JITTER = 0.5

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * Delay before the given 1-based retry attempt. `attempt = 1` is the wait after
 * the first failure. Supplying `random` makes the result deterministic.
 */
export const backoff = (attempt: number, options: BackoffOptions = {}): number => {
  const baseMs = Math.max(options.baseMs ?? DEFAULT_BASE_MS, 0)
  const capMs = Math.max(options.capMs ?? DEFAULT_CAP_MS, 0)
  const factor = Math.max(options.factor ?? DEFAULT_FACTOR, 1)
  const jitter = clamp(options.jitter ?? DEFAULT_JITTER, 0, 1)
  const random = options.random ?? Math.random
  const step = Math.max(Math.floor(attempt), 1)
  const exponential = Math.min(baseMs * factor ** (step - 1), capMs)
  const spread = exponential * jitter
  const raw = random()
  const sample = Number.isFinite(raw) ? clamp(raw, 0, 1) : 1
  return Math.max(exponential - spread + sample * spread, 0)
}

/** Delays for every retry after `attempts` provider calls, in order. */
export const retryDelays = (attempts: number, options: BackoffOptions = {}): number[] =>
  Array.from({ length: Math.max(Math.floor(attempts), 0) }, (_, index) => backoff(index + 1, options))

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429])

/** HTTP statuses worth another try: 408, 409, 425, 429, and 5xx except 501. */
export const isRetryableStatus = (status: number): boolean => {
  if (RETRYABLE_STATUSES.has(status)) return true
  return status >= 500 && status < 600 && status !== 501
}

const RETRYABLE_CODES = ["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN", "EPIPE", "ENETUNREACH"]

const RETRYABLE_PATTERNS = [
  /socket hang up/i,
  /\boverloaded\b/i,
  /\brate[ _-]?limit(?:ed|ing)?\b/i,
  /\btoo many requests\b/i,
  /\binternal server error\b/i,
  /\bbad gateway\b/i,
  /\bservice unavailable\b/i,
  /\bgateway time-?out\b/i,
  /\btime(?:d)? ?out\b/i,
  /\btemporar(?:y|ily)\b/i,
]

const errorParts = (error: unknown, depth = 0): string[] => {
  if (depth > 4 || error === null || error === undefined) return []
  if (typeof error === "string") return [error]
  if (typeof error === "number" || typeof error === "boolean") return [String(error)]
  if (typeof error !== "object") return []
  const record = error as Record<string, unknown>
  const own = [
    record["name"],
    record["message"],
    record["code"],
    record["status"],
    record["statusCode"],
    record["type"],
  ]
  const parts = own.filter((part): part is string | number => typeof part === "string" || typeof part === "number")
  return [...parts.map(String), ...errorParts(record["cause"], depth + 1)]
}

const statusIn = (text: string) => {
  const matches = text.match(/\b5\d{2}\b/g)
  return matches?.some((match) => isRetryableStatus(Number(match))) ?? false
}

/**
 * Heuristic classification for thrown provider errors: transport resets and
 * timeouts, overload/rate-limit chatter, and embedded 5xx statuses retry.
 */
export const isRetryableError = (error: unknown): boolean => {
  const parts = errorParts(error)
  if (parts.length === 0) return false
  for (const part of parts) {
    if (!/^\d{3}$/.test(part)) continue
    const status = Number(part)
    if (status < 100 || status >= 600) continue
    if (isRetryableStatus(status)) return true
  }
  const text = parts.join(" ")
  const upper = text.toUpperCase()
  if (RETRYABLE_CODES.some((code) => upper.includes(code))) return true
  if (RETRYABLE_PATTERNS.some((pattern) => pattern.test(text))) return true
  return statusIn(text)
}

export type BreakerState = "closed" | "open" | "half-open"

export type BreakerOptions = {
  failureThreshold?: number
  successThreshold?: number
  cooldownMs?: number
  now?: () => number
}

export type BreakerSnapshot = {
  state: BreakerState
  failures: number
  successes: number
  openedAt?: number
}

const DEFAULT_FAILURE_THRESHOLD = 5
const DEFAULT_SUCCESS_THRESHOLD = 2
const DEFAULT_COOLDOWN_MS = 30_000

/**
 * Consecutive-failure circuit breaker. Once `failureThreshold` failures land it
 * opens; after `cooldownMs` it lazily becomes half-open and grants a single
 * probe, closing again after `successThreshold` probe successes.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number
  private readonly successThreshold: number
  private readonly cooldownMs: number
  private readonly clock: () => number
  private current: BreakerState = "closed"
  private failures = 0
  private successes = 0
  private openedAt: number | undefined
  private probing = false

  constructor(options: BreakerOptions = {}) {
    this.failureThreshold = Math.max(Math.floor(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD), 1)
    this.successThreshold = Math.max(Math.floor(options.successThreshold ?? DEFAULT_SUCCESS_THRESHOLD), 1)
    this.cooldownMs = Math.max(options.cooldownMs ?? DEFAULT_COOLDOWN_MS, 0)
    this.clock = options.now ?? Date.now
  }

  private trip = (): void => {
    this.current = "open"
    this.openedAt = this.clock()
    this.successes = 0
    this.probing = false
  }

  private close = (): void => {
    this.current = "closed"
    this.failures = 0
    this.successes = 0
    this.openedAt = undefined
    this.probing = false
  }

  /** Current state, transitioning `open` to `half-open` once cooled down. */
  state(): BreakerState {
    if (this.current !== "open" || this.openedAt === undefined) return this.current
    if (this.clock() - this.openedAt < this.cooldownMs) return this.current
    this.current = "half-open"
    this.successes = 0
    this.probing = false
    return this.current
  }

  /** Whether a call may proceed; half-open grants exactly one probe. */
  allow(): boolean {
    const state = this.state()
    if (state === "open") return false
    if (state === "closed") return true
    if (this.probing) return false
    this.probing = true
    return true
  }

  recordSuccess(): void {
    const state = this.state()
    if (state === "open") return
    this.failures = 0
    if (state === "closed") {
      this.successes = 0
      return
    }
    this.probing = false
    this.successes += 1
    if (this.successes >= this.successThreshold) this.close()
  }

  recordFailure(): void {
    const state = this.state()
    if (state === "open") return
    this.failures += 1
    this.successes = 0
    this.probing = false
    if (state === "half-open") {
      this.trip()
      return
    }
    if (this.failures >= this.failureThreshold) this.trip()
  }

  reset(): void {
    this.close()
  }

  snapshot(): BreakerSnapshot {
    const state = this.state()
    if (this.openedAt === undefined) return { state, failures: this.failures, successes: this.successes }
    return { state, failures: this.failures, successes: this.successes, openedAt: this.openedAt }
  }
}

export type AttemptOutcome<A> =
  | { ok: true; value: A; attempts: number }
  | { ok: false; error: unknown; attempts: number }

type AttemptOptions = {
  attempts?: number
  backoff?: BackoffOptions
  breaker?: CircuitBreaker
  sleep?: (ms: number) => Promise<void>
  shouldRetry?: (error: unknown) => boolean
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const breakerOpen = () => new Error("circuit breaker is open")

/**
 * Run `run` until it succeeds, a non-retryable error appears, attempts run out,
 * or the breaker refuses entry. `run` receives the 1-based provider attempt and
 * breaker rejections never increment that count.
 */
export const attempt = async <A>(
  run: (attempt: number) => Promise<A>,
  options: AttemptOptions = {},
): Promise<AttemptOutcome<A>> => {
  const limit = Math.max(Math.floor(options.attempts ?? 3), 1)
  const breaker = options.breaker
  const sleep = options.sleep ?? defaultSleep
  const shouldRetry = options.shouldRetry ?? isRetryableError
  let attempts = 0
  let lastError: unknown

  while (attempts < limit) {
    if (breaker && !breaker.allow()) return { ok: false, error: lastError ?? breakerOpen(), attempts }
    attempts += 1
    try {
      const value = await run(attempts)
      breaker?.recordSuccess()
      return { ok: true, value, attempts }
    } catch (error) {
      lastError = error
      breaker?.recordFailure()
      if (!shouldRetry(error)) return { ok: false, error, attempts }
      if (attempts >= limit || breaker?.state() === "open") return { ok: false, error, attempts }
      await sleep(backoff(attempts, options.backoff))
    }
  }
  return { ok: false, error: lastError, attempts }
}
