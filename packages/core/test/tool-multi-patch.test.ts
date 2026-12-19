import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Config } from "@openplan/core/config"
import { Environment } from "@openplan/core/environment/index"
import { FileAccess } from "@openplan/core/file-access"
import { FileMutation } from "@openplan/core/file-mutation"
import { Flag } from "@openplan/core/flag"
import { Formatter } from "@openplan/core/formatter"
import { Location } from "@openplan/core/location"
import { Permission } from "@openplan/core/permission"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { MultiPatchTool } from "@openplan/core/tool/plugin/multi-patch"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity } from "./lib/tool"

const multiPatchToolNode = makeLocationNode({
  name: "test/multi-patch-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(MultiPatchTool.Plugin)),
  deps: [
    Tool.node,
    FileAccess.node,
    FileMutation.node,
    Environment.node,
    Formatter.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const sessionID = Session.ID.make("ses_multi_patch_tool_test")

const makeMultiPatchFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    writes: string[]
    deny?: (input: Permission.AssertInput) => boolean
    failWrite?: (target: string) => boolean
    formatFile: (target: string) => Effect.Effect<boolean>
  } = {
    assertions: [],
    writes: [],
    formatFile: () => Effect.succeed(false),
  }

  const permission = permissionLayer({
    assert: (input) =>
      Effect.sync(() => fixture.assertions.push(input)).pipe(
        Effect.andThen(
          fixture.deny?.(input) === true
            ? Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              )
            : Effect.void,
        ),
      ),
  })

  const formatter = Layer.mock(Formatter.Service, {
    file: (target) => fixture.formatFile(target.absolute),
  })

  return Object.assign(fixture, { permission, formatter })
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeMultiPatchFixture>,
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
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, multiPatchToolNode]), [
        Environment.node.replace(
          transformEnvironmentFiles((files) => ({
            write: (target, content) =>
              Effect.sync(() => fixture.writes.push(target)).pipe(
                Effect.andThen(
                  fixture.failWrite?.(target) === true
                    ? Effect.fail(new Environment.Failed({ path: target, cause: new Error("forced write failure") }))
                    : files.write(target, content),
                ),
              ),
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

type Item = typeof MultiPatchTool.Input.Type["items"][number]

const call = (items: ReadonlyArray<Item>, id = "call-multi-patch") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "multi_patch", input: { items } },
})

const document = (...lines: ReadonlyArray<string>) =>
  `*** Begin Patch\n${lines.join("\n")}\n*** End Patch`

const writeFiles = (directory: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([name, content]) => {
        await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true })
        await fs.writeFile(path.join(directory, name), content)
      }),
    ),
  )

const readFile = (directory: string, name: string) =>
  Effect.promise(() => fs.readFile(path.join(directory, name), "utf8"))

const exists = (target: string) =>
  Effect.promise(() => fs.stat(target).then(() => true, () => false))

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

