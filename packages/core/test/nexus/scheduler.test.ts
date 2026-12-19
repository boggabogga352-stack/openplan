import { describe, expect, test } from "bun:test"
import { AdaptiveConcurrency, jitter, RateLimiter, TokenBucket } from "@openplan/core/nexus/scheduler"

describe("AdaptiveConcurrency", () => {
  test("ramps up by one per fast success", () => {
    const scheduler = new AdaptiveConcurrency({ min: 2, max: 6, initial: 2, latencyTargetMs: 1000 })

    expect(scheduler.limit()).toBe(2)
    scheduler.onSuccess(100)
    expect(scheduler.limit()).toBe(3)
    scheduler.onSuccess(999)
    expect(scheduler.limit()).toBe(4)
    scheduler.onSuccess(1000)
    expect(scheduler.limit()).toBe(5)
    scheduler.onSuccess(0)
    expect(scheduler.limit()).toBe(6)
    scheduler.onSuccess(0)
    expect(scheduler.limit()).toBe(6)
    expect(scheduler.snapshot().successes).toBe(5)
  })

  test("does not widen the window when latency exceeds the target", () => {
    const scheduler = new AdaptiveConcurrency({ min: 1, max: 8, initial: 4, latencyTargetMs: 1000 })

    scheduler.onSuccess(1500)
    expect(scheduler.limit()).toBe(4)
    scheduler.onSuccess(2000)
    expect(scheduler.limit()).toBe(4)
    expect(scheduler.snapshot().successes).toBe(2)
    expect(scheduler.snapshot().latencyEwmaMs).toBeCloseTo(1650)
  })

  test("uses a 20s latency target by default", () => {
    const scheduler = new AdaptiveConcurrency()

    scheduler.onSuccess(19_999)
    expect(scheduler.limit()).toBe(2)
    scheduler.onSuccess(20_001)
    expect(scheduler.limit()).toBe(2)
  })

  test("halves the window on failure and reports congestion", () => {
    const seen: number[] = []
    const scheduler = new AdaptiveConcurrency({
      min: 1,
      max: 16,
      initial: 8,
      onCongestion: (limit) => seen.push(limit),
    })

    scheduler.onFailure()
    expect(scheduler.limit()).toBe(4)
    scheduler.onFailure()
    expect(scheduler.limit()).toBe(2)
    scheduler.onFailure()
    expect(scheduler.limit()).toBe(1)
    scheduler.onFailure()
    expect(scheduler.limit()).toBe(1)
    expect(seen).toEqual([4, 2, 1])
    expect(scheduler.snapshot().failures).toBe(4)
  })

  test("shrinks harder on timeout than on failure", () => {
    const failed = new AdaptiveConcurrency({ min: 1, max: 16, initial: 8 })
    const timedOut = new AdaptiveConcurrency({ min: 1, max: 16, initial: 8 })

    failed.onFailure()
    timedOut.onTimeout()

    expect(failed.limit()).toBe(4)
    expect(timedOut.limit()).toBe(2)
    expect(timedOut.limit()).toBeLessThan(failed.limit())
    expect(timedOut.snapshot().timeouts).toBe(1)
  })

  test("clamps growth at max and shrinkage at min", () => {
    const scheduler = new AdaptiveConcurrency({ min: 2, max: 3, initial: 2 })

    for (let index = 0; index < 5; index++) scheduler.onSuccess(1)
    expect(scheduler.limit()).toBe(3)

    for (let index = 0; index < 5; index++) scheduler.onTimeout()
    expect(scheduler.limit()).toBe(2)

    const floor = new AdaptiveConcurrency({ min: 3, max: 3, initial: 3 })
    floor.onTimeout()
    expect(floor.limit()).toBe(3)
  })

  test("gates starts on in-flight count and never goes negative", () => {
    const scheduler = new AdaptiveConcurrency({ min: 1, max: 4, initial: 2 })

    expect(scheduler.onStart()).toBe(true)
    expect(scheduler.onStart()).toBe(true)
    expect(scheduler.onStart()).toBe(false)
    expect(scheduler.inFlight()).toBe(2)

    scheduler.onSettle()
    expect(scheduler.onStart()).toBe(true)
    expect(scheduler.inFlight()).toBe(2)

    scheduler.onSettle()
    scheduler.onSettle()
    scheduler.onSettle()
    expect(scheduler.inFlight()).toBe(0)
  })

  test("updates the latency EWMA with alpha 0.3", () => {
    const scheduler = new AdaptiveConcurrency({ initial: 4, latencyTargetMs: 1000 })

    scheduler.onSuccess(100)
    expect(scheduler.snapshot().latencyEwmaMs).toBeCloseTo(100)
    scheduler.onSuccess(300)
    expect(scheduler.snapshot().latencyEwmaMs).toBeCloseTo(160)
    scheduler.onSuccess(300)
    expect(scheduler.snapshot().latencyEwmaMs).toBeCloseTo(202)
  })

  test("snapshot reports the full state and reset restores the initial window", () => {
    const scheduler = new AdaptiveConcurrency({ min: 2, max: 8, initial: 5, latencyTargetMs: 1000 })

    expect(scheduler.onStart()).toBe(true)
    scheduler.onSuccess(400)
    scheduler.onFailure()
    scheduler.onTimeout()

    expect(scheduler.snapshot()).toEqual({
      limit: 2,
      inFlight: 1,
      latencyEwmaMs: 400,
      successes: 1,
      failures: 1,
      timeouts: 1,
    })

    scheduler.reset()
    expect(scheduler.snapshot()).toEqual({
      limit: 5,
      inFlight: 0,
      latencyEwmaMs: 0,
      successes: 0,
      failures: 0,
      timeouts: 0,
    })
  })

  test("does not fire congestion callbacks on success", () => {
    const seen: number[] = []
    const scheduler = new AdaptiveConcurrency({ min: 1, max: 8, initial: 4, onCongestion: (limit) => seen.push(limit) })

    scheduler.onSuccess(1)
    expect(scheduler.limit()).toBe(5)
    expect(seen).toEqual([])

    scheduler.onFailure()
    expect(scheduler.limit()).toBe(2)
    expect(seen).toEqual([2])
  })
})

