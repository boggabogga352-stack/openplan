import type { AgentStat, ProfileReport, ProfileStat } from "./types.js"

/** The mutable accumulator for one span name and agent pair. */
export type Bucket = {
  readonly name: string
  readonly agent: string | undefined
  count: number
  total: number
  failures: number
  slowest: number
  /** Circular storage; only the first `size` entries are meaningful until full. */
  readonly values: number[]
  size: number
  cursor: number
  dropped: number
}

export function makeBucket(name: string, agent: string | undefined, capacity: number): Bucket {
  return {
    name,
    agent,
    count: 0,
    total: 0,
    failures: 0,
    slowest: 0,
    values: new Array<number>(capacity),
    size: 0,
    cursor: 0,
    dropped: 0,
  }
}

export function addSample(bucket: Bucket, ms: number, ok: boolean): void {
  bucket.count += 1
  bucket.total += ms
  if (!ok) bucket.failures += 1
  if (ms > bucket.slowest) bucket.slowest = ms
  if (bucket.size < bucket.values.length) {
    bucket.values[bucket.size] = ms
    bucket.size += 1
    return
  }
  bucket.values[bucket.cursor] = ms
  bucket.cursor = (bucket.cursor + 1) % bucket.values.length
  bucket.dropped += 1
}

/** Nearest-rank percentile: the value at `ceil(p/100 * n)`, clamped to the sample. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const rank = Math.ceil((p / 100) * sorted.length)
  const index = Math.min(Math.max(rank, 1), sorted.length) - 1
  return sorted[index]
}

function summarize(
  values: readonly number[],
  count: number,
  total: number,
  failures: number,
  slowest: number,
  retained: number,
  dropped: number,
): ProfileStat {
  const sorted = values.slice().sort((left, right) => left - right)
  return {
    count,
    total,
    mean: count === 0 ? 0 : total / count,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    slowest,
    failures,
    failureRate: count === 0 ? 0 : failures / count,
    retained,
    dropped,
    truncated: dropped > 0,
  }
}

function bucketValues(bucket: Bucket): number[] {
  return bucket.values.slice(0, bucket.size)
}

export function bucketStat(bucket: Bucket): ProfileStat {
  return summarize(bucketValues(bucket), bucket.count, bucket.total, bucket.failures, bucket.slowest, bucket.size, bucket.dropped)
}

/** Orders totals descending, then labels ascending, so equal workloads stay stable. */
function compareTotalThenLabel(total: number, label: string, otherTotal: number, otherLabel: string): number {
  if (total !== otherTotal) return total > otherTotal ? -1 : 1
  return label < otherLabel ? -1 : label > otherLabel ? 1 : 0
}

/**
 * Turns the profiler's name groups into the final snapshot. `groups` must hold
 * one non-empty bucket list per span name.
 */
export function buildReport(groups: readonly (readonly Bucket[])[], criticalShare: number): ProfileReport {
  let grandTotal = 0
  let count = 0
  let failures = 0
  let dropped = 0

  const entries = groups.map((buckets) => {
    const name = buckets[0].name
    let nameTotal = 0
    let nameCount = 0
    let nameFailures = 0
    let nameSlowest = 0
    let nameRetained = 0
    let nameDropped = 0
    const values: number[] = []

    for (const bucket of buckets) {
      nameTotal += bucket.total
      nameCount += bucket.count
      nameFailures += bucket.failures
      nameRetained += bucket.size
      nameDropped += bucket.dropped
      if (bucket.slowest > nameSlowest) nameSlowest = bucket.slowest
      values.push(...bucketValues(bucket))
    }

    grandTotal += nameTotal
    count += nameCount
    failures += nameFailures
    dropped += nameDropped

    const agents: AgentStat[] = buckets
      .map((bucket) => ({
        ...bucketStat(bucket),
        agent: bucket.agent,
        share: nameTotal === 0 ? 0 : bucket.total / nameTotal,
      }))
      .sort((left, right) => compareTotalThenLabel(left.total, left.agent ?? "", right.total, right.agent ?? ""))

    const entry = {
      ...summarize(values, nameCount, nameTotal, nameFailures, nameSlowest, nameRetained, nameDropped),
      name,
      share: 0,
      agents,
    }
    return entry
  })

  for (const entry of entries) entry.share = grandTotal === 0 ? 0 : entry.total / grandTotal
  entries.sort((left, right) => compareTotalThenLabel(left.total, left.name, right.total, right.name))

  return {
    entries,
    criticalPath: entries.filter((entry) => entry.share > criticalShare).map((entry) => entry.name),
    count,
    total: grandTotal,
    failures,
    failureRate: count === 0 ? 0 : failures / count,
    dropped,
    truncated: dropped > 0,
  }
}