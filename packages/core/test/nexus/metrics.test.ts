import { describe, expect, test } from "bun:test"
import { Metrics, mergeSnapshots, percentile, type Snapshot } from "../../src/nexus/metrics"

const histogram = (snapshot: Snapshot, name: string, labels: Record<string, string> = {}) => {
  const found = snapshot.histograms.find((item) => item.name === name && JSON.stringify(item.labels) === JSON.stringify(labels))
  if (!found) throw new Error(`Missing histogram ${name}`)
  return found
}

describe("Metrics counters", () => {
  test("defaults to an increment of one and accumulates deltas", () => {
    const metrics = new Metrics()

    metrics.increment("tool.calls")
    metrics.increment("tool.calls")
    metrics.increment("tool.calls", 3)
    metrics.increment("tool.calls", -1)

    expect(metrics.snapshot().counters).toEqual([{ name: "tool.calls", labels: {}, value: 4 }])
  })

  test("keeps label sets in separate series", () => {
    const metrics = new Metrics()

    metrics.increment("tool.calls", 1, { tool: "read" })
    metrics.increment("tool.calls", 2, { tool: "edit" })
    metrics.increment("tool.calls", 1, { tool: "read" })

    expect(metrics.snapshot().counters).toEqual([
      { name: "tool.calls", labels: { tool: "edit" }, value: 2 },
      { name: "tool.calls", labels: { tool: "read" }, value: 2 },
    ])
  })

  test("sorts label keys for stable series identity", () => {
    const metrics = new Metrics()

    metrics.increment("tokens", 1, { model: "m", role: "worker" })
    metrics.increment("tokens", 2, { role: "worker", model: "m" })

    const counters = metrics.snapshot().counters
    expect(counters).toHaveLength(1)
    expect(counters[0]?.value).toBe(3)
    expect(Object.keys(counters[0]?.labels ?? {})).toEqual(["model", "role"])
  })
})

describe("Metrics gauges", () => {
  test("overwrites the current value instead of accumulating", () => {
    const metrics = new Metrics()

    metrics.gauge("agents.inflight", 5)
    metrics.gauge("agents.inflight", 2)

    expect(metrics.snapshot().gauges).toEqual([{ name: "agents.inflight", labels: {}, value: 2 }])
  })

  test("separates gauges by labels and keeps counters apart", () => {
    const metrics = new Metrics()

    metrics.gauge("cache.size", 10, { tier: "l1" })
    metrics.gauge("cache.size", 20, { tier: "l2" })
    metrics.increment("cache.size", 1, { tier: "l1" })

    const snapshot = metrics.snapshot()
    expect(snapshot.gauges).toEqual([
      { name: "cache.size", labels: { tier: "l1" }, value: 10 },
      { name: "cache.size", labels: { tier: "l2" }, value: 20 },
    ])
    expect(snapshot.counters).toEqual([{ name: "cache.size", labels: { tier: "l1" }, value: 1 }])
  })
})

describe("percentile", () => {
  test("uses nearest-rank on a sorted sample", () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

    expect(percentile(sorted, 0.5)).toBe(5)
    expect(percentile(sorted, 0.95)).toBe(10)
    expect(percentile(sorted, 0.99)).toBe(10)
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(20)
    expect(percentile([10, 20, 30, 40], 0.75)).toBe(30)
  })

  test("clamps to the sample bounds and returns zero when empty", () => {
    expect(percentile([], 0.5)).toBe(0)
    expect(percentile([7], 0.99)).toBe(7)
    expect(percentile([3, 9], 0)).toBe(3)
    expect(percentile([3, 9], 1)).toBe(9)
    expect(percentile([3, 9], 2)).toBe(9)
    expect(percentile([3, 9], -1)).toBe(3)
  })
})