describe("TokenBucket", () => {
  test("starts full and refills exactly with elapsed time", () => {
    const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 5 }, 0)

    expect(bucket.available(0)).toBe(10)
    expect(bucket.tryTake(10, 0)).toBe(true)
    expect(bucket.available(0)).toBe(0)

    expect(bucket.available(200)).toBe(1)
    expect(bucket.available(400)).toBe(2)
    expect(bucket.available(2000)).toBe(10)
  })

  test("reports exact wait times when tokens are insufficient", () => {
    const bucket = new TokenBucket({ capacity: 1, refillPerSecond: 2 }, 0)

    expect(bucket.waitMs(1, 0)).toBe(0)
    expect(bucket.tryTake(1, 0)).toBe(true)

    expect(bucket.waitMs(2, 0)).toBe(1000)
    expect(bucket.waitMs(1, 0)).toBe(500)
    expect(bucket.waitMs(1, 250)).toBe(250)
    expect(bucket.waitMs(1, 500)).toBe(0)
  })

  test("refuses takes that cost more than is available", () => {
    const bucket = new TokenBucket({ capacity: 5, refillPerSecond: 1 }, 0)

    expect(bucket.tryTake(6, 0)).toBe(false)
    expect(bucket.available(0)).toBe(5)
    expect(bucket.tryTake(0, 0)).toBe(true)
    expect(bucket.available(0)).toBe(5)
    expect(bucket.tryTake(5, 0)).toBe(true)
    expect(bucket.available(0)).toBe(0)
  })

  test("ignores out-of-order timestamps instead of rewinding", () => {
    const bucket = new TokenBucket({ capacity: 4, refillPerSecond: 10 }, 0)

    expect(bucket.tryTake(4, 0)).toBe(true)
    expect(bucket.available(1000)).toBe(4)

    bucket.refill(500)
    expect(bucket.available(500)).toBe(4)
    expect(bucket.available(1000)).toBe(4)

    expect(bucket.tryTake(4, 500)).toBe(true)
    expect(bucket.available(1200)).toBe(2)
  })
})

describe("RateLimiter", () => {
  test("isolates buckets per key and lists them", () => {
    const limiter = new RateLimiter({ capacity: 2, refillPerSecond: 1 })

    expect(limiter.tryAcquire("alpha", 2, 0)).toBe(true)
    expect(limiter.tryAcquire("alpha", 1, 0)).toBe(false)
    expect(limiter.tryAcquire("beta", 1, 0)).toBe(true)

    expect(limiter.keys()).toEqual(["alpha", "beta"])
    expect(limiter.waitMs("alpha", 1, 0)).toBe(1000)
    expect(limiter.waitMs("beta", 1, 0)).toBe(0)
    expect(limiter.waitMs("gamma", 1, 0)).toBe(0)
    expect(limiter.keys()).toEqual(["alpha", "beta", "gamma"])
  })

  test("refills a key independently of other keys", () => {
    const limiter = new RateLimiter({ capacity: 4, refillPerSecond: 2 })

    expect(limiter.tryAcquire("slow", 4, 0)).toBe(true)
    expect(limiter.tryAcquire("fast", 4, 0)).toBe(true)
    expect(limiter.tryAcquire("fast", 4, 0)).toBe(false)

    expect(limiter.tryAcquire("slow", 1, 500)).toBe(true)
    expect(limiter.tryAcquire("fast", 1, 500)).toBe(true)
    expect(limiter.waitMs("slow", 2, 500)).toBe(1000)
    expect(limiter.waitMs("fast", 4, 500)).toBe(2000)
  })
})

describe("jitter", () => {
  test("stays within the configured bounds for a seeded generator", () => {
    const seeded = (seed: number) => () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }

    for (let index = 0; index < 200; index++) {
      const value = jitter(1000, 0.25, seeded(index))
      expect(value).toBeGreaterThanOrEqual(750)
      expect(value).toBeLessThanOrEqual(1250)
    }
  })

  test("hits symmetric endpoints and clamps the ratio", () => {
    expect(jitter(1000, 0.5, () => 0)).toBe(500)
    expect(jitter(1000, 0.5, () => 1)).toBe(1500)
    expect(jitter(1000, 0.5, () => 0.5)).toBe(1000)
    expect(jitter(1000, 0, () => 0.25)).toBe(1000)
    expect(jitter(100, 4, () => 0)).toBe(0)
    expect(jitter(100, 4, () => 1)).toBe(200)
    expect(jitter(0, 1, () => 0.5)).toBe(0)
  })
})
