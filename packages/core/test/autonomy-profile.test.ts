import { describe, expect, test } from "bun:test"
import { makeProfiler, ProfileError, type ProfileReport } from "@openplan/core/autonomy/profile/index"

function span(report: ProfileReport, name: string) {
  const found = report.entries.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing span ${name}`)
  return found
}

function agent(report: ProfileReport, name: string, label: string | undefined) {
  const found = span(report, name).agents.find((entry) => entry.agent === label)
  if (!found) throw new Error(`missing agent ${label ?? "<none>"} for ${name}`)
  return found
}

describe("Autonomy profile aggregator", () => {
  test("computes nearest-rank percentiles without interpolation", () => {
    const profiler = makeProfiler()
    for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) profiler.record({ name: "work", ms })

    const entry = span(profiler.report(), "work")
    expect(entry.p50).toBe(50)
    expect(entry.p90).toBe(90)
    expect(entry.p99).toBe(100)

    const pair = makeProfiler()
    pair.record({ name: "pair", ms: 1 })
    pair.record({ name: "pair", ms: 100 })
    expect(span(pair.report(), "pair").p50).toBe(1)
    expect(span(pair.report(), "pair").p90).toBe(100)
  })

  test("computes count, total, mean, and slowest", () => {
    const profiler = makeProfiler()
    for (const ms of [10, 20, 30]) profiler.record({ name: "io", ms })

    const entry = span(profiler.report(), "io")
    expect(entry.count).toBe(3)
    expect(entry.total).toBe(60)
    expect(entry.mean).toBe(20)
    expect(entry.slowest).toBe(30)
  })

  test("counts failures and rates them over every sample", () => {
    const profiler = makeProfiler()
    profiler.record({ name: "tool", ms: 10 })
    profiler.record({ name: "tool", ms: 20, ok: true })
    profiler.record({ name: "tool", ms: 30, ok: false })
    profiler.record({ name: "tool", ms: 40, ok: false })

    const report = profiler.report()
    const entry = span(report, "tool")
    expect(entry.count).toBe(4)
    expect(entry.total).toBe(100)
    expect(entry.failures).toBe(2)
    expect(entry.failureRate).toBe(0.5)
    expect(report.failures).toBe(2)
    expect(report.failureRate).toBe(0.5)
  })

  test("separates timings per agent and keeps an ungrouped bucket", () => {
    const profiler = makeProfiler()
    profiler.record({ name: "llm", ms: 10, meta: { agent: "scout" } })
    profiler.record({ name: "llm", ms: 20, meta: { agent: "scout" } })
    profiler.record({ name: "llm", ms: 100, meta: { agent: "writer" } })
    profiler.record({ name: "llm", ms: 1_000 })

    const report = profiler.report()
    const entry = span(report, "llm")
    expect(entry.count).toBe(4)
    expect(entry.total).toBe(1_130)
    expect(entry.agents.map((item) => item.agent)).toEqual([undefined, "writer", "scout"])

    const scout = agent(report, "llm", "scout")
    expect(scout.count).toBe(2)
    expect(scout.total).toBe(30)
    expect(scout.mean).toBe(15)
    expect(scout.failureRate).toBe(0)

    const writer = agent(report, "llm", "writer")
    expect(writer.total).toBe(100)
    expect(writer.share).toBeCloseTo(100 / 1_130, 10)

    const ungrouped = agent(report, "llm", undefined)
    expect(ungrouped.count).toBe(1)
    expect(ungrouped.total).toBe(1_000)
    expect(ungrouped.share).toBeCloseTo(1_000 / 1_130, 10)
  })

  test("retains a bounded ring and reports truncation", () => {
    const profiler = makeProfiler({ capacity: 2 })
    for (const ms of [1_000, 4, 5]) profiler.record({ name: "burst", ms })

    const report = profiler.report()
    const entry = span(report, "burst")
    expect(entry.count).toBe(3)
    expect(entry.total).toBe(1_009)
    expect(entry.mean).toBeCloseTo(1_009 / 3, 10)
    expect(entry.retained).toBe(2)
    expect(entry.dropped).toBe(1)
    expect(entry.truncated).toBe(true)
    expect(entry.p50).toBe(4)
    expect(entry.p90).toBe(5)
    expect(entry.p99).toBe(5)
    expect(entry.slowest).toBe(1_000)
    expect(report.truncated).toBe(true)
    expect(report.dropped).toBe(1)
  })

  test("puts only spans above the critical share on the critical path", () => {
    const profiler = makeProfiler()
    profiler.record({ name: "db.query", ms: 80 })
    profiler.record({ name: "render", ms: 15 })
    profiler.record({ name: "parse", ms: 5 })

    expect(profiler.report().criticalPath).toEqual(["db.query"])

    const eager = makeProfiler({ criticalShare: 0.1 })
    eager.record({ name: "db.query", ms: 80 })
    eager.record({ name: "render", ms: 15 })
    eager.record({ name: "parse", ms: 5 })
    expect(eager.report().criticalPath).toEqual(["db.query", "render"])
  })

  test("orders entries by total descending, then name, regardless of record order", () => {
    const forward = makeProfiler()
    forward.record({ name: "c", ms: 50 })
    forward.record({ name: "b", ms: 10 })
    forward.record({ name: "b", ms: 10 })
    forward.record({ name: "a", ms: 5 })
    forward.record({ name: "a", ms: 15 })

    const backward = makeProfiler()
    backward.record({ name: "a", ms: 15 })
    backward.record({ name: "a", ms: 5 })
    backward.record({ name: "b", ms: 10 })
    backward.record({ name: "b", ms: 10 })
    backward.record({ name: "c", ms: 50 })

    const report = forward.report()
    expect(report.entries.map((entry) => entry.name)).toEqual(["c", "a", "b"])
    expect(backward.report()).toEqual(report)
  })

  test("an empty report is safe", () => {
    expect(makeProfiler().report()).toEqual({
      entries: [],
      criticalPath: [],
      count: 0,
      total: 0,
      failures: 0,
      failureRate: 0,
      dropped: 0,
      truncated: false,
    })
  })

  test("span measures, records, and propagates both sync and async outcomes", async () => {
    const profiler = makeProfiler()

    expect(profiler.span("sync", () => 42)).toBe(42)
    expect(span(profiler.report(), "sync").count).toBe(1)
    expect(span(profiler.report(), "sync").failures).toBe(0)

    expect(() =>
      profiler.span("sync-boom", () => {
        throw new Error("sync failure")
      }),
    ).toThrow("sync failure")
    expect(span(profiler.report(), "sync-boom").failures).toBe(1)

    expect(await profiler.span("async", async () => "done")).toBe("done")
    const asynchronous = span(profiler.report(), "async")
    expect(asynchronous.count).toBe(1)
    expect(asynchronous.failures).toBe(0)
    expect(asynchronous.total).toBeGreaterThanOrEqual(0)

    const rejected = await profiler
      .span("async-boom", async () => {
        throw new Error("async failure")
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )
    expect(rejected?.message).toBe("async failure")
    expect(span(profiler.report(), "async-boom").failures).toBe(1)
  })

  test("span attributes timing to its agent", () => {
    const profiler = makeProfiler()
    profiler.span("step", () => 1, { agent: "planner" })

    const report = profiler.report()
    expect(span(report, "step").count).toBe(1)
    expect(agent(report, "step", "planner").count).toBe(1)
  })

  test("reset clears every bucket", () => {
    const profiler = makeProfiler()
    profiler.record({ name: "work", ms: 10 })
    profiler.reset()
    expect(profiler.report().entries).toEqual([])
    expect(profiler.report().count).toBe(0)
  })

  test("rejects malformed options and samples without recording", () => {
    expect(() => makeProfiler({ capacity: 0 })).toThrow(ProfileError)
    expect(() => makeProfiler({ criticalShare: 1.5 })).toThrow(ProfileError)

    const profiler = makeProfiler()
    expect(() => profiler.record({ name: "", ms: 1 })).toThrow(ProfileError)
    expect(() => profiler.record({ name: "work", ms: -1 })).toThrow(ProfileError)
    expect(() => profiler.record({ name: "work", ms: 1, meta: { agent: "" } })).toThrow(ProfileError)
    expect(profiler.report().entries).toEqual([])
  })
})