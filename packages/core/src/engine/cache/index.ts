/**
 * Bounded LRU cache with lazy TTL expiry, used for model outputs and tool results.
 *
 * The module answers one question: "what did we already compute for this key, and is it still worth keeping?"
 * Recency is the insertion order of a single `Map`, so `get` promotes a key to most-recent while `peek` and `has`
 * leave it in place. Capacity is hard: `set` never leaves more than `capacity` entries and reports the keys it
 * dropped, oldest first. Time is injected through `now`, defaults to `0`, and an entry expires once
 * `now() >= setAt + ttlMs`; `ttlMs: 0` (the default) means it never does.
 *
 * Invariants:
 *
 * - `size() <= capacity` after every operation.
 * - Expiry is lazy and observable: `get`/`has`/`peek`/`set`/`prune` remove stale entries and count them, while
 *   `keys()` and `size()` still report them until one of those operations touches them.
 * - Counters (`hits`, `misses`, `sets`, `evictions`, `expirations`) are cumulative; `clear` empties entries only.
 * - Every returned list is sorted, so identical call sequences produce identical output.
 *
 *     const cache = createCache<string>({ capacity: 128, ttlMs: 30_000, now: () => clock() })
 *     const evicted = cache.set("summary:42", "text") // [] or the keys just dropped
 */
export interface CacheOptions {
  readonly capacity?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

export interface CacheStats {
  readonly hits: number
  readonly misses: number
  readonly sets: number
  readonly evictions: number
  readonly expirations: number
  readonly size: number
}

export interface Cache<V> {
  readonly get: (key: string) => V | undefined
  readonly peek: (key: string) => V | undefined
  readonly set: (key: string, value: V) => readonly string[]
  readonly has: (key: string) => boolean
  readonly delete: (key: string) => boolean
  readonly clear: () => void
  readonly size: () => number
  readonly keys: () => readonly string[]
  readonly prune: () => readonly string[]
  readonly stats: () => CacheStats
}

const DEFAULT_CAPACITY = 256

interface Entry<V> {
  readonly value: V
  readonly expiresAt: number
}

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const requireCapacity = (capacity: number | undefined): number => {
  if (capacity === undefined) return DEFAULT_CAPACITY
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError("Cache capacity must be an integer of at least 1")
  }
  return capacity
}

const requireTtl = (ttlMs: number | undefined): number => {
  if (ttlMs === undefined) return 0
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new RangeError("Cache ttlMs must be a finite number of at least 0")
  return ttlMs
}

const requireNow = (now: (() => number) | undefined): (() => number) => {
  if (now === undefined) return () => 0
  if (typeof now !== "function") throw new TypeError("Cache now must be a function returning a number")
  return now
}

/**
 * Creates a bounded LRU cache. All options are optional, so `createCache()` returns a 256-entry cache with no
 * expiry and a frozen clock at `0`.
 */
export function createCache<V>(options: CacheOptions = {}): Cache<V> {
  const capacity = requireCapacity(options.capacity)
  const ttlMs = requireTtl(options.ttlMs)
  const now = requireNow(options.now)

  const entries = new Map<string, Entry<V>>()
  let hits = 0
  let misses = 0
  let sets = 0
  let evictions = 0
  let expirations = 0

  const expiresAt = (): number => (ttlMs === 0 ? Number.POSITIVE_INFINITY : now() + ttlMs)

  const isExpired = (entry: Entry<V>): boolean =>
    entry.expiresAt !== Number.POSITIVE_INFINITY && now() >= entry.expiresAt

  const drop = (key: string): void => {
    entries.delete(key)
    expirations += 1
  }

  const get = (key: string): V | undefined => {
    const entry = entries.get(key)
    if (entry === undefined) {
      misses += 1
      return undefined
    }
    if (isExpired(entry)) {
      drop(key)
      misses += 1
      return undefined
    }
    entries.delete(key)
    entries.set(key, entry)
    hits += 1
    return entry.value
  }

  const peek = (key: string): V | undefined => {
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    if (isExpired(entry)) {
      drop(key)
      return undefined
    }
    return entry.value
  }

  const set = (key: string, value: V): readonly string[] => {
    sets += 1
    const previous = entries.get(key)
    if (previous !== undefined) {
      if (isExpired(previous)) expirations += 1
      entries.delete(key)
      entries.set(key, { value, expiresAt: expiresAt() })
      return Object.freeze([])
    }
    entries.set(key, { value, expiresAt: expiresAt() })
    const evicted: string[] = []
    while (entries.size > capacity) {
      const oldest = entries.keys().next()
      if (oldest.done) break
      entries.delete(oldest.value)
      evictions += 1
      evicted.push(oldest.value)
    }
    return Object.freeze(evicted)
  }

  const has = (key: string): boolean => {
    const entry = entries.get(key)
    if (entry === undefined) return false
    if (isExpired(entry)) {
      drop(key)
      return false
    }
    return true
  }

  const remove = (key: string): boolean => entries.delete(key)

  const clear = (): void => {
    entries.clear()
  }

  const keys = (): readonly string[] => Object.freeze([...entries.keys()].sort(compareStrings))

  const prune = (): readonly string[] => {
    const removed: string[] = []
    for (const [key, entry] of entries) {
      if (!isExpired(entry)) continue
      entries.delete(key)
      expirations += 1
      removed.push(key)
    }
    return Object.freeze(removed.sort(compareStrings))
  }

  const stats = (): CacheStats =>
    Object.freeze({ hits, misses, sets, evictions, expirations, size: entries.size })

  return {
    get,
    peek,
    set,
    has,
    delete: remove,
    clear,
    size: () => entries.size,
    keys,
    prune,
    stats,
  }
}

const encode = (value: unknown): string => {
  if (value === undefined) return "undefined"
  if (value === null) return "null"
  if (typeof value === "string") return `s:${JSON.stringify(value)}`
  if (typeof value === "number") return `n:${Object.is(value, -0) ? "-0" : String(value)}`
  if (typeof value === "boolean") return `b:${value}`
  if (typeof value === "bigint") return `g:${value}`
  if (typeof value === "symbol") return `y:${value.description ?? ""}`
  if (typeof value === "function") return `c:${value.name}`
  if (Array.isArray(value)) return `a:[${value.map(encode).join(",")}]`
  if (value instanceof Date) return `d:${value.getTime()}`
  const record = value as Record<string, unknown>
  const fields = Object.keys(record)
    .sort(compareStrings)
    .map((key) => `${JSON.stringify(key)}:${encode(record[key])}`)
  return `o:{${fields.join(",")}}`
}

/**
 * Wraps a pure function in a cache keyed by its arguments. Object arguments are encoded with sorted keys, so two
 * structurally equal objects share an entry regardless of property order. Passing `key` replaces that encoding.
 * The returned function carries its cache, which is what makes counters, `prune` and `clear` reachable.
 */
export function memoize<A extends readonly unknown[], R>(
  fn: (...args: A) => R,
  options: CacheOptions & { key?: (...args: A) => string } = {},
): ((...args: A) => R) & { cache: Cache<R> } {
  const keyOf = options.key ?? ((...args: A) => encode(args))
  const cache = createCache<R>(options)
  const memoized = (...args: A): R => {
    const key = keyOf(...args)
    const present = cache.has(key)
    const cached = cache.get(key)
    if (present) return cached as R
    const value = fn(...args)
    cache.set(key, value)
    return value
  }
  return Object.assign(memoized, { cache })
}
