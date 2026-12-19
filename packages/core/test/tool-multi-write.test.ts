import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Config } from "@openplan/core/config"
import { Flag } from "@openplan/core/flag"
import { Formatter } from "@openplan/core/formatter"
import { FileMutation } from "@openplan/core/file-mutation"
import { FileWrite } from "@openplan/core/file-write"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Environment } from "@openplan/core/environment/index"
import { Location } from "@openplan/core/location"
import { FileAccess } from "@openplan/core/file-access"
import { Permission } from "@openplan/core/permission"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { MultiWriteTool } from "@openplan/core/tool/plugin/multi-write"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolDefinitions } from "./lib/tool"

const multiWriteToolNode = makeLocationNode({
  name: "test/multi-write-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(MultiWriteTool.Plugin)),
  deps: [Tool.node, FileWrite.node, Config.node, Flag.node],
})

const sessionID = Session.ID.make("ses_multi_write_tool_test")

const makeMultiWriteFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    writes: string[]
    deny?: (input: Permission.AssertInput) => boolean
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
  fixture: ReturnType<typeof makeMultiWriteFixture>,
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
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, multiWriteToolNode]), [
        Environment.node.replace(
          transformEnvironmentFiles((files) => ({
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

const call = (input: typeof MultiWriteTool.Input.Type, id = "call-multi-write") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "multi_write", input },
})

const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))
const stat = (file: string) => Effect.promise(() => fs.stat(file))
const exists = (file: string) =>
  Effect.promise(() => fs.stat(file).then(() => true, () => false))

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

