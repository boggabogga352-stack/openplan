/**
 * Model-facing batched exact-edit leaf. Every item applies exactly the matching,
 * permission, and failure behavior of the single `edit` tool. Items naming the
 * same path run in submission order against the evolving file content, so a
 * batch can build on its own earlier edits, while different paths run
 * concurrently through the shared batch runtime.
 */
export * as MultiEditTool from "./multi-edit.js"

import type { Context } from "@openplan/plugin/effect/plugin"
import { ToolFailure } from "@openplan/ai/effect"
import { Deferred, Effect, Schema } from "effect"
import { Batch } from "../batch.js"
import { Flag } from "../../flag.js"
import { toolFailure } from "../runtime.js"
import { FileMutation } from "../../file-mutation.js"
import { FileWrite } from "../../file-write.js"
import { Permission } from "../../permission.js"
import { fileDiff } from "./file-diff.js"

export const name = "multi_edit"

export const Input = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description: "File to edit",
      }),
      oldString: Schema.String.annotate({ description: "Exact text to find and replace" }),
      newString: Schema.String.annotate({
        description: "Text to replace oldString with (must differ from oldString)",
      }),
      replaceAll: Schema.optional(Schema.Boolean).annotate({
        description:
          "Whether to replace every occurrence of this item's oldString. When false, oldString must match exactly once. Defaults to false.",
      }),
    }),
  ).annotate({
    description:
      "Edits to apply in submission order. Items that name the same path apply one after another against the file content left by the previous item; items naming different paths apply concurrently.",
  }),
}).annotate({ description: "Batched exact-text replacements, one independent edit per item." })

type EditItem = (typeof Input.Type)["items"][number]

export const Output = Batch.Output
export type Output = typeof Output.Type

const crlf = "\r\n"

interface Match {
  readonly start: number
  readonly end: number
}

const normalizeForMatch = (value: string) =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")

const findOccurrences = (content: string, search: string) => {
  const result: Match[] = []
  let offset = 0
  while ((offset = content.indexOf(search, offset)) !== -1) {
    result.push({ start: offset, end: offset + search.length })
    offset += search.length
  }
  return result
}

const findLineOccurrences = (content: string, search: string) => {
  const trailingNewline = search.endsWith("\n")
  const expected = search.split("\n")
  if (trailingNewline) expected.pop()
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)]
    .filter((match) => match[0] !== "")
    .map((match) => {
      const newline = match[0].endsWith("\n")
      const text = newline ? match[0].slice(0, -1) : match[0]
      return {
        start: match.index,
        end: match.index + match[0].length,
        text,
        contentEnd: match.index + text.length - (text.endsWith("\r") ? 1 : 0),
        newline,
      }
    })
  const candidates = lines.flatMap((line, index) => {
    const actual = lines.slice(index, index + expected.length)
    if (actual.length !== expected.length) return []
    if (
      !actual.every(
        (item, lineIndex) =>
          normalizeForMatch(item.text.trimEnd()) === normalizeForMatch(expected[lineIndex].trimEnd()),
      )
    )
      return []
    const last = actual.at(-1)!
    if (trailingNewline && !last.newline) return []
    return [{ start: line.start, end: trailingNewline ? last.end : last.contentEnd }]
  })
  return candidates.reduce<Match[]>((result, candidate) => {
    if (result.some((match) => match.end > candidate.start && match.start < candidate.end)) return result
    result.push(candidate)
    return result
  }, [])
}

const hasBareLf = (text: string) => {
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (index === 0 || text.charCodeAt(index - 1) !== 13) return true
  }
  return false
}

/** The dominant line ending in text, or fallback when there is none. */
const lineEnding = (text: string, fallback: string) => {
  if (!text.includes(crlf)) return text.includes("\n") ? "\n" : fallback
  const crlfCount = text.split(crlf).length - 1
  const lfCount = text.split("\n").length - 1 - crlfCount
  if (crlfCount === lfCount) return fallback
  return crlfCount > lfCount ? crlf : "\n"
}

