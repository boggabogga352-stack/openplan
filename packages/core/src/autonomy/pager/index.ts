/**
 * A layered context pager: hot / warm / cold memory under a byte budget.
 *
 * Every item has an importance in `[0, 1]`, a timestamp and an access count. Its retention score is
 *
 *     score = clamp01(importance) × 0.5^(age / halfLife) × (1 + ln(1 + accesses))
 *
 * where `age` is measured against the newest timestamp the pager holds, so scoring never reads the wall clock and the
 * same items always rank the same way. `get` and `query` increment the access count; `query` additionally promotes each
 * hit one tier (cold → warm → hot).
 *
 * Tiers trade fidelity for bytes: `hot` keeps the full text, `warm` the first and last `warmChars` characters, `cold` a
 * one-line summary plus the id. `compact()` demotes the lowest-scoring non-cold item until the whole context fits, and
 * `render()` always stays inside the budget, replacing items that do not fit with `[omitted: id]` markers and reporting
 * the total byte count in the final line. No operation except `get`, `query` and `compact` changes state, and rendering
 * never mutates it.
 */
import { clamp01, DEFAULT_HALF_LIFE_MS, retainScore } from "./score.js"
import { byteLength, excerpt, keywords, summary, trigrams } from "./text.js"
import {
  Kinds,
  Tiers,
  type Hit,
  type Item,
  type Kind,
  type Pager,
  type PagerEntry,
  type PagerOptions,
  type PagerStats,
  type Render,
  type RenderedItem,
  type Tier,
} from "./types.js"

export type PagerErrorReason =
  | "invalid-budget"
  | "invalid-id"
  | "invalid-text"
  | "invalid-kind"
  | "invalid-importance"
  | "invalid-ts"
  | "invalid-option"

export class PagerError extends Error {
  readonly _tag = "PagerError"
  readonly reason: PagerErrorReason

  constructor(reason: PagerErrorReason, message: string) {
    super(message)
    this.name = "PagerError"
    this.reason = reason
  }
}

export const DEFAULT_WARM_CHARS = 80
export const DEFAULT_COLD_CHARS = 96
export const DEFAULT_QUERY_LIMIT = 5

interface Stored {
  id: string
  text: string
  kind: Kind
  importance: number
  ts: number
  tier: Tier
  accesses: number
}

const numericOption = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PagerError("invalid-option", `Pager option "${name}" must be a non-negative finite number`)
  }
  return value
}

const validateItem = (item: Item): Stored => {
  if (typeof item?.id !== "string" || item.id.trim() === "") {
    throw new PagerError("invalid-id", "Pager items need a non-empty id")
  }
  if (typeof item.text !== "string") throw new PagerError("invalid-text", `Item "${item.id}" needs string text`)
  if (!Kinds.includes(item.kind)) throw new PagerError("invalid-kind", `Item "${item.id}" has an unknown kind`)
  if (typeof item.importance !== "number" || !Number.isFinite(item.importance)) {
    throw new PagerError("invalid-importance", `Item "${item.id}" needs a finite importance`)
  }
  if (typeof item.ts !== "number" || !Number.isFinite(item.ts)) {
    throw new PagerError("invalid-ts", `Item "${item.id}" needs a finite timestamp`)
  }
  return {
    id: item.id,
    text: item.text,
    kind: item.kind,
    importance: clamp01(item.importance),
    ts: item.ts,
    tier: "hot",
    accesses: 0,
  }
}

const demote = (tier: Tier): Tier => (tier === "hot" ? "warm" : "cold")

const promote = (tier: Tier): Tier => (tier === "cold" ? "warm" : "hot")

