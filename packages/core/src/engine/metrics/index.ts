/**
 * Bounded metric registry that renders Prometheus text exposition.
 *
 * The registry answers "what numbers should this process expose?" without pulling in a metrics client. A counter,
 * gauge, or histogram handle is bound to one series, identified by its name plus a canonical (sorted) label string.
 * Re-requesting the same name and labels returns a handle onto the same underlying series, so modules can call
 * `registry.counter("requests_total", { route: "/x" })` wherever they need it.
 *
 * The invariant is a hard ceiling: at most `maxSeries` distinct series exist. A call that would open one more gets a
 * no-op handle and bumps `droppedSeries()`, so a runaway label (a user id, a path with an id in it) can never grow
 * memory without limit. Names must match `[a-zA-Z0-9_:]+`; label names and values must not contain quotes or line
 * breaks. Invalid input throws `TypeError` because it is a programmer error, not a runtime condition.
 *
 * `render` is deterministic: series sorted by name then canonical labels, one `# HELP`/`# TYPE` pair per name, buckets
 * always closed with `+Inf`, and numbers written without locale formatting (so `1000`, never `1,000`).
 *
 *     const registry = createRegistry()
 *     registry.counter("http_requests_total", { route: "/health" }).inc()
 *     registry.histogram("http_request_ms", undefined, { buckets: [10, 100, 1000] }).observe(42)
 *     const text = registry.render()
 */
export type Labels = Readonly<Record<string, string>>

/** Default histogram boundaries in milliseconds. */
export const DEFAULT_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000] as const

/** Default ceiling on distinct series. */
export const DEFAULT_MAX_SERIES = 1_000

export interface HistogramOptions {
  /** Boundaries in ascending order are enforced internally; an empty list keeps only the `+Inf` bucket. */
  readonly buckets?: readonly number[]
}

export interface RegistryOptions {
  /** Maximum distinct series. Must be a positive integer. */
  readonly maxSeries?: number
}

export interface Counter {
  inc(value?: number): void
  value(): number
}

export interface Gauge {
  set(value: number): void
  add(delta: number): void
  value(): number
}

export interface HistogramBucket {
  readonly le: number
  readonly count: number
}

export interface Histogram {
  observe(value: number): void
  count(): number
  sum(): number
  buckets(): readonly HistogramBucket[]
}

export interface SeriesSnapshot {
  readonly name: string
  readonly type: "counter" | "gauge" | "histogram"
  readonly labels: Labels
  readonly value?: number
  readonly count?: number
  readonly sum?: number
  readonly buckets?: readonly HistogramBucket[]
}

export interface Registry {
  counter(name: string, labels?: Labels): Counter
  gauge(name: string, labels?: Labels): Gauge
  histogram(name: string, labels?: Labels, options?: HistogramOptions): Histogram
  snapshot(): readonly SeriesSnapshot[]
  render(): string
  reset(): void
  droppedSeries(): number
}

type MetricType = SeriesSnapshot["type"]

type Pair = readonly [string, string]

interface SeriesBase {
  readonly name: string
  readonly labels: Labels
  readonly pairs: readonly Pair[]
  readonly labelKey: string
}

interface CounterSeries extends SeriesBase {
  readonly type: "counter"
  value: number
}

interface GaugeSeries extends SeriesBase {
  readonly type: "gauge"
  value: number
}

interface HistogramSeries extends SeriesBase {
  readonly type: "histogram"
  readonly bounds: readonly number[]
  readonly counts: number[]
  count: number
  sum: number
}

type Series = CounterSeries | GaugeSeries | HistogramSeries

