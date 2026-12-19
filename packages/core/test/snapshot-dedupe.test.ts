import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Global } from "@openplan/util/global"
import { Location } from "@openplan/core/location"
import { AbsolutePath, RelativePath } from "@openplan/core/schema"
import { Snapshot } from "@openplan/core/snapshot"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

describe.concurrent("Snapshot dedupe", () => {
  testEffect(Layer.empty).live("references one payload for identical content and counts the dedupe", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })

        yield* Effect.gen(function* () {
          const snapshot = yield* Snapshot.Service
          const first = yield* snapshot.capture()
          const second = yield* snapshot.capture()
          if (!first || !second) throw new globalThis.Error("capture failed")

          expect(second).toBe(first)
          expect(yield* statsOf(snapshot)).toEqual({ entries: 2, payloads: 1, dedupes: 1 })

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), first]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed again\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), second]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")
        }).pipe(Effect.provide(snapshotLayer(tmp.path, project)))
      }),
    ),
  )

  testEffect(Layer.empty).live("stores both payloads when content differs", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })

        yield* Effect.gen(function* () {
          const snapshot = yield* Snapshot.Service
          const first = yield* snapshot.capture()
          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "two\n"))
          const second = yield* snapshot.capture()
          if (!first || !second) throw new globalThis.Error("capture failed")

          expect(second).not.toBe(first)
          expect(yield* statsOf(snapshot)).toEqual({ entries: 2, payloads: 2, dedupes: 0 })

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), first]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), second]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("two\n")
        }).pipe(Effect.provide(snapshotLayer(tmp.path, project)))
      }),
    ),
  )

  testEffect(Layer.empty).live("keeps the payload restorable after one entry is released", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })

        yield* Effect.gen(function* () {
          const snapshot = yield* Snapshot.Service
          const first = yield* snapshot.capture()
          const second = yield* snapshot.capture()
          if (!first || !second) throw new globalThis.Error("capture failed")
          expect(second).toBe(first)

          yield* releaseEntry(snapshot, first)
          expect(yield* statsOf(snapshot)).toEqual({ entries: 1, payloads: 1, dedupes: 1 })

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), second]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")

          yield* releaseEntry(snapshot, second)
          expect(yield* statsOf(snapshot)).toEqual({ entries: 0, payloads: 0, dedupes: 1 })

          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "changed\n"))
          yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), second]]) })
          expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")
        }).pipe(Effect.provide(snapshotLayer(tmp.path, project)))
      }),
    ),
  )
})

function statsOf(snapshot: Snapshot.Interface) {
  if (!snapshot.stats) throw new globalThis.Error("Snapshot.stats is unavailable")
  return snapshot.stats()
}

function releaseEntry(snapshot: Snapshot.Interface, id: Snapshot.ID) {
  if (!snapshot.release) throw new globalThis.Error("Snapshot.release is unavailable")
  return snapshot.release(id)
}

function snapshotLayer(data: string, directory: string) {
  return AppNodeBuilder.build(Snapshot.node, [
    Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
    Global.node.replace(Global.layerWith({ data, config: path.join(data, "config") })),
  ])
}

function read(file: string) {
  return Effect.promise(() => fs.readFile(file, "utf8")).pipe(Effect.map((content) => content.replaceAll("\r\n", "\n")))
}

async function initGit(directory: string) {
  await $`git init`.cwd(directory).quiet()
  await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
}
