/** One piece of context a caller wants compressed. `kind` is an open string; a few kinds carry decision weight. */
export interface Item {
  readonly id: string
  readonly text: string
  readonly kind: string
}

export interface CompressOptions {
  /** The hard cap on the summed UTF-8 bytes of the kept items. */
  readonly budgetBytes: number
  /** The 3-gram Jaccard similarity at or above which two same-kind items merge. Defaults to 0.6. */
  readonly mergeThreshold?: number
  /** How many identical lines make an `xN` collapse. Defaults to 2. */
  readonly minRepeat?: number
}

/** A kept item after boilerplate stripping, duplicate merging and (when over budget) sentence extraction. */
export interface CompressedItem {
  readonly id: string
  readonly kind: string
  readonly text: string
  readonly bytes: number
  /** Every input id that contributed to this item: its own id plus the ids merged into it. */
  readonly sources: readonly string[]
}

export const Actions = ["kept", "stripped", "merged", "shortened", "dropped"] as const

export type Action = (typeof Actions)[number]

/** Why one input id ended up the way it did. Absorbed duplicates report `merged` with `mergedInto` set. */
export interface Explanation {
  readonly id: string
  readonly action: Action
  readonly reason: string
  readonly bytesBefore: number
  readonly bytesAfter: number
  readonly mergedInto: string | null
  readonly sources: readonly string[]
}

export interface Report {
  readonly budgetBytes: number
  readonly inputBytes: number
  readonly outputBytes: number
  readonly savedBytes: number
  readonly input: number
  readonly kept: number
  readonly merged: number
  readonly dropped: number
  readonly shortened: number
  readonly stripped: number
}

export interface Compression {
  readonly items: readonly CompressedItem[]
  /** Every input id that does not appear in `items`, whether merged into a survivor or dropped outright. */
  readonly dropped: readonly string[]
  readonly report: Report
  readonly explain: () => readonly Explanation[]
}

export type CompressErrorReason =
  | "invalid-budget"
  | "invalid-threshold"
  | "invalid-repeat"
  | "invalid-item"
  | "invalid-id"
  | "duplicate-id"
  | "invalid-text"
  | "invalid-kind"

export class CompressError extends Error {
  readonly _tag = "CompressError"
  readonly reason: CompressErrorReason

  constructor(reason: CompressErrorReason, message: string) {
    super(message)
    this.name = "CompressError"
    this.reason = reason
  }
}
