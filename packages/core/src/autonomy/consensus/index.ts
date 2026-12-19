/**
 * Model-free consensus over N candidate answers.
 *
 * Answers are clustered by text similarity before any strategy runs, so the unit of selection is an answer rather than
 * a message: recopying one reply merges into its cluster and adds no votes (`distinctVotes` counts distinct texts), while
 * three independent variants of another reply form one cluster with three votes. Every ordering ends with an id
 * comparison, so the same set of candidates yields the same result in any input order.
 */

export * as Consensus from "./index.js"

import { cluster } from "./cluster.js"
import { normalize } from "./similarity.js"
import type {
  Candidate,
  Choice,
  ConsensusError,
  Options,
  Outcome,
  Pick,
  Rubric,
  Strategy,
} from "./types.js"

export { cosine, jaccard, normalize, similarity, SIMILARITY_AT } from "./similarity.js"
export type { Cluster } from "./cluster.js"
export type {
  Candidate,
  Choice,
  ConsensusError,
  Criterion,
  DuplicateId,
  EmptyInput,
  InvalidNumber,
  Options,
  Outcome,
  Pick,
  Rubric,
  Strategy,
  UnknownStrategy,
  Weights,
} from "./types.js"

export const Strategies: readonly Strategy[] = ["highest-score", "majority-vote", "borda-count", "unanimous-or-none"]

const EPSILON = 1e-9

const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const clamp = (value: number) => Math.min(Math.max(value, 0), 1)

/**
 * Score `text` with a term rubric: each criterion contributes the share of its terms that appear in the normalized
 * text, and the weighted mean of those shares is the result. Without a rubric there is nothing to measure, so the
 * score is 0 and callers that care must supply `score` on the candidate.
 */
export const score = (text: string, rubric: Rubric = []): number => {
  const total = rubric.reduce((sum, criterion) => sum + Math.max(criterion.weight, 0), 0)
  if (total <= 0) return 0

  const value = normalize(text)
  const earned = rubric.reduce((sum, criterion) => {
    const weight = Math.max(criterion.weight, 0)
    const terms = criterion.terms.map(normalize).filter((term) => term.length > 0)
    if (terms.length === 0) return sum + weight
    const hits = terms.filter((term) => value.includes(term)).length
    return sum + (weight * hits) / terms.length
  }, 0)

  return earned / total
}

/** Select the strongest candidate by score alone; see `choose` for the other strategies. */
export const pick = (candidates: readonly Candidate[], options: Options = {}): Outcome<Pick> =>
  choose("highest-score", candidates, options)

/** Select a winner under `strategy`, with clustering, tie detection and confidence. */
export const choose = (
  strategy: Strategy,
  candidates: readonly Candidate[],
  options: Options = {},
): Outcome<Pick> => {
  const rubric = options.rubric ?? []
  const validated = validate(candidates, strategy, rubric)
  if (!validated.ok) return validated

  const groups = cluster(validated.value).map((group) => group.members.map((candidate) => measure(candidate, rubric)))
  const scores = new Map(groups.flatMap((members) => members.map((member) => [member.candidate.id, member.score] as const)))
  const points = strategy === "borda-count" ? borda(groups, validated.value, scores) : groups.map(() => 0)

  const supportOf = (members: readonly Measured[], position: number) => {
    if (strategy === "highest-score") return members.reduce((best, member) => Math.max(best, member.score), 0)
    if (strategy === "borda-count") return points[position]
    return distinctVotes(members)
  }

  const supports = groups.map(supportOf)
  const total = supports.reduce((sum, support) => sum + support, 0)
  const ranking = groups
    .map((members, position) => summarize(members, supports[position], total))
    .sort(
      (left, right) =>
        right.support - left.support ||
        right.score - left.score ||
        right.votes - left.votes ||
        compareId(left.id, right.id),
    )

  const top = ranking[0]
  const second = ranking[1]
  const topIds = ranking
    .filter((entry) => Math.abs(entry.support - top.support) <= EPSILON)
    .map((entry) => entry.id)
    .sort(compareId)
  const contested = ranking.length > 1 && topIds.length > 1
  const unanimous = strategy === "unanimous-or-none"
  const tie = unanimous ? ranking.length > 1 : contested
  const tied = tie ? (unanimous ? ranking.map((entry) => entry.id).sort(compareId) : topIds) : []
  const winner = unanimous
    ? ranking.length === 1
      ? top
      : undefined
    : contested
      ? ranking.find((entry) => entry.id === tied[0])
      : top

  const margin = ranking.length < 2 ? 1 : top.support <= 0 ? 0 : clamp((top.support - second.support) / Math.abs(top.support))
  const agreement = ranking.length === 1 ? 1 : total > 0 ? clamp(top.support / total) : 0
  const marginWeight = weightOf(options.weights?.margin)
  const agreementWeight = weightOf(options.weights?.agreement)
  const scale = marginWeight + agreementWeight
  const confidence = tie || scale <= 0 ? 0 : clamp((marginWeight * margin + agreementWeight * agreement) / scale)

  return {
    ok: true,
    value: { strategy, winner, ranking, tie, tied, confidence, margin, agreement },
  }
}

