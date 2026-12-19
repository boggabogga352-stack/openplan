/**
 * In-process metrics for the Nexus orchestrator: counters, gauges, and latency
 * histograms with percentile snapshots and Prometheus text export.
 *
 * Everything is synchronous and dependency free, so engines can record tool
 * latency, token spend, and cache hits without touching Effect services, the
 * filesystem, or a model provider. Histograms retain the most recent
 * observations in a ring buffer, so memory stays bounded per label set.
 */

export type Labels = Record<string, string>

export type HistogramSnapshot = {
  name: string
  labels: Labels
  count: number
  sum: number
  min: number
  max: number
  mean: number
  p50: number
  p95: number
  p99: number
}

export type Snapshot = {
  counters: { name: string; labels: Labels; value: number }[]
  gauges: { name: string; labels: Labels; value: number }[]
  histograms: HistogramSnapshot[]
}

type Series = { name: string; labels: Labels }
type CounterEntry = { series: Series; value: number }
type GaugeEntry = { series: Series; value: number }
type HistogramEntry = { series: Series; values: number[]; cursor: number }

type HistogramAccumulator = {
  series: Series
  count: number
  sum: number
  min: number
  max: number
  p50: number
  p95: number
  p99: number
}

const DEFAULT_CAPACITY = 1024

