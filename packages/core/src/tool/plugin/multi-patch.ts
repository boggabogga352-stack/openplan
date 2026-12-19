/**
 * Model-facing batched patch leaf. Every item is one patch document in exactly
 * the grammar the single `patch` tool accepts, and it goes through the same
 * parse, resolve, prepare, permission, write, and format sequence. Items whose
 * patch documents name a common path run in submission order, so a batch can
 * build on its own earlier changes, while disjoint groups run concurrently
 * through the shared batch runtime.
 */
export * as MultiPatchTool from "./multi-patch.js"

import type { Context } from "@openplan/plugin/effect/plugin"
import { ToolFailure } from "@openplan/ai/effect"
import { FileDiff } from "@openplan/schema/file-diff"
import { Deferred, Effect, Result, Schema } from "effect"
import { Bom } from "@openplan/util/bom"
import { FSUtil } from "@openplan/util/fs-util"
import { Patch } from "@openplan/util/patch"
import { Batch } from "../batch.js"
import { Flag } from "../../flag.js"
import { toolFailure } from "../runtime.js"
import { Environment } from "../../environment/index.js"
import { Formatter } from "../../formatter.js"
import { FileMutation } from "../../file-mutation.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { AbsolutePath } from "../../schema.js"
import { fileDiff } from "./file-diff.js"

export const name = "multi_patch"

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      patch: Schema.String.annotate({
        description:
          "One complete patch document, from `*** Begin Patch` through `*** End Patch`, in the same grammar the patch tool accepts",
      }),
    }),
  ).annotate({
    description:
      "Patch documents to apply in submission order. Items that name the same file, including a move destination, apply one after another against the file content left by the previous item; items naming different files apply concurrently.",
  }),
}).annotate({ description: "Batched patch documents, one independent patch per item." })

type PatchItem = (typeof Input.Type)["items"][number]

export const Output = Batch.Output
export type Output = typeof Output.Type

type Prepared =
  | (Extract<Patch.Hunk, { readonly type: "add" }> & {
      readonly target: FileAccess.Target
      readonly content: string
      readonly before: string
      readonly after: string
    })
  | (Extract<Patch.Hunk, { readonly type: "delete" }> & {
      readonly target: FileAccess.Target
      readonly before: string
      readonly after: string
    })
  | (Extract<Patch.Hunk, { readonly type: "update" }> & {
      readonly target: FileAccess.Target
      readonly content: string
      readonly before: string
      readonly after: string
      readonly moveTarget?: FileAccess.Target
    })

