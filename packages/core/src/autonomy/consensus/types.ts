/** One answer offered to consensus, with optional evidence a caller already measured. */
export interface Candidate {
  readonly id: string
  readonly text: string
  /** Intrinsic quality, 0..1 by convention. Falls back to the rubric score of `text` when omitted. */
  readonly score?: number
  /** Support behind this answer. Defaults to one; copies of the same text never add up (see `distinctVotes`). */
  readonly votes?: number
  /** This candidate's own ordering of candidate ids; one Borda ballot per distinct ranking. */
  readonly ranking?: readonly string[]
}

/** How support is aggregated across clustered answers. */
export type Strategy = "highest-score" | "majority-vote" | "borda-count" | "unanimous-or-none"

/** A term list that turns text into a number when no explicit score is supplied. */
export interface Criterion {
  readonly id: string
  readonly weight: number
  /** Each term found in the text earns a share of the criterion's weight. */
  readonly terms: readonly string[]
}

export type Rubric = readonly Criterion[]

/** Relative weight of the two halves of `confidence`. Both default to one, so each contributes half. */
export interface Weights {
  readonly margin?: number
  readonly agreement?: number
}

export interface Options {
  readonly rubric?: Rubric
  readonly weights?: Weights
}

/** No candidates were supplied, so there is nothing to select. */
export type EmptyInput = { readonly _tag: "EmptyInput" }

/** Two candidates share an id, which makes their votes impossible to attribute. */
export type DuplicateId = { readonly _tag: "DuplicateId"; readonly id: string }

/** A score, vote count or rubric weight was not a usable number. */
export type InvalidNumber = {
  readonly _tag: "InvalidNumber"
  readonly id: string
  readonly field: "score" | "votes" | "weight"
}

/** The strategy name was not one of `Strategies`; only reachable from untyped JavaScript callers. */
export type UnknownStrategy = { readonly _tag: "UnknownStrategy"; readonly strategy: string }

export type ConsensusError = EmptyInput | DuplicateId | InvalidNumber | UnknownStrategy

export type Outcome<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly errors: readonly ConsensusError[] }

/** One clustered answer. `id` and `text` come from the strongest member of the cluster. */
export interface Choice {
  readonly id: string
  readonly text: string
  /** Every candidate id the cluster merged, sorted. */
  readonly members: readonly string[]
  /** Best member score; duplicate copies cannot raise it. */
  readonly score: number
  /** Votes over distinct texts, so recopying one answer does not add support. */
  readonly votes: number
  readonly support: number
  /** `support` as a share of all support, 0 when no support exists. */
  readonly share: number
}

export interface Pick {
  readonly strategy: Strategy
  /** `undefined` only when `unanimous-or-none` sees disagreement. */
  readonly winner: Choice | undefined
  /** Choices from strongest to weakest; ties are ordered by id. */
  readonly ranking: readonly Choice[]
  /** The top support is shared, or unanimity failed, so the strategy did not decide a winner. */
  readonly tie: boolean
  /** Ids of the choices sharing the top support, sorted; every representative when unanimity failed. */
  readonly tied: readonly string[]
  readonly confidence: number
  /** Relative gap between the top two supports, 1 when there is a single cluster. */
  readonly margin: number
  /** Share of all support held by the top choice. */
  readonly agreement: number
}