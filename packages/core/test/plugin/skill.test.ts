import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Config } from "@openplan/core/config"
import { Environment } from "@openplan/core/environment/index"
import { Workspace } from "@openplan/core/workspace"
import { Document, Info } from "@openplan/schema/config"
import { Effect, Layer, Stream } from "effect"
import { SkillPlugin } from "@openplan/core/plugin/skill"
import { Skill } from "@openplan/core/skill"
import { Flag } from "@openplan/core/flag"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(AppNodeBuilder.build(Skill.node))
/** The tool and skill plugins read the environment to decide what only the server's host may offer. */
const localEnvironment = Layer.succeed(
  Environment.Service,
  Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true }),
)
const sandboxEnvironment = Layer.succeed(
  Environment.Service,
  Environment.workspace(Workspace.ID.make("wrk_skill"), Environment.makeMemoryDriver()),
)
const config = (plugins: Info["plugins"] = []) =>
  Layer.succeed(
    Config.Service,
    Config.Service.of({
      entries: () => Effect.succeed([new Document({ type: "document", info: new Info({ plugins }) })]),
      changes: () => Stream.never,
    }),
  )

describe("SkillPlugin.Plugin", () => {
  it.effect("registers built-in skills", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          app: { name: "test", version: "1.2.3", channel: "beta" },
          skill: {
            list: () => Effect.die("unused skill.list"),
            transform: skill.transform,
            reload: skill.reload,
          },
        }),
      ).pipe(Effect.provide(config()), Effect.provide(Flag.testLayer()), Effect.provide(localEnvironment))
      const skills = yield* skill.list()
      const report = skills.find((item) => item.id === "report")

      expect(skills).toContainEqual(
        expect.objectContaining({
          id: "openplan",
          name: "OpenPlan",
          path: "skill://openplan/SKILL.md",
          description: expect.stringContaining("any question about OpenPlan itself"),
        }),
      )
      expect(skills).toContainEqual(
        expect.objectContaining({
          id: "report",
          name: "Report",
          path: "skill://report/SKILL.md",
          description: expect.stringContaining("openplan issue"),
        }),
      )
      expect(report?.content).toContain("- openplan version: 1.2.3")
      expect(report?.content).toContain("- install/channel: beta")
    }),
  )

  it.effect("reports canonical configured plugin sources with existing labels and ordering", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: {
            list: () => Effect.die("unused skill.list"),
            transform: skill.transform,
            reload: skill.reload,
          },
        }),
      )
      const report = (yield* skill.list()).find((item) => item.id === "report")
      expect(report?.content).toContain("- Active plugins: -disabled, local.ts, package-plugin, package-plugin")
    }).pipe(
      Effect.provide(
        config(["package-plugin", "-disabled", "local.ts", { package: "package-plugin", options: { enabled: true } }]),
      ),
      Effect.provide(Flag.testLayer()),
      Effect.provide(localEnvironment),
    ),
  )

  it.effect("leaves openplan:// fetch out of the openplan skill in a confined workspace environment", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "local" } })),
        Effect.provide(sandboxEnvironment),
      )
      const openplan = (yield* skill.list()).find((item) => item.id === "openplan")
      expect(openplan?.content).toBe(SkillPlugin.OpenplanContent)
      expect(openplan?.content).not.toContain("openplan://")
    }),
  )

  it.effect("advertises openplan:// fetch in the openplan skill on the server's own environment", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "local" } })),
        Effect.provide(localEnvironment),
      )
      const openplan = (yield* skill.list()).find((item) => item.id === "openplan")
      expect(openplan?.content).toContain("openplan://")
    }),
  )
})
