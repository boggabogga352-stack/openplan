import { describe, expect, test } from "bun:test"
import {
  dedupe,
  merge,
  prune,
  rank,
  render,
  scoreEntry,
  type MemoryEntry,
  type MemoryQuery,
} from "../../src/nexus/memory"

const NOW = Date.UTC(2026, 0, 1)
const DAY = 86_400_000

const make = (overrides: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: "entry",
  text: "alpha",
  tags: [],
  createdAt: NOW,
  updatedAt: NOW,
  importance: 0.5,
  uses: 0,
  ...overrides,
})

const tokens = (text: string) => Math.ceil(text.length / 4)

describe("memory score", () => {
  test("ranks the relevant text first", () => {
    const pipeline = make({ id: "pipeline", text: "deployment pipeline runs bun test", tags: ["ops"] })
    const cooking = make({ id: "cooking", text: "slow roasted tomato recipe", tags: ["ops"] })
    const query: MemoryQuery = { text: "deployment pipeline", now: NOW }
    expect(rank([cooking, pipeline], query).map((entry) => entry.id)).toEqual(["pipeline", "cooking"])
    expect(scoreEntry(pipeline, query)).toBeGreaterThan(scoreEntry(cooking, query))
  })

  test("filters entries whose tags match none of the query tags", () => {
    const database = make({ id: "db", text: "sqlite migration", tags: ["db", "infra"] })
    const ui = make({ id: "ui", text: "button spacing", tags: ["frontend"] })
    const query: MemoryQuery = { text: "migration", tags: ["DB"], now: NOW }
    const ranked = rank([database, ui], query)
    expect(ranked.map((entry) => entry.id)).toEqual(["db"])
    expect(scoreEntry(ui, query)).toBe(0)
    expect(scoreEntry(database, query)).toBeGreaterThan(0)
  })

  test("decays older entries in the right direction", () => {
    const fresh = make({ id: "fresh", text: "same words here", updatedAt: NOW - DAY })
    const stale = make({ id: "stale", text: "same words here", updatedAt: NOW - 90 * DAY })
    const query: MemoryQuery = { now: NOW }
    expect(scoreEntry(fresh, query)).toBeGreaterThan(scoreEntry(stale, query))
    expect(rank([stale, fresh], query).map((entry) => entry.id)).toEqual(["fresh", "stale"])
  })

  test("weights importance", () => {
    const high = make({ id: "high", text: "same words here", importance: 0.95 })
    const low = make({ id: "low", text: "same words here", importance: 0.05 })
    const query: MemoryQuery = { now: NOW }
    expect(scoreEntry(high, query) - scoreEntry(low, query)).toBeCloseTo(0.09, 10)
    expect(rank([low, high], query).map((entry) => entry.id)).toEqual(["high", "low"])
  })

  test("saturates the usage boost at ten uses", () => {
    const busy = make({ id: "busy", uses: 1_000_000 })
    const capped = make({ id: "capped", uses: 10 })
    const idle = make({ id: "idle", uses: 0 })
    const query: MemoryQuery = { now: NOW }
    expect(scoreEntry(busy, query)).toBeCloseTo(scoreEntry(capped, query), 12)
    expect(scoreEntry(capped, query)).toBeGreaterThan(scoreEntry(idle, query))
  })

  test("computes exponential half-life decay", () => {
    const halfLife = make({ id: "half", importance: 0, updatedAt: NOW - 30 * DAY })
    const quarterLife = make({ id: "quarter", importance: 0, updatedAt: NOW - 60 * DAY })
    const slow = make({ id: "slow", importance: 0, updatedAt: NOW - 30 * DAY })
    expect(scoreEntry(halfLife, { now: NOW, halfLifeDays: 30 })).toBeCloseTo(0.15 * 0.5, 12)
    expect(scoreEntry(quarterLife, { now: NOW, halfLifeDays: 30 })).toBeCloseTo(0.15 * 0.25, 12)
    expect(scoreEntry(slow, { now: NOW, halfLifeDays: 60 })).toBeCloseTo(0.15 * Math.SQRT1_2, 12)
  })

  test("keeps every score inside zero and one", () => {
    const entries = [
      make({ id: "max", text: "deployment pipeline bun test", tags: ["ops"], importance: 5, uses: 1_000_000 }),
      make({ id: "min", text: "nothing", tags: ["ops"], importance: -3, uses: -2, updatedAt: NOW - 5000 * DAY }),
      make({ id: "zero", text: "" }),
    ]
    const queries: MemoryQuery[] = [
      { now: NOW, tags: ["ops"], text: "deployment pipeline" },
      { now: NOW },
      { now: NOW, tags: ["missing"] },
    ]
    for (const query of queries) {
      for (const entry of entries) {
        const score = scoreEntry(entry, query)
        expect(score).toBeGreaterThanOrEqual(0)
        expect(score).toBeLessThanOrEqual(1)
      }
    }
  })
})

