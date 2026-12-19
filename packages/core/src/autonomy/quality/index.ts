export * as Quality from "./index.js"

import { analyze } from "./analysis.js"
import { evaluate } from "./heuristics.js"
import { suggest } from "./improvements.js"
import { DEFAULT_RUBRIC } from "./rubric.js"
import { readTask } from "./task.js"
import type { Score, ScoreOptions, Verdict } from "./types.js"

export { DEFAULT_RUBRIC, rubric } from "./rubric.js"
export type { Criterion, CriterionID, CriterionScore, Score, ScoreOptions, Verdict } from "./types.js"

/** A total at or above this is safe to return without another pass. */
export const ACCEPT_AT = 0.75

/** Below this, the answer needs rework rather than a touch-up. */
export const REVISE_AT = 0.5

/** Map a weighted total to the recommended action. Thresholds are inclusive at the bottom of each band. */
export const verdict = (total: number): Verdict => {
  if (total >= ACCEPT_AT) return "accept"
  if (total >= REVISE_AT) return "revise"

  return "reject"
}

/**
 * Grade a candidate answer against the rubric without a model. Every number comes from counts over `text`, and every
 * improvement hint names the measurement that produced it, so repeated calls with the same input are identical.
 */
export const score = (text: string, options: ScoreOptions = {}): Score => {
  const definition = options.rubric ?? DEFAULT_RUBRIC
  const analysis = analyze(text)
  const task = readTask(options.task)

  if (analysis.wordCount === 0) {
    return {
      scores: definition.map((criterion) => ({
        id: criterion.id,
        weight: 0,
        score: 0,
        reason: "No content to score.",
      })),
      total: 0,
      verdict: "reject",
      improvements: ["Write an answer that addresses the task before checking it."],
    }
  }

  const evaluation = evaluate(analysis, task, definition)
  const improvements = suggest(analysis, task, evaluation.scores)

  return {
    scores: evaluation.scores,
    total: evaluation.total,
    verdict: verdict(evaluation.total),
    improvements,
  }
}
