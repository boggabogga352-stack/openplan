import { describe, expect, test } from "bun:test"
import { aggregateFindings, consensus, tally } from "@openplan/core/nexus/vote"
import type { Finding, Opinion } from "@openplan/core/nexus/vote"

const approve = (voter: string, confidence = 1, notes?: string): Opinion => ({
  voter,
  verdict: "approve",
  confidence,
  notes,
})

const reject = (voter: string, confidence = 1, notes?: string): Opinion => ({
  voter,
  verdict: "reject",
  confidence,
  notes,
})

const abstain = (voter: string, confidence = 1, notes?: string): Opinion => ({
  voter,
  verdict: "abstain",
  confidence,
  notes,
})

const retry = "Retries should use exponential backoff with jitter."
const retryAnd = "Retries should use exponential backoff and jitter."
const retryApplied = "Retries should use exponential backoff with jitter applied."
const cache = "Cache invalidation must happen on every write."

const voters = (findings: Finding[]) => findings.map((finding) => finding.voters)
const texts = (findings: Finding[]) => findings.map((finding) => finding.text)

describe("tally", () => {
  test("unanimous approval", () => {
    const result = tally([approve("a"), approve("b"), approve("c")])

    expect(result.decision).toBe("approve")
    expect(result.score).toBe(1)
    expect(result.approvals).toBe(3)
    expect(result.rejections).toBe(0)
    expect(result.abstentions).toBe(0)
    expect(result.dissent).toEqual([])
  })

  test("unanimous rejection", () => {
    const result = tally([reject("a"), reject("b")])

    expect(result.decision).toBe("reject")
    expect(result.score).toBe(-1)
    expect(result.rejections).toBe(2)
    expect(result.dissent).toEqual([])
  })

  test("a tie is inconclusive", () => {
    const result = tally([approve("a"), reject("b")])

    expect(result.decision).toBe("inconclusive")
    expect(result.score).toBe(0)
    expect(result.approvals).toBe(1)
    expect(result.rejections).toBe(1)
  })

  test("abstentions count but do not enter the denominator", () => {
    const result = tally([approve("a"), approve("b"), abstain("c"), abstain("d"), abstain("e")])

    expect(result.decision).toBe("approve")
    expect(result.score).toBe(1)
    expect(result.approvals).toBe(2)
    expect(result.rejections).toBe(0)
    expect(result.abstentions).toBe(3)
  })

  test("confidence weights each vote", () => {
    const result = tally([approve("a", 1), reject("b", 0.25)])

    expect(result.score).toBeCloseTo(0.6, 10)
    expect(result.decision).toBe("approve")
    expect(result.approvals).toBe(1)
    expect(result.rejections).toBe(1)
  })

  test("confidence can overturn a raw majority", () => {
    const result = tally([
      approve("a", 0.1, "a: looks fine to me"),
      approve("b", 0.1, "b: also fine"),
      reject("c", 1, "c: crashes on empty input"),
    ])

    expect(result.score).toBeCloseTo(-0.6666667, 6)
    expect(result.decision).toBe("reject")
    expect(result.approvals).toBe(2)
    expect(result.rejections).toBe(1)
    expect(result.dissent).toEqual(["a: looks fine to me", "b: also fine"])
  })

  test("custom weights change the score", () => {
    const result = tally([approve("a"), reject("b")], { a: 2, b: 1 })

    expect(result.score).toBeCloseTo(1 / 3, 10)
    expect(result.decision).toBe("inconclusive")
  })

  test("a zero weight removes a voter's influence", () => {
    const result = tally([approve("a", 1, "not counted"), reject("b")], { a: -5 })

    expect(result.decision).toBe("reject")
    expect(result.score).toBe(-1)
    expect(result.approvals).toBe(1)
    expect(result.dissent).toEqual(["not counted"])
  })

  test("confidence is clamped to 0..1", () => {
    const result = tally([approve("a", 10), reject("b", -4)])

    expect(result.score).toBe(1)
    expect(result.decision).toBe("approve")
    expect(result.approvals).toBe(1)
    expect(result.rejections).toBe(1)
  })

  test("weights are clamped to 0..2", () => {
    const result = tally([approve("a"), reject("b")], { a: 9, b: 1 })

    expect(result.score).toBeCloseTo(1 / 3, 10)
    expect(result.decision).toBe("inconclusive")
  })

  test("dissent collects minority notes when approving", () => {
    const result = tally([
      approve("a"),
      approve("b"),
      approve("d"),
      reject("c", 1, "  flaky   integration test  "),
    ])

    expect(result.decision).toBe("approve")
    expect(result.dissent).toEqual(["flaky integration test"])
  })

  test("dissent collects minority notes when rejecting", () => {
    const result = tally([
      reject("a"),
      reject("b"),
      reject("d"),
      approve("c", 1, "the retry budget is sufficient"),
      abstain("e", 1, "no opinion"),
    ])

    expect(result.decision).toBe("reject")
    expect(result.dissent).toEqual(["the retry budget is sufficient"])
  })

  test("empty opinions are inconclusive", () => {
    const result = tally([])

    expect(result.decision).toBe("inconclusive")
    expect(result.score).toBe(0)
    expect(result.approvals).toBe(0)
    expect(result.rejections).toBe(0)
    expect(result.abstentions).toBe(0)
    expect(result.dissent).toEqual([])
    expect(result.summary).toContain("inconclusive")
  })

  test("summary is a single readable line", () => {
    const result = tally([approve("a"), approve("b"), reject("c")])

    expect(result.summary).not.toContain("\n")
    expect(result.summary).toContain("approve")
    expect(result.summary).toContain("2 approve")
    expect(result.summary).toContain("1 reject")
    expect(result.summary).toContain("score")
  })
})