describe("memory ordering", () => {
  test("empty query falls back to recency order", () => {
    const entries = [
      make({ id: "middle", importance: 0, updatedAt: NOW - 5 * DAY }),
      make({ id: "oldest", importance: 0, updatedAt: NOW - 40 * DAY }),
      make({ id: "newest", importance: 0, updatedAt: NOW - DAY }),
    ]
    expect(rank(entries, { now: NOW }).map((entry) => entry.id)).toEqual(["newest", "middle", "oldest"])
  })

  test("honours the limit without mutating the source", () => {
    const entries = [
      make({ id: "a", uses: 5 }),
      make({ id: "b", uses: 4 }),
      make({ id: "c", uses: 3 }),
      make({ id: "d", uses: 2 }),
    ]
    const snapshot = entries.map((entry) => entry.id)
    expect(rank(entries, { now: NOW, limit: 2 }).map((entry) => entry.id)).toEqual(["a", "b"])
    expect(rank(entries, { now: NOW })).toHaveLength(4)
    expect(rank(entries, { now: NOW, limit: 0 })).toEqual([])
    expect(entries.map((entry) => entry.id)).toEqual(snapshot)
  })
})

describe("memory dedupe", () => {
  test("keeps the newest entry and merges tags, uses and importance", () => {
    const fresh = make({
      id: "fresh",
      text: "use bun test for the core package runtime",
      tags: ["runtime"],
      importance: 0.6,
      uses: 3,
      createdAt: NOW - DAY,
      updatedAt: NOW,
    })
    const stale = make({
      id: "stale",
      text: "use bun test for core package runtime",
      tags: ["ci"],
      importance: 0.4,
      uses: 2,
      createdAt: NOW - 10 * DAY,
      updatedAt: NOW - 2 * DAY,
    })
    const result = dedupe([stale, fresh])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      id: "fresh",
      text: fresh.text,
      importance: 0.6,
      uses: 5,
      createdAt: NOW - 10 * DAY,
      updatedAt: NOW,
    })
    expect([...result[0]!.tags].sort()).toEqual(["ci", "runtime"])
  })

  test("keeps dissimilar entries and respects a custom threshold", () => {
    const left = make({ id: "left", text: "alpha beta gamma", uses: 1 })
    const right = make({ id: "right", text: "alpha beta delta", uses: 2 })
    const distant = make({ id: "distant", text: "completely unrelated words" })
    expect(dedupe([left, right, distant])).toHaveLength(3)
    const merged = dedupe([left, right, distant], 0.4)
    expect(merged.map((entry) => entry.id)).toEqual(["distant", "left"])
    expect(merged[1]!.uses).toBe(3)
  })
})

