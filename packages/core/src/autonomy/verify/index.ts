/**
 * A claim verifier for autonomous work.
 *
 * An agent that says "all tests pass", "typecheck is clean", or "the fix is at `src/app.ts:12`" is making a checkable
 * assertion. This module makes those assertions explicit and then refuses to credit the ones nothing checked:
 *
 * - `extract(text)` finds claims in prose, typed as `testsPass`, `typecheckPass`, `fileExists:path`,
 *   `lineRef:path:line`, `commandRan:cmd`, `count:n`, `url:...`, and `version:x.y.z`, each with its sentence and a
 *   fixed confidence.
 * - `check(claims, env)` asks the environment's callbacks about each claim and returns `verified`, `unverified`, or
 *   `failed` with the evidence it used.
 * - `audit(text, env)` returns the summary the caller gates on — verified, unverified, contradicted, score — plus the
 *   exact sentences that lack evidence and the vague quantifiers (`all`, `every`, `100%`) used without a count.
 *
 * Rules that hold for every path: a claim with no available checker is `unverified`, a `lineRef` to a missing line is
 * `failed`, a command counts only when the run log contains it, and no input makes any function throw.
 *
 * ```ts
 * const report = await Verify.audit("All tests pass. The fix is in `src/app.ts:12`.", {
 *   readFileLine: (path, line) => (path === "src/app.ts" && line === 12 ? "export const fixed = true" : null),
 * })
 * report.summary // { verified: 1, unverified: 1, contradicted: 0, total: 2, score: 0.5 }
 * report.missingEvidence // ["All tests pass."]
 * ```
 */
export * as Verify from "./index.js"

export { audit, QUANTIFIERS, score, summarise, vague } from "./audit.js"
export { check } from "./check.js"
export { extract, label, sentences } from "./extract.js"
export type {
  Audit,
  AuditSummary,
  Checker,
  CheckResult,
  CheckStatus,
  Claim,
  ClaimKind,
  CommandRanClaim,
  CountClaim,
  FileExistsClaim,
  LineRefClaim,
  Outcome,
  Sentence,
  TestsPassClaim,
  TypecheckPassClaim,
  UrlClaim,
  VagueFlag,
  VerifyEnv,
  VersionClaim,
} from "./types.js"
export { Checkers, CheckStatuses, ClaimKinds } from "./types.js"