describe("aggregateFindings", () => {
  test("merges near-duplicate findings into one", () => {
    const findings = aggregateFindings([
      { author: "alice", findings: [retry] },
      { author: "bob", findings: [retryAnd] },
      { author: "carol", findings: [retryApplied] },
    ])

    expect(findings).toHaveLength(1)
    expect(findings[0].support).toBe(3)
    expect(findings[0].voters).toEqual(["alice", "bob", "carol"])
    expect([retry, retryAnd, retryApplied]).toContain(findings[0].text)
  })

  test("keeps unrelated findings separate", () => {
    const findings = aggregateFindings([
      { author: "alice", findings: [retry] },
      { author: "bob", findings: [cache] },
    ])

    expect(findings).toHaveLength(2)
    expect(texts(findings)).toContain(cache)
    expect(findings.every((finding) => finding.support === 1)).toBe(true)
  })

  test("support counts distinct voters, not duplicate findings", () => {
    const findings = aggregateFindings([{ author: "alice", findings: [retry, retryAnd] }])

    expect(findings).toHaveLength(1)
    expect(findings[0].support).toBe(1)
    expect(findings[0].voters).toEqual(["alice"])
  })

  test("clusters transitively across three reports", () => {
    const findings = aggregateFindings([
      { author: "alice", findings: [retry] },
      { author: "bob", findings: [retryAnd, cache] },
      { author: "carol", findings: [retryApplied] },
    ])

    expect(findings).toHaveLength(2)
    expect(findings[0].support).toBe(3)
    expect(texts(findings)[1]).toBe(cache)
  })

  test("the threshold can prevent a merge", () => {
    const merged = aggregateFindings([
      { author: "alice", findings: [retry] },
      { author: "bob", findings: [retryApplied] },
    ])
    const split = aggregateFindings(
      [
        { author: "alice", findings: [retry] },
        { author: "bob", findings: [retryApplied] },
      ],
      0.95,
    )

    expect(merged).toHaveLength(1)
    expect(split).toHaveLength(2)
  })

  test("orders by support then text and is input-order independent", () => {
    const reports = [
      { author: "alice", findings: [retry, cache] },
      { author: "bob", findings: [retryAnd] },
      { author: "carol", findings: [cache] },
    ]
    const expected = aggregateFindings(reports)
    const shuffled = aggregateFindings([reports[2], reports[0], reports[1]])

    expect(expected).toEqual(shuffled)
    expect(expected.map((finding) => finding.support)).toEqual([2, 2])
    expect(texts(expected)[0].startsWith("Cache")).toBe(true)
    expect(voters(expected)[1]).toEqual(["alice", "bob"])
  })

  test("ignores blank findings", () => {
    const findings = aggregateFindings([
      { author: "alice", findings: ["", "   "] },
      { author: "bob", findings: [cache] },
    ])

    expect(findings).toHaveLength(1)
    expect(findings[0].voters).toEqual(["bob"])
  })

  test("empty reports produce no findings", () => {
    expect(aggregateFindings([])).toEqual([])
  })
})

describe("consensus", () => {
  const reports = [
    { author: "alice", findings: [retry, cache] },
    { author: "bob", findings: [retryAnd] },
    { author: "carol", findings: [cache] },
  ]

  test("filters findings below minSupport", () => {
    const result = consensus(reports, { minSupport: 2 })

    expect(result.findings).toHaveLength(2)
    expect(result.findings.every((finding) => finding.support >= 2)).toBe(true)
  })

  test("minSupport drops singleton findings", () => {
    const result = consensus([
      { author: "alice", findings: [retry] },
      { author: "bob", findings: [retryAnd] },
      { author: "carol", findings: [cache] },
    ], { minSupport: 2 })

    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].support).toBe(2)
    expect(result.text).toContain("[support 2]")
    expect(result.text).not.toContain("Cache")
  })

  test("renders a single line of agreed findings", () => {
    const result = consensus(reports)

    expect(result.text).not.toContain("\n")
    expect(result.text).toContain("[support 2]")
    expect(result.text).toContain("Cache invalidation")
  })

  test("empty consensus has a stable placeholder", () => {
    expect(consensus([])).toEqual({ findings: [], text: "no consensus findings" })
  })
})