const NAME_PATTERN = /^[a-zA-Z0-9_:]+$/
const INVALID_LABEL_NAME = /[\s"\\{}=,]/
const INVALID_LABEL_VALUE = /[\n\r"]/

/** Create an empty registry. See the module comment for behaviour and defaults. */
export function createRegistry(options: RegistryOptions = {}): Registry {
  const maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES
  if (!Number.isInteger(maxSeries) || maxSeries <= 0) {
    throw new TypeError(`maxSeries must be a positive integer, got ${String(maxSeries)}`)
  }

  const series = new Map<string, Series>()
  let dropped = 0

  function acquire<T extends Series>(
    name: string,
    labels: Labels,
    type: MetricType,
    build: (base: SeriesBase) => T,
  ): T | null {
    requireName(name)
    const pairs = canonicalPairs(name, labels)
    const labelKey = pairs.map(([key, value]) => `${key}="${value}"`).join(",")
    const key = `${name}\u0000${labelKey}`
    const existing = series.get(key)
    if (existing) {
      if (existing.type !== type) {
        throw new TypeError(`Metric "${name}" is already registered as a ${existing.type}`)
      }
      return existing as T
    }
    if (series.size >= maxSeries) {
      dropped += 1
      return null
    }
    const created = build({
      name,
      labels: Object.freeze(Object.fromEntries(pairs)),
      pairs,
      labelKey,
    })
    series.set(key, created)
    return created
  }

  function snapshot(): readonly SeriesSnapshot[] {
    return [...series.values()].sort(compareSeries).map(toSnapshot)
  }

  function render(): string {
    const lines: string[] = []
    let currentName = ""
    for (const entry of snapshot()) {
      if (entry.name !== currentName) {
        currentName = entry.name
        lines.push(`# HELP ${entry.name} ${entry.name}`)
        lines.push(`# TYPE ${entry.name} ${entry.type}`)
      }
      const pairs = Object.keys(entry.labels)
        .sort(compareStrings)
        .map((key) => [key, entry.labels[key]] as const)
      if (entry.type === "histogram") {
        for (const bucket of entry.buckets ?? []) {
          const bucketPairs = [...pairs, ["le", formatBucket(bucket.le)] as const]
          lines.push(`${entry.name}_bucket${labelText(bucketPairs)} ${formatNumber(bucket.count)}`)
        }
        lines.push(`${entry.name}_sum${labelText(pairs)} ${formatNumber(entry.sum ?? 0)}`)
        lines.push(`${entry.name}_count${labelText(pairs)} ${formatNumber(entry.count ?? 0)}`)
        continue
      }
      lines.push(`${entry.name}${labelText(pairs)} ${formatNumber(entry.value ?? 0)}`)
    }
    return lines.join("\n")
  }

  return {
    counter(name, labels = {}) {
      const target = acquire<CounterSeries>(name, labels, "counter", (base) => ({ ...base, type: "counter", value: 0 }))
      if (!target) return noopCounter()
      return {
        inc(value = 1) {
          target.value += requireFinite(value, "counter increment")
        },
        value: () => target.value,
      }
    },
    gauge(name, labels = {}) {
      const target = acquire<GaugeSeries>(name, labels, "gauge", (base) => ({ ...base, type: "gauge", value: 0 }))
      if (!target) return noopGauge()
      return {
        set(value) {
          target.value = requireFinite(value, "gauge value")
        },
        add(delta) {
          target.value += requireFinite(delta, "gauge delta")
        },
        value: () => target.value,
      }
    },
    histogram(name, labels = {}, histogramOptions = {}) {
      const bounds = normalizeBuckets(histogramOptions.buckets)
      const target = acquire<HistogramSeries>(name, labels, "histogram", (base) => ({
        ...base,
        type: "histogram",
        bounds,
        counts: bounds.map(() => 0),
        count: 0,
        sum: 0,
      }))
      if (!target) return noopHistogram(bounds)
      return {
        observe(value) {
          const observed = requireFinite(value, "histogram observation")
          const index = target.bounds.findIndex((le) => observed <= le)
          if (index >= 0) target.counts[index] += 1
          target.count += 1
          target.sum += observed
        },
        count: () => target.count,
        sum: () => target.sum,
        buckets: () => cumulativeBuckets(target.counts, target.count, target.bounds),
      }
    },
    snapshot,
    render,
    reset() {
      series.clear()
      dropped = 0
    },
    droppedSeries: () => dropped,
  }
}

function requireName(name: string) {
  if (!NAME_PATTERN.test(name)) {
    throw new TypeError(`Invalid metric name "${name}": expected [a-zA-Z0-9_:]+`)
  }
}

function canonicalPairs(name: string, labels: Labels): readonly Pair[] {
  return Object.keys(labels)
    .sort(compareStrings)
    .map((key) => {
      if (INVALID_LABEL_NAME.test(key)) {
        throw new TypeError(`Invalid label name "${key}" on metric "${name}"`)
      }
      const value = labels[key]
      if (INVALID_LABEL_VALUE.test(value)) {
        throw new TypeError(`Invalid label value for "${key}" on metric "${name}"`)
      }
      return [key, value] as const
    })
}

function requireFinite(value: number, subject: string): number {
  if (!Number.isFinite(value)) throw new TypeError(`${subject} must be a finite number, got ${String(value)}`)
  return value
}

function normalizeBuckets(input: readonly number[] | undefined): readonly number[] {
  const bounds = [...new Set(input ?? DEFAULT_BUCKETS)].sort((left, right) => left - right)
  for (const le of bounds) {
    if (!Number.isFinite(le)) throw new TypeError(`Histogram bucket must be finite, got ${String(le)}`)
  }
  return bounds
}

function cumulativeBuckets(
  counts: readonly number[],
  total: number,
  bounds: readonly number[],
): readonly HistogramBucket[] {
  const buckets: HistogramBucket[] = []
  let running = 0
  for (let index = 0; index < bounds.length; index += 1) {
    running += counts[index]
    buckets.push({ le: bounds[index], count: running })
  }
  buckets.push({ le: Number.POSITIVE_INFINITY, count: total })
  return buckets
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function compareSeries(left: Series, right: Series): number {
  return compareStrings(left.name, right.name) || compareStrings(left.labelKey, right.labelKey)
}

function toSnapshot(target: Series): SeriesSnapshot {
  if (target.type === "histogram") {
    return {
      name: target.name,
      type: "histogram",
      labels: target.labels,
      count: target.count,
      sum: target.sum,
      buckets: cumulativeBuckets(target.counts, target.count, target.bounds),
    }
  }
  return { name: target.name, type: target.type, labels: target.labels, value: target.value }
}

function labelText(pairs: readonly Pair[]): string {
  if (pairs.length === 0) return ""
  return `{${pairs.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")
}

function formatBucket(le: number): string {
  return le === Number.POSITIVE_INFINITY ? "+Inf" : formatNumber(le)
}

function formatNumber(value: number): string {
  if (value === Number.POSITIVE_INFINITY) return "+Inf"
  if (value === Number.NEGATIVE_INFINITY) return "-Inf"
  if (Number.isNaN(value)) return "NaN"
  return String(value)
}

function noopCounter(): Counter {
  return { inc: () => {}, value: () => 0 }
}

function noopGauge(): Gauge {
  return { set: () => {}, add: () => {}, value: () => 0 }
}

function noopHistogram(bounds: readonly number[]): Histogram {
  const empty = bounds.map(() => 0)
  return {
    observe: () => {},
    count: () => 0,
    sum: () => 0,
    buckets: () => cumulativeBuckets(empty, 0, bounds),
  }
}
