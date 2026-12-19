/**
 * A lease pool over isolated working directories, so parallel agents cannot trample each other.
 *
 * The pool owns at most `size` resources. `create` provisions one (a git worktree, a copied directory, a container
 * volume) and `destroy` tears it down; both are injected, so the pool itself never touches a repository. Resources are
 * provisioned lazily: the first `acquire` creates one, later acquires reuse whatever is free, and a new one is created
 * only while the pool is below `size`.
 *
 * `acquire(owner)` either resolves to a `Lease` or rejects with `PoolExhausted` — it never queues. The owner is stored
 * on the lease and reported by `stats`-adjacent diagnostics, so an exhaustion message names who holds what. Leases are
 * released explicitly with `release`, or implicitly by `withLease`, which always releases even when the body throws.
 *
 * Every lease can carry a TTL. An expired lease stays counted as in use until `sweep()` runs: `sweep` destroys each
 * expired resource, drops its slot, and frees the capacity for a fresh `create`. Releasing an already-expired lease
 * destroys it as well, so a resource that outlived its deadline is never handed to another owner. Releasing twice, or
 * releasing a lease the pool has already reclaimed, is a no-op that returns `false`.
 *
 * Accounting: `total` is the number of provisioned slots (`inUse + free`) and therefore never exceeds `size`;
 * `created` and `destroyed` are cumulative counters, so `created - destroyed === total` once `create` and `destroy`
 * succeed. `expired` counts leases past their deadline that `sweep` has not reclaimed yet.
 */

export type Lease<T> = {
  readonly id: string
  readonly owner: string
  readonly resource: T
  readonly acquiredAt: number
  /** Absolute deadline; `Infinity` when the pool has no TTL. */
  readonly expiresAt: number
}

export type PoolStats = {
  /** Provisioned slots: `inUse + free`, never more than `size`. */
  readonly total: number
  readonly inUse: number
  readonly free: number
  /** In-use leases past their deadline, still occupying a slot until `sweep`. */
  readonly expired: number
  readonly created: number
  readonly destroyed: number
}

/** A lease plus its current liveness, used by `holders` for diagnostics. */
export type Holder<T> = Lease<T> & { readonly expired: boolean }

export type SweepFailure<T> = {
  readonly lease: Lease<T>
  readonly error: unknown
}

export type SweepResult<T> = {
  readonly reclaimed: readonly Lease<T>[]
  readonly errors: readonly SweepFailure<T>[]
}

export type PoolOptions<T> = {
  readonly size: number
  readonly create: () => T | Promise<T>
  readonly destroy: (resource: T) => void | Promise<void>
  /** Lease lifetime in milliseconds. Omit or pass `Infinity` for leases that never expire. */
  readonly ttlMs?: number
  /** Clock used for TTL accounting; defaults to `Date.now`. Injectable so expiry is deterministic in tests. */
  readonly now?: () => number
}

export type Pool<T> = {
  /** Takes a free slot, creating one when the pool is below `size`; rejects with `PoolExhausted` otherwise. */
  readonly acquire: (owner: string) => Promise<Lease<T>>
  /** Returns a lease to the pool. Expired leases are destroyed instead. `false` when the lease is not live. */
  readonly release: (lease: Lease<T>) => Promise<boolean>
  /** Acquires, runs `fn`, and always releases — including when `fn` throws. */
  readonly withLease: <R>(owner: string, fn: (lease: Lease<T>) => R | Promise<R>) => Promise<R>
  readonly stats: () => PoolStats
  /** Reclaims every expired lease, destroying its resource and freeing its slot. */
  readonly sweep: () => Promise<SweepResult<T>>
  /** Every live lease with its owner and expiry, ordered by acquisition. */
  readonly holders: () => readonly Holder<T>[]
}

export type PoolErrorReason = "invalid-size" | "invalid-ttl" | "invalid-owner" | "invalid-factory"

export class PoolError extends Error {
  readonly _tag = "PoolError"
  readonly reason: PoolErrorReason

  constructor(reason: PoolErrorReason, message: string) {
    super(message)
    this.name = "PoolError"
    this.reason = reason
  }
}

/** No slot was free. `owners` are the current holders, in acquisition order. */
export class PoolExhausted extends Error {
  readonly _tag = "PoolExhausted"
  readonly size: number
  readonly inUse: number
  readonly owners: readonly string[]

  constructor(size: number, owners: readonly string[]) {
    const held = owners.length === 0 ? "none" : owners.join(", ")
    super(`Pool has no free lease: ${owners.length}/${size} slots in use (${held})`)
    this.name = "PoolExhausted"
    this.size = size
    this.inUse = owners.length
    this.owners = owners
  }
}

type Slot<T> = {
  readonly id: string
  readonly resource: T
  lease: Lease<T> | undefined
}

