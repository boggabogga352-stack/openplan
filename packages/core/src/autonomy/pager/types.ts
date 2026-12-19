/** The kinds of context an agent accumulates while working. */
export const Kinds = ["fact", "file", "decision", "observation"] as const

export type Kind = (typeof Kinds)[number]

/** Tiers from richest to cheapest. */
export const Tiers = ["hot", "warm", "cold"] as const

export type Tier = (typeof Tiers)[number]

/** One item of agent context. `ts` is a millisecond timestamp and `importance` is clamped to `[0, 1]`. */
export interface Item {
  readonly id: string
  readonly text: string
  readonly kind: Kind
  readonly importance: number
  readonly ts: number
}

export interface PagerOptions {
  /** Hard ceiling on the bytes of a rendered context. */
  readonly budgetBytes: number
  /** Recency half-life in milliseconds. Defaults to one hour. */
  readonly halfLifeMs?: number
  /** Characters kept from each end of a warm item. Defaults to 80. */
  readonly warmChars?: number
  /** Characters kept in a cold item's one-line summary. Defaults to 96. */
  readonly coldChars?: number
}

/** What a tier currently retains for an item. */
export interface PagerEntry {
  readonly id: string
  readonly kind: Kind
  readonly importance: number
  readonly ts: number
  readonly tier: Tier
  readonly accesses: number
  /** Full text in `hot`, head/tail excerpt in `warm`, one-line summary in `cold`. */
  readonly text: string
  /** Retention score at the time of the call: importance × recency decay × access frequency. */
  readonly score: number
}

/** One retrieval result. `match` is relevance, `score` is the retention score after promotion. */
export interface Hit {
  readonly id: string
  readonly kind: Kind
  readonly tier: Tier
  readonly match: number
  readonly score: number
  readonly text: string
}

export interface RenderedItem {
  readonly id: string
  readonly tier: Tier
  readonly bytes: number
}

export interface Render {
  readonly text: string
  readonly bytes: number
  readonly budgetBytes: number
  readonly items: readonly RenderedItem[]
  /** Items that did not fit, each marked `[omitted: id]` unless the budget could not even hold the marker. */
  readonly omitted: readonly string[]
  /** Omission markers dropped because nothing else fit. Always `0` outside pathological budgets. */
  readonly droppedMarkers: number
}

export interface PagerStats {
  readonly budgetBytes: number
  readonly items: number
  readonly hot: number
  readonly warm: number
  readonly cold: number
  readonly renderedBytes: number
  readonly omitted: number
  readonly utilization: number
}

export interface Pager {
  add(item: Item): PagerEntry
  get(id: string): PagerEntry | undefined
  query(text: string, k?: number): readonly Hit[]
  compact(): void
  render(): Render
  stats(): PagerStats
}
