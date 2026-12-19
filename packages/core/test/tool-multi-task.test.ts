import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, type Scope } from "effect"
import { Money } from "@openplan/schema/money"
import { Agent } from "@openplan/core/agent"
import { Bus } from "@openplan/core/bus"
import { Config } from "@openplan/core/config"
import { Database } from "@openplan/core/database/database"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Job } from "@openplan/core/job"
import { Location } from "@openplan/core/location"
import { LocationServiceMap } from "@openplan/core/location-service-map"
import { Model } from "@openplan/core/model"
import { Permission } from "@openplan/core/permission"
import { Plugin } from "@openplan/core/plugin"
import { PluginSupervisor } from "@openplan/core/plugin/supervisor"
import { Provider } from "@openplan/core/provider"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { SessionEvent } from "@openplan/core/session/event"
import { SessionExecution } from "@openplan/core/session/execution"
import { SessionInbox } from "@openplan/core/session/inbox"
import { SessionMessage } from "@openplan/core/session/message"
import type { SessionSchema } from "@openplan/core/session/schema"
import { SessionStore } from "@openplan/core/session/store"
import { SubagentJob } from "@openplan/core/session/subagent-job"
import { Batch } from "@openplan/core/tool/batch"
import { MultiTaskTool } from "@openplan/core/tool/plugin/multi-task"
import { Tool } from "@openplan/core/tool"
import { Global } from "@openplan/util/global"
import { makeGlobalNode, makeLocationNode } from "@openplan/util/effect/app-node"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const multiTaskPluginSupervisor = makeLocationNode({
  name: "test/multi-task-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(MultiTaskTool.Plugin)),
  deps: [Agent.node, Config.node, Permission.node, Session.node, SubagentJob.node, Tool.node],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SessionStore.node,
])

type PermissionFixture = {
  readonly assertions: Permission.AssertInput[]
  readonly denied: Set<string>
  readonly layer: Layer.Layer<Permission.Service>
}

const makePermission = (): PermissionFixture => {
  const assertions: Permission.AssertInput[] = []
  const denied = new Set<string>()
  const layer = permissionLayer({
    assert: (input) =>
      Effect.sync(() => assertions.push(input)).pipe(
        Effect.andThen(
          input.action === "subagent" && input.resources.some((resource) => denied.has(resource))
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
  return { assertions, denied, layer }
}

/**
 * Builds a completion function that publishes one assistant message from the child's title,
 * so ordered results are distinguishable. Services are captured at layer build time.
 */
const makeCompletion = Effect.gen(function* () {
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const db = (yield* Database.Service).db
  const completed = new Map<SessionSchema.ID, number>()
  return Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const admitted = (yield* SessionInbox.list(db, sessionID)).filter((item) => item.type === "user").length
    if (completed.get(sessionID) === admitted) return
    completed.set(sessionID, admitted)
    const session = yield* store.get(sessionID)
    if (session?.title?.startsWith("fail:") === true) {
      yield* bus.publish(SessionEvent.Execution.Failed, { sessionID, error: { type: "provider", message: "boom" } })
      return
    }
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("reviewer"),
      model: childModel,
      started: 0,
    })
    yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
    yield* bus.publish(SessionEvent.Text.Ended, {
      sessionID,
      assistantMessageID,
      ordinal: 0,
      text: `answer: ${session?.title ?? "untitled"}`,
    })
    yield* bus.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID,
      finish: "stop",
      cost: Money.USD.zero,
      tokens,
    })
  })
})

/** Completes every child as soon as its turn is awaited, like a subagent that finishes immediately. */
const immediateExecution = () =>
  makeGlobalNode({
    service: SessionExecution.Service,
    layer: Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const finish = yield* makeCompletion
        return SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          resume: finish,
          wake: () => Effect.void,
          poke: () => Effect.void,
          interrupt: () => Effect.succeed(false),
          awaitIdle: (sessionID) => finish(sessionID).pipe(Effect.exit, Effect.asVoid),
        })
      }),
    ),
    deps: [Bus.node, Database.node, SessionStore.node],
  })

type ExecutionNode = ReturnType<typeof immediateExecution>

type Gate = {
  readonly release: Deferred.Deferred<void>
  readonly reached: Deferred.Deferred<void>
  readonly threshold: number
  readonly waiting: { count: number }
}

/**
 * Holds every child at `awaitIdle` until the test releases the gate, so the number of
 * simultaneously in-flight items is directly observable.
 */
const gatedExecution = (gate: Gate) =>
  makeGlobalNode({
    service: SessionExecution.Service,
    layer: Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const finish = yield* makeCompletion
        return SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          resume: () => Effect.void,
          wake: () => Effect.void,
          poke: () => Effect.void,
          interrupt: () => Effect.succeed(false),
          awaitIdle: (sessionID) =>
            Effect.gen(function* () {
              gate.waiting.count += 1
              if (gate.waiting.count >= gate.threshold) yield* Deferred.succeed(gate.reached, undefined)
              yield* Deferred.await(gate.release)
              yield* finish(sessionID)
            }),
        })
      }),
    ),
    deps: [Bus.node, Database.node, SessionStore.node],
  })

