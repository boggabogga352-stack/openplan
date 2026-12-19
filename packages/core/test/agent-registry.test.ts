import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@openplan/core/agent"
import { Bus } from "@openplan/core/bus"
import { Flag } from "@openplan/core/flag"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Location } from "@openplan/core/location"
import { AgentPlugin } from "@openplan/core/plugin/agent"
import { AbsolutePath } from "@openplan/core/schema"
import { Global } from "@openplan/util/global"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const testLocation = location({ directory: AbsolutePath.make("/project") })
const locationLayer = Layer.succeed(Location.Service, Location.Service.of(testLocation))
const global = Global.make({ data: "/data", config: "/config", tmp: "/tmp/openplan" })
const globalLayer = Layer.succeed(Global.Service, Global.Service.of(global))

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node, Flag.node]), [
    Global.node.replace(globalLayer),
    Location.node.replace(locationLayer),
    Flag.node.replace(Flag.testLayer()),
  ]) as unknown as Layer.Layer<unknown, never>,
)

const ids = (items: readonly Agent.Info[]) => items.map((item) => String(item.id))

const builtins = ["build", "compaction", "explore", "general", "summary", "title"]

describe("Agent registry", () => {
  it.effect("suggests the closest agent and lists the available names", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) }))

      const unknown = yield* agent.unknown("genral")
      expect(unknown.suggestion).toBe("general")
      expect(unknown.available).toEqual(builtins)
      expect(unknown.message).toBe(
        "Unknown agent: genral. Did you mean \"general\"? Available agents: build, compaction, explore, general, summary, title.",
      )
    }),
  )

  it.effect("lists the available names without a suggestion when nothing is close", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) }))

      const unknown = yield* agent.unknown("totally-unrelated")
      expect(unknown.suggestion).toBeUndefined()
      expect(unknown.message).toBe(
        "Unknown agent: totally-unrelated. Available agents: build, compaction, explore, general, summary, title.",
      )
    }),
  )

  it.effect("reports an empty registry instead of an empty list", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service

      expect(yield* agent.unknown("ghost")).toEqual({
        id: "ghost",
        suggestion: undefined,
        message: "Unknown agent: ghost. No agents are available.",
        available: [],
      })
    }),
  )

  it.effect("orders listed agents by the selected default, then by id", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      let editorOrder: string[] = []
      yield* agent.transform((editor) => {
        for (const id of ["zeta", "mike", "alpha"])
          editor.update(Agent.ID.make(id), (item) => {
            item.mode = "primary"
          })
        editor.default(Agent.ID.make("zeta"))
        editorOrder = ids(editor.list())
      })

      expect(ids(yield* agent.list())).toEqual(["zeta", "alpha", "mike"])
      expect(editorOrder).toEqual(["alpha", "mike", "zeta"])
      // Repeats are stable rather than dependent on map insertion order.
      expect(ids(yield* agent.list())).toEqual(["zeta", "alpha", "mike"])
    }),
  )

  it.effect("serves repeated lookups from the memoized index", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* agent.transform((editor) =>
        editor.update(Agent.ID.make("general"), (item) => {
          item.mode = "subagent"
        }),
      )

      const start = yield* agent.stats()
      const first = yield* agent.resolve("general")
      const scanned = yield* agent.stats()
      const second = yield* agent.resolve("general")
      const cached = yield* agent.stats()

      expect(first).toBeDefined()
      expect(second).toBe(first)
      // The first lookup is the only one that builds or serves an index; the second only hits.
      expect(scanned.hits + scanned.scans).toBe(start.hits + start.scans + 1)
      expect(cached.scans).toBe(scanned.scans)
      expect(cached.hits).toBe(scanned.hits + 1)
    }),
  )

  it.effect("rebuilds the index when the registry changes", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* agent.transform((editor) =>
        editor.update(Agent.ID.make("general"), (item) => {
          item.mode = "subagent"
        }),
      )
      const first = yield* agent.resolve("general")
      const scanned = yield* agent.stats()

      yield* agent.transform((editor) =>
        editor.update(Agent.ID.make("reviewer"), (item) => {
          item.mode = "subagent"
        }),
      )
      const second = yield* agent.resolve("general")
      const rebuilt = yield* agent.stats()

      expect(String(first?.id)).toBe("general")
      expect(String(second?.id)).toBe("general")
      expect(rebuilt.revision).not.toBe(scanned.revision)
      expect(rebuilt.scans).toBe(scanned.scans + 1)
      expect(ids(yield* agent.list())).toContain("reviewer")
    }),
  )

  it.effect("keys the memoized index by registry revision", () =>
    Effect.sync(() => {
      const registry = Agent.makeRegistry()
      const general = Agent.Info.default(Agent.ID.make("general"))
      const agents = new Map([[general.id, general]])

      const first = registry.index({ revision: 7, agents })
      const second = registry.index({ revision: 7, agents })
      expect(second).toBe(first)
      expect(registry.stats()).toEqual({ revision: 7, scans: 1, hits: 1, cached: true })

      const changed = registry.index({ revision: 8, agents })
      expect(changed).not.toBe(first)
      expect(registry.stats()).toEqual({ revision: 8, scans: 2, hits: 1, cached: true })

      registry.clear()
      expect(registry.stats()).toMatchObject({ revision: -1, scans: 2, cached: false })
    }),
  )
})