describe("Metrics histograms", () => {
  test("reports count, sum, mean, min, max and quantiles", () => {
    const metrics = new Metrics()
    for (const value of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) metrics.observe("tool.latency_ms", value)

    expect(histogram(metrics.snapshot(), "tool.latency_ms")).toEqual({
      name: "tool.latency_ms",
      labels: {},
      count: 10,
      sum: 55,
      min: 1,
      max: 10,
      mean: 5.5,
      p50: 5,
      p95: 10,
      p99: 10,
    })
  })

  test("keeps label sets in separate histograms", () => {
    const metrics = new Metrics()
    metrics.observe("tool.latency_ms", 10, { tool: "read" })
    metrics.observe("tool.latency_ms", 20, { tool: "read" })
    metrics.observe("tool.latency_ms", 100, { tool: "edit" })

    const snapshot = metrics.snapshot()
    expect(histogram(snapshot, "tool.latency_ms", { tool: "read" }).count).toBe(2)
    expect(histogram(snapshot, "tool.latency_ms", { tool: "read" }).mean).toBe(15)
    expect(histogram(snapshot, "tool.latency_ms", { tool: "edit" }).mean).toBe(100)
  })

  test("evicts the oldest observations once the ring buffer is full", () => {
    const metrics = new Metrics({ capacity: 3 })
    for (const value of [1, 2, 3, 4, 5]) metrics.observe("tool.latency_ms", value)

    expect(histogram(metrics.snapshot(), "tool.latency_ms")).toMatchObject({
      count: 3,
      sum: 12,
      min: 3,
      max: 5,
      mean: 4,
      p50: 4,
    })
  })

  test("snapshots empty metrics with neutral statistics", () => {
    const metrics = new Metrics()
    expect(metrics.snapshot()).toEqual({ counters: [], gauges: [], histograms: [] })

    const merged = mergeSnapshots([
      {
        counters: [],
        gauges: [],
        histograms: [
          {
            name: "tool.latency_ms",
            labels: {},
            count: 0,
            sum: 0,
            min: 0,
            max: 0,
            mean: 0,
            p50: 0,
            p95: 0,
            p99: 0,
          },
        ],
      },
    ])

    expect(histogram(merged, "tool.latency_ms")).toMatchObject({ count: 0, sum: 0, min: 0, max: 0, mean: 0, p50: 0 })
  })
})

describe("Metrics prometheus", () => {
  test("formats counters and gauges with type lines", () => {
    const metrics = new Metrics()
    metrics.increment("tool.calls", 2, { tool: "read" })
    metrics.increment("tool.calls", 1, { tool: "edit" })
    metrics.gauge("agents.inflight", 3)

    expect(metrics.prometheus()).toBe(
      [
        "# TYPE tool.calls counter",
        'tool.calls{tool="edit"} 1',
        'tool.calls{tool="read"} 2',
        "# TYPE agents.inflight gauge",
        "agents.inflight 3",
        "",
      ].join("\n"),
    )
  })

  test("formats histograms with count, sum and quantile samples", () => {
    const metrics = new Metrics()
    metrics.observe("tool.latency_ms", 10)
    metrics.observe("tool.latency_ms", 20)

    expect(metrics.prometheus()).toBe(
      [
        "# TYPE tool.latency_ms histogram",
        "tool.latency_ms_count 2",
        "tool.latency_ms_sum 30",
        'tool.latency_ms{quantile="0.5"} 10',
        'tool.latency_ms{quantile="0.95"} 20',
        'tool.latency_ms{quantile="0.99"} 20',
        "",
      ].join("\n"),
    )
  })

  test("escapes label values", () => {
    const metrics = new Metrics()
    metrics.increment("tool.calls", 1, { path: 'a"b\\c\nd' })

    expect(metrics.prometheus()).toContain(String.raw`tool.calls{path="a\"b\\c\nd"} 1`)
  })

  test("applies a prefix to every metric name", () => {
    const metrics = new Metrics()
    metrics.increment("tokens", 5)
    metrics.observe("tool.latency_ms", 4)

    const text = metrics.prometheus("nexus")
    expect(text).toContain("# TYPE nexus_tokens counter")
    expect(text).toContain("nexus_tokens 5")
    expect(text).toContain("# TYPE nexus_tool.latency_ms histogram")
    expect(text).toContain("nexus_tool.latency_ms_count 1")
    expect(text).toContain('nexus_tool.latency_ms{quantile="0.5"} 4')
  })

  test("returns an empty string when nothing was recorded", () => {
    expect(new Metrics().prometheus()).toBe("")
  })
})

