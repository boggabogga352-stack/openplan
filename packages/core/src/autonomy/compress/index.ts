/**
 * A model-free context compressor. It shrinks repeated material without losing decisions, and every byte it emits was
 * copied from an input.
 *
 * The pipeline runs in four deterministic passes, each one only used when it has something to remove:
 *
 * 1. **Boilerplate stripping** — license headers, decoration rules, shell banners and redraw/progress noise
 *    (`[####    ] 45%`, spinners, `\r` redraws) are removed line by line.
 * 2. **Log collapsing** — a line seen `minRepeat` (default 2) or more times becomes its first occurrence plus ` xN`.
 * 3. **Near-duplicate merging** — same-kind items whose normalized 3-gram Jaccard similarity is at least
 *    `mergeThreshold` (default 0.6) become one item: the richest variant (most bytes, earliest on a tie). The merged
 *    ids are reported as dropped, and the survivor's `sources` lists them.
 * 4. **Sentence extraction** — only when the kept bytes exceed `budgetBytes`. Sentences are ranked decision/constraint
 *    first, then source order, and admitted greedily while they fit. Every sentence is a trimmed substring of an
 *    input, so nothing is paraphrased or invented; the ` xN` repeat marker is the only added token.
 *
 * Ordering is stable: output items appear in the input order of their surviving representative, and explanations are
 * sorted by input position. The same items and options always produce the same result.
 */
import { byteLength, collapse, collapseRepeats, isDecision, jaccard, stripBoilerplate, trigrams } from "./text.js"
import {
  CompressError,
  type CompressedItem,
  type CompressOptions,
  type Compression,
  type Explanation,
  type Item,
  type Report,
} from "./types.js"

export { byteLength } from "./text.js"
export {
  CompressError,
  type Action,
  type CompressedItem,
  type CompressOptions,
  type Compression,
  type Explanation,
  type Item,
  type Report,
} from "./types.js"

export const DEFAULT_MERGE_THRESHOLD = 0.6
export const DEFAULT_MIN_REPEAT = 2

const DECISION_KINDS = new Set([
  "decision",
  "decisions",
  "constraint",
  "constraints",
  "requirement",
  "requirements",
  "instruction",
  "instructions",
  "plan",
  "plans",
  "task",
  "tasks",
  "todo",
  "rule",
  "rules",
  "invariant",
])

interface Prepared {
  readonly index: number
  readonly id: string
  readonly kind: string
  readonly original: string
  readonly text: string
  readonly bytes: number
  readonly removed: number
  readonly repeats: number
  readonly grams: Set<string>
}

interface Cluster {
  readonly kind: string
  readonly members: Prepared[]
}

interface Plan {
  readonly cluster: Cluster
  readonly order: number
  readonly winner: Prepared
  readonly parts: readonly string[]
  readonly selected: Set<number>
}

const checkBudget = (value: number | undefined): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new CompressError("invalid-budget", "budgetBytes must be a non-negative finite number")
  }
  return Math.floor(value)
}

const checkThreshold = (value: number | undefined): number => {
  if (value === undefined) return DEFAULT_MERGE_THRESHOLD
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new CompressError("invalid-threshold", "mergeThreshold must be between 0 and 1")
  }
  return value
}

const checkRepeat = (value: number | undefined): number => {
  if (value === undefined) return DEFAULT_MIN_REPEAT
  if (typeof value !== "number" || !Number.isInteger(value) || value < 2) {
    throw new CompressError("invalid-repeat", "minRepeat must be an integer of at least 2")
  }
  return value
}

const checkItems = (items: readonly Item[]): void => {
  if (!Array.isArray(items)) throw new CompressError("invalid-item", "compress needs an array of items")
  const seen = new Set<string>()
  for (const item of items) {
    if (typeof item !== "object" || item === null) {
      throw new CompressError("invalid-item", "Every item must be an object with id, text and kind")
    }
    if (typeof item.id !== "string" || item.id.trim() === "") {
      throw new CompressError("invalid-id", "Every item needs a non-empty id")
    }
    if (seen.has(item.id)) throw new CompressError("duplicate-id", `Duplicate item id "${item.id}"`)
    seen.add(item.id)
    if (typeof item.text !== "string") throw new CompressError("invalid-text", `Item "${item.id}" needs text`)
    if (typeof item.kind !== "string" || item.kind.trim() === "") {
      throw new CompressError("invalid-kind", `Item "${item.id}" needs a non-empty kind`)
    }
  }
}