const compareIds = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export function makePager(options: PagerOptions): Pager {
  const rawBudget = options?.budgetBytes
  if (typeof rawBudget !== "number" || !Number.isFinite(rawBudget) || rawBudget < 0) {
    throw new PagerError("invalid-budget", "Pager budgetBytes must be a non-negative finite number")
  }
  const budget = Math.floor(rawBudget)
  const halfLife = numericOption(options.halfLifeMs, DEFAULT_HALF_LIFE_MS, "halfLifeMs")
  const warmChars = Math.floor(numericOption(options.warmChars, DEFAULT_WARM_CHARS, "warmChars"))
  const coldChars = Math.floor(numericOption(options.coldChars, DEFAULT_COLD_CHARS, "coldChars"))

  const entries = new Map<string, Stored>()

  const reference = (): number => {
    let newest = -Infinity
    for (const entry of entries.values()) newest = Math.max(newest, entry.ts)
    return Number.isFinite(newest) ? newest : 0
  }

  const scoreOf = (entry: Stored): number => retainScore(entry, reference(), halfLife)

  const retainedText = (entry: Stored): string => {
    if (entry.tier === "hot") return entry.text
    if (entry.tier === "warm") return excerpt(entry.text, warmChars)
    return summary(entry.text, coldChars)
  }

  const lineOf = (entry: Stored): string => `[${entry.tier}:${entry.id}] ${retainedText(entry)}`

  const markerOf = (id: string): string => `[omitted: ${id}]`

  /** Every item, best retention score first, with ties broken by recency and then id. */
  const ranked = (): Stored[] => {
    const referenceTs = reference()
    return [...entries.values()].sort((left, right) => {
      const delta = retainScore(right, referenceTs, halfLife) - retainScore(left, referenceTs, halfLife)
      if (delta !== 0) return delta
      if (left.ts !== right.ts) return right.ts - left.ts
      return compareIds(left.id, right.id)
    })
  }

  const view = (entry: Stored): PagerEntry => ({
    id: entry.id,
    kind: entry.kind,
    importance: entry.importance,
    ts: entry.ts,
    tier: entry.tier,
    accesses: entry.accesses,
    text: retainedText(entry),
    score: scoreOf(entry),
  })

  /** Bytes needed to keep the total line, using the budget's own digits as an upper bound. */
  const footerReserve = byteLength(`\n[total: ${budget} bytes]`)

  const lineCost = (): number => {
    let total = 0
    for (const entry of entries.values()) total += byteLength(lineOf(entry)) + 1
    return total
  }

  const select = (ordered: readonly Stored[], limit: number): Stored[] => {
    const chosen: Stored[] = []
    let used = 0
    for (const entry of ordered) {
      const cost = byteLength(lineOf(entry)) + 1
      if (used + cost > limit) continue
      used += cost
      chosen.push(entry)
    }
    return chosen
  }

  const relevance = (text: string, terms: readonly string[], grams: ReadonlySet<string>): number => {
    const itemTerms = new Set(keywords(text))
    const itemGrams = trigrams(text)
    let termHits = 0
    for (const term of terms) if (itemTerms.has(term)) termHits += 1
    let gramHits = 0
    for (const gram of grams) if (itemGrams.has(gram)) gramHits += 1
    const termWeight = terms.length > 0 ? 0.6 : 0
    const gramWeight = grams.size > 0 ? 0.4 : 0
    const weight = termWeight + gramWeight
    if (weight === 0) return 0
    const termScore = terms.length > 0 ? termHits / terms.length : 0
    const gramScore = grams.size > 0 ? gramHits / grams.size : 0
    return (termWeight * termScore + gramWeight * gramScore) / weight
  }

  const add = (item: Item): PagerEntry => {
    const stored = validateItem(item)
    const existing = entries.get(stored.id)
    const next: Stored = { ...stored, accesses: existing?.accesses ?? 0 }
    entries.set(next.id, next)
    return view(next)
  }

  const get = (id: string): PagerEntry | undefined => {
    const entry = entries.get(id)
    if (!entry) return undefined
    entry.accesses += 1
    return view(entry)
  }

  const query = (text: string, k: number = DEFAULT_QUERY_LIMIT): readonly Hit[] => {
    const limit = Math.max(0, Math.trunc(Number.isFinite(k) ? k : 0))
    const terms = keywords(text)
    const grams = trigrams(text)
    if (limit === 0 || (terms.length === 0 && grams.size === 0)) return []

    const matches: { entry: Stored; match: number }[] = []
    for (const entry of entries.values()) {
      const match = relevance(entry.text, terms, grams)
      if (match > 0) matches.push({ entry, match })
    }
    const referenceTs = reference()
    matches.sort(
      (left, right) =>
        right.match - left.match ||
        retainScore(right.entry, referenceTs, halfLife) - retainScore(left.entry, referenceTs, halfLife) ||
        right.entry.ts - left.entry.ts ||
        compareIds(left.entry.id, right.entry.id),
    )

    const hits = matches.slice(0, limit)
    for (const hit of hits) {
      hit.entry.accesses += 1
      hit.entry.tier = promote(hit.entry.tier)
    }
    return hits.map((hit) => ({
      id: hit.entry.id,
      kind: hit.entry.kind,
      tier: hit.entry.tier,
      match: hit.match,
      score: retainScore(hit.entry, referenceTs, halfLife),
      text: retainedText(hit.entry),
    }))
  }

  /**
   * Demote the lowest-scoring non-cold item until every item fits alongside the total line. Demotion stops at cold:
   * anything still too large is dropped from the render and marked as omitted.
   */
  const compact = (): void => {
    const target = budget > footerReserve ? budget - footerReserve : budget
    const limit = entries.size * Tiers.length + 1
    for (let step = 0; step < limit; step++) {
      if (lineCost() <= target) return
      const ordered = ranked()
      const candidate = ordered.findLast((entry) => entry.tier !== "cold")
      if (!candidate) return
      candidate.tier = demote(candidate.tier)
    }
  }

  const render = (): Render => {
    const ordered = ranked()
    const ids = ordered.map((entry) => entry.id)
    const markerCost = (excluded: readonly string[]): number => {
      let total = 0
      for (const id of excluded) total += byteLength(markerOf(id)) + 1
      return total
    }

    const withFooter = budget > footerReserve
    const textBudget = withFooter ? budget - footerReserve : budget

    // Reserve room for every omission marker, then use whatever extra the final marker set leaves over. Because the
    // included set only grows as the content budget grows, the loop converges monotonically.
    let contentBudget = Math.max(0, textBudget - markerCost(ids))
    let chosen = select(ordered, contentBudget)
    for (let pass = 0; pass <= ids.length + 1; pass++) {
      const included = new Set(chosen.map((entry) => entry.id))
      const excluded = ids.filter((id) => !included.has(id))
      const next = Math.max(0, textBudget - markerCost(excluded))
      if (next === contentBudget) break
      contentBudget = next
      chosen = select(ordered, contentBudget)
    }

    const chosenIds = new Set(chosen.map((entry) => entry.id))
    const excluded = ids.filter((id) => !chosenIds.has(id))

    const lines: string[] = []
    const items: RenderedItem[] = []
    let used = 0
    for (const entry of chosen) {
      const line = lineOf(entry)
      lines.push(line)
      items.push({ id: entry.id, tier: entry.tier, bytes: byteLength(line) })
      used += byteLength(line) + 1
    }

    let droppedMarkers = 0
    for (const id of excluded) {
      const line = markerOf(id)
      if (used + byteLength(line) + 1 > textBudget) {
        droppedMarkers += 1
        continue
      }
      lines.push(line)
      used += byteLength(line) + 1
    }

    const body = lines.join("\n")
    const compose = (): string => {
      const bodyBytes = byteLength(body)
      let total = bodyBytes + footerReserve
      const format = (count: number): string =>
        body === "" ? `[total: ${count} bytes]` : `${body}\n[total: ${count} bytes]`
      let text = format(total)
      for (let pass = 0; pass < 6; pass++) {
        const actual = byteLength(text)
        if (actual === total) break
        total = actual
        text = format(total)
      }
      return text
    }

    const candidate = budget > 0 ? compose() : ""
    const finalText = byteLength(candidate) <= budget ? candidate : byteLength(body) <= budget ? body : ""
    const bytes = byteLength(finalText)
    return { text: finalText, bytes, budgetBytes: budget, items, omitted: excluded, droppedMarkers }
  }

  const stats = (): PagerStats => {
    let hot = 0
    let warm = 0
    let cold = 0
    for (const entry of entries.values()) {
      if (entry.tier === "hot") hot += 1
      else if (entry.tier === "warm") warm += 1
      else cold += 1
    }
    const rendered = render()
    return {
      budgetBytes: budget,
      items: entries.size,
      hot,
      warm,
      cold,
      renderedBytes: rendered.bytes,
      omitted: rendered.omitted.length,
      utilization: budget === 0 ? 0 : rendered.bytes / budget,
    }
  }

  return { add, get, query, compact, render, stats }
}

export { accessFrequency, DEFAULT_HALF_LIFE_MS, recencyDecay, retainScore } from "./score.js"
export { byteLength, excerpt, keywords, normalize, summary, trigrams } from "./text.js"
export {
  Kinds,
  Tiers,
  type Hit,
  type Item,
  type Kind,
  type Pager,
  type PagerEntry,
  type PagerOptions,
  type PagerStats,
  type Render,
  type RenderedItem,
  type Tier,
} from "./types.js"
