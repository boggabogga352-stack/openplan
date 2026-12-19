/**
 * Budgeted context packing for the Nexus orchestration layer.
 *
 * A subagent prompt has a fixed window, so feeding it every candidate section wastes tokens on low-value material and
 * eventually overflows. This module ranks sections by value density, admits them greedily into a token budget, and
 * clips a section's middle (keeping its head and tail) when only a partial slice fits. Everything is deterministic,
 * synchronous, and pure: the same sections and budget always produce the same pack.
 */

import { clipMiddle, estimateTokens, truncate } from "./text.js"

export type Section = {
  id: string
  text: string
  priority: number
  required?: boolean
  kind?: "rules" | "memory" | "code" | "task" | "history" | "other"
  minTokens?: number
}

export type PackedContext = {
  text: string
  kept: { id: string; tokens: number; truncated: boolean }[]
  dropped: string[]
  tokens: number
  budget: number
  utilization: number
}

type Kept = { id: string; text: string; tokens: number; truncated: boolean }

type CapKind = "rules" | "memory" | "code" | "history"

/** A code section at or below this size earns a small density bonus, since small snippets are cheap and reusable. */
const SMALL_CODE_TOKENS = 200

/** Multiplier applied to a small code section's priority when ranking by density. */
const SMALL_CODE_BONUS = 1.15

/** Per-kind share of the total token mass, applied by `plan` before packing. */
const DEFAULT_CAPS: Record<CapKind, number> = {
  rules: 0.3,
  memory: 0.15,
  code: 0.4,
  history: 0.15,
}

const CAP_KINDS: ReadonlyArray<CapKind> = ["rules", "memory", "code", "history"]

/** Accepts either a fraction (`0.3`) or a percentage (`30`); anything at or below zero disables the kind. */
const capFraction = (value: number | undefined, fallback: number) => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) return 0
  return value > 1 ? value / 100 : value
}

/** Character budget for a token budget, using the shared four-characters-per-token estimate. */
const charsFor = (tokens: number) => Math.max(0, Math.floor(tokens)) * 4

/**
 * Clips the middle of a section so its estimated size never exceeds `tokens`.
 * The head and tail survive so the opening signature and the closing lines stay visible.
 */
export const compressSection = (section: Section, tokens: number): { text: string; truncated: boolean } => {
  const limit = Math.max(0, Math.floor(tokens))
  if (estimateTokens(section.text) <= limit) return { text: section.text, truncated: false }
  if (limit === 0) return { text: "", truncated: true }
  const chars = charsFor(limit)
  const marker = "\n…\n"
  const side = chars - marker.length - 17
  if (side < 8) return { text: truncate(section.text, chars), truncated: true }
  const head = Math.floor(side * 0.6)
  return { text: clipMiddle(section.text, head, side - head), truncated: true }
}

/** `priority / tokens`, with a bonus for cheap code sections; empty sections score as free. */
const density = (section: Section, tokens: number) => {
  const value = section.kind === "code" && tokens <= SMALL_CODE_TOKENS ? section.priority * SMALL_CODE_BONUS : section.priority
  return tokens === 0 ? Number.POSITIVE_INFINITY : value / tokens
}

/** Higher density first; equal density keeps original input order. */
const compareDensity = (left: { density: number; index: number }, right: { density: number; index: number }) => {
  if (left.density === right.density) return left.index - right.index
  return left.density > right.density ? -1 : 1
}

/**
 * Packs sections into `budgetTokens`.
 *
 * Required sections are admitted first at full size, even when they alone exceed the budget (so `utilization` may go
 * above 1 and `budget` is never inflated). Optional sections then follow in density order. A section that does not fit
 * whole is clipped to the remaining budget only when it declares a `minTokens` floor at or below that remainder;
 * otherwise it is dropped and smaller sections keep their chance.
 */
