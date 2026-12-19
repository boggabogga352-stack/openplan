import type { Candidate } from "./types.js"
import { SIMILARITY_AT, similarity } from "./similarity.js"

/** Candidates that name one answer. Members keep the id order of the input, which `validate` has sorted. */
export interface Cluster {
  readonly members: readonly Candidate[]
}

/**
 * Single-link grouping over `similarity`: every pair at or above `SIMILARITY_AT` joins, and a chain of near-duplicates
 * therefore forms one answer. Candidates are read in id order, so the result depends on the set of pairs, never on the
 * order the caller supplied.
 */
export const cluster = (candidates: readonly Candidate[]): readonly Cluster[] => {
  const parent = candidates.map((_, index) => index)

  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root]
    return root
  }

  const join = (left: number, right: number) => {
    const a = find(left)
    const b = find(right)
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b)
  }

  candidates.forEach((left, index) => {
    candidates.slice(index + 1).forEach((right, offset) => {
      if (similarity(left.text, right.text) >= SIMILARITY_AT) join(index, index + offset + 1)
    })
  })

  const groups = new Map<number, Candidate[]>()
  candidates.forEach((candidate, index) => {
    const root = find(index)
    const members = groups.get(root)
    if (members === undefined) groups.set(root, [candidate])
    else members.push(candidate)
  })

  return [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, members]) => ({ members }))
}