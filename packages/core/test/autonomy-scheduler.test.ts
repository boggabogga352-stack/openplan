import { describe, expect, test } from "bun:test"
import { makeScheduler } from "@openplan/core/autonomy/scheduler/index"

describe("Autonomy scheduler", () => {
  test("admits higher priority first and breaks priority ties by queue age", async () => {
    let clock = 0
    const scheduler = makeScheduler({ concurrency: 1, now: () => clock })

    scheduler.submit({ id: "old", priority: 2 })
    clock = 3
    scheduler.submit({ id: "new", priority: 2 })
    clock = 5
    scheduler.submit({ id: "low", priority: 1 })
    scheduler.submit({ id: "high", priority: 9 })

    const started: string[] = []
    const results = await scheduler.run((job) => {
      started.push(job.id)
      return job.id
    })

    expect(started).toEqual(["high", "old", "new", "low"])
    expect(Object.keys(results)).toEqual(["high", "old", "new", "low"])
    expect(results.old).toEqual({ status: "completed", value: "old" })
  })

  test("aging lets a starved low-priority job overtake fresh high-priority work", async () => {
    let clock = 0
    const scheduler = makeScheduler({ concurrency: 1, agingMs: 100, now: () => clock })
    scheduler.submit({ id: "starved", priority: 1, agent: "slow" })
    clock = 500
    scheduler.submit({ id: "favored", priority: 5, agent: "fast" })
    clock = 550

    const started: string[] = []
    await scheduler.run((job) => {
      started.push(job.id)
    })

    expect(started).toEqual(["starved", "favored"])
    expect(scheduler.stats().agents.slow).toEqual({ started: 1, completed: 1, failed: 0, waitMs: 550 })
    expect(scheduler.stats().agents.fast).toEqual({ started: 1, completed: 1, failed: 0, waitMs: 50 })

    const strict = makeScheduler({ concurrency: 1, now: () => 550 })
    strict.submit({ id: "starved", priority: 1 })
    strict.submit({ id: "favored", priority: 5 })

    const strictOrder: string[] = []
    await strict.run((job) => {
      strictOrder.push(job.id)
    })

    expect(strictOrder).toEqual(["favored", "starved"])
  })

  test("never exceeds the configured concurrency", async () => {
    const scheduler = makeScheduler({ concurrency: 2, now: () => 0 })
    for (let index = 0; index < 6; index++) scheduler.submit({ id: `job-${index}`, priority: 0 })

    let active = 0
    let peak = 0
    const results = await scheduler.run(async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
    })

    expect(peak).toBe(2)
    expect(Object.keys(results)).toHaveLength(6)
    expect(scheduler.stats().running).toBe(0)
    expect(scheduler.stats().queued).toBe(0)
  })

  test("isolates a failure to its own job", async () => {
    const scheduler = makeScheduler({ concurrency: 1, now: () => 0 })
    scheduler.submit({ id: "ok-1", priority: 3, agent: "worker" })
    scheduler.submit({ id: "boom", priority: 2, agent: "worker" })
    scheduler.submit({ id: "ok-2", priority: 1, agent: "worker" })

    const results = await scheduler.run((job) => {
      if (job.id === "boom") throw new Error("boom")
      return job.id
    })

    expect(results["ok-1"]).toEqual({ status: "completed", value: "ok-1" })
    expect(results["ok-2"]).toEqual({ status: "completed", value: "ok-2" })
    expect(results.boom.status).toBe("failed")
    if (results.boom.status === "failed") expect(results.boom.error).toBeInstanceOf(Error)
    expect(scheduler.stats().agents.worker).toEqual({ started: 3, completed: 2, failed: 1, waitMs: 0 })
  })

  test("never starts a job cancelled while queued", async () => {
    const scheduler = makeScheduler({ concurrency: 1, now: () => 0 })
    scheduler.submit({ id: "keep", priority: 2 })
    scheduler.submit({ id: "drop", priority: 1 })

    expect(scheduler.cancel("drop")).toBe(true)
    expect(scheduler.cancel("drop")).toBe(false)
    expect(scheduler.cancel("missing")).toBe(false)

    const started: string[] = []
    const results = await scheduler.run((job) => {
      started.push(job.id)
    })

    expect(started).toEqual(["keep"])
    expect(Object.keys(results)).toEqual(["keep"])
    expect(scheduler.stats().queued).toBe(0)
  })

  test("cancels a queued job from inside a running job", async () => {
    const scheduler = makeScheduler({ concurrency: 1, now: () => 0 })
    scheduler.submit({ id: "first", priority: 2 })
    scheduler.submit({ id: "second", priority: 1 })

    const started: string[] = []
    const results = await scheduler.run(async (job) => {
      started.push(job.id)
      expect(scheduler.cancel("first")).toBe(false)
      if (job.id === "first") expect(scheduler.cancel("second")).toBe(true)
    })

    expect(started).toEqual(["first"])
    expect(Object.keys(results)).toEqual(["first"])
  })

  test("reports per-agent counters and wait time for fair progress", async () => {
    let clock = 0
    const scheduler = makeScheduler({ concurrency: 1, now: () => clock })
    scheduler.submit({ id: "a-1", priority: 3, agent: "alpha" })
    clock = 5
    scheduler.submit({ id: "b-1", priority: 2, agent: "beta" })
    clock = 9
    scheduler.submit({ id: "a-2", priority: 1, agent: "alpha" })
    clock = 20

    const started: string[] = []
    await scheduler.run((job) => {
      started.push(job.id)
    })

    expect(started).toEqual(["a-1", "b-1", "a-2"])
    expect(scheduler.stats()).toEqual({
      queued: 0,
      running: 0,
      agents: {
        alpha: { started: 2, completed: 2, failed: 0, waitMs: 31 },
        beta: { started: 1, completed: 1, failed: 0, waitMs: 15 },
      },
    })
  })

  test("is deterministic, falling back to id for full ties", async () => {
    const order = async () => {
      const scheduler = makeScheduler({ concurrency: 1, now: () => 42 })
      for (const id of ["b", "a", "c"]) scheduler.submit({ id, priority: 1 })
      const started: string[] = []
      await scheduler.run((job) => {
        started.push(job.id)
      })
      return started
    }

    expect(await order()).toEqual(["a", "b", "c"])
    expect(await order()).toEqual(["a", "b", "c"])
  })
})