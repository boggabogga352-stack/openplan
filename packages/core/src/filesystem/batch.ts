export * as FileSystemBatch from "./batch.js"

import { makeLocationNode } from "@openplan/util/effect/app-node"
import { FSUtil } from "@openplan/util/fs-util"
import { Context, Effect, Layer } from "effect"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { UnavailableError } from "./error.js"

export const UNAVAILABLE_MESSAGE = "Filesystem is not available in this environment (no execution plane)"

export const DEFAULT_CONCURRENCY = 8
export const MAX_CONCURRENCY = 32
export const DEFAULT_WALK_DEPTH = 32
export const MAX_WALK_DEPTH = 512
export const DEFAULT_WALK_ENTRIES = 10_000

export type BatchFailureReason = "not-found" | "wrong-kind" | "failed" | "outside-root" | "invalid-path"

export interface BatchFailure {
  readonly path: string
  readonly reason: BatchFailureReason
  readonly message: string
}

export interface BatchSuccess<A> {
  readonly ok: true
  readonly path: string
  readonly value: A
}

export interface BatchError {
  readonly ok: false
  readonly path: string
  readonly error: BatchFailure
}

export type BatchResult<A> = BatchSuccess<A> | BatchError

export interface StatBatchInput {
  readonly paths: ReadonlyArray<string>
  readonly concurrency?: number
}

export interface ReadBatchInput {
  readonly paths: ReadonlyArray<string>
  readonly concurrency?: number
}

export interface ReadValue {
  readonly info: Environment.FileInfo
  readonly bytes: Uint8Array
}

export interface WalkInput {
  readonly path?: string
  readonly maxDepth?: number
  readonly maxEntries?: number
  readonly followSymlinks?: boolean
}

export interface WalkEntry {
  readonly path: string
  readonly type: "file" | "directory" | "symlink"
  readonly depth: number
}

export interface WalkResult {
  readonly entries: ReadonlyArray<WalkEntry>
  readonly errors: ReadonlyArray<BatchFailure>
  readonly depthLimited: ReadonlyArray<string>
  readonly linkedLoops: ReadonlyArray<string>
  readonly truncated: boolean
}

export interface Interface {
  readonly statMany: (
    input: StatBatchInput,
  ) => Effect.Effect<ReadonlyArray<BatchResult<Environment.FileInfo>>, UnavailableError>
  readonly readMany: (input: ReadBatchInput) => Effect.Effect<ReadonlyArray<BatchResult<ReadValue>>, UnavailableError>
  readonly walk: (input?: WalkInput) => Effect.Effect<WalkResult, UnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/FileSystem/Batch") {}

export const concurrencyLimit = (value?: number) => {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONCURRENCY
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(value)))
}

export const mapBounded = <A, B, E, R>(
  items: ReadonlyArray<A>,
  concurrency: number | undefined,
  f: (item: A, index: number) => Effect.Effect<B, E, R>,
): Effect.Effect<ReadonlyArray<B>, E, R> => Effect.forEach(items, f, { concurrency: concurrencyLimit(concurrency) })

const messageOf = (error: Environment.NotFound | Environment.WrongKind | Environment.Failed) => {
  const message = (error as { readonly message?: unknown }).message
  return typeof message === "string" && message.length > 0 ? message : error._tag
}

const classify = (
  path: string,
  error: Environment.NotFound | Environment.WrongKind | Environment.Failed,
): BatchFailure => ({
  path,
  reason:
    error._tag === "Environment.NotFound"
      ? "not-found"
      : error._tag === "Environment.WrongKind"
        ? "wrong-kind"
        : "failed",
  message: messageOf(error),
})

const failed = (path: string, error: BatchFailure): BatchError => ({ ok: false, path, error })

