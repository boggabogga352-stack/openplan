import { describe, expect, test } from "bun:test"
import {
  makePool,
  PoolError,
  PoolExhausted,
  type Lease,
  type PoolOptions,
} from "@openplan/core/autonomy/pool/index"

const fake = (options: Partial<PoolOptions<string>> = {}) => {
  const created: string[] = []
  const destroyed: string[] = []
  const pool = makePool<string>({
    size: 2,
    create: async () => {
      const id = `dir-${created.length + 1}`
      created.push(id)
      return id
    },
    destroy: async (resource) => {
      destroyed.push(resource)
    },
    ...options,
  })
  return { pool, created, destroyed }
}

const refusal = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (error) => error)

describe("Autonomy lease pool", () => {
  test("acquires a fresh resource, records the owner, and reuses it after release", async () => {
    const { pool, created, destroyed } = fake()

    const lease = await pool.acquire("agent-a")

    expect(lease.owner).toBe("agent-a")
    expect(lease.resource).toBe("dir-1")
    expect(lease.expiresAt).toBe(Number.POSITIVE_INFINITY)
    expect(pool.stats()).toEqual({ total: 1, inUse: 1, free: 0, expired: 0, created: 1, destroyed: 0 })
    expect(pool.holders()).toEqual([{ ...lease, expired: false }])

    expect(await pool.release(lease)).toBe(true)

    expect(pool.stats()).toEqual({ total: 1, inUse: 0, free: 1, expired: 0, created: 1, destroyed: 0 })
    expect(pool.holders()).toEqual([])

    const reused = await pool.acquire("agent-b")
    expect(reused.resource).toBe("dir-1")
    expect(reused.id).not.toBe(lease.id)
    expect(created).toEqual(["dir-1"])
    expect(destroyed).toEqual([])
  })

  test("rejects with PoolExhausted naming the holders when every slot is taken", async () => {
    const { pool } = fake({ size: 2 })
    const first = await pool.acquire("agent-a")
    await pool.acquire("agent-b")

    const failure = await refusal(pool.acquire("agent-c"))

    expect(failure).toBeInstanceOf(PoolExhausted)
    const exhausted = failure as PoolExhausted
    expect(exhausted._tag).toBe("PoolExhausted")
    expect(exhausted.name).toBe("PoolExhausted")
    expect(exhausted.size).toBe(2)
    expect(exhausted.inUse).toBe(2)
    expect(exhausted.owners).toEqual(["agent-a", "agent-b"])
    expect(exhausted.message).toContain("agent-a")
    expect(exhausted.message).toContain("2/2")
    expect(pool.stats().created).toBe(2)

    await pool.release(first)
    const admitted = await pool.acquire("agent-c")
    expect(admitted.owner).toBe("agent-c")
    expect(pool.stats()).toMatchObject({ total: 2, inUse: 2, free: 0, created: 2 })
  })

  test("withLease releases the slot and destroys nothing when the body throws", async () => {
    const { pool, destroyed } = fake({ size: 1 })
    const boom = new Error("tool failed")

    const failure = await refusal(
      pool.withLease("agent-x", (lease) => {
        expect(lease.owner).toBe("agent-x")
        throw boom
      }),
    )

    expect(failure).toBe(boom)
    expect(pool.stats()).toEqual({ total: 1, inUse: 0, free: 1, expired: 0, created: 1, destroyed: 0 })
    expect(destroyed).toEqual([])

    const value = await pool.withLease("agent-y", async (lease) => `${lease.owner}:${lease.resource}`)
    expect(value).toBe("agent-y:dir-1")
    expect(pool.stats()).toMatchObject({ inUse: 0, free: 1, created: 1 })
  })

  test("sweep reclaims an expired lease, destroys it, and returns the slot to the pool", async () => {
    let clock = 1_000
    const { pool, created, destroyed } = fake({ size: 1, ttlMs: 100, now: () => clock })

    const lease = await pool.acquire("agent-a")
    clock += 50
    expect(pool.stats()).toMatchObject({ total: 1, inUse: 1, free: 0, expired: 0 })

    clock += 51
    expect(pool.stats()).toMatchObject({ total: 1, inUse: 1, free: 0, expired: 1 })
    expect(pool.holders()[0]?.expired).toBe(true)
    expect(await refusal(pool.acquire("agent-b"))).toBeInstanceOf(PoolExhausted)

    const swept = await pool.sweep()
    expect(swept.reclaimed.map((item) => item.id)).toEqual([lease.id])
    expect(swept.errors).toEqual([])
    expect(destroyed).toEqual(["dir-1"])
    expect(pool.stats()).toEqual({ total: 0, inUse: 0, free: 0, expired: 0, created: 1, destroyed: 1 })
    expect(await pool.sweep()).toEqual({ reclaimed: [], errors: [] })

    const replacement = await pool.acquire("agent-c")
    expect(replacement.resource).toBe("dir-2")
    expect(created).toEqual(["dir-1", "dir-2"])
    expect(pool.stats()).toMatchObject({ total: 1, inUse: 1, free: 0, created: 2, destroyed: 1 })
  })

  test("releasing an expired lease destroys it instead of pooling it again", async () => {
    let clock = 0
    const { pool, destroyed } = fake({ size: 1, ttlMs: 10, now: () => clock })

    const lease = await pool.acquire("agent-a")
    clock = 10

    expect(await pool.release(lease)).toBe(true)
    expect(destroyed).toEqual(["dir-1"])
    expect(pool.stats()).toEqual({ total: 0, inUse: 0, free: 0, expired: 0, created: 1, destroyed: 1 })

    const fresh = await pool.acquire("agent-b")
    expect(fresh.resource).toBe("dir-2")
  })

  test("double release is safe and leaves the counters untouched", async () => {
    const { pool } = fake()
    const lease = await pool.acquire("agent-a")

    expect(await pool.release(lease)).toBe(true)
    expect(await pool.release(lease)).toBe(false)
    expect(await pool.release(lease)).toBe(false)

    expect(pool.stats()).toEqual({ total: 1, inUse: 0, free: 1, expired: 0, created: 1, destroyed: 0 })
    expect(pool.holders()).toEqual([])
  })

  test("concurrent acquires never exceed the pool size", async () => {
    let provisions = 0
    const pool = makePool<number>({
      size: 3,
      create: async () => {
        const id = provisions++
        await new Promise((resolve) => setTimeout(resolve, 5))
        return id
      },
      destroy: async () => {},
    })

    const outcomes = await Promise.allSettled(
      Array.from({ length: 9 }, (_, index) => pool.acquire(`agent-${index}`)),
    )
    const granted = outcomes.filter(
      (outcome): outcome is PromiseFulfilledResult<Lease<number>> => outcome.status === "fulfilled",
    )
    const refused = outcomes.filter((outcome) => outcome.status === "rejected")

    expect(granted).toHaveLength(3)
    expect(refused).toHaveLength(6)
    for (const outcome of refused) expect(outcome.reason).toBeInstanceOf(PoolExhausted)
    expect(new Set(granted.map((outcome) => outcome.value.resource)).size).toBe(3)

    const stats = pool.stats()
    expect(stats).toEqual({ total: 3, inUse: 3, free: 0, expired: 0, created: 3, destroyed: 0 })
    expect(stats.inUse).toBeLessThanOrEqual(3)

    for (const outcome of granted) await pool.release(outcome.value)
    expect(pool.stats()).toEqual({ total: 3, inUse: 0, free: 3, expired: 0, created: 3, destroyed: 0 })
  })

  test("a failed create does not consume a slot", async () => {
    let attempts = 0
    const pool = makePool<string>({
      size: 1,
      create: async () => {
        attempts += 1
        if (attempts === 1) throw new Error("worktree failed")
        return "dir-1"
      },
      destroy: async () => {},
    })

    const failure = await refusal(pool.acquire("agent-a"))
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe("worktree failed")
    expect(pool.stats()).toEqual({ total: 0, inUse: 0, free: 0, expired: 0, created: 0, destroyed: 0 })

    const lease = await pool.acquire("agent-b")
    expect(lease.resource).toBe("dir-1")
    expect(pool.stats()).toEqual({ total: 1, inUse: 1, free: 0, expired: 0, created: 1, destroyed: 0 })
  })

  test("stats stay consistent across a full acquire and release cycle", async () => {
    const { pool } = fake({ size: 2 })
    const first = await pool.acquire("agent-a")
    const second = await pool.acquire("agent-b")
    expect(pool.holders().map((holder) => holder.owner)).toEqual(["agent-a", "agent-b"])
    expect(pool.stats()).toMatchObject({ total: 2, inUse: 2, free: 0, created: 2, destroyed: 0 })

    await pool.release(first)
    await pool.acquire("agent-c")
    await pool.release(second)
    await pool.release(pool.holders()[0]!)

    const stats = pool.stats()
    expect(stats).toEqual({ total: 2, inUse: 0, free: 2, expired: 0, created: 2, destroyed: 0 })
    expect(stats.created - stats.destroyed).toBe(stats.total)
    expect(stats.inUse + stats.free).toBe(stats.total)
    expect(pool.holders()).toEqual([])
  })

  test("rejects malformed options and empty owners", async () => {
    expect(() => makePool({ size: 0, create: async () => 1, destroy: async () => {} })).toThrow(PoolError)
    expect(() => makePool({ size: 1.5, create: async () => 1, destroy: async () => {} })).toThrow(PoolError)
    expect(() => makePool({ size: 1, ttlMs: 0, create: async () => 1, destroy: async () => {} })).toThrow(PoolError)
    expect(() => makePool({ size: 1, ttlMs: -5, create: async () => 1, destroy: async () => {} })).toThrow(PoolError)

    const { pool } = fake({ size: 1 })
    expect(await refusal(pool.acquire(""))).toBeInstanceOf(PoolError)
    expect(await refusal(pool.acquire("   "))).toBeInstanceOf(PoolError)
    expect(pool.stats()).toEqual({ total: 0, inUse: 0, free: 0, expired: 0, created: 0, destroyed: 0 })
  })
})