describe("MultiPatchTool", () => {
  it.live("applies two independent patches to two files and persists both to disk", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return writeFiles(tmp.path, { "alpha.txt": "alpha one\n", "beta.txt": "beta two\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              expect((yield* toolDefinitions(registry)).map((definition) => definition.name)).toEqual([
                "multi_patch",
                "execute",
              ])
              const settled = yield* executeTool(
                registry,
                call([
                  {
                    patch: document("*** Update File: alpha.txt", "@@", "-alpha one", "+alpha ONE"),
                  },
                  {
                    patch: document("*** Update File: beta.txt", "@@", "-beta two", "+beta TWO"),
                  },
                ]),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toEqual({
                items: [
                  { index: 0, ok: true, output: "Success. Updated the following files:\nM alpha.txt" },
                  { index: 1, ok: true, output: "Success. Updated the following files:\nM beta.txt" },
                ],
                succeeded: 2,
                failed: 0,
              })
              expect(settled.content).toEqual([
                {
                  type: "text",
                  text: [
                    "multi_patch: 2 succeeded, 0 failed.",
                    "- [0] ok: Success. Updated the following files:",
                    "M alpha.txt",
                    "- [1] ok: Success. Updated the following files:",
                    "M beta.txt",
                  ].join("\n"),
                },
              ])
              expect(yield* readFile(tmp.path, "alpha.txt")).toBe("alpha ONE\n")
              expect(yield* readFile(tmp.path, "beta.txt")).toBe("beta TWO\n")
              expect(fixture.writes.map((file) => path.relative(tmp.path, file)).sort()).toEqual([
                "alpha.txt",
                "beta.txt",
              ])
              expect(fixture.assertions.map((input) => input.action)).toEqual(["edit", "edit"])
            }),
          ),
        ),
      )
    }),
  )

  it.live("fails a malformed patch document alone while its sibling applies", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return writeFiles(tmp.path, { "sibling.txt": "sibling here\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call([
                  { patch: document("*** Bogus") },
                  { patch: document("*** Update File: sibling.txt", "@@", "-sibling here", "+SIBLING here") },
                ]),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toEqual({
                items: [
                  {
                    index: 0,
                    ok: false,
                    error:
                      "patch verification failed: Invalid hunk at line 2: '*** Bogus' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'",
                  },
                  {
                    index: 1,
                    ok: true,
                    output: "Success. Updated the following files:\nM sibling.txt",
                  },
                ],
                succeeded: 1,
                failed: 1,
              })
              expect(yield* readFile(tmp.path, "sibling.txt")).toBe("SIBLING here\n")
              expect(fixture.writes.map((file) => path.relative(tmp.path, file))).toEqual(["sibling.txt"])
              expect(fixture.assertions).toHaveLength(1)
            }),
          ),
        ),
      )
    }),
  )

  it.live("fails only the item whose hunk does not match its context", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return writeFiles(tmp.path, { "target.txt": "line one\nline two\n", "sibling.txt": "keep\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call([
                  {
                    patch: document("*** Update File: target.txt", "@@", "-line three", "+line THREE"),
                  },
                  { patch: document("*** Update File: sibling.txt", "@@", "-keep", "+KEPT") },
                ]),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toEqual({
                items: [
                  {
                    index: 0,
                    ok: false,
                    error: "patch verification failed: Failed to find expected lines in target.txt:\nline three",
                  },
                  {
                    index: 1,
                    ok: true,
                    output: "Success. Updated the following files:\nM sibling.txt",
                  },
                ],
                succeeded: 1,
                failed: 1,
              })
              expect(yield* readFile(tmp.path, "target.txt")).toBe("line one\nline two\n")
              expect(yield* readFile(tmp.path, "sibling.txt")).toBe("KEPT\n")
              expect(fixture.writes.map((file) => path.relative(tmp.path, file))).toEqual(["sibling.txt"])
            }),
          ),
        ),
      )
    }),
  )

  it.live("applies two patches to the same file in submission order against the evolving content", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return writeFiles(tmp.path, { "sequence.txt": "start\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call([
                  { patch: document("*** Update File: sequence.txt", "@@", "-start", "+middle") },
                  // "middle" only exists after item 0 has been written.
                  { patch: document("*** Update File: sequence.txt", "@@", "-middle", "+done") },
                ]),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toEqual({
                items: [
                  { index: 0, ok: true, output: "Success. Updated the following files:\nM sequence.txt" },
                  { index: 1, ok: true, output: "Success. Updated the following files:\nM sequence.txt" },
                ],
                succeeded: 2,
                failed: 0,
              })
              expect(yield* readFile(tmp.path, "sequence.txt")).toBe("done\n")
              expect(fixture.writes).toHaveLength(2)
              expect(fixture.assertions.map((input) => input.resources)).toEqual([["sequence.txt"], ["sequence.txt"]])
            }),
          ),
        ),
      )
    }),
  )

  it.live("serializes equivalent path spellings so a.txt and ./a.txt apply in submission order", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return writeFiles(tmp.path, { "a.txt": "start\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call([
                  { patch: document("*** Update File: a.txt", "@@", "-start", "+middle") },
                  // A different spelling of the same file: it must wait for item 0, because "middle" only exists
                  // after item 0 has been written.
                  { patch: document("*** Update File: ./a.txt", "@@", "-middle", "+done") },
                ]),
              )
              expect(settled.status).toBe("completed")
              if (settled.status !== "completed") return
              expect(settled.output).toEqual({
                items: [
                  { index: 0, ok: true, output: "Success. Updated the following files:\nM a.txt" },
                  { index: 1, ok: true, output: "Success. Updated the following files:\nM a.txt" },
                ],
                succeeded: 2,
                failed: 0,
              })
              expect(yield* readFile(tmp.path, "a.txt")).toBe("done\n")
              expect(fixture.writes).toHaveLength(2)
            }),
          ),
        ),
      )
    }),
  )

  it.live("rejects an empty batch instead of succeeding with no work", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      return withTool(tmp.path, fixture, (registry) => executeTool(registry, call([]))).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled).toEqual({
              status: "error",
              error: {
                type: "tool.execution",
                message: "Empty batch: provide at least one patch item in `items`.",
              },
            })
            expect(fixture.writes).toEqual([])
            expect(fixture.assertions).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("rejects a 65-item batch before resolving, approving, or writing anything", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      const items = Array.from({ length: 65 }, (_, index) => ({
        patch: document(`*** Add File: file-${index}.txt`, `+${index}`),
      }))
      return withTool(tmp.path, fixture, (registry) => executeTool(registry, call(items))).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled).toMatchObject({
              status: "error",
              error: { message: "Too many items: 65. Split the batch into groups of at most 64." },
            })
            expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([])
            expect(fixture.writes).toEqual([])
            expect(fixture.assertions).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("fails the permission-denied item alone and leaves the denied file untouched", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      fixture.deny = (input) => input.action === "edit" && input.resources.includes("denied.txt")
      return withTool(tmp.path, fixture, (registry) =>
        executeTool(
          registry,
          call([
            { patch: document("*** Add File: denied.txt", "+blocked") },
            { patch: document("*** Add File: allowed.txt", "+permitted") },
          ]),
        ),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            if (settled.status !== "completed") return
            expect(settled.output).toMatchObject({
              succeeded: 1,
              failed: 1,
              items: [
                { index: 0, ok: false },
                {
                  index: 1,
                  ok: true,
                  output: "Success. Updated the following files:\nA allowed.txt",
                },
              ],
            })
            // The item names the denial instead of collapsing to a generic wrapper, because a batch has no later
            // settlement pass that could recover the policy reason.
            expect(settled.output?.items[0]?.error).toBe("Permission denied: edit")
            expect(settled.output?.items[0]?.error).not.toBe("Unable to apply patch")
            // Both items are disjoint, so they approve in either order.
            expect(fixture.assertions.flatMap((input) => input.resources).sort()).toEqual([
              "allowed.txt",
              "denied.txt",
            ])
            expect(yield* exists(path.join(tmp.path, "denied.txt"))).toBe(false)
            expect(yield* readFile(tmp.path, "allowed.txt")).toBe("permitted\n")
            expect(fixture.writes.map((file) => path.relative(tmp.path, file))).toEqual(["allowed.txt"])
          }),
        ),
      )
    }),
  )

  it.live("leaves a partially applied item on disk when a later file in it cannot be written", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiPatchFixture()
      fixture.failWrite = (target) => path.basename(target) === "blocked.txt"
      return writeFiles(tmp.path, { "existing.txt": "before\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(
              registry,
              call([
                {
                  patch: document(
                    "*** Update File: existing.txt",
                    "@@",
                    "-before",
                    "+after",
                    "*** Add File: nested/blocked.txt",
                    "+blocked content",
                    "*** Add File: tail.txt",
                    "+tail content",
                  ),
                },
                { patch: document("*** Add File: sibling.txt", "+sibling content") },
              ]),
            ),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            if (settled.status !== "completed") return
            expect(settled.output).toEqual({
              items: [
                {
                  index: 0,
                  ok: false,
                  error:
                    "Failed to write nested/blocked.txt: forced write failure. Completed before failure: existing.txt",
                },
                {
                  index: 1,
                  ok: true,
                  output: "Success. Updated the following files:\nA sibling.txt",
                },
              ],
              succeeded: 1,
              failed: 1,
            })
            // The item is not transactional: the file written before the failure stays written,
            // the failing file and everything after it in the same patch document are untouched.
            expect(yield* readFile(tmp.path, "existing.txt")).toBe("after\n")
            expect(yield* exists(path.join(tmp.path, "nested", "blocked.txt"))).toBe(false)
            expect(yield* exists(path.join(tmp.path, "tail.txt"))).toBe(false)
            // The independent sibling item still ran to completion.
            expect(yield* readFile(tmp.path, "sibling.txt")).toBe("sibling content\n")
            expect(fixture.writes.map((file) => path.relative(tmp.path, file)).sort()).toEqual([
              "existing.txt",
              "nested/blocked.txt",
              "sibling.txt",
            ])
          }),
        ),
      )
    }),
  )
})