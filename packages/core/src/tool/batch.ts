/**
 * Shared infrastructure for the `multi_*` tool family.
 *
 * Every batch tool exposes the same shape to the model: an ordered list of
 * items, one entry per input, carrying either the item output or its failure
 * message. Items run with bounded concurrency, so a batch of fifty reads does
 * not open fifty file handles at once, and a single failing item never aborts
 * the rest of the batch.
 */
export * as Batch from "./batch.js"

import { ToolFailure } from "@openplan/ai/effect"
import { Effect, Schema } from "effect"

/** Default parallelism for batch tools. Kept deliberately small: the caller is
 * a model issuing bursts, and filesystem work is IO bound rather than CPU bound. */
export const DEFAULT_CONCURRENCY = 8

/** Hard ceiling on items in one call, protecting both the model context and the
 * process from a runaway batch. */
export const MAX_ITEMS = 64

export const Item = Schema.Struct({
  index: Schema.Number.annotate({ description: "0-based position of this item in the submitted batch" }),
  ok: Schema.Boolean.annotate({ description: "Whether this item completed" }),
  output: Schema.optional(Schema.String).annotate({ description: "Item result when ok is true" }),
  error: Schema.optional(Schema.String).annotate({ description: "Failure reason when ok is false" }),
})
export type Item = typeof Item.Type

export const Output = Schema.Struct({
  items: Schema.Array(Item),
  succeeded: Schema.Number,
  failed: Schema.Number,
})
export type Output = typeof Output.Type

export interface Options<A> {
  readonly inputs: ReadonlyArray<A>
  /** Runs one item. Must not throw; failures are collected per item. */
  readonly run: (input: A, index: number) => Effect.Effect<string, ToolFailure>
  readonly concurrency?: number
}

/**
 * Runs every item, collecting failures instead of short-circuiting. Results are
 * returned in submission order regardless of completion order.
 */
export const run = <A>(options: Options<A>): Effect.Effect<Output, ToolFailure> =>
  Effect.gen(function* () {
    yield* guardSize(options.inputs.length)
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, MAX_ITEMS))
    const results = yield* Effect.forEach(
      options.inputs.map((input, index) => ({ input, index })),
      ({ input, index }) =>
        // `suspend` keeps a synchronous throw inside the item's effect; without it
        // such a throw escapes before any effect exists and kills the whole batch.
        Effect.suspend(() => {
          try {
            return options.run(input, index)
          } catch (error) {
            return Effect.fail(new ToolFailure({ message: reason(error) }))
          }
        }).pipe(
          Effect.map((output): Item => ({ index, ok: true, output })),
          Effect.catch((error) => Effect.succeed({ index, ok: false, error: reason(error) } as Item)),
        ),
      { concurrency },
    )

    const items = [...results].sort((a, b) => a.index - b.index)
    const succeeded = items.filter((item) => item.ok).length
    return { items, succeeded, failed: items.length - succeeded }
  })

const reason = (error: unknown): string => {
  if (error instanceof ToolFailure) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

/** Rejects oversized batches before any work starts. */
export const guardSize = (count: number): Effect.Effect<void, ToolFailure> =>
  count > MAX_ITEMS
    ? Effect.fail(
        new ToolFailure({
          message: `Too many items: ${count}. Split the batch into groups of at most ${MAX_ITEMS}.`,
        }),
      )
    : Effect.void

/** Renders the aggregate result into the single string a tool returns. */
export const summarize = (result: Output, header: string): string => {
  const lines = [
    `${header}: ${result.succeeded} succeeded, ${result.failed} failed.`,
  ]
  for (const item of result.items) {
    if (item.ok) {
      const output = item.output?.trim()
      lines.push(output ? `- [${item.index}] ok: ${output}` : `- [${item.index}] ok`)
      continue
    }
    lines.push(`- [${item.index}] failed: ${item.error?.trim() || "unknown error"}`)
  }
  return lines.join("\n")
}