/**
 * An idempotency ledger for side effects. A key is a content hash of a tool name and its input, so retries and parallel
 * agents that describe the same call collapse to a single execution.
 *
 * State machine:
 *
 *     absent ──once──▶ pending ──resolve──▶ settled (terminal)
 *                         │                    ▲
 *                         └──reject──▶ failed ─┘
 *                                        │
 *                                        └──once──▶ pending (retry, attempts + 1)
 *
 * `once` is single-flight: every caller that arrives while a key is pending shares that promise, so the run callback
 * executes once. A settled key returns its cached result and never runs again. A failed key is retryable; the next
 * `once` starts a new attempt and increments `attempts`.
 *
 * `settle` and `fail` record outcomes observed outside `once` (for example from a durable journal). Either can resolve
 * or reject an in-flight attempt; the first terminal outcome wins and a late run result is ignored.
 *
 * Capacity is a target, not a hard cap. Adding a record or settling one evicts the least-recently-used settled records
 * until the ledger fits again. Pending and failed records are never evicted, so a burst of in-flight work can briefly
 * exceed the target instead of risking a duplicate side effect.
 */
import { contentHash } from "./canonical.js"

export { key } from "./canonical.js"
export { LedgerEncodingError } from "./canonical.js"

export type LedgerState = "pending" | "settled" | "failed"

/** The deterministic, value-free view of one key. `resultHash` is present only for a hashed settled result. */
export interface LedgerRecord {
  readonly key: string
  readonly state: LedgerState
  readonly attempts: number
  readonly resultHash?: string
}

export interface LedgerOptions {
  /** The target number of records before least-recently-used settled records are evicted. */
  readonly capacity?: number
}

export const DEFAULT_CAPACITY = 1_024

export interface Ledger {
  /** Runs `run` once per key, sharing the in-flight promise and caching the settled value. */
  readonly once: <T>(key: string, run: () => T | Promise<T>) => Promise<T>
  /** The current record, or `undefined` when the key has never been seen. */
  readonly status: (key: string) => LedgerRecord | undefined
  /** Records a successful outcome without running, resolving any in-flight attempt. Settled is terminal. */
  readonly settle: (key: string, value: unknown) => LedgerRecord
  /** Records a failed outcome without running, rejecting any in-flight attempt. The key becomes retryable. */
  readonly fail: (key: string, error: unknown) => LedgerRecord
  /** Every record, sorted by key and identical for identical histories. */
  readonly entries: () => readonly LedgerRecord[]
}

interface Entry {
  readonly key: string
  state: LedgerState
  attempts: number
  used: number
  token: number
  value?: unknown
  resultHash?: string
  promise?: Promise<unknown>
  resolve?: (value: unknown) => void
  reject?: (error: unknown) => void
}

function checkCapacity(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`Ledger capacity must be a positive integer, received ${value}`)
  }
  return value
}

// A result that JSON cannot express must not prevent the side effect from settling; it simply has no result hash.
function hashResult(value: unknown): string | undefined {
  try {
    return contentHash(value)
  } catch {
    return undefined
  }
}

export function makeLedger(options: LedgerOptions = {}): Ledger {
  const capacity = checkCapacity(options.capacity ?? DEFAULT_CAPACITY)
  const records = new Map<string, Entry>()
  let clock = 0

  const tick = () => ++clock

  function create(key: string): Entry {
    return { key, state: "pending", attempts: 0, used: tick(), token: 0 }
  }

  function record(entry: Entry): LedgerRecord {
    const base: LedgerRecord = { key: entry.key, state: entry.state, attempts: entry.attempts }
    if (entry.state === "settled" && entry.resultHash !== undefined) {
      return { ...base, resultHash: entry.resultHash }
    }
    return base
  }

  function begin(entry: Entry): void {
    entry.state = "pending"
    entry.attempts += 1
    entry.token += 1
    entry.used = tick()
    entry.value = undefined
    entry.resultHash = undefined
    entry.promise = new Promise<unknown>((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
  }

  function detach(entry: Entry): { resolve?: (value: unknown) => void; reject?: (error: unknown) => void } {
    const pending = { resolve: entry.resolve, reject: entry.reject }
    entry.promise = undefined
    entry.resolve = undefined
    entry.reject = undefined
    return pending
  }

  function settleEntry(entry: Entry, value: unknown): void {
    entry.state = "settled"
    entry.value = value
    entry.resultHash = hashResult(value)
    entry.token += 1
    entry.used = tick()
    const pending = detach(entry)
    pending.resolve?.(value)
    evict(entry)
  }

  function failEntry(entry: Entry, error: unknown): void {
    entry.state = "failed"
    entry.value = undefined
    entry.resultHash = undefined
    entry.token += 1
    entry.used = tick()
    const pending = detach(entry)
    pending.reject?.(error)
  }

  function evict(protectedEntry?: Entry): void {
    while (records.size > capacity) {
      let victim: Entry | undefined
      for (const entry of records.values()) {
        if (entry.state !== "settled" || entry === protectedEntry) continue
        if (!victim || entry.used < victim.used) victim = entry
      }
      if (!victim) return
      records.delete(victim.key)
    }
  }

  function once<T>(key: string, run: () => T | Promise<T>): Promise<T> {
    const existing = records.get(key)
    if (existing?.state === "settled") {
      existing.used = tick()
      return Promise.resolve(existing.value as T)
    }
    if (existing?.state === "pending" && existing.promise) {
      existing.used = tick()
      return existing.promise as Promise<T>
    }

    const entry = existing ?? create(key)
    if (!existing) {
      records.set(key, entry)
      evict(entry)
    }
    begin(entry)
    const token = entry.token
    const promise = entry.promise as Promise<T>

    let result: T | Promise<T>
    try {
      result = run()
    } catch (error) {
      failEntry(entry, error)
      return promise
    }

    Promise.resolve(result).then(
      (value) => {
        if (entry.state !== "pending" || entry.token !== token) return
        settleEntry(entry, value)
      },
      (error) => {
        if (entry.state !== "pending" || entry.token !== token) return
        failEntry(entry, error)
      },
    )
    return promise
  }

  function status(key: string): LedgerRecord | undefined {
    const entry = records.get(key)
    if (!entry) return undefined
    return record(entry)
  }

  function settle(key: string, value: unknown): LedgerRecord {
    const existing = records.get(key)
    if (existing?.state === "settled") return record(existing)

    const entry = existing ?? create(key)
    if (!existing) {
      records.set(key, entry)
      evict(entry)
    }
    settleEntry(entry, value)
    return record(entry)
  }

  function fail(key: string, error: unknown): LedgerRecord {
    const existing = records.get(key)
    if (existing?.state === "settled") return record(existing)

    const entry = existing ?? create(key)
    if (!existing) {
      records.set(key, entry)
      evict(entry)
    }
    failEntry(entry, error)
    return record(entry)
  }

  function entries(): readonly LedgerRecord[] {
    return [...records.values()]
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
      .map(record)
  }

  return { once, status, settle, fail, entries }
}
