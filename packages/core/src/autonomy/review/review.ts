/**
 * Review one diff without a model. `review` parses the diff, runs every rule over the parsed files, sorts the findings
 * by file, line and rule id, and scores the result. When the diff cannot be parsed the typed parse error is returned
 * unchanged; nothing here throws on bad input.
 */
import { parse } from "./parse.js"
import { RULES, scan } from "./rules.js"
import { score } from "./score.js"
import type { Finding, ReviewResult, Summary } from "./types.js"

const compare = (left: Finding, right: Finding) => {
  if (left.file !== right.file) return left.file < right.file ? -1 : 1
  if (left.line !== right.line) return left.line - right.line
  if (left.rule !== right.rule) return left.rule < right.rule ? -1 : 1
  if (left.message !== right.message) return left.message < right.message ? -1 : 1
  return 0
}

const dedupe = (findings: readonly Finding[]) =>
  findings.filter((finding, index) => {
    const previous = findings[index - 1]
    return (
      previous === undefined ||
      previous.file !== finding.file ||
      previous.line !== finding.line ||
      previous.rule !== finding.rule ||
      previous.message !== finding.message
    )
  })

const summarize = (findings: readonly Finding[], files: number, additions: number, deletions: number): Summary => ({
  score: score(findings),
  blockers: findings.filter((finding) => finding.severity === "blocker").length,
  warnings: findings.filter((finding) => finding.severity === "warning").length,
  nits: findings.filter((finding) => finding.severity === "nit").length,
  files,
  additions,
  deletions,
})

/** Parse and review a unified diff. Findings are sorted by file, then line, then rule id. */
export const review = (diff: string): ReviewResult => {
  const parsed = parse(diff)
  if (!parsed.ok) return parsed

  const findings: Finding[] = []
  for (const file of parsed.files) {
    const context = scan(file)
    for (const rule of RULES) {
      for (const draft of rule.apply(context)) {
        findings.push({
          rule: rule.id,
          severity: rule.severity,
          file: file.file,
          line: draft.line,
          message: draft.message,
          ...(draft.snippet === undefined ? {} : { snippet: draft.snippet }),
          ...(draft.side === undefined ? {} : { side: draft.side }),
        })
      }
    }
  }

  const ordered = dedupe(findings.sort(compare))
  const additions = parsed.files.reduce((total, file) => total + file.additions, 0)
  const deletions = parsed.files.reduce((total, file) => total + file.deletions, 0)

  return {
    ok: true,
    files: parsed.files,
    findings: ordered,
    summary: summarize(ordered, parsed.files.length, additions, deletions),
  }
}
