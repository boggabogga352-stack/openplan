/**
 * Model-facing agent-teamwork leaf. A team is a named set of members and a shared
 * task board scoped to one session; `run` executes the board's unblocked tasks as
 * subagents (child sessions, as in `subagent.ts`) with bounded concurrency.
 *
 * Board state is deliberately kept in this file: a module-level Map keyed by the
 * invocation's session id holds each board together with the Semaphore that guards
 * it, so no new Effect service is registered. Entries are bounded and evicted
 * least-recently-used first, so a long-lived server does not accumulate boards.
 */
export * as TeamTool from "./team.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { Effect, Exit, Result, Schema, Semaphore } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import type { SessionMessage } from "../../session/message.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentWait } from "../subagent-wait.js"

export const name = "team"

/** Subagents a member runs as when it names none. */
const DEFAULT_AGENT = "general"

/** Tasks one `run` executes at once. */
const RUN_CONCURRENCY = 4

/** Most tasks and messages one board keeps. A board is re-sent to the model on every call, so it has to stay bounded. */
const MAX_TASKS = 64
const MAX_MESSAGES = 40

/** How long one member's subagent may run before it is stopped. */
const DEFAULT_TASK_TIMEOUT_MS = SubagentWait.DEFAULT_TIMEOUT_MS

const MemberInput = Schema.Struct({
  name: Schema.String.annotate({
    description: 'Short unique name used to address this member, such as "alice"',
  }),
  role: Schema.String.annotate({
    description: 'What this member is responsible for, such as "researcher" or "reviewer"',
  }),
  agent: Schema.optionalKey(Schema.String).annotate({
    description: `Agent id this member runs as. Defaults to "${DEFAULT_AGENT}".`,
  }),
})
export type MemberInput = typeof MemberInput.Type

const CreateInput = Schema.Struct({
  action: Schema.Literal("create"),
  members: Schema.Array(MemberInput).annotate({ description: "The team's members. Names must be unique." }),
  reset: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set to true to discard the existing board, including its tasks and messages. Without it, `create` refuses to replace a non-empty board.",
  }),
})

const AssignInput = Schema.Struct({
  action: Schema.Literal("assign"),
  task: Schema.String.annotate({ description: "What the member should do" }),
  member: Schema.String.annotate({ description: "The member's name, as given to `create`" }),
  dependsOn: Schema.optionalKey(Schema.String).annotate({
    description: "Task id (such as `t1`) that must complete before this task is unblocked",
  }),
})

const RunInput = Schema.Struct({
  action: Schema.Literal("run"),
  id: Schema.optionalKey(Schema.String).annotate({
    description: "Run only this task id instead of every unblocked task",
  }),
  timeoutMs: Schema.optionalKey(Schema.Number).annotate({
    description: `How long one member's subagent may run, in milliseconds, ${SubagentWait.MIN_TIMEOUT_MS / 1000}s to ${SubagentWait.MAX_TIMEOUT_MS / 1000}s. Defaults to ${DEFAULT_TASK_TIMEOUT_MS / 1000}s.`,
  }),
})

const StatusInput = Schema.Struct({
  action: Schema.Literal("status"),
})

const MessageInput = Schema.Struct({
  action: Schema.Literal("message"),
  text: Schema.String.annotate({ description: "The message to post on the board" }),
  member: Schema.optionalKey(Schema.String).annotate({
    description: "Post to this member instead of the whole team",
  }),
})

export const Input = Schema.Union([CreateInput, AssignInput, RunInput, StatusInput, MessageInput])
export type Input = typeof Input.Type

export const TaskResult = Schema.Struct({
  taskID: Schema.String,
  task: Schema.String,
  member: Schema.String,
  status: Schema.Literals(["completed", "failed"]),
  sessionID: Schema.optional(SessionSchema.ID),
  result: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
})
export type TaskResult = typeof TaskResult.Type

export const Output = Schema.Struct({
  action: Schema.Literals(["create", "assign", "run", "status", "message"]),
  message: Schema.String,
  board: Schema.String,
  results: Schema.Array(TaskResult),
})
export type Output = typeof Output.Type

type TeamTaskStatus = "pending" | "running" | "completed" | "failed" | "blocked"

