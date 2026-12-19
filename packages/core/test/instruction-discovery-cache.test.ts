import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { InstructionDiscovery } from "@openplan/core/instruction-discovery"
import { FSUtil } from "@openplan/util/fs-util"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(FSUtil.node))

const write = (file: string, content: string) => Effect.promise(() => fs.writeFile(file, content))
const search = (directory: string) => ({ roots: [{ directory, names: ["AGENTS.md", "CLAUDE.md"] }] })
const files = (found: InstructionDiscovery.Found) =>
  found.files.map((file) => ({ path: file.path, content: file.content }))

describe("InstructionDiscovery cache", () => {
  it.effect("serves a repeated search from cache without rescanning", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "AGENTS.md")
          yield* write(file, "root")
          const cache = InstructionDiscovery.makeCache()
          const input = search(tmp.path)

          const first = yield* cache.discover(input)
          expect(files(first)).toEqual([{ path: file, content: "root" }])
          expect(cache.stats()).toMatchObject({ scans: 1, hits: 0, misses: 1, invalidations: 0 })

          const second = yield* cache.discover(input)
          expect(files(second)).toEqual(files(first))
          // The hit stats both candidates but reads neither file.
          expect(cache.stats()).toMatchObject({ scans: 1, hits: 1, misses: 1, probes: 2 })
        }),
      ),
    ),
  )

  it.effect("invalidates when an instruction file is added, even one that is shadowed", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const claude = path.join(tmp.path, "CLAUDE.md")
          const agents = path.join(tmp.path, "AGENTS.md")
          yield* write(claude, "claude")
          const cache = InstructionDiscovery.makeCache()
          const input = search(tmp.path)

          const onlyClaude = yield* cache.discover(input)
          expect(files(onlyClaude)).toEqual([{ path: claude, content: "claude" }])

          yield* write(agents, "agents")
          const shadowed = yield* cache.discover(input)
          expect(files(shadowed)).toEqual([{ path: agents, content: "agents" }])
          expect(cache.stats()).toMatchObject({ scans: 2, invalidations: 1 })

          // A lower-priority file still changes the set, so the entry is refreshed
          // even though the chosen file did not move.
          yield* write(claude, "claude again")
          const unchanged = yield* cache.discover(input)
          expect(files(unchanged)).toEqual(files(shadowed))
          expect(cache.stats()).toMatchObject({ scans: 3, invalidations: 2 })
        }),
      ),
    ),
  )

  it.effect("invalidates on a same-size rewrite whose mtime changed", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "AGENTS.md")
          yield* write(file, "root")
          const cache = InstructionDiscovery.makeCache()
          const input = search(tmp.path)
          expect(files(yield* cache.discover(input))).toEqual([{ path: file, content: "root" }])

          yield* write(file, "beta")
          const future = new Date(Date.now() + 60_000)
          yield* Effect.promise(() => fs.utimes(file, future, future))

          expect(files(yield* cache.discover(input))).toEqual([{ path: file, content: "beta" }])
          expect(cache.stats()).toMatchObject({ scans: 2, invalidations: 1 })
        }),
      ),
    ),
  )

  it.effect("invalidates when an instruction file is deleted", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "AGENTS.md")
          yield* write(file, "root")
          const cache = InstructionDiscovery.makeCache()
          const input = search(tmp.path)
          expect(files(yield* cache.discover(input))).toEqual([{ path: file, content: "root" }])

          yield* Effect.promise(() => fs.rm(file))

          expect(files(yield* cache.discover(input))).toEqual([])
          expect(cache.stats()).toMatchObject({ scans: 2, invalidations: 1 })
        }),
      ),
    ),
  )

  it.effect("returns the same results as an uncached scan", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const agents = path.join(tmp.path, "AGENTS.md")
          const claude = path.join(tmp.path, "CLAUDE.md")
          yield* write(agents, "agents")
          yield* write(claude, "claude")
          const input = search(tmp.path)

          const cache = InstructionDiscovery.makeCache()
          const cold = yield* cache.discover(input)
          const warm = yield* cache.discover(input)
          const refreshed = yield* cache.discover(input, { refresh: true })
          const uncached = yield* InstructionDiscovery.makeCache().discover(input)

          expect(files(warm)).toEqual(files(cold))
          expect(files(refreshed)).toEqual(files(cold))
          expect(files(uncached)).toEqual(files(cold))
          expect(files(cold)).toEqual([{ path: agents, content: "agents" }])
          expect(cache.stats()).toMatchObject({ hits: 1, scans: 2 })
        }),
      ),
    ),
  )

  it.effect("keeps a separate entry per search root", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const left = path.join(tmp.path, "left")
          const right = path.join(tmp.path, "right")
          const leftFile = path.join(left, "AGENTS.md")
          const rightFile = path.join(right, "AGENTS.md")
          yield* Effect.promise(() => fs.mkdir(left, { recursive: true }))
          yield* Effect.promise(() => fs.mkdir(right, { recursive: true }))
          yield* write(leftFile, "left")
          yield* write(rightFile, "right")
          const cache = InstructionDiscovery.makeCache()

          expect(files(yield* cache.discover(search(left)))).toEqual([{ path: leftFile, content: "left" }])
          expect(files(yield* cache.discover(search(right)))).toEqual([{ path: rightFile, content: "right" }])
          expect(cache.stats().scans).toBe(2)

          yield* write(leftFile, "left again")
          expect(files(yield* cache.discover(search(left)))).toEqual([{ path: leftFile, content: "left again" }])
          // The untouched root still hits: only the changed key rescanned.
          expect(files(yield* cache.discover(search(right)))).toEqual([{ path: rightFile, content: "right" }])
          expect(cache.stats()).toMatchObject({ scans: 3, hits: 1 })
        }),
      ),
    ),
  )
})