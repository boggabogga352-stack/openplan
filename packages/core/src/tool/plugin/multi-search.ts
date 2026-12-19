export * as MultiSearchTool from "./multi-search.js"

import type { Context } from "@openplan/plugin/effect/plugin"
import { ToolFailure } from "@openplan/ai/effect"
import type { Tool } from "@openplan/schema/tool"
import { Effect, Schema } from "effect"
import path from "path"
import { Batch } from "../batch.js"
import { toolFailure } from "../runtime.js"
import { ToolSearch } from "../search.js"
import { FileAccess } from "../../file-access.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { Ripgrep } from "../../ripgrep.js"

export const name = "multi_search"

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["glob", "grep"]).annotate({
        description: 'Search kind: "glob" matches file paths, "grep" matches file contents.',
      }),
      pattern: Schema.String.annotate({
        description:
          'Glob pattern for `type: "glob"`; regular expression (or literal text) for `type: "grep"`.',
      }),
      path: Schema.optional(Schema.String).annotate({
        description:
          "Narrows the search root, relative to the working directory. `glob` requires a directory; `grep` accepts a directory or a single file. Defaults to the working directory.",
      }),
      include: Schema.optional(Schema.String).annotate({
        description:
          'Glob filter for the files searched by `type: "grep"` (for example, "*.ts" or "*.{ts,tsx}"). Valid only for `grep`: a `glob` item that sets `include` is rejected, so fold the filter into `pattern` instead (for example, "**/*.ts").',
      }),
    }),
  ).annotate({ description: "Searches to run in this batch, in submission order." }),
}).annotate({
  description:
    "Run many glob and grep searches in one call. Each item is dispatched to the same ripgrep-backed implementation as the `glob` and `grep` tools, with the same permission checks, and results are returned in item order. `include` filters files for grep items only: a glob item that sets it is rejected, so fold that filter into `pattern` (for example, \"**/*.ts\"). A failing item never aborts the rest of the batch.",
})

export const Output = Batch.Output
export type Output = typeof Batch.Output.Type

type ItemInput = typeof Input.Type["items"][number]

/** Per-item line budget: a 64-item batch must not be able to flood the model context. */
const MAX_LINES = 200

/** Per-item search cap, matching the single-item tools' default under `ToolSearch.bounded`. */
const SEARCH_LIMIT = FileSystem.DEFAULT_SEARCH_LIMIT

/** Per-line character budget, keeping one pathological match line from dominating an item. */
const MAX_LINE_CHARS = 400

/** Names both caps so a model can tell a display cut from an exhausted search. */
const CAPS = `per-item render cap is ${MAX_LINES} lines and the search returns at most ${SEARCH_LIMIT} results`

