import { describe, expect, test } from "bun:test"
import {
  compressSection,
  packContext,
  plan,
  type PackedContext,
  type Section,
} from "@openplan/core/nexus/context"
import { estimateTokens } from "@openplan/core/nexus/text"

const section = (id: string, text: string, priority = 1, extra: Partial<Section> = {}): Section => ({
  id,
  text,
  priority,
  ...extra,
})

const block = (char: string, tokens: number) => char.repeat(tokens * 4)

const ids = (result: PackedContext) => result.kept.map((kept) => kept.id)

describe("Nexus context packing", () => {
  test("respects the token budget", () => {
    const sections = [
      section("a", block("a", 10)),
      section("b", block("b", 20)),
      section("c", block("c", 30)),
      section("d", block("d", 40)),
    ]

    const result = packContext(sections, 60)

    expect(result.tokens).toBeLessThanOrEqual(60)
    expect(result.budget).toBe(60)
    expect(result.dropped).toEqual(["d"])
  })

  test("keeps required sections even when they exceed the budget", () => {
    const sections = [section("rules", block("r", 50), 1, { required: true }), section("extra", block("e", 10))]

    const result = packContext(sections, 30)

    expect(ids(result)).toEqual(["rules"])
    expect(result.kept[0]?.truncated).toBe(false)
    expect(result.tokens).toBe(50)
    expect(result.budget).toBe(30)
    expect(result.utilization).toBeCloseTo(50 / 30)
    expect(result.dropped).toEqual(["extra"])
  })

  test("does not compress required sections", () => {
    const sections = [section("rules", block("r", 1000), 1, { required: true })]

    const result = packContext(sections, 100)

    expect(result.kept).toEqual([{ id: "rules", tokens: 1000, truncated: false }])
    expect(result.text).toBe(sections[0]!.text)
  })

  test("orders optional sections by priority", () => {
    const sections = [section("low", block("l", 10), 1), section("high", block("h", 10), 5)]

    const result = packContext(sections, 10)

    expect(ids(result)).toEqual(["high"])
    expect(result.dropped).toEqual(["low"])
  })

  test("prefers the denser section at equal priority", () => {
    const sections = [section("large", block("l", 20)), section("small", block("s", 10))]

    const result = packContext(sections, 10)

    expect(ids(result)).toEqual(["small"])
    expect(result.tokens).toBe(10)
  })

  test("gives small code sections a density bonus", () => {
    const sections = [
      section("task", block("t", 10), 1.12, { kind: "task" }),
      section("code", block("c", 9), 1, { kind: "code" }),
    ]

    const result = packContext(sections, 9)

    expect(ids(result)).toEqual(["code"])
  })

  test("drops lower-density sections once the budget is spent", () => {
    const sections = [
      section("a", block("a", 10), 3),
      section("b", block("b", 10), 2),
      section("c", block("c", 10), 1),
    ]

    const result = packContext(sections, 10)

    expect(ids(result)).toEqual(["a"])
    expect(result.dropped).toEqual(["b", "c"])
  })

  test("accounts for utilization as kept tokens over budget", () => {
    const sections = [section("a", block("a", 10)), section("b", block("b", 20))]

    const result = packContext(sections, 40)

    expect(result.tokens).toBe(30)
    expect(result.utilization).toBeCloseTo(0.75)
  })

  test("handles a zero budget", () => {
    const result = packContext([section("a", block("a", 10)), section("b", block("b", 20))], 0)

    expect(result).toEqual({ text: "", kept: [], dropped: ["a", "b"], tokens: 0, budget: 0, utilization: 0 })
  })

  test("handles an empty section list", () => {
    const result = packContext([], 100)

    expect(result.text).toBe("")
    expect(result.kept).toEqual([])
    expect(result.dropped).toEqual([])
    expect(result.tokens).toBe(0)
    expect(result.budget).toBe(100)
    expect(result.utilization).toBe(0)
  })

  test("is deterministic and breaks ties by original order", () => {
    const sections = [section("t1", block("1", 10)), section("t2", block("2", 10)), section("t3", block("3", 10))]

    const first = packContext(sections, 20)
    const second = packContext(sections, 20)

    expect(first).toEqual(second)
    expect(ids(first)).toEqual(["t1", "t2"])
  })

  test("does not mutate its inputs", () => {
    const sections = [
      section("a", block("a", 30), 2, { kind: "code", minTokens: 10 }),
      section("b", block("b", 30), 1),
    ]
    const snapshot = structuredClone(sections)

    packContext(sections, 40)
    plan(sections, { code: 0.1 })

    expect(sections).toEqual(snapshot)
  })

  test("compresses a large section once, keeping one entry", () => {
    const sections = [section("huge", `${`head `.repeat(400)}TAIL`, 1, { minTokens: 50 })]

    const result = packContext(sections, 100)

    expect(result.kept).toHaveLength(1)
    expect(result.kept[0]?.id).toBe("huge")
    expect(result.kept[0]?.truncated).toBe(true)
    expect(result.kept[0]!.tokens).toBeLessThanOrEqual(100)
    expect(result.tokens).toBeLessThanOrEqual(100)
    expect(result.dropped).toEqual([])
  })

  test("drops a large section when the remainder is below its minimum", () => {
    const sections = [section("huge", block("h", 1000), 1, { minTokens: 500 })]

    const result = packContext(sections, 100)

    expect(result.kept).toEqual([])
    expect(result.dropped).toEqual(["huge"])
  })

  test("clips the middle of a section preserving head and tail", () => {
    const text = `HEAD token ${"middle ".repeat(200)}TAIL token`

    const result = compressSection(section("big", text), 20)

    expect(result.truncated).toBe(true)
    expect(result.text.startsWith("HEAD token")).toBe(true)
    expect(result.text.endsWith("TAIL token")).toBe(true)
    expect(result.text).toContain("…")
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(20)
  })

  test("never exceeds the requested compression budget", () => {
    const text = `${`alpha `.repeat(500)}${`omega `.repeat(500)}`

    for (const tokens of [1, 2, 5, 7, 10, 50, 100]) {
      const result = compressSection(section("s", text), tokens)
      expect(estimateTokens(result.text)).toBeLessThanOrEqual(tokens)
    }
  })

  test("returns short sections unchanged and empties zero-token requests", () => {
    const text = "short section"
    const unchanged = compressSection(section("s", text), 100)
    const empty = compressSection(section("s", text), 0)

    expect(unchanged).toEqual({ text, truncated: false })
    expect(empty).toEqual({ text: "", truncated: true })
  })

  test("applies a per-kind cap in plan", () => {
    const sections = ["c1", "c2", "c3", "c4"].map((id) => section(id, block(id[1]!, 10), 1, { kind: "code" }))

    const result = plan(sections, { code: 0.25 })

    expect(result.map((entry) => entry.id)).toEqual(["c1"])
    const tokens = result.reduce((sum, entry) => sum + estimateTokens(entry.text), 0)
    expect(tokens).toBeLessThanOrEqual(10)
  })

  test("uses default caps when none are given", () => {
    const sections = Array.from({ length: 10 }, (_, index) =>
      section(`c${index}`, block("c", 10), 1, { kind: "code" }),
    )

    const result = plan(sections, {})

    const tokens = result.reduce((sum, entry) => sum + estimateTokens(entry.text), 0)
    expect(tokens).toBeLessThanOrEqual(40)
    expect(result.map((entry) => entry.id)).toEqual(["c0", "c1", "c2", "c3"])
  })

  test("accepts percentage caps and clips the last fitting section", () => {
    const sections = Array.from({ length: 10 }, (_, index) =>
      section(`c${index}`, block("c", 10), 1, { kind: "code" }),
    )

    const result = plan(sections, { code: 35 })

    const tokens = result.reduce((sum, entry) => sum + estimateTokens(entry.text), 0)
    expect(tokens).toBeLessThanOrEqual(35)
    expect(result).toHaveLength(4)
    expect(result.at(-1)?.text.length).toBeLessThan(40)
  })

  test("leaves uncapped kinds untouched in plan", () => {
    const sections = [
      section("task", block("t", 50), 1, { kind: "task" }),
      section("note", block("n", 50), 1, { kind: "other" }),
      section("code", block("c", 50), 1, { kind: "code" }),
    ]

    const result = plan(sections, { code: 0.1 })

    expect(result.map((entry) => entry.id)).toEqual(["task", "note", "code"])
    expect(result[0]!.text).toBe(sections[0]!.text)
    expect(result[1]!.text).toBe(sections[1]!.text)
  })

  test("exempts required sections from kind caps", () => {
    const sections = [
      section("rules", block("r", 100), 1, { kind: "rules", required: true }),
      section("extra", block("e", 100), 1, { kind: "rules" }),
    ]

    const result = plan(sections, { rules: 0.1 })

    expect(result.map((entry) => entry.id)).toEqual(["rules"])
  })

  test("joins kept section text in selection order", () => {
    const sections = [section("first", "alpha", 2), section("second", "beta", 1)]

    const result = packContext(sections, 100)

    expect(result.text).toBe("alpha\n\nbeta")
    expect(result.kept.every((kept) => kept.truncated)).toBe(false)
  })
})
