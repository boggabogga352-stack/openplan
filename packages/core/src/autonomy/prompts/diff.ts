import type { PromptEntry } from "./types.js"
import { compareStrings } from "./version.js"

export interface LineDiff {
  readonly added: readonly string[]
  readonly removed: readonly string[]
}

/**
 * Longest-common-subsequence line diff. Removed lines keep their source order and added lines keep their target order,
 * so equal templates always produce an empty diff.
 */
export const diffLines = (from: string, to: string): LineDiff => {
  const a = from.split("\n")
  const b = to.split("\n")
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }

  const added: string[] = []
  const removed: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      removed.push(a[i]!)
      i++
    } else {
      added.push(b[j]!)
      j++
    }
  }
  while (i < a.length) removed.push(a[i++]!)
  while (j < b.length) added.push(b[j++]!)
  return { added, removed }
}

export interface VariableChange {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly changed: readonly string[]
}

/** Compare declared variables, including how many times each is used inside the template. */
export const diffVariables = (
  from: PromptEntry,
  to: PromptEntry,
  fromCounts: ReadonlyMap<string, number>,
  toCounts: ReadonlyMap<string, number>,
): VariableChange => {
  const before = new Set(from.variables)
  const after = new Set(to.variables)
  const added = [...after].filter((name) => !before.has(name)).sort(compareStrings)
  const removed = [...before].filter((name) => !after.has(name)).sort(compareStrings)
  const changed = from.variables
    .filter((name) => after.has(name) && (fromCounts.get(name) ?? 0) !== (toCounts.get(name) ?? 0))
    .sort(compareStrings)
  return { added, removed, changed }
}