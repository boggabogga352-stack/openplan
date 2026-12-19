import { describe, expect, test } from "bun:test"
import { choose, pick, SIMILARITY_AT, similarity } from "@openplan/core/autonomy/consensus/index"
import type { Candidate, Outcome, Pick } from "@openplan/core/autonomy/consensus/index"

const value = (outcome: Outcome<Pick>): Pick => {
  if (!outcome.ok) throw new Error(`expected ok, received ${JSON.stringify(outcome.errors)}`)
  return outcome.value
}

const errors = (outcome: Outcome<Pick>) => {
  if (outcome.ok) throw new Error("expected errors")
  return outcome.errors
}

const jitter = [
  "Retries should use exponential backoff with jitter.",
  "Retries should use exponential backoff and jitter.",
  "Retries should use exponential backoff with jitter applied.",
]

const cache = [
  "The cache should be invalidated on every write.",
  "The cache should be invalidated on every write to disk.",
]

const candidates = (texts: readonly string[], prefix = "c", extra: Partial<Candidate> = {}): Candidate[] =>
  texts.map((text, index) => ({ id: `${prefix}${index + 1}`, text, ...extra }))

const ids = (result: Pick) => result.ranking.map((choice) => choice.id)

describe("similarity", () => {
  test("clusters rephrasings and keeps unrelated answers apart", () => {
    expect(similarity(jitter[0], jitter[1])).toBeGreaterThanOrEqual(SIMILARITY_AT)
    expect(similarity(jitter[0], jitter[2])).toBeGreaterThanOrEqual(SIMILARITY_AT)
    expect(similarity(jitter[0], cache[0])).toBeLessThan(SIMILARITY_AT)
  })
})

describe("pick", () => {
  test("returns a typed error for an empty candidate list", () => {
    const result = pick([])
    expect(result.ok).toBe(false)
    expect(errors(result).map((error) => error._tag)).toEqual(["EmptyInput"])
  })

  test("returns a typed error for duplicate ids", () => {
    const result = pick([
      { id: "same", text: jitter[0] },
      { id: "same", text: jitter[1] },
    ])
    expect(errors(result)).toEqual([{ _tag: "DuplicateId", id: "same" }])
  })

  test("scores with a rubric when a candidate carries no score", () => {
    const result = value(
      pick(
        [
          { id: "vague", text: "Try again later." },
          { id: "partial", text: "Use backoff." },
          { id: "full", text: "Use backoff with jitter." },
        ],
        { rubric: [{ id: "specificity", weight: 1, terms: ["backoff", "jitter"] }] },
      ),
    )

    expect(result.winner?.id).toBe("full")
    expect(ids(result)).toEqual(["full", "partial", "vague"])
    expect(result.ranking.map((choice) => choice.score)).toEqual([1, 0.5, 0])
  })

  test("ranks an explicit score above a larger cluster", () => {
    const result = value(
      pick([
        ...candidates(jitter, "j", { score: 0.2 }),
        { id: "single", text: "The migration needs a rollback plan.", score: 0.9 },
      ]),
    )

    expect(result.winner?.id).toBe("single")
    expect(result.ranking[1]?.members).toEqual(["j1", "j2", "j3"])
  })
})

describe("clustering", () => {
  test("collapses repeated text so a flood cannot outvote distinct answers", () => {
    const result = value(
      choose("majority-vote", [
        ...candidates(jitter, "j"),
        { id: "r1", text: cache[0] },
        { id: "r2", text: cache[0] },
      ]),
    )

    expect(result.winner?.members).toEqual(["j1", "j2", "j3"])
    expect(result.winner?.votes).toBe(3)
    expect(result.ranking[1]?.members).toEqual(["r1", "r2"])
    expect(result.ranking[1]?.votes).toBe(1)
    expect(result.tie).toBe(false)
  })
})

describe("strategies", () => {
  test("majority-vote selects the cluster with the most votes", () => {
    const result = value(choose("majority-vote", [...candidates(jitter, "j"), ...candidates(cache, "c")]))

    expect(result.winner?.id).toBe("j1")
    expect(result.winner?.support).toBe(3)
    expect(result.ranking[1]?.support).toBe(2)
    expect(result.agreement).toBeCloseTo(0.6, 10)
    expect(result.confidence).toBeGreaterThan(0)
  })

  test("borda-count respects each ballot", () => {
    const result = value(
      choose("borda-count", [
        { id: "a", text: jitter[0], ranking: ["a", "b", "c"] },
        { id: "b", text: cache[0], ranking: ["a", "c", "b"] },
        { id: "c", text: "The migration needs a rollback plan.", ranking: ["b", "a", "c"] },
      ]),
    )

    expect(result.winner?.id).toBe("a")
    expect(ids(result)).toEqual(["a", "b", "c"])
    expect(result.ranking.map((choice) => choice.support)).toEqual([2.5, 1.5, 0.5])
  })

  test("unanimous-or-none returns a winner only when every candidate agrees", () => {
    const agreed = value(choose("unanimous-or-none", [{ id: "a", text: jitter[0] }, { id: "b", text: jitter[0] }]))
    expect(agreed.winner?.id).toBe("a")
    expect(agreed.confidence).toBe(1)
    expect(agreed.tie).toBe(false)

    const split = value(choose("unanimous-or-none", [{ id: "a", text: jitter[0] }, { id: "b", text: cache[0] }]))
    expect(split.winner).toBeUndefined()
    expect(split.tie).toBe(true)
    expect(split.tied).toEqual(["a", "b"])
    expect(split.confidence).toBe(0)
  })
})

describe("ties", () => {
  const tied = [
    { id: "x", text: jitter[0], score: 0.7 },
    { id: "y", text: "The migration needs a rollback plan.", score: 0.7 },
  ]

  test("reports tie, ids and zero confidence when supports are equal", () => {
    const result = value(pick(tied))

    expect(result.tie).toBe(true)
    expect(result.tied).toEqual(["x", "y"])
    expect(result.winner?.id).toBe("x")
    expect(result.margin).toBe(0)
    expect(result.confidence).toBe(0)
  })

  test("is deterministic across input order", () => {
    const source = [...candidates(jitter, "j", { score: 0.4 }), ...candidates(cache, "c", { score: 0.4 }), ...tied]
    const forward = value(choose("majority-vote", source))
    const reversed = value(choose("majority-vote", [...source].reverse()))
    const shuffled = value(choose("majority-vote", [source[4], source[0], source[2], source[6], source[1], source[5], source[3]]))

    expect(reversed).toEqual(forward)
    expect(shuffled).toEqual(forward)
  })
})