const limitOf = (value: number | undefined, fallback: number) => {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const envPath = environment.path
    const files = environment.files
    const unavailable = !environment.available
    const realpath = environment.local ? files.realpath : undefined
    const root = realpath
      ? yield* realpath(location.directory).pipe(Effect.catch(() => Effect.succeed(location.directory)))
      : location.directory

    const unavailableError = () => new UnavailableError({ message: UNAVAILABLE_MESSAGE })

    const resolvePath = (path: string): string | BatchFailure => {
      if (path.includes("\u0000"))
        return { path, reason: "invalid-path", message: `Path contains a NUL byte: ${JSON.stringify(path)}` }
      const absolute = envPath.resolve(location.directory, path)
      if (!FSUtil.contains(location.directory, absolute, envPath))
        return { path, reason: "outside-root", message: `Path escapes the location directory: ${path}` }
      return absolute
    }

    const canonical = (absolute: string, path: string): Effect.Effect<string, BatchFailure> =>
      realpath
        ? realpath(absolute).pipe(
            Effect.mapError((error) => classify(path, error)),
            Effect.flatMap((target) =>
              FSUtil.contains(root, target, envPath)
                ? Effect.succeed(target)
                : Effect.fail({
                    path,
                    reason: "outside-root",
                    message: `Path resolves outside the location directory: ${path}`,
                  } satisfies BatchFailure),
            ),
          )
        : Effect.succeed(absolute)

    const statOne = (path: string): Effect.Effect<BatchResult<Environment.FileInfo>> =>
      Effect.gen(function* () {
        const resolved = resolvePath(path)
        if (typeof resolved !== "string") return failed(path, resolved)
        return yield* files.stat(resolved).pipe(
          Effect.map((info): BatchResult<Environment.FileInfo> => ({ ok: true, path, value: info })),
          Effect.catch((error) => Effect.succeed(failed(path, classify(path, error)))),
        )
      })

    const readOne = (path: string): Effect.Effect<BatchResult<ReadValue>> =>
      Effect.gen(function* () {
        const resolved = resolvePath(path)
        if (typeof resolved !== "string") return failed(path, resolved)
        const target = yield* canonical(resolved, path).pipe(
          Effect.map((absolute) => ({ ok: true as const, absolute })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        )
        if (!target.ok) return failed(path, target.error)
        return yield* files.read(target.absolute).pipe(
          Effect.map((result): BatchResult<ReadValue> => ({ ok: true, path, value: result })),
          Effect.catch((error) => Effect.succeed(failed(path, classify(path, error)))),
        )
      })

    const identity = (absolute: string): Effect.Effect<string> =>
      realpath ? realpath(absolute).pipe(Effect.catch(() => Effect.succeed(absolute))) : Effect.succeed(absolute)

    const directoryPath = (relative: string) => (relative === "." ? "." : relative + envPath.sep)

    const walk = (input: WalkInput = {}): Effect.Effect<WalkResult> =>
      Effect.gen(function* () {
        const maxDepth = Math.min(limitOf(input.maxDepth, DEFAULT_WALK_DEPTH), MAX_WALK_DEPTH)
        const maxEntries = limitOf(input.maxEntries, DEFAULT_WALK_ENTRIES)
        const follow = input.followSymlinks === true
        const start = resolvePath(input.path ?? ".")
        const entries: WalkEntry[] = []
        const errors: BatchFailure[] = []
        const depthLimited: string[] = []
        const linkedLoops: string[] = []
        const visited = new Set<string>()
        let truncated = false

        if (typeof start !== "string") return { entries, errors: [start], depthLimited, linkedLoops, truncated: false }

        const relative = envPath.relative(location.directory, start) || "."
        if (follow) visited.add(yield* identity(start))

        const visit = (absolute: string, rel: string, depth: number): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (entries.length >= maxEntries) {
              truncated = true
              return
            }
            if (depth >= maxDepth) {
              depthLimited.push(directoryPath(rel))
              return
            }
            const listed = yield* files.list(absolute).pipe(
              Effect.map((items) => ({ ok: true as const, items })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            )
            if (!listed.ok) {
              errors.push(classify(rel, listed.error))
              return
            }
            const items = [...listed.items].sort((a, b) => a.name.localeCompare(b.name))
            for (const item of items) {
              if (entries.length >= maxEntries) {
                truncated = true
                return
              }
              const childAbsolute = envPath.join(absolute, item.name)
              const childRelative = rel === "." ? item.name : envPath.join(rel, item.name)
              if (item.type === "directory") {
                if (follow) {
                  const id = yield* identity(childAbsolute)
                  if (visited.has(id)) {
                    linkedLoops.push(childRelative)
                    continue
                  }
                  visited.add(id)
                }
                entries.push({ path: directoryPath(childRelative), type: "directory", depth: depth + 1 })
                yield* visit(childAbsolute, childRelative, depth + 1)
                continue
              }
              if (item.type === "file") {
                entries.push({ path: childRelative, type: "file", depth: depth + 1 })
                continue
              }
              if (item.type !== "symlink") continue
              if (!follow) {
                entries.push({ path: childRelative, type: "symlink", depth: depth + 1 })
                continue
              }
              const kind = yield* Environment.typeFollowing(files, childAbsolute).pipe(
                Effect.map((type) => ({ ok: true as const, type })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              )
              if (!kind.ok) {
                errors.push(classify(childRelative, kind.error))
                continue
              }
              if (kind.type === "directory") {
                const id = yield* identity(childAbsolute)
                if (visited.has(id)) {
                  linkedLoops.push(childRelative)
                  continue
                }
                visited.add(id)
                entries.push({ path: directoryPath(childRelative), type: "directory", depth: depth + 1 })
                yield* visit(childAbsolute, childRelative, depth + 1)
                continue
              }
              if (kind.type === "file") entries.push({ path: childRelative, type: "file", depth: depth + 1 })
            }
          })

        yield* visit(start, relative, 0)
        return { entries, errors, depthLimited, linkedLoops, truncated }
      })

    return Service.of({
      statMany: (input) =>
        unavailable
          ? Effect.fail(unavailableError())
          : mapBounded(input.paths, input.concurrency, (path) => statOne(path)),
      readMany: (input) =>
        unavailable
          ? Effect.fail(unavailableError())
          : mapBounded(input.paths, input.concurrency, (path) => readOne(path)),
      walk: (input) => (unavailable ? Effect.fail(unavailableError()) : walk(input)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, Location.node],
})
