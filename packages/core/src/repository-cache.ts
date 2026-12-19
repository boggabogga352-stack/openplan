/**
 * Local tracking checkouts for remote Git references, one per remote and
 * branch. Each checkout permanently tracks a single ref: the requested branch
 * when the cache key has one, otherwise the remote default branch. Content
 * follows "newest wins": refresh fetches and hard-resets, so readers may
 * observe the checkout move underneath them.
 */
import path from "path"
import { Clock, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { FSUtil } from "@openplan/util/fs-util"
import { Git } from "./git.js"
import { Global } from "@openplan/util/global"
import { Repository } from "./repository.js"
import { AbsolutePath } from "./schema.js"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { EffectFlock } from "@openplan/util/effect-flock"
import { KV } from "./kv.js"

const Refresh = Schema.Struct({
  attemptedAt: Schema.Number,
})
const refreshInterval = Duration.toMillis(Duration.days(1))

export type Result = {
  readonly repository: string
  readonly host: string
  readonly remote: string
  readonly localPath: string
  readonly status: "cached" | "cloned" | "refreshed"
  readonly head?: string
  readonly branch?: string
}

export type EnsureInput = {
  readonly reference: Repository.RemoteReference
  /** `daily` throttles existing checkouts; `true` forces a refresh. */
  readonly refresh?: boolean | "daily"
  readonly branch?: string
}

export class InvalidBranchError extends Schema.TaggedError<InvalidBranchError>()("RepositoryCacheInvalidBranchError", {
  branch: Schema.String,
  message: Schema.String,
}) {}

export class CloneFailedError extends Schema.TaggedError<CloneFailedError>()("RepositoryCacheCloneFailedError", {
  repository: Schema.String,
  message: Schema.String,
}) {}

export class FetchFailedError extends Schema.TaggedError<FetchFailedError>()("RepositoryCacheFetchFailedError", {
  repository: Schema.String,
  message: Schema.String,
}) {}

export class CheckoutFailedError extends Schema.TaggedError<CheckoutFailedError>()(
  "RepositoryCacheCheckoutFailedError",
  {
    repository: Schema.String,
    branch: Schema.String,
    message: Schema.String,
  },
) {}

export class ResetFailedError extends Schema.TaggedError<ResetFailedError>()("RepositoryCacheResetFailedError", {
  repository: Schema.String,
  message: Schema.String,
}) {}

export class LockFailedError extends Schema.TaggedError<LockFailedError>()("RepositoryCacheLockFailedError", {
  localPath: Schema.String,
  message: Schema.String,
}) {}

export class CacheOperationError extends Schema.TaggedError<CacheOperationError>()("RepositoryCacheOperationError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {}

export type Error =
  | InvalidBranchError
  | CloneFailedError
  | FetchFailedError
  | CheckoutFailedError
  | ResetFailedError
  | LockFailedError
  | CacheOperationError

export type CacheStats = {
  readonly hits: number
  readonly misses: number
  readonly evictions: number
  readonly expirations: number
  readonly invalidations: number
  readonly size: number
  readonly capacity: number
}

export type CacheOptions = {
  readonly capacity?: number
  /** Entries older than this expire on read. Omit to keep them until evicted. */
  readonly ttl?: Duration.Input
}

export interface Cache<V> {
  readonly get: (key: string) => Effect.Effect<V | undefined>
  readonly set: (key: string, value: V) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<boolean>
  /** Serves a cached value, or runs `compute` once and caches its result. */
  readonly getOrCompute: (key: string, compute: Effect.Effect<V>) => Effect.Effect<V>
  /** Drops every entry whose key starts with `prefix` and returns how many were dropped. */
  readonly invalidate: (prefix: string) => Effect.Effect<number>
  readonly clear: () => Effect.Effect<void>
  readonly stats: () => Effect.Effect<CacheStats>
}

/**
 * Bounded, least-recently-used cache with an optional time-to-live. Entries are
 * ordered by insertion, so a read re-inserts its entry and capacity pressure
 * always drops the oldest untouched key.
 */
export function makeCache<V>(options: CacheOptions = {}): Cache<V> {
  const capacity = Math.max(1, options.capacity ?? 256)
  const ttl = options.ttl === undefined ? Infinity : Duration.toMillis(options.ttl)
  const entries = new Map<string, { readonly value: V; readonly expiresAt: number }>()
  const counters = { hits: 0, misses: 0, evictions: 0, expirations: 0, invalidations: 0 }

  const get = Effect.fnUntraced(function* (key: string) {
    const entry = entries.get(key)
    if (!entry) {
      counters.misses++
      return undefined
    }
    if (entry.expiresAt <= (yield* Clock.currentTimeMillis)) {
      entries.delete(key)
      counters.expirations++
      counters.misses++
      return undefined
    }
    entries.delete(key)
    entries.set(key, entry)
    counters.hits++
    return entry.value
  })

  const set = Effect.fnUntraced(function* (key: string, value: V) {
    const expiresAt = ttl === Infinity ? Infinity : (yield* Clock.currentTimeMillis) + ttl
    entries.delete(key)
    entries.set(key, { value, expiresAt })
    while (entries.size > capacity) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
      counters.evictions++
    }
  })

  return {
    get,
    set,
    remove: (key) => Effect.sync(() => entries.delete(key)),
    getOrCompute: (key, compute) =>
      get(key).pipe(
        Effect.flatMap((value) =>
          value === undefined
            ? compute.pipe(Effect.flatMap((value) => set(key, value).pipe(Effect.map(() => value))))
            : Effect.succeed(value),
        ),
      ),
    invalidate: Effect.fnUntraced(function* (prefix: string) {
      let removed = 0
      for (const key of entries.keys()) {
        if (!key.startsWith(prefix)) continue
        entries.delete(key)
        removed++
      }
      counters.invalidations += removed
      return removed
    }),
    clear: () => Effect.sync(() => entries.clear()),
    stats: () => Effect.sync(() => ({ ...counters, size: entries.size, capacity })),
  }
}

export interface Interface {
  readonly ensure: (input: EnsureInput) => Effect.Effect<Result, Error>
  // Optional so lightweight test doubles that only materialize checkouts stay valid.
  /** Diagnostics for the derived checkout metadata cache. */
  readonly stats?: () => Effect.Effect<CacheStats>
  /** Drops cached metadata for every checkout whose path starts with `prefix`. */
  readonly invalidate?: (prefix: string) => Effect.Effect<number>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/RepositoryCache") {}

export const isError: (error: unknown) => error is Error = Schema.is(
  Schema.Union([
    InvalidBranchError,
    CloneFailedError,
    FetchFailedError,
    CheckoutFailedError,
    ResetFailedError,
    LockFailedError,
    CacheOperationError,
  ]),
)

export const validateBranch = Effect.fn("RepositoryCache.validateBranch")(function* (branch: string) {
  return yield* Effect.try({
    try: () => Repository.validateBranch(branch),
    catch: (error) => new InvalidBranchError({ branch, message: errorMessage(error) }),
  })
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const flock = yield* EffectFlock.Service
    const global = yield* Global.Service
    const kv = yield* KV.Service
    // `head`/`branch` are derived from the checkout, so memoizing them briefly
    // avoids repeating Git discovery when several readers ask for one checkout.
    const checkouts = makeCache<{ readonly head?: string; readonly branch?: string }>({
      capacity: 128,
      ttl: Duration.seconds(30),
    })

    return Service.of({
      ensure: Effect.fn("RepositoryCache.ensure")(function* (input) {
        if (input.branch) yield* validateBranch(input.branch)

        const repository = input.reference.label
        const localPath = Repository.cachePath(global.repos, input.reference, input.branch)
        const key = `repository-cache:${localPath}`
        const cloneTarget = Repository.parse(input.reference.remote) ?? input.reference

        return yield* flock
          .withLock(
            Effect.gen(function* () {
              yield* cacheOperation(fs.ensureDir(path.dirname(localPath)), "ensure cache directory", localPath)

              const existing = yield* git.repo.discover(AbsolutePath.make(localPath))
              const origin = existing
                ? yield* git.remote.get(existing).pipe(Effect.orElseSucceed(() => undefined))
                : undefined
              const originReference = origin ? Repository.parse(origin) : undefined
              // Discovery walks upward, so an enclosing repository with a
              // matching origin could masquerade as the cache entry; reuse
              // requires the checkout to live exactly at the cache path.
              const worktree = existing ? yield* fs.resolve(localPath) : undefined
              const reuse = Boolean(
                existing &&
                  existing.worktree === worktree &&
                  originReference &&
                  Repository.same(originReference, cloneTarget),
              )
              if (!reuse && (yield* fs.existsSafe(localPath))) {
                yield* cacheOperation(fs.remove(localPath, { recursive: true }), "remove stale cache", localPath)
              }

              const now = yield* Clock.currentTimeMillis
              const previous = Option.getOrUndefined(Schema.decodeUnknownOption(Refresh)(yield* kv.get(key)))
              const refresh =
                input.refresh === "daily" ? !previous || now - previous.attemptedAt >= refreshInterval : input.refresh
              const status = !reuse ? ("cloned" as const) : refresh ? ("refreshed" as const) : ("cached" as const)

              if (status !== "cached") {
                // Record attempts before network work so failures obey the same refresh interval.
                yield* kv.set(key, { attemptedAt: now })

                if (status === "cloned") {
                  yield* git.repo
                    .clone({
                      remote: input.reference.remote,
                      directory: AbsolutePath.make(localPath),
                      branch: input.branch,
                    })
                    .pipe(Effect.mapError((error) => new CloneFailedError({ repository, message: error.message })))
                }

                if (status === "refreshed") {
                  if (!existing)
                    return yield* new FetchFailedError({ repository, message: "Repository is unavailable" })
                  yield* git.sync
                    .fetchRemotes(existing)
                    .pipe(Effect.mapError((error) => new FetchFailedError({ repository, message: error.message })))

                  if (input.branch) {
                    yield* git.sync
                      .fetchBranch(existing, { branch: input.branch })
                      .pipe(Effect.mapError((error) => new FetchFailedError({ repository, message: error.message })))
                  }

                  // Checking out the tracked ref before resetting keeps the
                  // checkout self-healing even if it was left on another
                  // branch.
                  const branch = input.branch ?? (yield* git.history.defaultRemoteBranch(existing))
                  if (branch) {
                    yield* git.sync
                      .checkoutRemoteBranch(existing, { branch })
                      .pipe(
                        Effect.mapError(
                          (error) => new CheckoutFailedError({ repository, branch, message: error.message }),
                        ),
                      )
                  }

                  const target = branch ?? (yield* git.history.branch(existing))
                  yield* git.sync
                    .resetHard(existing, target ? `origin/${target}` : "HEAD")
                    .pipe(Effect.mapError((error) => new ResetFailedError({ repository, message: error.message })))
                }
              }

              if (status !== "cached") yield* checkouts.remove(localPath)
              const checkout = yield* checkouts.getOrCompute(
                localPath,
                Effect.gen(function* () {
                  const discovered = yield* git.repo.discover(AbsolutePath.make(localPath))
                  return {
                    head: discovered ? yield* git.history.head(discovered) : undefined,
                    branch: discovered ? yield* git.history.branch(discovered) : undefined,
                  }
                }),
              )

              return {
                repository,
                host: input.reference.host,
                remote: input.reference.remote,
                localPath,
                status,
                head: checkout.head,
                branch: checkout.branch,
              } satisfies Result
            }),
            key,
          )
          .pipe(
            Effect.mapError((error) =>
              isError(error) ? error : new LockFailedError({ localPath, message: errorMessage(error) }),
            ),
          )
      }),
      stats: checkouts.stats,
      invalidate: checkouts.invalidate,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [EffectFlock.node, FSUtil.node, Git.node, Global.node, KV.node],
})

function errorMessage(error: unknown) {
  return error instanceof globalThis.Error ? error.message : String(error)
}

function cacheOperation<A, E, R>(effect: Effect.Effect<A, E, R>, operation: string, target: string) {
  return effect.pipe(
    Effect.mapError((error) => new CacheOperationError({ operation, path: target, message: errorMessage(error) })),
  )
}

export * as RepositoryCache from "./repository-cache.js"
