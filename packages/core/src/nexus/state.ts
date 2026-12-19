/**
 * Durable Nexus state kept in the Location-scoped `KV` store.
 *
 * A plan is the shared, resumable record of an orchestration run: the task graph, its
 * budget, and the notes the parent agent wants its workers to inherit. Memory entries
 * are project knowledge that outlives a session. Both are stored as JSON in `KV`, so
 * they survive restarts without a schema migration.
 */
export * as NexusState from "./state.js"

import { Effect, Option, Schema } from "effect"
import type { KV } from "../kv.js"

export const PREFIX = "nexus/"
export const planKey = (sessionID: string) => `${PREFIX}plan/${sessionID}`
export const budgetKey = (sessionID: string) => `${PREFIX}budget/${sessionID}`
export const memoryPrefix = `${PREFIX}memory/`
export const memoryKey = (id: string) => `${memoryPrefix}${id}`

export const NodeState = Schema.Literals(["pending", "running", "completed", "failed", "blocked"])

export const PlanNode = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  role: Schema.optionalKey(Schema.String),
  deps: Schema.Array(Schema.String),
  state: NodeState,
  attempts: Schema.Number,
  result: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
})
export type PlanNode = typeof PlanNode.Type

export const PlanSchema = Schema.Struct({
  id: Schema.String,
  objective: Schema.String,
  nodes: Schema.Array(PlanNode),
  notes: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type Plan = typeof PlanSchema.Type

export const BudgetSchema = Schema.Struct({
  tokens: Schema.optionalKey(Schema.Number),
  cost: Schema.optionalKey(Schema.Number),
  spentTokens: Schema.Number,
  spentCost: Schema.Number,
  updatedAt: Schema.Number,
})
export type BudgetState = typeof BudgetSchema.Type

export const MemoryRecord = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  tags: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  importance: Schema.Number,
  uses: Schema.Number,
})
export type MemoryRecord = typeof MemoryRecord.Type

const decodePlan = Schema.decodeUnknownOption(PlanSchema)
const decodeBudget = Schema.decodeUnknownOption(BudgetSchema)
const decodeMemory = Schema.decodeUnknownOption(MemoryRecord)

/** A row this version cannot read is left in place: a newer version may still understand it. */
export const loadPlan = (kv: KV.Interface, sessionID: string) =>
  Effect.gen(function* () {
    const stored = yield* kv.get(planKey(sessionID))
    if (stored === undefined) return undefined
    return Option.getOrUndefined(decodePlan(stored))
  })

export const savePlan = (kv: KV.Interface, plan: Plan) => kv.set(planKey(plan.id), plan)

/** Reads, edits, and writes a plan atomically enough for a single-writer tool call. */
export const updatePlan = (kv: KV.Interface, sessionID: string, edit: (plan: Plan) => Plan | undefined) =>
  Effect.gen(function* () {
    const plan = yield* loadPlan(kv, sessionID)
    if (plan === undefined) return undefined
    const next = edit(plan)
    if (next === undefined) return undefined
    yield* savePlan(kv, { ...next, updatedAt: Date.now() })
    return next
  })

export const loadBudget = (kv: KV.Interface, sessionID: string) =>
  Effect.gen(function* () {
    const stored = yield* kv.get(budgetKey(sessionID))
    if (stored === undefined) return undefined
    return Option.getOrUndefined(decodeBudget(stored))
  })

/** Non-finite numbers cannot be stored as JSON and would reset the budget on read. */
const finite = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, value))

export const saveBudget = (kv: KV.Interface, sessionID: string, budget: BudgetState) =>
  kv.set(budgetKey(sessionID), {
    ...budget,
    ...(budget.tokens === undefined ? {} : { tokens: finite(budget.tokens) }),
    ...(budget.cost === undefined ? {} : { cost: finite(budget.cost) }),
    spentTokens: finite(budget.spentTokens),
    spentCost: finite(budget.spentCost),
    updatedAt: Date.now(),
  })

export const loadMemory = (kv: KV.Interface) =>
  Effect.gen(function* () {
    const entries = yield* KV.scanAll(kv, memoryPrefix)
    return entries.flatMap((entry) => {
      const decoded = decodeMemory(entry.value)
      return Option.isSome(decoded) ? [decoded.value] : []
    })
  })

export const saveMemory = (kv: KV.Interface, entry: MemoryRecord) => kv.set(memoryKey(entry.id), entry)

export const removeMemory = (kv: KV.Interface, id: string) => kv.remove(memoryKey(id))

/** Renders a plan graph from a node list, tolerating a partially written plan. */
export const renderPlan = (plan: Plan) => {
  const counts = plan.nodes.reduce<Record<string, number>>((totals, node) => {
    totals[node.state] = (totals[node.state] ?? 0) + 1
    return totals
  }, {})
  const summary = Object.entries(counts)
    .map(([state, count]) => `${count} ${state}`)
    .join(", ")
  const lines = [`Plan ${plan.id}: ${plan.objective}`, `Progress: ${summary || "empty"}`]
  for (const node of plan.nodes) {
    const deps = node.deps.length === 0 ? "" : ` (after ${node.deps.join(", ")})`
    const role = node.role === undefined ? "" : ` [${node.role}]`
    lines.push(`- ${node.id} ${node.state}${role}: ${node.title}${deps}`)
    if (node.result !== undefined) lines.push(`  result: ${node.result.slice(0, 400)}`)
    if (node.error !== undefined) lines.push(`  error: ${node.error.slice(0, 300)}`)
  }
  if (plan.notes.length > 0) lines.push("Notes:", ...plan.notes.map((note) => `- ${note}`))
  return lines.join("\n")
}