export const Plugin = {
  id: "openplan.tool.multi_patch",
  effect: Effect.fn("MultiPatchTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const fileMutation = yield* FileMutation.Service
    const formatter = yield* Formatter.Service
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Apply several patch documents in one call. Each item is one `*** Begin Patch` ... `*** End Patch` document in the same grammar as `patch` (`*** Add File: <path>`, `*** Delete File: <path>`, `*** Update File: <path>` with optional `*** Move to: <path>` and `@@` hunks). Items touching the same file apply in submission order.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description: [
            "Apply a batch of patch documents, one per item, with the same patch language, validation, and permission behavior as the patch tool.",
            "Each item is a complete patch from `*** Begin Patch` through `*** End Patch`. It starts every operation with `*** Add File: <path>` (every content line prefixed with `+`), `*** Delete File: <path>`, or `*** Update File: <path>` (optional `*** Move to: <path>`, then `@@ [context]` hunks with space/`-`/`+` line prefixes).",
            "Items that name the same file, including a move destination, apply sequentially in submission order, so a later item sees the file content left by an earlier one. Items naming different files apply concurrently. Invalid grammar, rejected hunks, and permission denials fail only their own item and never abort the remaining items.",
            `At most ${Batch.MAX_ITEMS} items per call.`,
          ].join("\n\n"),
          input: Input,
          output: Output,
          execute: (input, context) => {
            // One item mirrors the single `patch` leaf exactly: same parsing, path resolution, hunk preparation,
            // permission request, write ordering, formatting, and failure shapes. It runs under the same per-path
            // mutation lock and reports failures as a ToolFailure so the batch runtime records them instead of
            // aborting the call.
            const apply = (item: PatchItem) => {
              const completed: string[] = []
              const parsed = Patch.parse(item.patch)
              const names = patchPaths(parsed)
              // A permission failure carries the policy reason or the user's correction, and a batch has no later
              // settlement pass to recover it from, so that text becomes the item's message instead of a generic
              // wrapper. Anything else names the paths the document was working on and the underlying reason.
              const failure = (error: unknown): ToolFailure => {
                if (error instanceof ToolFailure) return error
                if (error instanceof Permission.BlockedError || error instanceof Permission.CorrectedError)
                  return new ToolFailure({ message: error.message, error })
                const where = names.length ? ` to ${names.join(", ")}` : ""
                return new ToolFailure({ message: `Unable to apply patch${where}: ${errorMessage(error)}`, error })
              }
              const fail = (operation: string, error: unknown) => {
                return new ToolFailure({
                  message: `${operation}: ${errorMessage(error)}${completed.length ? `. Completed before failure: ${completed.join(", ")}` : ""}`,
                })
              }
              // Preparation resolves and approves each hunk, so it can fail with a permission error of its own.
              // Pass those through untouched (like the item-level `failure`) rather than flattening them into the
              // path-scoped message, which would hide that permission was denied.
              const prepareFailure = (value: string) => (error: unknown) =>
                error instanceof ToolFailure ||
                error instanceof Permission.BlockedError ||
                error instanceof Permission.CorrectedError
                  ? error
                  : toolFailure(`Unable to prepare patch at ${value}`)(error)
              return Effect.gen(function* () {
                if (!item.patch) return yield* new ToolFailure({ message: "patch is required" })
                const hunks = yield* Effect.fromResult(parsed).pipe(
                  Effect.mapError((error) => new ToolFailure({ message: `patch verification failed: ${error.message}` })),
                )
                if (hunks.length === 0) {
                  return yield* new ToolFailure({ message: "patch rejected: empty patch" })
                }
                const prepared: Prepared[] = []
                const updates = new Map<string, { target: FileAccess.Target; content: string | null }>()
                const resolveTarget = Effect.fnUntraced(function* (value: string) {
                  const target = yield* access.resolve({ path: value, kind: "file" })
                  if (!target.externalDirectory) return target
                  yield* access.authorizeExternal([target], context, {
                    filepath: target.absolute,
                    parentDir: target.externalDirectory.directory,
                  })
                  return target
                })
                for (const hunk of hunks) {
                  yield* Effect.gen(function* () {
                    const target = yield* resolveTarget(hunk.path)
                    const file = FileAccess.key(target)
                    if (hunk.type === "add") {
                      prepared.push({
                        ...hunk,
                        target,
                        content: hunk.contents,
                        before: "",
                        after: Bom.split(hunk.contents).text,
                      })
                      updates.set(file, { target, content: hunk.contents })
                      return
                    }
                    if (hunk.type === "delete") {
                      const previous = updates.get(file)?.content
                      if (previous === null) {
                        return yield* new ToolFailure({
                          message: `patch verification failed: Failed to delete ${target.resource}: file does not exist`,
                        })
                      }
                      const before =
                        previous !== undefined
                          ? Bom.split(previous).text
                          : (yield* FileMutation.readText(target.environment.files, target.absolute).pipe(
                              Effect.mapError(
                                (error) =>
                                  new ToolFailure({
                                    message: `patch verification failed: Failed to delete ${target.resource}: ${errorMessage(error)}`,
                                  }),
                              ),
                            )).text
                      prepared.push({ ...hunk, target, before, after: "" })
                      updates.set(file, { target, content: null })
                      return
                    }
                    const previous = updates.get(file)?.content
                    if (previous === null) {
                      return yield* new ToolFailure({
                        message: `patch verification failed: Failed to read file to update ${target.absolute}: file does not exist`,
                      })
                    }
                    const original =
                      previous ??
                      (yield* Effect.gen(function* () {
                        const content = yield* FileMutation.readEditableText(
                          target.environment.files,
                          target.absolute,
                        ).pipe(
                          Effect.mapError(
                            (error) =>
                              new ToolFailure({
                                message: `patch verification failed: Failed to read file to update ${target.absolute}: ${errorMessage(error)}`,
                              }),
                          ),
                        )
                        return Bom.join(content.text, content.bom)
                      }))
                    const before = Bom.split(original).text
                    const update = yield* Effect.try({
                      try: () => Patch.derive(hunk.path, hunk.chunks, original),
                      catch: (error) =>
                        new ToolFailure({ message: `patch verification failed: ${errorMessage(error)}` }),
                    })
                    const move = hunk.movePath ? yield* resolveTarget(hunk.movePath) : undefined
                    const moveTarget = move && FileAccess.key(move) !== file ? move : undefined
                    const next = Patch.joinBom(update.content, update.bom)
                    prepared.push({
                      ...hunk,
                      target,
                      content: next,
                      before,
                      after: update.content,
                      moveTarget,
                    })
                    if (moveTarget) {
                      updates.set(file, { target, content: null })
                      updates.set(FileAccess.key(moveTarget), { target: moveTarget, content: next })
                    } else {
                      updates.set(file, { target, content: next })
                    }
                  }).pipe(Effect.mapError(prepareFailure(hunk.path)))
                }

                const patchFiles = prepared.map((change) => patchFile(change))
                const targets = prepared.flatMap((change) => [
                  change.target,
                  ...(change.type === "update" && change.moveTarget ? [change.moveTarget] : []),
                ])
                yield* permission.assert({
                  action: "edit",
                  resources: [...new Set(targets.map((target) => target.resource))],
                  save: [...new Set(targets.map(FileAccess.always))],
                  metadata: {
                    filepath: targets.map((target) => target.resource).join(", "),
                    diff: patchFiles.map((file) => `${file.patch}\n`).join(""),
                    files: patchFiles,
                  },
                  ...Permission.invocation(context),
                })

                yield* Effect.forEach(
                  prepared,
                  (change) =>
                    Effect.gen(function* () {
                      const moveTarget = change.type === "update" ? change.moveTarget : undefined
                      const target = moveTarget ?? change.target
                      // On macOS and Windows a move that only changes case targets the same file, so the new name
                      // already exists, and writing it then removing the old one would delete the file. Such a move
                      // writes in place and renames. Symlinks keep the write-and-remove path, which leaves their
                      // target alone. The same path in another environment is another file, so a move there is never
                      // a rename.
                      const recased =
                        moveTarget !== undefined &&
                        moveTarget.environment.id === change.target.environment.id &&
                        moveTarget.absolute.toLowerCase() === change.target.absolute.toLowerCase() &&
                        (yield* change.target.environment.files.stat(change.target.absolute).pipe(
                          Effect.map((info) => info.type === "file"),
                          Effect.orElseSucceed(() => false),
                        )) &&
                        (yield* moveTarget.environment.files.stat(moveTarget.absolute).pipe(
                          Effect.as(true),
                          Effect.orElseSucceed(() => false),
                        ))
                      if (change.type === "delete")
                        yield* change.target.environment.files
                          .remove(change.target.absolute)
                          .pipe(Effect.mapError((error) => fail(`Failed to delete ${change.target.resource}`, error)))
                      if (change.type !== "delete") {
                        const written = recased ? change.target : target
                        yield* written.environment.files
                          .write(written.absolute, new TextEncoder().encode(change.content))
                          .pipe(Effect.mapError((error) => fail(`Failed to write ${target.resource}`, error)))
                      }
                      if (moveTarget && recased)
                        yield* change.target.environment.files
                          .move(change.target.absolute, moveTarget.absolute)
                          .pipe(Effect.mapError((error) => fail(`Failed to rename ${change.target.resource}`, error)))
                      if (moveTarget && !recased)
                        yield* change.target.environment.files
                          .remove(change.target.absolute)
                          .pipe(
                            Effect.mapError((error) =>
                              fail(`Wrote ${moveTarget.resource} but failed to remove ${change.target.resource}`, error),
                            ),
                          )
                      completed.push(target.resource)
                    }),
                  { discard: true },
                )
                const formatted = new Map<string, string>()
                yield* Effect.forEach(
                  [...updates.values()].flatMap((update) => (update.content === null ? [] : [update.target])),
                  (target) =>
                    Effect.gen(function* () {
                      const current = yield* FileMutation.readText(target.environment.files, target.absolute).pipe(
                        Effect.mapError((error) => fail(`Failed to read ${target.absolute}`, error)),
                      )
                      formatted.set(
                        FileAccess.key(target),
                        (yield* formatter.file(target))
                          ? yield* FileMutation.syncTextBom(target.environment.files, target.absolute, current.bom).pipe(
                              Effect.mapError((error) => fail(`Failed to sync ${target.absolute}`, error)),
                            )
                          : current.text,
                      )
                    }),
                  { discard: true },
                )
                const files = prepared.map((change) => {
                  if (change.type === "delete") return patchFile(change)
                  const target = change.type === "update" && change.moveTarget ? change.moveTarget : change.target
                  return patchFile(change, formatted.get(FileAccess.key(target)))
                })
                return [
                  "Success. Updated the following files:",
                  ...files.map(
                    (file) => `${file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"} ${file.file}`,
                  ),
                ].join("\n")
              }).pipe(
                // The lock is taken before any path resolves, because resolving asks for approval one hunk at a time.
                // The lock locates each typed path, so one that names a machine locks on that machine.
                fileMutation.withLock(names),
                Effect.mapError(failure),
              )
            }

            return Effect.gen(function* () {
              yield* Batch.guardSize(input.items.length)
              if (input.items.length === 0)
                return yield* new ToolFailure({ message: "Empty batch: provide at least one patch item in `items`." })
              // Every path an item's patch names, including a move destination, gates later items on that path. Parse
              // is pure, but two spellings of one file (`a.txt` and `./a.txt`) are different strings while the
              // mutation lock keys on the resolved location. Resolve each item's typed paths to the same
              // `FileAccess.key` here, before any item starts, so equivalent spellings share one gate. `locate` is
              // lexical: it neither reads, writes, nor asks for approval, so this pass cannot prompt the user or
              // touch the disk; a path that cannot be located leaves its item un-gated and that item fails on its
              // own inside `apply`, exactly as a malformed document does.
              const keys = yield* Effect.forEach(input.items, (item) =>
                Effect.forEach(patchPaths(Patch.parse(item.patch)), (value) =>
                  access.locate(value).pipe(
                    Effect.map((place) =>
                      FileAccess.key({
                        absolute: AbsolutePath.make(FSUtil.resolve(place.absolute)),
                        environment: place.environment,
                      }),
                    ),
                    Effect.orElseSucceed(() => undefined),
                  ),
                ).pipe(
                  Effect.map((located) => [
                    ...new Set(located.filter((key): key is string => key !== undefined)),
                  ]),
                ),
              )
              // Gates are built here, in submission order, so the wait order is the order the model submitted rather
              // than the order fibers happen to start. Each gate only points at an earlier item, so waiting on several
              // paths at once cannot cycle. A failing item still releases its gates: later items on those paths run
              // against whatever the successful writes left behind.
              const tails = new Map<string, Deferred.Deferred<void>>()
              const gates = keys.map((paths) => {
                const deps = paths.flatMap((path) => {
                  const tail = tails.get(path)
                  return tail ? [tail] : []
                })
                const done = Deferred.makeUnsafe<void>()
                for (const path of paths) tails.set(path, done)
                return { deps, done }
              })
              const result = yield* Batch.run({
                inputs: input.items,
                concurrency: Batch.DEFAULT_CONCURRENCY,
                run: (item, index) =>
                  Effect.gen(function* () {
                    for (const gate of gates[index]!.deps) yield* Deferred.await(gate)
                    return yield* apply(item)
                  }).pipe(Effect.ensuring(Deferred.succeed(gates[index]!.done, undefined))),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_patch"),
              }
            })
          },
        }),
      )
      .pipe(Effect.orDie)
  }),
}

