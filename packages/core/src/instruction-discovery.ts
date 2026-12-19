export * as InstructionDiscovery from "./instruction-discovery.js"

import path from "path"
import { Context, Effect, Layer, Option, PlatformError, Result, Schema, Types } from "effect"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { FSUtil } from "@openplan/util/fs-util"
import { createPatch } from "diff"
import { Bus } from "./bus.js"
import { Instructions } from "./instructions/index.js"
import { State } from "./state.js"

export class File extends Schema.Class<File>("InstructionDiscovery.File")({
  // An absolute file path, or the URL of a configured remote instruction.
  path: Schema.String,
  content: Schema.String,
}) {}

const Files = Schema.Array(File)
const key = Instructions.Key.make("core/instructions")

export const Event = {
  Updated: Bus.ephemeral({ type: "instruction-discovery.updated", schema: {} }),
}

export type Data = {
  files: Map<string, Types.DeepMutable<File>>
  available: boolean
}

export type Editor = {
  list: () => readonly Types.DeepMutable<File>[]
  // Map insertion order is render order: config adds global then nearest-to-farthest project files;
  // sibling contributors interleave by transform registration order.
  add: (file: File) => void
  update: (path: string, update: (file: Types.DeepMutable<File>) => void) => void
  remove: (path: string) => void
  unavailable: () => void
}

export interface Interface extends State.Transformable<Editor> {
  // Discovery policy lives here because internal plugins have no per-composition options channel.
  // Move it into plugin config once plugins can consume their own options.
  readonly project: boolean
  readonly global: boolean
  // Read CLAUDE.md where no AGENTS.md exists, and ~/.claude/CLAUDE.md when the global AGENTS.md is missing.
  readonly claude: boolean
  readonly list: () => Effect.Effect<File[] | Instructions.Unavailable>
  readonly load: () => Effect.Effect<Instructions.List>
}

export const Options = Schema.Struct({
  project: Schema.optional(Schema.Boolean),
  global: Schema.optional(Schema.Boolean),
  claude: Schema.optional(Schema.Boolean),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@openplan/InstructionDiscovery") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const state = State.create<Data, Editor>({
        name: "instruction-discovery",
        initial: () => ({ files: new Map(), available: true }),
        editor: (editor) => ({
          list: () => Array.from(editor.files.values()),
          add: (file) => editor.files.set(file.path, new File(file) as Types.DeepMutable<File>),
          update: (path, update) => {
            const current = editor.files.get(path)
            if (!current) return
            update(current)
            current.path = path
          },
          remove: (path) => editor.files.delete(path),
          unavailable: () => {
            editor.available = false
          },
        }),
        notify: () => bus.publish(Event.Updated, {}).pipe(Effect.asVoid),
      })

      const source = (value: ReadonlyArray<File> | Instructions.Unavailable | Instructions.Removed) =>
        Instructions.make<ReadonlyArray<File>>({
          key,
          codec: Schema.toCodecJson(Files),
          read: Effect.succeed(value),
          render: {
            initial: render,
            changed: renderUpdate,
            removed: () => "Previously loaded instructions no longer apply.",
          },
        })

      const list = Effect.fn("InstructionDiscovery.list")(function* () {
        const current = state.get()
        if (!current.available) return Instructions.unavailable
        return Array.from(current.files.values())
      })

      return Service.of({
        project: options?.project !== false,
        global: options?.global !== false,
        claude: options?.claude !== false,
        transform: state.transform,
        reload: state.reload,
        list,
        load: Effect.fn("InstructionDiscovery.load")(function* () {
          const files = yield* list()
          if (!Array.isArray(files)) return source(files)
          return source(files.length === 0 ? Instructions.removed : files)
        }),
      })
    }),
  )

export function configured(options?: Options) {
  return makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [Bus.node],
  })
}

export const node = configured()

// CLAUDE.md stands in for AGENTS.md in a directory that has none.
export function filenames(discovery: Pick<Interface, "claude">) {
  return discovery.claude ? ["AGENTS.md", "CLAUDE.md"] : ["AGENTS.md"]
}

