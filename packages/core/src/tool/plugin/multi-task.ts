/**
 * Model-facing fan-out leaf. Every item spawns one subagent exactly like the single
 * `subagent` tool does (agent resolution, permission, child session, prompt, durable
 * subagent job) and then blocks until that child goes idle, returning the child's
 * final text. The shared batch runtime bounds how many children run at once and keeps
 * one failed or cancelled child from aborting its siblings.
 */
export * as MultiTaskTool from "./multi-task.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import type { SessionHooks } from "@openplan/plugin/effect/session"
import type { Tool } from "@openplan/schema/tool"
import { Effect, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { Batch } from "../batch.js"
import { SubagentWait } from "../subagent-wait.js"

export const name = "multi_task"

/** Subagent-capable agent used when an item does not name one, mirroring Code Mode's `agent()`. */
const DEFAULT_AGENT = "general"

/** Highest parallelism one call may ask for. */
const MAX_CONCURRENCY = Batch.DEFAULT_CONCURRENCY

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      description: Schema.String.annotate({
        description: "A short 3-5 word label for this task, displayed to the user and shown as the child session title",
      }),
      prompt: Schema.String.annotate({
        description:
          "The full task for this subagent. The child starts with fresh context, so include every relevant detail and instruction here.",
      }),
      agent: Schema.optional(Schema.String).annotate({
        description: `The named subagent to run this item, such as one listed under "Available subagents". Defaults to "${DEFAULT_AGENT}".`,
      }),
    }),
  ).annotate({
    description: `Tasks to run in parallel, one subagent per item, up to ${Batch.MAX_ITEMS} items.`,
  }),
  concurrency: Schema.optional(Schema.Number).annotate({
    description: `How many subagents may run at once. The value is clamped to 1..${MAX_CONCURRENCY}; values below 1 or above ${MAX_CONCURRENCY} are raised or lowered to that range. Defaults to ${Batch.DEFAULT_CONCURRENCY}.`,
  }),
  timeoutMs: Schema.optional(Schema.Number).annotate({
    description: `How long one subagent may run before it is stopped, in milliseconds, ${SubagentWait.MIN_TIMEOUT_MS / 1000}s to ${SubagentWait.MAX_TIMEOUT_MS / 1000}s. Defaults to ${SubagentWait.DEFAULT_TIMEOUT_MS / 1000}s.`,
  }),
}).annotate({
  description: "Runs several subagents in parallel, one per item, and returns each subagent's final text.",
})

type ItemInput = (typeof Input.Type)["items"][number]

export const Output = Batch.Output
export type Output = typeof Output.Type

const clampConcurrency = (requested: number | undefined): number =>
  Number.isFinite(requested)
    ? Math.max(1, Math.min(Math.floor(requested ?? Batch.DEFAULT_CONCURRENCY), MAX_CONCURRENCY))
    : Batch.DEFAULT_CONCURRENCY

const description = [
  "Run several subagents in parallel, one per item, and return each subagent's final text.",
  "Each item spawns a fresh child session with the same agent selection, permission and context as the subagent tool, then waits for that child to go idle and returns its last assistant message. Children do not inherit this conversation, so every prompt must carry all relevant context and instructions.",
  "An item fails only itself when its agent is unknown, cannot run as a subagent, is denied, or its child fails or is cancelled; the remaining items still run and the batch summary reports each outcome.",
  `Items run with bounded concurrency: concurrency is optional, defaults to ${Batch.DEFAULT_CONCURRENCY}, and is clamped to 1..${MAX_CONCURRENCY} because each running item is a live model call. At most ${Batch.MAX_ITEMS} items per call.`,
].join("\n\n")

export const Plugin = {
  id: "openplan.tool.multi_task",
  effect: Effect.fn("MultiTaskTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const subagents = yield* SubagentJob.Service

    const runItem = (
      item: ItemInput,
      context: Tool.Context,
      inherited: Model.Ref | undefined,
      timeoutMs: number,
    ) =>
      Effect.gen(function* () {
        const selected = item.agent ?? DEFAULT_AGENT
        const agent = yield* agents.resolve(selected)
        if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${selected}` })
        if (agent.mode === "primary")
          return yield* new ToolFailure({ message: `Agent ${agent.id} cannot run as a subagent` })
        yield* permission
          .assert({
            action: "subagent",
            resources: [agent.id],
            save: [agent.id],
            ...Permission.invocation(context),
          })
          .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

        const model = agent.model ?? inherited
        const child = yield* sessions
          .create({
            parentID: context.sessionID,
            title: item.description,
            agent: agent.id,
            model,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new ToolFailure({
                  message:
                    error._tag === "Session.FolderNotFoundError"
                      ? error.message
                      : `Parent session not found: ${context.sessionID}`,
                  error,
                }),
            ),
          )

        yield* context.progress({ sessionID: child.id, status: "running" })

        yield* sessions
          .prompt({
            sessionID: child.id,
            text: ["You are a subagent spawned by another session.", item.prompt].join("\n"),
          })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
            ),
          )

        // Same durable subagent job the single subagent tool starts, so cancellation and restart
        // recovery treat these children identically.
        yield* subagents.start({
          kind: "subagent",
          parentSessionID: context.sessionID,
          childSessionID: child.id,
          agent: agent.name,
          description: item.description,
        })

        // The child runs its own turn; this resolves once that execution goes idle, or stops the child when it
        // overruns, so one stuck subagent cannot hold the whole batch.
        yield* SubagentWait.untilIdle(sessions, child.id, timeoutMs)

        const [idle] = yield* sessions
          .messages({ sessionID: child.id, type: "idle", order: "desc", limit: 1 })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Unable to read subagent result: ${child.id}`, error }),
            ),
          )
        if (idle?.type === "idle" && idle.outcome !== "succeeded")
          return yield* new ToolFailure({
            message: `Subagent ${child.id} ${idle.outcome}${idle.error === undefined ? "" : `: ${idle.error.message}`}`,
          })

        const [last] = yield* sessions
          .messages({ sessionID: child.id, type: "assistant", order: "desc", limit: 1 })
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `Unable to read subagent result: ${child.id}`, error }),
            ),
          )
        if (last?.type === "assistant" && last.error !== undefined)
          return yield* new ToolFailure({ message: `Subagent ${child.id} failed: ${last.error.message}` })
        return SubagentCompletion.text(last)
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, permission: "subagent" },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              // A subagent is an independent conversation; don't implicitly inherit persistent reasoning.
              const inherited =
                parent.model?.providerID === "openai" && parent.model.variant === "persistent"
                  ? Model.Ref.make({ id: parent.model.id, providerID: parent.model.providerID })
                  : parent.model

              yield* Batch.guardSize(input.items.length)
              const timeoutMs = SubagentWait.clamp(input.timeoutMs)
              const result = yield* Batch.run({
                inputs: input.items,
                concurrency: clampConcurrency(input.concurrency),
                run: (item) => runItem(item, context, inherited, timeoutMs),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_task"),
              }
            }),
        }),
      )
      .pipe(Effect.orDie)

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate("subagent", agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
