import { describe, expect } from "bun:test"
import { AIError, HttpContext } from "@openplan/ai/effect"
import { ModelRetry } from "@openplan/core/model-retry"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const error = (reason: AIError["reason"]) => new AIError({ reason })

const provider = error(new AIError.Provider({ problem: "internal", message: "internal" }))
const rateLimit = (retryAfterMs: number) => error(new AIError.RateLimit({ message: "rate limited", retryAfterMs }))

const decision = (cause: AIError, retry = cause.isRetryable) =>
  Effect.gen(function* () {
    const policy = yield* ModelRetry.policy
    return yield* policy({ cause, retry })
  })

// Drives one policy until it gives up, sleeping each delay on the TestClock and returning what it saw.
const retries = (
  policy: (input: { cause: AIError; retry: boolean }) => Effect.Effect<ModelRetry.Decision | undefined>,
) =>
  Effect.gen(function* () {
    const seen: ModelRetry.Decision[] = []
    while (true) {
      const next = yield* policy({ cause: provider, retry: true })
      if (next === undefined || !next.retry) break
      seen.push(next)
      yield* TestClock.adjust(Duration.millis(next.delay))
    }
    return seen
  })

describe("ModelRetry.classify", () => {
  it.effect("marks auth and invalid requests terminal even when the provider says to retry", () =>
    Effect.gen(function* () {
      const unauthorized = error(
        new AIError.Authentication({
          message: "unauthorized",
          http: new HttpContext({
            url: "https://example.com/v1/responses",
            status: 401,
            headers: { "x-should-retry": "true" },
          }),
        }),
      )
      // The AI package trusts the header; the retry policy does not let it resurrect a terminal failure.
      expect(unauthorized.isRetryable).toBe(true)
      expect(ModelRetry.classify(unauthorized)).toEqual({ retryable: false, reason: "authentication" })
      expect(ModelRetry.classify(error(new AIError.InvalidRequest({ message: "bad parameter" })))).toEqual({
        retryable: false,
        reason: "invalid-request",
      })
      expect((yield* decision(unauthorized))?.retry).toBe(false)
      expect((yield* decision(error(new AIError.InvalidRequest({ message: "bad parameter" }))))?.retry).toBe(false)
    }),
  )

  it.effect("keeps provider and transport trouble retryable", () =>
    Effect.gen(function* () {
      expect(ModelRetry.classify(provider)).toEqual({ retryable: true, reason: "provider" })
      expect(ModelRetry.classify(rateLimit(1_000))).toEqual({ retryable: true, reason: "rate-limit" })
      const unreachable = error(
        new AIError.Network({
          message: "getaddrinfo ENOTFOUND openplan.ai",
          transport: "http",
          operation: "request",
          code: "ENOTFOUND",
        }),
      )
      expect(ModelRetry.classify(unreachable)).toEqual({ retryable: true, reason: "network" })
    }),
  )
})

describe("ModelRetry.policy", () => {
  it.effect("never retries a terminal failure, even when the caller marks it retryable", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy
      const terminal = [
        error(new AIError.Authentication({ message: "unauthorized" })),
        error(new AIError.InvalidRequest({ message: "bad parameter" })),
        error(new AIError.ContextOverflow({ message: "too long" })),
        error(new AIError.ContentFilter({ message: "blocked" })),
        error(new AIError.InvalidOutput({ message: "undecodable" })),
        error(new AIError.QuotaExceeded({ message: "out of credits" })),
      ]
      for (const cause of terminal) {
        const next = yield* policy({ cause, retry: true })
        expect(next?.retry).toBe(false)
        expect(next?.delay).toBe(0)
        // The attempt is still numbered: provider hooks recover a 401 by taking over the next attempt.
        expect(next?.attempt).toBeGreaterThan(1)
      }
    }),
  )

  it.effect("bounds attempts to the retry allowance", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy
      const seen = yield* retries(policy)
      expect(seen.map((next) => next.attempt)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
      expect(seen).toHaveLength(ModelRetry.MAX_RETRIES)
    }),
  )

  it.effect("stops retrying once the wall-clock budget is spent", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy
      expect((yield* policy({ cause: provider, retry: true }))?.retry).toBe(true)
      // A slow first attempt can consume the whole budget before the next retry is considered.
      yield* TestClock.adjust(Duration.millis(Duration.toMillis(ModelRetry.RETRY_BUDGET)))
      expect(yield* policy({ cause: provider, retry: true })).toBeUndefined()
    }),
  )

  it.effect("honours the provider's retry-after over the jittered backoff", () =>
    Effect.gen(function* () {
      const next = yield* decision(rateLimit(45_000))
      expect(next?.retry).toBe(true)
      expect(next?.reason).toBe("retry-after")
      expect(next?.delay).toBe(45_000)

      const capped = yield* decision(rateLimit(Duration.toMillis("1 hour")))
      expect(capped?.reason).toBe("retry-after")
      expect(capped?.delay).toBe(Duration.toMillis("15 minutes"))
    }),
  )

  it.effect("keeps every jittered backoff delay inside its bounds", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy
      const seen = yield* retries(policy)
      const delays = seen.map((next) => next.delay)
      // 2s exponential capped at a 10s gap, scaled by the 0.8–1.2 jitter.
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(1_600)
      expect(Math.max(...delays)).toBeLessThanOrEqual(12_000)
      // The clock is the only thing that moved: no wall-clock sleeps and no negative delays.
      expect(delays.every((delay) => delay > 0)).toBe(true)
    }),
  )

  it.effect("uses the unreachable schedule and its own one-hour budget", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy
      const unreachable = error(
        new AIError.Network({
          message: "getaddrinfo ENOTFOUND openplan.ai",
          transport: "http",
          operation: "request",
          code: "ENOTFOUND",
        }),
      )
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const next = yield* policy({ cause: unreachable, retry: true })
        if (next === undefined || !next.retry) break
        expect(next.reason).toBe("unreachable")
        delays.push(next.delay)
        yield* TestClock.adjust(Duration.millis(next.delay))
      }
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect((yield* Clock.currentTimeMillis) - started).toBeGreaterThanOrEqual(
        Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW),
      )
    }),
  )
})
