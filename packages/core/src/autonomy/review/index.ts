/**
 * A model-free risk reviewer for a unified diff, so an agent can check its own change before finishing.
 *
 * `parse` turns `git diff` output into files and hunks with per-line numbers. `review` runs the rule table over the
 * parsed change and returns findings plus a 0..100 score. Every rule is a text check with a fixed severity, so the same
 * diff always produces the same findings in the same order.
 */
export * as Review from "./index.js"

export { parse } from "./parse.js"
export { review } from "./review.js"
export { EMPTY_SCORE, MAX_PENALTY_PER_RULE, score, SEVERITY_PENALTY } from "./score.js"
export { LARGE_DELETION_LINES, RULE_TABLE, RULES, scan } from "./rules.js"
export type { Draft, LineRef, Rule, Scan } from "./rules.js"
export type {
  DiffError,
  DiffErrorReason,
  DiffLine,
  FileDiff,
  FileStatus,
  Finding,
  Hunk,
  ParseResult,
  ReviewResult,
  RuleId,
  Severity,
  Summary,
} from "./types.js"
