import { describe, expect } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Environment } from "@openplan/core/environment/index"
import { Location } from "@openplan/core/location"
import { Ripgrep } from "@openplan/core/ripgrep"
import { RipgrepBinary } from "@openplan/core/ripgrep/binary"
import { RelativePath } from "@openplan/core/schema"
import { testEffect } from "./lib/effect"
import { tempLocationLayer } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"

let rgCommand = "rg"

const stubBinary = RipgrepBinary.node.replace(
  Layer.succeed(
    RipgrepBinary.Service,
    RipgrepBinary.Service.of({
      filepath: Effect.sync(() => rgCommand),
      installed: Effect.succeed(undefined),
    }),
  ),
)

const fakeIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [
    Location.node.replace(tempLocationLayer),
    stubBinary,
  ]),
)

const realIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [Location.node.replace(tempLocationLayer)]),
)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const pidOf = (file: string) => Number(readFileSync(file, "utf8").trim())

const waitUntil = (check: () => boolean) =>
  Effect.gen(function* () {
    while (!check()) yield* Effect.sleep("20 millis")
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(new Error("condition not met")),
    }),
  )

const script = (directory: string, name: string, lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const file = path.join(directory, name)
    yield* Effect.promise(() => fs.writeFile(file, `#!/bin/sh\n${lines.join("\n")}\n`))
    yield* Effect.promise(() => fs.chmod(file, 0o755))
    return file
  })

describe.skipIf(process.platform === "win32")("Ripgrep limits", () => {
  fakeIt.live("stops at the result cap and reports truncation", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const pidFile = path.join(tmp.path, "rg.pid")
        rgCommand = yield* script(tmp.path, "rg-truncate.sh", [
          `echo $$ > '${pidFile}'`,
          "i=0",
          "while [ $i -lt 5 ]; do",
          '  echo "file$i.ts"',
          "  i=$((i+1))",
          "done",
          "exec sleep 30",
        ])
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const truncations: Ripgrep.Truncation[] = []
        const entries = yield* ripgrep.find({
          environment,
          cwd: tmp.path,
          pattern: "*",
          limit: 2,
          onTruncated: (truncation) => Effect.sync(() => truncations.push(truncation)),
        })
        expect(entries.map((entry) => entry.path)).toEqual([
          RelativePath.make("file0.ts"),
          RelativePath.make("file1.ts"),
        ])
        expect(truncations).toEqual([{ returned: 2, requested: 2, reason: "limit" }])
        yield* waitUntil(() => existsSync(pidFile))
        const pid = pidOf(pidFile)
        yield* waitUntil(() => !alive(pid))
      }),
    ),
  )

  fakeIt.live("kills the child process when the search is cancelled", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const pidFile = path.join(tmp.path, "rg.pid")
        rgCommand = yield* script(tmp.path, "rg-slow.sh", [`echo $$ > '${pidFile}'`, "exec sleep 30"])
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const controller = new AbortController()
        const fiber = yield* Effect.forkChild(
          ripgrep
            .find({
              environment,
              cwd: tmp.path,
              pattern: "*",
              limit: 10,
              signal: controller.signal,
            })
            .pipe(Effect.exit),
          { startImmediately: true },
        )
        yield* waitUntil(() => existsSync(pidFile))
        const pid = pidOf(pidFile)
        expect(alive(pid)).toBe(true)
        controller.abort()
        const exit = yield* Fiber.join(fiber)
        expect(Exit.isFailure(exit)).toBe(true)
        yield* waitUntil(() => !alive(pid))
      }),
    ),
  )

  fakeIt.live("times out a runaway search with a clear error", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const pidFile = path.join(tmp.path, "rg.pid")
        rgCommand = yield* script(tmp.path, "rg-hang.sh", [`echo $$ > '${pidFile}'`, "exec sleep 30"])
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const error = yield* ripgrep
          .find({
            environment,
            cwd: tmp.path,
            pattern: "*",
            limit: 10,
            timeout: "500 millis",
          })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(Ripgrep.TimeoutError)
        expect(error.message).toContain("Search timed out after")
        expect(error.message).toContain("more specific path or pattern")
        yield* waitUntil(() => existsSync(pidFile))
        const pid = pidOf(pidFile)
        yield* waitUntil(() => !alive(pid))
      }),
    ),
  )

  realIt.live("leaves a normal search unchanged", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Promise.all([
            Bun.write(path.join(tmp.path, "a.ts"), "needle\n"),
            Bun.write(path.join(tmp.path, "b.ts"), "other\n"),
          ]),
        )
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const truncations: Ripgrep.Truncation[] = []
        const entries = yield* ripgrep.find({
          environment,
          cwd: tmp.path,
          pattern: "*.ts",
          limit: 10,
          onTruncated: (truncation) => Effect.sync(() => truncations.push(truncation)),
        })
        expect(entries.map((entry) => entry.path).sort()).toEqual([
          RelativePath.make("a.ts"),
          RelativePath.make("b.ts"),
        ])
        expect(truncations).toEqual([])
        const matches = yield* ripgrep.grep({ environment, cwd: tmp.path, pattern: "needle", limit: 10 })
        expect(matches.map((match) => match.entry.path)).toEqual([RelativePath.make("a.ts")])
      }),
    ),
  )
})
