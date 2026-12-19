/**
 * Model-facing batched read leaf. Each item resolves, approves and pages exactly
 * like the single-file `read` tool, and the batch only decides how many items run
 * at once and how per-item failures are reported.
 *
 * Batches stay text-only: images, PDFs and skill URIs keep their single-item
 * attachment and virtual-file plumbing in `read`, so a batch never turns one
 * call into dozens of binaries in the model context.
 */
export * as MultiReadTool from "./multi-read.js"

import type { Context } from "@openplan/plugin/effect/plugin"
import { ToolFailure } from "@openplan/ai/effect"
import type { Tool } from "@openplan/schema/tool"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { SessionErrors } from "../../session/error.js"
import { Batch } from "../batch.js"
import { ReadToolFileSystem } from "../read-filesystem.js"
import { toolFailure } from "../runtime.js"
import { toModelContent } from "./read.js"

export const name = "multi_read"

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({ description: "File or directory to read" }),
      offset: ReadToolFileSystem.PageInput.fields.offset.annotate({
        description: "The line or directory entry to start reading from (1-based)",
      }),
      limit: ReadToolFileSystem.PageInput.fields.limit.annotate({
        description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)",
      }),
    }),
  ).annotate({
    description: `Ordered files or directories to read in one call, up to ${Batch.MAX_ITEMS} items.`,
  }),
}).annotate({
  description:
    "Batch of text reads. Each item is read as if by the single-file read tool, with directory listings and numbered text lines, and text output only.",
})

export const Output = Batch.Output
export type Output = typeof Output.Type

type ItemInput = typeof Input.Type["items"][number]

const failure = (item: ItemInput) => (error: unknown): ToolFailure => {
  if (error instanceof ToolFailure) return error
  if (error instanceof Environment.NotFound)
    return new ToolFailure({ message: `File not found: ${item.path}`, error })
  // `read` turns a wrong-kind path into PathKindError, but resolution and the approval boundary can
  // still surface it, so name the actual cause instead of falling through to the generic message.
  if (error instanceof Environment.WrongKind)
    return new ToolFailure({ message: `Path is not a file or directory: ${item.path}`, error })
  if (error instanceof Environment.Failed) {
    const cause = error.cause instanceof Error && error.cause.message.length > 0 ? `: ${error.cause.message}` : ""
    return new ToolFailure({ message: `Unable to read ${item.path}${cause}`, error })
  }
  if (
    error instanceof ReadToolFileSystem.BinaryFileError ||
    error instanceof ReadToolFileSystem.PathKindError ||
    error instanceof ReadToolFileSystem.DirectoryOffsetError ||
    error instanceof ReadToolFileSystem.MediaIngestLimitError
  )
    return new ToolFailure({ message: error.message, error })
  // The batch's session can disappear between approval and the read; say so rather than blaming the path.
  if (error instanceof SessionErrors.NotFoundError)
    return new ToolFailure({ message: `Session not found: ${error.sessionID}`, error })
  // Permission failures carry the policy reason or the user's correction, and a batch has no
  // later settlement pass to recover them from, so that text is the item's message.
  if (error instanceof Permission.BlockedError || error instanceof Permission.CorrectedError)
    return new ToolFailure({ message: error.message, error })
  return toolFailure(`Unable to read ${item.path}`)(error)
}

export const Plugin = {
  id: "openplan.tool.multi_read",
  effect: Effect.fn("MultiReadTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service

    const run = (item: ItemInput, context: Tool.Context) =>
      Effect.gen(function* () {
        if (item.limit === 0)
          return yield* new ToolFailure({ message: `Limit must be a positive integer: ${item.path}` })
        const target = yield* access.resolve({ path: item.path })
        yield* access.authorizeExternal([target], context)
        yield* permission.assert({
          action: "read",
          resources: [target.resource],
          save: [FileAccess.always(target)],
          ...Permission.invocation(context),
        })
        const page = yield* ReadToolFileSystem.read(target.environment.files, target.absolute, target.resource, {
          offset: item.offset,
          limit: item.limit,
        })
        if (page.type === "media")
          return yield* new ToolFailure({
            message: `${item.path} is not a text file; use the read tool for images and PDFs`,
          })
        const content = toModelContent(item.path, item.offset, page)
        // `toModelContent` also renders media attachments, which a batch never returns.
        if (typeof content !== "string")
          return yield* new ToolFailure({ message: `Unable to render ${item.path} as text` })
        return content
      }).pipe(Effect.mapError(failure(item)))

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Read several files or directories in one call. Each item behaves exactly like `read`, returning one page of numbered text lines or a directory listing; images, PDFs and skill URIs are not batched.",
                },
                permission: "read",
              }
            : { codemode: false, permission: "read" },
          description:
            "Reads multiple files or directories in one call, one page per item.\n\nEach item behaves like the read tool: text lines are prefixed by their 1-based line number, directories list their entries, and offset and limit page through large files and folders. Images, PDFs and skill URIs are not supported here; use the read tool for those.\n\nItems run with bounded concurrency, and one failing item does not abort the rest.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* Batch.guardSize(input.items.length)
              if (input.items.length === 0)
                return yield* new ToolFailure({ message: "No items: provide at least one item to read." })
              const result = yield* Batch.run({
                inputs: input.items,
                run: (item) => run(item, context),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_read"),
                metadata: { succeeded: result.succeeded, failed: result.failed },
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}