/**
 * Retry policy: exponential backoff, deterministic jitter, error classification, deadline budget.
 *
 * Each attempt `n` (1-based) has a raw backoff, which is then scaled by jitter:
 *
 *     raw(n)   = min(maxMs, baseMs × factor^(n - 1))
 *     delay(n) = round(raw(n) × (1 + jitter × (2u - 1)))   with u ~ mulberry32(seed)
 *
 * The PRNG lives inside the policy, so successive `delay` calls on one policy differ but a fresh policy built with
 * the same seed replays the exact same sequence. No clock or global randomness is read: the caller supplies
 * `elapsedMs`, so `decide` stays deterministic.
 *
 *     const policy = createRetry({ attempts: 3, deadline: 2_000 })
 *     const first = policy.decide({ attempt: 1, error: 503, elapsedMs: 10 }) // retry after ~200ms
 *     const last = policy.decide({ attempt: 3, elapsedMs: 10 })               // fail: exhausted
 */

export interface RetryOptions {
  attempts?: number
  baseMs?: number
  maxMs?: number
  factor?: number
  jitter?: number
  seed?: number
  deadline?: number
}

export type Decision =
  | { kind: "retry"; attempt: number; delayMs: number; reason: string }
  | { kind: "fail"; attempt: number; reason: "exhausted" | "not-retryable" | "deadline"; detail: string }

export interface RetryPolicy {
  decide(input: { attempt: number; error?: unknown; elapsedMs?: number }): Decision
  delay(attempt: number): number
  attemptLimit(): number
}

export interface Classification {
  retryable: boolean
  reason: string
}

const DEFAULTS = {
  attempts: 3,
  baseMs: 200,
  maxMs: 10_000,
  factor: 2,
  jitter: 0.2,
  seed: 1,
} as const

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])
const FATAL_STATUS = new Set([400, 401, 403, 404, 422])
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
])

const invalid = (detail: string): TypeError => new TypeError(`createRetry: ${detail}`)

function check(name: string, value: number, ok: (value: number) => boolean, expected: string): void {
  if (!Number.isFinite(value) || !ok(value)) throw invalid(`${name} must be a finite ${expected}, received ${value}`)
}

/** mulberry32: tiny 32-bit PRNG, so jitter is reproducible from a seed alone. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === "string") return error
  if (typeof error === "object" && error !== null) {
    const candidate = (error as { code?: unknown }).code
    if (typeof candidate === "string") return candidate
    if (typeof candidate === "number") return String(candidate)
  }
  return undefined
}

function nameOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as { name?: unknown }).name as string | undefined : undefined
}

/**
 * Says whether an error deserves another attempt. HTTP 429/5xx and transient socket codes are retryable, while
 * `AbortError` and 4xx client errors are not; anything unrecognised is retried once more rather than dropped.
 */
export function classify(error: unknown): Classification {
  if (typeof error === "number") {
    if (RETRYABLE_STATUS.has(error)) return { retryable: true, reason: `http-${error}` }
    if (FATAL_STATUS.has(error)) return { retryable: false, reason: `http-${error}` }
    return { retryable: true, reason: `http-unknown-${error}` }
  }

  if (nameOf(error) === "AbortError") return { retryable: false, reason: "abort" }

  const code = codeOf(error)
  if (code !== undefined) {
    if (RETRYABLE_CODES.has(code)) return { retryable: true, reason: `code-${code}` }
    const status = Number(code)
    if (Number.isInteger(status) && RETRYABLE_STATUS.has(status)) return { retryable: true, reason: `http-${status}` }
    if (Number.isInteger(status) && FATAL_STATUS.has(status)) return { retryable: false, reason: `http-${status}` }
  }

  if (error === undefined) return { retryable: true, reason: "unknown" }
  return { retryable: true, reason: code === undefined ? "unknown" : `code-${code}` }
}

/**
 * Builds a retry policy. Defaults: `attempts` 3, `baseMs` 200, `maxMs` 10_000, `factor` 2, `jitter` 0.2, `seed` 1,
 * `deadline` unlimited. Invalid numbers throw `TypeError`; they are programmer error, not a retry outcome.
 */
export function createRetry(options: RetryOptions = {}): RetryPolicy {
  const attempts = options.attempts ?? DEFAULTS.attempts
  const baseMs = options.baseMs ?? DEFAULTS.baseMs
  const maxMs = options.maxMs ?? DEFAULTS.maxMs
  const factor = options.factor ?? DEFAULTS.factor
  const jitter = options.jitter ?? DEFAULTS.jitter
  const seed = options.seed ?? DEFAULTS.seed
  const deadline = options.deadline

  check("attempts", attempts, (value) => Number.isInteger(value) && value >= 1, "integer >= 1")
  check("baseMs", baseMs, (value) => value >= 0, "number >= 0")
  check("maxMs", maxMs, (value) => value >= 0, "number >= 0")
  check("factor", factor, (value) => value >= 1, "number >= 1")
  check("jitter", jitter, (value) => value >= 0 && value < 1, "number in [0, 1)")
  check("seed", seed, () => true, "number")
  if (deadline !== undefined) check("deadline", deadline, (value) => value >= 0, "number >= 0")

  const random = mulberry32(seed)

  const raw = (attempt: number): number => Math.min(maxMs, baseMs * factor ** (Math.max(1, attempt) - 1))

  const delay = (attempt: number): number => {
    if (!Number.isFinite(attempt)) throw invalid(`attempt must be finite, received ${attempt}`)
    const floor = Math.floor(attempt)
    const span = raw(floor) * jitter
    const low = raw(floor) - span
    const high = raw(floor) + span
    const scaled = low + 2 * span * random()
    return Math.max(0, Math.min(Math.ceil(high), Math.max(Math.floor(low), Math.round(scaled))))
  }

  const decide = (input: { attempt: number; error?: unknown; elapsedMs?: number }): Decision => {
    const attempt = Math.max(1, Math.floor(input.attempt))
    const elapsedMs = input.elapsedMs ?? 0

    if (deadline !== undefined && elapsedMs >= deadline) {
      return {
        kind: "fail",
        attempt,
        reason: "deadline",
        detail: `elapsed ${elapsedMs}ms reached deadline ${deadline}ms`,
      }
    }

    const verdict = classify(input.error)
    if (!verdict.retryable) {
      return { kind: "fail", attempt, reason: "not-retryable", detail: verdict.reason }
    }

    if (attempt >= attempts) {
      return { kind: "fail", attempt, reason: "exhausted", detail: `${attempt} of ${attempts} attempts used` }
    }

    return { kind: "retry", attempt, delayMs: delay(attempt), reason: verdict.reason }
  }

  return {
    decide,
    delay,
    attemptLimit: () => attempts,
  }
}
