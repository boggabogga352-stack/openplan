/**
 * Token-bucket rate limiting with reservation, refund, and a keyed variant.
 *
 * A limiter answers "may this caller spend N tokens right now, and if not, how long until it can?". Tokens refill
 * continuously at `rate` per second against an injected clock, and the bucket is clamped to `burst`, so a long idle
 * period never banks more than one burst. `rate` is required; `burst` defaults to `max(1, ceil(rate))`. When `now` is
 * omitted the clock is frozen at 0 — deterministic by default, and a real clock is an explicit caller decision.
 *
 * `core` invariant: spendable tokens are never negative and never exceed `burst`, no matter how tryAcquire, reserve and
 * refund are interleaved.
 *
 * `tryAcquire` is the fire-and-forget path and reports the wait instead of sleeping. `reserve` is the two-phase path:
 * it deducts up front and hands back a handle, so a caller that discovers it needed fewer tokens can `refund` the
 * surplus (capped at `burst`). A reservation is single-use; refunding it twice double-counts.
 *
 *     let clock = 0
 *     const limiter = createLimiter({ rate: 2, burst: 4, now: () => clock })
 *     limiter.tryAcquire(4) // { ok: true, remaining: 0 }
 *     limiter.tryAcquire(1) // { ok: false, waitMs: 500, remaining: 0 }
 *     clock += 500
 *     limiter.tryAcquire(1) // { ok: true, remaining: 0 }
 *
 * `createKeyedLimiter` hands out one limiter per key so providers or API keys cannot drain each other. It holds at most
 * `maxKeys` buckets (default 128), evicting the least-recently-used and counting each eviction. `keys` is returned
 * sorted so iteration never depends on insertion order.
 */

const EPSILON = 1e-9

export interface LimiterOptions {
  /** Tokens added per second. Must be finite and greater than zero. */
  rate: number
  /** Bucket ceiling. Defaults to `max(1, ceil(rate))`. */
  burst?: number
  /** Monotonic millisecond clock. Defaults to a frozen clock at 0. */
  now?: () => number
}

export type Acquire = { ok: true; remaining: number } | { ok: false; waitMs: number; remaining: number }

export interface Reservation {
  tokens: number
  at: number
}

export interface LimiterStats {
  granted: number
  denied: number
  refunded: number
}

export interface Limiter {
  tryAcquire(tokens?: number): Acquire
  reserve(tokens: number): Reservation | undefined
  refund(reservation: Reservation): void
  tokens(): number
  capacity(): number
  stats(): LimiterStats
}

export interface KeyedLimiter {
  for(key: string): Limiter
  keys(): readonly string[]
  evictions(): number
}

const clamp = (value: number, ceiling: number) => {
  if (value < 0) return 0
  if (value > ceiling) return ceiling
  return value
}

const assertAmount = (tokens: number, label: string) => {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    throw new RangeError(`${label} must be a finite number >= 0, received ${String(tokens)}`)
  }
}

const resolveOptions = (options: LimiterOptions) => {
  const rate = options.rate
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
    throw new RangeError(`rate must be a finite number > 0, received ${String(rate)}`)
  }
  const burst = options.burst ?? Math.max(1, Math.ceil(rate))
  if (typeof burst !== "number" || !Number.isFinite(burst) || burst < 1) {
    throw new RangeError(`burst must be a finite number >= 1, received ${String(burst)}`)
  }
  const now = options.now ?? (() => 0)
  if (typeof now !== "function") {
    throw new RangeError("now must be a function returning milliseconds")
  }
  return { rate, burst, now }
}

export function createLimiter(options: LimiterOptions): Limiter {
  const { rate, burst, now } = resolveOptions(options)

  let available = burst
  let last = now()
  if (!Number.isFinite(last)) throw new RangeError("now() must return a finite number")

  let granted = 0
  let denied = 0
  let refunded = 0

  // Lazy refill: the bucket only advances when someone looks at it, so idle buckets cost nothing.
  const refill = () => {
    const at = now()
    if (!Number.isFinite(at)) throw new RangeError("now() must return a finite number")
    const elapsed = at - last
    if (elapsed <= 0) return
    available = clamp(available + (elapsed * rate) / 1000, burst)
    last = at
  }

  const tryAcquire = (requested = 1): Acquire => {
    assertAmount(requested, "tokens")
    refill()
    if (requested === 0) return { ok: true, remaining: available }
    if (available + EPSILON >= requested) {
      available = clamp(available - requested, burst)
      granted += 1
      return { ok: true, remaining: available }
    }
    denied += 1
    return { ok: false, waitMs: Math.ceil(((requested - available) * 1000) / rate), remaining: available }
  }

  const reserve = (requested: number): Reservation | undefined => {
    assertAmount(requested, "tokens")
    refill()
    if (available + EPSILON < requested) {
      denied += 1
      return undefined
    }
    available = clamp(available - requested, burst)
    granted += 1
    return { tokens: requested, at: last }
  }

  const refund = (reservation: Reservation): void => {
    if (reservation === null || typeof reservation !== "object") {
      throw new RangeError("reservation must be an object")
    }
    assertAmount(reservation.tokens, "reservation.tokens")
    if (typeof reservation.at !== "number" || !Number.isFinite(reservation.at)) {
      throw new RangeError("reservation.at must be a finite number")
    }
    refill()
    const before = available
    available = clamp(available + reservation.tokens, burst)
    refunded += Math.max(0, available - before)
  }

  return {
    tryAcquire,
    reserve,
    refund,
    tokens: () => {
      refill()
      return available
    },
    capacity: () => burst,
    stats: () => ({ granted, denied, refunded }),
  }
}

export function createKeyedLimiter(options: LimiterOptions & { maxKeys?: number }): KeyedLimiter {
  const maxKeys = options.maxKeys ?? 128
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new RangeError(`maxKeys must be an integer >= 1, received ${String(maxKeys)}`)
  }
  const shared: LimiterOptions = { rate: options.rate, burst: options.burst, now: options.now }

  // Map insertion order doubles as recency order: the first entry is always the least recently used.
  const buckets = new Map<string, Limiter>()
  let evictions = 0

  const forKey = (key: string): Limiter => {
    if (typeof key !== "string") throw new RangeError("key must be a string")
    const existing = buckets.get(key)
    if (existing !== undefined) {
      buckets.delete(key)
      buckets.set(key, existing)
      return existing
    }
    if (buckets.size >= maxKeys) {
      const oldest = buckets.keys().next()
      if (!oldest.done) {
        buckets.delete(oldest.value)
        evictions += 1
      }
    }
    const limiter = createLimiter(shared)
    buckets.set(key, limiter)
    return limiter
  }

  return {
    for: forKey,
    keys: () => Object.freeze([...buckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))),
    evictions: () => evictions,
  }
}