/** Nearest-rank percentile over an already sorted sample. Empty samples are zero. */
export const percentile = (sorted: ReadonlyArray<number>, p: number): number => {
  if (sorted.length === 0) return 0
  if (!Number.isFinite(p)) return 0
  const rank = Math.ceil(p * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0
}

const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const normalizeLabels = (labels?: Labels): Labels =>
  labels ? Object.fromEntries(Object.entries(labels).sort(([left], [right]) => compareKeys(left, right))) : {}

const seriesKey = (name: string, labels: Labels) => JSON.stringify([name, Object.entries(labels)])

const compareSeries = (left: Series, right: Series) => {
  if (left.name !== right.name) return compareKeys(left.name, right.name)
  return compareKeys(JSON.stringify(Object.entries(left.labels)), JSON.stringify(Object.entries(right.labels)))
}

const escapeLabelValue = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")

const formatLabels = (labels: Labels, quantile?: string) => {
  const entries = Object.entries(labels).map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
  if (quantile !== undefined) entries.push(`quantile="${quantile}"`)
  return entries.length === 0 ? "" : `{${entries.join(",")}}`
}

const formatNumber = (value: number) => {
  if (Number.isNaN(value)) return "NaN"
  if (value === Number.POSITIVE_INFINITY) return "+Inf"
  if (value === Number.NEGATIVE_INFINITY) return "-Inf"
  if (Object.is(value, -0)) return "0"
  return String(value)
}

const ringValues = (values: ReadonlyArray<number>, cursor: number, capacity: number): number[] =>
  values.length < capacity ? [...values] : [...values.slice(cursor), ...values.slice(0, cursor)]

const ringPush = (values: number[], cursor: number, capacity: number, value: number): number => {
  if (values.length < capacity) {
    values.push(value)
    return values.length % capacity
  }
  values[cursor] = value
  return (cursor + 1) % capacity
}

const histogramSnapshot = (series: Series, values: ReadonlyArray<number>): HistogramSnapshot => {
  const sorted = [...values].sort((left, right) => left - right)
  const count = sorted.length
  const sum = sorted.reduce((total, value) => total + value, 0)
  return {
    name: series.name,
    labels: { ...series.labels },
    count,
    sum,
    min: count === 0 ? 0 : (sorted[0] ?? 0),
    max: count === 0 ? 0 : (sorted[count - 1] ?? 0),
    mean: count === 0 ? 0 : sum / count,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
  }
}

const families = (items: ReadonlyArray<{ name: string }>) =>
  [...new Set(items.map((item) => item.name))].sort(compareKeys)

const addSample = (
  target: Map<string, CounterEntry>,
  name: string,
  labels: Labels,
  value: number,
) => {
  const series = { name, labels: normalizeLabels(labels) }
  const key = seriesKey(name, series.labels)
  const current = target.get(key)
  target.set(key, { series: current?.series ?? series, value: (current?.value ?? 0) + value })
}

const addHistogram = (
  target: Map<string, HistogramAccumulator>,
  sample: HistogramSnapshot,
) => {
  const series = { name: sample.name, labels: normalizeLabels(sample.labels) }
  const key = seriesKey(sample.name, series.labels)
  const current = target.get(key)
  if (!current) {
    target.set(key, {
      series,
      count: sample.count,
      sum: sample.sum,
      min: sample.count === 0 ? Number.POSITIVE_INFINITY : sample.min,
      max: sample.count === 0 ? Number.NEGATIVE_INFINITY : sample.max,
      p50: sample.p50 * sample.count,
      p95: sample.p95 * sample.count,
      p99: sample.p99 * sample.count,
    })
    return
  }
  current.count += sample.count
  current.sum += sample.sum
  if (sample.count > 0) {
    current.min = Math.min(current.min, sample.min)
    current.max = Math.max(current.max, sample.max)
  }
  current.p50 += sample.p50 * sample.count
  current.p95 += sample.p95 * sample.count
  current.p99 += sample.p99 * sample.count
}

/**
 * Combines snapshots into one. Counters and gauges sum. Histograms pool their
 * retained summaries — count and sum add, min/max widen, and each quantile is
 * the count-weighted mean of the source quantiles. Snapshots hold summaries, not
 * raw observations, so pooled quantiles are estimates by construction.
 */
export const mergeSnapshots = (snapshots: ReadonlyArray<Snapshot>): Snapshot => {
  const counters = new Map<string, CounterEntry>()
  const gauges = new Map<string, CounterEntry>()
  const histograms = new Map<string, HistogramAccumulator>()

  for (const snapshot of snapshots) {
    for (const counter of snapshot.counters) addSample(counters, counter.name, counter.labels, counter.value)
    for (const gauge of snapshot.gauges) addSample(gauges, gauge.name, gauge.labels, gauge.value)
    for (const histogram of snapshot.histograms) addHistogram(histograms, histogram)
  }

  return {
    counters: [...counters.values()]
      .map((entry) => ({ name: entry.series.name, labels: { ...entry.series.labels }, value: entry.value }))
      .sort(compareSeries),
    gauges: [...gauges.values()]
      .map((entry) => ({ name: entry.series.name, labels: { ...entry.series.labels }, value: entry.value }))
      .sort(compareSeries),
    histograms: [...histograms.values()]
      .map((entry) => ({
        name: entry.series.name,
        labels: { ...entry.series.labels },
        count: entry.count,
        sum: entry.sum,
        min: entry.count === 0 ? 0 : entry.min,
        max: entry.count === 0 ? 0 : entry.max,
        mean: entry.count === 0 ? 0 : entry.sum / entry.count,
        p50: entry.count === 0 ? 0 : entry.p50 / entry.count,
        p95: entry.count === 0 ? 0 : entry.p95 / entry.count,
        p99: entry.count === 0 ? 0 : entry.p99 / entry.count,
      }))
      .sort(compareSeries),
  }
}

export class Metrics {
  readonly capacity: number
  private readonly counters = new Map<string, CounterEntry>()
  private readonly gauges = new Map<string, GaugeEntry>()
  private readonly histograms = new Map<string, HistogramEntry>()

  constructor(options?: { capacity?: number }) {
    const requested = options?.capacity ?? DEFAULT_CAPACITY
    this.capacity = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : DEFAULT_CAPACITY
  }

  increment(name: string, value: number = 1, labels?: Labels): void {
    const series = { name, labels: normalizeLabels(labels) }
    const key = seriesKey(name, series.labels)
    const current = this.counters.get(key)
    this.counters.set(key, { series: current?.series ?? series, value: (current?.value ?? 0) + value })
  }

  gauge(name: string, value: number, labels?: Labels): void {
    const series = { name, labels: normalizeLabels(labels) }
    this.gauges.set(seriesKey(name, series.labels), { series, value })
  }

  observe(name: string, value: number, labels?: Labels): void {
    const series = { name, labels: normalizeLabels(labels) }
    const key = seriesKey(name, series.labels)
    const current = this.histograms.get(key)
    if (!current) {
      const values: number[] = []
      this.histograms.set(key, { series, values, cursor: ringPush(values, 0, this.capacity, value) })
      return
    }
    current.cursor = ringPush(current.values, current.cursor, this.capacity, value)
  }

  snapshot(): Snapshot {
    return {
      counters: [...this.counters.values()]
        .map((entry) => ({ name: entry.series.name, labels: { ...entry.series.labels }, value: entry.value }))
        .sort(compareSeries),
      gauges: [...this.gauges.values()]
        .map((entry) => ({ name: entry.series.name, labels: { ...entry.series.labels }, value: entry.value }))
        .sort(compareSeries),
      histograms: [...this.histograms.values()]
        .map((entry) => histogramSnapshot(entry.series, ringValues(entry.values, entry.cursor, this.capacity)))
        .sort(compareSeries),
    }
  }

  prometheus(prefix?: string): string {
    const metricName = (base: string) => (prefix ? `${prefix}_${base}` : base)
    const { counters, gauges, histograms } = this.snapshot()
    const lines: string[] = []

    for (const family of families(counters)) {
      lines.push(`# TYPE ${metricName(family)} counter`)
      for (const sample of counters.filter((item) => item.name === family))
        lines.push(`${metricName(family)}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`)
    }
    for (const family of families(gauges)) {
      lines.push(`# TYPE ${metricName(family)} gauge`)
      for (const sample of gauges.filter((item) => item.name === family))
        lines.push(`${metricName(family)}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`)
    }
    for (const family of families(histograms)) {
      lines.push(`# TYPE ${metricName(family)} histogram`)
      for (const sample of histograms.filter((item) => item.name === family)) {
        lines.push(`${metricName(family)}_count${formatLabels(sample.labels)} ${formatNumber(sample.count)}`)
        lines.push(`${metricName(family)}_sum${formatLabels(sample.labels)} ${formatNumber(sample.sum)}`)
        lines.push(`${metricName(family)}${formatLabels(sample.labels, "0.5")} ${formatNumber(sample.p50)}`)
        lines.push(`${metricName(family)}${formatLabels(sample.labels, "0.95")} ${formatNumber(sample.p95)}`)
        lines.push(`${metricName(family)}${formatLabels(sample.labels, "0.99")} ${formatNumber(sample.p99)}`)
      }
    }

    return lines.length === 0 ? "" : `${lines.join("\n")}\n`
  }

  merge(other: Metrics): void {
    for (const entry of other.counters.values())
      this.increment(entry.series.name, entry.value, entry.series.labels)
    for (const entry of other.gauges.values()) {
      const key = seriesKey(entry.series.name, entry.series.labels)
      const current = this.gauges.get(key)
      this.gauges.set(key, {
        series: current?.series ?? entry.series,
        value: (current?.value ?? 0) + entry.value,
      })
    }
    for (const entry of other.histograms.values())
      for (const value of ringValues(entry.values, entry.cursor, other.capacity))
        this.observe(entry.series.name, value, entry.series.labels)
  }

  reset(): void {
    this.counters.clear()
    this.gauges.clear()
    this.histograms.clear()
  }
}
