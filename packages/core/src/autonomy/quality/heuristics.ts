import type { TextAnalysis } from "./analysis.js"
import { coverage, type TaskAnalysis } from "./task.js"
import type { Criterion, CriterionID, CriterionScore } from "./types.js"

interface Measurement {
  readonly score: number
  readonly reason: string
}

export interface Evaluation {
  readonly scores: readonly CriterionScore[]
  readonly total: number
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

const round = (value: number, places: number) => {
  const factor = 10 ** places

  return Math.round(value * factor) / factor
}

const quoted = (values: readonly string[], limit = 4) => values.slice(0, limit).join(", ")

const verificationSummary = (analysis: TextAnalysis) => {
  if (analysis.verification.length === 0)
    return "no verification evidence (no tests, commands, exit codes, or observed output)"

  return `${analysis.verification.length} distinct verification signal(s)`
}

/**
 * Each criterion is a documented formula over counts from `analyze`, not a model judgement. The formulas are written so
 * that adding real evidence raises a score and adding hedges, repetition or padding lowers it, with no hidden state.
 */
const measure = (id: CriterionID, analysis: TextAnalysis, task: TaskAnalysis): Measurement => {
  switch (id) {
    // Baseline 0.5, up to 0.4 for six concrete anchors, and up to 0.35 lost once three vague terms appear.
    case "specificity": {
      const anchors =
        analysis.paths.length + analysis.identifiers.length + analysis.inline.length + analysis.numbers.length
      const score = clamp01(0.5 + 0.4 * clamp01(anchors / 6) - 0.35 * clamp01(analysis.hedgeCount / 3))
      const hedges =
        analysis.hedgeCount === 0
          ? "no vague terms"
          : `${analysis.hedgeCount} vague term(s) (${quoted(analysis.hedges)})`

      return {
        score,
        reason: `${anchors} concrete anchor(s) (paths, identifiers, inline code, numbers) and ${hedges} in ${analysis.wordCount} words.`,
      }
    }

    // Length against the task's expected size and document structure; with sub-questions, coverage carries 0.4 and
    // length only 0.3, because an answer that skips a requirement is incomplete no matter how long it is.
    case "completeness": {
      const covered = coverage(analysis.words, task)
      const length = clamp01(analysis.wordCount / task.expectedWords)
      const structure = clamp01((analysis.headings + analysis.listItems) / 4)
      const score =
        task.questions.length === 0
          ? clamp01(0.1 + 0.5 * length + 0.4 * structure)
          : clamp01(0.1 + 0.3 * length + 0.2 * structure + 0.4 * covered.ratio)
      const scope =
        task.questions.length === 0
          ? "no sub-questions were asked"
          : `${covered.answered.length}/${task.questions.length} sub-question(s) answered`

      return {
        score,
        reason: `${scope}; ${analysis.wordCount} words against ~${task.expectedWords} expected; ${analysis.headings} heading(s) and ${analysis.listItems} list item(s).`,
      }
    }

    // Commands cost 0.3, ordered steps 0.2, instruction verbs 0.2, named targets 0.15. A task that implies code but
    // shows nothing runnable cannot exceed 0.45, however well it is written.
    case "actionability": {
      const commandScore = clamp01((analysis.commands.length + analysis.codeBlocks * 2) / 2)
      const stepScore = clamp01(analysis.listItems / 3)
      const verbScore = clamp01(analysis.imperatives.length / 3)
      const targetScore = clamp01(analysis.paths.length / 2)
      const uncoded = task.impliesCode && analysis.commands.length === 0 && analysis.codeBlocks === 0
      const raw = 0.15 + 0.3 * commandScore + 0.2 * stepScore + 0.2 * verbScore + 0.15 * targetScore
      const score = clamp01(uncoded ? Math.min(raw, 0.45) : raw)

      return {
        score,
        reason: `${analysis.commands.length} command(s), ${analysis.codeBlocks} code block(s), ${analysis.listItems} step(s), ${analysis.imperatives.length} distinct instruction verb(s)${uncoded ? "; the task calls for code but none is shown" : ""}.`,
      }
    }

    // Verification evidence is worth 0.5, cited lines 0.2, and numbers 0.1; an absolute claim with no evidence costs
    // 0.15, so confident prose cannot outrank a checked answer.
    case "correctness-signals": {
      const verification = clamp01(analysis.verification.length / 2)
      const locations = clamp01(analysis.lineRefs.length / 2)
      const numbers = clamp01(analysis.numbers.length / 3)
      const unsupported = analysis.verification.length === 0 && analysis.absolutes.length > 0
      const raw = 0.2 + 0.5 * verification + 0.2 * locations + 0.1 * numbers - (unsupported ? 0.15 : 0)
      const score = clamp01(raw)

      return {
        score,
        reason: `${verificationSummary(analysis)}; ${analysis.lineRefs.length} cited location(s); ${analysis.numbers.length} number(s)${unsupported ? `; absolute claims (${quoted(analysis.absolutes)}) without evidence` : ""}.`,
      }
    }

    // Text is allowed 12% repeated trigrams for free; beyond that repetition costs up to 0.8. Filler phrases and
    // sentences over 30 words cost 0.15 each.
    case "concision": {
      const repetition = clamp01((analysis.repetition - 0.12) / 0.5)
      const filler = clamp01(analysis.filler.length / 2)
      const verbosity = clamp01((analysis.avgSentenceWords - 30) / 30)
      const score = clamp01(1 - 0.8 * repetition - 0.15 * filler - 0.15 * verbosity)

      return {
        score,
        reason: `${Math.round(analysis.repetition * 100)}% of 3-word windows repeat; ${analysis.duplicateSentences} duplicate sentence(s); ${analysis.filler.length} filler phrase(s); average sentence ${Math.round(analysis.avgSentenceWords)} words.`,
      }
    }
  }
}

/**
 * Score every criterion, normalize the weights to sum to 1, and return the weighted total. A non-positive weight cannot
 * subtract from the total; when every weight is zero the criteria are averaged evenly.
 */
export const evaluate = (analysis: TextAnalysis, task: TaskAnalysis, rubric: readonly Criterion[]): Evaluation => {
  if (rubric.length === 0) return { scores: [], total: 0 }

  const positive = rubric.reduce((sum, criterion) => sum + Math.max(0, criterion.weight), 0)
  const weightOf = (criterion: Criterion) =>
    positive > 0 ? Math.max(0, criterion.weight) / positive : 1 / rubric.length
  const scores = rubric.map((criterion) => {
    const measured = measure(criterion.id, analysis, task)

    return {
      id: criterion.id,
      weight: round(weightOf(criterion), 4),
      score: round(measured.score, 3),
      reason: measured.reason,
    }
  })
  const total = round(
    scores.reduce((sum, score) => sum + score.weight * score.score, 0),
    4,
  )

  return { scores, total }
}
