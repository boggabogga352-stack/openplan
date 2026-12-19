export * as SharedCache from "./shared-cache.js"

import { Cause, Clock, Context, Duration, Effect, Exit, Fiber, FiberSet, Layer, Option, Schedule } from "effect"
import { HttpClientError } from "effect/http"
import { Hash } from "@openplan/util/hash"
import { makeGlobalNode } from "@openplan/util/effect/app-node"

/** How long a result stays fresh, and how often callers refresh, unless a caller passes its own. */
export const interval = Duration.minutes(10)

/** How many keys the cache keeps before it starts dropping the least recently used idle ones. */
const capacity = 256

export interface Input<A, E> {
  /** Everything that changes the answer, such as the connection and base URL. Never a raw secret: see `fingerprint`. */
  readonly key: string
  readonly load: Effect.Effect<A, E>
  /**
   * How long a result stays fresh. Defaults to `interval`; a caller refreshing on a timer measures the same value
   * from when its load finishes.
   */
  readonly interval?: Duration.Input
  /** Skips the age check, but still joins a running load. */
  readonly force?: boolean
  /**
   * Whether a failure keeps the last good value instead of replacing it, such as an outage but not a revoked key.
   * Defaults to every failure.
   */
  readonly keep?: (error: E) => boolean
}

/** Read-only counters for one cache instance. `hits` counts answers that started no load, including joined ones. */
export interface Stats {
  readonly hits: number
  readonly misses: number
  /** Keys dropped to stay within `capacity`. Expired entries are not counted here. */
  readonly evictions: number
  readonly size: number
  readonly capacity: number
}

export interface Interface {
  /**
   * Returns the last result for `key` while it is fresh, otherwise joins the running load or starts one, so loads
   * never overlap per key. A load retries `transient` failures 3 times. A failure `keep` accepts keeps the last good
   * value; otherwise, or without one, the failure is returned until the next interval. Interrupts and defects are never kept. Entries nobody asked
   * for in 24 hours, or in two of their intervals if longer, are dropped. At most `Stats.capacity` keys are kept;
   * under pressure the least recently used key with no load in flight is dropped first.
   */
  readonly get: <A, E>(input: Input<A, E>) => Effect.Effect<A, E>
  /**
   * Drops `key` and cancels its running load, so the load's result is never cached. A later `get` starts fresh.
   * Calling it again, or for a missing key, does nothing.
   */
  readonly invalidate: (key: string) => Effect.Effect<void>
  /** Drops every key and cancels all running loads. Calling it again does nothing. */
  readonly clear: () => Effect.Effect<void>
  /** A snapshot of the counters and current size. */
  readonly stats: () => Stats
}

export class Service extends Context.Service<Service, Interface>()("@openplan/SharedCache") {}

/** A short, one-way stand-in for a secret in a cache key, so a secret changed in place loads again. */
export const fingerprint = (secret: string) => Hash.sha256(secret).slice(0, 16)

/** Network errors, timeouts and HTTP 408, 429, 500, 502, 503 or 504, as Effect's `HttpClient.retryTransient` counts them. */
export const transient = (error: unknown) =>
  Cause.isTimeoutError(error) ||
  (HttpClientError.isHttpClientError(error) &&
    (error.reason._tag === "TransportError" ||
      (error.reason._tag === "StatusCodeError" &&
        [408, 429, 500, 502, 503, 504].includes(error.reason.response.status))))

interface Entry {
  last?: { readonly exit: Exit.Exit<unknown, unknown>; readonly time: number }
  loading?: Fiber.Fiber<unknown, unknown>
  /** When a caller last asked, for the 24-hour idle sweep. */
  read: number
  unread: number
  /** Monotonic access stamp, for least-recently-used eviction. */
  used: number
}

