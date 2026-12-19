export * as KV from "./kv.js"

import { and, asc, eq, gt, gte, lt, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Database } from "./database/database.js"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { KVTable } from "./kv/sql.js"

export type Value = Schema.Json

export interface Entry {
  readonly key: string
  readonly value: Value
}

export interface ScanOptions {
  readonly prefix: string
  readonly after?: string
  readonly limit?: number
}

export interface ScanResult {
  readonly entries: readonly Entry[]
  readonly next?: string
}

export interface SetOptions {
  /** Milliseconds until the entry expires and is lazily removed. Non-finite values mean no expiry. */
  readonly ttl?: number
}

export interface Interface {
  readonly get: (key: string, options?: { onInvalid: Value }) => Effect.Effect<Value | undefined>
  readonly set: (key: string, value: Value, options?: SetOptions) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: ScanOptions) => Effect.Effect<ScanResult>
  /**
   * Replaces the value only when the stored one equals `expected`, where `undefined`
   * expects the entry to be absent (or already expired). The comparison and write are
   * a single conditional statement, so a concurrent writer cannot slip in between.
   *
   * Optional so lightweight `KV.Service` mocks written before this method existed
   * still satisfy the interface; the real store always implements it.
   */
  readonly compareAndSet?: (
    key: string,
    expected: Value | undefined,
    value: Value,
    options?: SetOptions,
  ) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/KV") {}

/** Bounds applied after every write; `Infinity` disables one side. */
export interface LayerOptions {
  readonly maxEntries?: number
  readonly maxBytes?: number
}

export const Limits = {
  maxEntries: 10_000,
  maxBytes: 64 * 1024 * 1024,
} as const

/** Every entry under `prefix`, following `scan`'s pages in key order. */
export const scanAll = Effect.fn("KV.scanAll")(function* (kv: Interface, prefix: string, limit?: number) {
  const entries: Entry[] = []
  let after: string | undefined
  while (true) {
    const page = yield* kv.scan({ prefix, after, limit })
    entries.push(...page.entries)
    if (page.next === undefined) return entries
    after = page.next
  }
})

// Keep Drizzle's single JSON.parse, but isolate parse failures to the row being decoded.
const decoded = sql<string>`${KVTable.value}`.mapWith(Option.liftThrowable(KVTable.value.mapFromDriverValue))
const raw = sql<string>`${KVTable.value}`

// TTL metadata rides inside the value so no schema change is needed and every existing
// plain value stays byte-for-byte what callers wrote. The NUL-prefixed key cannot be
// produced by a normal JSON object literal.
const ENVELOPE = "\u0000openplan.kv/ttl"
type Envelope = { readonly [ENVELOPE]: { readonly expiresAt: number; readonly value: Value } }

const envelopeOf = (value: Value): Envelope | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  if (!Object.hasOwn(value, ENVELOPE) || Object.keys(value).length !== 1) return
  const body = (value as Record<string, Value>)[ENVELOPE]
  if (typeof body !== "object" || body === null || Array.isArray(body)) return
  if (typeof (body as Record<string, Value>).expiresAt !== "number") return
  if (!Object.hasOwn(body, "value")) return
  return value as Envelope
}

const envelope = (value: Value, expiresAt: number): Envelope => ({ [ENVELOPE]: { expiresAt, value } })

const ttlOf = (options?: SetOptions) => {
  const ttl = options?.ttl
  return ttl !== undefined && Number.isFinite(ttl) ? Math.max(0, ttl) : undefined
}

const jsonEqual = (left: Value | undefined, right: Value | undefined): boolean => {
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (typeof left !== "object" || typeof right !== "object") return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => jsonEqual(value, right[index]))
  }
  const leftRecord = left as Record<string, Value>
  const rightRecord = right as Record<string, Value>
  const keys = Object.keys(leftRecord)
  if (keys.length !== Object.keys(rightRecord).length) return false
  return keys.every((key) => Object.hasOwn(rightRecord, key) && jsonEqual(leftRecord[key], rightRecord[key]))
}

const bounded = (maxEntries: number, maxBytes: number) => Number.isFinite(maxEntries) || Number.isFinite(maxBytes)

