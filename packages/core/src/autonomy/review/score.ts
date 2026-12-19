/**
 * Deterministic scoring: start at 100 and subtract a fixed penalty per rule, capped per rule so a single noisy rule
 * cannot bury the rest of the review. The score is a ranking aid, not a probability.
 */
import type { Finding, RuleId, Severity } from "./types.js"

/** Points removed per finding, before the per-rule cap. */
export const SEVERITY_PENALTY: Readonly<Record<Severity, number>> = {
  blocker: 25,
  warning: 8,
  nit: 2,
}

/** How many findings of the same rule count toward the score. Extras are still reported. */
export const MAX_PENALTY_PER_RULE = 2

export const EMPTY_SCORE = 100

/** Score the findings on a 0..100 scale. Input order does not matter. */
export const score = (findings: readonly Finding[]): number => {
  const counted = new Map<RuleId, { severity: Severity; count: number }>()
  for (const finding of findings) {
    const entry = counted.get(finding.rule)
    if (entry) entry.count++
    else counted.set(finding.rule, { severity: finding.severity, count: 1 })
  }

  let penalty = 0
  for (const entry of counted.values()) {
    penalty += SEVERITY_PENALTY[entry.severity] * Math.min(entry.count, MAX_PENALTY_PER_RULE)
  }

  return Math.max(0, Math.min(100, EMPTY_SCORE - penalty))
}
