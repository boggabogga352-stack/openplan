/**
 * Shared infrastructure for the `multi_*` tool family.
 *
 * Every batch tool exposes the same shape to the model: an ordered list of
 * items, one entry per input, carrying either the item output or its failure
 * message. Items run with bounded concurrency, so a batch of fifty reads does
 * not open fifty file handles at once, and a single failing item never aborts
 * the rest of the batch.
 *
 * Callers may opt into stricter policies: `failFast` stops launching items once
 * one has failed, `retry` re-runs a failed item a bounded number of times, and
 * `timeoutMs` caps how long one attempt may take. All three are off by default,
 * so the plain call keeps its original semantics.
 */
export * as Batch from "./batch.js"

import { ToolFailure } from "@openplan/ai/effect"
import { Duration, Effect, Ref, Schema } from "effect"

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
  skipped: Schema.optional(Schema.Boolean).annotate({
    description: "Set when failFast stopped the batch before this item was started",
  }),
})
export type Item = typeof Item.Type

export const Output = Schema.Struct({
  items: Schema.Array(Item),
  succeeded: Schema.Number,
  failed: Schema.Number,
})
export type Output = typeof Output.Type

/** How often a failed item is re-run. `attempts` counts extra tries, so the item
 * runs at most `1 + attempts` times. */
export interface RetryOptions {
  /** Extra tries after the first one. Values below zero are treated as zero. */
  readonly attempts: number
  /** Effect-based pause between tries; defaults to no wait. */
  readonly delayMs?: number
}

export interface Options<A> {
  readonly inputs: ReadonlyArray<A>
  /** Runs one item. Must not throw; failures are collected per item. */
  readonly run: (input: A, index: number) => Effect.Effect<string, ToolFailure>
  readonly concurrency?: number
  /** After the first failed item, start no further items. Items already running
   * finish; the ones that never started are reported with `skipped: true`. */
  readonly failFast?: boolean
  /** Retry a failed item, but only when it failed with a typed `ToolFailure`.
   * Defects are never retried. */
  readonly retry?: RetryOptions
  /** Per-attempt deadline. A timed-out item fails with a message naming the
   * limit and the rest of the batch continues. */
  readonly timeoutMs?: number
}

/**
 * Runs every item, collecting failures instead of short-circuiting. Results are
 * returned in submission order regardless of completion order.
 */
export const run = <A>(options: Options<A>): Effect.Effect<Output, ToolFailure> =>
  Effect.gen(function* () {
    yield* guardSize(options.inputs.length)
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, MAX_ITEMS))
    const stopped = yield* Ref.make(false)
    const results = yield* Effect.forEach(
      options.inputs.map((input, index) => ({ input, index })),
      ({ input, index }) =>
        Effect.gen(function* () {
          if (options.failFast === true && (yield* Ref.get(stopped))) {
            return { index, ok: false, skipped: true } as Item
          }
          const item = yield* runItem(options, input, index).pipe(
            Effect.map((output): Item => ({ index, ok: true, output })),
            Effect.catch((error) => Effect.succeed({ index, ok: false, error: reason(error) } as Item)),
          )
          if (!item.ok) yield* Ref.set(stopped, true)
          return item
        }),
      { concurrency },
    )

    const items = [...results].sort((a, b) => a.index - b.index)
    const succeeded = items.filter((item) => item.ok).length
    const failed = items.filter((item) => !item.ok && item.skipped !== true).length
    return { items, succeeded, failed }
  })

/**
 * One item's full lifecycle: a single attempt, optionally capped by the timeout
 * and retried on typed failures. `suspend` keeps a synchronous throw inside the
 * item's effect; without it such a throw escapes before any effect exists and
 * kills the whole batch.
 */
const runItem = <A>(options: Options<A>, input: A, index: number): Effect.Effect<string, ToolFailure> => {
  const attempt = Effect.suspend(() => {
    try {
      return options.run(input, index)
    } catch (error) {
      return Effect.fail(new ToolFailure({ message: reason(error) }))
    }
  })
  return retryAttempts(withTimeout(attempt, options.timeoutMs), options.retry)
}

const withTimeout = (
  effect: Effect.Effect<string, ToolFailure>,
  timeoutMs: number | undefined,
): Effect.Effect<string, ToolFailure> =>
  timeoutMs === undefined
    ? effect
    : Effect.timeoutOrElse(effect, {
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new ToolFailure({ message: `Item timed out after ${timeoutMs}ms` })),
      })

const retryAttempts = (
  effect: Effect.Effect<string, ToolFailure>,
  retry: RetryOptions | undefined,
): Effect.Effect<string, ToolFailure> => {
  if (retry === undefined) return effect
  const total = 1 + Math.max(0, Math.floor(retry.attempts))
  const delayMs = Math.max(0, retry.delayMs ?? 0)
  // `Ref`-free recursion: each call builds a fresh effect, so every try re-runs
  // the original source rather than replaying a settled result.
  const next = (remaining: number): Effect.Effect<string, ToolFailure> =>
    effect.pipe(
      Effect.catch((error) =>
        remaining > 1 && error instanceof ToolFailure
          ? (delayMs === 0 ? Effect.void : Effect.sleep(Duration.millis(delayMs))).pipe(
              Effect.andThen(next(remaining - 1)),
            )
          : Effect.fail(error),
      ),
    )
  return next(total)
}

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
  const skipped = result.items.filter((item) => item.skipped === true).length
  const counts = `${result.succeeded} succeeded, ${result.failed} failed`
  const lines = [
    skipped > 0 ? `${header}: ${counts}, ${skipped} skipped.` : `${header}: ${counts}.`,
  ]
  for (const item of result.items) {
    if (item.skipped === true) {
      lines.push(`- [${item.index}] skipped`)
      continue
    }
    if (item.ok) {
      const output = item.output?.trim()
      lines.push(output ? `- [${item.index}] ok: ${output}` : `- [${item.index}] ok`)
      continue
    }
    lines.push(`- [${item.index}] failed: ${item.error?.trim() || "unknown error"}`)
  }
  return lines.join("\n")
}