export function layer(options: LayerOptions = {}) {
  const maxEntries = options.maxEntries ?? Limits.maxEntries
  const maxBytes = options.maxBytes ?? Limits.maxBytes

  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = (yield* Database.Service).db

      // Evict least-recently-written entries until both bounds hold. One aggregate
      // drives the loop and each pass removes at least one row, so it terminates.
      const enforce = Effect.fnUntraced(function* () {
        if (!bounded(maxEntries, maxBytes)) return
        let guard = 0
        while (true) {
          const totals = yield* db
            .select({
              entries: sql<number>`count(*)`,
              bytes: sql<number>`coalesce(sum(length(cast(${KVTable.key} as blob)) + length(cast(${KVTable.value} as blob))), 0)`,
            })
            .from(KVTable)
            .get()
            .pipe(Effect.orDie)
          if (!totals || totals.entries === 0) return
          const overEntries = Math.max(0, totals.entries - maxEntries)
          const overBytes = Math.max(0, totals.bytes - maxBytes)
          if (overEntries === 0 && overBytes === 0) return
          if (guard++ > totals.entries) return
          const average = Math.max(1, Math.ceil(totals.bytes / totals.entries))
          const batch = Math.max(1, Math.min(totals.entries, Math.max(overEntries, Math.ceil(overBytes / average))))
          yield* db
            .run(sql`
              DELETE FROM ${KVTable}
              WHERE ${KVTable.key} IN (
                SELECT ${KVTable.key} FROM ${KVTable}
                ORDER BY ${KVTable.time_updated} ASC, rowid ASC
                LIMIT ${batch}
              )
            `)
            .pipe(Effect.orDie)
        }
      })

      const expired = (value: Envelope, now: number) => value[ENVELOPE].expiresAt <= now

      return Service.of({
        get: Effect.fn("KV.get")(function* (key, options) {
          const row = yield* db
            .select({ value: decoded, raw })
            .from(KVTable)
            .where(eq(KVTable.key, key))
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          if (Option.isNone(row.value)) {
            yield* Effect.logWarning("Invalid JSON in KV entry", { key })
            return options?.onInvalid
          }
          const stored = row.value.value
          const header = envelopeOf(stored)
          if (header) {
            const now = yield* Clock.currentTimeMillis
            if (!expired(header, now)) return header[ENVELOPE].value
            yield* db
              .delete(KVTable)
              .where(and(eq(KVTable.key, key), sql`${KVTable.value} = ${row.raw}`))
              .run()
              .pipe(Effect.orDie)
            return
          }
          return stored
        }),
        set: Effect.fn("KV.set")(function* (key, value, options) {
          const now = yield* Clock.currentTimeMillis
          const ttl = ttlOf(options)
          const stored = ttl === undefined ? value : envelope(value, now + ttl)
          yield* db
            .insert(KVTable)
            .values({ key, value: stored, time_created: now, time_updated: now })
            .onConflictDoUpdate({ target: KVTable.key, set: { value: stored, time_updated: now } })
            .run()
            .pipe(Effect.orDie)
          yield* enforce()
        }),
        remove: Effect.fn("KV.remove")(function* (key) {
          yield* db.delete(KVTable).where(eq(KVTable.key, key)).run().pipe(Effect.orDie)
        }),
        scan: Effect.fn("KV.scan")(function* (options) {
          const limit = Number.isNaN(options.limit) ? 100 : Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1000)
          const end = prefixEnd(options.prefix)
          const rows = yield* db
            .select({ key: KVTable.key, value: decoded, raw })
            .from(KVTable)
            .where(
              and(
                options.prefix === "" ? undefined : gte(KVTable.key, options.prefix),
                end === undefined ? undefined : lt(KVTable.key, end),
                options.after === undefined ? undefined : gt(KVTable.key, options.after),
              ),
            )
            .orderBy(asc(KVTable.key))
            .limit(limit + 1)
            .all()
            .pipe(Effect.orDie)
          const now = yield* Clock.currentTimeMillis
          const entries: Entry[] = []
          for (const row of rows.slice(0, limit)) {
            if (Option.isNone(row.value)) {
              yield* Effect.logWarning("Invalid JSON in KV entry", { key: row.key })
              continue
            }
            const stored = row.value.value
            const header = envelopeOf(stored)
            if (header) {
              if (expired(header, now)) {
                yield* db
                  .delete(KVTable)
                  .where(and(eq(KVTable.key, row.key), sql`${KVTable.value} = ${row.raw}`))
                  .run()
                  .pipe(Effect.orDie)
                continue
              }
              entries.push({ key: row.key, value: header[ENVELOPE].value })
              continue
            }
            entries.push({ key: row.key, value: stored })
          }
          if (rows.length <= limit) return { entries }
          return { entries, next: rows[limit - 1].key }
        }),
        compareAndSet: Effect.fn("KV.compareAndSet")(function* (key, expected, value, options) {
          const now = yield* Clock.currentTimeMillis
          const ttl = ttlOf(options)
          const stored = ttl === undefined ? value : envelope(value, now + ttl)
          const row = yield* db
            .select({ value: decoded, raw })
            .from(KVTable)
            .where(eq(KVTable.key, key))
            .get()
            .pipe(Effect.orDie)
          if (row && Option.isNone(row.value)) return false

          const current = row && Option.isSome(row.value) ? row.value.value : undefined
          const header = current === undefined ? undefined : envelopeOf(current)
          const present = current !== undefined && !(header && expired(header, now))
          const logical = header ? header[ENVELOPE].value : current
          const matches = expected === undefined ? !present : present && jsonEqual(logical, expected)
          if (!matches) return false

          // The raw text in the predicate is the compare half: if anyone changed the row
          // since the read, this statement matches nothing and the swap does not happen.
          const written = row
            ? yield* db
                .update(KVTable)
                .set({ value: stored, time_updated: now })
                .where(and(eq(KVTable.key, key), sql`${KVTable.value} = ${row.raw}`))
                .returning({ key: KVTable.key })
                .get()
                .pipe(Effect.orDie)
            : yield* db
                .insert(KVTable)
                .values({ key, value: stored, time_created: now, time_updated: now })
                .onConflictDoNothing()
                .returning({ key: KVTable.key })
                .get()
                .pipe(Effect.orDie)
          if (written === undefined) return false
          yield* enforce()
          return true
        }),
      })
    }),
  )
}

export function configured(options: LayerOptions = {}) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [Database.node] })
}

export function prefixEnd(prefix: string) {
  const points = Array.from(prefix)
  const index = points.findLastIndex((value) => value.codePointAt(0)! < 0x10ffff)
  if (index < 0) return undefined
  return `${points.slice(0, index).join("")}${String.fromCodePoint(points[index].codePointAt(0)! + 1)}`
}

export const node = configured()