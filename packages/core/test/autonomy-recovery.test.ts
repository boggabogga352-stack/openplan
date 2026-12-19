import { describe, expect, it } from "bun:test"
import {
  backoff,
  BASE_DELAY_MS,
  type Class,
  Classes,
  classify,
  decide,
  HARD_MAX_DELAY_MS,
  MAX_DELAY_MS,
  type Context,
  type Failure as FailureInput,
} from "../src/autonomy/recovery"

const failure = (message: string, extra: Partial<FailureInput> = {}): FailureInput => ({
  message,
  attempt: 1,
  ...extra,
})

describe("Recovery.classify", () => {
  const cases: ReadonlyArray<{
    name: string
    input: FailureInput
    expected: Class
    matched: string
  }> = [
    { name: "rate limit", input: failure("Too Many Requests", { kind: "429" }), expected: "transient", matched: "rate-limited" },
    { name: "dropped socket", input: failure("socket hang up"), expected: "transient", matched: "unreachable" },
    { name: "bad gateway", input: failure("upstream error: bad gateway", { kind: "502" }), expected: "transient", matched: "unreachable" },
    { name: "access denied", input: failure("permission denied", { kind: "EACCES" }), expected: "permission", matched: "permission-denied" },
    { name: "unauthorized", input: failure("401 Unauthorized: token expired"), expected: "permission", matched: "permission-denied" },
    { name: "oversized context", input: failure("context length exceeded"), expected: "invalid-input", matched: "oversized-input" },
    { name: "too large body", input: failure("request entity too large", { kind: "413" }), expected: "invalid-input", matched: "oversized-input" },
    { name: "bad arguments", input: failure("invalid argument: expected number", { kind: "EINVAL" }), expected: "invalid-input", matched: "invalid-input" },
    { name: "missing file", input: failure("ENOENT: no such file or directory"), expected: "not-found", matched: "not-found" },
    { name: "stale write", input: failure("file already exists"), expected: "conflict", matched: "conflict" },
    { name: "out of disk", input: failure("no space left on device", { kind: "ENOSPC" }), expected: "exhausted", matched: "resource-exhausted" },
    { name: "unrecognized", input: failure("the flux capacitor wobbled"), expected: "unknown", matched: "fallback" },
  ]

  for (const item of cases) {
    it(`maps ${item.name} to ${item.expected}`, () => {
      const result = classify(item.input)
      expect(result.class).toBe(item.expected)
      expect(result.matched).toBe(item.matched)
      expect(result.attempt).toBe(item.input.attempt)
      expect(result.message).toBe(item.input.message)
      expect(result.confidence).toBeGreaterThan(0)
      expect(result.confidence).toBeLessThanOrEqual(1)
    })
  }

  it("prefers the safer family when a message mixes signals", () => {
    const result = classify(failure("403 Forbidden: please try again later"))
    expect(result.class).toBe("permission")
    expect(result.matched).toBe("permission-denied")
  })

  it("scores exact codes above prose matches", () => {
    const exact = classify(failure("permission denied", { kind: "EACCES" }))
    const prose = classify(failure("permission denied"))
    expect(exact.confidence).toBeGreaterThan(prose.confidence)
  })

  it("is deterministic for the same failure", () => {
    const input = failure("connection reset by peer", { attempt: 3, toolName: "fetch" })
    expect(classify(input)).toEqual(classify(input))
  })

  it("normalizes a nonsensical attempt and carries the tool name", () => {
    const result = classify(failure("boom", { attempt: 0, toolName: "shell" }))
    expect(result.attempt).toBe(1)
    expect(result.toolName).toBe("shell")
  })

  it("classifies every case as a known family", () => {
    const known = new Set<string>(Classes)
    for (const item of cases) expect(known.has(classify(item.input).class)).toBe(true)
  })
})