/**
 * Joins the replacement's lines with line endings taken from the matched source region. A replacement line that
 * keeps a region line (longest common subsequence, compared like the trailing-whitespace tier) reuses that line's
 * ending; a line that changes in place reuses the ending of the line it replaces; only lines beyond those take
 * `fallback`. Unchanged context inside a match therefore keeps its bytes even in a mixed-ending file.
 */
const withRegionEndings = (region: string, replacement: string, fallback: string) => {
  if (!replacement.includes("\n")) return replacement
  if (!region.includes("\n")) return fallback === "\n" ? replacement : replacement.replaceAll("\n", fallback)
  if (fallback === "\n" && !region.includes(crlf)) return replacement
  if (fallback === crlf && !hasBareLf(region)) return replacement.replaceAll("\n", crlf)
  const before = region.split(/\r?\n/)
  const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0])
  const after = replacement.split("\n")
  const key = (line: string) => normalizeForMatch(line.trimEnd())
  const source = alignLines(before.map(key), after.map(key))
  return after
    .map((line, index) => (index === after.length - 1 ? line : line + (endings[source[index]!] ?? fallback)))
    .join("")
}

/**
 * For each line of `after`, the index of the `before` line it keeps (longest common subsequence) or, between kept
 * lines, the line it takes the place of; undefined for lines with no counterpart.
 */
const alignLines = (before: string[], after: string[]) => {
  const width = after.length + 1
  const table = new Uint32Array((before.length + 1) * width)
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      table[i * width + j] =
        before[i] === after[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
  const result: (number | undefined)[] = []
  const gap = { before: [] as number[], after: [] as number[] }
  const flush = () => {
    gap.after.forEach((j, k) => (result[j] = gap.before[k]))
    gap.before = []
    gap.after = []
  }
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush()
      result[j++] = i++
      continue
    }
    if (table[(i + 1) * width + j] >= table[i * width + j + 1]) gap.before.push(i++)
    else gap.after.push(j++)
  }
  while (i < before.length) gap.before.push(i++)
  while (j < after.length) gap.after.push(j++)
  flush()
  return result
}

/**
 * Matches against the LF view Read shows the model, then maps offsets back to the source, so CRLF and mixed line
 * endings neither block matches nor leak into untouched regions.
 */
const matchView = (source: string, oldString: string, newString: string) => {
  const hasCr = source.includes("\r")
  const view = hasCr ? source.replaceAll(crlf, "\n") : source
  const search = oldString.replaceAll(crlf, "\n")
  const replacement = newString.replaceAll(crlf, "\n")
  const exact = findOccurrences(view, search)
  // These one-to-one mappings preserve offsets into the LF view.
  const unicode = exact.length > 0 ? [] : findOccurrences(normalizeForMatch(view), normalizeForMatch(search))
  const trailing = exact.length > 0 || unicode.length > 0 ? [] : findLineOccurrences(view, search)
  const found = exact.length > 0 ? exact : unicode.length > 0 ? unicode : trailing
  if (!hasCr) {
    return {
      matches: found,
      replace: () => replacement,
    }
  }
  const removed = [...source.matchAll(/\r\n/g)].map((match, index) => match.index - index)
  const fileEnding = lineEnding(source, "\n")
  return {
    matches: found.map((match) => ({
      start: match.start + countBefore(removed, match.start),
      end: match.end + countBefore(removed, match.end),
    })),
    replace: (match: Match) => {
      const region = source.slice(match.start, match.end)
      return withRegionEndings(region, replacement, lineEnding(region, fileEnding))
    },
  }
}

const hintLines = 12
const hintLineLength = 200

/**
 * A short hint for an oldString miss, so the next attempt can succeed without rereading the file: newString is
 * already there (often an edit that already applied), or the lines closest to oldString, numbered like Read output.
 * Lines vote for where oldString starts when they match ignoring all whitespace; at least half must agree. Only the
 * span from the first to the last line that matched is shown, so padding oldString cannot reveal the lines after it.
 */