export function makePool<T>(options: PoolOptions<T>): Pool<T> {
  const size = options.size
  if (!Number.isInteger(size) || size < 1) {
    throw new PoolError("invalid-size", `Pool size must be a positive integer, not ${size}`)
  }
  if (typeof options.create !== "function" || typeof options.destroy !== "function") {
    throw new PoolError("invalid-factory", "Pool needs both a create and a destroy function")
  }
  const ttlMs = options.ttlMs
  if (ttlMs !== undefined && ttlMs !== Number.POSITIVE_INFINITY && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new PoolError("invalid-ttl", `Pool ttlMs must be a positive number of milliseconds, not ${ttlMs}`)
  }

  const clock = options.now ?? Date.now
  const slots: Slot<T>[] = []
  let created = 0
  let destroyed = 0
  let slotSeq = 0
  let leaseSeq = 0
  let gate: Promise<void> = Promise.resolve()

  /** Serialises every mutation so concurrent acquires cannot both claim the last slot or over-provision. */
  async function locked<R>(body: () => Promise<R>): Promise<R> {
    const previous = gate
    let open!: () => void
    gate = new Promise<void>((resolve) => {
      open = resolve
    })
    await previous
    try {
      return await body()
    } finally {
      open()
    }
  }

  function live(): Lease<T>[] {
    const leases: Lease<T>[] = []
    for (const slot of slots) if (slot.lease) leases.push(slot.lease)
    return leases
  }

  function isExpired(lease: Lease<T>, at: number): boolean {
    return at >= lease.expiresAt
  }

  function issue(owner: string, slot: Slot<T>, at: number): Lease<T> {
    leaseSeq += 1
    const lease: Lease<T> = {
      id: `lease-${leaseSeq}`,
      owner,
      resource: slot.resource,
      acquiredAt: at,
      expiresAt: ttlMs === undefined ? Number.POSITIVE_INFINITY : at + ttlMs,
    }
    slot.lease = lease
    return lease
  }

  async function discard(slot: Slot<T>): Promise<void> {
    const index = slots.indexOf(slot)
    if (index !== -1) slots.splice(index, 1)
    slot.lease = undefined
    try {
      await options.destroy(slot.resource)
    } catch {
      // The slot is gone either way; a failed teardown must not resurrect it.
    } finally {
      destroyed += 1
    }
  }

  function checkOwner(owner: string): void {
    if (typeof owner !== "string" || owner.trim() === "") {
      throw new PoolError("invalid-owner", "A lease needs a non-empty owner so diagnostics can name the holder")
    }
  }

  function acquire(owner: string): Promise<Lease<T>> {
    return locked(async () => {
      checkOwner(owner)

      const idle = slots.find((slot) => slot.lease === undefined)
      if (idle) return issue(owner, idle, clock())

      if (slots.length >= size) {
        const owners = live().map((lease) => lease.owner)
        throw new PoolExhausted(size, owners)
      }

      const resource = await options.create()
      slotSeq += 1
      created += 1
      const slot: Slot<T> = { id: `slot-${slotSeq}`, resource, lease: undefined }
      slots.push(slot)
      return issue(owner, slot, clock())
    })
  }

  function release(lease: Lease<T>): Promise<boolean> {
    return locked(async () => {
      const slot = slots.find((candidate) => candidate.lease?.id === lease.id)
      if (!slot) return false

      const current = slot.lease
      if (!current) return false

      if (isExpired(current, clock())) {
        await discard(slot)
        return true
      }

      slot.lease = undefined
      return true
    })
  }

  async function withLease<R>(owner: string, fn: (lease: Lease<T>) => R | Promise<R>): Promise<R> {
    const lease = await acquire(owner)
    try {
      return await fn(lease)
    } finally {
      await release(lease)
    }
  }

  function stats(): PoolStats {
    const at = clock()
    let inUse = 0
    let expired = 0
    for (const slot of slots) {
      if (!slot.lease) continue
      inUse += 1
      if (isExpired(slot.lease, at)) expired += 1
    }
    return { total: slots.length, inUse, free: slots.length - inUse, expired, created, destroyed }
  }

  function sweep(): Promise<SweepResult<T>> {
    return locked(async () => {
      const reclaimed: Lease<T>[] = []
      const errors: SweepFailure<T>[] = []
      const at = clock()

      for (const slot of [...slots]) {
        const lease = slot.lease
        if (!lease) continue
        if (!isExpired(lease, at)) continue

        const index = slots.indexOf(slot)
        if (index === -1) continue
        slots.splice(index, 1)
        slot.lease = undefined
        reclaimed.push(lease)

        try {
          await options.destroy(lease.resource)
        } catch (error) {
          errors.push({ lease, error })
        } finally {
          destroyed += 1
        }
      }

      return { reclaimed, errors }
    })
  }

  function holders(): readonly Holder<T>[] {
    const at = clock()
    return live().map((lease) => ({ ...lease, expired: isExpired(lease, at) }))
  }

  return { acquire, release, withLease, stats, sweep, holders }
}