describe("MultiWriteTool", () => {
  it.live("writes three files with exact content and reports each item in submission order", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      const items = [
        { path: "first.txt", content: "alpha" },
        { path: "second.txt", content: "beta\n" },
        { path: "third.txt", content: "gamma" },
      ]
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          expect((yield* toolDefinitions(registry)).map((definition) => definition.name)).toEqual([
            "multi_write",
            "execute",
          ])

          const settled = yield* executeTool(registry, call({ items }))

          expect(settled.status).toBe("completed")
          expect(settled.output).toEqual({
            items: [
              { index: 0, ok: true, output: "Created file successfully: first.txt" },
              { index: 1, ok: true, output: "Created file successfully: second.txt" },
              { index: 2, ok: true, output: "Created file successfully: third.txt" },
            ],
            succeeded: 3,
            failed: 0,
          })
          expect(settled.content).toEqual([
            {
              type: "text",
              text: [
                "multi_write: 3 succeeded, 0 failed.",
                "- [0] ok: Created file successfully: first.txt",
                "- [1] ok: Created file successfully: second.txt",
                "- [2] ok: Created file successfully: third.txt",
              ].join("\n"),
            },
          ])

          expect(yield* read(path.join(tmp.path, "first.txt"))).toBe("alpha")
          expect(yield* read(path.join(tmp.path, "second.txt"))).toBe("beta\n")
          expect(yield* read(path.join(tmp.path, "third.txt"))).toBe("gamma")
          expect(fixture.writes.map((file) => path.relative(tmp.path, file)).sort()).toEqual([
            "first.txt",
            "second.txt",
            "third.txt",
          ])
          expect(fixture.assertions.map((input) => input.action)).toEqual(["edit", "edit", "edit"])
        }),
      )
    }),
  )

  it.live("overwrites an existing file and distinguishes wrote from created", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      return Effect.promise(() => fs.writeFile(path.join(tmp.path, "existing.txt"), "before")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(
              registry,
              call({
                items: [
                  { path: "existing.txt", content: "after" },
                  { path: "brand-new.txt", content: "fresh" },
                ],
              }),
            ),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [
                { index: 0, ok: true, output: "Wrote file successfully: existing.txt" },
                { index: 1, ok: true, output: "Created file successfully: brand-new.txt" },
              ],
              succeeded: 2,
              failed: 0,
            })
            expect(yield* read(path.join(tmp.path, "existing.txt"))).toBe("after")
            expect(yield* read(path.join(tmp.path, "brand-new.txt"))).toBe("fresh")
          }),
        ),
      )
    }),
  )

  it.live("fails only the item whose parent is an existing file", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      return Effect.promise(() => fs.writeFile(path.join(tmp.path, "occupied"), "not a directory")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(
              registry,
              call({
                items: [
                  { path: "before.txt", content: "one" },
                  { path: "occupied/child.txt", content: "two" },
                  { path: "after.txt", content: "three" },
                ],
              }),
            ),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            expect(settled.output).toMatchObject({
              succeeded: 2,
              failed: 1,
              items: [
                { index: 0, ok: true, output: "Created file successfully: before.txt" },
                { index: 1, ok: false, error: expect.stringMatching(/^Unable to write occupied\/child\.txt: .+$/) },
                { index: 2, ok: true, output: "Created file successfully: after.txt" },
              ],
            })
            expect(yield* read(path.join(tmp.path, "before.txt"))).toBe("one")
            expect(yield* read(path.join(tmp.path, "after.txt"))).toBe("three")
            expect(yield* exists(path.join(tmp.path, "occupied", "child.txt"))).toBe(false)
            expect(yield* read(path.join(tmp.path, "occupied"))).toBe("not a directory")
          }),
        ),
      )
    }),
  )

  it.live("creates missing parent directories for a nested item", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      return withTool(tmp.path, fixture, (registry) =>
        executeTool(registry, call({ items: [{ path: "a/b/c.txt", content: "deep" }] })),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [{ index: 0, ok: true, output: "Created file successfully: a/b/c.txt" }],
              succeeded: 1,
              failed: 0,
            })
            expect(yield* read(path.join(tmp.path, "a", "b", "c.txt"))).toBe("deep")
          }),
        ),
      )
    }),
  )

  it.live("rejects a 65-item batch before writing anything", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      const items = Array.from({ length: 65 }, (_, index) => ({
        path: `file-${index}.txt`,
        content: String(index),
      }))
      return withTool(tmp.path, fixture, (registry) => executeTool(registry, call({ items }))).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toContain("64")
            expect(settled.error?.message).toContain("65")
            expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([])
            expect(fixture.writes).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("rejects an empty batch instead of returning a no-op success", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      return withTool(tmp.path, fixture, (registry) => executeTool(registry, call({ items: [] }))).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toContain("at least one item")
            expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([])
            expect(fixture.writes).toEqual([])
          }),
        ),
      )
    }),
  )

  it.live("writes an empty file for empty content", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      return withTool(tmp.path, fixture, (registry) =>
        executeTool(registry, call({ items: [{ path: "empty.txt", content: "" }] })),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            expect(settled.output).toEqual({
              items: [{ index: 0, ok: true, output: "Created file successfully: empty.txt" }],
              succeeded: 1,
              failed: 0,
            })
            expect((yield* stat(path.join(tmp.path, "empty.txt"))).size).toBe(0)
          }),
        ),
      )
    }),
  )

  it.live("fails the denied item alone without affecting the other write", () =>
    withTempDir((tmp) => {
      const fixture = makeMultiWriteFixture()
      fixture.deny = (input) => input.action === "edit" && input.resources.includes("denied.txt")
      return withTool(tmp.path, fixture, (registry) =>
        executeTool(
          registry,
          call({
            items: [
              { path: "denied.txt", content: "blocked" },
              { path: "allowed.txt", content: "permitted" },
            ],
          }),
        ),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled.status).toBe("completed")
            expect(settled.output).toMatchObject({
              succeeded: 1,
              failed: 1,
              items: [
                { index: 0, ok: false, error: expect.stringContaining("Permission denied") },
                { index: 1, ok: true, output: "Created file successfully: allowed.txt" },
              ],
            })
            const denied = settled.output?.items[0]
            expect(denied?.error).toContain("Permission denied: edit")
            expect(denied?.error).not.toContain("Unable to write")
            expect(fixture.assertions.filter((input) => input.action === "edit").map((input) => input.resources)).toEqual(
              expect.arrayContaining([["denied.txt"], ["allowed.txt"]]),
            )
            expect(yield* exists(path.join(tmp.path, "denied.txt"))).toBe(false)
            expect(yield* read(path.join(tmp.path, "allowed.txt"))).toBe("permitted")
            expect(fixture.writes.map((file) => path.relative(tmp.path, file))).toEqual(["allowed.txt"])
          }),
        ),
      )
    }),
  )
})