const missHint = (source: string, oldString: string, newString: string) => {
  const view = source.replaceAll(crlf, "\n")
  const replacement = newString.replaceAll(crlf, "\n")
  if (replacement.trim().length >= 20 && normalizeForMatch(view).includes(normalizeForMatch(replacement)))
    return "newString is already in the file, so this edit may already be applied."
  const key = (line: string) => normalizeForMatch(line).replace(/\s+/g, " ").trim()
  const distinct = (line: string) => /[\p{L}\p{N}]/u.test(line)
  const lines = view.split("\n")
  const search = oldString.replaceAll(crlf, "\n").split("\n")
  const positions = new Map<string, number[]>()
  lines.forEach((line, index) => {
    const value = key(line)
    if (!distinct(value)) return
    const found = positions.get(value)
    if (found) found.push(index)
    else positions.set(value, [index])
  })
  const votes = new Map<number, number>()
  const wanted = search.filter((line, offset) => {
    const value = key(line)
    if (!distinct(value)) return false
    for (const index of positions.get(value) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1)
    return true
  }).length
  const [start, count] = [...votes].reduce((best, vote) => (vote[1] > best[1] ? vote : best), [0, 0])
  if (count === 0 || count * 2 < wanted) return
  const matched = search.flatMap((line, offset) => {
    const value = key(line)
    const index = start + offset
    return value !== "" && index >= 0 && index < lines.length && key(lines[index]) === value ? [index] : []
  })
  const from = matched[0]
  const to = Math.min(matched.at(-1)! + 1, from + hintLines)
  return [
    "The closest lines in the file:",
    ...lines
      .slice(from, to)
      .map(
        (line, index) =>
          `${from + index + 1}: ${line.length > hintLineLength ? `${line.slice(0, hintLineLength)}…` : line}`,
      ),
  ].join("\n")
}

/** Number of sorted positions strictly before offset. */
const countBefore = (positions: number[], offset: number) => {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (positions[middle] < offset) low = middle + 1
    else high = middle
  }
  return low
}

