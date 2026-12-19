import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Config } from "@openplan/core/config"
import { Flag } from "@openplan/core/flag"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Environment } from "@openplan/core/environment/index"
import { FileAccess } from "@openplan/core/file-access"
import { Location } from "@openplan/core/location"
import { Permission } from "@openplan/core/permission"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { MultiReadTool } from "@openplan/core/tool/plugin/multi-read"
import { Batch } from "@openplan/core/tool/batch"
import { hostEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions } from "./lib/tool"

const multiReadToolNode = makeLocationNode({
  name: "test/multi-read-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(MultiReadTool.Plugin)),
  deps: [Tool.node, FileAccess.node, Permission.node, Flag.node],
})

const sessionID = Session.ID.make("ses_multi_read_tool_test")

const makeMultiReadFixture = () => {
  const assertions: Permission.AssertInput[] = []
  const denied = new Set<string>()
  const permission = permissionLayer({
    assert: (input) =>
      Effect.sync(() => assertions.push(input)).pipe(
        Effect.andThen(
          input.action === "read" && input.resources.some((resource) => denied.has(resource))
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

  return { assertions, denied, permission }
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeMultiReadFixture>,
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
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, multiReadToolNode]), [
        Environment.node.replace(hostEnvironmentLayer),
        Location.node.replace(activeLocation),
        Permission.node.replace(fixture.permission),
        Config.node.replace(Config.testLayer()),
      ]),
    ),
  )
}

type Item = { path: string; offset?: number; limit?: number }

const call = (items: ReadonlyArray<Item>, id = "call-multi-read") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "multi_read", input: { items } },
})

const writeFiles = (root: string, files: Record<string, string>, directories: ReadonlyArray<string> = []) =>
  Effect.promise(async () => {
    for (const directory of directories) await fs.mkdir(path.join(root, directory), { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(root, name)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content)
    }
  })

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

