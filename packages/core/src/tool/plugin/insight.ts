/**
 * Model-facing insight leaf: where the tokens and time went, how much budget is left, and how
 * much of the context window is used.
 *
 * Reads the session's own recorded usage plus the durable Nexus telemetry, so an agent
 * can decide to stop, compact, hand off, narrow scope, or switch strategy instead of running blind.
 */
export * as InsightTool from "./insight.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Config } from "../../config.js"
import { Database } from "../../database/database.js"
import { KV } from "../../kv.js"
import { Model } from "../../model.js"
import { NexusState } from "../../nexus/state.js"
import { NexusTelemetry } from "../../nexus/telemetry.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionContextUsage } from "../../session/context-usage.js"
import { bar } from "../../nexus/text.js"

export const name = "insight"

export const Input = Schema.Union([
  Schema.Struct({ action: Schema.Literal("overview") }),
  Schema.Struct({
    action: Schema.Literal("metrics"),
    limit: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    action: Schema.Literal("budget"),
    tokens: Schema.optionalKey(Schema.Number).annotate({ description: "Set the session token ceiling" }),
    cost: Schema.optionalKey(Schema.Number).annotate({ description: "Set the session cost ceiling in USD" }),
  }),
])
export type Input = typeof Input.Type

const ContextStatus = Schema.Literals(["plenty of room", "nearing compaction", "compact now", "unknown"])

export const Output = Schema.Struct({
  action: Schema.Literals(["overview", "metrics", "budget"]),
  message: Schema.String,
  report: Schema.String,
  context: Schema.optionalKey(
    Schema.Struct({
      used: Schema.Number,
      limit: Schema.Number,
      trigger: Schema.optionalKey(Schema.Number),
      percent: Schema.optionalKey(Schema.Number),
      status: ContextStatus,
    }),
  ),
})
export type Output = typeof Output.Type

const num = (value: number) => value.toLocaleString("en-US")

/**
 * Buckets follow the reported window: `compactionTrigger` is the auto-compaction ceiling from
 * `SessionCompaction.calculateCeiling` (window minus the compaction buffer), and one further
 * `reserve` of headroom below it counts as nearing compaction.
 */
const contextStatus = (used: number, limit: number, trigger: number | undefined, reserve: number | undefined) => {
  if (limit <= 0) return "unknown" as const
  if (trigger === undefined) return used >= limit ? ("compact now" as const) : ("plenty of room" as const)
  if (used >= trigger) return "compact now" as const
  return used >= trigger - (reserve ?? 0) ? ("nearing compaction" as const) : ("plenty of room" as const)
}

const ratio = (spent: number, ceiling: number | undefined) =>
  ceiling === undefined || ceiling <= 0 ? 0 : Math.min(1, spent / ceiling)