describe("Metrics.merge", () => {
  test("sums counters and gauges and unions histogram observations", () => {
    const left = new Metrics()
    left.increment("tokens", 5)
    left.gauge("agents.inflight", 2)
    left.observe("tool.latency_ms", 10)

    const right = new Metrics()
    right.increment("tokens", 3)
    right.gauge("agents.inflight", 4)
    right.observe("tool.latency_ms", 20)

    left.merge(right)

    const snapshot = left.snapshot()
    expect(snapshot.counters).toEqual([{ name: "tokens", labels: {}, value: 8 }])
    expect(snapshot.gauges).toEqual([{ name: "agents.inflight", labels: {}, value: 6 }])
    expect(histogram(snapshot, "tool.latency_ms")).toMatchObject({ count: 2, sum: 30, min: 10, max: 20 })
    expect(histogram(right.snapshot(), "tool.latency_ms").count).toBe(1)
  })

  test("honors the receiver capacity when unioning observations", () => {
    const left = new Metrics({ capacity: 3 })
    for (const value of [10, 11, 12]) left.observe("tool.latency_ms", value)

    const right = new Metrics({ capacity: 3 })
    for (const value of [1, 2, 3]) right.observe("tool.latency_ms", value)

    left.merge(right)

    expect(histogram(left.snapshot(), "tool.latency_ms")).toMatchObject({ count: 3, min: 1, max: 3, sum: 6 })
  })
})

describe("mergeSnapshots", () => {
  test("returns the same snapshot when given a single source", () => {
    const metrics = new Metrics()
    metrics.increment("tokens", 4, { model: "m" })
    metrics.gauge("agents.inflight", 2)
    metrics.observe("tool.latency_ms", 10)
    metrics.observe("tool.latency_ms", 20)

    const snapshot = metrics.snapshot()
    expect(mergeSnapshots([snapshot])).toEqual(snapshot)
  })

  test("sums counters and pools histogram summaries", () => {
    const left = new Metrics()
    left.increment("tokens", 5, { model: "m" })
    left.observe("tool.latency_ms", 10)

    const right = new Metrics()
    right.increment("tokens", 3, { model: "m" })
    right.observe("tool.latency_ms", 20)

    const merged = mergeSnapshots([left.snapshot(), right.snapshot()])
    expect(merged.counters).toEqual([{ name: "tokens", labels: { model: "m" }, value: 8 }])
    expect(histogram(merged, "tool.latency_ms")).toMatchObject({
      count: 2,
      sum: 30,
      min: 10,
      max: 20,
      mean: 15,
      p50: 15,
    })
  })

  test("is idempotent when the same snapshot is merged twice", () => {
    const metrics = new Metrics()
    metrics.increment("tokens", 5)
    metrics.observe("tool.latency_ms", 10)
    metrics.observe("tool.latency_ms", 20)

    const snapshot = metrics.snapshot()
    const once = mergeSnapshots([snapshot])
    const twice = mergeSnapshots([snapshot, snapshot])

    expect(twice.counters).toEqual([{ name: "tokens", labels: {}, value: 10 }])
    expect(histogram(twice, "tool.latency_ms")).toMatchObject({
      count: 4,
      sum: 60,
      min: 10,
      max: 20,
      mean: 15,
      p50: 10,
      p95: 20,
      p99: 20,
    })
    expect(histogram(twice, "tool.latency_ms").p95).toBe(histogram(once, "tool.latency_ms").p95)
  })
})

describe("Metrics.reset", () => {
  test("clears counters, gauges and histograms", () => {
    const metrics = new Metrics({ capacity: 2 })
    metrics.increment("tokens", 5)
    metrics.gauge("agents.inflight", 1)
    metrics.observe("tool.latency_ms", 10)

    metrics.reset()

    expect(metrics.snapshot()).toEqual({ counters: [], gauges: [], histograms: [] })
    expect(metrics.prometheus()).toBe("")

    metrics.increment("tokens")
    expect(metrics.snapshot().counters).toEqual([{ name: "tokens", labels: {}, value: 1 }])
  })
})
