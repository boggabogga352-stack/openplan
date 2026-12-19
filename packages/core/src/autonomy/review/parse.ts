/**
 * A tolerant parser for `git diff` and plain unified diffs.
 *
 * It keeps every hunk line with the file line numbers a reviewer needs: additions and context lines carry their new-file
 * line, removals their old-file line. Headers may arrive in any of the shapes git emits — `diff --git`, renames, new or
 * deleted files, binary markers, quoted paths — and unrecognized metadata lines are ignored rather than rejected. Any
 * structural failure (a broken hunk header, a truncated hunk, a non-hunk line inside a hunk) is returned as a typed
 * `DiffError`; `parse` never throws on malformed input.
 */
import type { DiffError, DiffErrorReason, DiffLine, FileDiff, FileStatus, Hunk, ParseResult } from "./types.js"

const GIT_DIFF = "diff --git "
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

const fail = (reason: DiffErrorReason, message: string, line?: number): ParseResult => {
  const error: DiffError =
    line === undefined ? { _tag: "DiffError", reason, message } : { _tag: "DiffError", reason, message, line }
  return { ok: false, error }
}

const UNESCAPE: Record<string, string> = {
  t: "\t",
  n: "\n",
  r: "\r",
  v: "\v",
  f: "\f",
  b: "\b",
  '"': '"',
  "\\": "\\",
}

const readQuoted = (value: string): { text: string; end: number } => {
  let text = ""
  for (let index = 1; index < value.length; index++) {
    const char = value[index]
    if (char === '"') return { text, end: index + 1 }
    if (char !== "\\") {
      text += char
      continue
    }

    const next = value[++index]
    text += UNESCAPE[next] ?? next ?? ""
  }
  return { text, end: value.length }
}

/** Drop the `\t<timestamp>` suffix plain unified diffs carry, and undo git's C-style quoting. */
const stripTimestamp = (value: string) => {
  if (value.startsWith('"')) return readQuoted(value).text
  const tab = value.indexOf("\t")
  return tab === -1 ? value : value.slice(0, tab)
}

const cleanPath = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined
  const raw = stripTimestamp(value.trim())
  if (raw === "" || raw === "/dev/null") return undefined
  return raw.startsWith("a/") || raw.startsWith("b/") ? raw.slice(2) : raw
}

/** Split `diff --git a/x b/y` into the two sides, tolerating spaces and quoted paths. */
const gitPaths = (line: string): { from?: string; to?: string } => {
  const rest = line.slice(GIT_DIFF.length)
  if (rest.startsWith('"')) {
    const first = readQuoted(rest)
    const remainder = rest.slice(first.end).trimStart()
    const second = remainder.startsWith('"') ? readQuoted(remainder) : { text: remainder }
    return { from: cleanPath(first.text), to: cleanPath(second.text) }
  }

  const split = rest.lastIndexOf(" b/")
  if (split === -1) return {}
  return { from: cleanPath(rest.slice(0, split)), to: cleanPath(rest.slice(split + 1)) }
}

interface Draft {
  oldPath?: string
  newPath?: string
  gitFrom?: string
  gitTo?: string
  hunks: Hunk[]
  additions: number
  deletions: number
  binary: boolean
  added: boolean
  deleted: boolean
  renamed: boolean
  paired: boolean
}

const blank = (): Draft => ({
  hunks: [],
  additions: 0,
  deletions: 0,
  binary: false,
  added: false,
  deleted: false,
  renamed: false,
  paired: false,
})

const finish = (draft: Draft): FileDiff => {
  const oldFile = draft.oldPath ?? draft.gitFrom
  const file = draft.newPath ?? draft.gitTo ?? oldFile ?? ""
  const renamed = draft.renamed || (oldFile !== undefined && draft.newPath !== undefined && oldFile !== draft.newPath)
  const status: FileStatus = draft.deleted ? "deleted" : draft.added ? "added" : renamed ? "renamed" : "modified"

  return {
    file,
    ...(renamed && oldFile !== undefined && oldFile !== file ? { oldFile } : {}),
    status,
    binary: draft.binary,
    hunks: draft.hunks,
    additions: draft.additions,
    deletions: draft.deletions,
  }
}

