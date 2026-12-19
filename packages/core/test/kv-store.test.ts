import { describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@openplan/core/database/database"
import { KV } from "@openplan/core/kv"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([KV.node, Database.node])))
const bounded = (options: KV.LayerOptions) =>
  testEffect(LayerNode.compile(LayerNode.group([KV.configured(options), Database.node])))

const compareAndSet = (kv: KV.Interface) => {
  const cas = kv.compareAndSet
  if (!cas) throw new Error("KV service does not support compareAndSet")
  return cas
}

describe("KV store", () => {
  it.effect("leaves the plain get/set/remove path unchanged", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      expect(yield* kv.get("plain:missing")).toBeUndefined()

      yield* kv.set("plain:value", { enabled: true })
      expect(yield* kv.get("plain:value")).toEqual({ enabled: true })

      yield* kv.set("plain:value", [1, 2, 3])
      expect(yield* kv.get("plain:value")).toEqual([1, 2, 3])

      yield* kv.remove("plain:value")
      yield* kv.remove("plain:value")
      expect(yield* kv.get("plain:value")).toBeUndefined()
    }),
  )

  it.effect("expires TTL entries lazily under the test clock", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const db = (yield* Database.Service).db
      const rows = (key: string) =>
        db
          .get<{ n: number }>(sql`SELECT count(*) AS n FROM kv WHERE key = ${key}`)
          .pipe(Effect.orDie, Effect.map((row) => row?.n ?? 0))

      yield* kv.set("ttl:live", { state: "live" }, { ttl: 10_000 })
      yield* kv.set("ttl:gone", { state: "gone" }, { ttl: 1_000 })
      expect(yield* kv.get("ttl:gone")).toEqual({ state: "gone" })

      yield* TestClock.adjust("1001 millis")
      expect(yield* rows("ttl:gone")).toBe(1)

      expect(yield* kv.get("ttl:gone")).toBeUndefined()
      expect(yield* rows("ttl:gone")).toBe(0)
      expect(yield* kv.get("ttl:live")).toEqual({ state: "live" })
      expect(yield* KV.scanAll(kv, "ttl:")).toEqual([{ key: "ttl:live", value: { state: "live" } }])
    }),
  )

  it.effect("swaps only when the stored value is the expected one", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const cas = compareAndSet(kv)

      expect(yield* cas("cas:item", undefined, { n: 0 })).toBe(true)
      expect(yield* kv.get("cas:item")).toEqual({ n: 0 })

      expect(yield* cas("cas:item", undefined, { n: 1 })).toBe(false)
      expect(yield* kv.get("cas:item")).toEqual({ n: 0 })

      expect(yield* cas("cas:item", { n: 0 }, { n: 2 })).toBe(true)
      expect(yield* kv.get("cas:item")).toEqual({ n: 2 })

      expect(yield* cas("cas:item", { n: 0 }, { n: 3 })).toBe(false)
      expect(yield* kv.get("cas:item")).toEqual({ n: 2 })

      yield* kv.set("cas:order", { a: 1, b: 2 })
      expect(yield* cas("cas:order", { b: 2, a: 1 }, { c: 3 })).toBe(true)
      expect(yield* kv.get("cas:order")).toEqual({ c: 3 })

      yield* kv.set("cas:expired", "old", { ttl: 500 })
      yield* TestClock.adjust("501 millis")
      expect(yield* cas("cas:expired", undefined, "new")).toBe(true)
      expect(yield* kv.get("cas:expired")).toBe("new")

      expect(yield* cas("cas:ttl", undefined, "value", { ttl: 1_000 })).toBe(true)
      yield* TestClock.adjust("1001 millis")
      expect(yield* kv.get("cas:ttl")).toBeUndefined()
    }),
  )

  it.effect("scans a prefix in key order across pages", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      yield* Effect.forEach(
        ["beta", "éclair", "alpha"],
        (suffix) => kv.set(`prefix:${suffix}`, { suffix }),
        { discard: true },
      )
      yield* kv.set("outside:other", { suffix: "other" })

      const first = yield* kv.scan({ prefix: "prefix:", limit: 2 })
      expect(first).toEqual({
        entries: [
          { key: "prefix:alpha", value: { suffix: "alpha" } },
          { key: "prefix:beta", value: { suffix: "beta" } },
        ],
        next: "prefix:beta",
      })
      expect(yield* kv.scan({ prefix: "prefix:", after: first.next, limit: 2 })).toEqual({
        entries: [{ key: "prefix:éclair", value: { suffix: "éclair" } }],
      })
      expect(yield* KV.scanAll(kv, "prefix:", 1)).toEqual([
        { key: "prefix:alpha", value: { suffix: "alpha" } },
        { key: "prefix:beta", value: { suffix: "beta" } },
        { key: "prefix:éclair", value: { suffix: "éclair" } },
      ])
    }),
  )

  bounded({ maxEntries: 3 }).effect("evicts the least recently written entries past the count bound", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      yield* Effect.forEach(
        [0, 1, 2, 3, 4],
        (index) => Effect.andThen(kv.set(`count:${index}`, index), TestClock.adjust("1 millis")),
        { discard: true },
      )

      expect(yield* KV.scanAll(kv, "count:")).toEqual([
        { key: "count:2", value: 2 },
        { key: "count:3", value: 3 },
        { key: "count:4", value: 4 },
      ])
    }),
  )

  bounded({ maxBytes: 230 }).effect("evicts the least recently written entries past the size bound", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const value = "x".repeat(100)
      yield* Effect.forEach(
        [0, 1, 2],
        (index) => Effect.andThen(kv.set(`bytes:${index}`, value), TestClock.adjust("1 millis")),
        { discard: true },
      )

      expect(yield* KV.scanAll(kv, "bytes:")).toEqual([
        { key: "bytes:1", value },
        { key: "bytes:2", value },
      ])
    }),
  )
})