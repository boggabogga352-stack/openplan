/** The criteria the default rubric scores. A rubric may reweight or reorder them but cannot invent new ones. */
export type CriterionID = "specificity" | "completeness" | "actionability" | "correctness-signals" | "concision"

/** One scoring dimension, its relative weight, and what a human should read it as. */
export interface Criterion {
  readonly id: CriterionID
  readonly weight: number
  readonly description: string
}

/** The outcome for one criterion, with the evidence behind the number. */
export interface CriterionScore {
  readonly id: CriterionID
  readonly weight: number
  readonly score: number
  readonly reason: string
}

/** What a caller should do with a candidate output. Thresholds are exported as `ACCEPT_AT` and `REVISE_AT`. */
export type Verdict = "accept" | "revise" | "reject"

/** Caller overrides: a replacement rubric and the task the output is meant to answer. */
export interface ScoreOptions {
  readonly rubric?: readonly Criterion[]
  readonly task?: string
}

/** A complete self-check result for one candidate output. */
export interface Score {
  readonly scores: readonly CriterionScore[]
  readonly total: number
  readonly verdict: Verdict
  readonly improvements: readonly string[]
}