describe("memory merge", () => {
  test("unions tags and keeps the newest content", () => {
    const newer = make({
      id: "newer",
      text: "newer body",
      tags: ["shared", "zeta"],
      importance: 0.8,
      uses: 4,
      createdAt: NOW - 3 * DAY,
      updatedAt: NOW - DAY,
    })
    const older = make({
      id: "older",
      text: "older body",
      tags: ["alpha", "shared"],
      importance: 0.3,
      uses: 1,
      createdAt: NOW - 9 * DAY,
      updatedAt: NOW - 7 * DAY,
    })
    expect(merge(newer, older)).toEqual({
      id: "newer",
      text: "newer body",
      tags: ["shared", "zeta", "alpha"],
      createdAt: NOW - 9 * DAY,
      updatedAt: NOW - DAY,
      importance: 0.8,
      uses: 5,
    })
    expect(merge(older, newer)).toEqual(merge(newer, older))
  })
})

describe("memory prune", () => {
  test("keeps the most important entries up to a count", () => {
    const hot = make({ id: "hot", importance: 0.9 })
    const warm = make({ id: "warm", importance: 0.5 })
    const cold = make({ id: "cold", importance: 0.1 })
    expect(prune([cold, hot, warm], { maxEntries: 2, now: NOW }).map((entry) => entry.id)).toEqual(["hot", "warm"])
    expect(prune([cold, hot, warm], { now: NOW })).toHaveLength(3)
  })

  test("keeps entries while the token budget allows", () => {
    const large = make({ id: "large", text: "x".repeat(400), importance: 1 })
    const small = make({ id: "small", text: "small note", importance: 0.2 })
    expect(prune([large, small], { maxTokens: 10, now: NOW }).map((entry) => entry.id)).toEqual(["small"])
  })

  test("never splits an entry to fit the budget", () => {
    const giant = make({ id: "giant", text: "y".repeat(800), importance: 1 })
    const tiny = make({ id: "tiny", text: "tiny", importance: 0.1 })
    const result = prune([giant, tiny], { maxTokens: 5, now: NOW })
    expect(result.map((entry) => entry.id)).toEqual(["tiny"])
    expect(result[0]!.text).toBe("tiny")
  })
})

describe("memory render", () => {
  test("renders bullet lines within the token budget", () => {
    const entries = [
      make({ id: "a", text: "first memory about deployments", tags: ["ops", "ci"] }),
      make({ id: "b", text: "second memory about reviews", tags: ["review"] }),
      make({ id: "c", text: "third memory about tests", tags: [] }),
    ]
    const output = render(entries, 8)
    expect(output.length).toBeGreaterThan(0)
    expect(tokens(output)).toBeLessThanOrEqual(8)
    for (const line of output.split("\n")) expect(line.startsWith("- [")).toBe(true)
    expect(render(entries)).toContain("- [ops, ci] first memory about deployments")
  })

  test("renders nothing for an empty list", () => {
    expect(render([])).toBe("")
    expect(render([], 0)).toBe("")
  })
})

describe("memory immutability", () => {
  test("never mutates frozen inputs", () => {
    const entries = [
      make({ id: "one", text: "use bun test for the core package", tags: ["runtime"], uses: 2, importance: 0.7 }),
      make({ id: "two", text: "use bun test for core package", tags: ["ci"], uses: 1, importance: 0.3 }),
      make({ id: "three", text: "unrelated deployment notes", tags: ["ops"], updatedAt: NOW - 30 * DAY }),
    ].map((source) => {
      const entry: MemoryEntry = { ...source, tags: [...source.tags] }
      Object.freeze(entry.tags)
      Object.freeze(entry)
      return entry
    })
    const frozen = Object.freeze([...entries])
    const snapshot = JSON.stringify(frozen)
    const query: MemoryQuery = { text: "bun test", tags: ["runtime", "ci"], limit: 2, now: NOW }

    const ranked = rank(frozen, query)
    const deduped = dedupe(frozen)
    const pruned = prune(frozen, { maxEntries: 2, maxTokens: 50, now: NOW })
    const merged = merge(entries[0]!, entries[1]!)
    render(frozen, 20)

    expect(JSON.stringify(frozen)).toBe(snapshot)
    expect(ranked).not.toBe(frozen)
    expect(deduped).not.toBe(frozen)
    expect(pruned).not.toBe(frozen)
    expect(merged).not.toBe(entries[0]!)
    expect(entries[0]!.tags).toEqual(["runtime"])
  })
})
