/**
 * Model-facing batched file-write leaf. Each item resolves, approves, writes and
 * formats exactly like the single-file `write` tool; the batch only decides how
 * many items run at once and how per-item failures are reported.
 *
 * This tool is deliberately not transactional. Items are independent writes, so
 * a batch that fails partway leaves the files it already wrote in place. That
 * keeps per-item behaviour identical to `write` and avoids holding locks or
 * staging content across a whole batch.
 */
export * as MultiWriteTool from "./multi-write.js"

import type { Context } from "@openplan/plugin/effect/plugin"
import { ToolFailure } from "@openplan/ai/effect"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { FileWrite } from "../../file-write.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { Batch } from "../batch.js"

export const name = "multi_write"

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description: "Path to the file to write to",
      }),
      content: Schema.String.annotate({ description: "Content to write to the file" }),
    }),
  ).annotate({
    description: `Ordered files to write in one call, up to ${Batch.MAX_ITEMS} items.`,
  }),
}).annotate({
  description: "Batch of whole-file writes. Each item is written as if by the single-file write tool.",
})

export const Output = Batch.Output
export type Output = typeof Output.Type

type ItemInput = typeof Input.Type["items"][number]

const reason = (error: unknown): string => {
  if (error instanceof Environment.NotFound) return "file does not exist"
  if (error instanceof Environment.WrongKind)
    return error.actual === "directory" ? "path is a directory" : `path is ${error.actual}`
  if (error instanceof Environment.Failed) return reason(error.cause)
  if (error instanceof Error) return error.message || String(error)
  return String(error)
}

const failure = (item: ItemInput) => (error: unknown): ToolFailure => {
  if (error instanceof ToolFailure) return error
  // Permission failures carry the policy reason or the user's correction, and a batch has no
  // later settlement pass to recover them from, so that text is the item's message.
  if (error instanceof Permission.BlockedError || error instanceof Permission.CorrectedError)
    return new ToolFailure({ message: error.message, error })
  return new ToolFailure({ message: `Unable to write ${item.path}: ${reason(error)}`, error })
}

export const Plugin = {
  id: "openplan.tool.multi_write",
  effect: Effect.fn("MultiWriteTool.Plugin")(function* (ctx: Context) {
    const fileWrite = yield* FileWrite.Service
    const flags = yield* Flag.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: false,
                  description:
                    "Write several files in one call. Each item creates or overwrites a file exactly like `write`, with missing parent directories created automatically. Items are independent: a failure in one item does not roll back files already written.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description:
            "Writes multiple files to the local filesystem in one call, creating or overwriting each one.\n\nMissing parent directories are created automatically for every item.\n\nItems are independent and run with bounded concurrency; one failing item does not abort the rest, and files already written stay written. Use the write tool for a single file and the edit tool for partial changes.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.items.length === 0)
                return yield* new ToolFailure({ message: "No items: submit at least one item to write." })
              // `Batch.run` already rejects oversized batches before any item starts, so the tool
              // level needs no `Batch.guardSize` call of its own.
              const result = yield* Batch.run({
                inputs: input.items,
                run: (item) =>
                  fileWrite.write(item, context).pipe(
                    Effect.map(
                      (written) => `${written.existed ? "Wrote" : "Created"} file successfully: ${written.resource}`,
                    ),
                    Effect.mapError(failure(item)),
                  ),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_write"),
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}