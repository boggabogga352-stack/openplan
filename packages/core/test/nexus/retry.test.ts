import { describe, expect, test } from "bun:test"
import {
  attempt,
  backoff,
  CircuitBreaker,
  isRetryableError,
  isRetryableStatus,
  retryDelays,
} from "@openplan/core/nexus/retry"

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const recorder = () => {
  const sleeps: number[] = []
  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  return { sleeps, sleep }
}

const fakeClock = (start = 0) => {
  const now = { value: start }
  return { now, clock: () => now.value }
}

describe("backoff", () => {
  test("is deterministic with a seeded random", () => {
    const random = seeded(7)
    const first = backoff(4, { baseMs: 100, factor: 3, jitter: 0.5, random: seeded(7) })
    const second = backoff(4, { baseMs: 100, factor: 3, jitter: 0.5, random })
    expect(first).toBe(second)
    expect(first).toBeGreaterThanOrEqual(1350)
    expect(first).toBeLessThanOrEqual(2700)
  })

  test("grows exponentially without jitter and honours the base", () => {
    const options = { baseMs: 100, factor: 2, jitter: 0, random: () => 0.5 }
    expect([1, 2, 3, 4].map((step) => backoff(step, options))).toEqual([100, 200, 400, 800])
    expect(backoff(0, options)).toBe(100)
  })

  test("caps the exponential delay", () => {
    const jittered = backoff(20, { baseMs: 100, capMs: 1_000, factor: 2, jitter: 0.5, random: () => 1 })
    const flat = backoff(20, { baseMs: 100, capMs: 1_000, factor: 2, jitter: 0, random: () => 1 })
    expect(jittered).toBe(1_000)
    expect(flat).toBe(1_000)
    expect(backoff(20, { baseMs: 100, capMs: 1_000, factor: 2, jitter: 0.5, random: () => 0 })).toBe(500)
  })

  test("keeps full jitter inside the requested band", () => {
    const random = seeded(11)
    for (let step = 1; step <= 40; step++) {
      const delay = backoff(step, { baseMs: 100, capMs: 10_000, factor: 2, jitter: 0.5, random })
      const ceiling = Math.min(100 * 2 ** (step - 1), 10_000)
      expect(delay).toBeGreaterThanOrEqual(ceiling * 0.5)
      expect(delay).toBeLessThanOrEqual(ceiling)
    }
  })

  test("retryDelays matches repeated backoff calls with the same seed", () => {
    const options = { baseMs: 50, factor: 2, jitter: 0.5 }
    const bulk = retryDelays(5, { ...options, random: seeded(3) })
    const random = seeded(3)
    const single = [1, 2, 3, 4, 5].map((step) => backoff(step, { ...options, random }))
    expect(bulk).toEqual(single)
    expect(retryDelays(0)).toEqual([])
  })
})

describe("retryable classification", () => {
  test("accepts transient HTTP statuses and rejects permanent ones", () => {
    for (const status of [408, 409, 425, 429, 500, 502, 503, 504, 599]) {
      expect(isRetryableStatus(status)).toBe(true)
    }
    for (const status of [200, 201, 400, 401, 403, 404, 422, 501]) {
      expect(isRetryableStatus(status)).toBe(false)
    }
  })

  test("recognises transport codes and messages", () => {
    expect(isRetryableError(Object.assign(new Error("boom"), { code: "ECONNRESET" }))).toBe(true)
    expect(isRetryableError(new Error("connect ETIMEDOUT 10.0.0.1:443"))).toBe(true)
    expect(isRetryableError(new Error("socket hang up"))).toBe(true)
    expect(isRetryableError(new Error("provider overloaded, try later"))).toBe(true)
    expect(isRetryableError(new Error("rate limit exceeded"))).toBe(true)
    expect(isRetryableError({ status: 503 })).toBe(true)
    expect(isRetryableError(new Error("upstream returned 502"))).toBe(true)
  })

  test("rejects plain, permanent, and nested non-retryable errors", () => {
    expect(isRetryableError(new Error("bad request"))).toBe(false)
    expect(isRetryableError({ status: 501 })).toBe(false)
    expect(isRetryableError({ status: 400, message: "invalid schema" })).toBe(false)
    expect(isRetryableError(new Error("boom", { cause: new Error("missing field") }))).toBe(false)
    expect(isRetryableError(null)).toBe(false)
    expect(isRetryableError(undefined)).toBe(false)
    expect(isRetryableError("ECONNRESET")).toBe(true)
  })
})