const configureLocation = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        })
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("general"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("blocked"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

const withTool = <A, E>(
  options: { readonly execution?: ExecutionNode; readonly permission?: PermissionFixture } | undefined,
  body: (fixture: {
    readonly parent: SessionSchema.Info
    readonly sessions: Session.Interface
    readonly registry: Tool.Interface
    readonly permission: PermissionFixture
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const permission = options?.permission ?? makePermission()
    const execution = options?.execution ?? immediateExecution()
    return yield* Effect.gen(function* () {
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location, model: parentModel })
      yield* configureLocation(parent.location)
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
      return yield* body({ parent, sessions, registry, permission })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(nodes, [
          SessionExecution.node.replace(execution),
          Global.node.replace(tempGlobalLayer),
          offlineModels,
          Permission.node.replace(permission.layer),
          PluginSupervisor.node.replace(multiTaskPluginSupervisor),
        ]),
      ),
    )
  })

const call = (input: unknown, id = "call-multi-task") => ({
  sessionID: "",
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: MultiTaskTool.name, input },
})

const withSession = (sessionID: SessionSchema.ID, input: unknown, id?: string) => ({
  ...call(input, id),
  sessionID,
})

const it = testEffect(Layer.empty)

describe("MultiTaskTool", () => {
  it.live("registers multi_task with the batch input and output schema", () =>
    withTool(undefined, ({ registry }) =>
      Effect.gen(function* () {
        const definitions = yield* registry.snapshot().pipe(Effect.map((toolset) => toolset.definitions))
        expect(definitions.map((definition) => definition.name)).toContain("multi_task")
        const definition = definitions.find((candidate) => candidate.name === "multi_task")!
        expect(definition.description).toContain("Run several subagents in parallel")
        expect(definition.description).toContain(`At most ${Batch.MAX_ITEMS} items`)
        expect(definition.inputSchema).toMatchObject({
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  description: { type: "string" },
                  prompt: { type: "string" },
                  agent: {},
                },
                required: ["description", "prompt"],
              },
            },
            concurrency: {},
          },
          required: ["items"],
        })
        expect(definition.outputSchema).toMatchObject({
          type: "object",
          properties: {
            items: { type: "array" },
            succeeded: {},
            failed: {},
          },
          required: ["items", "succeeded", "failed"],
        })
      }),
    ),
  )

  it.live("rejects 65 items before spawning anything or asserting a permission", () =>
    withTool(undefined, ({ parent, sessions, registry, permission }) =>
      Effect.gen(function* () {
        const items = Array.from({ length: Batch.MAX_ITEMS + 1 }, (_, index) => ({
          description: `task ${index}`,
          prompt: `do ${index}`,
          agent: "reviewer",
        }))
        expect(items).toHaveLength(65)
        const settled = yield* executeTool(registry, withSession(parent.id, { items }))
        expect(settled).toEqual({
          status: "error",
          error: {
            type: "tool.execution",
            message: `Too many items: 65. Split the batch into groups of at most ${Batch.MAX_ITEMS}.`,
          },
        })
        expect(permission.assertions).toEqual([])
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
      }),
    ),
  )

  it.live("returns an empty successful batch for no items", () =>
    withTool(undefined, ({ parent, sessions, registry, permission }) =>
      Effect.gen(function* () {
        const settled = yield* executeTool(registry, withSession(parent.id, { items: [] }))
        expect(settled).toEqual({
          status: "completed",
          output: { items: [], succeeded: 0, failed: 0 },
          content: [{ type: "text", text: "multi_task: 0 succeeded, 0 failed." }],
        })
        expect(permission.assertions).toEqual([])
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
      }),
    ),
  )

  it.live("runs a two-item batch and returns both results in submission order", () =>
    withTool(undefined, ({ parent, sessions, registry, permission }) =>
      Effect.gen(function* () {
        const settled = yield* executeTool(
          registry,
          withSession(parent.id, {
            items: [
              { description: "alpha", prompt: "do alpha" },
              { description: "beta", prompt: "do beta", agent: "reviewer" },
            ],
          }),
        )
        expect(settled).toMatchObject({
          status: "completed",
          output: {
            items: [
              { index: 0, ok: true, output: "answer: alpha" },
              { index: 1, ok: true, output: "answer: beta" },
            ],
            succeeded: 2,
            failed: 0,
          },
        })
        expect(settled.content).toEqual([
          {
            type: "text",
            text: ["multi_task: 2 succeeded, 0 failed.", "- [0] ok: answer: alpha", "- [1] ok: answer: beta"].join(
              "\n",
            ),
          },
        ])
        // The omitted agent falls back to "general"; the named one is used as-is.
        const children = (yield* sessions.list({ parentID: parent.id })).data
        expect(children.map((child) => [child.title, child.agent]).sort()).toEqual([
          ["alpha", "general"],
          ["beta", "reviewer"],
        ])
        expect(permission.assertions.map((input) => input.resources[0]).sort()).toEqual(["general", "reviewer"])
      }),
    ),
  )

  it.live("fails only the item naming an unknown agent and still runs its siblings", () =>
    withTool(undefined, ({ parent, sessions, registry }) =>
      Effect.gen(function* () {
        const settled = yield* executeTool(
          registry,
          withSession(parent.id, {
            items: [
              { description: "first", prompt: "one", agent: "ghost" },
              { description: "second", prompt: "two" },
              { description: "third", prompt: "three", agent: "reviewer" },
            ],
          }),
        )
        expect(settled.status).toBe("completed")
        expect(settled.output).toEqual({
          items: [
            { index: 0, ok: false, error: "Unknown agent: ghost" },
            { index: 1, ok: true, output: "answer: second" },
            { index: 2, ok: true, output: "answer: third" },
          ],
          succeeded: 2,
          failed: 1,
        })
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(2)
      }),
    ),
  )

  it.live("fails only the item denied by the subagent permission", () =>
    withTool(undefined, ({ parent, sessions, registry, permission }) =>
      Effect.gen(function* () {
        permission.denied.add("blocked")
        const settled = yield* executeTool(
          registry,
          withSession(parent.id, {
            items: [
              { description: "denied", prompt: "no", agent: "blocked" },
              { description: "allowed", prompt: "yes", agent: "reviewer" },
            ],
          }),
        )
        expect(settled.status).toBe("completed")
        expect(settled.output).toEqual({
          items: [
            { index: 0, ok: false, error: "Subagent denied: blocked" },
            { index: 1, ok: true, output: "answer: allowed" },
          ],
          succeeded: 1,
          failed: 1,
        })
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
      }),
    ),
  )

  it.live("fails only the item whose child runner fails", () =>
    withTool(undefined, ({ parent, sessions, registry }) =>
      Effect.gen(function* () {
        const settled = yield* executeTool(
          registry,
          withSession(parent.id, {
            items: [
              { description: "fail: explode", prompt: "explode" },
              { description: "survivor", prompt: "survive", agent: "reviewer" },
            ],
          }),
        )
        expect(settled.status).toBe("completed")
        expect(settled.output).toMatchObject({
          items: [
            { index: 0, ok: false, error: expect.stringMatching(/^Subagent ses_\w+ failed: boom$/) },
            { index: 1, ok: true, output: "answer: survivor" },
          ],
          succeeded: 1,
          failed: 1,
        })
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(2)
      }),
    ),
  )

  it.live("clamps concurrency above the ceiling to eight in-flight children", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const reached = yield* Deferred.make<void>()
      const waiting = { count: 0 }
      const gate: Gate = { release, reached, threshold: 8, waiting }
      yield* withTool({ execution: gatedExecution(gate) }, ({ parent, sessions, registry }) =>
        Effect.gen(function* () {
          const items = Array.from({ length: 10 }, (_, index) => ({
            description: `task ${index}`,
            prompt: `do ${index}`,
            agent: "reviewer",
          }))
          const fiber = yield* Effect.forkScoped(
            executeTool(registry, withSession(parent.id, { items, concurrency: 100 })).pipe(
              Effect.timeout("5 seconds"),
            ),
          )
          yield* Deferred.await(reached).pipe(Effect.timeout("2 seconds"))
          yield* Effect.sleep("50 millis")
          expect(waiting.count).toBe(8)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(8)
          yield* Deferred.succeed(release, undefined)
          const settled = yield* Fiber.join(fiber)
          expect(settled).toMatchObject({ status: "completed" })
          expect(settled.output).toMatchObject({ succeeded: 10, failed: 0 })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(10)
        }),
      )
    }),
  )

  it.live("clamps concurrency below one to a single in-flight child", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const reached = yield* Deferred.make<void>()
      const waiting = { count: 0 }
      const gate: Gate = { release, reached, threshold: 1, waiting }
      yield* withTool({ execution: gatedExecution(gate) }, ({ parent, sessions, registry }) =>
        Effect.gen(function* () {
          const items = Array.from({ length: 3 }, (_, index) => ({
            description: `task ${index}`,
            prompt: `do ${index}`,
            agent: "reviewer",
          }))
          const fiber = yield* Effect.forkScoped(
            executeTool(registry, withSession(parent.id, { items, concurrency: 0 })).pipe(Effect.timeout("5 seconds")),
          )
          yield* Deferred.await(reached).pipe(Effect.timeout("2 seconds"))
          yield* Effect.sleep("50 millis")
          expect(waiting.count).toBe(1)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          yield* Deferred.succeed(release, undefined)
          const settled = yield* Fiber.join(fiber)
          expect(settled).toMatchObject({ status: "completed" })
          expect(settled.output).toMatchObject({ succeeded: 3, failed: 0 })
        }),
      )
    }),
  )
})
