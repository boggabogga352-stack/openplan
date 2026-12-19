export * as BlobStore from "./blob-store.js"

import { createHash } from "node:crypto"
import path from "path"
import { and, asc, desc, eq, gt, lt, or, sql } from "drizzle-orm"
import { Media } from "@openplan/ai/effect"
import { BlobStore } from "@openplan/schema/blob-store"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { FSUtil } from "@openplan/util/fs-util"
import { Global } from "@openplan/util/global"
import { Context, Duration, Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Database } from "./database/database.js"
import type { SessionSchema } from "./session/schema.js"
import { BlobV2Table } from "./blob-store/sql.js"
import { BlobRefTable } from "./session/sql.js"

export const ID = BlobStore.ID
export type ID = BlobStore.ID
export type Info = BlobStore.Info
export const Metadata = BlobStore.Metadata
export type Metadata = BlobStore.Metadata
export const METADATA_LIMIT = BlobStore.METADATA_LIMIT
export const ListCursor = BlobStore.ListCursor
export type ListCursor = BlobStore.ListCursor

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("BlobStore.NotFoundError", {
  id: Schema.String,
  message: Schema.String,
}) {}

export class InvalidCursorError extends Schema.TaggedError<InvalidCursorError>()("BlobStore.InvalidCursorError", {
  message: Schema.String,
}) {}

/** A session message or pending prompt still references this blob, so it cannot be deleted directly. */
export class InUseError extends Schema.TaggedError<InUseError>()("BlobStore.InUseError", {
  id: Schema.String,
  message: Schema.String,
}) {}

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("BlobStore.UnavailableError", {
  message: Schema.String,
}) {}

/**
 * The file named by a blob's hash no longer holds those bytes: it was truncated, edited in place, or replaced. Its
 * bytes are never handed out. It is a {@link NotFoundError} so callers that treat an unreadable blob as gone keep
 * working, and `instanceof` tells the two apart.
 */
export class CorruptError extends NotFoundError {
  readonly hash: Hash

  constructor(props: { readonly id: string; readonly hash: Hash; readonly message: string }) {
    super({ id: props.id, message: props.message })
    this.hash = props.hash
  }
}

/** The hex SHA-256 of some bytes, which names the file they are stored in. */
export const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(Schema.brand("BlobStore.Hash"))
export type Hash = typeof Hash.Type

/** Bytes with their hash. Only {@link Bytes.of} makes one, so the hash always matches the bytes. */
export class Bytes {
  private constructor(
    readonly data: Uint8Array,
    readonly hash: Hash,
  ) {}

  static of(data: Uint8Array) {
    return new Bytes(data, Hash.make(createHash("sha256").update(data).digest("hex")))
  }
}

/** Every blob is a file here, named by the SHA-256 of its bytes and shared by blobs with the same bytes; the table holds what's known about each blob. */
export const DIRECTORY = "blobs"
const LIST_LIMIT = 50
const RECLAIM_INTERVAL = Duration.seconds(5)

export interface WriteOptions {
  readonly sessionID?: SessionSchema.ID
  readonly name?: string
  /** The type the writer claims. The type read from the first bytes wins over it. */
  readonly mime?: string
}

export interface Range {
  readonly offset: number
  readonly length: number
}

/** A payload's on-disk size and how many blobs share it. */
export interface Ref {
  readonly hash: Hash
  /** Rows naming these bytes. */
  readonly blobs: number
  /** Bytes of the one shared file, or the size the rows claim when the file is missing. */
  readonly bytes: number
}

export interface Stats {
  /** Rows, one per blob. */
  readonly blobs: number
  /** Distinct payloads the rows name; rows with the same bytes share one. */
  readonly files: number
  /** Bytes actually stored, counting a shared file once. */
  readonly bytes: number
  /** Bytes across every blob, counting shared bytes once per row. */
  readonly logicalBytes: number
  /** Distinct payload files that are gone, so their blobs can't be read. */
  readonly missing: number
  readonly refs: readonly Ref[]
}