type TeamTask = {
  id: string
  task: string
  member: string
  dependsOn?: string
  status: TeamTaskStatus
  sessionID?: SessionSchema.ID
  result?: string
  error?: string
}

type TeamMessage = {
  to?: string
  text: string
}

type TeamBoard = {
  members: Array<MemberInput>
  tasks: Array<TeamTask>
  messages: Array<TeamMessage>
  nextTask: number
}

type Team = {
  board: TeamBoard
  readonly lock: Semaphore.Semaphore
  /** When this board was last read or written, for evicting boards nobody uses any more. */
  lastUsed: number
}

/** Boards kept in memory at once. A board outlives its session, so without a cap a long-lived server grows forever. */
const MAX_TEAMS = 64

const teams = new Map<SessionSchema.ID, Team>()

const teamOf = (sessionID: SessionSchema.ID): Team | undefined => {
  const team = teams.get(sessionID)
  if (team !== undefined) team.lastUsed = Date.now()
  return team
}

/** Drop the least recently used boards that have nothing running, to make room for a new one. */
const evict = () => {
  const idle = [...teams.entries()]
    .filter(([, team]) => !team.board.tasks.some((task) => task.status === "running"))
    .sort((left, right) => left[1].lastUsed - right[1].lastUsed)
  for (const [sessionID] of idle.slice(0, teams.size - MAX_TEAMS + 1)) teams.delete(sessionID)
}

const teamFor = (sessionID: SessionSchema.ID): Team => {
  const existing = teamOf(sessionID)
  if (existing !== undefined) return existing
  if (teams.size >= MAX_TEAMS) evict()
  const created: Team = {
    board: { members: [], tasks: [], messages: [], nextTask: 1 },
    lock: Semaphore.makeUnsafe(1),
    lastUsed: Date.now(),
  }
  teams.set(sessionID, created)
  return created
}

const clip = (text: string, limit = 600) => {
  const oneLine = text.replaceAll(/\s+/g, " ").trim()
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit)}…`
}

const render = (board: TeamBoard): string => {
  if (board.members.length === 0) return "No team yet. Call `create` with the members to start one."
  const lines = ["Members:"]
  for (const member of board.members) {
    const count = board.tasks.filter((task) => task.member === member.name).length
    lines.push(
      `- ${member.name} — ${member.role}${member.agent === undefined ? "" : ` (agent ${member.agent})`}: ${count} task(s)`,
    )
  }
  lines.push("Tasks:")
  if (board.tasks.length === 0) lines.push("- none")
  for (const task of board.tasks) {
    lines.push(
      `- ${task.id} [${task.status}] ${task.member}: ${clip(task.task, 200)}${task.dependsOn === undefined ? "" : ` (after ${task.dependsOn})`}`,
    )
    if (task.sessionID !== undefined) lines.push(`  session: ${task.sessionID}`)
    if (task.result !== undefined) lines.push(`  result: ${clip(task.result)}`)
    if (task.error !== undefined) lines.push(`  error: ${clip(task.error, 300)}`)
  }
  lines.push("Messages:")
  if (board.messages.length === 0) lines.push("- none")
  for (const message of board.messages) {
    lines.push(`- ${message.to === undefined ? "team" : message.to}: ${clip(message.text, 300)}`)
  }
  return lines.join("\n")
}

const listIDs = (tasks: ReadonlyArray<TeamTask>) => tasks.map((task) => task.id).join(", ")

/**
 * Marks pending tasks whose dependency failed or is blocked as blocked, repeating until
 * nothing changes. Running this in the same pass that records a failure lets dependents
 * settle immediately instead of waiting for the next `run`.
 */
const propagateBlocked = (board: TeamBoard) => {
  const byID = new Map(board.tasks.map((task) => [task.id, task]))
  const ready = () =>
    board.tasks.flatMap((task) => {
      if (task.status !== "pending" || task.dependsOn === undefined) return []
      const dependency = byID.get(task.dependsOn)
      if (dependency === undefined) return []
      if (dependency.status !== "failed" && dependency.status !== "blocked") return []
      task.status = "blocked"
      task.error = `Blocked by ${dependency.id}, which did not complete.`
      return [task]
    })
  const blocked: Array<TeamTask> = []
  let batch = ready()
  while (batch.length > 0) {
    blocked.push(...batch)
    batch = ready()
  }
  return blocked
}

/**
 * Explains why a run had nothing to do: an empty board, tasks still waiting on running
 * work, tasks waiting on work that has not started, or tasks a failed dependency has
 * permanently blocked. The last case names the blocking task ids so the model can see
 * that rerunning will never help.
 */
const noRunnableMessage = (board: TeamBoard): string => {
  const byID = new Map(board.tasks.map((task) => [task.id, task]))
  const blocked = board.tasks.filter((task) => task.status === "blocked")
  const waiting = board.tasks.filter(
    (task) =>
      task.status === "pending" && task.dependsOn !== undefined && byID.get(task.dependsOn)?.status === "running",
  )
  const lead = "No unblocked tasks to run."
  if (blocked.length === 0 && waiting.length === 0) {
    const pending = board.tasks.filter((task) => task.status === "pending")
    if (pending.length === 0) return `${lead} Assign work with \`assign\` first.`
    return `${lead} ${pending.length === 1 ? `Task ${listIDs(pending)} is` : `Tasks ${listIDs(pending)} are`} still waiting on tasks that have not run; run the ready tasks first.`
  }
  const notes: Array<string> = []
  if (blocked.length > 0) {
    const blockers = [...new Set(blocked.flatMap((task) => (task.dependsOn === undefined ? [] : [task.dependsOn])))]
    notes.push(
      `${blocked.length === 1 ? `Task ${blocked[0].id} is` : `Tasks ${listIDs(blocked)} are`} blocked by ${blockers.join(", ")}, which did not complete.`,
    )
  }
  if (waiting.length > 0) {
    const running = [...new Set(waiting.flatMap((task) => (task.dependsOn === undefined ? [] : [task.dependsOn])))]
    notes.push(
      `${waiting.length === 1 ? `Task ${waiting[0].id} is` : `Tasks ${listIDs(waiting)} are`} waiting on running ${running.length === 1 ? "task" : "tasks"} ${running.join(", ")}; run again when ${running.length === 1 ? "it finishes" : "they finish"}.`,
    )
  }
  return `${lead} ${notes.join(" ")}`
}

