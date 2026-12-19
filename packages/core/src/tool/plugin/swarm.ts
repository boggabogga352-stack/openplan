/**
 * Model-facing swarm: dependency-aware, budgeted, reviewable parallel subagents.
 *
 * This composes the Nexus engines. A swarm keeps a task graph plus a shared blackboard,
 * routes each task to the best-fitting subagent, runs only conflict-free tasks together
 * under adaptive concurrency, retries a failure once with the error as feedback, meters
 * tokens against a budget, and can end with an independent review pass whose findings
 * stay on the board for later runs.
 *
 * State is session-scoped and lives for the process lifetime (like `team`), because a
 * board is meaningless outside the conversation that created it.
 */
export * as SwarmTool from "./swarm.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { Duration, Effect, Exit, Option, Schema, Semaphore } from "effect"
import { Agent as AgentDomain } from "../../agent.js"
import { Config } from "../../config.js"
import { Budget } from "../../nexus/budget.js"
import { classify, rankAgents } from "../../nexus/capability.js"
import { rank as rankMemory } from "../../nexus/memory.js"
import { Quality } from "../../autonomy/quality/index.js"
import { planWaves } from "../../nexus/conflict.js"
import { WorkGraph } from "../../nexus/graph.js"
import { buildBrief, extractFindings, mergeReports } from "../../nexus/handoff.js"
import { AdaptiveConcurrency } from "../../nexus/scheduler.js"
import { NexusState } from "../../nexus/state.js"
import { NexusTelemetry } from "../../nexus/telemetry.js"
import { oneLine, truncate } from "../../nexus/text.js"
import { aggregateFindings } from "../../nexus/vote.js"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import type { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentDepth } from "../../session/subagent-depth.js"

export const name = "swarm"

const DEFAULT_AGENT = "general"
const MAX_TASKS = 40
const MAX_FINDINGS = 40
const MAX_ATTEMPTS = 2
const MAX_TIMEOUTS = 2
const TASK_BUDGET_TOKENS = 8_000
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const MIN_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 30 * 60_000

const clampTimeout = (ms: number | undefined, fallback: number) =>
  ms === undefined ? fallback : Math.max(MIN_TIMEOUT_MS, Math.min(ms, MAX_TIMEOUT_MS))

const timeoutError = (ms: number, stopped: boolean) =>
  stopped
    ? `Timed out after ${Math.round(ms / 1000)}s`
    : `Timed out after ${Math.round(ms / 1000)}s (the subagent could not be stopped and may still be running)`

const TaskInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({ description: 'Short id such as "t1". Generated when omitted.' }),
  title: Schema.String.annotate({ description: "A single concrete outcome for one agent" }),
  role: Schema.optionalKey(Schema.String).annotate({
    description: 'Optional role label, such as "researcher", "builder", or "tester"',
  }),
  agent: Schema.optionalKey(Schema.String).annotate({
    description: "Run as this subagent. Omit to let the swarm route the task to the best available specialist.",
  }),
  deps: Schema.optionalKey(Schema.Array(Schema.String)),
  files: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Files this task will edit. Used to keep conflicting tasks out of the same parallel wave.",
  }),
  timeoutMs: Schema.optionalKey(Schema.Number).annotate({
    description: "Per-task timeout in milliseconds, 30s to 30min. Defaults to the swarm timeout.",
  }),
})
export type TaskInput = typeof TaskInput.Type

