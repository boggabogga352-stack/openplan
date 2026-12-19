/**
 * A circuit breaker for provider calls, driven entirely by the caller's clock.
 *
 * The breaker answers one question — "may this call go out right now?" — and keeps a three-state machine:
 *
 *   closed     admits every call; the last `windowSize` outcomes are remembered and the caller reports each result.
 *   open       admits nothing; `allow()` reports how long the caller must wait before the next probe.
 *   half-open  admits exactly one trial call at a time; a run of `successThreshold` consecutive successes closes the
 *              breaker, a single failure re-opens it.
 *
 * The invariant is monotonicity of information: outcomes only ever enter through `success()` / `failure()` after a
 * granted permit, and every state change is a pure function of those outcomes plus `now()`. There are no timers, no
 * wall clock reads and no ambient state, so a scripted outcome sequence replays to an identical snapshot.
 *
 * Retry delay is `openMs - (now() - openedAt)`, clamped at zero, so it shrinks as the fake clock advances:
 *
 *     const breaker = createBreaker({ failureThreshold: 2, openMs: 1_000, now: () => clock })
 *     breaker.allow()                 // { ok: true, state: "closed" }
 *     breaker.failure("timeout")
 *     breaker.failure("timeout")      // window now holds 2 failures → open, openedAt = clock
 *     breaker.allow()                 // { ok: false, retryAfterMs: 1_000, state: "open" }
 */
export type State = "closed" | "open" | "half-open"

export interface BreakerOptions {
  /** Failures inside the window that open the breaker. Default 5. */
  failureThreshold?: number
  /** Consecutive half-open successes that close the breaker. Default 2. */
  successThreshold?: number
  /** Time the breaker stays open before half-open probing. Default 30_000. */
  openMs?: number
  /** Number of most recent closed-state outcomes that count toward the threshold. Default 20. */
  windowSize?: number
  /** Clock used for every transition and retry delay. Default a constant 0, so nothing elapses on its own. */
  now?: () => number
}

export type Permit = { ok: true; state: State } | { ok: false; retryAfterMs: number; state: "open" }

export interface Snapshot {
  state: State
  /** Failures currently counted inside the window. */
  failures: number
  /** Consecutive successes since the last failure. */
  successes: number
  /** Number of times the breaker has opened, including re-openings from half-open. */
  trips: number
  /** Start of the current open episode, cleared when the breaker closes or resets. */
  openedAt: number | undefined
  window: readonly ("ok" | "fail")[]
}

export interface Breaker {
  allow(): Permit
  success(): void
  failure(reason?: string): void
  state(): State
  snapshot(): Snapshot
  reset(): void
  lastReason(): string | undefined
}

export const DEFAULT_FAILURE_THRESHOLD = 5
export const DEFAULT_SUCCESS_THRESHOLD = 2
export const DEFAULT_OPEN_MS = 30_000
export const DEFAULT_WINDOW_SIZE = 20

type Outcome = "ok" | "fail"

const positiveInt = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be an integer >= 1, received ${value}`)
  }
  return value
}

const nonNegative = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0, received ${value}`)
  }
  return value
}

/**
 * Creates a breaker. Every numeric option has a default, so `createBreaker()` yields a closed breaker that opens after
 * five failures among the last twenty outcomes and probes again thirty seconds later on the supplied clock.
 */
export function createBreaker(options: BreakerOptions = {}): Breaker {
  const failureThreshold = positiveInt(options.failureThreshold, DEFAULT_FAILURE_THRESHOLD, "failureThreshold")
  const successThreshold = positiveInt(options.successThreshold, DEFAULT_SUCCESS_THRESHOLD, "successThreshold")
  const windowSize = positiveInt(options.windowSize, DEFAULT_WINDOW_SIZE, "windowSize")
  const openMs = nonNegative(options.openMs, DEFAULT_OPEN_MS, "openMs")
  const now = options.now ?? (() => 0)

  let state: State = "closed"
  let window: Outcome[] = []
  let successes = 0
  let trips = 0
  let openedAt: number | undefined
  let reason: string | undefined
  let trial = false

  const failureCount = (): number => {
    let count = 0
    for (const outcome of window) if (outcome === "fail") count += 1
    return count
  }

  const record = (outcome: Outcome): void => {
    window.push(outcome)
    if (window.length > windowSize) window.splice(0, window.length - windowSize)
  }

  // The window survives a trip so a snapshot can explain it, but closing starts a clean slate.
  const open = (): void => {
    state = "open"
    openedAt = now()
    trips += 1
    successes = 0
    trial = false
  }

  const close = (): void => {
    state = "closed"
    openedAt = undefined
    successes = 0
    window = []
    trial = false
  }

  const allow = (): Permit => {
    switch (state) {
      case "closed":
        return { ok: true, state }
      case "open": {
        const opened = openedAt ?? now()
        const elapsed = now() - opened
        if (elapsed >= openMs) {
          state = "half-open"
          successes = 0
          trial = true
          return { ok: true, state }
        }
        return { ok: false, retryAfterMs: Math.max(0, openMs - elapsed), state: "open" }
      }
      case "half-open": {
        // A zero retry delay means "the in-flight trial decides", not "call now".
        if (trial) return { ok: false, retryAfterMs: 0, state: "open" }
        trial = true
        return { ok: true, state }
      }
      default: {
        const exhaustive: never = state
        return exhaustive
      }
    }
  }

  const success = (): void => {
    if (state === "open") return
    trial = false
    successes += 1
    if (state === "closed") {
      record("ok")
      return
    }
    if (successes >= successThreshold) close()
  }

  const failure = (failedReason?: string): void => {
    if (state === "open") return
    reason = failedReason
    trial = false
    successes = 0
    if (state === "half-open") {
      open()
      return
    }
    record("fail")
    if (failureCount() >= failureThreshold) open()
  }

  const reset = (): void => {
    state = "closed"
    window = []
    successes = 0
    trips = 0
    openedAt = undefined
    reason = undefined
    trial = false
  }

  return {
    allow,
    success,
    failure,
    state: () => state,
    snapshot: () => ({
      state,
      failures: failureCount(),
      successes,
      trips,
      openedAt,
      window: [...window],
    }),
    reset,
    lastReason: () => reason,
  }
}