export function render(files: ReadonlyArray<File>) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content}`).join("\n\n")
}

function renderUpdate(previous: ReadonlyArray<File>, current: ReadonlyArray<File>) {
  const changes = Instructions.diffByKey(
    previous,
    current,
    (file) => file.path,
    (before, after) => before.content !== after.content,
  )
  const parts = [
    ...changes.removed.map((file) => `The instructions from ${file.path} no longer apply.`),
    ...changes.added.map((file) => `New instructions apply from:\n${render([file])}`),
    ...changes.changed.map(({ previous: before, current: after }) => {
      const patch = createPatch(after.path, before.content, after.content, "", "", { context: 3 })
      const diff = [
        `The instructions from ${after.path} changed. Here's the diff:`,
        "```diff",
        patch.slice(patch.indexOf("@@")).trimEnd(),
        "```",
      ].join("\n")
      const replacement = `The instructions changed:\n${render([after])}`
      return diff.length < replacement.length ? diff : replacement
    }),
  ]
  return parts.length === 0 ? undefined : parts.join("\n\n")
}

/**
 * A directory searched for instruction files, with names in priority order.
 * Roots arrive nearest-first for project discovery and as a fallback chain for
 * the global scope, so ordering, not just membership, is part of the search.
 */
export interface Root {
  readonly directory: string
  readonly names: ReadonlyArray<string>
}

export interface Search {
  readonly roots: ReadonlyArray<Root>
  /**
   * Stops at the first root that yields an outcome, so the global `AGENTS.md`
   * shadows `~/.claude/CLAUDE.md`. Project discovery keeps walking upward.
   */
  readonly first?: boolean
  /** Absolute paths to skip, such as global files when global discovery is off. */
  readonly exclude?: ReadonlySet<string>
}

export interface Found {
  readonly files: ReadonlyArray<File>
  readonly unavailable: boolean
}

/** Read-only counters for one discovery cache. */
export interface Stats {
  /** Discoveries that read instruction contents from disk. A cache hit never counts here. */
  readonly scans: number
  /** Calls served from cache after a fingerprint check. */
  readonly hits: number
  /** Calls that found no entry for their search roots. */
  readonly misses: number
  /** Entries dropped because a root's file set, size, or mtime changed. */
  readonly invalidations: number
  /** Stat probes made to revalidate entries; this is the work a cache hit costs. */
  readonly probes: number
  readonly evictions: number
  readonly size: number
  readonly capacity: number
}

export interface CacheOptions {
  /** Largest instruction file to read, in bytes. Oversized files are skipped and their stamp is cached. */
  readonly maxBytes?: number
  /** How many distinct search-root sets to remember. Least recently used entries go first. */
  readonly capacity?: number
}

export interface Cache {
  /**
   * The instruction files a search finds. Each root contributes its first present
   * name; a repeated search re-stats every candidate and rescans only when the set
   * of files, their sizes, or their mtimes changed. `refresh` bypasses the entry.
   */
  readonly discover: (
    search: Search,
    options?: { readonly refresh?: boolean },
  ) => Effect.Effect<Found, never, FSUtil.Service>
  readonly stats: () => Stats
  /** Drops every entry; the next search rescans. */
  readonly clear: () => Effect.Effect<void>
}

/** Matches the size limit guidance is read under elsewhere: bigger files are not guidance. */
const MAX_BYTES = 512 * 1024

type Stamp = {
  /** Empty when the path is absent; changes whenever presence, identity, size, or mtime changes. */
  readonly stamp: string
  /** Present but unreadable for a reason other than absence or denial. */
  readonly failed: boolean
  readonly size?: bigint
}

type Probed = Stamp & { readonly file?: File }

type Entry = {
  readonly fingerprint: string
  readonly files: ReadonlyArray<File>
  readonly unavailable: boolean
}

/**
 * Memoizes discovery by the expanded candidate paths. A hit is one `stat` per
 * candidate: contents are read only after a fingerprint (presence, size, mtime)
 * changes, so unchanged trees skip the reads that dominate a rescan. Eviction is
 * least-recently-used because a long-lived server sees one key per working directory.
 */
