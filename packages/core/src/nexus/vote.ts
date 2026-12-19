/**
 * Opinion tallying and finding aggregation for multi-agent review loops.
 *
 * Reviewers vote independently, so the orchestration layer needs one deterministic
 * place to fold their verdicts into a decision and their prose findings into a
 * deduplicated consensus. Everything here is pure and dependency-free beyond the
 * shared text helpers.
 */

import { jaccard, oneLine } from "./text.js"

export type Verdict = "approve" | "reject" | "abstain"

export type Opinion = {
  voter: string
  verdict: Verdict
  confidence: number
  notes?: string
}

export type Tally = {
  decision: "approve" | "reject" | "inconclusive"
  score: number
  approvals: number
  rejections: number
  abstentions: number
  dissent: string[]
  summary: string
}

export type Finding = {
  text: string
  support: number
  voters: string[]
}

type Report = {
  author: string
  findings: string[]
}

type Entry = {
  author: string
  text: string
}

const APPROVAL_AT = 0.34
const REJECTION_AT = -0.34
const DEFAULT_WEIGHT = 1
const MIN_WEIGHT = 0
const MAX_WEIGHT = 2
const DEFAULT_THRESHOLD = 0.6

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

const weightFor = (weights: Record<string, number> | undefined, voter: string) => {
  const weight = weights?.[voter]
  if (weight === undefined || !Number.isFinite(weight)) return DEFAULT_WEIGHT
  return clamp(weight, MIN_WEIGHT, MAX_WEIGHT)
}

const confidenceOf = (confidence: number) => (Number.isFinite(confidence) ? clamp(confidence, 0, 1) : 0)

const noteOf = (notes: string | undefined) => (notes === undefined ? "" : oneLine(notes))

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const summaryOf = (
  decision: Tally["decision"],
  score: number,
  approvals: number,
  rejections: number,
  abstentions: number,
) =>
  `${decision} (score ${score.toFixed(2)}; ${approvals} approve, ${rejections} reject, ${abstentions} abstain)`

/**
 * Folds independent opinions into a single decision.
 *
 * Weights default to 1 and are clamped to `[0, 2]`; confidence is clamped to `[0, 1]`
 * and multiplies the voter's weight. Abstentions count toward the reported totals but
 * are excluded from the score denominator, and gates are applied in order: approval
 * first, then rejection, otherwise inconclusive.
 */
export const tally = (opinions: ReadonlyArray<Opinion>, weights?: Record<string, number>): Tally => {
  let approvalWeight = 0
  let rejectionWeight = 0
  let approvals = 0
  let rejections = 0
  let abstentions = 0
  const approvalNotes: string[] = []
  const rejectionNotes: string[] = []

  for (const opinion of opinions) {
    if (opinion.verdict === "abstain") {
      abstentions += 1
      continue
    }

    const effective = weightFor(weights, opinion.voter) * confidenceOf(opinion.confidence)
    const note = noteOf(opinion.notes)

    if (opinion.verdict === "approve") {
      approvals += 1
      approvalWeight += effective
      if (note.length > 0) approvalNotes.push(note)
      continue
    }

    rejections += 1
    rejectionWeight += effective
    if (note.length > 0) rejectionNotes.push(note)
  }

  const totalWeight = approvalWeight + rejectionWeight
  const score = totalWeight === 0 ? 0 : (approvalWeight - rejectionWeight) / totalWeight

  const decision: Tally["decision"] =
    score >= APPROVAL_AT && approvals >= rejections ? "approve" : score <= REJECTION_AT ? "reject" : "inconclusive"

  const dissent = decision === "approve" ? rejectionNotes : decision === "reject" ? approvalNotes : []

  return {
    decision,
    score,
    approvals,
    rejections,
    abstentions,
    dissent,
    summary: summaryOf(decision, score, approvals, rejections, abstentions),
  }
}

const entriesOf = (reports: ReadonlyArray<Report>) => {
  const entries: Entry[] = []
  for (const report of reports) {
    for (const finding of report.findings) {
      const text = oneLine(finding)
      if (text.length === 0) continue
      entries.push({ author: report.author, text })
    }
  }
  return entries
}

const groupEntries = (entries: ReadonlyArray<Entry>, threshold: number) => {
  const parent = entries.map((_, index) => index)

  const find = (start: number) => {
    let root = start
    while (parent[root] !== root) root = parent[root]
    let cursor = start
    while (parent[cursor] !== cursor) {
      const next = parent[cursor]
      parent[cursor] = root
      cursor = next
    }
    return root
  }

  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      if (jaccard(entries[left].text, entries[right].text) < threshold) continue
      const leftRoot = find(left)
      const rightRoot = find(right)
      if (leftRoot === rightRoot) continue
      parent[rightRoot] = leftRoot
    }
  }

  const groups = new Map<number, number[]>()
  for (let index = 0; index < entries.length; index++) {
    const root = find(index)
    const group = groups.get(root)
    if (group === undefined) groups.set(root, [index])
    else group.push(index)
  }

  return [...groups.values()]
}

const canonicalText = (texts: ReadonlyArray<string>) => {
  const counts = new Map<string, number>()
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1)
  return [...counts.entries()].sort((left, right) => {
    if (left[1] !== right[1]) return right[1] - left[1]
    if (left[0].length !== right[0].length) return left[0].length - right[0].length
    return compareText(left[0], right[0])
  })[0][0]
}

const findingOf = (entries: ReadonlyArray<Entry>, group: ReadonlyArray<number>): Finding => {
  const voters = [...new Set(group.map((index) => entries[index].author))].sort(compareText)
  return {
    text: canonicalText(group.map((index) => entries[index].text)),
    support: voters.length,
    voters,
  }
}

/**
 * Merges near-duplicate findings across reports.
 *
 * Findings whose token sets reach the Jaccard threshold belong to the same cluster, and
 * transitivity applies, so three rephrasings of one issue collapse into one finding.
 * Support counts distinct authors, which keeps a single chatty reviewer from inflating
 * consensus. Ordering is support descending, then canonical text ascending.
 */
export const aggregateFindings = (
  reports: ReadonlyArray<Report>,
  threshold = DEFAULT_THRESHOLD,
): Finding[] => {
  const limit = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD
  const entries = entriesOf(reports)
  if (entries.length === 0) return []

  return groupEntries(entries, limit)
    .map((group) => findingOf(entries, group))
    .sort((left, right) => right.support - left.support || compareText(left.text, right.text))
}

/**
 * Aggregated findings filtered to those backed by at least `minSupport` distinct voters,
 * plus a one-line rendering suitable for a review summary.
 */
export const consensus = (
  reports: ReadonlyArray<Report>,
  options?: { threshold?: number; minSupport?: number },
): { findings: Finding[]; text: string } => {
  const threshold = options?.threshold ?? DEFAULT_THRESHOLD
  const requested = options?.minSupport ?? 1
  const minSupport = Number.isFinite(requested) ? Math.max(1, requested) : 1
  const findings = aggregateFindings(reports, threshold).filter((finding) => finding.support >= minSupport)
  const text =
    findings.length === 0
      ? "no consensus findings"
      : oneLine(findings.map((finding) => `${finding.text} [support ${finding.support}]`).join("; "))

  return { findings, text }
}
