/**
 * Model-facing planning leaf: a durable dependency graph of work items.
 *
 * Unlike a flat todo list, every item may declare dependencies, so the model can see
 * which tasks are runnable in parallel, which are blocked, and which chain is on the
 * critical path. The graph is stored per session in `KV` and survives restarts.
 */
export * as PlanTool from "./plan.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { fromJSON, WorkGraph } from "../../nexus/graph.js"
import { NexusState } from "../../nexus/state.js"
import { oneLine } from "../../nexus/text.js"

export const name = "plan"

const TaskInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({
    description: 'Short id such as "t1". Generated when omitted.',
  }),
  title: Schema.String.annotate({ description: "What must be done, phrased as a concrete outcome" }),
  role: Schema.optionalKey(Schema.String).annotate({
    description: 'Who should do it, such as "builder", "reviewer", or "researcher"',
  }),
  deps: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Ids of tasks that must complete before this one starts",
  }),
})

export const Input = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create"),
    objective: Schema.String.annotate({ description: "The outcome the whole plan achieves" }),
    tasks: Schema.Array(TaskInput).annotate({ description: "The initial task graph" }),
    reset: Schema.optionalKey(Schema.Boolean).annotate({ description: "Replace an existing plan" }),
  }),
  Schema.Struct({
    action: Schema.Literal("add"),
    tasks: Schema.Array(TaskInput).annotate({ description: "Tasks to append to the plan" }),
  }),
  Schema.Struct({
    action: Schema.Literal("next"),
    limit: Schema.optionalKey(Schema.Number).annotate({ description: "Maximum ids to return" }),
  }),
  Schema.Struct({
    action: Schema.Literal("start"),
    id: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("complete"),
    id: Schema.String,
    result: Schema.optionalKey(Schema.String).annotate({ description: "What was produced, in one or two lines" }),
  }),
  Schema.Struct({
    action: Schema.Literal("fail"),
    id: Schema.String,
    error: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("retry"),
    id: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("note"),
    text: Schema.String.annotate({ description: "A fact later tasks should know" }),
  }),
  Schema.Struct({
    action: Schema.Literal("status"),
  }),
  Schema.Struct({
    action: Schema.Literal("export"),
  }),
  Schema.Struct({
    action: Schema.Literal("import"),
    text: Schema.String.annotate({
      description: "Markdown checklist plus ```json block produced by action `export`",
    }),
    reset: Schema.optionalKey(Schema.Boolean).annotate({ description: "Replace an existing plan" }),
  }),
])
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  action: Schema.Literals([
    "create",
    "add",
    "next",
    "start",
    "complete",
    "fail",
    "retry",
    "note",
    "status",
    "export",
    "import",
  ]),
  message: Schema.String,
  plan: Schema.String,
  ready: Schema.Array(Schema.String),
  wave: Schema.Array(Schema.String),
  criticalPath: Schema.Array(Schema.String),
  progress: Schema.Number,
  exported: Schema.optionalKey(Schema.String).annotate({
    description: "Markdown checklist plus JSON block produced by action `export`",
  }),
})
export type Output = typeof Output.Type

const MAX_NOTES = 20

const hydrate = (nodes: ReadonlyArray<NexusState.PlanNode>) => fromJSON(nodes)

/** Returns blocked nodes to pending once no dependency is failed or blocked any more. */
const rebalance = (nodes: ReadonlyArray<NexusState.PlanNode>) => {
  const byID = new Map(nodes.map((node) => [node.id, { ...node, deps: [...node.deps] }]))
  let changed = true
  while (changed) {
    changed = false
    for (const node of byID.values()) {
      if (node.state !== "blocked") continue
      const stuck = node.deps.some((id) => {
        const dependency = byID.get(id)
        return dependency !== undefined && (dependency.state === "failed" || dependency.state === "blocked")
      })
      if (stuck) continue
      node.state = "pending"
      node.error = undefined
      changed = true
    }
  }
  return [...byID.values()]
}