export interface Interface {
  /** False where blobs can't be stored, such as a Durable Object with no local disk. */
  readonly supported: boolean
  /** Where the bytes with this hash live. Shared by every blob with them and read-only, so copy it before editing. */
  readonly path: (hash: Hash) => string
  /**
   * Makes sure the bytes are on disk under their hash, without adding a blob. Session media stage their
   * bytes this way before the transaction that adds their row, so the write lock is never held for file writes.
   */
  readonly stage: (bytes: Bytes) => Effect.Effect<void, UnavailableError>
  /**
   * Hands over hashes whose rows were deleted inside a transaction that may still roll back. Each file goes shortly
   * after, once a fresh transaction finds no row with its hash.
   */
  readonly release: (hashes: Iterable<Hash>) => Effect.Effect<void>
  /** Stores the stream as a new blob, flushed before it returns. A failed write leaves no blob. */
  readonly write: <E>(
    stream: Stream.Stream<Uint8Array, E>,
    options?: WriteOptions,
  ) => Effect.Effect<Info, E | UnavailableError>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  /** Newest first, one session's blobs or every blob, optionally only those whose mime type starts with a prefix, a page at a time. A cursor carries its filter, so one given with it is ignored. */
  readonly list: (input?: {
    readonly sessionID?: SessionSchema.ID
    readonly mime?: string
    readonly limit?: number
    readonly cursor?: ListCursor
  }) => Effect.Effect<
    { readonly data: readonly Info[]; readonly cursor: { readonly previous?: ListCursor; readonly next?: ListCursor } },
    InvalidCursorError
  >
  /** The bytes, or the given range of them. The whole payload is checked against its hash before any byte is served. */
  readonly content: (id: ID, range?: Range) => Effect.Effect<Stream.Stream<Uint8Array>, NotFoundError>
  /** How many blobs and payload files there are, how many bytes they take, and how many blobs share each payload. */
  readonly stats: () => Effect.Effect<Stats>
  /** Replaces the name or metadata given; the bytes and what was read from them never change. */
  readonly update: (
    id: ID,
    patch: { readonly name?: string; readonly metadata?: Metadata },
  ) => Effect.Effect<Info, NotFoundError>
  readonly remove: (id: ID) => Effect.Effect<void, NotFoundError | InUseError>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/BlobStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const db = (yield* Database.Service).db
    const directory = path.join(global.data, DIRECTORY)
    const file = (hash: Hash) => path.join(directory, hash)
    const missing = (id: string) => new NotFoundError({ id, message: `Blob not found: ${id}` })
    const readFile = (target: string, range: Range) =>
      fs.stream(target, { offset: range.offset, bytesToRead: range.length })
    const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false))
    // Stored files are read-only, so a tool handed one can't change bytes other blobs share by editing it in place.
    // Windows won't delete or replace a read-only file, so it's made writable again first.
    const unlink = (target: string) =>
      fs.chmod(target, 0o600).pipe(Effect.ignore, Effect.andThen(fs.remove(target, { force: true })), Effect.ignore)
    // The directory entry outlives the file it names, so after a rename it is flushed too. Best effort: some
    // file systems refuse to open a directory, and the bytes themselves are already synced.
    const syncDirectory = (target: string) =>
      Effect.scoped(fs.open(target, { flag: "r" }).pipe(Effect.flatMap((handle) => handle.sync))).pipe(Effect.ignore)
    // A file already there has the same bytes, so the new one is dropped rather than renamed over it; that includes
    // losing a race to another write of the same bytes. A file there with the wrong size was truncated or replaced,
    // so the freshly hashed copy takes its place instead of the corrupt one being trusted for dedupe.
    const publish = (part: string, hash: Hash, bytes: number) =>
      Effect.gen(function* () {
        const target = file(hash)
        const existing = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined))
        if (existing !== undefined && existing.type === "File" && existing.size === BigInt(bytes)) {
          yield* unlink(part)
          return
        }
        if (existing !== undefined) yield* unlink(target)
        yield* fs.chmod(part, 0o400).pipe(Effect.ignore)
        yield* fs
          .rename(part, target)
          .pipe(
            Effect.catch((error) =>
              exists(target).pipe(Effect.flatMap((there) => (there ? unlink(part) : Effect.fail(error)))),
            ),
          )
        yield* syncDirectory(directory)
      })

    const find = Effect.fnUntraced(function* (id: ID) {
      const row = yield* db.select().from(BlobV2Table).where(eq(BlobV2Table.id, id)).get().pipe(Effect.orDie)
      if (row === undefined) return yield* missing(id)
      return row
    })

    const corrupt = (row: Row, detail: string) =>
      new CorruptError({ id: row.id, hash: row.hash, message: `Blob ${row.id} is corrupt: ${detail}` })

    // Streams the file through the hash so a large payload is checked without holding it in memory.
    const digest = Effect.fnUntraced(function* (target: string) {
      const hash = createHash("sha256")
      yield* fs.stream(target).pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))))
      return Hash.make(hash.digest("hex"))
    })

    // Bytes are content-addressed, so a file that doesn't hash to its name is damage: it is reported instead of
    // being served, and the size and the hash both have to agree so a truncation can't pass as the payload.
    const verify = Effect.fnUntraced(function* (row: Row) {
      const target = file(row.hash)
      const info = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined))
      if (info === undefined) return yield* missing(row.id)
      if (info.type !== "File") return yield* corrupt(row, "its path is not a regular file")
      if (info.size !== BigInt(row.bytes))
        return yield* corrupt(row, `its file is ${info.size} bytes but the blob is ${row.bytes}`)
      const actual = yield* digest(target).pipe(
        Effect.catch((error) => Effect.fail(corrupt(row, `its file could not be read: ${error.message}`))),
      )
      if (actual !== row.hash) return yield* corrupt(row, `its bytes hash to ${actual}, not ${row.hash}`)
    })

    const stats = Effect.fn("BlobStore.stats")(function* () {
      const groups = yield* db
        .select({
          hash: BlobV2Table.hash,
          blobs: sql<number>`count(*)`,
          bytes: sql<number>`min(${BlobV2Table.bytes})`,
        })
        .from(BlobV2Table)
        .groupBy(BlobV2Table.hash)
        .orderBy(asc(BlobV2Table.hash))
        .all()
        .pipe(Effect.orDie)
      const refs: Ref[] = []
      let blobs = 0
      let bytes = 0
      let logicalBytes = 0
      let missingFiles = 0
      for (const group of groups) {
        const count = Number(group.blobs)
        const size = Number(group.bytes)
        blobs += count
        logicalBytes += count * size
        const info = yield* fs.stat(file(group.hash)).pipe(Effect.orElseSucceed(() => undefined))
        if (info === undefined || info.type !== "File") {
          missingFiles += 1
          refs.push({ hash: group.hash, blobs: count, bytes: size })
          continue
        }
        bytes += Number(info.size)
        refs.push({ hash: group.hash, blobs: count, bytes: Number(info.size) })
      }
      return { blobs, files: groups.length, bytes, logicalBytes, missing: missingFiles, refs }
    })

    const get = Effect.fn("BlobStore.get")(function* (id: ID) {
      return toInfo(yield* find(id))
    })

    const list = Effect.fn("BlobStore.list")(function* (
      input: {
        readonly sessionID?: SessionSchema.ID
        readonly mime?: string
        readonly limit?: number
        readonly cursor?: ListCursor
      } = {},
    ) {
      const anchor =
        input.cursor === undefined
          ? undefined
          : yield* ListCursor.parse(input.cursor).pipe(
              Effect.mapError(() => new InvalidCursorError({ message: "Invalid cursor" })),
            )
      const sessionID = anchor ? anchor.sessionID : input.sessionID
      const mime = anchor ? anchor.mime : input.mime
      // Newest first. IDs sort by age only within one cycle of their clock, so they only break ties of time.
      const previous = anchor?.direction === "previous"
      const after =
        anchor === undefined
          ? undefined
          : previous
            ? or(
                gt(BlobV2Table.time_created, anchor.time),
                and(eq(BlobV2Table.time_created, anchor.time), lt(BlobV2Table.id, anchor.id)),
              )
            : or(
                lt(BlobV2Table.time_created, anchor.time),
                and(eq(BlobV2Table.time_created, anchor.time), gt(BlobV2Table.id, anchor.id)),
              )
      const rows = yield* db
        .select()
        .from(BlobV2Table)
        .where(
          and(
            sessionID === undefined ? undefined : eq(BlobV2Table.session_id, sessionID),
            // A literal, case-sensitive prefix: LIKE ignores case, and LIKE and GLOB both read wildcards in the value.
            mime === undefined ? undefined : sql`substr(${BlobV2Table.mime}, 1, length(${mime})) = ${mime}`,
            after,
          ),
        )
        .orderBy(
          ...(previous
            ? [asc(BlobV2Table.time_created), desc(BlobV2Table.id)]
            : [desc(BlobV2Table.time_created), asc(BlobV2Table.id)]),
        )
        .limit(input.limit ?? LIST_LIMIT)
        .all()
        .pipe(Effect.orDie)
      const data = (previous ? rows.toReversed() : rows).map(toInfo)
      const first = data[0]
      const last = data.at(-1)
      return {
        data,
        cursor: {
          previous: first
            ? ListCursor.make({ sessionID, mime, time: first.time.created, id: first.id, direction: "previous" })
            : undefined,
          next: last
            ? ListCursor.make({ sessionID, mime, time: last.time.created, id: last.id, direction: "next" })
            : undefined,
        },
      }
    })

    const content = Effect.fn("BlobStore.content")(function* (id: ID, range?: Range) {
      const row = yield* find(id)
      yield* verify(row)
      return readFile(file(row.hash), range ?? { offset: 0, length: row.bytes }).pipe(Stream.orDie)
    })

    const update = Effect.fn("BlobStore.update")(function* (
      id: ID,
      patch: { readonly name?: string; readonly metadata?: Metadata },
    ) {
      if (patch.name === undefined && patch.metadata === undefined) return yield* get(id)
      const row = yield* db
        .update(BlobV2Table)
        .set({ name: patch.name, metadata: patch.metadata })
        .where(eq(BlobV2Table.id, id))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (row === undefined) return yield* missing(id)
      return toInfo(row)
    })

    // In one write transaction with the check, so a write of the same bytes can't land between them and lose its file.
    const remove = Effect.fn("BlobStore.remove")(function* (id: ID) {
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const shown = yield* tx
              .select({ id: BlobRefTable.blob_id })
              .from(BlobRefTable)
              .where(eq(BlobRefTable.blob_id, id))
              .limit(1)
              .get()
            if (shown !== undefined)
              return yield* new InUseError({ id, message: `Blob ${id} is still referenced by a session` })
            const removed = yield* tx
              .delete(BlobV2Table)
              .where(eq(BlobV2Table.id, id))
              .returning({ hash: BlobV2Table.hash })
              .get()
            if (removed === undefined) return yield* missing(id)
            const shared = yield* tx
              .select({ id: BlobV2Table.id })
              .from(BlobV2Table)
              .where(eq(BlobV2Table.hash, removed.hash))
              .limit(1)
              .get()
            if (shared === undefined) yield* unlink(file(removed.hash))
          }),
        )
        .pipe(
          Effect.catch((error) =>
            error instanceof NotFoundError || error instanceof InUseError ? Effect.fail(error) : Effect.die(error),
          ),
        )
    })

    const store = Effect.fnUntraced(function* <E>(id: ID, stream: Stream.Stream<Uint8Array, E>, options: WriteOptions) {
      const part = path.join(directory, id + ".part")
      const unavailable = (cause: unknown) =>
        new UnavailableError({ message: `Could not store blob ${id}: ${String(cause)}` })
      const written = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(unavailable))
          const handle = yield* fs.open(part, { flag: "wx", mode: 0o600 }).pipe(Effect.mapError(unavailable))
          const hash = createHash("sha256")
          const total = { bytes: 0 }
          yield* stream.pipe(
            Stream.runForEach((chunk) =>
              handle.writeAll(chunk).pipe(
                Effect.mapError(unavailable),
                Effect.tap(() =>
                  Effect.sync(() => {
                    hash.update(chunk)
                    total.bytes += chunk.length
                  }),
                ),
              ),
            ),
          )
          yield* handle.sync.pipe(Effect.mapError(unavailable))
          return { bytes: total.bytes, hash: Hash.make(hash.digest("hex")) }
        }),
      )
      const head = yield* readFile(part, { offset: 0, length: 64 }).pipe(
        Stream.runCollect,
        Effect.map((chunks) => Buffer.concat([...chunks])),
        Effect.mapError(unavailable),
      )
      const mime = Media.detectMediaType(head) ?? options.mime ?? "application/octet-stream"
      const now = Date.now()
      const row: Row = {
        id,
        session_id: options.sessionID ?? null,
        hash: written.hash,
        mime,
        bytes: written.bytes,
        name: options.name ?? null,
        // Read from the bytes in a follow-up; empty until then.
        width: null,
        height: null,
        duration_ms: null,
        metadata: null,
        time_created: now,
        time_updated: now,
      }
      // The row and the file land together.
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.insert(BlobV2Table).values(row).run()
            yield* publish(part, written.hash, written.bytes)
          }),
        )
        .pipe(Effect.mapError(unavailable))
      return toInfo(row)
    })

    const stage = Effect.fn("BlobStore.stage")(function* (bytes: Bytes) {
      const hash = bytes.hash
      const existing = yield* fs.stat(file(hash)).pipe(Effect.orElseSucceed(() => undefined))
      // Files stored before they were made read-only become so here, before a session hands their path out. A file
      // with the wrong size is damage and is replaced below by the bytes just hashed.
      if (existing !== undefined && existing.type === "File" && existing.size === BigInt(bytes.data.length))
        return yield* fs.chmod(file(hash), 0o400).pipe(Effect.ignore)
      const part = path.join(directory, ID.create() + ".part")
      const unavailable = (cause: unknown) =>
        new UnavailableError({ message: `Could not store blob bytes ${hash}: ${String(cause)}` })
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(unavailable))
          const handle = yield* fs.open(part, { flag: "wx", mode: 0o600 }).pipe(Effect.mapError(unavailable))
          yield* handle.writeAll(bytes.data).pipe(Effect.mapError(unavailable))
          yield* handle.sync.pipe(Effect.mapError(unavailable))
        }),
      ).pipe(
        Effect.andThen(publish(part, hash, bytes.data.length).pipe(Effect.mapError(unavailable))),
        Effect.onError(() => unlink(part)),
      )
    })

    // Session media delete their rows inside larger transactions that may still roll back, so they hand the hashes
    // here and the files go after: each in its own write transaction that rechecks no row names it, so a write
    // committing a row with those bytes can't race it. Only hashes released here are touched, never the whole folder,
    // since other databases in the same data folder may use files this one doesn't know.
    const released = new Set<Hash>()
    const release = (hashes: Iterable<Hash>) =>
      Effect.sync(() => {
        for (const hash of hashes) released.add(hash)
      })
    const reclaim = Effect.gen(function* () {
      const hashes = [...released]
      released.clear()
      yield* Effect.forEach(
        hashes,
        (hash) =>
          db
            .transaction((tx) =>
              Effect.gen(function* () {
                const named = yield* tx
                  .select({ id: BlobV2Table.id })
                  .from(BlobV2Table)
                  .where(eq(BlobV2Table.hash, hash))
                  .limit(1)
                  .get()
                if (named === undefined) yield* unlink(file(hash))
              }),
            )
            // Tried again on the next pass, such as when the database was busy.
            .pipe(Effect.catchCause(() => Effect.sync(() => released.add(hash)))),
        { discard: true },
      )
    })
    yield* reclaim.pipe(Effect.repeat(Schedule.spaced(RECLAIM_INTERVAL)), Effect.forkScoped)
    yield* Effect.addFinalizer(() => reclaim)

    const write = <E>(stream: Stream.Stream<Uint8Array, E>, options: WriteOptions = {}) =>
      Effect.suspend(() => {
        const id = ID.create()
        return store(id, stream, options).pipe(Effect.onError(() => unlink(path.join(directory, id + ".part"))))
      }).pipe(Effect.withSpan("BlobStore.write"))

    return Service.of({ supported: true, path: file, stage, release, write, get, list, content, stats, update, remove })
  }),
)

