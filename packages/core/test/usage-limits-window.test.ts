import { expect } from "bun:test"
import { UsageLimits } from "@openplan/core/usage-limits"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const use = (limiter: UsageLimits.Limiter, key: string, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => limiter.acquire(key), { discard: true })

it.effect("keeps a burst that straddles a fixed window boundary limited", () =>
  Effect.gen(function* () {
    const limiter = UsageLimits.makeLimiter({ limit: 3, windowMs: 60_000 })

    // Three uses right before the fixed window would roll over at 60s.
    yield* TestClock.adjust("59 seconds")
    yield* use(limiter, "wrk", 3)

    // A fixed window would have reset here and allowed three more; sliding still counts the first three.
    yield* TestClock.adjust("2 seconds")
    const error = yield* limiter.acquire("wrk").pipe(Effect.flip)
    expect(error).toMatchObject({
      _tag: "UsageLimits.LimitExceeded",
      key: "wrk",
      limit: 3,
      used: 3,
      retryAfterMs: 58_000,
    })

    yield* TestClock.adjust("58 seconds")
    expect(yield* limiter.acquire("wrk")).toMatchObject({ used: 1, remaining: 2 })
  }),
)

it.effect("slides the window so old usage expires", () =>
  Effect.gen(function* () {
    const limiter = UsageLimits.makeLimiter({ limit: 2, windowMs: 10_000 })
    yield* use(limiter, "wrk", 2)

    yield* TestClock.adjust("5 seconds")
    expect(yield* limiter.acquire("wrk").pipe(Effect.flip)).toMatchObject({
      limit: 2,
      used: 2,
      retryAfterMs: 5_000,
    })

    // Both uses age out together at 10s.
    yield* TestClock.adjust("5 seconds")
    expect(yield* limiter.status("wrk")).toMatchObject({ used: 0, remaining: 2, resetInMs: 0 })
    expect(yield* limiter.acquire("wrk")).toMatchObject({ used: 1, remaining: 1, resetInMs: 10_000 })
  }),
)

it.effect("isolates keys from each other", () =>
  Effect.gen(function* () {
    const limiter = UsageLimits.makeLimiter({ limit: 1, windowMs: 10_000 })

    expect(yield* limiter.acquire("a")).toMatchObject({ used: 1, remaining: 0 })
    expect(yield* limiter.acquire("a").pipe(Effect.flip)).toMatchObject({ key: "a", used: 1 })
    expect(yield* limiter.acquire("b")).toMatchObject({ used: 1, remaining: 0 })

    yield* TestClock.adjust("4 seconds")
    expect(yield* limiter.acquire("b").pipe(Effect.flip)).toMatchObject({ key: "b", retryAfterMs: 6_000 })
    expect(yield* limiter.status("c")).toMatchObject({ used: 0, remaining: 1 })

    yield* limiter.reset("a")
    expect(yield* limiter.status("a")).toMatchObject({ used: 0, remaining: 1 })
    expect(yield* limiter.acquire("a")).toMatchObject({ used: 1, remaining: 0 })
    // Resetting one key leaves the other's usage alone.
    expect(yield* limiter.status("b")).toMatchObject({ used: 1, remaining: 0, resetInMs: 6_000 })
  }),
)

it.effect("reports remaining quota and the reset time as the window slides", () =>
  Effect.gen(function* () {
    const limiter = UsageLimits.makeLimiter({ limit: 4, windowMs: 30_000 })
    yield* use(limiter, "wrk", 2)

    expect(yield* limiter.status("wrk")).toEqual({
      limit: 4,
      windowMs: 30_000,
      used: 2,
      remaining: 2,
      resetAt: 30_000,
      resetInMs: 30_000,
    })

    yield* TestClock.adjust("12 seconds")
    expect(yield* limiter.status("wrk")).toEqual({
      limit: 4,
      windowMs: 30_000,
      used: 2,
      remaining: 2,
      resetAt: 30_000,
      resetInMs: 18_000,
    })

    // At exactly one window the uses expire, so nothing is left and no slot is pending.
    yield* TestClock.adjust("18 seconds")
    expect(yield* limiter.status("wrk")).toMatchObject({ used: 0, remaining: 4, resetAt: 30_000, resetInMs: 0 })
  }),
)

it.effect("reports the configured limit, used count and retry-after when it rejects", () =>
  Effect.gen(function* () {
    const limiter = UsageLimits.makeLimiter({ limit: 2, windowMs: 5_000 })

    yield* TestClock.adjust("1 second")
    yield* use(limiter, "wrk", 2)

    yield* TestClock.adjust("1 second")
    const error = yield* limiter.acquire("wrk").pipe(Effect.flip)
    expect(error).toBeInstanceOf(UsageLimits.LimitExceeded)
    expect(error).toMatchObject({ key: "wrk", limit: 2, used: 2, retryAfterMs: 4_000 })

    // The refused use was not counted, and waiting the retry-after makes room for exactly it.
    expect(yield* limiter.status("wrk")).toMatchObject({ used: 2, remaining: 0 })
    yield* TestClock.adjust("4 seconds")
    expect(yield* limiter.acquire("wrk")).toMatchObject({ used: 1, remaining: 1 })
  }),
)