const view = (input: {
  action: Output["action"]
  message: string
  plan: NexusState.Plan
  graph: WorkGraph
  exported?: string
}) => ({
  output: {
    action: input.action,
    message: input.message,
    plan: NexusState.renderPlan(input.plan),
    ready: input.graph.ready().map((node) => node.id),
    wave: input.graph.waves()[0] ?? [],
    criticalPath: input.graph.criticalPath(),
    progress: input.graph.stats().progress,
    ...(input.exported === undefined ? {} : { exported: input.exported }),
  },
  content: input.exported ?? `${input.message}\n\n${NexusState.renderPlan(input.plan)}`,
})

const STATE_MARKERS: Record<NexusState.PlanNode["state"], string> = {
  pending: "[ ]",
  running: "[>]",
  completed: "[x]",
  failed: "[!]",
  blocked: "[-]",
}

const JSON_BLOCK = /(?:^|\n)[ \t]*```json[^\n]*\n([\s\S]*?)\n[ \t]*```[ \t]*(?:\n|$)/

const decodePlan = Schema.decodeUnknownOption(NexusState.PlanSchema)
const decodeJSON = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Renders the plan for review outside the session, followed by a JSON block that `import` reads back. */
const exportPlan = (plan: NexusState.Plan) => {
  const lines = [`# Plan: ${oneLine(plan.objective)}`, ""]
  for (const node of plan.nodes) {
    const role = node.role === undefined ? "" : ` @${node.role}`
    const deps = node.deps.length === 0 ? "" : ` (after ${node.deps.join(", ")})`
    const attempts = node.attempts > 1 ? ` \u00b7 attempt ${node.attempts}` : ""
    lines.push(`- ${STATE_MARKERS[node.state]} ${node.id}${role}: ${oneLine(node.title)}${deps}${attempts}`)
    if (node.result !== undefined) lines.push(`  - result: ${oneLine(node.result)}`)
    if (node.error !== undefined) lines.push(`  - error: ${oneLine(node.error)}`)
  }
  if (plan.notes.length > 0) lines.push("", "## Notes", ...plan.notes.map((note) => `- ${oneLine(note)}`))
  lines.push("", "```json", JSON.stringify(plan), "```")
  return lines.join("\n")
}

/** Validates exported text and rebuilds its graph, so an invalid import never reaches `KV`. */
const parseImport = (text: string) =>
  Effect.try({
    try: () => {
      const block = JSON_BLOCK.exec(text)
      if (block === null)
        throw new ToolFailure({
          message:
            "Import text has no fenced ```json block. Run `plan` with action `export` and paste the complete result.",
        })
      const parsed = decodeJSON(block[1])
      if (Option.isNone(parsed))
        throw new ToolFailure({ message: "The ```json block in the import text is not valid JSON." })
      const decoded = decodePlan(parsed.value)
      if (Option.isNone(decoded))
        throw new ToolFailure({
          message: "Invalid plan JSON: expected id, objective, nodes, notes, createdAt, and updatedAt.",
        })
      const plan = decoded.value
      const graph = fromJSON(plan.nodes)
      // `criticalPath` walks the topological order, which rejects dependency cycles.
      graph.criticalPath()
      return { plan, graph }
    },
    catch: (error) =>
      error instanceof ToolFailure
        ? error
        : new ToolFailure({
            message: `Cannot import plan: ${error instanceof Error ? error.message : String(error)}`,
          }),
  })

/** Assigns generated ids in declaration order, so batches can refer to each other. */
const tasksToInputs = (
  tasks: ReadonlyArray<typeof TaskInput.Type>,
  existing: ReadonlyArray<string>,
) => {
  const used = new Set(existing)
  const generated = () => {
    let index = used.size + 1
    while (used.has(`t${index}`)) index++
    return `t${index}`
  }
  return tasks.map((task) => {
    const id = task.id?.trim() || generated()
    if (used.has(id)) throw new Error(`Duplicate task id: ${id}`)
    used.add(id)
    return {
      id,
      title: oneLine(task.title),
      ...(task.role === undefined || task.role.trim() === "" ? {} : { role: task.role.trim() }),
      deps: (task.deps ?? []).map((dep) => dep.trim()).filter((dep) => dep !== ""),
    }
  })
}

