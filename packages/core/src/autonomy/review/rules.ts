/**
 * The review rules. Each rule is a pure function over one parsed file, so its findings depend only on the diff text:
 * no model, no clock, no filesystem. Rules look at added lines unless the check is about something being removed
 * (deleted tests, large deletions).
 */
import type { DiffLine, FileDiff, Hunk, RuleId, Severity } from "./types.js"

/** A finding before the rule's id and severity are attached. */
export interface Draft {
  readonly line: number
  readonly message: string
  readonly snippet?: string
  readonly side?: "new" | "old"
}

/** One changed line with its neighbours inside the same hunk, which multi-line checks use. */
export interface LineRef {
  readonly line: number
  readonly text: string
  readonly prev?: string
  readonly next?: string
  readonly hunk: number
  readonly offset: number
}

export interface Scan {
  readonly file: FileDiff
  readonly hunks: readonly Hunk[]
  readonly added: readonly LineRef[]
  readonly removed: readonly LineRef[]
}

export interface Rule {
  readonly id: RuleId
  readonly severity: Severity
  readonly title: string
  readonly apply: (scan: Scan) => readonly Draft[]
}

/** A deletion at or above this many lines needs a matching addition to pass without a warning. */
export const LARGE_DELETION_LINES = 40

const EXT = (file: string) => {
  const name = file.slice(file.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase()
}

const tsLike = (file: string) => ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(EXT(file))
const pythonLike = (file: string) => ["py", "pyi"].includes(EXT(file))
const shellLike = (file: string) =>
  ["sh", "bash", "zsh", "fish", "ps1"].includes(EXT(file)) || /(?:^|\/)scripts?\//.test(file)

const LOCKFILE = /(?:^|\/)(?:bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock)$/
const GENERATED = /(?:^|\/)(?:dist|build|vendor|node_modules)\/|\.min\.(?:js|css)$/
const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$/

const trim = (text: string) => {
  const flat = text.trim()
  return flat.length <= 120 ? flat : `${flat.slice(0, 117)}...`
}

/** Byte index where a line comment starts, or -1. Strings are not parsed, so this is deliberately conservative. */
const commentAt = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    const previous = index === 0 ? " " : text[index - 1]
    if (char === "/" && text[index + 1] === "/" && /\s/.test(previous)) return index
    if (char === "/" && text[index + 1] === "*") return index
    if (char === "<" && text.startsWith("<!--", index)) return index
    if ((char === "#" || char === ";") && /\s/.test(previous)) return index
    if (char === "-" && text.startsWith("--", index) && /\s/.test(previous)) return index
  }
  return -1
}

