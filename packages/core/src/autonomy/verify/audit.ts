/**
 * Audit. Combines extraction and checking into the numbers a caller gates on: how many claims were verified,
 * unsupported, or contradicted, which sentences to rewrite, and which absolute quantity words have no count behind them.
 */
import { check } from "./check.js"
import { extract, sentences } from "./extract.js"
import type { Audit, AuditSummary, CheckResult, Claim, VagueFlag, VerifyEnv } from "./types.js"

/** Absolute quantity words. Used without a numeric count they make a claim impossible to check. */
export const QUANTIFIERS = [
  "all",
  "every",
  "each",
  "always",
  "never",
  "none",
  "no",
  "everything",
  "everyone",
  "100%",
] as const

const round = (value: number) => Math.round(value * 10_000) / 10_000

/** `verified / total`, four decimals. Contradicted and unverified claims both count against the score. */
export const score = (results: readonly CheckResult[]): number => {
  if (results.length === 0) return 0
  const verified = results.filter((entry) => entry.status === "verified").length
  return round(verified / results.length)
}

export const summarise = (results: readonly CheckResult[]): AuditSummary => ({
  verified: results.filter((entry) => entry.status === "verified").length,
  unverified: results.filter((entry) => entry.status === "unverified").length,
  contradicted: results.filter((entry) => entry.status === "failed").length,
  total: results.length,
  score: score(results),
})

const QUANTIFIER_PATTERNS = QUANTIFIERS.map((quantifier) => ({
  quantifier,
  pattern:
    quantifier === "100%"
      ? /(?<![\w.])100\s*%/i
      : new RegExp(`(?<![\\w.])${quantifier}(?![\\w])`, "i"),
}))

const quantifierIn = (sentence: string) => {
  for (const entry of QUANTIFIER_PATTERNS) if (entry.pattern.test(sentence)) return entry.quantifier
  return undefined
}

/**
 * Flag a quantifier only when the same sentence carries no numeric count. `"all tests pass"` is flagged; `"14 tests
 * pass"` is not, because the count gives the checker something to compare.
 */
export const vague = (text: string, claims: readonly Claim[]): readonly VagueFlag[] => {
  const list = Array.isArray(claims) ? claims : []
  const counted = new Set(list.filter((claim) => claim.kind === "count").map((claim) => claim.sentenceIndex))

  return sentences(text).flatMap((sentence) => {
    if (counted.has(sentence.index)) return []
    const quantifier = quantifierIn(sentence.text)
    if (quantifier === undefined) return []
    return [{ quantifier, sentence: sentence.text, sentenceIndex: sentence.index }]
  })
}

/** The sentences whose claims have no evidence, de-duplicated in document order. */
const evidenceGaps = (results: readonly CheckResult[]) => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of results) {
    if (entry.status !== "unverified") continue
    if (seen.has(entry.claim.sentence)) continue
    seen.add(entry.claim.sentence)
    out.push(entry.claim.sentence)
  }
  return out
}

/**
 * Extract, check, and summarise in one call.
 *
 * ```ts
 * const report = await audit("All tests pass in `src/app.ts:12`.", env)
 * report.summary.score       // 0 when nothing could be checked
 * report.missingEvidence     // ["All tests pass in `src/app.ts:12`."]
 * ```
 */
export const audit = async (text: string, env: VerifyEnv = {}): Promise<Audit> => {
  const claims = extract(text)
  const results = await check(claims, env)

  return {
    claims: results,
    summary: summarise(results),
    missingEvidence: evidenceGaps(results),
    flagged: vague(text, claims),
  }
}