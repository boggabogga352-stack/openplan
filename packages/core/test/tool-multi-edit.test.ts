import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Environment } from "@openplan/core/environment/index"
import { FileMutation } from "@openplan/core/file-mutation"
import { FileWrite } from "@openplan/core/file-write"
import { Config } from "@openplan/core/config"
import { Flag } from "@openplan/core/flag"
import { Formatter } from "@openplan/core/formatter"
import { Location } from "@openplan/core/location"
import { FileAccess } from "@openplan/core/file-access"
import { Permission } from "@openplan/core/permission"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { MultiEditTool } from "@openplan/core/tool/plugin/multi-edit"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions } from "./lib/tool"

const multiEditToolNode = makeLocationNode({
  name: "test/multi-edit-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(MultiEditTool.Plugin)),
  deps: [
    Tool.node,
    FileWrite.node,
    FileMutation.node,
    Environment.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const sessionID = Session.ID.make("ses_multi_edit_tool_test")
const makeMultiEditFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    writes: string[]
    reads: number
    readAllowed: boolean
    formatFile: (target: string) => Effect.Effect<boolean>
  } = {
    assertions: [],
    writes: [],
    reads: 0,
    readAllowed: true,
    formatFile: () => Effect.succeed(false),
  }

  const permission = permissionLayer({
    allows: (input) => Effect.succeed(input.action === "read" && fixture.readAllowed),
    assert: (input) => Effect.sync(() => fixture.assertions.push(input)),
  })

  const formatter = Layer.mock(Formatter.Service, {
    file: (target) => fixture.formatFile(target.absolute),
  })

  return Object.assign(fixture, { permission, formatter })
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeMultiEditFixture>,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    const registry = yield* Tool.Service
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, multiEditToolNode]), [
        Environment.node.replace(
          transformEnvironmentFiles((files) => ({
            read: (target, range) =>
              files.read(target, range).pipe(Effect.tap(() => Effect.sync(() => fixture.reads++))),
            write: (target, content) =>
              Effect.sync(() => fixture.writes.push(target)).pipe(Effect.andThen(files.write(target, content))),
          })),
        ),
        Location.node.replace(activeLocation),
        Formatter.node.replace(fixture.formatter),
        Permission.node.replace(fixture.permission),
        Config.node.replace(Config.testLayer()),
      ]),
    ),
  )
}

const call = (input: typeof MultiEditTool.Input.Type, id = "call-multi-edit") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "multi_edit", input },
})

const writeFiles = (directory: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(Object.entries(files).map(([name, content]) => fs.writeFile(path.join(directory, name), content))),
  )

const readFile = (directory: string, name: string) =>
  Effect.promise(() => fs.readFile(path.join(directory, name), "utf8"))

const items = (input: typeof MultiEditTool.Input.Type["items"]) => input

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