interface Measured {
  readonly candidate: Candidate
  readonly score: number
  readonly votes: number
}

const measure = (candidate: Candidate, rubric: Rubric): Measured => ({
  candidate,
  score: candidate.score ?? score(candidate.text, rubric),
  votes: candidate.votes ?? 1,
})

/**
 * Votes per distinct answer text: copies of the same text contribute once, at the highest vote count they claim, so
 * flooding with duplicates cannot inflate support while an explicit `votes: 40` still counts as forty.
 */
const distinctVotes = (members: readonly Measured[]) => {
  const best = new Map<string, number>()
  members.forEach((member) => {
    const key = normalize(member.candidate.text)
    best.set(key, Math.max(best.get(key) ?? 0, member.votes))
  })
  return [...best.values()].reduce((sum, votes) => sum + votes, 0)
}

const byStrength = (left: Measured, right: Measured) =>
  right.score - left.score || right.votes - left.votes || compareId(left.candidate.id, right.candidate.id)

const summarize = (members: readonly Measured[], support: number, total: number): Choice => {
  const representative = [...members].sort(byStrength)[0].candidate
  return {
    id: representative.id,
    text: representative.text,
    members: members.map((member) => member.candidate.id),
    score: members.reduce((best, member) => Math.max(best, member.score), 0),
    votes: distinctVotes(members),
    support,
    share: total > 0 ? clamp(support / total) : 0,
  }
}

/**
 * Borda points over candidate-provided ballots. A candidate without a `ranking` votes for the score order, and ballots
 * that serialize identically are one ballot, so duplicate voters cannot outvote distinct ones. Each ballot awards its
 * points to a cluster at most once, at the best id it listed, which keeps a flood of one answer from sweeping the count.
 */
const borda = (
  groups: readonly (readonly Measured[])[],
  candidates: readonly Candidate[],
  scores: ReadonlyMap<string, number>,
): readonly number[] => {
  const index = new Map<string, number>()
  groups.forEach((members, position) => members.forEach((member) => index.set(member.candidate.id, position)))

  const fallback = [...candidates]
    .sort((left, right) => (scores.get(right.id) ?? 0) - (scores.get(left.id) ?? 0) || compareId(left.id, right.id))
    .map((candidate) => candidate.id)

  const ballots = new Map<string, readonly string[]>()
  candidates.forEach((candidate) => {
    const ballot = candidate.ranking ?? fallback
    ballots.set(ballot.join(">"), ballot)
  })

  const points = groups.map(() => 0)
  ballots.forEach((ballot) => {
    const counted = new Set<number>()
    ballot.forEach((id, position) => {
      const group = index.get(id)
      if (group === undefined || counted.has(group)) return
      counted.add(group)
      points[group] += ballot.length > 1 ? (ballot.length - 1 - position) / (ballot.length - 1) : 1
    })
  })

  return points
}

const weightOf = (value: number | undefined) => (value === undefined ? 1 : Number.isFinite(value) ? Math.max(value, 0) : 0)

const validate = (
  candidates: readonly Candidate[],
  strategy: Strategy,
  rubric: Rubric,
): Outcome<readonly Candidate[]> => {
  if (candidates.length === 0) return { ok: false, errors: [{ _tag: "EmptyInput" }] }

  const sorted = [...candidates].sort((left, right) => compareId(left.id, right.id))
  const errors: ConsensusError[] = []
  if (!Strategies.includes(strategy)) errors.push({ _tag: "UnknownStrategy", strategy })

  sorted.forEach((candidate, position) => {
    const duplicate = position > 0 && sorted[position - 1].id === candidate.id
    if (duplicate && !errors.some((error) => error._tag === "DuplicateId" && error.id === candidate.id))
      errors.push({ _tag: "DuplicateId", id: candidate.id })
    if (candidate.score !== undefined && !Number.isFinite(candidate.score))
      errors.push({ _tag: "InvalidNumber", id: candidate.id, field: "score" })
    if (candidate.votes !== undefined && (!Number.isFinite(candidate.votes) || candidate.votes < 0))
      errors.push({ _tag: "InvalidNumber", id: candidate.id, field: "votes" })
  })

  rubric.forEach((criterion) => {
    if (!Number.isFinite(criterion.weight) || criterion.weight < 0)
      errors.push({ _tag: "InvalidNumber", id: criterion.id, field: "weight" })
  })

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: sorted }
}