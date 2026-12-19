/**
 * Durable, low-overhead telemetry for the Nexus orchestration layer.
 *
 * Counters and observations are kept as compact JSON rows in `KV` rather than in a
 * new service: telemetry must survive a server restart, must be readable by a later
 * session, and must not add a process-wide singleton to the Location graph. Each row
 * stores at most `CAPACITY` recent observations, expires after `TTL`, and is updated
 * with compare-and-set so concurrent tool calls cannot lose counts.
 */
export * as NexusTelemetry from "./telemetry.js"

import { Clock, Effect, Option, Schema } from "effect"
import type { KV } from "../kv.js"
import { percentile } from "./metrics.js"
import { hash } from "./text.js"

export const PREFIX = "nexus/metric/"
export const CAPACITY = 256
export const TTL = 14 * 24 * 60 * 60 * 1000

// One key per metric name, so a hash collision can only merge label sets of the same series.
const keyOf = (name: string, labels: Readonly<Record<string, string>>) =>
  `${PREFIX}${encodeURIComponent(name)}/${hash(JSON.stringify(Object.entries(labels).sort()))}`

const Reading = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  count: Schema.Number,
  sum: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  values: Schema.Array(Schema.Number),
})
export type Reading = typeof Reading.Type

const decode = Schema.decodeUnknownOption(Reading)

export type Labels = Readonly<Record<string, string>>

const seed = (name: string, labels: Labels): Reading => ({
  name,
  labels: { ...labels },
  count: 0,
  sum: 0,
  min: 0,
  max: 0,
  values: [],
})

/**
 * Applies `change` to the stored reading. Compare-and-set keeps concurrent writers from
 * dropping each other's observations; a store without it still works, single-writer.
 * Telemetry must never fail the caller, so every error and defect is swallowed.
 */
const write = (kv: KV.Interface, name: string, labels: Labels, change: (reading: Reading) => Reading) =>
  Effect.gen(function* () {
    const key = keyOf(name, labels)
    for (let attempt = 0; attempt < 8; attempt++) {
      const stored = yield* kv.get(key)
      const current = stored === undefined ? undefined : Option.getOrUndefined(decode(stored))
      const next = change(current ?? seed(name, labels))
      if (kv.compareAndSet === undefined) {
        yield* kv.set(key, next, { ttl: TTL })
        return next
      }
      if (yield* kv.compareAndSet(key, stored, next, { ttl: TTL })) return next
    }
    return undefined
  }).pipe(Effect.catchAllCause(() => Effect.succeed(undefined)))

export const observe = (kv: KV.Interface, name: string, value: number, labels: Labels = {}) =>
  write(kv, name, labels, (reading) => ({
    ...reading,
    count: reading.count + 1,
    sum: reading.sum + (Number.isFinite(value) ? value : 0),
    min: reading.count === 0 ? value : Math.min(reading.min, value),
    max: reading.count === 0 ? value : Math.max(reading.max, value),
    values: [...reading.values, value].slice(-CAPACITY),
  })).pipe(Effect.asVoid)

export const increment = (kv: KV.Interface, name: string, by = 1, labels: Labels = {}) =>
  write(kv, name, labels, (reading) => ({
    ...reading,
    count: reading.count + by,
    sum: reading.sum + by,
  })).pipe(Effect.asVoid)

export type Summary = {
  name: string
  labels: Labels
  count: number
  sum: number
  mean: number
  min: number
  max: number
  p50: number
  p95: number
}

export const summarize = (reading: Reading): Summary => {
  const sorted = [...reading.values].sort((left, right) => left - right)
  return {
    name: reading.name,
    labels: reading.labels,
    count: reading.count,
    sum: reading.sum,
    mean: reading.count === 0 ? 0 : reading.sum / reading.count,
    min: Number.isFinite(reading.min) ? reading.min : 0,
    max: Number.isFinite(reading.max) ? reading.max : 0,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
  }
}

export const snapshot = (kv: KV.Interface) =>
  Effect.gen(function* () {
    const rows = yield* KV.scanAll(kv, PREFIX)
    return rows.flatMap((row) => {
      const decoded = decode(row.value)
      return Option.isSome(decoded) ? [summarize(decoded.value)] : []
    })
  }).pipe(Effect.catchAllCause(() => Effect.succeed([] as Summary[])))

export const render = (summaries: ReadonlyArray<Summary>) => {
  if (summaries.length === 0) return "No telemetry recorded yet."
  return summaries
    .map((summary) => {
      const labels = Object.entries(summary.labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(",")
      const suffix = labels === "" ? "" : `{${labels}}`
      return `${summary.name}${suffix}: count=${summary.count} mean=${summary.mean.toFixed(2)} p50=${summary.p50.toFixed(2)} p95=${summary.p95.toFixed(2)} max=${summary.max.toFixed(2)}`
    })
    .join("\n")
}

/** Wall-clock milliseconds, so callers can time a tool or subagent without importing Clock. */
export const now = Clock.currentTimeMillis
