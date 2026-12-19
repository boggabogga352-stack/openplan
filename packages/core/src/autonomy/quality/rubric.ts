import type { Criterion } from "./types.js"

/**
 * Weights sum to 1 and reflect what makes an agent answer usable by a caller: a specific, complete, runnable answer
 * matters more than polish, while evidence of verification and concision still separate a good answer from a lucky one.
 */
export const DEFAULT_RUBRIC: readonly Criterion[] = [
  {
    id: "specificity",
    weight: 0.25,
    description:
      "Names concrete facts — file paths, identifiers, versions, numbers, exact behaviors — instead of general claims and hedges.",
  },
  {
    id: "completeness",
    weight: 0.25,
    description:
      "Answers every part of the task, including each sub-question, at the depth the task's complexity needs.",
  },
  {
    id: "actionability",
    weight: 0.25,
    description: "Gives the exact commands, edits, or ordered steps a reader needs to reproduce the result.",
  },
  {
    id: "correctness-signals",
    weight: 0.15,
    description:
      "Shows evidence of verification: tests run, commands executed, exit codes, observed output, and cited locations.",
  },
  {
    id: "concision",
    weight: 0.1,
    description: "States each point once, without filler, repetition, or padding beyond what the task needs.",
  },
]

/** The default rubric. Returns a copy so a caller cannot mutate the shared definition. */
export const rubric = (): readonly Criterion[] => DEFAULT_RUBRIC.map((criterion) => ({ ...criterion }))
