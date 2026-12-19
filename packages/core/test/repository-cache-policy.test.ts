import { describe, expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { RepositoryCache } from "@openplan/core/repository-cache"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

describe("RepositoryCache policy", () => {
  it.effect("evicts the least recently used entry when capacity is exceeded", () =>
    Effect.gen(function* () {
      const cache = RepositoryCache.makeCache<number>({ capacity: 2 })
      yield* cache.set("a", 1)
      yield* cache.set("b", 2)

      // A read makes `a` the most recently used entry, so `b` is evicted next.
      expect(yield* cache.get("a")).toBe(1)
      yield* cache.set("c", 3)

      expect(yield* cache.get("b")).toBeUndefined()
      expect(yield* cache.get("a")).toBe(1)
      expect(yield* cache.get("c")).toBe(3)
      expect((yield* cache.stats()).evictions).toBe(1)
    }),
  )

  it.effect("expires entries after the ttl using the test clock", () =>
    Effect.gen(function* () {
      const cache = RepositoryCache.makeCache<string>({ ttl: Duration.seconds(10) })
      yield* cache.set("repo", "head")

      yield* TestClock.adjust("9 seconds")
      expect(yield* cache.get("repo")).toBe("head")

      yield* TestClock.adjust("2 seconds")
      expect(yield* cache.get("repo")).toBeUndefined()

      const stats = yield* cache.stats()
      expect(stats.expirations).toBe(1)
      expect(stats.misses).toBe(1)
      expect(stats.size).toBe(0)
    }),
  )

  it.effect("drops a repository and its branch entries with one prefix invalidation", () =>
    Effect.gen(function* () {
      const cache = RepositoryCache.makeCache<number>()
      yield* cache.set("/repos/github.com/acme/app", 1)
      yield* cache.set("/repos/github.com/acme/app@feature", 2)
      yield* cache.set("/repos/github.com/acme/other", 3)

      expect(yield* cache.invalidate("/repos/github.com/acme/app")).toBe(2)

      expect(yield* cache.get("/repos/github.com/acme/app")).toBeUndefined()
      expect(yield* cache.get("/repos/github.com/acme/app@feature")).toBeUndefined()
      expect(yield* cache.get("/repos/github.com/acme/other")).toBe(3)
      expect((yield* cache.stats()).invalidations).toBe(2)
    }),
  )

  it.effect("reports hits, misses, evictions, and size for diagnostics", () =>
    Effect.gen(function* () {
      const cache = RepositoryCache.makeCache<number>({ capacity: 1 })
      yield* cache.set("a", 1)

      expect(yield* cache.get("a")).toBe(1)
      expect(yield* cache.get("missing")).toBeUndefined()
      yield* cache.set("b", 2)

      expect(yield* cache.stats()).toMatchObject({
        hits: 1,
        misses: 1,
        evictions: 1,
        expirations: 0,
        invalidations: 0,
        size: 1,
        capacity: 1,
      })
    }),
  )

  it.effect("recomputes on a miss but serves a hit without recomputing", () =>
    Effect.gen(function* () {
      const cache = RepositoryCache.makeCache<number>()
      let computes = 0
      const compute = Effect.sync(() => {
        computes++
        return 42
      })

      expect(yield* cache.getOrCompute("key", compute)).toBe(42)
      expect(computes).toBe(1)

      expect(yield* cache.getOrCompute("key", compute)).toBe(42)
      expect(computes).toBe(1)

      yield* cache.remove("key")
      expect(yield* cache.getOrCompute("key", compute)).toBe(42)
      expect(computes).toBe(2)
      expect((yield* cache.stats()).hits).toBe(1)
    }),
  )
})