export const Input = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    objective: Schema.String.annotate({ description: "What the swarm as a whole must achieve" }),
    tasks: Schema.Array(TaskInput),
    concurrency: Schema.optionalKey(Schema.Number).annotate({ description: "Maximum parallel agents, 1-8" }),
    budget: Schema.optionalKey(
      Schema.Struct({
        tokens: Schema.optionalKey(Schema.Number),
        cost: Schema.optionalKey(Schema.Number),
      }),
    ),
    reset: Schema.optionalKey(Schema.Boolean),
    timeoutMs: Schema.optionalKey(Schema.Number).annotate({
      description: "Default timeout per task in milliseconds, 30s to 30min",
    }),
  }),
  Schema.Struct({
    action: Schema.Literal("run"),
    id: Schema.optionalKey(Schema.String).annotate({ description: "Run only this task" }),
  }),
  Schema.Struct({
    action: Schema.Literal("review"),
    agent: Schema.optionalKey(Schema.String).annotate({ description: "Reviewer subagent; routed when omitted" }),
  }),
  Schema.Struct({
    action: Schema.Literal("message"),
    text: Schema.String.annotate({ description: "A finding every later task should see" }),
  }),
  Schema.Struct({
    action: Schema.Literal("status"),
  }),
])
export type Input = typeof Input.Type

export const TaskOutcome = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["completed", "failed"]),
  sessionID: Schema.optionalKey(SessionSchema.ID),
  result: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  timedOut: Schema.optionalKey(Schema.Boolean),
  tokens: Schema.Number,
  durationMs: Schema.Number,
})
export type TaskOutcome = typeof TaskOutcome.Type

export const Output = Schema.Struct({
  action: Schema.Literals(["start", "run", "review", "message", "status"]),
  message: Schema.String,
  board: Schema.String,
  results: Schema.Array(TaskOutcome),
  findings: Schema.Array(Schema.String),
  budget: Schema.String,
})
export type Output = typeof Output.Type

type Finding = { author: string; text: string }

type Swarm = {
  objective: string
  graph: WorkGraph
  files: Map<string, string[]>
  timeouts: Map<string, number>
  timeoutMs: number
  findings: Finding[]
  budget: Budget
  controller: AdaptiveConcurrency
  maxConcurrency: number
  readonly lock: Semaphore.Semaphore
}

type Worker = { id: string; title: string; role?: string; agent?: string; files: string[]; timeoutMs: number }

const swarms = new Map<SessionSchema.ID, Swarm>()

const clip = (text: string, limit = 500) => truncate(oneLine(text), limit)

const assistantText = (message: SessionMessage.Assistant) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim()

const budgetLine = (swarm: Swarm) => {
  const snapshot = swarm.budget.snapshot()
  const remaining = swarm.budget.remaining()
  const tokens = remaining.tokens === undefined ? "∞" : Math.max(0, Math.round(remaining.tokens)).toLocaleString("en-US")
  const cost = remaining.cost === undefined ? "∞" : `$${Math.max(0, remaining.cost).toFixed(4)}`
  return `Budget ${snapshot.status} at ${Math.round(snapshot.ratio * 100)}% (remaining ${tokens} tokens, ${cost}).`
}

const render = (swarm: Swarm) =>
  [
    `Swarm objective: ${swarm.objective}`,
    swarm.graph.render(),
    `Findings (${swarm.findings.length}):`,
    ...(swarm.findings.length === 0
      ? ["- none"]
      : swarm.findings.map((finding) => `- ${finding.author}: ${clip(finding.text, 300)}`)),
    budgetLine(swarm),
  ].join("\n")

/** Shared context every worker sees: prior findings and finished work, bounded. */
const blackboard = (swarm: Swarm, exclude?: string) => {
  const done = swarm.graph
    .nodes()
    .filter((node) => node.state === "completed" && node.id !== exclude && node.result !== undefined)
    .map((node) => `${node.id} (${node.title}): ${clip(node.result ?? "", 400)}`)
  return {
    findings: truncate(swarm.findings.map((finding) => `${finding.author}: ${finding.text}`).join("\n"), 2000),
    results: truncate(done.join("\n"), 2400),
  }
}

const taskPrompt = (swarm: Swarm, task: Worker) => {
  const context = blackboard(swarm, task.id)
  return buildBrief(
    {
      goal: task.title,
      ...(task.role === undefined ? {} : { role: task.role }),
      constraints: [
        "Work only on this task; other agents own the rest of the objective.",
        task.files.length === 0
          ? "Prefer the smallest edit that satisfies the task."
          : `Claimed files: ${task.files.join(", ")}. Do not edit files outside this set.`,
      ],
      acceptance: [
        "State exactly what you changed or found.",
        "Say how you verified it, or state clearly what remains unverified.",
      ],
      context: [
        { label: "Objective", text: swarm.objective },
        ...(context.findings === "" ? [] : [{ label: "Shared findings", text: context.findings }]),
        ...(context.results === "" ? [] : [{ label: "Completed tasks", text: context.results }]),
      ],
      files: task.files,
    },
    { maxTokens: 1800 },
  )
}

