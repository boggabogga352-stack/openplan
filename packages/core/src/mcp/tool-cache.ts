export * as McpToolCache from "./tool-cache.js"

import { Clock, Context, Deferred, Effect, Exit, Ref, Schema } from "effect"
import type { McpClient } from "./client.js"

type Tool = McpClient.Tool

export const DEFAULT_TTL_MS = 30_000
export const DEFAULT_MAX_ENTRIES = 64

/** How long a server's listed tools serve reads before they are listed again. */
export const TTL = Context.Reference<number>("@openplan/McpToolCache/TTL", {
  defaultValue: () => DEFAULT_TTL_MS,
})

/** How many servers' tool lists one cache keeps; the least recently used is evicted first. */
export const MaxEntries = Context.Reference<number>("@openplan/McpToolCache/MaxEntries", {
  defaultValue: () => DEFAULT_MAX_ENTRIES,
})

/** A listing failed because the server could not be reached; it is never reported as an empty list. */
export class UnreachableError extends Schema.TaggedError<UnreachableError>()("McpToolCache.UnreachableError", {
  server: Schema.String,
  message: Schema.String,
}) {}

export interface Options {
  readonly ttlMs?: number
  readonly maxEntries?: number
}

export interface Interface {
  /**
   * The server's tools from cache while fresh, otherwise listed with `list`. Concurrent readers of one server
   * share a single listing. A failed listing is not cached, so the next read tries the server again.
   */
  readonly get: (server: string, list: Effect.Effect<Tool[], unknown>) => Effect.Effect<Tool[], UnreachableError>
  /** Drops the server's cached list and any listing in flight, so the next read lists again. */
  readonly invalidate: (server: string) => Effect.Effect<void>
  readonly invalidateAll: Effect.Effect<void>
  /** Cached lists currently held, fresh or stale. */
  readonly size: Effect.Effect<number>
  readonly ttlMs: number
  readonly maxEntries: number
}

interface Entry {
  readonly tools: Tool[]
  readonly expiresAt: number
}

interface State {
  readonly entries: Map<string, Entry>
  readonly pending: Map<string, Deferred.Deferred<Tool[], UnreachableError>>
  readonly epoch: number
}

type Claim =
  | { readonly _tag: "Wait"; readonly deferred: Deferred.Deferred<Tool[], UnreachableError> }
  | { readonly _tag: "Hit"; readonly tools: Tool[] }
  | {
      readonly _tag: "Own"
      readonly deferred: Deferred.Deferred<Tool[], UnreachableError>
      readonly epoch: number
    }

const describe = (server: string, error: unknown) =>
  `MCP server "${server}" is unreachable: ${error instanceof Error ? error.message : String(error)}`

const fresh = (entry: Entry, now: number) => now < entry.expiresAt

const trim = (entries: Map<string, Entry>, max: number) => {
  while (entries.size > max) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) return
    entries.delete(oldest)
  }
}

const withoutPending = (current: State, server: string): Map<string, Deferred.Deferred<Tool[], UnreachableError>> => {
  const pending = new Map(current.pending)
  pending.delete(server)
  return pending
}

const makeCache = (ttlMs: number, maxEntries: number): Interface => {
  const state = Ref.makeUnsafe<State>({ entries: new Map(), pending: new Map(), epoch: 0 })

  const touch = (server: string, now: number) =>
    Ref.update(state, (current) => {
      const entry = current.entries.get(server)
      if (!entry || !fresh(entry, now)) return current
      const entries = new Map(current.entries)
      entries.delete(server)
      entries.set(server, entry)
      return { ...current, entries }
    })

  const settle = (
    server: string,
    claim: Extract<Claim, { readonly _tag: "Own" }>,
    exit: Exit.Exit<Tool[], UnreachableError>,
  ) =>
    Effect.gen(function* () {
      if (Exit.isFailure(exit)) {
        yield* Ref.update(state, (current) => ({ ...current, pending: withoutPending(current, server) }))
        yield* Deferred.failCause(claim.deferred, exit.cause)
        return
      }
      const listedAt = yield* Clock.currentTimeMillis
      yield* Ref.update(state, (current) => {
        const pending = withoutPending(current, server)
        if (current.epoch !== claim.epoch) return { ...current, pending }
        const entries = new Map(current.entries)
        entries.delete(server)
        entries.set(server, { tools: exit.value, expiresAt: listedAt + ttlMs })
        trim(entries, maxEntries)
        return { ...current, entries, pending }
      })
      yield* Deferred.succeed(claim.deferred, exit.value)
    })

  const get: Interface["get"] = (server, list) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const cached = (yield* Ref.get(state)).entries.get(server)
      if (cached && fresh(cached, now)) {
        yield* touch(server, now)
        return cached.tools
      }

      return yield* Effect.acquireUseRelease(
        Ref.modify(state, (current): readonly [Claim, State] => {
          const running = current.pending.get(server)
          if (running) return [{ _tag: "Wait", deferred: running }, current]
          const entry = current.entries.get(server)
          if (entry && fresh(entry, now)) return [{ _tag: "Hit", tools: entry.tools }, current]
          const deferred = Deferred.makeUnsafe<Tool[], UnreachableError>()
          const pending = new Map(current.pending)
          pending.set(server, deferred)
          return [
            { _tag: "Own", deferred, epoch: current.epoch },
            { ...current, pending },
          ]
        }),
        (claim) =>
          claim._tag === "Wait"
            ? Deferred.await(claim.deferred)
            : claim._tag === "Hit"
              ? Effect.succeed(claim.tools)
              : list.pipe(
                  Effect.mapError((error) => new UnreachableError({ server, message: describe(server, error) })),
                ),
        // A reader interrupted after claiming still releases its pending listing, so others never wait on it.
        (claim, exit) => (claim._tag === "Own" ? settle(server, claim, exit) : Effect.void),
      )
    })

  const invalidate = (server: string) =>
    Ref.update(state, (current) => {
      const entries = new Map(current.entries)
      entries.delete(server)
      return {
        ...current,
        entries,
        pending: withoutPending(current, server),
        epoch: current.epoch + 1,
      }
    })

  return {
    get,
    invalidate,
    invalidateAll: Ref.update(state, (current) => ({
      entries: new Map(),
      pending: new Map(),
      epoch: current.epoch + 1,
    })),
    size: Ref.get(state).pipe(Effect.map((current) => current.entries.size)),
    ttlMs,
    maxEntries,
  }
}

export const make = (options?: Options): Effect.Effect<Interface> =>
  Effect.gen(function* () {
    const ttlMs = Math.max(0, options?.ttlMs ?? (yield* TTL))
    const maxEntries = Math.max(1, options?.maxEntries ?? (yield* MaxEntries))
    return makeCache(ttlMs, maxEntries)
  })

/** A cache with the given bounds, or the defaults, for construction outside Effect code. */
export const makeUnsafe = (options?: Options): Interface =>
  makeCache(Math.max(0, options?.ttlMs ?? DEFAULT_TTL_MS), Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES))