export const packContext = (sections: ReadonlyArray<Section>, budgetTokens: number): PackedContext => {
  const budget = Number.isFinite(budgetTokens) ? Math.max(0, budgetTokens) : 0
  const measured = sections.map((section, index) => ({ section, index, tokens: estimateTokens(section.text) }))
  const picks: Kept[] = []
  let used = 0
  for (const item of measured) {
    if (!item.section.required) continue
    picks.push({ id: item.section.id, text: item.section.text, tokens: item.tokens, truncated: false })
    used += item.tokens
  }

  let remaining = budget - used
  const ranked = measured
    .filter((item) => !item.section.required)
    .map((item) => ({ ...item, density: density(item.section, item.tokens) }))
    .sort(compareDensity)

  for (const candidate of ranked) {
    if (candidate.tokens <= remaining) {
      picks.push({ id: candidate.section.id, text: candidate.section.text, tokens: candidate.tokens, truncated: false })
      remaining -= candidate.tokens
      continue
    }
    const floor = candidate.section.minTokens
    if (floor === undefined || remaining < floor || remaining <= 0) continue
    const compressed = compressSection(candidate.section, remaining)
    if (compressed.text.length === 0) continue
    const tokens = estimateTokens(compressed.text)
    picks.push({ id: candidate.section.id, text: compressed.text, tokens, truncated: compressed.truncated })
    remaining -= tokens
  }

  const keptIds = new Set(picks.map((pick) => pick.id))
  const tokens = picks.reduce((sum, pick) => sum + pick.tokens, 0)
  return {
    text: picks
      .map((pick) => pick.text)
      .filter((text) => text.length > 0)
      .join("\n\n"),
    kept: picks.map((pick) => ({ id: pick.id, tokens: pick.tokens, truncated: pick.truncated })),
    dropped: sections.filter((section) => !keptIds.has(section.id)).map((section) => section.id),
    tokens,
    budget,
    utilization: budget > 0 ? tokens / budget : 0,
  }
}

/**
 * Applies per-kind caps to the sections before packing.
 *
 * Each capped kind may hold at most its share (defaults: rules 30%, memory 15%, code 40%, history 15%) of the total
 * token mass. Required sections are exempt. When a kind is over its cap, its highest-priority sections are kept, the
 * last fitting one is clipped to the remaining cap, and the rest are removed. Surviving sections keep their order.
 */
export const plan = (
  sections: ReadonlyArray<Section>,
  budgets: { rules?: number; memory?: number; code?: number; history?: number },
): Section[] => {
  const total = sections.reduce((sum, section) => sum + estimateTokens(section.text), 0)
  const entries = sections.map((section) => ({ section, text: section.text, dropped: false }))
  for (const kind of CAP_KINDS) {
    const cap = Math.floor(capFraction(budgets[kind], DEFAULT_CAPS[kind]) * total)
    const members = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.section.kind === kind)
    const required = members.filter(({ entry }) => entry.section.required)
    const optional = members
      .filter(({ entry }) => !entry.section.required)
      .sort((left, right) => {
        if (left.entry.section.priority === right.entry.section.priority) return left.index - right.index
        return right.entry.section.priority - left.entry.section.priority
      })
    const used = required.reduce((sum, { entry }) => sum + estimateTokens(entry.text), 0)
    if (used + optional.reduce((sum, { entry }) => sum + estimateTokens(entry.text), 0) <= cap) continue
    let remaining = Math.max(0, cap - used)
    for (const { entry } of optional) {
      const tokens = estimateTokens(entry.text)
      if (tokens <= remaining) {
        remaining -= tokens
        continue
      }
      if (remaining <= 0) {
        entry.dropped = true
        continue
      }
      const compressed = compressSection(entry.section, remaining)
      if (compressed.text.length === 0) {
        entry.dropped = true
        remaining = 0
        continue
      }
      entry.text = compressed.text
      remaining = 0
    }
  }
  return entries
    .filter((entry) => !entry.dropped)
    .map((entry) => (entry.text === entry.section.text ? entry.section : { ...entry.section, text: entry.text }))
}