/** Routes a task to the best available subagent when the caller did not name one. */
const route = (title: string, agents: ReadonlyArray<AgentDomain.Info>) => {
  const available = agents.filter((agent) => agent.mode !== "primary" && !agent.hidden)
  if (available.length === 0) return DEFAULT_AGENT
  const profile = classify(title)
  const ranked = rankAgents(
    profile,
    available.map((agent) => ({
      id: agent.id,
      tags: (agent.description ?? "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length > 2),
      strengths: [profile.kind],
      cost: 0.5,
      latency: 0.5,
      quality: 0.6,
    })),
  )
  const best = ranked[0]?.agent.id
  return best === undefined ? DEFAULT_AGENT : String(best)
}

export const Plugin = {
  id: "openplan.tool.swarm",
  effect: Effect.fn("SwarmTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* AgentDomain.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const kv = yield* KV.Service

    // A worker inherits the parent's model so the swarm stays on one provider, except that
    // persistent reasoning stays with the parent's own conversation.
    const inheritedModel = (parent: SessionSchema.Info) =>
      parent.model?.providerID === "openai" && parent.model.variant === "persistent"
        ? { id: parent.model.id, providerID: parent.model.providerID }
        : parent.model

    const spawn = (input: {
      swarm: Swarm
      parent: SessionSchema.Info
      task: Worker
      note?: string
      feedback?: string
    }): Effect.Effect<TaskOutcome, ToolFailure> =>
      Effect.gen(function* () {
        const agentID = input.task.agent ?? route(input.task.title, yield* agents.list())
        const agent = yield* agents.resolve(agentID)
        if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${agentID}` })
        if (agent.mode === "primary")
          return yield* new ToolFailure({ message: `Agent ${agentID} cannot run as a subagent` })
        const started = Date.now()
        const charge = (sessionID: SessionSchema.ID) =>
          Effect.gen(function* () {
            const info = yield* sessions.get(sessionID).pipe(Effect.orElseSucceed(() => undefined))
            const tokens = info === undefined ? 0 : info.tokens.input + info.tokens.output + info.tokens.reasoning
            const cost = info === undefined ? 0 : Number(info.cost)
            // Settle rather than spend: actual usage must be recorded even when it overshoots the ceiling,
            // otherwise an over-budget task would fail admission forever while the ratio never moves.
            input.swarm.budget.settle({ id: `charge-${sessionID}`, tokens: 0, cost: 0 }, { tokens, cost })
            return tokens
          })
        const child = yield* sessions
          .create({
            parentID: input.parent.id,
            title: `${input.task.id}: ${input.task.title}`.slice(0, 80),
            agent: agent.id,
            model: inheritedModel(input.parent),
          })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Unable to start a subagent for ${input.task.id}`, error }),
            ),
          )
        const prompt = [
          `You are ${input.task.role ?? "a specialist"} working as one agent in a swarm.`,
          taskPrompt(input.swarm, input.task),
          ...(input.note === undefined ? [] : ["", input.note]),
          ...(input.feedback === undefined
            ? []
            : ["", "## Previous attempt failed", input.feedback, "Fix the cause rather than repeating the attempt."]),
        ].join("\n")
        yield* sessions
          .prompt({ sessionID: child.id, text: prompt })
          .pipe(Effect.mapError((error) => new ToolFailure({ message: `Unable to prompt subagent ${child.id}`, error })))
        const waited = yield* sessions
          .wait(child.id)
          .pipe(
            Effect.timeoutOption(Duration.millis(input.task.timeoutMs)),
            Effect.mapError((error) => new ToolFailure({ message: `Subagent ${child.id} did not finish`, error })),
          )
        // The child keeps working past its deadline, so stop it before metering what it spent.
        if (Option.isNone(waited)) {
          const stopped = yield* sessions.interrupt(child.id)
          const tokens = yield* charge(child.id)
          const durationMs = Date.now() - started
          input.swarm.controller.onTimeout()
          yield* NexusTelemetry.increment(kv, "swarm.task.timeouts")
          return {
            id: input.task.id,
            title: input.task.title,
            status: "failed" as const,
            sessionID: child.id,
            error: timeoutError(input.task.timeoutMs, stopped),
            timedOut: true,
            tokens,
            durationMs,
          }
        }
        const replies = yield* sessions
          .messages({ sessionID: child.id, limit: 1, order: "desc", type: "assistant" })
          .pipe(Effect.mapError((error) => new ToolFailure({ message: `Unable to read subagent ${child.id}`, error })))
        const tokens = yield* charge(child.id)
        const durationMs = Date.now() - started
        const reply = replies[0]
        if (reply === undefined || reply.type !== "assistant")
          return {
            id: input.task.id,
            title: input.task.title,
            status: "failed" as const,
            sessionID: child.id,
            error: "The subagent finished without a reply.",
            tokens,
            durationMs,
          }
        if (reply.error !== undefined)
          return {
            id: input.task.id,
            title: input.task.title,
            status: "failed" as const,
            sessionID: child.id,
            error: reply.error.message,
            tokens,
            durationMs,
          }
        input.swarm.controller.onSuccess(durationMs)
        yield* NexusTelemetry.observe(kv, "swarm.task.duration_ms", durationMs)
        return {
          id: input.task.id,
          title: input.task.title,
          status: "completed" as const,
          sessionID: child.id,
          result: assistantText(reply) || "(The subagent finished without any text.)",
          tokens,
          durationMs,
        }
      }).pipe(Effect.onExit(() => Effect.sync(() => input.swarm.controller.onSettle())))

    const start = (
      input: { action: "start"; objective: string; tasks: ReadonlyArray<TaskInput>; concurrency?: number; budget?: { tokens?: number; cost?: number }; reset?: boolean; timeoutMs?: number },
      sessionID: SessionSchema.ID,
    ) =>
      Effect.gen(function* () {
        if (input.tasks.length === 0) return yield* new ToolFailure({ message: "A swarm needs at least one task." })
        if (input.tasks.length > MAX_TASKS)
          return yield* new ToolFailure({ message: `A swarm supports at most ${MAX_TASKS} tasks.` })
        const existing = swarms.get(sessionID)
        if (existing !== undefined && input.reset !== true && existing.graph.nodes().length > 0)
          return yield* new ToolFailure({
            message:
              "This session already has a swarm. Use `run`/`status`, or pass `reset: true` to replace it and lose its results.",
          })
        const built = yield* Effect.try({
          try: () => {
            const used = new Set<string>()
            const generated = () => {
              let index = used.size + 1
              while (used.has(`t${index}`)) index++
              return `t${index}`
            }
            const tasks = input.tasks.map((task) => {
              const id = task.id?.trim() || generated()
              if (used.has(id)) throw new Error(`Duplicate task id: ${id}`)
              used.add(id)
              return { ...task, id, title: oneLine(task.title) }
            })
            return {
              graph: new WorkGraph(
                tasks.map((task) => ({
                  id: task.id,
                  title: task.title,
                  ...(task.role === undefined ? {} : { role: task.role }),
                  deps: task.deps ?? [],
                })),
              ),
              tasks,
            }
          },
          catch: (error) => new ToolFailure({ message: "Invalid task graph", error }),
        })
        const maxConcurrency = Math.max(1, Math.min(input.concurrency ?? 4, 8))
        const timeoutMs = clampTimeout(input.timeoutMs, DEFAULT_TIMEOUT_MS)
        const swarm: Swarm = {
          objective: oneLine(input.objective),
          graph: built.graph,
          files: new Map(
            built.tasks.map((task) => [
              task.id,
              (task.files ?? []).map((file) => oneLine(file)).filter((file) => file !== ""),
            ]),
          ),
          timeouts: new Map(built.tasks.map((task) => [task.id, clampTimeout(task.timeoutMs, timeoutMs)])),
          timeoutMs,
          findings: [],
          budget: new Budget({
            ...(input.budget?.tokens === undefined ? {} : { tokens: input.budget.tokens }),
            ...(input.budget?.cost === undefined ? {} : { cost: input.budget.cost }),
          }),
          controller: new AdaptiveConcurrency({ min: 1, max: maxConcurrency, initial: Math.min(2, maxConcurrency) }),
          maxConcurrency,
          lock: Semaphore.makeUnsafe(1),
        }
        // Seed the board with durable project knowledge so a fresh swarm does not repeat known mistakes.
        const memories = yield* NexusState.loadMemory(kv)
        const relevant = rankMemory(memories, {
          text: swarm.objective,
          limit: 5,
          now: Date.now(),
        })
        swarm.findings.push(...relevant.map((entry) => ({ author: "memory", text: entry.text })))
        swarms.set(sessionID, swarm)
        yield* NexusTelemetry.increment(kv, "swarm.starts")
        const ready = swarm.graph.ready().map((node) => node.id)
        return {
          output: {
            action: "start" as const,
            message: `Swarm ready with ${swarm.graph.nodes().length} task(s) and up to ${maxConcurrency} parallel agents. Runnable now: ${ready.join(", ") || "none"}.`,
            board: render(swarm),
            results: [],
            findings: [],
            budget: budgetLine(swarm),
          },
          content: `${render(swarm)}\n\nRunnable now: ${ready.join(", ") || "none"}. Call \`run\` to execute the first wave.`,
        }
      })

    const run = (swarm: Swarm, parent: SessionSchema.Info, only: string | undefined) =>
      Effect.gen(function* () {
        if (only !== undefined && swarm.graph.get(only) === undefined)
          return yield* new ToolFailure({ message: `Unknown task id: ${only}` })

        const prepared = yield* swarm.lock.withPermits(1)(
          Effect.gen(function* () {
            swarm.graph.propagateBlocked()
            const ready = swarm.graph.ready()
            const candidates = only === undefined ? ready : ready.filter((node) => node.id === only)
            // Conflicts only constrain a wave, never the whole run: unrelated tasks still parallelize.
            const claims = candidates.flatMap((node) =>
              (swarm.files.get(node.id) ?? []).map((path) => ({ task: node.id, path, mode: "write" as const })),
            )
            const filed = candidates.filter((node) => (swarm.files.get(node.id) ?? []).length > 0)
            const wave =
              filed.length <= 1
                ? filed.map((node) => node.id)
                : (planWaves(claims).waves[0] ?? []).filter((id) => filed.some((node) => node.id === id))
            const runnable = candidates.filter(
              (node) => (swarm.files.get(node.id) ?? []).length === 0 || wave.includes(node.id),
            )
            for (const node of runnable) swarm.graph.start(node.id)
            return { runnable: runnable.map((node) => ({ ...node })), board: render(swarm) }
          }),
        )

        if (prepared.runnable.length === 0)
          return {
            output: {
              action: "run" as const,
              message: "No runnable tasks. Finish or retry the tasks currently running or blocked.",
              board: prepared.board,
              results: [],
              findings: swarm.findings.map((finding) => finding.text),
              budget: budgetLine(swarm),
            },
            content: prepared.board,
          }

        const release = (ids: ReadonlyArray<string>) =>
          swarm.lock.withPermits(1)(
            Effect.sync(() => {
              for (const id of ids) {
                if (swarm.graph.get(id)?.state !== "running") continue
                swarm.graph.fail(id, "The run was interrupted before this task finished.")
              }
              swarm.graph.propagateBlocked()
            }),
          )

        const concurrency = Math.max(1, Math.min(swarm.controller.limit(), prepared.runnable.length, swarm.maxConcurrency))
        const results = yield* Effect.forEach(
          prepared.runnable,
          (node) => {
            const task: Worker = {
              id: node.id,
              title: node.title,
              ...(node.role === undefined ? {} : { role: node.role }),
              files: swarm.files.get(node.id) ?? [],
              timeoutMs: swarm.timeouts.get(node.id) ?? swarm.timeoutMs,
            }
            if (!swarm.budget.affordable({ tokens: TASK_BUDGET_TOKENS }))
              return Effect.succeed<TaskOutcome>({
                id: node.id,
                title: node.title,
                status: "failed",
                error: "Budget exhausted before this task started.",
                tokens: 0,
                durationMs: 0,
              })
            swarm.controller.onStart()
            return Effect.gen(function* () {
              let outcome = yield* spawn({ swarm, parent, task })
              // One retry at most, and a task that timed out twice is final rather than retried
              // again: a hung child must not pin the wave behind an unbounded retry loop.
              let timeouts = outcome.timedOut === true ? 1 : 0
              let attempts = 1
              while (
                outcome.status === "failed" &&
                attempts < MAX_ATTEMPTS &&
                timeouts < MAX_TIMEOUTS &&
                swarm.budget.status() !== "exhausted"
              ) {
                attempts += 1
                outcome = yield* spawn({
                  swarm,
                  parent,
                  task,
                  feedback: outcome.error ?? "The previous attempt failed without a message.",
                })
                if (outcome.timedOut === true) timeouts += 1
              }
              if (outcome.status === "failed" || outcome.result === undefined) return outcome
              // A model-free rubric catch: a result that is vague or incomplete gets one more pass with
              // concrete improvements, which is cheaper than a reviewer discovering it later.
              const grade = Quality.score(outcome.result, { task: outcome.title })
              yield* NexusTelemetry.observe(kv, "swarm.task.quality", grade.total).pipe(Effect.ignore)
              if (grade.verdict === "accept" || attempts >= MAX_ATTEMPTS || swarm.budget.status() === "exhausted")
                return outcome
              if (grade.improvements.length === 0) return outcome
              return yield* spawn({
                swarm,
                parent,
                task,
                feedback: [
                  "The previous report was too thin to hand back:",
                  ...grade.improvements.map((improvement) => `- ${improvement}`),
                  "Redo the task and report the concrete work and its verification.",
                ].join("\n"),
              })
            })
          },
          { concurrency },
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : release(prepared.runnable.map((node) => node.id)),
          ),
        )

        const settled = yield* swarm.lock.withPermits(1)(
          Effect.sync(() => {
            for (const result of results) {
              if (result.status === "completed") swarm.graph.complete(result.id, result.result)
              else swarm.graph.fail(result.id, result.error ?? "Failed")
            }
            const blocked = swarm.graph.propagateBlocked()
            return { blocked: blocked.length, board: render(swarm) }
          }),
        )
        const completed = results.filter((result) => result.status === "completed").length
        yield* NexusTelemetry.increment(kv, "swarm.tasks.completed", completed)
        yield* NexusTelemetry.increment(kv, "swarm.tasks.failed", results.length - completed)
        const message = [
          `Ran ${results.length} task(s): ${completed} completed, ${results.length - completed} failed.`,
          settled.blocked === 0 ? "" : ` ${settled.blocked} dependent(s) blocked.`,
        ].join("")
        return {
          output: {
            action: "run" as const,
            message,
            board: settled.board,
            results,
            findings: swarm.findings.map((finding) => finding.text),
            budget: budgetLine(swarm),
          },
          content: `${message}\n\n${settled.board}`,
        }
      })

    const review = (swarm: Swarm, parent: SessionSchema.Info, agentID: string | undefined) =>
      Effect.gen(function* () {
        const nodes = swarm.graph.nodes().filter((node) => node.state === "completed" && node.result !== undefined)
        if (nodes.length === 0) return yield* new ToolFailure({ message: "Nothing has completed yet to review." })
        const merged = mergeReports(
          nodes.map((node) => ({ author: node.id, text: node.result ?? "" })),
          2000,
        )
        const outcome = yield* spawn({
          swarm,
          parent,
          task: {
            id: "review",
            title: `Review the swarm's work on: ${swarm.objective}`,
            role: "reviewer",
            ...(agentID === undefined ? {} : { agent: agentID }),
            files: [],
            timeoutMs: swarm.timeoutMs,
          },
          note: [
            "## Work to review",
            merged,
            "",
            "Be adversarial but specific: name files, behaviours, missing tests, and regressions. Run the `verify` and `impact` tools where they apply, and cite what you actually ran. If the work is sound, say so plainly.",
          ].join("\n"),
        })
        if (outcome.status === "failed") return yield* new ToolFailure({ message: outcome.error ?? "Review failed." })
        const findings = aggregateFindings([{ author: "review", findings: extractFindings(outcome.result ?? "") }])
        yield* swarm.lock.withPermits(1)(
          Effect.sync(() => {
            for (const finding of findings) swarm.findings.push({ author: "review", text: finding.text })
            if (swarm.findings.length > MAX_FINDINGS) swarm.findings.splice(0, swarm.findings.length - MAX_FINDINGS)
          }),
        )
        const message =
          findings.length === 0
            ? "Review finished with no blocking findings."
            : `Review finished with ${findings.length} finding(s).`
        return {
          output: {
            action: "review" as const,
            message,
            board: render(swarm),
            results: [outcome],
            findings: swarm.findings.map((finding) => finding.text),
            budget: budgetLine(swarm),
          },
          content: `${outcome.result ?? ""}\n\n${render(swarm)}`,
        }
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Fan work out across a swarm of subagents with dependencies, budget, and review.",
            "",
            "`start` takes an objective and a task graph; tasks may depend on each other and may claim files. `run` executes the next conflict-free wave in parallel, routing each task to the best-fitting subagent, injecting shared findings and completed results into every brief, retrying a failure once with the error as feedback, grading each result against a rubric and asking for one revision when it is too thin, and metering tokens against the budget. `review` spawns an independent reviewer over all completed work and posts its findings. `message` adds a finding to the shared board. `status` renders the graph, findings, and budget.",
            "",
            "Prefer this over ad-hoc subagent calls when the work has more than two independent parts or when edits could collide. Dependencies are hard: a task never starts before its deps complete.",
            "",
            "Each task is bounded by a timeout (30s to 30min, per task or swarm-wide); a subagent that overruns it is stopped and its task fails, so one hung agent cannot stall the wave.",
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
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to run the swarm", error })))

              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Parent session not found", error })))

              if (input.action === "start") return yield* start(input, context.sessionID)

              const swarm = swarms.get(context.sessionID)
              if (swarm === undefined)
                return yield* new ToolFailure({
                  message: "No swarm exists for this session yet. Call this tool with action `start` first.",
                })

              if (input.action === "status")
                return {
                  output: {
                    action: "status" as const,
                    message: budgetLine(swarm),
                    board: render(swarm),
                    results: [],
                    findings: swarm.findings.map((finding) => finding.text),
                    budget: budgetLine(swarm),
                  },
                  content: render(swarm),
                }

              if (input.action === "message") {
                const text = oneLine(input.text)
                if (text === "") return yield* new ToolFailure({ message: "A finding needs text." })
                yield* swarm.lock.withPermits(1)(
                  Effect.sync(() => {
                    swarm.findings.push({ author: "parent", text })
                    if (swarm.findings.length > MAX_FINDINGS)
                      swarm.findings.splice(0, swarm.findings.length - MAX_FINDINGS)
                  }),
                )
                return {
                  output: {
                    action: "message" as const,
                    message: "Finding posted for later tasks.",
                    board: render(swarm),
                    results: [],
                    findings: swarm.findings.map((finding) => finding.text),
                    budget: budgetLine(swarm),
                  },
                  content: render(swarm),
                }
              }

              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested swarms.`,
                })

              if (input.action === "review") return yield* review(swarm, parent, input.agent)
              return yield* run(swarm, parent, input.id)
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to run the swarm", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
