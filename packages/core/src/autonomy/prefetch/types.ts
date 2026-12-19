/** The signals the predictor ranks on, from strongest to weakest. */
export const SIGNALS = ["explicit", "mention", "pair", "identifier", "directory"] as const

export type Signal = (typeof SIGNALS)[number]

/**
 * Weight of each signal. Scores are additive, so a path that is both mentioned and paired to another mention outranks
 * a path that only carries one strong signal, while a bare explicit mention (the maximum single weight) still beats
 * any combination that does not include one.
 */
export const WEIGHTS: Record<Signal, number> = {
  explicit: 120,
  mention: 90,
  pair: 80,
  identifier: 60,
  directory: 12,
}

/** A scored file the agent is likely to need, with the strongest signal that put it there. */
export interface Candidate {
  readonly path: string
  /** Sum of the weights of every signal that fired, clamped to a non-negative finite number. */
  readonly score: number
  /** Human-readable justification, e.g. ``explicit mention `src/a.ts` `` or `test pair of src/a.ts`. */
  readonly reason: string
  /** Signals that fired, strongest first. */
  readonly signals: readonly Signal[]
}

export interface PredictInput {
  /** The task description the agent received. */
  readonly prompt: string
  /** Candidate file paths, in any order. Duplicates are collapsed. */
  readonly tree: readonly string[]
  /** Maximum number of paths to return. */
  readonly budget: number
}

export interface WarmOptions {
  /** Maximum number of loads in flight at once. Defaults to four. */
  readonly concurrency?: number
}

/** One load that rejected. The error is kept as-is so a caller can decide whether it matters. */
export interface WarmFailure {
  readonly path: string
  readonly error: unknown
}

/**
 * Outcome of a warm pass. Every input appears in exactly one list, and each list keeps the input order so the result is
 * stable regardless of how the loads completed.
 */
export interface WarmResult {
  readonly loaded: readonly string[]
  readonly failed: readonly WarmFailure[]
  /** Paths never attempted: empty or malformed entries, and duplicates of a path already queued. */
  readonly skipped: readonly string[]
}

export interface ScoreReport {
  readonly hits: number
  readonly misses: number
  readonly total: number
  /** `hits / total`, or `0` when nothing was predicted. */
  readonly precision: number
  /** `(hits - misses) / total` in `[-1, 1]`, or `0` when nothing was predicted. */
  readonly utility: number
}