describe("MultiEditTool", () => {
  it.live("registers and applies two edits across two files, persisting both to disk", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "alpha.txt": "alpha one\n", "beta.txt": "beta two\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              expect(yield* toolDefinitions(registry)).toMatchObject([
                { name: "multi_edit", outputSchema: { type: "object" } },
                { name: "execute" },
              ])
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "alpha.txt", oldString: "one", newString: "ONE" },
                    { path: "beta.txt", oldString: "two", newString: "TWO" },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 2,
                failed: 0,
                items: [
                  { index: 0, ok: true, output: "Edited alpha.txt (1 replacement)" },
                  { index: 1, ok: true, output: "Edited beta.txt (1 replacement)" },
                ],
              })
              expect(settled.content).toEqual([
                {
                  type: "text",
                  text: [
                    "multi_edit: 2 succeeded, 0 failed.",
                    "- [0] ok: Edited alpha.txt (1 replacement)",
                    "- [1] ok: Edited beta.txt (1 replacement)",
                  ].join("\n"),
                },
              ])
              expect(yield* readFile(tmp.path, "alpha.txt")).toBe("alpha ONE\n")
              expect(yield* readFile(tmp.path, "beta.txt")).toBe("beta TWO\n")
              expect(fixture.writes).toHaveLength(2)
              expect(fixture.assertions.map((input) => input.action)).toEqual(["edit", "edit"])
              expect(fixture.assertions.flatMap((input) => input.resources).sort()).toEqual([
                "alpha.txt",
                "beta.txt",
              ])
            }),
          ),
        ),
      )
    }),
  )

  it.live("fails only the item whose oldString is absent while its sibling still applies", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "present.txt": "keep me\n", "sibling.txt": "sibling here\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "present.txt", oldString: "absent-marker", newString: "x" },
                    { path: "sibling.txt", oldString: "sibling", newString: "SIBLING" },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 1,
                failed: 1,
                items: [
                  {
                    index: 0,
                    ok: false,
                    error:
                      "Could not find oldString in present.txt. It must match exactly, including whitespace and indentation.",
                  },
                  { index: 1, ok: true, output: "Edited sibling.txt (1 replacement)" },
                ],
              })
              expect(settled.content).toEqual([
                {
                  type: "text",
                  text: [
                    "multi_edit: 1 succeeded, 1 failed.",
                    "- [0] failed: Could not find oldString in present.txt. It must match exactly, including whitespace and indentation.",
                    "- [1] ok: Edited sibling.txt (1 replacement)",
                  ].join("\n"),
                },
              ])
              expect(yield* readFile(tmp.path, "present.txt")).toBe("keep me\n")
              expect(yield* readFile(tmp.path, "sibling.txt")).toBe("SIBLING here\n")
              expect(fixture.writes).toHaveLength(1)
            }),
          ),
        ),
      )
    }),
  )

  it.live("rejects an ambiguous oldString unless that item sets replaceAll", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "ambiguous.txt": "dup dup\n", "all.txt": "dup dup dup\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "ambiguous.txt", oldString: "dup", newString: "x" },
                    { path: "all.txt", oldString: "dup", newString: "x", replaceAll: true },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 1,
                failed: 1,
                items: [
                  {
                    index: 0,
                    ok: false,
                    error:
                      "Found 2 matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.",
                  },
                  { index: 1, ok: true, output: "Edited all.txt (3 replacements)" },
                ],
              })
              expect(yield* readFile(tmp.path, "ambiguous.txt")).toBe("dup dup\n")
              expect(yield* readFile(tmp.path, "all.txt")).toBe("x x x\n")
              expect(fixture.writes).toEqual([yield* Effect.promise(() => fs.realpath(path.join(tmp.path, "all.txt")))])
            }),
          ),
        ),
      )
    }),
  )

  it.live("applies same-path items in submission order against the evolving file content", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "sequence.txt": "start\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "sequence.txt", oldString: "start", newString: "middle" },
                    // Only exists after item 0 has been committed.
                    { path: "sequence.txt", oldString: "middle", newString: "done" },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 2,
                failed: 0,
                items: [
                  { index: 0, ok: true, output: "Edited sequence.txt (1 replacement)" },
                  { index: 1, ok: true, output: "Edited sequence.txt (1 replacement)" },
                ],
              })
              expect(yield* readFile(tmp.path, "sequence.txt")).toBe("done\n")
              expect(fixture.writes).toHaveLength(2)
            }),
          ),
        ),
      )
    }),
  )

  it.live("isolates a failing middle item so the first and third still apply", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "one.txt": "one\n", "two.txt": "two\n", "three.txt": "three\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "one.txt", oldString: "one", newString: "ONE" },
                    { path: "two.txt", oldString: "not-in-two", newString: "x" },
                    { path: "three.txt", oldString: "three", newString: "THREE" },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 2,
                failed: 1,
                items: [
                  { index: 0, ok: true },
                  {
                    index: 1,
                    ok: false,
                    error: expect.stringContaining("Could not find oldString in two.txt"),
                  },
                  { index: 2, ok: true },
                ],
              })
              expect(yield* readFile(tmp.path, "one.txt")).toBe("ONE\n")
              expect(yield* readFile(tmp.path, "two.txt")).toBe("two\n")
              expect(yield* readFile(tmp.path, "three.txt")).toBe("THREE\n")
              expect(fixture.writes).toHaveLength(2)
            }),
          ),
        ),
      )
    }),
  )

  it.live("rejects a 65-item batch before reading or writing any file", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "big.txt": "target\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: Array.from({ length: 65 }, (_, index) => ({
                    path: "big.txt",
                    oldString: `missing-${index}`,
                    newString: `replacement-${index}`,
                  })),
                }),
              )
              expect(settled).toMatchObject({
                status: "error",
                error: {
                  message: "Too many items: 65. Split the batch into groups of at most 64.",
                },
              })
              expect(fixture.reads).toBe(0)
              expect(fixture.writes).toEqual([])
              expect(fixture.assertions).toEqual([])
              expect(yield* readFile(tmp.path, "big.txt")).toBe("target\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("reports an unchanged edit as a failed item, like the single edit tool", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiEditFixture()
      return writeFiles(tmp.path, { "identical.txt": "same\n", "quote.txt": "it’s here\n", "sibling.txt": "ok\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  items: items([
                    { path: "identical.txt", oldString: "same", newString: "same" },
                    // The typography tier matches the curly quote, and the replacement writes the same bytes back.
                    { path: "quote.txt", oldString: "it's here", newString: "it’s here" },
                    { path: "sibling.txt", oldString: "ok", newString: "OK" },
                  ]),
                }),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toMatchObject({
                succeeded: 1,
                failed: 2,
                items: [
                  {
                    index: 0,
                    ok: false,
                    error: "No changes to apply: oldString and newString are identical.",
                  },
                  {
                    index: 1,
                    ok: false,
                    error:
                      "No changes to apply: the edit leaves quote.txt unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.",
                  },
                  { index: 2, ok: true, output: "Edited sibling.txt (1 replacement)" },
                ],
              })
              expect(yield* readFile(tmp.path, "identical.txt")).toBe("same\n")
              expect(yield* readFile(tmp.path, "quote.txt")).toBe("it’s here\n")
              expect(yield* readFile(tmp.path, "sibling.txt")).toBe("OK\n")
              expect(fixture.writes).toEqual([yield* Effect.promise(() => fs.realpath(path.join(tmp.path, "sibling.txt")))])
            }),
          ),
        ),
      )
    }),
  )
})