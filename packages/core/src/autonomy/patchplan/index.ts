/**
 * Minimal-edit planner.
 *
 * Turns an intent plus the contents of candidate files into the smallest set of edits:
 *
 * - `plan` finds every literal occurrence of `intent.find` per file and ranks the files by match count, so a symbol
 *   spread across a codebase produces one primary file plus reasoned alternatives instead of a blind mass edit.
 * - `render` turns the primary file's edits into a unified-diff preview with two lines of context.
 *
 * Planning is deterministic: files are ordered by match count and then by path, and edits keep ascending source order,
 * so the same request produces the same line numbers regardless of the order files arrive in.
 *
 * `plan` refuses with a typed `PatchPlanError` when there is nothing to edit, when the chosen file is ambiguous
 * without `replaceAll`, or when `replace` is identical to `find`.
 */
import { structuredPatch } from "diff"

/** Unchanged lines shown on each side of a hunk by `render`. */
export const CONTEXT_LINES = 2

/** One candidate file, already read into memory. */
export interface FileInput {
  readonly path: string
  readonly text: string
}

/**
 * A literal text replacement. `find` is matched verbatim, never as a regular expression.
 *
 * Without `replaceAll`, more than one match in the chosen file is an ambiguity the planner refuses; with it, every
 * occurrence in the primary file is planned.
 */
export interface Intent {
  readonly find: string
  readonly replace: string
  readonly replaceAll?: boolean
}

export interface PlanRequest {
  readonly intent: Intent
  readonly files: readonly FileInput[]
}

/** One occurrence of `find`, located in both character offsets and 1-based inclusive line numbers. */
export interface Edit {
  readonly path: string
  /** 0-based occurrence index within its file. */
  readonly occurrence: number
  readonly start: number
  readonly end: number
  /** Line containing the first matched character. */
  readonly startLine: number
  /** Line containing the last matched character. */
  readonly endLine: number
  readonly before: string
  readonly after: string
}

/** A ranked file. `edits` lists every match; only the primary's edits are meant to be applied. */
export interface Candidate {
  readonly path: string
  /** 1-based; the primary is rank 1. */
  readonly rank: number
  readonly matchCount: number
  readonly edits: readonly Edit[]
  readonly reason: string
}

export interface Plan {
  readonly intent: Intent
  readonly primary: Candidate
  /** Remaining files that also matched, ranked after the primary. */
  readonly alternatives: readonly Candidate[]
  /** Edits to apply: the primary file only, never the alternatives. */
  readonly edits: readonly Edit[]
  /** Original primary file contents, retained so `render` can build a preview. */
  readonly source: FileInput
}

export type PatchPlanErrorReason = "EmptyFind" | "NoMatch" | "IdenticalReplacement" | "AmbiguousMatch"

interface PatchPlanErrorDetails {
  readonly path?: string
  readonly lines?: readonly number[]
  readonly count?: number
}

/** A refusal. `lines` lists the 1-based lines of every match in `path` for the ambiguity and identical cases. */
export class PatchPlanError extends Error {
  readonly _tag = "PatchPlanError"
  readonly reason: PatchPlanErrorReason
  readonly path?: string
  readonly lines?: readonly number[]
  readonly count?: number

  constructor(reason: PatchPlanErrorReason, message: string, details: PatchPlanErrorDetails = {}) {
    super(message)
    this.name = "PatchPlanError"
    this.reason = reason
    this.path = details.path
    this.lines = details.lines
    this.count = details.count
  }
}

interface Scanned {
  readonly file: FileInput
  readonly edits: readonly Edit[]
}

const quote = (value: string) => JSON.stringify(value)

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const starts = (text: string): readonly number[] => {
  const result = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === "\n") result.push(index + 1)
  return result
}

