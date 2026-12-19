import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Duration, Effect, Layer, Option } from "effect"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { FileSystemBatch } from "@openplan/core/filesystem/batch"
import { Location } from "@openplan/core/location"
import { AbsolutePath } from "@openplan/core/schema"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = (directory: string) =>
  Effect.provide(
    LayerNode.compile(FileSystemBatch.node, {
      replacements: [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
      ],
    }),
  )

const withTmp = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(Effect.flatMap((tmp) => f(tmp.path)))

describe("FileSystemBatch", () => {
  it.live("returns per-entry stat and read results in request order", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "a.txt"), "alpha"))
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "nested")))
        const batch = yield* FileSystemBatch.Service
        const paths = ["a.txt", "missing.txt", "nested"]

        const stats = yield* batch.statMany({ paths })
        expect(stats.map((result) => result.path)).toEqual(paths)
        expect(stats[0]).toMatchObject({ ok: true, value: { type: "file", size: 5 } })
        expect(stats[1]).toMatchObject({ ok: false, error: { path: "missing.txt", reason: "not-found" } })
        expect(stats[2]).toMatchObject({ ok: true, value: { type: "directory" } })

        const reads = yield* batch.readMany({ paths })
        expect(reads[0]).toMatchObject({ ok: true, path: "a.txt" })
        if (reads[0].ok) expect(new TextDecoder().decode(reads[0].value.bytes)).toBe("alpha")
        expect(reads[1]).toMatchObject({ ok: false, error: { path: "missing.txt", reason: "not-found" } })
        expect(reads[2]).toMatchObject({ ok: false, error: { path: "nested", reason: "wrong-kind" } })
      }).pipe(provide(directory)),
    ),
  )

  it.live("bounds batch concurrency while keeping order", () =>
    Effect.gen(function* () {
      let active = 0
      let peak = 0
      const completed: number[] = []
      const results = yield* FileSystemBatch.mapBounded(
        Array.from({ length: 16 }, (_, index) => index),
        3,
        (index) =>
          Effect.gen(function* () {
            active += 1
            peak = Math.max(peak, active)
            yield* Effect.sleep(Duration.millis(5))
            active -= 1
            completed.push(index)
            return index * 2
          }),
      )
      expect(peak).toBeLessThanOrEqual(3)
      expect(peak).toBeGreaterThan(1)
      expect(completed.length).toBe(16)
      expect(results).toEqual(Array.from({ length: 16 }, (_, index) => index * 2))
    }),
  )

  it.live("terminates on a symlink cycle instead of hanging", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "nested")))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "nested", "file.txt"), "x"))
        yield* Effect.promise(() => fs.symlink(directory, path.join(directory, "nested", "loop"), "dir"))
        const batch = yield* FileSystemBatch.Service
        const walked = yield* batch.walk({ followSymlinks: true, maxDepth: 16 }).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.isSome(walked)).toBe(true)
        const result = Option.getOrThrow(walked)
        expect(result.linkedLoops).toContain(path.join("nested", "loop"))
        expect(result.entries.filter((entry) => entry.type === "file").map((entry) => entry.path)).toEqual([
          path.join("nested", "file.txt"),
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("reports directories left unexpanded at the depth limit", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "a", "b", "c"), { recursive: true }))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "a", "b", "c", "deep.txt"), "x"))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "a", "shallow.txt"), "x"))
        const batch = yield* FileSystemBatch.Service
        const result = yield* batch.walk({ maxDepth: 2 })
        expect(result.entries.map((entry) => entry.path)).toEqual([
          "a" + path.sep,
          path.join("a", "b") + path.sep,
          path.join("a", "shallow.txt"),
        ])
        expect(result.depthLimited).toEqual([path.join("a", "b") + path.sep])
        expect(result.entries.some((entry) => entry.path.includes("deep.txt"))).toBe(false)
        expect(result.truncated).toBe(false)
      }).pipe(provide(directory)),
    ),
  )
})