export function makeCache(options: CacheOptions = {}): Cache {
  const maxBytes = options.maxBytes ?? MAX_BYTES
  const capacity = Math.max(1, options.capacity ?? 16)
  const entries = new Map<string, Entry>()
  const counters = { scans: 0, hits: 0, misses: 0, invalidations: 0, probes: 0, evictions: 0 }

  const groups = (search: Search) =>
    search.roots.map((root) =>
      root.names
        .map((name) => path.join(root.directory, name))
        .filter((file) => search.exclude?.has(file) !== true),
    )

  // One key per search space, so two roots that share files never share an entry.
  const key = (search: ReadonlyArray<ReadonlyArray<string>>, first: boolean) =>
    `${first ? "first" : "all"}\0${search.map((paths) => paths.join("\0")).join("\0\0")}`

  const probe = (filepath: string): Effect.Effect<Stamp, never, FSUtil.Service> =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const info = yield* Effect.result(fs.stat(filepath))
      if (Result.isFailure(info)) return { stamp: "", failed: !missingOrDenied(info.failure) }
      if (info.success.type !== "File") return { stamp: "", failed: false }
      const mtime = Option.getOrElse(info.success.mtime, () => new Date(0)).getTime()
      const ino = Option.getOrElse(info.success.ino, () => 0n)
      // Identity catches a replacement that reuses the same size and mtime, as a checkout can.
      return { stamp: `${info.success.size}:${mtime}:${ino}`, failed: false, size: info.success.size }
    })

  const revalidate = (search: ReadonlyArray<ReadonlyArray<string>>) =>
    Effect.forEach(
      search,
      (paths) => Effect.forEach(paths, probe, { concurrency: "unbounded" }),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((stamps) => stamps.flat().map((item) => item.stamp).join("|")))

  const inspect = (filepath: string): Effect.Effect<Probed, never, FSUtil.Service> =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const item = yield* probe(filepath)
      if (item.failed || item.size === undefined || item.size > BigInt(maxBytes)) return item
      // A bounding stat precedes the read, so the decode cannot outgrow the limit.
      const content = yield* Effect.result(fs.readFileStringSafe(filepath))
      if (Result.isFailure(content)) return { stamp: "", failed: true }
      if (content.success === undefined) return { stamp: "", failed: false }
      return { ...item, file: new File({ path: filepath, content: content.success }) }
    })

  const scan = (search: ReadonlyArray<ReadonlyArray<string>>, first: boolean) =>
    Effect.gen(function* () {
      const probes = yield* Effect.forEach(
        search,
        (paths) => Effect.forEach(paths, inspect, { concurrency: "unbounded" }),
        { concurrency: "unbounded" },
      )
      const files: File[] = []
      let unavailable = false
      for (const found of probes) {
        const pick = found.find((item) => item.file !== undefined || item.failed)
        if (pick?.file) files.push(pick.file)
        if (pick?.failed) unavailable = true
        if (first && pick !== undefined) break
      }
      return { fingerprint: probes.flat().map((item) => item.stamp).join("|"), files, unavailable }
    })

  const store = (key: string, entry: Entry) => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > capacity) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
      counters.evictions++
    }
  }

  return {
    discover: (search, run) =>
      Effect.gen(function* () {
        const searchGroups = groups(search)
        const cacheKey = key(searchGroups, search.first === true)
        const entry = run?.refresh === true ? undefined : entries.get(cacheKey)
        if (entry !== undefined) {
          const fingerprint = yield* revalidate(searchGroups)
          counters.probes += searchGroups.reduce((total, paths) => total + paths.length, 0)
          if (fingerprint === entry.fingerprint) {
            counters.hits++
            // Re-insert so least-recently-used eviction sees this entry as fresh.
            entries.delete(cacheKey)
            entries.set(cacheKey, entry)
            return { files: entry.files, unavailable: entry.unavailable }
          }
          entries.delete(cacheKey)
          counters.invalidations++
        } else if (run?.refresh !== true) {
          counters.misses++
        }
        counters.scans++
        const scanned = yield* scan(searchGroups, search.first === true)
        store(cacheKey, scanned)
        return { files: scanned.files, unavailable: scanned.unavailable }
      }),
    stats: () => ({ ...counters, size: entries.size, capacity }),
    clear: () => Effect.sync(() => entries.clear()),
  }
}

/** Process-wide cache; tests and isolated compositions build their own with `makeCache`. */
export const cache = makeCache()

// Absent, a directory, or a path we cannot look through all mean "no instruction here";
// only an unexpected failure leaves the answer unknown.
function missingOrDenied(error: PlatformError.PlatformError) {
  if (error.reason._tag === "NotFound" || FSUtil.isAccessDenied(error)) return true
  const cause = error.reason.cause
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOTDIR" || cause.code === "EISDIR")
  )
}