const clamp = (line: string) =>
  line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS)}…`

const truncate = (lines: ReadonlyArray<string>, searchTruncated: boolean): string => {
  const clamped = lines.map(clamp)
  const rendered = clamped.length > MAX_LINES
  // A search cut alone still needs a marker: the header count is a cap, not a total.
  if (!searchTruncated && !rendered) return clamped.join("\n")
  const detail = rendered
    ? `showing the first ${MAX_LINES} of ${clamped.length} lines`
    : `showing all ${clamped.length} lines from the first ${SEARCH_LIMIT} search results`
  return [
    ...clamped.slice(0, MAX_LINES),
    `… truncated: ${detail}; ${CAPS}. Narrow the path or pattern to see more.`,
  ].join("\n")
}

const renderGlob = (entries: ReadonlyArray<string>, truncated: boolean): string => {
  const lines = entries.length === 0 ? ["No files found"] : [`Found ${entries.length} files`, ...entries]
  return truncate(lines, truncated)
}

interface LocatedMatch {
  readonly path: string
  readonly line: number
  readonly text: string
}

const renderGrep = (matches: ReadonlyArray<LocatedMatch>, truncated: boolean): string => {
  const lines = matches.length === 0 ? ["No matches found"] : [`Found ${matches.length} matches`]
  let current = ""
  for (const match of matches) {
    if (match.path !== current) {
      if (current) lines.push("")
      lines.push(`${match.path}:`)
      current = match.path
    }
    lines.push(`  Line ${match.line}: ${match.text}`)
  }
  return truncate(lines, truncated)
}

/** Explains a rejected `include` on a glob item; the per-item failure keeps the batch alive. */
const INCLUDE_ON_GLOB =
  'include applies only to type: "grep"; for a glob item fold the filter into pattern instead (for example, "**/*.md").'

const failure = (item: ItemInput) => (error: unknown): ToolFailure => {
  if (error instanceof ToolFailure) return error
  // Match the single-item tools: the runtime settles permission failures as the policy reason, so carry it verbatim.
  if (error instanceof Permission.BlockedError) return new ToolFailure({ message: error.message })
  if (error instanceof Permission.CorrectedError) return new ToolFailure({ message: error.feedback })
  if (error instanceof Ripgrep.InvalidGlobError)
    return new ToolFailure({
      message: `Invalid glob in ${item.type === "grep" ? "include" : "pattern"} ${error.message}`,
    })
  if (error instanceof Ripgrep.InvalidPatternError)
    return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
  return toolFailure(
    item.type === "glob" ? `Unable to find files matching ${item.pattern}` : `Unable to grep for ${item.pattern}`,
  )(error)
}

export const Plugin = {
  id: "openplan.tool.multi_search",
  effect: Effect.fn("MultiSearchTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service

    const run = (item: ItemInput, context: Tool.Context) =>
      Effect.gen(function* () {
        if (item.type === "glob") {
          if (item.include !== undefined)
            return yield* Effect.fail(new ToolFailure({ message: INCLUDE_ON_GLOB }))
          const searchPath = item.path ?? "."
          const target = yield* access.resolve({ path: searchPath, kind: "directory" })
          yield* ToolSearch.available(target.environment)
          yield* access.authorizeExternal([target], context)
          yield* permission.assert({
            action: "glob",
            resources: [item.pattern],
            save: ["*"],
            metadata: { root: searchPath, path: item.path },
            ...Permission.invocation(context),
          })
          const type = yield* ToolSearch.pathType(target.environment.files, target.absolute, searchPath)
          if (type !== "directory")
            return yield* Effect.fail(new ToolFailure({ message: `Search path is not a directory: ${searchPath}` }))
          const root = target.absolute
          const result = yield* ToolSearch.bounded(FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
            ripgrep.glob({
              environment: target.environment,
              cwd: root,
              pattern: item.pattern,
              limit,
            }),
          )
          return renderGlob(
            result.items.map((entry) =>
              path.relative(location.directory, path.resolve(root, entry.path)),
            ),
            result.truncated,
          )
        }

        const searchPath = item.path ?? "."
        const target = yield* access.resolve({ path: searchPath })
        yield* ToolSearch.available(target.environment)
        yield* access.authorizeExternal([target], context)
        yield* permission.assert({
          action: "grep",
          resources: [item.pattern],
          save: ["*"],
          metadata: { root: ".", path: item.path, include: item.include },
          ...Permission.invocation(context),
        })
        const root = target.absolute
        const type = yield* ToolSearch.pathType(target.environment.files, root, searchPath)
        const cwd = type === "directory" ? root : path.dirname(root)
        const result = yield* ToolSearch.bounded(FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
          ripgrep.grep({
            environment: target.environment,
            cwd,
            pattern: item.pattern,
            file: type === "file" ? path.basename(root) : undefined,
            include: item.include,
            limit,
          }),
        )
        return renderGrep(
          result.items.map((match) => ({
            path: path.relative(location.directory, path.resolve(cwd, match.entry.path)),
            line: match.line,
            text: match.text,
          })),
          result.truncated,
        )
      }).pipe(Effect.mapError(failure(item)))

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, permission: "read" },
          description:
            "Run many glob and grep searches in one call. Each item dispatches to the same ripgrep-backed implementation as the `glob` and `grep` tools, with the same permission checks, and results come back in item order. `include` applies to grep items only (a glob item that sets it is rejected), per-item output is trimmed with both caps reported, and one failing item never aborts the batch.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.items.length === 0)
                return yield* Effect.fail(
                  new ToolFailure({
                    message: "Empty batch: provide at least one search item in `items` (for example, a glob or grep).",
                  }),
                )
              yield* Batch.guardSize(input.items.length)
              const result = yield* Batch.run({
                inputs: input.items,
                run: (item) => run(item, context),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_search"),
                metadata: { succeeded: result.succeeded, failed: result.failed },
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}