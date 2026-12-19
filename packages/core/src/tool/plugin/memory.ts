/**
 * Model-facing project memory: durable facts that survive a session.
 *
 * A bounded, ranked store rather than a transcript dump: entries are scored by query
 * relevance, tags, recency decay, importance, and how often they were recalled, and
 * near-duplicates collapse on write so the store stays useful.
 */
export * as MemoryTool from "./memory.js"

import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { KV } from "../../kv.js"
import { dedupe, rank } from "../../nexus/memory.js"
import { NexusState } from "../../nexus/state.js"
import { hash, jaccard, oneLine } from "../../nexus/text.js"
import { Permission } from "../../permission.js"

export const name = "memory"

const Entry = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  tags: Schema.Array(Schema.String),
  importance: Schema.Number,
  uses: Schema.Number,
  ageDays: Schema.Number,
})

export const Input = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("remember"),
    text: Schema.String.annotate({ description: "One self-contained fact, decision, or convention" }),
    tags: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Short retrieval tags, such as "build", "api", or "convention"',
    }),
    importance: Schema.optionalKey(Schema.Number).annotate({
      description: "0 to 1; use 1 for constraints that must never be violated",
    }),
  }),
  Schema.Struct({
    action: Schema.Literal("recall"),
    query: Schema.optionalKey(Schema.String).annotate({ description: "What you are trying to remember" }),
    tags: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    action: Schema.Literal("forget"),
    id: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String).annotate({ description: "Forget the entry closest to this text" }),
  }),
  Schema.Struct({
    action: Schema.Literal("list"),
    limit: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    action: Schema.Literal("stats"),
  }),
])
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  action: Schema.Literals(["remember", "recall", "forget", "list", "stats"]),
  message: Schema.String,
  total: Schema.Number,
  entries: Schema.Array(Entry),
})
export type Output = typeof Output.Type

const DAY = 86_400_000
const MAX_ENTRIES = 500

const toEntry = (record: NexusState.MemoryRecord, now: number) => ({
  id: record.id,
  text: record.text,
  tags: record.tags,
  importance: record.importance,
  uses: record.uses,
  ageDays: Math.max(0, Math.round((now - record.updatedAt) / DAY)),
})

const renderEntries = (entries: ReadonlyArray<typeof Entry.Type>) =>
  entries.length === 0
    ? "No memories."
    : entries
        .map(
          (entry) =>
            `- ${entry.id}${entry.tags.length === 0 ? "" : ` [${entry.tags.join(", ")}]`} ${entry.text} (importance ${entry.importance.toFixed(2)}, used ${entry.uses}x, ${entry.ageDays}d old)`,
        )
        .join("\n")

export const Plugin = {
  id: "openplan.tool.memory",
  effect: Effect.fn("MemoryTool.Plugin")(function* (ctx: Context) {
    const kv = yield* KV.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Store and recall durable project knowledge across sessions.",
            "",
            "`remember` writes one self-contained fact (a decision, a convention, a non-obvious constraint); near-duplicates merge instead of piling up. `recall` ranks memories against a query and marks them as used; `list` shows the highest-value entries; `forget` removes one by id or by closest text; `stats` summarizes the store.",
            "",
            "Write memories that would take real work to rediscover, not things that are obvious from the code. Keep each entry short and specific.",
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
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to use project memory", error })))

              const now = Date.now()
              const records = yield* NexusState.loadMemory(kv)

              if (input.action === "remember") {
                const text = oneLine(input.text)
                if (text.length < 3) return yield* new ToolFailure({ message: "A memory needs some text." })
                const tags = (input.tags ?? []).map((tag) => oneLine(tag).toLowerCase()).filter((tag) => tag !== "")
                const importance = Math.max(0, Math.min(1, input.importance ?? 0.5))
                const existing = records.find((record) => jaccard(record.text, text) >= 0.85)
                const record: NexusState.MemoryRecord =
                  existing === undefined
                    ? {
                        id: `m_${hash(text)}`,
                        text,
                        tags: [...new Set(tags)],
                        importance,
                        uses: 0,
                        createdAt: now,
                        updatedAt: now,
                      }
                    : {
                        ...existing,
                        text,
                        tags: [...new Set([...existing.tags, ...tags])],
                        importance: Math.max(existing.importance, importance),
                        updatedAt: now,
                      }
                yield* NexusState.saveMemory(kv, record)
                const total = existing === undefined ? records.length + 1 : records.length
                const message =
                  existing === undefined
                    ? `Remembered ${record.id}.`
                    : `Updated existing memory ${record.id} instead of duplicating it.`
                return {
                  output: { action: "remember" as const, message, total, entries: [toEntry(record, now)] },
                  content: message,
                }
              }

              if (input.action === "recall") {
                const entries = rank(
                  records.map((record) => ({ ...record })),
                  {
                    text: input.query,
                    tags: input.tags,
                    limit: Math.max(1, Math.min(input.limit ?? 8, 25)),
                    now,
                  },
                )
                const touched = new Set(entries.map((entry) => entry.id))
                yield* Effect.forEach(
                  records.filter((record) => touched.has(record.id)),
                  (record) => NexusState.saveMemory(kv, { ...record, uses: record.uses + 1, updatedAt: record.updatedAt }),
                  { concurrency: 4, discard: true },
                )
                const out = entries.map((entry) => toEntry(entry, now))
                const message = out.length === 0 ? "Nothing relevant is stored yet." : `Recalled ${out.length} memories.`
                return {
                  output: { action: "recall" as const, message, total: records.length, entries: out },
                  content: `${message}\n\n${renderEntries(out)}`,
                }
              }

              if (input.action === "forget") {
                const record =
                  input.id !== undefined
                    ? records.find((candidate) => candidate.id === input.id)
                    : records
                        .map((candidate) => ({
                          candidate,
                          score: input.text === undefined ? 0 : jaccard(candidate.text, input.text),
                        }))
                        .sort((left, right) => right.score - left.score)[0]?.candidate
                if (record === undefined) return yield* new ToolFailure({ message: "No matching memory to forget." })
                yield* NexusState.removeMemory(kv, record.id)
                const message = `Forgot ${record.id}.`
                return { output: { action: "forget" as const, message, total: records.length - 1, entries: [] }, content: message }
              }

              if (input.action === "list") {
                const limit = Math.max(1, Math.min(input.limit ?? 20, 50))
                const entries = dedupe(records.map((record) => ({ ...record })))
                  .sort((left, right) => right.importance - left.importance || right.updatedAt - left.updatedAt)
                  .slice(0, limit)
                  .map((record) => toEntry(record, now))
                return {
                  output: { action: "list" as const, message: `${records.length} memories stored.`, total: records.length, entries },
                  content: renderEntries(entries),
                }
              }

              const tags = [...new Set(records.flatMap((record) => record.tags))]
              const importance = records.reduce((sum, record) => sum + record.importance, 0)
              const message = [
                `${records.length} memories across ${tags.length} tags.`,
                records.length === 0 ? "" : `Average importance ${(importance / records.length).toFixed(2)}.`,
                records.length >= MAX_ENTRIES ? "The store is at capacity; forget stale entries." : "",
              ]
                .filter((part) => part !== "")
                .join(" ")
              return {
                output: { action: "stats" as const, message, total: records.length, entries: [] },
                content: message,
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to use project memory", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}