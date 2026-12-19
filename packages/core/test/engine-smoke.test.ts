import { describe, expect, test } from "bun:test"
import { capabilities } from "@openplan/core/engine/index"
import { createBreaker } from "@openplan/core/engine/breaker/index"
import { createCache } from "@openplan/core/engine/cache/index"
import { createLimiter } from "@openplan/core/engine/limiter/index"
import { createRegistry } from "@openplan/core/engine/metrics/index"
import { createRedactor } from "@openplan/core/engine/redact/index"
import { createRetry } from "@openplan/core/engine/retry/index"
import { createRouter } from "@openplan/core/engine/router/index"

describe("engine", () => {
  test("the catalogue matches the folders", () => {
    expect(capabilities.map((entry) => entry.name)).toEqual([
      "breaker",
      "cache",
      "limiter",
      "metrics",
      "redact",
      "retry",
      "router",
    ])
  })

  test("cache expires on the injected clock and reports evictions", () => {
    let at = 0
    const cache = createCache<number>({ capacity: 2, ttlMs: 10, now: () => at })
    cache.set("a", 1)
    expect(cache.set("b", 2)).toEqual([])
    expect(cache.set("c", 3)).toEqual(["a"])
    at = 11
    expect(cache.get("b")).toBeUndefined()
    expect(cache.stats().expirations).toBeGreaterThan(0)
  })

  test("breaker opens at the threshold and half-opens after openMs", () => {
    let at = 0
    const breaker = createBreaker({ failureThreshold: 2, openMs: 1_000, now: () => at })
    breaker.failure("502")
    breaker.failure("502")
    expect(breaker.allow()).toEqual({ ok: false, retryAfterMs: 1_000, state: "open" })
    at = 1_000
    expect(breaker.allow()).toEqual({ ok: true, state: "half-open" })
  })

  test("limiter refills against the clock", () => {
    let at = 0
    const limiter = createLimiter({ rate: 1, burst: 2, now: () => at })
    expect(limiter.tryAcquire(2)).toEqual({ ok: true, remaining: 0 })
    expect(limiter.tryAcquire(1).ok).toBe(false)
    at = 1_000
    expect(limiter.tryAcquire(1)).toEqual({ ok: true, remaining: 0 })
  })

  test("retry backs off, refuses a 400 and stops at the deadline", () => {
    const policy = createRetry({ attempts: 3, baseMs: 100, seed: 7, deadline: 5_000 })
    expect(policy.decide({ attempt: 1, error: 503 })).toMatchObject({ kind: "retry", attempt: 1 })
    expect(policy.decide({ attempt: 1, error: 400 })).toMatchObject({ kind: "fail", reason: "not-retryable" })
    expect(policy.decide({ attempt: 1, error: 503, elapsedMs: 5_000 })).toMatchObject({
      kind: "fail",
      reason: "deadline",
    })
  })

  test("router rejects what misses a constraint and explains the winner", () => {
    const router = createRouter({
      candidates: [
        { id: "cheap", quality: 0.6, costPerMTok: 1, latencyMs: 900, reliability: 0.9 },
        { id: "smart", quality: 0.95, costPerMTok: 12, latencyMs: 2_500, reliability: 0.95 },
      ],
    })
    expect(router.pick({ maxCost: 5 })).toMatchObject({ ok: true, id: "cheap" })
    const refused = router.pick({ capabilities: ["vision"] })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.rejected.map((entry) => entry.id)).toEqual(["cheap", "smart"])
  })

  test("metrics render prometheus text with a +Inf bucket", () => {
    const registry = createRegistry()
    registry.counter("requests_total", { route: "/api" }).inc()
    registry.histogram("request_ms", undefined, { buckets: [10, 100] }).observe(42)
    const text = registry.render()
    expect(text).toContain('requests_total{route="/api"} 1')
    expect(text).toContain('request_ms_bucket{le="+Inf"} 1')
  })

  test("redaction never echoes the middle of a secret", () => {
    const redactor = createRedactor()
    const result = redactor.redact("token=ghp_abcdefghijklmnopqrstuvwxyz0123")
    expect(result.changed).toBe(true)
    expect(result.text).not.toContain("ghp_")
    expect(result.findings[0]?.preview).toBe("ghp_…")
    expect(redactor.contains("nothing to see")).toBe(false)
  })
})
