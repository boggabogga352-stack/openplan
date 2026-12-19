import { describe, expect, test } from "bun:test"
import { Quality } from "@openplan/core/autonomy/quality/index"
import type { CriterionID, Score } from "@openplan/core/autonomy/quality/index"

const criterion = (result: Score, id: CriterionID) => {
  const score = result.scores.find((entry) => entry.id === id)

  if (score === undefined) throw new Error(`missing criterion ${id}`)

  return score
}

const vague = "Maybe it's probably fine, etc. It might work. I think it should be okay. Not sure though."

const concrete = [
  "## Result",
  "",
  "Bumped the retry budget in `packages/core/src/model-retry.ts:41` from 5 to 10 attempts and capped each delay at 15s.",
  "",
  "1. Run `bun install` to refresh the lockfile.",
  "2. Run `bun test packages/core/test/model-retry.test.ts` to confirm the retry test passes.",
  "3. Run `bun run typecheck` and confirm exit code 0.",
  "",
  "Verified with `bun test`: 14 tests pass, typecheck exited 0, and `git status` shows only the two touched files.",
].join("\n")

const task = "How do I install the package? Which config keys are required? What does the deploy command output?"

const partial =
  "Install the package with `bun add openplan`. The install step resolves dependencies and writes a lockfile."

const complete = [
  "Install the package with `bun add openplan`; the install step resolves dependencies and writes a lockfile.",
  "",
  "The config keys `model` and `retryBudget` are required in `openplan.json`.",
  "",
  "The deploy command prints the release URL, and its output is a JSON manifest with one entry per target.",
  "",
  "Verified by running `bun add openplan` and `openplan deploy --dry-run`, whose output listed one entry.",
].join("\n")

const repeatedSentence =
  "Run `bun test` and confirm exit code 0. The retry budget is 10 attempts in `packages/core/src/model-retry.ts:41`."

const repeated = Array.from({ length: 4 }, () => repeatedSentence).join(" ")

const distinct = [
  repeatedSentence,
  "The delay cap lives in `packages/core/src/model-retry.ts:88` and is set to 15s.",
  "Retries stop after `MAX_RETRIES` attempts so a dead provider cannot stall the session.",
  "Typecheck passed with exit code 0 after the change.",
].join(" ")

describe("quality rubric", () => {
  test("exposes the default criteria with weights summing to one", () => {
    const rubric = Quality.rubric()

    expect(rubric.map((entry) => entry.id)).toEqual([
      "specificity",
      "completeness",
      "actionability",
      "correctness-signals",
      "concision",
    ])
    expect(rubric.reduce((sum, entry) => sum + entry.weight, 0)).toBeCloseTo(1, 10)

    for (const entry of rubric) expect(entry.description.length).toBeGreaterThan(20)
  })

  test("returns a copy that cannot change the shared rubric", () => {
    const copy = Quality.rubric().map((entry) => ({ ...entry, weight: 0 }))

    expect(copy[0]?.weight).toBe(0)
    expect(Quality.rubric()[0]?.weight).toBe(0.25)
  })
})

describe("quality scoring", () => {
  test("a vague answer scores low and produces improvement hints", () => {
    const result = Quality.score(vague)

    expect(result.total).toBeLessThan(0.4)
    expect(result.verdict).toBe("reject")
    expect(criterion(result, "specificity").score).toBeLessThan(0.35)
    expect(criterion(result, "specificity").reason).toContain("vague term")
    expect(result.improvements.some((hint) => hint.includes("vague terms"))).toBe(true)
    expect(result.improvements.some((hint) => hint.includes("verification evidence"))).toBe(true)
    expect(result.improvements.some((hint) => hint.includes("Expand the answer"))).toBe(true)
  })

  test("a concrete answer with commands and evidence scores high", () => {
    const result = Quality.score(concrete)

    expect(result.total).toBeGreaterThanOrEqual(0.8)
    expect(result.verdict).toBe("accept")
    expect(criterion(result, "actionability").score).toBeGreaterThanOrEqual(0.8)
    expect(criterion(result, "correctness-signals").score).toBeGreaterThanOrEqual(0.8)
    expect(criterion(result, "completeness").reason).toContain("heading")
    expect(result.improvements).toEqual([])
  })

  test("repetition lowers concision and the weighted total", () => {
    const repeatedResult = Quality.score(repeated)
    const distinctResult = Quality.score(distinct)

    expect(criterion(repeatedResult, "concision").score).toBeLessThan(
      criterion(distinctResult, "concision").score - 0.5,
    )
    expect(criterion(repeatedResult, "concision").reason).toContain("repeat")
    expect(repeatedResult.total).toBeLessThan(distinctResult.total)
    expect(repeatedResult.improvements.some((hint) => hint.includes("repeated"))).toBe(true)
  })

  test("a task with three sub-questions and one answered is penalised", () => {
    const result = Quality.score(partial, { task })
    const answered = Quality.score(complete, { task })

    expect(criterion(result, "completeness").score).toBeLessThan(0.4)
    expect(criterion(result, "completeness").reason).toContain("1/3 sub-question")
    expect(criterion(answered, "completeness").score).toBeGreaterThan(criterion(result, "completeness").score + 0.3)
    expect(result.improvements.some((hint) => hint.includes("unanswered sub-question"))).toBe(true)
    expect(result.improvements.some((hint) => hint.includes("config keys"))).toBe(true)
  })

  test("a task that implies code penalises prose without commands", () => {
    const result = Quality.score("The parser now skips blank lines and the bug is resolved.", {
      task: "Fix the bug in the parser",
    })

    expect(criterion(result, "actionability").score).toBeLessThanOrEqual(0.45)
    expect(criterion(result, "actionability").reason).toContain("calls for code")
    expect(result.improvements.some((hint) => hint.includes("exact code or commands"))).toBe(true)
  })

  test("an empty answer is rejected with a single hint", () => {
    const result = Quality.score("   \n  ")

    expect(result.total).toBe(0)
    expect(result.verdict).toBe("reject")
    expect(result.improvements).toHaveLength(1)
  })

  test("a one-criterion rubric reports that criterion's score as the total", () => {
    const full = Quality.score(concrete)
    const result = Quality.score(concrete, {
      rubric: [{ id: "concision", weight: 1, description: "Only brevity." }],
    })

    expect(result.scores).toHaveLength(1)
    expect(result.total).toBe(criterion(full, "concision").score)
  })

  test("scores are deterministic for the same input", () => {
    const first = Quality.score(partial, { task })
    const second = Quality.score(partial, { task })

    expect(second).toEqual(first)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(first.total).toBeCloseTo(
      first.scores.reduce((sum, entry) => sum + entry.weight * entry.score, 0),
      4,
    )
  })
})

describe("quality verdict", () => {
  test("bands totals into accept, revise and reject", () => {
    expect(Quality.verdict(1)).toBe("accept")
    expect(Quality.verdict(0.75)).toBe("accept")
    expect(Quality.verdict(0.7499)).toBe("revise")
    expect(Quality.verdict(0.5)).toBe("revise")
    expect(Quality.verdict(0.4999)).toBe("reject")
    expect(Quality.verdict(0)).toBe("reject")
  })

  test("a scored answer carries the verdict its total implies", () => {
    for (const result of [Quality.score(vague), Quality.score(concrete), Quality.score(partial, { task })]) {
      expect(result.verdict).toBe(Quality.verdict(result.total))
    }
  })
})