type Row = typeof BlobV2Table.$inferSelect

/** The row's columns are flat; which facts a blob has depends on its type. */
function toInfo(row: Row): Info {
  const base = {
    id: row.id,
    ...(row.session_id === null ? {} : { sessionID: row.session_id }),
    mime: row.mime,
    bytes: row.bytes,
    ...(row.name === null ? {} : { name: row.name }),
    ...(row.metadata === null ? {} : { metadata: row.metadata }),
    time: { created: row.time_created, updated: row.time_updated },
  }
  const size = row.width === null || row.height === null ? {} : { size: { width: row.width, height: row.height } }
  const duration = row.duration_ms === null ? {} : { durationMs: row.duration_ms }
  if (row.mime.startsWith("image/")) return { type: "image", ...base, ...size }
  if (row.mime.startsWith("video/")) return { type: "video", ...base, ...size, ...duration }
  if (row.mime.startsWith("audio/")) return { type: "audio", ...base, ...duration }
  return { type: "file", ...base }
}

/** Blobs need a local disk, which Durable Objects don't have. */
export const unsupportedLayer = Layer.succeed(
  Service,
  Service.of({
    supported: false,
    path: () => "",
    stage: () => Effect.fail(new UnavailableError({ message: "Blob storage is not supported in this runtime" })),
    release: () => Effect.void,
    write: () => Effect.fail(new UnavailableError({ message: "Blob storage is not supported in this runtime" })),
    get: (id) => Effect.fail(new NotFoundError({ id, message: `Blob not found: ${id}` })),
    list: () => Effect.succeed({ data: [], cursor: {} }),
    content: (id) => Effect.fail(new NotFoundError({ id, message: `Blob not found: ${id}` })),
    stats: () => Effect.succeed({ blobs: 0, files: 0, bytes: 0, logicalBytes: 0, missing: 0, refs: [] }),
    update: (id) => Effect.fail(new NotFoundError({ id, message: `Blob not found: ${id}` })),
    remove: (id) => Effect.fail(new NotFoundError({ id, message: `Blob not found: ${id}` })),
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, FSUtil.node, Global.node],
})
