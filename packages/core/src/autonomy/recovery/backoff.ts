/** Delay before the first retry, in milliseconds. */
export const BASE_DELAY_MS = 500

/** Per-gap cap for normal retries. */
export const MAX_DELAY_MS = 30_000

/** Absolute cap, even if a caller passes a larger `maxDelayMs`. */
export const HARD_MAX_DELAY_MS = 5 * 60_000

export interface BackoffOptions {
  /** The attempt that just failed, 1-based. */
  readonly attempt: number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  /** Jitter source in `[0, 1)`. Injected so callers (and tests) can be deterministic. */
  readonly random?: () => number
}

const finite = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, value) : fallback

/**
 * Exponential backoff with equal jitter: the raw gap doubles per attempt, is capped at
 * `maxDelayMs`, then is sent through `[raw/2, raw]`. Callers can bound and reproduce it.
 */
export function backoff(options: BackoffOptions): number {
  const attempt = Number.isFinite(options.attempt) ? Math.min(Math.max(1, Math.trunc(options.attempt)), 32) : 1
  const base = finite(options.baseDelayMs, BASE_DELAY_MS)
  const max = finite(options.maxDelayMs, MAX_DELAY_MS)
  const cap = Math.min(max, HARD_MAX_DELAY_MS)
  const raw = Math.min(cap, base * 2 ** (attempt - 1))
  const random = options.random ?? Math.random
  const sample = Math.min(1, Math.max(0, random()))
  const jittered = raw / 2 + sample * (raw / 2)
  return Math.min(cap, Math.round(jittered))
}