const richer = (left: Prepared, right: Prepared): Prepared => {
  if (left.bytes !== right.bytes) return left.bytes > right.bytes ? left : right
  return left.index <= right.index ? left : right
}

const representative = (cluster: Cluster): Prepared => cluster.members.reduce(richer)

/**
 * Sentence segments, keeping an `xN` repeat marker attached to its line so extraction never splits the marker into a
 * sentence of its own.
 */
const segments = (text: string): string[] =>
  text.split("\n").flatMap((line) => {
    const trimmed = line.trim()
    if (trimmed === "") return []
    if (/ x\d+$/u.test(trimmed)) return [trimmed]
    return trimmed
      .split(/(?<=[.!?])\s+/u)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== "")
  })

const priority = (kind: string, sentence: string): number =>
  DECISION_KINDS.has(kind.toLowerCase()) || isDecision(sentence) ? 0 : 1

const prepare = (items: readonly Item[], minRepeat: number): Prepared[] =>
  items.map((item, index) => {
    const stripped = stripBoilerplate(item.text)
    const collapsed = collapseRepeats(stripped.text, minRepeat)
    return {
      index,
      id: item.id,
      kind: item.kind,
      original: item.text,
      text: collapsed.text,
      bytes: byteLength(collapsed.text),
      removed: stripped.removed.length,
      repeats: collapsed.removed.length,
      grams: trigrams(collapsed.text),
    }
  })

const explainWinner = (
  plan: Plan,
  over: boolean,
  budget: number,
  clusterSize: number,
): { action: "kept" | "stripped" | "merged" | "shortened"; reason: string } => {
  const shortened = over && plan.selected.size < plan.parts.length
  const stripped = plan.winner.removed > 0 || plan.winner.repeats > 0
  const reasons: string[] = []
  if (shortened) {
    reasons.push(`kept ${plan.selected.size} of ${plan.parts.length} sentences within ${budget} bytes, decisions first`)
  }
  if (clusterSize > 1) reasons.push(`richest of ${clusterSize} near-duplicates`)
  if (stripped)
    reasons.push(`${plan.winner.removed} boilerplate line(s) and ${plan.winner.repeats} repeated line(s) removed`)
  if (reasons.length === 0) reasons.push("fits the budget unchanged")
  return {
    action: shortened ? "shortened" : clusterSize > 1 ? "merged" : stripped ? "stripped" : "kept",
    reason: reasons.join("; "),
  }
}

