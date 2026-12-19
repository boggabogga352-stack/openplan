import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Config } from "@openplan/core/config"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Environment } from "@openplan/core/environment/index"
import { FileAccess } from "@openplan/core/file-access"
import { Flag } from "@openplan/core/flag"
import { Location } from "@openplan/core/location"
import { Permission } from "@openplan/core/permission"
import { Ripgrep } from "@openplan/core/ripgrep"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { MultiSearchTool } from "@openplan/core/tool/plugin/multi-search"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity } from "./lib/tool"

const sessionID = Session.ID.make("ses_multi_search_tool_test")

const multiSearchNode = makeLocationNode({
  name: "test/multi-search-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(MultiSearchTool.Plugin)),
  deps: [
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Location.node,
    Permission.node,
    Ripgrep.node,
    Tool.node,
  ],
})

const withMultiSearch = <A, E, R>(
  directory: string,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
  assertions?: Permission.AssertInput[],
  assertOverride?: (input: Permission.AssertInput) => Effect.Effect<void, Permission.Error>,
) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, multiSearchNode]), [
        Config.node.replace(Config.testLayer()),
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
        Permission.node.replace(
          permissionLayer({
            assert: (input) =>
              assertOverride
                ? assertOverride(input)
                : Effect.sync(() => {
                    assertions?.push(input)
                  }),
          }),
        ),
      ]),
    ),
  )

const call = (items: ReadonlyArray<unknown>, id = "call-multi-search") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "multi_search", input: { items } },
})

type BatchOutput = {
  readonly items: ReadonlyArray<{
    readonly index: number
    readonly ok: boolean
    readonly output?: string
    readonly error?: string
  }>
  readonly succeeded: number
  readonly failed: number
}

const text = (result: { content?: ReadonlyArray<Tool.Content> }) =>
  result.content?.map((part) => (part.type === "text" ? part.text : "")).join("\n") ?? ""

const writeTree = (root: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(root, "sub"), { recursive: true })
    await Promise.all(
      [
        ["a.ts", "alpha"],
        ["b.md", "alpha beta"],
        ["sub/c.ts", "gamma"],
      ].map(([file, content]) => fs.writeFile(path.join(root, file!), content!)),
    )
  })

