import { describe, expect, test } from "bun:test"
import { byteLength, makePager, PagerError, type Item, type Pager } from "@openplan/core/autonomy/pager/index"

const fact = (id: string, text: string, importance: number, ts = 1_000): Item => ({
  id,
  text,
  kind: "fact",
  importance,
  ts,
})

const fill = (id: string, length: number, importance: number, ts = 1_000): Item => ({
  id,
  text: `${id} `.padEnd(length, `${id} `).slice(0, length),
  kind: "file",
  importance,
  ts,
})

const assertWithinBudget = (pager: Pager, budget: number) => {
  const rendered = pager.render()
  expect(rendered.bytes).toBeLessThanOrEqual(budget)
  expect(byteLength(rendered.text)).toBe(rendered.bytes)
  const total = `[total: ${rendered.bytes} bytes]`
  if (rendered.text !== "" && !rendered.text.includes(total)) {
    expect(byteLength(`${rendered.text}\n${total}`)).toBeGreaterThan(budget)
  }
  return rendered
}

describe("Autonomy context pager", () => {
  test("never renders past the byte budget, including after compaction and retrieval", () => {
    for (const budget of [0, 1, 7, 17, 50, 120, 400, 1_000, 8_192]) {
      const pager = makePager({ budgetBytes: budget })
      const items = [
        fact("alpha", "the quick brown fox jumps over the lazy dog", 0.9, 5_000),
        fill("beta", 240, 0.2, 1_000),
        fact("gamma", "décision: ship the pager with utf-8 byte accounting ✓", 0.6, 3_000),
        fill("delta", 900, 0.35, 2_000),
        fact("epsilon", "observation: hot tier keeps full text", 0.75, 4_000),
        fill("zeta", 40, 0.5, 6_000),
      ]
      for (const item of items) {
        pager.add(item)
        assertWithinBudget(pager, budget)
      }

      pager.compact()
      const compacted = assertWithinBudget(pager, budget)
      if (budget === 0) {
        expect(compacted.text).toBe("")
        expect(compacted.bytes).toBe(0)
      }

      pager.query("quick brown fox", 3)
      pager.query("pager byte accounting", 2)
      assertWithinBudget(pager, budget)
      expect(pager.stats().renderedBytes).toBeLessThanOrEqual(budget)
    }
  })

  test("demotes the least important item first", () => {
    const pager = makePager({ budgetBytes: 650 })
    pager.add(fill("important", 400, 0.9))
    pager.add(fill("trivial", 400, 0.2))
    expect(pager.stats().hot).toBe(2)

    pager.compact()

    const stats = pager.stats()
    expect(stats.hot).toBe(1)
    expect(stats.warm).toBe(1)
    expect(stats.cold).toBe(0)
    expect(pager.get("important")?.tier).toBe("hot")
    expect(pager.get("trivial")?.tier).toBe("warm")
    expect(pager.render().bytes).toBeLessThanOrEqual(650)
  })

  test("query promotes a cold item and leaves its text retrievable", () => {
    const pager = makePager({ budgetBytes: 250 })
    pager.add({
      id: "cold-fact",
      text: `alpha beta gamma ${"filler ".repeat(60)}`,
      kind: "fact",
      importance: 0.4,
      ts: 1_000,
    })
    pager.add(fill("other", 400, 0.3))
    pager.compact()
    expect(pager.get("cold-fact")?.tier).toBe("cold")

    const hits = pager.query("alpha beta gamma", 5)

    expect(hits).toHaveLength(1)
    expect(hits[0]?.id).toBe("cold-fact")
    expect(hits[0]?.tier).toBe("warm")
    expect(pager.get("cold-fact")?.tier).toBe("warm")
    expect(pager.get("cold-fact")?.text).toContain("alpha beta gamma")
  })

  test("render marks every item it drops with an omission marker", () => {
    const pager = makePager({ budgetBytes: 220 })
    pager.add(fill("kept", 40, 0.9))
    pager.add(fill("dropped-one", 400, 0.2))
    pager.add(fill("dropped-two", 400, 0.1))
    pager.compact()

    const rendered = pager.render()

    expect(rendered.omitted.length).toBeGreaterThan(0)
    for (const id of rendered.omitted) expect(rendered.text).toContain(`[omitted: ${id}]`)
    expect(rendered.text).toContain("kept")
    expect(rendered.droppedMarkers).toBe(0)
  })

  test("stats counts each tier and matches the rendered context", () => {
    const pager = makePager({ budgetBytes: 260 })
    pager.add({
      id: "cold-fact",
      text: `alpha beta gamma ${"filler ".repeat(60)}`,
      kind: "fact",
      importance: 0.4,
      ts: 1_000,
    })
    pager.add(fill("other", 400, 0.3))
    pager.compact()
    pager.query("alpha", 1)
    pager.add(fact("fresh", "new observation", 0.8, 9_000))

    const stats = pager.stats()

    expect(stats.items).toBe(3)
    expect(stats.hot).toBe(1)
    expect(stats.warm).toBe(1)
    expect(stats.cold).toBe(1)
    expect(stats.hot + stats.warm + stats.cold).toBe(stats.items)
    expect(stats.renderedBytes).toBe(pager.render().bytes)
    expect(stats.omitted).toBe(pager.render().omitted.length)
    expect(stats.utilization).toBeLessThanOrEqual(1)
  })

  test("is deterministic for the same inputs and independent of insertion order", () => {
    const items = [
      fill("alpha", 300, 0.2, 1_000),
      fill("beta", 300, 0.9, 2_000),
      fact("gamma", "small fact", 0.5, 3_000),
    ]
    const forward = makePager({ budgetBytes: 500 })
    const reverse = makePager({ budgetBytes: 500 })
    const repeat = makePager({ budgetBytes: 500 })
    for (const item of items) forward.add(item)
    for (const item of [...items].reverse()) reverse.add(item)
    for (const item of items) repeat.add(item)

    for (const pager of [forward, reverse, repeat]) {
      pager.compact()
      pager.query("alpha beta", 2)
    }

    expect(forward.render()).toEqual(reverse.render())
    expect(forward.render()).toEqual(repeat.render())
    expect(forward.stats()).toEqual(repeat.stats())
    expect(forward.query("small fact", 3)).toEqual(repeat.query("small fact", 3))
  })

  test("keeps warm excerpts two-sided and cold summaries to one line", () => {
    const text = `HEAD${"m".repeat(200)}TAIL`
    const warm = makePager({ budgetBytes: 120, warmChars: 10, coldChars: 20 })
    warm.add(fact("item", text, 0.5))
    warm.compact()

    expect(warm.get("item")?.tier).toBe("warm")
    expect(warm.get("item")?.text.startsWith("HEADmmmmmm")).toBe(true)
    expect(warm.get("item")?.text.endsWith("mmmmmmTAIL")).toBe(true)
    expect(warm.get("item")?.text).toContain("…")

    const cold = makePager({ budgetBytes: 40, warmChars: 10, coldChars: 20 })
    cold.add(fact("item", text, 0.5))
    cold.compact()

    const retained = cold.get("item")
    expect(retained?.tier).toBe("cold")
    expect(retained?.text).toBe(`${"HEAD".padEnd(20, "m")}…`)
    expect(retained?.text).not.toContain("\n")
  })

  test("rejects malformed budgets and items", () => {
    expect(() => makePager({ budgetBytes: -1 })).toThrow(PagerError)
    expect(() => makePager({ budgetBytes: Number.NaN })).toThrow(PagerError)
    expect(() => makePager({ budgetBytes: 10, warmChars: -2 })).toThrow(PagerError)
    const pager = makePager({ budgetBytes: 100 })
    expect(() => pager.add({ ...fact("", "text", 0.5) })).toThrow(PagerError)
    expect(() => pager.add({ ...fact("id", "text", Number.NaN) })).toThrow(PagerError)
    expect(pager.get("missing")).toBeUndefined()
    expect(pager.query("", 3)).toEqual([])
  })
})
