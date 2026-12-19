import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { FileMutation } from "@openplan/core/file-mutation"
import { FileWrite } from "@openplan/core/file-write"
import { Flag } from "@openplan/core/flag"
import { Formatter } from "@openplan/core/formatter"
import { Ripgrep } from "@openplan/core/ripgrep"
import { Session } from "@openplan/core/session"
import { SessionInstructions } from "@openplan/core/session/instructions"
import { SubagentJob } from "@openplan/core/session/subagent-job"
import { Tool } from "@openplan/core/tool"
import { EditTool } from "@openplan/core/tool/plugin/edit"
import { MultiEditTool } from "@openplan/core/tool/plugin/multi-edit"
import { MultiPatchTool } from "@openplan/core/tool/plugin/multi-patch"
import { MultiReadTool } from "@openplan/core/tool/plugin/multi-read"
import { MultiSearchTool } from "@openplan/core/tool/plugin/multi-search"
import { MultiTaskTool } from "@openplan/core/tool/plugin/multi-task"
import { MultiWriteTool } from "@openplan/core/tool/plugin/multi-write"
import { ReadTool } from "@openplan/core/tool/plugin/read"
import { TeamTool } from "@openplan/core/tool/plugin/team"
import { WriteTool } from "@openplan/core/tool/plugin/write"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity } from "./lib/tool"
import { PluginTestLayer } from "./plugin/fixture"

/** The seven batch plugins, in the order `plugin/internal.ts` boots them and with their documented ids. */
const batchNames = ["multi_read", "multi_write", "multi_edit", "multi_search", "multi_patch", "multi_task", "team"]

const singleFileNames = ["read", "write", "edit"]

/**
 * The batch plugins only yield their service at registration; nothing runs until a call. Mocks keep this
 * contract test focused on registration, and `PluginTestLayer` supplies the real Tool registry.
 */
const makeLayer = (flags?: string) =>
  Layer.mergeAll(
    PluginTestLayer,
    Layer.mock(FileWrite.Service, {}),
    Layer.mock(FileMutation.Service, { withLock: () => (effect) => effect }),
    Layer.mock(Formatter.Service, {}),
    Layer.mock(Ripgrep.Service, {}),
    Layer.mock(SubagentJob.Service, {}),
    Layer.mock(SessionInstructions.Service, {}),
  ).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags)))

const registerBatch = Effect.gen(function* () {
  yield* registerToolPlugin(MultiReadTool.Plugin)
  yield* registerToolPlugin(MultiWriteTool.Plugin)
  yield* registerToolPlugin(MultiEditTool.Plugin)
  yield* registerToolPlugin(MultiSearchTool.Plugin)
  yield* registerToolPlugin(MultiPatchTool.Plugin)
  yield* registerToolPlugin(MultiTaskTool.Plugin)
  yield* registerToolPlugin(TeamTool.Plugin)
})

const registerAll = Effect.gen(function* () {
  yield* registerToolPlugin(ReadTool.Plugin)
  yield* registerToolPlugin(WriteTool.Plugin)
  yield* registerToolPlugin(EditTool.Plugin)
  yield* registerBatch
})

const sorted = (values: ReadonlyArray<string>) => [...values].sort()

const documentedPayloads: Record<string, ReadonlyArray<unknown>> = {
  multi_read: [{ items: [{ path: "src/index.ts", offset: 1, limit: 5 }] }],
  multi_write: [{ items: [{ path: "src/index.ts", content: "hello" }] }],
  multi_edit: [{ items: [{ path: "src/index.ts", oldString: "before", newString: "after", replaceAll: true }] }],
  multi_search: [
    { items: [{ type: "glob", pattern: "**/*.ts" }, { type: "grep", pattern: "TODO", path: "src", include: "*.ts" }] },
  ],
  multi_patch: [{ items: [{ patch: "*** Begin Patch\n*** Delete File: src/index.ts\n*** End Patch" }] }],
  multi_task: [{ items: [{ description: "Map the repo", prompt: "List the packages" }], concurrency: 2 }],
  team: [{ action: "create", members: [{ name: "alice", role: "researcher" }] }, { action: "status" }],
}

const documentedKeys: Record<string, ReadonlyArray<string>> = {
  multi_read: ["items", "path", "offset", "limit"],
  multi_write: ["items", "path", "content"],
  multi_edit: ["items", "path", "oldString", "newString", "replaceAll"],
  multi_search: ["items", "type", "pattern", "path", "include"],
  multi_patch: ["items", "patch"],
  multi_task: ["items", "description", "prompt", "agent", "concurrency"],
  team: ["action", "members", "name", "role", "agent", "task", "member", "text"],
}

const it = testEffect(makeLayer())
const fullCodeModeIt = testEffect(makeLayer("full_codemode"))

const unknownCall = (name: string, id: string) => ({
  sessionID: Session.ID.make("ses_batch_registration"),
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name, input: {} },
})