describe("MultiSearchTool", () => {
  it.live("runs a glob and a grep item in one batch", () =>
    withTempDir((tmp) => {
      const assertions: Permission.AssertInput[] = []
      return writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(
                  registry,
                  call([
                    { type: "glob", pattern: "**/*.ts" },
                    { type: "grep", pattern: "alpha" },
                  ]),
                )
                expect(result.status).toBe("completed")
                const output = result.output as BatchOutput
                expect(output.succeeded).toBe(2)
                expect(output.failed).toBe(0)
                expect(output.items.map((item) => item.ok)).toEqual([true, true])

                const globLines = output.items[0]!.output!.split("\n")
                expect(globLines[0]).toBe("Found 2 files")
                expect(globLines.slice(1).sort()).toEqual(["a.ts", path.join("sub", "c.ts")].sort())

                const grepLines = output.items[1]!.output!.split("\n")
                expect(grepLines[0]).toBe("Found 2 matches")
                expect(grepLines).toContain("a.ts:")
                expect(grepLines).toContain("  Line 1: alpha")
                expect(grepLines).toContain("b.md:")
                expect(grepLines).toContain("  Line 1: alpha beta")

                expect(result.metadata).toEqual({ succeeded: 2, failed: 0 })
                expect(text(result).split("\n")[0]).toBe("multi_search: 2 succeeded, 0 failed.")
              }),
            assertions,
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            expect(assertions.map((input) => input.action).sort()).toEqual(["glob", "grep"])
            expect(
              assertions
                .map((input) => input.resources)
                .flat()
                .sort(),
            ).toEqual(["**/*.ts", "alpha"])
          }),
        ),
      )
    }),
  )

  it.live("keeps an empty glob and an empty grep successful inside a mixed batch", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call([
                  { type: "glob", pattern: "*.md" },
                  { type: "grep", pattern: "gamma" },
                  { type: "glob", pattern: "*.rs" },
                  { type: "grep", pattern: "no-such-token" },
                ]),
              )
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.succeeded).toBe(4)
              expect(output.failed).toBe(0)
              expect(output.items.map((item) => item.ok)).toEqual([true, true, true, true])
              expect(output.items[0]!.output).toBe(`Found 1 files\nb.md`)
              expect(output.items[1]!.output).toBe(`Found 1 matches\n${path.join("sub", "c.ts")}:\n  Line 1: gamma`)
              expect(output.items[2]!.output).toBe("No files found")
              expect(output.items[3]!.output).toBe("No matches found")
              expect(result.metadata).toEqual({ succeeded: 4, failed: 0 })
            }),
          ),
        ),
      ),
    ),
  )

  it.live("applies include to grep and rejects it on a glob item", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call([
                  { type: "grep", pattern: "alpha", include: "*.md" },
                  { type: "grep", pattern: "gamma", path: "sub" },
                  { type: "glob", pattern: "**/*.ts", path: "sub" },
                  { type: "glob", pattern: "**/*.ts", include: "*.md" },
                ]),
              )
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.succeeded).toBe(3)
              expect(output.failed).toBe(1)

              const filtered = output.items[0]!.output!.split("\n")
              expect(filtered[0]).toBe("Found 1 matches")
              expect(filtered).toContain("b.md:")
              expect(output.items[0]!.output).not.toContain("a.ts")

              expect(output.items[1]!.output).toBe(`Found 1 matches\n${path.join("sub", "c.ts")}:\n  Line 1: gamma`)

              const narrowed = output.items[2]!.output!.split("\n")
              expect(narrowed).toEqual(["Found 1 files", path.join("sub", "c.ts")])

              expect(output.items[3]!.ok).toBe(false)
              expect(output.items[3]!.output).toBeUndefined()
              expect(output.items[3]!.error).toBe(
                'include applies only to type: "grep"; for a glob item fold the filter into pattern instead (for example, "**/*.md").',
              )
            }),
          ),
        ),
      ),
    ),
  )

  it.live("isolates an item with an invalid regex from the successful ones", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call([
                  { type: "grep", pattern: "(" },
                  { type: "grep", pattern: "alpha" },
                  { type: "glob", pattern: "*.md" },
                ]),
              )
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.succeeded).toBe(2)
              expect(output.failed).toBe(1)
              expect(output.items.map((item) => item.ok)).toEqual([false, true, true])
              expect(output.items[0]!.error).toStartWith("Invalid regex pattern:")
              expect(output.items[0]!.error).toContain("unclosed group")
              expect(output.items[0]!.output).toBeUndefined()
              expect(output.items[1]!.output).toStartWith("Found 2 matches")
              expect(output.items[2]!.output).toBe(`Found 1 files\nb.md`)
              expect(text(result).split("\n")[0]).toBe("multi_search: 2 succeeded, 1 failed.")
              expect(text(result)).toContain("- [0] failed: Invalid regex pattern:")
            }),
          ),
        ),
      ),
    ),
  )

  it.live("names both caps when the per-item line budget truncates the render", () =>
    withTempDir((tmp) =>
      Effect.promise(() =>
        Promise.all(
          Array.from({ length: 100 }, (_, index) =>
            fs.writeFile(path.join(tmp.path, `f${String(index).padStart(3, "0")}.txt`), "alpha"),
          ),
        ),
      ).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(registry, call([{ type: "grep", pattern: "alpha" }]))
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.items[0]!.ok).toBe(true)
              const lines = output.items[0]!.output!.split("\n")
              expect(lines[0]).toBe("Found 100 matches")
              expect(lines).toHaveLength(201)
              expect(lines[200]).toBe(
                "… truncated: showing the first 200 of 300 lines; per-item render cap is 200 lines and the search returns at most 100 results. Narrow the path or pattern to see more.",
              )
              expect(output.items[0]!.output).not.toContain("(Results are truncated:")
            }),
          ),
        ),
      ),
    ),
  )

  it.live("marks a search-limit cut even when every rendered line fits", () =>
    withTempDir((tmp) =>
      Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "many.txt"),
          Array.from({ length: 101 }, () => "alpha").join("\n"),
        ),
      ).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(registry, call([{ type: "grep", pattern: "alpha" }]))
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.items[0]!.ok).toBe(true)
              const lines = output.items[0]!.output!.split("\n")
              expect(lines[0]).toBe("Found 100 matches")
              const marks = lines.filter((line) => line.startsWith("… truncated:"))
              expect(marks).toHaveLength(1)
              expect(marks[0]).toMatch(
                /^… truncated: showing all \d+ lines from the first 100 search results; per-item render cap is 200 lines and the search returns at most 100 results\. Narrow the path or pattern to see more\.$/,
              )
              expect(marks[0]).not.toContain("showing the first 200")
            }),
          ),
        ),
      ),
    ),
  )

  it.live("rejects an empty batch instead of succeeding with no work", () =>
    withTempDir((tmp) =>
      withMultiSearch(tmp.path, (registry) => executeTool(registry, call([]))).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            expect(result).toEqual({
              status: "error",
              error: {
                type: "tool.execution",
                message: "Empty batch: provide at least one search item in `items` (for example, a glob or grep).",
              },
            })
          }),
        ),
      ),
    ),
  )

  it.live("reports a permission denial with the same wording as grep", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(
                  registry,
                  call([
                    { type: "grep", pattern: "alpha" },
                    { type: "glob", pattern: "*.md" },
                  ]),
                )
                expect(result.status).toBe("completed")
                const output = result.output as BatchOutput
                expect(output.succeeded).toBe(0)
                expect(output.failed).toBe(2)
                expect(output.items[0]!.error).toBe("Permission denied: grep")
                expect(output.items[1]!.error).toBe("Permission denied: glob")
              }),
            undefined,
            (input) =>
              Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              ),
          ),
        ),
      ),
    ),
  )

  it.live("keeps a missing search root isolated to its own item", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call([
                  { type: "glob", path: "missing", pattern: "*" },
                  { type: "grep", path: "missing", pattern: "alpha" },
                  { type: "grep", pattern: "alpha" },
                ]),
              )
              expect(result.status).toBe("completed")
              const output = result.output as BatchOutput
              expect(output.succeeded).toBe(1)
              expect(output.failed).toBe(2)
              expect(output.items[0]!.error).toBe("Search path does not exist: missing")
              expect(output.items[1]!.error).toBe("Search path does not exist: missing")
              expect(output.items[2]!.ok).toBe(true)
            }),
          ),
        ),
      ),
    ),
  )

  it.live("rejects a batch of 65 items before running anything", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            executeTool(registry, call(Array.from({ length: 65 }, () => ({ type: "glob", pattern: "*.ts" })))),
          ),
        ),
        Effect.tap((result) =>
          Effect.sync(() => {
            expect(result).toEqual({
              status: "error",
              error: {
                type: "tool.execution",
                message: "Too many items: 65. Split the batch into groups of at most 64.",
              },
            })
          }),
        ),
      ),
    ),
  )

  it.live("registers multi_search and accepts both search literals", () =>
    withTempDir((tmp) =>
      writeTree(tmp.path).pipe(
        Effect.andThen(
          withMultiSearch(tmp.path, (registry) =>
            Effect.gen(function* () {
              const definition = (yield* toolDefinitions(registry)).find((entry) => entry.name === "multi_search")
              expect(definition).toBeDefined()
              expect(definition!.inputSchema).toMatchObject({
                properties: {
                  items: {
                    items: { properties: { type: { enum: ["glob", "grep"] } } },
                  },
                },
              })
              const decode = Schema.decodeUnknownSync(MultiSearchTool.Input)
              expect(
                decode({
                  items: [
                    { type: "glob", pattern: "*.ts" },
                    { type: "grep", pattern: "alpha", include: "*.md" },
                  ],
                }).items.map((item) => item.type),
              ).toEqual(["glob", "grep"])
              expect(() => decode({ items: [{ type: "fuzzy", pattern: "alpha" }] })).toThrow()
            }),
          ),
        ),
      ),
    ),
  )
})