/** Every typed path a parsed patch document names, including a move destination, in document order. */
function patchPaths(parsed: ReturnType<typeof Patch.parse>) {
  if (Result.isFailure(parsed)) return []
  return [
    ...new Set(
      parsed.success.flatMap((hunk) => [
        hunk.path,
        ...(hunk.type === "update" && hunk.movePath ? [hunk.movePath] : []),
      ]),
    ),
  ]
}

function errorMessage(error: unknown) {
  if (error instanceof Environment.NotFound) return "file does not exist"
  if (error instanceof Environment.WrongKind)
    return error.actual === "directory" ? "path is a directory" : `path is ${error.actual}`
  if (error instanceof Environment.Failed) return errorMessage(error.cause)
  return error instanceof Error ? error.message : String(error)
}

function patchFile(change: Prepared, after = change.after): typeof FileDiff.Info.Type {
  const target = (change.type === "update" ? change.moveTarget : undefined)?.resource ?? change.target.resource
  const diff = fileDiff(
    change.target.absolute,
    change.before,
    after,
    change.type === "add" ? "added" : change.type === "delete" ? "deleted" : "modified",
  )
  return {
    ...diff,
    file: target,
    patch: trimDiff(diff.patch),
  }
}

function trimDiff(diff: string) {
  const lines = diff.split("\n")
  const content = lines.filter(
    (line) =>
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
      !line.startsWith("---") &&
      !line.startsWith("+++"),
  )
  if (content.length === 0) return diff
  const indent = content.reduce((result, line) => {
    const value = line.slice(1)
    if (value.trim().length === 0) return result
    return Math.min(result, value.match(/^(\s*)/)?.[1].length ?? result)
  }, Infinity)
  if (indent === Infinity || indent === 0) return diff
  return lines
    .map((line) => {
      if (
        (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
        !line.startsWith("---") &&
        !line.startsWith("+++")
      ) {
        return line[0] + line.slice(1 + indent)
      }
      return line
    })
    .join("\n")
}