describe("batch tool registration", () => {
  it.effect("registers all seven batch plugins with exactly their documented definition names", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerBatch

      const definitions = yield* toolDefinitions(registry)
      expect(sorted(definitions.filter((item) => item.name !== "execute").map((item) => item.name))).toEqual(
        sorted(batchNames),
      )
      // `execute` is Code Mode's entry point, not a batch tool; it is the only extra definition.
      expect(definitions.filter((item) => item.name === "execute")).toHaveLength(1)

      const registered = yield* registry.list()
      expect(sorted(registered.map((item) => item.name))).toEqual(sorted(batchNames))
      // No namespace is declared, so each registration id is its bare name.
      expect(sorted(registered.map((item) => item.id))).toEqual(sorted(batchNames))
    }),
  )

  it.effect("gives every batch definition a description, documented input schema, payload and output schema", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerBatch

      const definitions = yield* toolDefinitions(registry)
      const registered = yield* registry.list()
      for (const name of batchNames) {
        const definition = definitions.find((item) => item.name === name)
        const tool = registered.find((item) => item.name === name)
        expect(definition).toBeDefined()
        expect(tool).toBeDefined()
        if (!definition || !tool) continue

        expect(definition.description.trim().length).toBeGreaterThan(0)
        expect(definition.outputSchema).toBeDefined()
        expect(definition.inputSchema).toBeTruthy()
        // `team` is a union of action objects, so only the batch tools have an object root.
        if (name !== "team") expect(definition.inputSchema).toMatchObject({ type: "object" })

        const schema = JSON.stringify(definition.inputSchema)
        for (const key of documentedKeys[name]!) expect(schema).toContain(`"${key}"`)

        for (const payload of documentedPayloads[name]!)
          expect(() => Schema.decodeUnknownSync(tool.input as Schema.Codec<unknown>)(payload)).not.toThrow()
      }
    }),
  )

  it.effect("keeps each plugin id at its documented openplan.tool.<name> value", () =>
    Effect.sync(() => {
      expect([
        MultiReadTool.Plugin.id,
        MultiWriteTool.Plugin.id,
        MultiEditTool.Plugin.id,
        MultiSearchTool.Plugin.id,
        MultiPatchTool.Plugin.id,
        MultiTaskTool.Plugin.id,
        TeamTool.Plugin.id,
      ]).toEqual([
        "openplan.tool.multi_read",
        "openplan.tool.multi_write",
        "openplan.tool.multi_edit",
        "openplan.tool.multi_search",
        "openplan.tool.multi_patch",
        "openplan.tool.multi_task",
        "openplan.tool.team",
      ])
    }),
  )

  it.effect("fails a lookup and execution of an unregistered tool name", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerBatch

      expect((yield* registry.list()).some((item) => item.name === "multi_delete")).toBe(false)
      const settled = yield* executeTool(registry, unknownCall("multi_delete", "call-batch-unknown"))
      expect(settled.status).toBe("error")
      expect(settled.error?.message).toContain('No tool named "multi_delete"')
    }),
  )

  it.effect("exposes codemode: false for all seven batch tools while full_codemode is off", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerBatch

      const options = Object.fromEntries((yield* registry.list()).map((item) => [item.name, item.options]))
      expect(options).toEqual({
        multi_read: { codemode: false, permission: "read" },
        multi_write: { codemode: false, permission: "edit" },
        multi_edit: { codemode: false, permission: "edit" },
        multi_search: { codemode: false, permission: "read" },
        multi_patch: { codemode: false, permission: "edit" },
        multi_task: { codemode: false, permission: "subagent" },
        team: { codemode: false },
      })
    }),
  )

  fullCodeModeIt.effect("exposes the pinned object form for the four flag-aware batch tools", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerBatch

      const options = Object.fromEntries((yield* registry.list()).map((item) => [item.name, item.options]))
      for (const name of ["multi_read", "multi_write", "multi_edit", "multi_patch"]) {
        const codemode = options[name]?.codemode
        expect(typeof codemode).toBe("object")
        if (typeof codemode !== "object") continue
        expect(codemode).toMatchObject({ pinned: expect.any(Boolean), description: expect.any(String) })
        expect(codemode.description!.length).toBeGreaterThan(0)
      }
      expect(options.multi_read?.codemode).toMatchObject({ pinned: true })
      expect(options.multi_write?.codemode).toMatchObject({ pinned: false })
      expect(options.multi_edit?.codemode).toMatchObject({ pinned: true })
      expect(options.multi_patch?.codemode).toMatchObject({ pinned: true })
      expect(options.multi_search?.codemode).toBe(false)
      expect(options.multi_task?.codemode).toBe(false)
      expect(options.team?.codemode).toBe(false)
    }),
  )

  it.effect("keeps the batch tools reachable alongside read, write and edit without collisions", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registerAll

      const allNames = [...singleFileNames, ...batchNames]
      const registered = yield* registry.list()
      expect(sorted(registered.map((item) => item.name))).toEqual(sorted(allNames))
      expect(new Set(registered.map((item) => item.name)).size).toBe(allNames.length)

      const definitions = yield* toolDefinitions(registry)
      expect(sorted(definitions.filter((item) => item.name !== "execute").map((item) => item.name))).toEqual(
        sorted(allNames),
      )

      // An empty payload fails each tool's own input schema, which is only reachable when the name
      // resolves; an unregistered name fails with "No tool named".
      for (const name of allNames) {
        const settled = yield* executeTool(registry, unknownCall(name, `call-batch-collision-${name}`))
        expect(settled.status).toBe("error")
        expect(settled.error?.message ?? "").not.toContain("No tool named")
      }
    }),
  )
})