describe("CircuitBreaker", () => {
  test("opens after the consecutive failure threshold and blocks calls", () => {
    const { clock, now } = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1_000, now: clock })
    breaker.recordFailure()
    breaker.recordFailure()
    expect(breaker.state()).toBe("closed")
    expect(breaker.allow()).toBe(true)

    breaker.recordFailure()
    expect(breaker.state()).toBe("open")
    expect(breaker.allow()).toBe(false)
    expect(breaker.snapshot()).toEqual({ state: "open", failures: 3, successes: 0, openedAt: now.value })
  })

  test("transitions to half-open after cooldown and admits one probe", () => {
    const { clock, now } = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 500, now: clock })
    breaker.recordFailure()

    now.value = 499
    expect(breaker.state()).toBe("open")
    expect(breaker.allow()).toBe(false)

    now.value = 500
    expect(breaker.state()).toBe("half-open")
    expect(breaker.snapshot().state).toBe("half-open")
    expect(breaker.allow()).toBe(true)
    expect(breaker.allow()).toBe(false)
  })

  test("closes after the probe success threshold", () => {
    const { clock, now } = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, successThreshold: 2, cooldownMs: 100, now: clock })
    breaker.recordFailure()
    now.value = 100

    expect(breaker.allow()).toBe(true)
    breaker.recordSuccess()
    expect(breaker.state()).toBe("half-open")
    expect(breaker.allow()).toBe(true)
    breaker.recordSuccess()

    expect(breaker.state()).toBe("closed")
    expect(breaker.snapshot()).toEqual({ state: "closed", failures: 0, successes: 0 })
  })

  test("reopens when a half-open probe fails", () => {
    const { clock, now } = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: clock })
    breaker.recordFailure()
    breaker.recordFailure()
    now.value = 100

    expect(breaker.allow()).toBe(true)
    breaker.recordFailure()

    expect(breaker.state()).toBe("open")
    expect(breaker.allow()).toBe(false)
    expect(breaker.snapshot().openedAt).toBe(100)
  })

  test("resets back to a clean closed state", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2 })
    breaker.recordFailure()
    breaker.recordFailure()
    expect(breaker.state()).toBe("open")

    breaker.reset()

    expect(breaker.state()).toBe("closed")
    expect(breaker.allow()).toBe(true)
    expect(breaker.snapshot()).toEqual({ state: "closed", failures: 0, successes: 0 })
  })
})

describe("attempt", () => {
  test("returns the first successful value without sleeping", async () => {
    const { sleeps, sleep } = recorder()
    const calls: number[] = []
    const outcome = await attempt(
      async (call) => {
        calls.push(call)
        return "ready"
      },
      { sleep },
    )

    expect(outcome).toEqual({ ok: true, value: "ready", attempts: 1 })
    expect(calls).toEqual([1])
    expect(sleeps).toEqual([])
  })

  test("retries a transient failure and then succeeds", async () => {
    const { sleeps, sleep } = recorder()
    const calls: number[] = []
    const outcome = await attempt<number>(
      async (call) => {
        calls.push(call)
        if (call < 3) throw new Error("socket hang up")
        return call * 10
      },
      { attempts: 5, sleep, backoff: { baseMs: 100, factor: 2, jitter: 0 } },
    )

    expect(outcome).toEqual({ ok: true, value: 30, attempts: 3 })
    expect(calls).toEqual([1, 2, 3])
    expect(sleeps).toEqual([100, 200])
  })

  test("exhausts attempts and returns the last error", async () => {
    const { sleeps, sleep } = recorder()
    const errors: Error[] = []
    const outcome = await attempt(
      async (call) => {
        const error = new Error(`503 service unavailable on ${call}`)
        errors.push(error)
        throw error
      },
      { attempts: 3, sleep, backoff: { baseMs: 50, capMs: 80, factor: 5, jitter: 0 } },
    )

    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error("expected failure")
    expect(outcome.attempts).toBe(3)
    expect(outcome.error).toBe(errors[2])
    expect(sleeps).toEqual([50, 80])
  })

  test("short-circuits a non-retryable error", async () => {
    const { sleeps, sleep } = recorder()
    const calls: number[] = []
    const outcome = await attempt(
      async (call) => {
        calls.push(call)
        throw new Error("400 bad request")
      },
      { attempts: 4, sleep },
    )

    expect(outcome).toEqual({ ok: false, error: new Error("400 bad request"), attempts: 1 })
    expect(calls).toEqual([1])
    expect(sleeps).toEqual([])
  })

  test("honours a custom shouldRetry override", async () => {
    const { sleeps, sleep } = recorder()
    let calls = 0
    const outcome = await attempt(
      async () => {
        calls += 1
        throw new Error("ECONNRESET")
      },
      { attempts: 3, sleep, shouldRetry: () => false },
    )

    expect(outcome.ok).toBe(false)
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
  })

  test("rejects immediately when the breaker is already open", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1 })
    breaker.recordFailure()
    let calls = 0

    const outcome = await attempt(
      async () => {
        calls += 1
        return "unused"
      },
      { breaker },
    )

    expect(outcome.ok).toBe(false)
    expect(outcome.attempts).toBe(0)
    expect(calls).toBe(0)
    if (!outcome.ok) expect(String(outcome.error)).toContain("circuit breaker is open")
  })

  test("does not count breaker rejections as provider attempts", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1 })
    const { sleeps, sleep } = recorder()
    let calls = 0

    const outcome = await attempt(
      async () => {
        calls += 1
        throw new Error("ETIMEDOUT")
      },
      { attempts: 5, breaker, sleep },
    )

    expect(outcome.ok).toBe(false)
    expect(outcome.attempts).toBe(1)
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(breaker.state()).toBe("open")
  })

  test("records provider success on the breaker", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3 })
    breaker.recordFailure()
    breaker.recordFailure()

    const outcome = await attempt(async () => "ok", { breaker })

    expect(outcome).toEqual({ ok: true, value: "ok", attempts: 1 })
    expect(breaker.snapshot()).toEqual({ state: "closed", failures: 0, successes: 0 })
  })
})