const isComment = (text: string) => /^\s*(?:\/\/|#|\/\*|\*|<!--|--|;)/.test(text)
const codeOnly = (text: string) => {
  const at = commentAt(text)
  return at === -1 ? text : text.slice(0, at)
}

const secretPatterns: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "an API key", pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { label: "a GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { label: "a GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { label: "an AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { label: "a GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { label: "a long hex secret", pattern: /\b[0-9a-fA-F]{32,}\b/ },
]

const PLACEHOLDER = /(?:example|placeholder|redacted|dummy|sample|your[-_]?key|xxxx|change[-_]?me|\.\.\.)/i

const looksLikePlaceholder = (value: string) =>
  PLACEHOLDER.test(value) || /^(.)\1+$/.test(value) || /^(?:0+|x+|X+)$/.test(value)

const TEST_DECLARATION = /^\s*(?:it|test|describe|xtest|xit)(?:\.\w+)?\s*\(\s*(['"`])(.+?)\1/

const testFile = (file: string) => TEST_FILE.test(file)

const declarationName = (text: string) => {
  const match = TEST_DECLARATION.exec(text)
  return match?.[2]
}

const destructive = (text: string, file: string): string | undefined => {
  const rm = /\brm\s+(?:-\S+\s*)+/.exec(text)
  if (rm) {
    const flags = rm[0]
    if (/--recursive|--force/.test(flags) || (/r/.test(flags) && /f/.test(flags))) return "rm -rf"
  }
  if (/\bgit\s+push\b.*(?:--force\b|(?<!\w)-f\b)/.test(text)) return "git push --force"
  if (/\bgit\s+clean\b.*\s-\w*f/.test(text)) return "git clean -f"
  if (/\bchmod\s+-R\s+777\b/.test(text)) return "chmod -R 777"
  if (
    /\s--force\b/.test(text) &&
    (shellLike(file) || /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun|docker|git|rm|cp|mv|curl|wget)\b/.test(text))
  )
    return "--force"
  return undefined
}

const secretFindings = (scan: Scan): readonly Draft[] => {
  if (LOCKFILE.test(scan.file.file) || GENERATED.test(scan.file.file)) return []

  const drafts: Draft[] = []
  for (const line of scan.added) {
    for (const rule of secretPatterns) {
      const match = rule.pattern.exec(line.text)
      if (!match || looksLikePlaceholder(match[0])) continue
      drafts.push({
        line: line.line,
        message: `Adds a literal that looks like ${rule.label}.`,
        snippet: trim(line.text),
      })
    }
  }
  return drafts
}

const emptyCatchFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  for (const line of scan.added) {
    const text = line.text
    const inline =
      /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(text) ||
      /\bcatch\s*\(\s*(?:\([^)]*\)|[\w$]+)\s*=>\s*\{\s*\}\s*\)/.test(text)
    const open = /\bcatch\s*(?:\([^)]*\))?\s*\{$/.test(text) && line.next?.trim() === "}"
    const python = pythonLike(scan.file.file) && /^\s*except\b[^:]*:\s*$/.test(text) && line.next?.trim() === "pass"
    if (!inline && !open && !python) continue
    drafts.push({ line: line.line, message: "Catches an error and silently ignores it.", snippet: trim(text) })
  }
  return drafts
}

const todoFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  for (const line of scan.added) {
    const at = commentAt(line.text)
    if (at === -1) continue
    const marker = /\b(TODO|FIXME|XXX|HACK)\b/.exec(line.text.slice(at))
    if (!marker) continue
    drafts.push({
      line: line.line,
      message: `Adds a ${marker[1]} comment; finish the work or file a tracked issue.`,
      snippet: trim(line.text),
    })
  }
  return drafts
}

const testSkipFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  const skip = [
    /\b(?:it|test|describe|suite|context)\.(?:skip|only|todo|failing)\b/,
    /\b(?:xit|xdescribe|xtest)\s*\(/,
    /@pytest\.mark\.(?:skip|xfail)\b/,
    /\bpytest\.skip\s*\(/,
  ]
  for (const line of scan.added) {
    if (!skip.some((pattern) => pattern.test(line.text))) continue
    drafts.push({
      line: line.line,
      message: "Disables a test; the suite no longer covers this path.",
      snippet: trim(line.text),
    })
  }
  return drafts
}

const testDeletedFindings = (scan: Scan): readonly Draft[] => {
  const addedNames = new Set(
    scan.added.map((line) => declarationName(line.text)).filter((name): name is string => name !== undefined),
  )
  const addedCount = scan.added.filter((line) => declarationName(line.text) !== undefined).length
  const drafts: Draft[] = []

  // A rewrite keeps the number of tests, so only a net loss counts as deleted coverage.
  if (addedCount < scan.removed.filter((line) => declarationName(line.text) !== undefined).length) {
    for (const line of scan.removed) {
      const name = declarationName(line.text)
      if (name === undefined || addedNames.has(name)) continue
      drafts.push({
        line: line.line,
        side: "old",
        message: `Removes the test "${name}" without adding it back.`,
        snippet: trim(line.text),
      })
    }
  }

  if (drafts.length === 0 && scan.file.status === "deleted" && testFile(scan.file.file)) {
    drafts.push({ line: 1, side: "old", message: `Deletes the test file "${scan.file.file}".` })
  }
  return drafts
}

const loopFindings = (scan: Scan): readonly Draft[] => {
  const loops = [/\bwhile\s*\(\s*(?:true|1)\s*\)/, /\bfor\s*\(\s*;\s*;\s*\)/, /\bloop\s*\{/, /^\s*while\s+True\s*:/]
  const drafts: Draft[] = []
  for (const line of scan.added) {
    if (!loops.some((pattern) => pattern.test(line.text))) continue
    if (bodyOf(scan, line).some((entry) => /\b(?:break|return|throw|raise)\b/.test(entry.text))) continue
    drafts.push({ line: line.line, message: "Adds an unbounded loop; confirm a break or cancellation path bounds it." })
  }
  return drafts
}

const RECURSIVE_DECLARATION =
  /(?:(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:def|fn)\s+([A-Za-z_$][\w$]*)\s*\(|\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/

const indentation = (text: string) => text.length - text.trimStart().length

/** Lines indented deeper than `ref`, walking the whole hunk so context lines also close the body. */
const bodyOf = (scan: Scan, ref: LineRef) => {
  const lines = scan.hunks[ref.hunk].lines
  const indent = indentation(ref.text)
  const body: DiffLine[] = []

  for (let index = ref.offset + 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.text.trim() === "") {
      body.push(line)
      continue
    }
    if (indentation(line.text) <= indent) break
    body.push(line)
  }
  return body
}

/** A function is only recursive if the call sits in its own body, not at a sibling call site. */
const recursionFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  const seen = new Set<string>()

  scan.added.forEach((line) => {
    if (isComment(line.text)) return
    const match = RECURSIVE_DECLARATION.exec(line.text)
    if (!match) return
    const name = match[1] ?? match[2] ?? match[3]
    if (name === undefined || seen.has(name)) return

    const call = new RegExp(`(?<!\\.)\\b${name.replace(/[$]/g, "\\$")}\\s*\\(`)
    const arrow = line.text.indexOf("=>")
    const recursive =
      (arrow !== -1 && call.test(line.text.slice(arrow))) ||
      bodyOf(scan, line).some((entry) => !isComment(entry.text) && call.test(entry.text))
    if (!recursive) return

    seen.add(name)
    drafts.push({
      line: line.line,
      message: `Adds recursive calls to \`${name}\`; confirm a base case bounds the depth.`,
    })
  })
  return drafts
}

const DOCLIKE = ["md", "mdx", "rst", "txt", "adoc"]

const destructiveFindings = (scan: Scan): readonly Draft[] => {
  if (DOCLIKE.includes(EXT(scan.file.file))) return []
  const drafts: Draft[] = []
  for (const line of scan.added) {
    const command = destructive(line.text, scan.file.file)
    if (command === undefined) continue
    drafts.push({
      line: line.line,
      message: `Runs a destructive command (\`${command}\`) in the change.`,
      snippet: trim(line.text),
    })
  }
  return drafts
}

const debugFlagFindings = (scan: Scan): readonly Draft[] => {
  const flags: readonly { readonly pattern: RegExp; readonly label: string }[] = [
    { pattern: /^\s*debugger\b/, label: "debugger" },
    { pattern: /\b--inspect(?:-brk)?\b/, label: "--inspect" },
    { pattern: /\bpdb\.set_trace\s*\(\s*\)/, label: "pdb.set_trace" },
    { pattern: /^\s*breakpoint\s*\(\s*\)/, label: "breakpoint" },
  ]
  const drafts: Draft[] = []
  for (const line of scan.added) {
    const hit = flags.find((flag) => flag.pattern.test(line.text))
    if (!hit) continue
    drafts.push({ line: line.line, message: `Leaves a debugger hook (\`${hit.label}\`) in the change.` })
  }
  return drafts
}

const debugPrintFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  for (const line of scan.added) {
    if (tsLike(scan.file.file)) {
      const match = /\bconsole\.(log|debug|dir|trace)\s*\(/.exec(codeOnly(line.text))
      if (match) {
        drafts.push({
          line: line.line,
          message: `Leaves \`console.${match[1]}\` in the change.`,
          snippet: trim(line.text),
        })
      }
    }
    if (pythonLike(scan.file.file) && /^\s*print\s*\(/.test(line.text)) {
      drafts.push({ line: line.line, message: "Leaves a `print()` call in the change.", snippet: trim(line.text) })
    }
  }
  return drafts
}

const anyFindings = (scan: Scan): readonly Draft[] => {
  if (!tsLike(scan.file.file)) return []
  const drafts: Draft[] = []
  for (const line of scan.added) {
    if (isComment(line.text)) continue
    const code = codeOnly(line.text)
    const isCast = /\bas\s+any\b/.test(code)
    if (!isCast && !/(?::\s*any\b|<any>|\bany\s*\[\]|\bArray\s*<\s*any\s*>)/.test(code)) continue
    drafts.push({
      line: line.line,
      message: isCast
        ? "Adds an `as any` cast, which bypasses the type checker."
        : "Adds `any`, which turns off checking for this value.",
      snippet: trim(line.text),
    })
  }
  return drafts
}

const ignoreFindings = (scan: Scan): readonly Draft[] => {
  const drafts: Draft[] = []
  for (const line of scan.added) {
    const match = /@ts-(ignore|nocheck)\b/.exec(line.text)
    if (!match) continue
    drafts.push({
      line: line.line,
      message: `Suppresses type errors with \`@ts-${match[1]}\`.`,
      snippet: trim(line.text),
    })
  }
  return drafts
}

const deletionFindings = (scan: Scan): readonly Draft[] => {
  const { file } = scan
  if (file.deletions < LARGE_DELETION_LINES || file.additions * 2 >= file.deletions) return []
  return [
    {
      line: 1,
      message: `Removes ${file.deletions} lines and adds ${file.additions}; confirm the deletion is intentional.`,
    },
  ]
}

export const RULES: readonly Rule[] = [
  { id: "explicit-any", severity: "warning", title: "New any", apply: anyFindings },
  { id: "ts-ignore", severity: "blocker", title: "Type-check suppression", apply: ignoreFindings },
  { id: "debug-print", severity: "warning", title: "Leftover debug print", apply: debugPrintFindings },
  { id: "empty-catch", severity: "warning", title: "Empty catch", apply: emptyCatchFindings },
  { id: "todo-comment", severity: "nit", title: "New TODO/FIXME", apply: todoFindings },
  { id: "secret-literal", severity: "blocker", title: "Secret-looking literal", apply: secretFindings },
  { id: "test-skip", severity: "blocker", title: "Disabled test", apply: testSkipFindings },
  { id: "test-deleted", severity: "blocker", title: "Deleted test", apply: testDeletedFindings },
  { id: "unbounded-loop", severity: "warning", title: "Unbounded loop", apply: loopFindings },
  { id: "unguarded-recursion", severity: "warning", title: "Unguarded recursion", apply: recursionFindings },
  { id: "destructive-shell", severity: "blocker", title: "Destructive shell command", apply: destructiveFindings },
  { id: "debug-flag", severity: "warning", title: "Debugger hook", apply: debugFlagFindings },
  { id: "large-deletion", severity: "warning", title: "Unmatched large deletion", apply: deletionFindings },
]

/** Rule metadata for a report, in rule-table order. */
export const RULE_TABLE = RULES.map((rule) => ({ id: rule.id, severity: rule.severity, title: rule.title }))

/** Index one file's changed lines, keeping the neighbours each multi-line check needs. */
export const scan = (file: FileDiff): Scan => {
  const added: LineRef[] = []
  const removed: LineRef[] = []

  file.hunks.forEach((hunk, hunkIndex) => {
    hunk.lines.forEach((line, offset) => {
      if (line.kind === "context") return
      const previous = hunk.lines[offset - 1]
      const next = hunk.lines[offset + 1]
      const ref: LineRef = {
        line: line.line,
        text: line.text,
        prev: previous?.text,
        next: next?.text,
        hunk: hunkIndex,
        offset,
      }
      if (line.kind === "add") added.push(ref)
      else removed.push(ref)
    })
  })

  return { file, hunks: file.hunks, added, removed }
}