describe("Recovery.decide", () => {
  const decideFor = (input: FailureInput, context: Context = {}) => decide(classify(input), context)

  const matrix: ReadonlyArray<{ name: string; input: FailureInput; action: string }> = [
    { name: "transient", input: failure("timed out"), action: "retry" },
    { name: "permission", input: failure("permission denied"), action: "request-permission" },
    { name: "invalid input", input: failure("invalid argument"), action: "fix-input" },
    { name: "oversized input", input: failure("payload too large"), action: "retry-with-shorter-input" },
    { name: "not found", input: failure("no such file"), action: "replan" },
    { name: "conflict", input: failure("file already exists"), action: "replan" },
    { name: "exhausted", input: failure("out of memory"), action: "escalate" },
    { name: "unknown", input: failure("the flux capacitor wobbled"), action: "retry" },
  ]

  for (const item of matrix) {
    it(`maps ${item.name} to ${item.action}`, () => {
      const decision = decideFor(item.input)
      expect(decision.action).toBe(item.action as typeof decision.action)
      expect(decision.attempt).toBe(1)
      expect(decision.class).toBe(classify(item.input).class)
      expect(decision.matched).toBe(classify(item.input).matched)
      if (decision.action === "retry" || decision.action === "retry-with-shorter-input") {
        expect(decision.backoffMs).toBeGreaterThan(0)
      } else {
        expect(decision.backoffMs).toBe(0)
      }
    })
  }

  it("escalates a transient failure at the attempt ceiling", () => {
    const decision = decideFor(failure("timed out", { attempt: 5 }))
    expect(decision.action).toBe("escalate")
    expect(decision.backoffMs).toBe(0)
    expect(decision.guidance).toContain("hand off")
  })

  it("escalates when a caller lowers maxAttempts", () => {
    const retry = decideFor(failure("timed out", { attempt: 1 }), { maxAttempts: 2 })
    const ceiling = decideFor(failure("timed out", { attempt: 2 }), { maxAttempts: 2 })
    expect(retry.action).toBe("retry")
    expect(ceiling.action).toBe("escalate")
  })

  it("never lets maxAttempts push past the hard ceiling", () => {
    expect(decideFor(failure("timed out", { attempt: 11 }), { maxAttempts: 100 }).action).toBe("retry")
    expect(decideFor(failure("timed out", { attempt: 12 }), { maxAttempts: 100 }).action).toBe("escalate")
  })

  it("repeats a terminal decision as give-up once escalated", () => {
    const decision = decideFor(failure("timed out", { attempt: 5 }), { escalated: true })
    expect(decision.action).toBe("give-up")
    expect(decision.guidance).toContain("Give up")
  })

  it("bounds shorter-input retries and then escalates", () => {
    const actions = [1, 2, 3, 4].map((attempt) => decideFor(failure("context length exceeded", { attempt })).action)
    expect(actions).toEqual(["retry-with-shorter-input", "retry-with-shorter-input", "escalate", "escalate"])
  })

  it("does not retry an unknown failure forever", () => {
    const actions = Array.from({ length: 12 }, (_, index) =>
      decideFor(failure("the flux capacitor wobbled", { attempt: index + 1 })).action,
    )
    expect(actions.filter((action) => action === "retry")).toHaveLength(1)
    expect(actions.slice(1).every((action) => action === "escalate")).toBe(true)
  })

  it("never auto-retries a permission failure, even at the ceiling", () => {
    for (const escalated of [false, true]) {
      for (let attempt = 1; attempt <= 12; attempt++) {
        const decision = decideFor(failure("permission denied", { attempt, toolName: "read" }), { escalated })
        expect(decision.action).toBe("request-permission")
        expect(decision.backoffMs).toBe(0)
        expect(decision.guidance).toContain("Do not retry")
      }
    }
  })

  it("does not auto-retry exhausted resources", () => {
    for (let attempt = 1; attempt <= 12; attempt++) {
      const decision = decideFor(failure("quota exceeded", { attempt }))
      expect(["escalate", "give-up"]).toContain(decision.action)
    }
  })

  it("orders backoff gaps by attempt and keeps them bounded", () => {
    const random = () => 0.5
    const gaps = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) =>
      decideFor(failure("timed out", { attempt }), { random, baseDelayMs: 100, maxDelayMs: 1_000, maxAttempts: 12 }),
    )
    for (let index = 1; index < gaps.length; index++) {
      expect(gaps[index]!.backoffMs).toBeGreaterThanOrEqual(gaps[index - 1]!.backoffMs)
    }
    for (const gap of gaps) {
      expect(gap.backoffMs).toBeGreaterThan(0)
      expect(gap.backoffMs).toBeLessThanOrEqual(1_000)
    }
    expect(gaps.at(-1)!.backoffMs).toBe(750)
  })

  it("reports the same wait in the guidance as in the decision", () => {
    const random = () => 0.25
    const decision = decideFor(failure("timed out", { attempt: 2, toolName: "grep" }), { random })
    expect(decision.guidance).toContain(`${decision.backoffMs}ms`)
    expect(decision.guidance).toContain("grep")
  })

  it("gives every decision actionable guidance", () => {
    const samples: FailureInput[] = [
      failure("timed out"),
      failure("permission denied"),
      failure("invalid argument"),
      failure("payload too large"),
      failure("no such file"),
      failure("file already exists"),
      failure("out of memory"),
      failure("the flux capacitor wobbled"),
    ]
    for (const sample of samples) {
      for (let attempt = 1; attempt <= 12; attempt++) {
        for (const escalated of [false, true]) {
          const input = { ...sample, attempt }
          const decision = decideFor(input, { escalated })
          expect(decision.guidance.trim().length).toBeGreaterThan(20)
          expect(decision.class).toBe(classify(input).class)
        }
      }
    }
  })
})

describe("Recovery.backoff", () => {
  it("grows exponentially from the base delay", () => {
    const values = [1, 2, 3, 4].map((attempt) => backoff({ attempt, random: () => 0 }))
    expect(values).toEqual([250, 500, 1_000, 2_000])
  })

  it("keeps full-jitter bounds at the extreme samples", () => {
    for (const attempt of [1, 2, 3, 4]) {
      const raw = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1))
      expect(backoff({ attempt, random: () => 0 })).toBe(raw / 2)
      expect(backoff({ attempt, random: () => 0.999999 })).toBeLessThanOrEqual(raw)
    }
  })

  it("caps every gap, including absurd attempts", () => {
    expect(backoff({ attempt: 64, random: () => 1 })).toBe(MAX_DELAY_MS)
    expect(backoff({ attempt: 10, maxDelayMs: 4_000, random: () => 1 })).toBe(4_000)
    expect(backoff({ attempt: 1_000, maxDelayMs: 10_000_000, random: () => 1 })).toBe(HARD_MAX_DELAY_MS)
  })

  it("never returns a negative or non-finite gap", () => {
    for (const attempt of [-5, 0, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const gap = backoff({ attempt, random: () => -1 })
      expect(Number.isFinite(gap)).toBe(true)
      expect(gap).toBeGreaterThanOrEqual(0)
    }
  })
})