/** 1-based line containing `offset`, found by binary search over line start offsets. */
const lineAt = (offsets: readonly number[], offset: number): number => {
  let low = 0
  let high = offsets.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (offsets[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

function scan(file: FileInput, intent: Intent): readonly Edit[] {
  const offsets = starts(file.text)
  const edits: Edit[] = []
  let from = 0
  while (true) {
    const start = file.text.indexOf(intent.find, from)
    if (start === -1) break
    const end = start + intent.find.length
    edits.push({
      path: file.path,
      occurrence: edits.length,
      start,
      end,
      startLine: lineAt(offsets, start),
      endLine: lineAt(offsets, end - 1),
      before: intent.find,
      after: intent.replace,
    })
    from = end
  }
  return edits
}

/** Files with at least one match, fewest matches first, ties broken by path. */
function collect(request: PlanRequest): readonly Scanned[] {
  return request.files
    .map((file) => ({ file, edits: scan(file, request.intent) }))
    .filter((entry) => entry.edits.length > 0)
    .sort((left, right) => left.edits.length - right.edits.length || compare(left.file.path, right.file.path))
}

function describe(index: number, ranked: readonly Scanned[], intent: Intent): string {
  const count = ranked[index].edits.length
  const ambiguity = !intent.replaceAll && count > 1 ? "; ambiguous without replaceAll" : ""
  if (index === 0) {
    const closest = ranked[1]
    return closest && closest.edits.length === count
      ? `fewest matches (${count}); tie with ${closest.file.path} broken by path${ambiguity}`
      : `fewest matches (${count})${ambiguity}`
  }
  const primary = ranked[0].edits.length
  return count === primary
    ? `same match count as primary (${count}); later by path${ambiguity}`
    : `more matches than primary (${count} vs ${primary})${ambiguity}`
}

/**
 * Rank candidate files and return the minimal plan: the chosen file's edits only.
 *
 * A tie in match count is resolved by lexicographic path order. Alternatives are reported but never applied.
 */
export const plan = (request: PlanRequest): Plan => {
  const find = request.intent.find
  if (find.length === 0) throw new PatchPlanError("EmptyFind", "intent.find must not be empty")

  const ranked = collect(request)
  if (ranked.length === 0) throw new PatchPlanError("NoMatch", `no file contains ${quote(find)}`, { count: 0 })

  const winner = ranked[0]
  const lines = winner.edits.map((edit) => edit.startLine)
  if (request.intent.replace === find)
    throw new PatchPlanError("IdenticalReplacement", `replacement is identical to ${quote(find)}`, {
      path: winner.file.path,
      lines,
      count: winner.edits.length,
    })

  if (!request.intent.replaceAll && winner.edits.length > 1)
    throw new PatchPlanError(
      "AmbiguousMatch",
      `${quote(find)} matches ${winner.edits.length} times in ${winner.file.path}; pass replaceAll to edit every occurrence`,
      { path: winner.file.path, lines, count: winner.edits.length },
    )

  const candidates = ranked.map(
    (entry, index): Candidate => ({
      path: entry.file.path,
      rank: index + 1,
      matchCount: entry.edits.length,
      edits: entry.edits,
      reason: describe(index, ranked, request.intent),
    }),
  )

  return {
    intent: request.intent,
    primary: candidates[0],
    alternatives: candidates.slice(1),
    edits: candidates[0].edits,
    source: winner.file,
  }
}

function apply(text: string, edits: readonly Edit[]): string {
  return [...edits]
    .sort((left, right) => right.start - left.start)
    .reduce((value, edit) => `${value.slice(0, edit.start)}${edit.after}${value.slice(edit.end)}`, text)
}

/** Unified-diff preview of the primary file's edits, with `CONTEXT_LINES` of surrounding context. */
export const render = (plan: Plan): string => {
  const next = apply(plan.source.text, plan.edits)
  const patch = structuredPatch(`a/${plan.source.path}`, `b/${plan.source.path}`, plan.source.text, next, "", "", {
    context: CONTEXT_LINES,
  })
  return [
    `--- a/${plan.source.path}`,
    `+++ b/${plan.source.path}`,
    ...patch.hunks.flatMap((hunk) => [
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      ...hunk.lines,
    ]),
  ].join("\n")
}