const unread = Duration.toMillis(Duration.hours(24))

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never, unknown, unknown>()
    const entries = new Map<string, Entry>()
    let clock = 0
    const counts = { hits: 0, misses: 0, evictions: 0 }

    /** Drops the idlest keys until a new one fits, never one with a load in flight so a running caller keeps its entry. */
    const evict = (keep: string) => {
      if (entries.size < capacity) return
      const idle = Array.from(entries).filter(([key, entry]) => key !== keep && !entry.loading)
      idle.sort((left, right) => left[1].used - right[1].used)
      for (const [key] of idle) {
        if (entries.size < capacity) return
        entries.delete(key)
        counts.evictions++
      }
    }

    const insert = (key: string, now: number) => {
      const entry: Entry = { read: now, unread, used: clock++ }
      evict(key)
      entries.set(key, entry)
      return entry
    }

    const cancel = (fiber: Fiber.Fiber<unknown, unknown>) => Fiber.interrupt(fiber).pipe(Effect.asVoid)

    const start = Effect.fnUntraced(function* <E>(
      key: string,
      entry: Entry,
      load: Effect.Effect<unknown, E>,
      keep: (error: E) => boolean,
    ) {
      const exit = yield* Effect.exit(
        Effect.retry(load, { schedule: Schedule.exponential("1 second"), times: 3, while: transient }),
      )
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* exit
      if (Exit.isFailure(exit)) yield* Effect.logWarning("failed to load shared value", { key, cause: exit.cause })
      if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) return yield* exit
      const time = yield* Clock.currentTimeMillis
      // An invalidate or clear dropped this entry while the load ran, so its result must not resurface.
      if (entries.get(key) !== entry) return yield* exit
      entry.read = time
      const previous = entry.last?.exit
      const kept =
        Exit.isFailure(exit) && previous && Exit.isSuccess(previous) && Option.exists(Cause.findErrorOption(exit.cause), keep)
      entry.last = { exit: kept ? previous : exit, time }
      return yield* entry.last.exit
    })

    const get = Effect.fnUntraced(function* <A, E>(input: Input<A, E>) {
      const now = yield* Clock.currentTimeMillis
      const age = Duration.toMillis(input.interval ?? interval)
      for (const [key, item] of entries) if (!item.loading && now - item.read > item.unread) entries.delete(key)
      const entry = entries.get(input.key) ?? insert(input.key, now)
      entry.read = now
      entry.used = clock++
      // A caller refreshing less often than daily must never find its entry dropped between two of its refreshes.
      if (Number.isFinite(age)) entry.unread = Math.max(entry.unread, 2 * age)
      const last = entry.last
      // The key decides the value's type, so a stored or joined result under the same key has this caller's types.
      if (!input.force && last && now - last.time < age) {
        counts.hits++
        return yield* last.exit as Exit.Exit<A, E>
      }
      if (entry.loading) {
        counts.hits++
        return yield* Fiber.join(entry.loading as Fiber.Fiber<A, E>)
      }
      counts.misses++
      // Yield first so `entry.loading` is set before a synchronous load can finish and clear it.
      entry.loading ??= run(
        Effect.yieldNow.pipe(
          Effect.andThen(start(input.key, entry, input.load, input.keep ?? (() => true))),
          Effect.ensuring(
            Effect.sync(() => {
              entry.loading = undefined
            }),
          ),
        ),
      )
      return yield* Fiber.join(entry.loading as Fiber.Fiber<A, E>)
    })

    const invalidate = Effect.fnUntraced(function* (key: string) {
      const entry = entries.get(key)
      if (!entry) return
      entries.delete(key)
      if (entry.loading) yield* cancel(entry.loading)
    })

    const clear = Effect.fnUntraced(function* () {
      const loading = Array.from(entries.values()).flatMap((entry) => (entry.loading ? [entry.loading] : []))
      entries.clear()
      yield* Effect.forEach(loading, cancel, { concurrency: "unbounded", discard: true })
    })

    const stats = (): Stats => ({
      ...counts,
      size: entries.size,
      capacity,
    })

    return Service.of({ get, invalidate, clear, stats })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
