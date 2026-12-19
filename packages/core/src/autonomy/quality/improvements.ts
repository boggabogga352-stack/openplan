import type { TextAnalysis } from "./analysis.js"
import { coverage, type TaskAnalysis } from "./task.js"
import type { CriterionID, CriterionScore } from "./types.js"

const quoted = (values: readonly string[], limit = 4) => values.slice(0, limit).join(", ")

const shorten = (text: string, limit = 80) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

/**
 * Turn measurements into actions a subagent can take before returning. Hints are ordered by how much they would raise
 * the total: fixing vagueness and missing requirements first, then missing evidence, then polishing length and style.
 */
export const suggest = (
  analysis: TextAnalysis,
  task: TaskAnalysis,
  scores: readonly CriterionScore[],
): readonly string[] => {
  const scoreOf = (id: CriterionID) => scores.find((score) => score.id === id)?.score ?? 1
  const covered = coverage(analysis.words, task)
  const missingCode = task.impliesCode && analysis.commands.length === 0 && analysis.codeBlocks === 0
  const hints: string[] = []

  if (analysis.hedgeCount > 0) {
    hints.push(`Replace vague terms (${quoted(analysis.hedges)}) with concrete facts, measurements, or named sources.`)
  }

  const anchors = analysis.paths.length + analysis.identifiers.length + analysis.inline.length + analysis.numbers.length
  if (scoreOf("specificity") < 0.6 && anchors < 3) {
    hints.push(
      "Add concrete anchors: file paths with line numbers, identifiers, versions, or numbers instead of general claims.",
    )
  }

  if (covered.missing.length > 0) {
    const list = covered.missing.map((question) => `"${shorten(question)}"`).join("; ")
    hints.push(`Answer ${covered.missing.length} unanswered sub-question(s): ${list}.`)
  }

  if (missingCode) {
    hints.push(
      "Show the exact code or commands the task calls for; the answer describes work without showing how to run it.",
    )
  }

  if (analysis.wordCount < task.expectedWords * 0.6) {
    hints.push(`Expand the answer toward ~${task.expectedWords} words; it currently has ${analysis.wordCount}.`)
  }

  if (analysis.repetition >= 0.25 || analysis.duplicateSentences > 0) {
    hints.push(
      `Remove repeated sentences or phrases (${Math.round(analysis.repetition * 100)}% of 3-word windows repeat, ${analysis.duplicateSentences} duplicate sentence(s)).`,
    )
  }

  if (analysis.verification.length === 0) {
    hints.push(
      "Report verification evidence: the tests you ran, the commands you executed, and the output or exit code you observed.",
    )
  }

  if (analysis.absolutes.length > 0 && analysis.verification.length === 0) {
    hints.push(`Avoid unqualified claims (${quoted(analysis.absolutes)}); state what was actually observed.`)
  }

  if (analysis.filler.length >= 2) {
    hints.push(`Cut filler phrases (${quoted(analysis.filler)}) so each sentence carries information.`)
  }

  if (analysis.avgSentenceWords > 35) {
    hints.push("Split long sentences so one idea lands per sentence.")
  }

  if (scoreOf("actionability") < 0.5 && !missingCode) {
    hints.push("Add ordered next steps or the exact edits needed so the reader can act without guessing.")
  }

  return hints
}