const readHunk = (
  draft: Draft,
  lines: readonly string[],
  start: number,
): { hunk: Hunk; next: number } | ParseResult => {
  const line = lines[start]
  const match = HUNK_HEADER.exec(line)
  if (!match)
    return fail("bad-hunk-header", `Malformed hunk header at line ${start + 1}: ${line.slice(0, 100)}`, start + 1)

  const oldStart = Number(match[1])
  const oldLines = match[2] === undefined ? 1 : Number(match[2])
  const newStart = Number(match[3])
  const newLines = match[4] === undefined ? 1 : Number(match[4])
  const section = match[5] ?? ""
  const body: DiffLine[] = []

  let oldNo = oldStart
  let newNo = newStart
  let oldSeen = 0
  let newSeen = 0
  let index = start + 1

  while (oldSeen < oldLines || newSeen < newLines) {
    if (index >= lines.length) {
      return fail(
        "hunk-length",
        `Hunk at line ${start + 1} ends early: saw ${oldSeen}/${oldLines} old and ${newSeen}/${newLines} new lines.`,
        start + 1,
      )
    }

    const raw = lines[index]
    if (raw.startsWith("\\")) {
      index++
      continue
    }

    const marker = raw === "" ? " " : raw[0]
    if (marker !== " " && marker !== "+" && marker !== "-") {
      return fail("unexpected-line", `Line ${index + 1} is not a hunk line: ${raw.slice(0, 100)}`, index + 1)
    }

    const text = raw === "" ? "" : raw.slice(1)
    if (marker === "+") {
      body.push({ kind: "add", text, line: newNo, newLine: newNo })
      newNo++
      newSeen++
      draft.additions++
    } else if (marker === "-") {
      body.push({ kind: "remove", text, line: oldNo, oldLine: oldNo })
      oldNo++
      oldSeen++
      draft.deletions++
    } else {
      body.push({ kind: "context", text, line: newNo, oldLine: oldNo, newLine: newNo })
      oldNo++
      newNo++
      oldSeen++
      newSeen++
    }
    index++
  }

  return { hunk: { oldStart, oldLines, newStart, newLines, section, lines: body }, next: index }
}

/** Parse a unified diff into files and hunks, or return the first structural error. */
export const parse = (diff: string): ParseResult => {
  if (diff.trim() === "") return fail("empty", "The diff is empty.")

  const lines = diff.split(/\r?\n/)
  const files: FileDiff[] = []
  let draft: Draft | undefined
  let index = 0

  const flush = () => {
    if (!draft) return
    const file = finish(draft)
    if (file.file !== "" || file.hunks.length > 0) files.push(file)
    draft = undefined
  }

  while (index < lines.length) {
    const line = lines[index]

    if (line.startsWith(GIT_DIFF)) {
      flush()
      draft = { ...blank(), ...gitPaths(line) }
      index++
      continue
    }

    // Binary payloads (base85 after `GIT binary patch`) carry no reviewable content.
    if (draft?.binary) {
      index++
      continue
    }

    if (line.startsWith("--- ")) {
      if (draft && (draft.hunks.length > 0 || draft.paired)) flush()
      draft ??= blank()
      draft.oldPath = cleanPath(line.slice(4))
      if (line.slice(4).trim() === "/dev/null") draft.added = true
      index++
      continue
    }

    if (line.startsWith("+++ ")) {
      draft ??= blank()
      draft.newPath = cleanPath(line.slice(4))
      draft.paired = true
      if (line.slice(4).trim() === "/dev/null") draft.deleted = true
      index++
      continue
    }

    if (line.startsWith("@@")) {
      if (!draft)
        return fail("no-file-headers", `Hunk header at line ${index + 1} appears before any file header.`, index + 1)
      const hunk = readHunk(draft, lines, index)
      if ("ok" in hunk) return hunk
      draft.hunks.push(hunk.hunk)
      index = hunk.next
      continue
    }

    if (line.startsWith("rename from ")) {
      draft ??= blank()
      draft.renamed = true
      draft.oldPath = cleanPath(line.slice("rename from ".length))
      index++
      continue
    }

    if (line.startsWith("rename to ")) {
      draft ??= blank()
      draft.renamed = true
      draft.newPath = cleanPath(line.slice("rename to ".length))
      index++
      continue
    }

    if (line.startsWith("new file mode")) {
      draft ??= blank()
      draft.added = true
      index++
      continue
    }

    if (line.startsWith("deleted file mode")) {
      draft ??= blank()
      draft.deleted = true
      index++
      continue
    }

    if (line.startsWith("Binary files ")) {
      draft ??= blank()
      draft.binary = true
      const match = /^Binary files (.+) and (.+) differ$/.exec(line)
      if (match) {
        draft.gitFrom ??= cleanPath(match[1])
        draft.gitTo ??= cleanPath(match[2])
      }
      index++
      continue
    }

    if (line === "GIT binary patch") {
      draft ??= blank()
      draft.binary = true
      index++
      continue
    }

    index++
  }

  flush()
  if (files.length === 0) return fail("no-file-headers", "No file headers or hunks were found in the diff.")
  return { ok: true, files }
}