describe("MultiReadTool", () => {
  it.live("reads a batch of three files into ordered, numbered output", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, {
        "a.txt": "alpha\nbeta\n",
        "nested/b.txt": "one\ntwo\nthree\n",
        "c.txt": "gamma\n",
      }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(registry, call([{ path: "a.txt" }, { path: "nested/b.txt" }, { path: "c.txt" }])),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [
                { index: 0, ok: true, output: "Read file a.txt, lines 1-2\n1: alpha\n2: beta" },
                { index: 1, ok: true, output: "Read file nested/b.txt, lines 1-3\n1: one\n2: two\n3: three" },
                { index: 2, ok: true, output: "Read file c.txt, lines 1-1\n1: gamma" },
              ],
              succeeded: 3,
              failed: 0,
            })
            expect(settled.metadata).toEqual({ succeeded: 3, failed: 0 })
            expect(settled.content?.[0]).toMatchObject({ type: "text" })
            expect((settled.content?.[0] as { text: string }).text.split("\n")[0]).toBe(
              "multi_read: 3 succeeded, 0 failed.",
            )
            expect(fixture.assertions.map((input) => input.resources)).toEqual([["a.txt"], ["nested/b.txt"], ["c.txt"]])
          }),
        ),
      )
    }),
  )

  it.live("keeps one failing item isolated while the rest of the batch succeeds", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, { "good.txt": "ok\n", "other.txt": "fine\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(
              registry,
              call([
                { path: "missing.txt" },
                { path: "good.txt" },
                { path: "zero.txt", limit: 0 },
                { path: "other.txt" },
              ]),
            ),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toMatchObject({ succeeded: 2, failed: 2 })
            expect(settled.output.items).toEqual([
              { index: 0, ok: false, error: "File not found: missing.txt" },
              { index: 1, ok: true, output: "Read file good.txt, lines 1-1\n1: ok" },
              { index: 2, ok: false, error: "Limit must be a positive integer: zero.txt" },
              { index: 3, ok: true, output: "Read file other.txt, lines 1-1\n1: fine" },
            ])
            expect(settled.metadata).toEqual({ succeeded: 2, failed: 2 })
            expect((settled.content?.[0] as { text: string }).text).toBe(
              [
                "multi_read: 2 succeeded, 2 failed.",
                "- [0] failed: File not found: missing.txt",
                "- [1] ok: Read file good.txt, lines 1-1\n1: ok",
                "- [2] failed: Limit must be a positive integer: zero.txt",
                "- [3] ok: Read file other.txt, lines 1-1\n1: fine",
              ].join("\n"),
            )
          }),
        ),
      )
    }),
  )

  it.live("rejects an empty batch instead of returning a no-op success", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, {}).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) => executeTool(registry, call([]))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toBe("No items: provide at least one item to read.")
            expect(fixture.assertions).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("reports a missing item with the specific not-found text", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, {}).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) => executeTool(registry, call([{ path: "missing.txt" }]))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [{ index: 0, ok: false, error: "File not found: missing.txt" }],
              succeeded: 0,
              failed: 1,
            })
            expect((settled.content?.[0] as { text: string }).text).toContain("- [0] failed: File not found: missing.txt")
          }),
        ),
      )
    }),
  )

  it.live("returns the file's tail when the offset is past the end of the file", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, { "tail.txt": "one\ntwo\nthree\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(registry, call([{ path: "tail.txt", offset: 10 }])),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [
                {
                  index: 0,
                  ok: true,
                  output:
                    "Read file tail.txt, lines 1-3 (offset 10 is past the end; the file has 3 lines)\n1: one\n2: two\n3: three",
                },
              ],
              succeeded: 1,
              failed: 0,
            })
          }),
        ),
      )
    }),
  )

  it.live("pages each item independently with offset and limit", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, { "pages.txt": "one\ntwo\nthree\nfour\nfive\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(
              registry,
              call([
                { path: "pages.txt", offset: 2, limit: 2 },
                { path: "pages.txt", offset: 4, limit: 5 },
              ]),
            ),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [
                {
                  index: 0,
                  ok: true,
                  output:
                    "Read file pages.txt, lines 2-3\n2: two\n3: three\n[Output truncated. Continue reading with offset: 4]",
                },
                { index: 1, ok: true, output: "Read file pages.txt, lines 4-5\n4: four\n5: five" },
              ],
              succeeded: 2,
              failed: 0,
            })
          }),
        ),
      )
    }),
  )

  it.live("returns a directory listing for a directory item", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return writeFiles(tmp.path, { "src/index.ts": "x\n", "src/z.ts": "y\n" }, ["src/assets"]).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) => executeTool(registry, call([{ path: "src" }]))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toMatchObject({ succeeded: 1, failed: 0 })
            expect(settled.output.items[0]).toEqual({
              index: 0,
              ok: true,
              output: ["Read directory src, entries 1-3", `assets${path.sep}`, "index.ts", "z.ts"].join("\n"),
            })
          }),
        ),
      )
    }),
  )

  it.live("rejects a batch larger than the 64-item limit before reading anything", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      const items = Array.from({ length: Batch.MAX_ITEMS + 1 }, (_, index) => ({ path: `file-${index}.txt` }))
      return writeFiles(tmp.path, { "file-0.txt": "x\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) => executeTool(registry, call(items))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(items).toHaveLength(65)
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toContain("Too many items: 65")
            expect(settled.error?.message).toContain(`at most ${Batch.MAX_ITEMS}`)
            expect(fixture.assertions).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("fails only the denied item when read permission is refused", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      fixture.denied.add("secret.txt")
      return writeFiles(tmp.path, { "secret.txt": "classified\n", "public.txt": "open\n" }).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(registry, call([{ path: "secret.txt" }, { path: "public.txt" }])),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [
                { index: 0, ok: false, error: "Permission denied: read" },
                { index: 1, ok: true, output: "Read file public.txt, lines 1-1\n1: open" },
              ],
              succeeded: 1,
              failed: 1,
            })
            expect(fixture.assertions.map((input) => input.resources)).toEqual([["secret.txt"], ["public.txt"]])
          }),
        ),
      )
    }),
  )

  it.live("registers multi_read with a description and a batch input schema", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiReadFixture()
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          const definitions = yield* toolDefinitions(registry)
          expect(definitions.map((definition) => definition.name)).toEqual(["multi_read", "execute"])
          const definition = definitions[0]!
          expect(definition.description.length).toBeGreaterThan(0)
          expect(definition.description).toContain("Reads multiple files or directories")
          expect(definition.inputSchema).toMatchObject({
            type: "object",
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    offset: expect.anything(),
                    limit: expect.anything(),
                  },
                  required: ["path"],
                },
              },
            },
            required: ["items"],
          })
          expect(definition.outputSchema).toMatchObject({
            type: "object",
            properties: {
              items: { type: "array" },
              succeeded: expect.anything(),
              failed: expect.anything(),
            },
            required: ["items", "succeeded", "failed"],
          })
        }),
      )
    }),
  )
})