export const Plugin = {
  id: "openplan.tool.insight",
  effect: Effect.fn("InsightTool.Plugin")(function* (ctx: Context) {
    const kv = yield* KV.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    // `SessionContextUsage.get` needs these; a tool's `execute` carries no requirements of its own.
    const database = yield* Database.Service
    const models = yield* Model.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: true },
          description: [
            "Report token, cost, plan, latency, and context-window pressure telemetry for this session.",
            "",
            "`overview` shows session usage, plan progress, budget status, and how full the model's context window is; `metrics` lists recorded Nexus metrics with p50/p95 latencies; `budget` reads or sets token/cost ceilings for this session.",
            "",
            "Use it before expensive fan-out work and when deciding whether to compact, hand off, or keep iterating.",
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
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to read session insight", error })))

              const session = yield* sessions
                .get(context.sessionID)
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Session not found", error })))
              const plan = yield* NexusState.loadPlan(kv, context.sessionID)
              const stored = yield* NexusState.loadBudget(kv, context.sessionID)
              const tokens = session.tokens.input + session.tokens.output + session.tokens.reasoning
              const cost = Number(session.cost)
              const budget = stored ?? { spentTokens: 0, spentCost: 0, updatedAt: Date.now() }
              const spentTokens = Math.max(budget.spentTokens, tokens)
              const spentCost = Math.max(budget.spentCost, cost)
              const tokenRatio = ratio(spentTokens, budget.tokens)
              const costRatio = ratio(spentCost, budget.cost)
              const worst = Math.max(tokenRatio, costRatio)

              if (input.action === "budget") {
                if (input.tokens === undefined && input.cost === undefined) {
                  const message =
                    budget.tokens === undefined && budget.cost === undefined
                      ? "No budget is set for this session."
                      : `Budget ${bar(worst)} ${Math.round(worst * 100)}% used.`
                  return {
                    output: { action: "budget" as const, message, report: message },
                    content: message,
                  }
                }
                const next: NexusState.BudgetState = {
                  ...(input.tokens === undefined ? (budget.tokens === undefined ? {} : { tokens: budget.tokens }) : { tokens: Math.max(0, input.tokens) }),
                  ...(input.cost === undefined ? (budget.cost === undefined ? {} : { cost: budget.cost }) : { cost: Math.max(0, input.cost) }),
                  spentTokens,
                  spentCost,
                  updatedAt: Date.now(),
                }
                yield* NexusState.saveBudget(kv, context.sessionID, next)
                const message = `Budget set: ${next.tokens === undefined ? "no token ceiling" : `${num(next.tokens)} tokens`}, ${next.cost === undefined ? "no cost ceiling" : `$${next.cost.toFixed(2)}`}.`
                return { output: { action: "budget" as const, message, report: message }, content: message }
              }

              if (input.action === "metrics") {
                const rows = (yield* NexusTelemetry.snapshot(kv))
                  .sort((left, right) => right.count - left.count)
                  .slice(0, Math.max(1, Math.min(input.limit ?? 20, 50)))
                const report = NexusTelemetry.render(rows)
                const message = `${rows.length} metric series recorded.`
                return {
                  output: { action: "metrics" as const, message, report },
                  content: `${message}\n\n${report}`,
                }
              }

              const planLine =
                plan === undefined
                  ? "No plan for this session."
                  : (() => {
                      const completed = plan.nodes.filter((node) => node.state === "completed").length
                      const failed = plan.nodes.filter((node) => node.state === "failed").length
                      const blocked = plan.nodes.filter((node) => node.state === "blocked").length
                      return `Plan: ${completed}/${plan.nodes.length} complete, ${failed} failed, ${blocked} blocked.`
                    })()
              const usage = yield* SessionContextUsage.get({ sessionID: context.sessionID }).pipe(
                Effect.provideService(Database.Service, database),
                Effect.provideService(Model.Service, models),
                Effect.provideService(Config.Service, config),
                Effect.mapError((error) => new ToolFailure({ message: "Unable to read context usage", error })),
              )
              const used = usage.window.measured > 0 ? usage.window.measured : usage.estimatedTotal
              const limit = usage.window.limit
              const trigger = usage.window.compactionTrigger
              const percent = limit > 0 ? Math.round((used / limit) * 100) : undefined
              const status = contextStatus(used, limit, trigger, usage.window.reserve)
              const contextLine =
                percent === undefined
                  ? `Context: ${num(used)} tokens used; model window unknown.`
                  : `Context: ${bar(used / limit)} ${percent}% (${num(used)}/${num(limit)}${trigger === undefined ? "" : `, compaction at ${num(trigger)}`}) — ${status}.`
              const budgetLine =
                budget.tokens === undefined && budget.cost === undefined
                  ? "Budget: not set."
                  : `Budget: ${bar(worst)} ${Math.round(worst * 100)}% (${num(spentTokens)}${budget.tokens === undefined ? "" : `/${num(budget.tokens)}`} tokens, $${spentCost.toFixed(4)}${budget.cost === undefined ? "" : `/${budget.cost.toFixed(2)}`}).`
              const report = [
                `Session ${context.sessionID} (${session.model === undefined ? "no model" : `${session.model.providerID}/${session.model.id}`})`,
                `Tokens: ${num(session.tokens.input)} in, ${num(session.tokens.output)} out, ${num(session.tokens.reasoning)} reasoning, ${num(session.tokens.cache.read)} cache read, ${num(session.tokens.cache.write)} cache write.`,
                `Cost: $${cost.toFixed(4)}.`,
                contextLine,
                planLine,
                budgetLine,
              ].join("\n")
              return {
                output: {
                  action: "overview" as const,
                  message: planLine,
                  report,
                  context: {
                    used,
                    limit,
                    ...(trigger === undefined ? {} : { trigger }),
                    ...(percent === undefined ? {} : { percent }),
                    status,
                  },
                },
                content: report,
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to read session insight", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}