export function compress(items: readonly Item[], options: CompressOptions): Compression {
  checkItems(items)
  const budget = checkBudget(options?.budgetBytes)
  const threshold = checkThreshold(options?.mergeThreshold)
  const minRepeat = checkRepeat(options?.minRepeat)

  const prepared = prepare(items, minRepeat)
  const clusters: Cluster[] = []
  for (const item of prepared) {
    if (collapse(item.text) === "") continue
    const match = clusters.find(
      (cluster) => cluster.kind === item.kind && jaccard(representative(cluster).grams, item.grams) >= threshold,
    )
    if (match) match.members.push(item)
    else clusters.push({ kind: item.kind, members: [item] })
  }

  const plans: Plan[] = clusters
    .map((cluster) => {
      const winner = representative(cluster)
      return { cluster, order: winner.index, winner, parts: segments(winner.text), selected: new Set<number>() }
    })
    .sort((left, right) => left.order - right.order)

  const totalBytes = plans.reduce((sum, plan) => sum + plan.winner.bytes, 0)
  const over = totalBytes > budget

  if (over) {
    const candidates = plans.flatMap((plan) =>
      plan.parts.map((text, part) => ({ plan, part, text, weight: priority(plan.winner.kind, text) })),
    )
    candidates.sort(
      (left, right) => left.weight - right.weight || left.plan.order - right.plan.order || left.part - right.part,
    )
    let used = 0
    for (const candidate of candidates) {
      const separator = candidate.plan.selected.size === 0 ? 0 : 1
      const cost = byteLength(candidate.text) + separator
      if (used + cost > budget) continue
      candidate.plan.selected.add(candidate.part)
      used += cost
    }
  }

  const output: CompressedItem[] = []
  const explanations: { index: number; entry: Explanation }[] = []
  let merged = 0
  let droppedCount = 0
  let shortenedCount = 0
  let strippedCount = 0

  for (const plan of plans) {
    const members = [...plan.cluster.members].sort((left, right) => left.index - right.index)
    const text = over ? plan.parts.filter((_, part) => plan.selected.has(part)).join("\n") : plan.winner.text

    if (collapse(text) === "") {
      const reason =
        plan.parts.length === 0 ? "empty after boilerplate removal" : `no sentence fit the ${budget}-byte budget`
      droppedCount += members.length
      for (const member of members) {
        explanations.push({
          index: member.index,
          entry: {
            id: member.id,
            action: "dropped",
            reason,
            bytesBefore: byteLength(member.original),
            bytesAfter: 0,
            mergedInto: null,
            sources: [member.id],
          },
        })
      }
      continue
    }

    const bytes = byteLength(text)
    const winner = explainWinner(plan, over, budget, members.length)
    const stripped = plan.winner.removed > 0 || plan.winner.repeats > 0
    if (winner.action === "shortened") shortenedCount++
    if (stripped) strippedCount++
    merged += members.length - 1

    output.push({
      id: plan.winner.id,
      kind: plan.winner.kind,
      text,
      bytes,
      sources: members.map((member) => member.id),
    })
    explanations.push({
      index: plan.winner.index,
      entry: {
        id: plan.winner.id,
        action: winner.action,
        reason: winner.reason,
        bytesBefore: byteLength(plan.winner.original),
        bytesAfter: bytes,
        mergedInto: null,
        sources: members.map((member) => member.id),
      },
    })
    for (const member of members) {
      if (member.id === plan.winner.id) continue
      const similarity = jaccard(member.grams, plan.winner.grams)
      explanations.push({
        index: member.index,
        entry: {
          id: member.id,
          action: "merged",
          reason: `near-duplicate of "${plan.winner.id}" at 3-gram Jaccard ${similarity.toFixed(3)} ≥ ${threshold}`,
          bytesBefore: byteLength(member.original),
          bytesAfter: 0,
          mergedInto: plan.winner.id,
          sources: [member.id],
        },
      })
    }
  }

  const planned = new Set(plans.flatMap((plan) => plan.cluster.members.map((member) => member.id)))
  for (const item of prepared) {
    if (planned.has(item.id)) continue
    droppedCount++
    explanations.push({
      index: item.index,
      entry: {
        id: item.id,
        action: "dropped",
        reason: "empty after boilerplate removal",
        bytesBefore: byteLength(item.original),
        bytesAfter: 0,
        mergedInto: null,
        sources: [item.id],
      },
    })
  }

  const keptIds = new Set(output.map((item) => item.id))
  const dropped = prepared.filter((item) => !keptIds.has(item.id)).map((item) => item.id)
  const ordered = explanations.sort((left, right) => left.index - right.index).map((entry) => entry.entry)
  const inputBytes = prepared.reduce((sum, item) => sum + byteLength(item.original), 0)
  const outputBytes = output.reduce((sum, item) => sum + item.bytes, 0)

  const report: Report = {
    budgetBytes: budget,
    inputBytes,
    outputBytes,
    savedBytes: inputBytes - outputBytes,
    input: items.length,
    kept: output.length,
    merged,
    dropped: droppedCount,
    shortened: shortenedCount,
    stripped: strippedCount,
  }

  return {
    items: output,
    dropped,
    report,
    explain: () => ordered,
  }
}

/** The same explanations `compression.explain()` returns, for callers that prefer a free function. */
export const explain = (compression: Compression): readonly Explanation[] => compression.explain()
