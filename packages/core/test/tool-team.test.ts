import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { Agent } from "@openplan/core/agent"
import { Config } from "@openplan/core/config"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Location } from "@openplan/core/location"
import { Project } from "@openplan/core/project"
import { AbsolutePath } from "@openplan/core/schema"
import { Session } from "@openplan/core/session"
import { Tool } from "@openplan/core/tool"
import { TeamTool } from "@openplan/core/tool/plugin/team"
import { Money } from "@openplan/schema/money"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const sessionInfo = (id: Session.ID) =>
  Session.Info.make({
    id,
    projectID: Project.ID.global,
    title: `team test ${id}`,
    agent: Agent.ID.make("build"),
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/tmp/team-tool-test") }),
  })

const it = testEffect(AppNodeBuilder.build(Tool.node, toolNodeReplacements()))

const setup = (options: { readonly agents?: ReadonlySet<string> } = {}) => {
  const calls = { resolve: [] as string[], create: 0 }
  const agents = options.agents ?? new Set<string>()
  const sessions = Layer.mock(Session.Service, {
    get: (id) => Effect.succeed(sessionInfo(id)),
    create: () =>
      Effect.sync(() => {
        calls.create += 1
      }).pipe(Effect.andThen(Effect.die(new Error("run spawned a subagent")))) as never,
    revert: {
      stage: () => Effect.die(new Error("unused")),
      clear: () => Effect.die(new Error("unused")),
      commit: () => Effect.die(new Error("unused")),
    },
  })
  const agent = Layer.mock(Agent.Service, {
    resolve: (id) =>
      Effect.sync(() => {
        if (id !== undefined) calls.resolve.push(String(id))
        return agents.has(String(id)) ? ({} as Agent.Info) : undefined
      }),
  })

  return Effect.gen(function* () {
    yield* registerToolPlugin(TeamTool.Plugin).pipe(
      Effect.provide(
        Layer.mergeAll(sessions, agent, Config.testLayer(), permissionLayer({ assert: () => Effect.void })),
      ),
    )
    return { registry: yield* Tool.Service, calls }
  })
}

const call = (sessionID: Session.ID, input: TeamTool.Input, id = "call-team") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "team", input },
})

