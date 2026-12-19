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
          'Glob filter for the files searched by `type: "grep"` (for example, "*.ts" or "*.{ts,tsx}"). Ignored by `glob`.',
      }),
    }),
  ).annotate({ description: "Searches to run in this batch, in submission order." }),
}).annotate({
  description:
    "Run many glob and grep searches in one call. Each item is dispatched to the same ripgrep-backed implementation as the `glob` and `grep` tools, with the same permission checks, and results are returned in item order. A failing item never aborts the rest of the batch.",
})

export const Output = Batch.Output
export type Output = typeof Batch.Output.Type

type ItemInput = typeof Input.Type["items"][number]

/** Per-item line budget: a 64-item batch must not be able to flood the model context. */
const MAX_LINES = 200

/** Per-line character budget, keeping one pathological match line from dominating an item. */
const MAX_LINE_CHARS = 400

const clamp = (line: string) =>
  line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS)}…`

const truncate = (lines: ReadonlyArray<string>): string => {
  const clamped = lines.map(clamp)
  if (clamped.length <= MAX_LINES) return clamped.join("\n")
  return [
    ...clamped.slice(0, MAX_LINES),
    `… truncated: showing the first ${MAX_LINES} of ${clamped.length} lines.`,
  ].join("\n")
}

const renderGlob = (entries: ReadonlyArray<string>, truncated: boolean): string => {
  const lines = entries.length === 0 ? ["No files found"] : [`Found ${entries.length} files`, ...entries]
  if (truncated) lines.push("(Results are truncated: consider a more specific path or pattern.)")
  return truncate(lines)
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
  if (truncated) lines.push("", "(Results are truncated: consider a more specific path or pattern.)")
  return truncate(lines)
}

const failure = (item: ItemInput) => (error: unknown): ToolFailure => {
  if (error instanceof ToolFailure) return error
  if (error instanceof Ripgrep.InvalidGlobError)
    return new ToolFailure({
      message: `Invalid glob in ${item.type === "grep" ? "include" : "pattern"} ${error.message}`,
    })
  if (error instanceof Ripgrep.InvalidPatternError)
    return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
  return toolFailure(`Unable to ${item.type === "glob" ? "find files" : "grep"} for ${item.pattern}`)(error)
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
            "Run many glob and grep searches in one call. Each item dispatches to the same ripgrep-backed implementation as the `glob` and `grep` tools, with the same permission checks, and results come back in item order. Per-item output is trimmed, and one failing item never aborts the batch.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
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