const noTeam = () =>
  new ToolFailure({ message: "No team exists for this session yet. Call this tool with action `create` first." })

const memberPrompt = (member: MemberInput, task: TeamTask) =>
  [
    `You are ${member.name}, the ${member.role} on a small team of agents.`,
    `Your task (${task.id}): ${task.task}`,
    "Work on it on your own and use your own tools. When you are done, reply with a concise report of what you did, what you found, and anything the rest of the team should know.",
  ].join("\n")

const assistantText = (message: SessionMessage.Assistant) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim()

const failureText = (error: unknown) =>
  error instanceof ToolFailure
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error)

export const Plugin = {
  id: "openplan.tool.team",
  effect: Effect.fn("TeamTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service

    // A member's subagent inherits the parent's model so the team works with the same
    // provider, except that persistent reasoning stays with the parent's own conversation.
    const inheritedModel = (parent: SessionSchema.Info) =>
      parent.model?.providerID === "openai" && parent.model.variant === "persistent"
        ? Model.Ref.make({ id: parent.model.id, providerID: parent.model.providerID })
        : parent.model

    // Spawns one member subagent the way `subagent` does: a child session under this one,
    // prompted with the task, awaited until idle, then read for its final assistant text.
    const runTask = (
      item: { task: TeamTask; member: MemberInput },
      parent: SessionSchema.Info,
      timeoutMs: number,
    ) =>
      Effect.gen(function* () {
        const agentID = item.member.agent ?? DEFAULT_AGENT
        const agent = yield* agents.resolve(agentID)
        if (agent === undefined)
          return yield* new ToolFailure({ message: `Unknown agent for member ${item.member.name}: ${agentID}` })
        if (agent.mode === "primary")
          return yield* new ToolFailure({ message: `Agent ${agentID} cannot run as a subagent` })
        const child = yield* sessions
          .create({
            parentID: parent.id,
            title: `${item.member.name}: ${item.task.task}`.slice(0, 80),
            agent: agent.id,
            model: inheritedModel(parent),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new ToolFailure({ message: `Unable to start a subagent for ${item.member.name}`, error }),
            ),
          )
        yield* sessions
          .prompt({ sessionID: child.id, text: memberPrompt(item.member, item.task) })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Unable to prompt subagent ${child.id}`, error }),
            ),
          )
        yield* SubagentWait.untilIdle(sessions, child.id, timeoutMs)
        const replies = yield* sessions
          .messages({ sessionID: child.id, limit: 1, order: "desc", type: "assistant" })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Unable to read subagent ${child.id}`, error }),
            ),
          )
        const reply = replies[0]
        if (reply === undefined || reply.type !== "assistant")
          return {
            taskID: item.task.id,
            task: item.task.task,
            member: item.member.name,
            status: "failed" as const,
            sessionID: child.id,
            error: "The subagent finished without a reply.",
          }
        if (reply.error !== undefined)
          return {
            taskID: item.task.id,
            task: item.task.task,
            member: item.member.name,
            status: "failed" as const,
            sessionID: child.id,
            error: reply.error.message,
          }
        return {
          taskID: item.task.id,
          task: item.task.task,
          member: item.member.name,
          status: "completed" as const,
          sessionID: child.id,
          result: assistantText(reply) || "(The subagent finished without any text.)",
        }
      })

    const createTeam = (members: ReadonlyArray<MemberInput>, sessionID: SessionSchema.ID, reset?: boolean) =>
      Effect.gen(function* () {
        if (members.length === 0)
          return yield* new ToolFailure({ message: "A team needs at least one member." })
        const names = new Set<string>()
        const normalized: Array<MemberInput> = []
        for (const member of members) {
          const memberName = member.name.trim()
          const role = member.role.trim()
          if (memberName === "" || role === "")
            return yield* new ToolFailure({ message: "Every member needs a non-empty name and role." })
          if (names.has(memberName))
            return yield* new ToolFailure({ message: `Duplicate team member name: ${memberName}` })
          names.add(memberName)
          normalized.push({
            name: memberName,
            role,
            ...(member.agent === undefined ? {} : { agent: member.agent.trim() }),
          })
        }
        const team = teamFor(sessionID)
        const board = yield* team.lock.withPermits(1)(
          Effect.gen(function* () {
            if (team.board.tasks.some((task) => task.status === "running"))
              return yield* new ToolFailure({ message: "A team is still running tasks; wait for `run` to finish." })
            const tasks = team.board.tasks.length
            const messages = team.board.messages.length
            if (reset !== true && (tasks > 0 || messages > 0))
              return yield* new ToolFailure({
                message: `This session's board already has ${tasks} task(s) and ${messages} message(s); creating a team would discard them, along with its ${team.board.members.length} member(s). Pass \`reset: true\` to discard the board, or keep working with the existing team.`,
              })
            team.board = { members: normalized, tasks: [], messages: [], nextTask: 1 }
            return render(team.board)
          }),
        )
        const message = `Created a team of ${normalized.length}: ${normalized.map((member) => member.name).join(", ")}.`
        return { output: { action: "create" as const, message, board, results: [] }, content: message }
      })

    const assignTask = (
      sessionID: SessionSchema.ID,
      input: { task: string; member: string; dependsOn?: string },
    ) =>
      Effect.gen(function* () {
        const team = teamOf(sessionID)
        if (team === undefined) return yield* noTeam()
        const task = input.task.trim()
        if (task === "") return yield* new ToolFailure({ message: "A task needs a description." })
        const dependsOn = input.dependsOn?.trim()
        const memberName = input.member.trim()
        return yield* team.lock.withPermits(1)(
          Effect.gen(function* () {
            const board = team.board
            const member = board.members.find((candidate) => candidate.name === memberName)
            if (member === undefined)
              return yield* new ToolFailure({
                message: `Unknown team member: ${memberName}. Members: ${board.members.map((candidate) => candidate.name).join(", ")}`,
              })
            if (dependsOn !== undefined && !board.tasks.some((candidate) => candidate.id === dependsOn))
              return yield* new ToolFailure({ message: `Unknown task id: ${dependsOn}` })
            // The whole board is re-sent on every call, so a board that grows without limit would grow the cost of
            // every later call with it.
            if (board.tasks.length >= MAX_TASKS)
              return yield* new ToolFailure({
                message: `This board already holds ${MAX_TASKS} tasks, which is its limit. Run or finish them, or start a new team with \`create\` and \`reset: true\`.`,
              })
            const id = `t${board.nextTask++}`
            board.tasks.push({
              id,
              task,
              member: member.name,
              status: "pending",
              ...(dependsOn === undefined ? {} : { dependsOn }),
            })
            const message = `Assigned ${id} to ${member.name}${dependsOn === undefined ? "" : `, after ${dependsOn}`}.`
            return {
              output: {
                action: "assign" as const,
                message,
                board: render(board),
                results: [],
              },
              content: `${message}\n\n${render(board)}`,
              metadata: { taskID: id },
            }
          }),
        )
      })

    const runTeam = (sessionID: SessionSchema.ID, only?: string, requestedTimeoutMs?: number) =>
      Effect.gen(function* () {
        const team = teamOf(sessionID)
        if (team === undefined) return yield* noTeam()
        const timeoutMs = SubagentWait.clamp(requestedTimeoutMs, DEFAULT_TASK_TIMEOUT_MS)
        const parent = yield* sessions
          .get(sessionID)
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Parent session not found: ${sessionID}`, error }),
            ),
          )
        const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
          Effect.mapError(
            (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
          ),
        )
        if (limit !== undefined)
          return yield* new ToolFailure({
            message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested teams.`,
          })

        // Claim the runnable tasks under the lock, then release it while the subagents work so
        // `status` and `message` stay responsive; results are written back under the lock.
        const prepared = yield* team.lock.withPermits(1)(
          Effect.gen(function* () {
            const board = team.board
            if (only !== undefined && !board.tasks.some((task) => task.id === only))
              return yield* new ToolFailure({ message: `Unknown task id: ${only}` })
            propagateBlocked(board)
            const byID = new Map(board.tasks.map((task) => [task.id, task]))
            const runnable: Array<{ task: TeamTask; member: MemberInput }> = []
            for (const task of board.tasks) {
              if (task.status !== "pending") continue
              if (only !== undefined && task.id !== only) continue
              const dependency = task.dependsOn === undefined ? undefined : byID.get(task.dependsOn)
              if (dependency !== undefined && dependency.status !== "completed") continue
              const member = board.members.find((candidate) => candidate.name === task.member)
              if (member === undefined) continue
              task.status = "running"
              runnable.push({ task: { ...task }, member: { ...member } })
            }
            return { runnable, board: render(board), noRunnable: noRunnableMessage(board) }
          }),
        )

        if (prepared.runnable.length === 0) {
          const message = prepared.noRunnable
          return { output: { action: "run" as const, message, board: prepared.board, results: [] }, content: message }
        }

        // A run that is interrupted or dies must not leave its claimed tasks stuck in `running`,
        // which would wedge the board; release them so they can be assigned or run again.
        const release = (ids: ReadonlyArray<string>) =>
          team.lock.withPermits(1)(
            Effect.sync(() => {
              for (const id of ids) {
                const task = team.board.tasks.find((candidate) => candidate.id === id)
                if (task === undefined || task.status !== "running") continue
                task.status = "failed"
                task.error = "The run was interrupted before this task finished."
              }
              propagateBlocked(team.board)
            }),
          )

        const results = yield* Effect.forEach(
          prepared.runnable,
          (item) =>
            runTask(item, parent, timeoutMs).pipe(
              Effect.result,
              Effect.map(
                (result): TaskResult =>
                  Result.isSuccess(result)
                    ? result.success
                    : {
                        taskID: item.task.id,
                        task: item.task.task,
                        member: item.member.name,
                        status: "failed",
                        error: failureText(result.failure),
                      },
              ),
            ),
          { concurrency: RUN_CONCURRENCY },
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : release(prepared.runnable.map((item) => item.task.id)),
          ),
        )

        const settled = yield* team.lock.withPermits(1)(
          Effect.sync(() => {
            for (const result of results) {
              const task = team.board.tasks.find((candidate) => candidate.id === result.taskID)
              if (task === undefined) continue
              task.status = result.status
              task.sessionID = result.sessionID
              task.result = result.result
              task.error = result.error
            }
            const blocked = propagateBlocked(team.board)
            return {
              board: render(team.board),
              waiting: team.board.tasks.filter((task) => task.status === "pending").length,
              blocked: blocked.length,
            }
          }),
        )

        const succeeded = results.filter((result) => result.status === "completed").length
        const message = [
          `Ran ${results.length} task(s): ${succeeded} completed, ${results.length - succeeded} failed.`,
          settled.waiting === 0 ? "" : ` ${settled.waiting} task(s) still pending.`,
          settled.blocked === 0 ? "" : ` ${settled.blocked} task(s) blocked by failed dependencies.`,
        ].join("")
        return {
          output: { action: "run" as const, message, board: settled.board, results },
          content: `${message}\n\n${settled.board}`,
          metadata: { completed: succeeded, failed: results.length - succeeded },
        }
      })

    const postMessage = (
      sessionID: SessionSchema.ID,
      input: { text: string; member?: string },
    ) =>
      Effect.gen(function* () {
        const team = teamOf(sessionID)
        if (team === undefined) return yield* noTeam()
        const text = input.text.trim()
        if (text === "") return yield* new ToolFailure({ message: "A message needs text." })
        const to = input.member
        return yield* team.lock.withPermits(1)(
          Effect.gen(function* () {
            const board = team.board
            if (to !== undefined && !board.members.some((member) => member.name === to))
              return yield* new ToolFailure({
                message: `Unknown team member: ${to}. Members: ${board.members.map((member) => member.name).join(", ")}`,
              })
            // The board is re-sent on every call, so old messages are dropped rather than growing it forever.
            if (board.messages.length >= MAX_MESSAGES) board.messages.splice(0, board.messages.length - MAX_MESSAGES + 1)
            board.messages.push({ ...(to === undefined ? {} : { to }), text })
            const message = `Posted to ${to ?? "the whole team"}.`
            return {
              output: { action: "message" as const, message, board: render(board), results: [] },
              content: `${message}\n\n${render(board)}`,
            }
          }),
        )
      })

    const status = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const team = teamOf(sessionID)
        if (team === undefined) {
          const board = render({ members: [], tasks: [], messages: [], nextTask: 1 })
          return { output: { action: "status" as const, message: board, board, results: [] }, content: board }
        }
        return yield* team.lock.withPermits(1)(
          Effect.sync(() => {
            const board = render(team.board)
            const counts = team.board.tasks.reduce<Record<string, number>>((totals, task) => {
              totals[task.status] = (totals[task.status] ?? 0) + 1
              return totals
            }, {})
            const summary = Object.entries(counts)
              .map(([state, count]) => `${count} ${state}`)
              .join(", ")
            const message = `Team status: ${team.board.members.length} member(s), ${team.board.tasks.length} task(s)${summary === "" ? "" : ` (${summary})`}.`
            return { output: { action: "status" as const, message, board, results: [] }, content: board }
          }),
        )
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Run a small team of agents against a shared task board.",
            "",
            "`create` starts a team for this session with named members and roles; it refuses to replace a board that still has tasks or messages unless `reset: true` is passed. `assign` puts a task on the board for a member, optionally after another task id; `run` executes every unblocked task as a subagent (up to 4 at a time) and returns each task's result; `status` renders the board; `message` posts a note to a member or the whole team.",
            "",
            "State belongs to this session. A task whose dependency is still running stays pending, so call `run` again after it finishes; when a dependency fails, its dependents are marked blocked in the same run and never run.",
          ].join("\n"),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission
                .assert({
                  action: name,
                  resources: ["*"],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to use the team board", error })))
              switch (input.action) {
                case "create":
                  return yield* createTeam(input.members, context.sessionID, input.reset)
                case "assign":
                  return yield* assignTask(context.sessionID, input)
                case "run":
                  return yield* runTeam(context.sessionID, input.id, input.timeoutMs)
                case "status":
                  return yield* status(context.sessionID)
                case "message":
                  return yield* postMessage(context.sessionID, input)
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to use the team board", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