describe("TeamTool", () => {
  it.effect("creates a team and renders its members in status", () => {
    const sessionID = Session.ID.make("ses_team_create")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      expect((yield* toolDefinitions(registry)).map((definition) => definition.name)).toContain("team")

      const created = yield* executeTool(
        registry,
        call(sessionID, {
          action: "create",
          members: [
            { name: "alice", role: "researcher" },
            { name: "bob", role: "reviewer" },
          ],
        }),
      )
      expect(created.status).toBe("completed")
      expect(created.output).toMatchObject({
        action: "create",
        message: "Created a team of 2: alice, bob.",
        results: [],
      })
      expect(created.output?.board).toContain("- alice — researcher: 0 task(s)")
      expect(created.output?.board).toContain("- bob — reviewer: 0 task(s)")

      const status = yield* executeTool(registry, call(sessionID, { action: "status" }, "call-status"))
      expect(status.status).toBe("completed")
      expect(status.output).toMatchObject({
        action: "status",
        message: "Team status: 2 member(s), 0 task(s).",
        results: [],
      })
      expect(status.output?.board).toContain("Members:\n- alice — researcher: 0 task(s)\n- bob — reviewer: 0 task(s)")
      expect(status.output?.board).toContain("Tasks:\n- none")
    })
  })

  it.effect("assigns a task, rejects unknown members and unknown actions", () => {
    const sessionID = Session.ID.make("ses_team_assign")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, {
          action: "create",
          members: [
            { name: "alice", role: "researcher" },
            { name: "bob", role: "reviewer" },
          ],
        }),
      )

      const assigned = yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Test the parser", member: "alice" }, "call-assign"),
      )
      expect(assigned.status).toBe("completed")
      expect(assigned.output).toMatchObject({
        action: "assign",
        message: "Assigned t1 to alice.",
        results: [],
      })
      expect(assigned.metadata).toEqual({ taskID: "t1" })
      expect(assigned.output?.board).toContain("- t1 [pending] alice: Test the parser")

      const unknownMember = yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Do it", member: "carol" }, "call-unknown-member"),
      )
      expect(unknownMember.status).toBe("error")
      expect(unknownMember.error).toMatchObject({
        type: "tool.execution",
        message: "Unknown team member: carol. Members: alice, bob",
      })

      const unknownTask = yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Do it", member: "alice", dependsOn: "t99" }, "call-unknown-task"),
      )
      expect(unknownTask.status).toBe("error")
      expect(unknownTask.error).toMatchObject({ type: "tool.execution", message: "Unknown task id: t99" })

      const unknownAction = yield* executeTool(
        registry,
        // @ts-expect-error deliberately invalid action to prove the tool rejects it
        call(sessionID, { action: "bogus" }, "call-unknown-action"),
      )
      expect(unknownAction.status).toBe("error")
    })
  })

  it.effect("accepts a padded member name on assign", () => {
    const sessionID = Session.ID.make("ses_team_padded_member")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: " alice ", role: " researcher " }] }),
      )

      const assigned = yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Trim the member name", member: " alice " }, "call-padded"),
      )
      expect(assigned.status).toBe("completed")
      expect(assigned.output).toMatchObject({
        action: "assign",
        message: "Assigned t1 to alice.",
        results: [],
      })
      expect(assigned.output?.board).toContain("- t1 [pending] alice: Trim the member name")
    })
  })

  it.effect("blocks a dependent at the end of the run that failed its dependency", () => {
    const sessionID = Session.ID.make("ses_team_dependency")
    return Effect.gen(function* () {
      const { registry, calls } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, {
          action: "create",
          members: [{ name: "alice", role: "researcher", agent: "missing" }],
        }),
      )
      yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Fail fast", member: "alice" }, "call-first"),
      )
      yield* executeTool(
        registry,
        call(sessionID, { action: "assign", task: "Wait for it", member: "alice", dependsOn: "t1" }, "call-second"),
      )

      const first = yield* executeTool(registry, call(sessionID, { action: "run" }, "call-run-1"))
      expect(first.status).toBe("completed")
      expect(first.output?.results).toHaveLength(1)
      expect(first.output?.results[0]).toMatchObject({
        taskID: "t1",
        task: "Fail fast",
        member: "alice",
        status: "failed",
        error: "Unknown agent for member alice: missing",
      })
      expect(first.output?.board).toContain("- t1 [failed] alice: Fail fast")
      expect(first.output?.board).toContain("- t2 [blocked] alice: Wait for it (after t1)")
      expect(first.output?.board).toContain("error: Blocked by t1, which did not complete.")
      expect(first.output?.message).toBe(
        "Ran 1 task(s): 0 completed, 1 failed. 1 task(s) blocked by failed dependencies.",
      )
      // t1 failed before any child session was created; t2 never started either.
      expect(calls.resolve).toEqual(["missing"])
      expect(calls.create).toBe(0)

      const second = yield* executeTool(registry, call(sessionID, { action: "run" }, "call-run-2"))
      expect(second.status).toBe("completed")
      expect(second.output?.results).toEqual([])
      expect(second.output?.message).toBe(
        "No unblocked tasks to run. Task t2 is blocked by t1, which did not complete.",
      )
      expect(second.output?.board).toContain("- t2 [blocked] alice: Wait for it (after t1)")
      expect(second.output?.board).toContain("error: Blocked by t1, which did not complete.")
      expect(calls.create).toBe(0)
    })
  })

  it.effect("refuses to discard a non-empty board unless create asks to reset", () => {
    const sessionID = Session.ID.make("ses_team_create_reset")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "alice", role: "researcher" }] }),
      )
      yield* executeTool(registry, call(sessionID, { action: "assign", task: "Keep me", member: "alice" }, "call-keep"))
      yield* executeTool(registry, call(sessionID, { action: "message", text: "Keep this too" }, "call-note"))

      const refused = yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "bob", role: "reviewer" }] }, "call-refused"),
      )
      expect(refused.status).toBe("error")
      expect(refused.error).toMatchObject({
        type: "tool.execution",
        message:
          "This session's board already has 1 task(s) and 1 message(s); creating a team would discard them, along with its 1 member(s). Pass `reset: true` to discard the board, or keep working with the existing team.",
      })

      const kept = yield* executeTool(registry, call(sessionID, { action: "status" }, "call-kept"))
      expect(kept.output?.board).toContain("- alice — researcher: 1 task(s)")
      expect(kept.output?.board).toContain("- t1 [pending] alice: Keep me")
      expect(kept.output?.board).toContain("- team: Keep this too")

      const reset = yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "bob", role: "reviewer" }], reset: true }, "call-reset"),
      )
      expect(reset.status).toBe("completed")
      expect(reset.output).toMatchObject({ action: "create", message: "Created a team of 1: bob.", results: [] })
      expect(reset.output?.board).toContain("- bob — reviewer: 0 task(s)")
      expect(reset.output?.board).not.toContain("alice")
      expect(reset.output?.board).toContain("Tasks:\n- none")
      expect(reset.output?.board).toContain("Messages:\n- none")
    })
  })

  it.effect("runs on an empty board without spawning subagents", () => {
    const sessionID = Session.ID.make("ses_team_run_empty")
    return Effect.gen(function* () {
      const { registry, calls } = yield* setup({ agents: new Set(["general"]) })
      yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "alice", role: "researcher" }] }),
      )
      const run = yield* executeTool(registry, call(sessionID, { action: "run" }, "call-run-empty"))
      expect(run.status).toBe("completed")
      expect(run.output).toMatchObject({
        action: "run",
        message: "No unblocked tasks to run. Assign work with `assign` first.",
        results: [],
      })
      expect(run.metadata).toBeUndefined()
      expect(calls.resolve).toEqual([])
      expect(calls.create).toBe(0)
    })
  })

  it.effect("posts messages to a member and to the whole team onto the board", () => {
    const sessionID = Session.ID.make("ses_team_message")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "alice", role: "researcher" }] }),
      )

      const toMember = yield* executeTool(
        registry,
        call(sessionID, { action: "message", text: "Please check the logs", member: "alice" }, "call-msg-member"),
      )
      expect(toMember.status).toBe("completed")
      expect(toMember.output?.message).toBe("Posted to alice.")
      expect(toMember.output?.board).toContain("- alice: Please check the logs")

      const toTeam = yield* executeTool(
        registry,
        call(sessionID, { action: "message", text: "Standup in five" }, "call-msg-team"),
      )
      expect(toTeam.status).toBe("completed")
      expect(toTeam.output?.message).toBe("Posted to the whole team.")

      const status = yield* executeTool(registry, call(sessionID, { action: "status" }, "call-status"))
      expect(status.output?.board).toContain("Messages:\n- alice: Please check the logs\n- team: Standup in five")

      const unknownMember = yield* executeTool(
        registry,
        call(sessionID, { action: "message", text: "hello", member: "carol" }, "call-msg-unknown"),
      )
      expect(unknownMember.status).toBe("error")
      expect(unknownMember.error).toMatchObject({
        type: "tool.execution",
        message: "Unknown team member: carol. Members: alice",
      })
    })
  })

  it.effect("keeps each session's board isolated", () => {
    const first = Session.ID.make("ses_team_isolated_a")
    const second = Session.ID.make("ses_team_isolated_b")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(registry, call(first, { action: "create", members: [{ name: "alice", role: "researcher" }] }))
      yield* executeTool(
        registry,
        call(first, { action: "assign", task: "Only for A", member: "alice" }, "call-assign-a"),
      )

      const unseen = yield* executeTool(registry, call(second, { action: "status" }, "call-status-b"))
      expect(unseen.status).toBe("completed")
      expect(unseen.output).toMatchObject({
        action: "status",
        message: "No team yet. Call `create` with the members to start one.",
        board: "No team yet. Call `create` with the members to start one.",
        results: [],
      })

      const assignWithoutTeam = yield* executeTool(
        registry,
        call(second, { action: "assign", task: "Nope", member: "alice" }, "call-assign-b"),
      )
      expect(assignWithoutTeam.status).toBe("error")
      expect(assignWithoutTeam.error).toMatchObject({
        type: "tool.execution",
        message: "No team exists for this session yet. Call this tool with action `create` first.",
      })

      yield* executeTool(registry, call(second, { action: "create", members: [{ name: "carol", role: "writer" }] }))

      const secondStatus = yield* executeTool(registry, call(second, { action: "status" }, "call-status-b2"))
      expect(secondStatus.output?.board).toContain("- carol — writer: 0 task(s)")
      expect(secondStatus.output?.board).not.toContain("alice")

      const firstStatus = yield* executeTool(registry, call(first, { action: "status" }, "call-status-a"))
      expect(firstStatus.output?.board).toContain("- alice — researcher: 1 task(s)")
      expect(firstStatus.output?.board).toContain("- t1 [pending] alice: Only for A")
      expect(firstStatus.output?.board).not.toContain("carol")
    })
  })

  it.effect("reports status for a session with no team", () => {
    const sessionID = Session.ID.make("ses_team_status_empty")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      const status = yield* executeTool(registry, call(sessionID, { action: "status" }, "call-status-empty"))
      expect(status).toEqual({
        status: "completed",
        output: {
          action: "status",
          message: "No team yet. Call `create` with the members to start one.",
          board: "No team yet. Call `create` with the members to start one.",
          results: [],
        },
        content: [{ type: "text", text: "No team yet. Call `create` with the members to start one." }],
      })
    })
  })

  it.effect("does not lose tasks when two assigns race on the same board", () => {
    const sessionID = Session.ID.make("ses_team_concurrent")
    return Effect.gen(function* () {
      const { registry } = yield* setup()
      yield* executeTool(
        registry,
        call(sessionID, { action: "create", members: [{ name: "alice", role: "researcher" }] }),
      )

      const assigned = yield* Effect.all(
        [
          executeTool(registry, call(sessionID, { action: "assign", task: "first", member: "alice" }, "call-a")),
          executeTool(registry, call(sessionID, { action: "assign", task: "second", member: "alice" }, "call-b")),
        ],
        { concurrency: "unbounded" },
      )

      expect(assigned.map((result) => result.status)).toEqual(["completed", "completed"])
      const ids = assigned.map((result) => result.metadata?.taskID)
      expect(ids).toHaveLength(new Set(ids).size)
      expect(new Set(ids)).toEqual(new Set(["t1", "t2"]))

      const status = yield* executeTool(registry, call(sessionID, { action: "status" }, "call-status"))
      expect(status.output?.board).toContain("- alice — researcher: 2 task(s)")
      expect(status.output?.board).toContain("first")
      expect(status.output?.board).toContain("second")
      expect(status.output?.board).toMatch(/\[pending\] alice: first/)
      expect(status.output?.board).toMatch(/\[pending\] alice: second/)
    })
  })
})
