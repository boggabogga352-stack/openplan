import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { BlobStore } from "@openplan/core/blob-store"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Database } from "@openplan/core/database/database"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Global } from "@openplan/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([BlobStore.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
  ])

const bytes = Uint8Array.from({ length: 512 }, (_, index) => index % 251)
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const text = (stream: Stream.Stream<Uint8Array>) =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) => Buffer.concat([...chunks])),
  )
const files = (dir: string) => Effect.promise(() => fs.readdir(path.join(dir, "data", BlobStore.DIRECTORY)))
const hashes = (names: ReadonlyArray<string>) => names.filter((name) => /^[0-9a-f]{64}$/u.test(name))

it.effect("identical content is stored once and the stats count the shared file", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("openplan-blob-integrity-")).path
    yield* Effect.gen(function* () {
      const blobs = yield* BlobStore.Service
      const first = yield* blobs.write(Stream.make(bytes), { name: "a.bin" })
      const second = yield* blobs.write(Stream.make(bytes), { name: "b.bin" })

      expect(second.id).not.toBe(first.id)
      expect(yield* files(dir)).toEqual([sha256(bytes)])
      expect((yield* text(yield* blobs.content(second.id))).equals(Buffer.from(bytes))).toBe(true)

      expect(yield* blobs.stats()).toEqual({
        blobs: 2,
        files: 1,
        bytes: bytes.length,
        logicalBytes: bytes.length * 2,
        missing: 0,
        refs: [{ hash: BlobStore.Hash.make(sha256(bytes)), blobs: 2, bytes: bytes.length }],
      })
    }).pipe(Effect.provide(app(dir)))
  }),
)

it.effect("a payload that no longer matches its hash is reported, never served", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("openplan-blob-integrity-")).path
    yield* Effect.gen(function* () {
      const blobs = yield* BlobStore.Service
      const blob = yield* blobs.write(Stream.make(bytes))
      const target = path.join(dir, "data", BlobStore.DIRECTORY, sha256(bytes))

      // A read before the damage proves the check does not merely trust what it saw once.
      expect((yield* text(yield* blobs.content(blob.id))).equals(Buffer.from(bytes))).toBe(true)

      // Same length, one flipped byte: only the hash can tell this from the stored payload.
      const corrupted = Uint8Array.from(bytes)
      corrupted[corrupted.length - 1] ^= 0xff
      yield* Effect.promise(async () => {
        await fs.chmod(target, 0o600)
        await fs.writeFile(target, corrupted)
      })

      const error = yield* Effect.flip(blobs.content(blob.id))
      expect(error).toBeInstanceOf(BlobStore.CorruptError)
      expect(error.message).toContain("corrupt")
      expect(error.message).toContain(sha256(bytes))
      expect(error.message).toContain(sha256(corrupted))

      // Nothing was handed out, so the row and its file are still there for an operator to deal with.
      expect(yield* files(dir)).toEqual([sha256(bytes)])
      expect((yield* blobs.get(blob.id)).id).toBe(blob.id)
    }).pipe(Effect.provide(app(dir)))
  }),
)

it.effect("an interrupted write leaves no partial blob readable", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("openplan-blob-integrity-")).path
    yield* Effect.gen(function* () {
      const blobs = yield* BlobStore.Service
      const written = yield* Deferred.make<void>()
      // The first chunk reaches the temporary file; then the writer hangs until it is interrupted.
      const stream = Stream.make(bytes).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(written, undefined).pipe(Effect.map(() => bytes.subarray(0, 0))))),
        Stream.concat(Stream.never),
      )
      const fiber = yield* blobs.write(stream).pipe(Effect.forkChild)
      yield* Deferred.await(written)
      yield* Fiber.interrupt(fiber)

      expect((yield* blobs.list()).data).toEqual([])
      const left = yield* files(dir)
      // Nothing under a hash name, which is the only name a blob is ever read from, and no temp file either.
      expect(hashes(left)).toEqual([])
      expect(left.filter((name) => name.endsWith(".part"))).toEqual([])
    }).pipe(Effect.provide(app(dir)))
  }),
)

it.effect("stats report missing payload files without failing", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("openplan-blob-integrity-")).path
    yield* Effect.gen(function* () {
      const blobs = yield* BlobStore.Service
      yield* blobs.write(Stream.make(bytes))
      yield* Effect.promise(() => fs.rm(path.join(dir, "data", BlobStore.DIRECTORY, sha256(bytes))))

      expect(yield* blobs.stats()).toEqual({
        blobs: 1,
        files: 1,
        bytes: 0,
        logicalBytes: bytes.length,
        missing: 1,
        refs: [{ hash: BlobStore.Hash.make(sha256(bytes)), blobs: 1, bytes: bytes.length }],
      })
    }).pipe(Effect.provide(app(dir)))
  }),
)