export const Plugin = {
  id: "openplan.tool.multi_edit",
  effect: Effect.fn("MultiEditTool.Plugin")(function* (ctx: Context) {
    const fileMutation = yield* FileMutation.Service
    const fileWrite = yield* FileWrite.Service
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
                    "Apply several exact-text edits in one call. Each item replaces `oldString` with `newString` (must differ) exactly like `edit`. Items sharing the same `path` apply in submission order against the evolving file; different paths apply concurrently. Use one item per independent change instead of many separate `edit` calls.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description: [
            "Apply a batch of exact-text replacements, one per item, with the same matching rules as the edit tool.",
            "Each item finds and replaces exact text in its own file. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. An item fails if its oldString is not found.",
            "By default an item's oldString must identify a UNIQUE location. Multiple matches FAIL unless that item sets replaceAll to true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence.",
            "Items that name the same path apply sequentially in submission order, so a later item sees the file content left by an earlier one. Items naming different paths apply concurrently. A failing item is reported in the batch summary and never aborts the remaining items.",
            `At most ${Batch.MAX_ITEMS} items per call.`,
          ].join("\n\n"),
          input: Input,
          output: Output,
          execute: (input, context) => {
            // One item mirrors the single `edit` leaf exactly: same validation, matching, permission flow, and
            // failures. It runs under the same per-path mutation lock and reports failures as a ToolFailure so the
            // batch runtime records them instead of aborting the call.
            const apply = (item: EditItem) => {
              return Effect.gen(function* () {
                if (item.oldString === item.newString) {
                  return yield* new ToolFailure({
                    message: "No changes to apply: oldString and newString are identical.",
                  })
                }
                if (item.oldString === "") {
                  return yield* new ToolFailure({
                    message: "oldString must not be empty. Use write to create or overwrite a file.",
                  })
                }

                const target = yield* fileWrite.target(item.path, context)

                const original = yield* FileMutation.readEditableText(target.environment.files, target.absolute).pipe(
                  Effect.catchTag("Environment.NotFound", () =>
                    Effect.fail(new ToolFailure({ message: `File not found: ${item.path}` })),
                  ),
                  Effect.catchTag("FileMutation.InvalidUtf8Error", (error) =>
                    Effect.fail(new ToolFailure({ message: `Unable to edit ${item.path}: ${error.message}` })),
                  ),
                  Effect.catchTag("Environment.WrongKind", (error) =>
                    error.actual === "directory"
                      ? Effect.fail(new ToolFailure({ message: `Path is a directory, not a file: ${item.path}` }))
                      : Effect.fail(new ToolFailure({ message: `Unable to edit ${item.path}`, error })),
                  ),
                )
                const source = original.text
                // Strings that differ only in \r ask to change line endings themselves, so they apply to the exact
                // bytes. Every other edit matches the LF view Read shows the model and keeps the file's endings.
                const endingsOnly = item.oldString.replaceAll("\r", "") === item.newString.replaceAll("\r", "")
                const { matches, replace } = endingsOnly
                  ? { matches: findOccurrences(source, item.oldString), replace: () => item.newString }
                  : matchView(source, item.oldString, item.newString)
                const replacements = matches.length
                const selected = item.replaceAll === true ? matches : matches.slice(0, 1)
                const replaced = [
                  ...selected.flatMap((match, index) => [
                    source.slice(selected[index - 1]?.end ?? 0, match.start),
                    replace(match),
                  ]),
                  source.slice(selected.at(-1)?.end ?? 0),
                ].join("")
                const preview =
                  replacements > 0 && (replacements === 1 || item.replaceAll === true)
                    ? fileDiff(target.resource, source, replaced)
                    : undefined
                yield* fileWrite.authorize(target, context, preview ? { ...preview } : undefined)
                if (replacements === 0) {
                  // The hint shows file contents, so only when reading this file is already allowed.
                  const readable = yield* permission.allows({
                    action: "read",
                    resources: [target.resource],
                    save: ["*"],
                    ...Permission.invocation(context),
                  })
                  const hint = readable ? missHint(source, item.oldString, item.newString) : undefined
                  return yield* new ToolFailure({
                    message: `Could not find oldString in ${item.path}. It must match exactly, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`,
                  })
                }
                if (replacements > 1 && item.replaceAll !== true) {
                  return yield* new ToolFailure({
                    message: `Found ${replacements} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`,
                  })
                }
                if (replaced === source) {
                  return yield* new ToolFailure({
                    message: endingsOnly
                      ? `No changes to apply: ${item.path} already has those line endings.`
                      : `No changes to apply: the edit leaves ${item.path} unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.`,
                  })
                }
                const result = yield* fileWrite.commit(target, replaced)
                return `Edited ${result.resource} (${replacements} replacement${replacements === 1 ? "" : "s"})`
              }).pipe(fileMutation.withLock([item.path]), Effect.mapError(toolFailure(`Unable to edit ${item.path}`)))
            }

            return Effect.gen(function* () {
              yield* Batch.guardSize(input.items.length)
              // Submit every item to the batch runtime, but make items that share a path wait for the previous item
              // on that path. The gates are built here, in submission order, so the wait order is the order the model
              // submitted rather than the order fibers happen to start. A failing item still releases its gate: the
              // next item on the same path runs against whatever the successful writes left behind.
              const tails = new Map<string, Deferred.Deferred<void>>()
              const gates = input.items.map((item) => {
                const gate = tails.get(item.path)
                const done = Deferred.makeUnsafe<void>()
                tails.set(item.path, done)
                return { gate, done }
              })
              const result = yield* Batch.run({
                inputs: input.items,
                concurrency: Batch.DEFAULT_CONCURRENCY,
                run: (item, index) =>
                  Effect.gen(function* () {
                    const { gate } = gates[index]!
                    if (gate) yield* Deferred.await(gate)
                    return yield* apply(item)
                  }).pipe(Effect.ensuring(Deferred.succeed(gates[index]!.done, undefined))),
              })
              return {
                output: result,
                content: Batch.summarize(result, "multi_edit"),
              }
            })
          },
        }),
      )
      .pipe(Effect.orDie)
  }),
}