export const Plugin = {
  id: "openplan.tool.plan",
  effect: Effect.fn("PlanTool.Plugin")(function* (ctx: Context) {
    const kv = yield* KV.Service
    const permission = yield* Permission.Service

    const current = (sessionID: string) => NexusState.loadPlan(kv, sessionID)

    const requirePlan = (sessionID: string) =>
      Effect.gen(function* () {
        const plan = yield* current(sessionID)
        if (plan === undefined)
          return yield* new ToolFailure({
            message: "No plan exists for this session yet. Call `plan` with action `create` first.",
          })
        return plan
      })

    const write = (plan: NexusState.Plan, graph: WorkGraph) =>
      Effect.gen(function* () {
        const next: NexusState.Plan = { ...plan, nodes: graph.toJSON(), updatedAt: Date.now() }
        yield* NexusState.savePlan(kv, next)
        return next
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Maintain a dependency-aware plan for multi-step work.",
            "",
            "`create` stores an objective and an initial task graph, `add` appends tasks, `next` returns the ids that are runnable right now plus the first parallel wave and the critical path, `start`/`complete`/`fail`/`retry` move a task through its lifecycle, `note` records a fact later tasks inherit, and `status` renders the whole board.",
            "",
            "`export` returns a Markdown checklist plus a JSON block, and `import` restores a plan from that exact text.",
            "",
            "Dependencies make parallelism explicit: tasks whose deps are all complete can run together, and a failed task blocks its dependents until you retry it. Use this instead of a flat todo list when work splits across agents or files.",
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
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to update the plan", error })))

              switch (input.action) {
                case "create": {
                  const existing = yield* current(context.sessionID)
                  if (existing !== undefined && existing.nodes.length > 0 && input.reset !== true)
                    return yield* new ToolFailure({
                      message: `This session already has a plan with ${existing.nodes.length} task(s). Pass \`reset: true\` to replace it, or use \`add\` to extend it.`,
                    })
                  const graph = yield* Effect.try({
                    try: () => new WorkGraph(tasksToInputs(input.tasks, [])),
                    catch: (error) => new ToolFailure({ message: "Invalid task graph", error }),
                  })
                  if (graph.nodes().length === 0)
                    return yield* new ToolFailure({ message: "A plan needs at least one task." })
                  const plan: NexusState.Plan = {
                    id: context.sessionID,
                    objective: oneLine(input.objective),
                    nodes: graph.toJSON(),
                    notes: [],
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  }
                  yield* NexusState.savePlan(kv, plan)
                  return view({
                    action: "create",
                    message: `Created a plan with ${graph.nodes().length} task(s). Runnable now: ${graph.ready().map((node) => node.id).join(", ") || "none"}.`,
                    plan,
                    graph,
                  })
                }
                case "add": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  const added = yield* Effect.try({
                    try: () => {
                      const inputs = tasksToInputs(input.tasks, plan.nodes.map((node) => node.id))
                      for (const task of inputs) graph.add(task)
                      return inputs.map((task) => task.id)
                    },
                    catch: (error) => new ToolFailure({ message: "Invalid task graph", error }),
                  })
                  const next = yield* write(plan, graph)
                  return view({
                    action: "add",
                    message: `Added ${added.join(", ")}.`,
                    plan: next,
                    graph,
                  })
                }
                case "next": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  const ready = graph.ready().map((node) => node.id)
                  const limit = Math.max(1, Math.min(input.limit ?? ready.length, 20))
                  const chosen = ready.slice(0, limit)
                  const message =
                    chosen.length === 0
                      ? "Nothing is runnable. Complete or retry the tasks currently running or blocked."
                      : `Runnable now: ${chosen.join(", ")}.`
                  return view({ action: "next", message, plan, graph })
                }
                case "start": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  yield* Effect.try({
                    try: () => graph.start(input.id),
                    catch: (error) => new ToolFailure({ message: `Cannot start ${input.id}`, error }),
                  })
                  const next = yield* write(plan, graph)
                  return view({ action: "start", message: `Started ${input.id}.`, plan: next, graph })
                }
                case "complete": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  yield* Effect.try({
                    try: () => graph.complete(input.id, input.result === undefined ? undefined : oneLine(input.result)),
                    catch: (error) => new ToolFailure({ message: `Cannot complete ${input.id}`, error }),
                  })
                  graph.propagateBlocked()
                  const next = yield* write(plan, graph)
                  const ready = graph.ready().map((node) => node.id)
                  return view({
                    action: "complete",
                    message: `Completed ${input.id}.${ready.length === 0 ? "" : ` Unblocked: ${ready.join(", ")}.`}`,
                    plan: next,
                    graph,
                  })
                }
                case "fail": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  yield* Effect.try({
                    try: () => graph.fail(input.id, oneLine(input.error)),
                    catch: (error) => new ToolFailure({ message: `Cannot fail ${input.id}`, error }),
                  })
                  const blocked = graph.propagateBlocked()
                  const next = yield* write(plan, graph)
                  return view({
                    action: "fail",
                    message: `Failed ${input.id}.${blocked.length === 0 ? "" : ` Blocked dependents: ${blocked.join(", ")}.`}`,
                    plan: next,
                    graph,
                  })
                }
                case "retry": {
                  const plan = yield* requirePlan(context.sessionID)
                  if (!plan.nodes.some((node) => node.id === input.id))
                    return yield* new ToolFailure({ message: `Unknown task id: ${input.id}` })
                  const graph = yield* Effect.try({
                    try: () =>
                      fromJSON(
                        rebalance(
                          plan.nodes.map((node) =>
                            node.id === input.id ? { ...node, state: "pending" as const, error: undefined } : node,
                          ),
                        ),
                      ),
                    catch: (error) => new ToolFailure({ message: `Cannot retry ${input.id}`, error }),
                  })
                  const next = yield* write(plan, graph)
                  return view({
                    action: "retry",
                    message: `Retried ${input.id}. Runnable now: ${graph.ready().map((node) => node.id).join(", ") || "none"}.`,
                    plan: next,
                    graph,
                  })
                }
                case "note": {
                  const plan = yield* requirePlan(context.sessionID)
                  const notes = [...plan.notes, oneLine(input.text)].slice(-MAX_NOTES)
                  const next = yield* NexusState.savePlan(kv, { ...plan, notes, updatedAt: Date.now() }).pipe(
                    Effect.as({ ...plan, notes }),
                  )
                  return view({ action: "note", message: "Noted for later tasks.", plan: next, graph: hydrate(plan.nodes) })
                }
                case "status": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  const stats = graph.stats()
                  return view({
                    action: "status",
                    message: `Plan progress ${Math.round(stats.progress * 100)}%: ${stats.completed}/${stats.total} complete, ${stats.failed} failed, ${stats.blocked} blocked, ${stats.pending} pending.`,
                    plan,
                    graph,
                  })
                }
                case "export": {
                  const plan = yield* requirePlan(context.sessionID)
                  const graph = hydrate(plan.nodes)
                  return view({
                    action: "export",
                    message: `Exported ${plan.nodes.length} task(s). Import this text with \`reset: true\` to restore the plan.`,
                    plan,
                    graph,
                    exported: exportPlan(plan),
                  })
                }
                case "import": {
                  const existing = yield* current(context.sessionID)
                  if (existing !== undefined && existing.nodes.length > 0 && input.reset !== true)
                    return yield* new ToolFailure({
                      message: `This session already has a plan with ${existing.nodes.length} task(s). Pass \`reset: true\` to replace it, or export the current plan first.`,
                    })
                  const imported = yield* parseImport(input.text)
                  const next = yield* write({ ...imported.plan, id: context.sessionID }, imported.graph)
                  return view({
                    action: "import",
                    message: `Imported a plan with ${next.nodes.length} task(s). Runnable now: ${imported.graph.ready().map((node) => node.id).join(", ") || "none"}.`,
                    plan: next,
                    graph: imported.graph,
                  })
                }
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to use the plan", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}