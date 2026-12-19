import { oneLine, unique } from "./text.js"

export type Severity = "error" | "warning" | "info"

export type Diagnostic = {
  file?: string
  line?: number
  column?: number
  severity: Severity
  code?: string
  message: string
  source: "tsc" | "eslint" | "cargo" | "pytest" | "go" | "other"
}

type Parser = (output: string) => Diagnostic[]

const FILELESS = "\uffff"
const DEFAULT_MAX_ITEMS = 20
const PROMPT_MAX_ITEMS = 50
const PROMPT_MAX_FILES = 8

const linesOf = (output: string) => output.split(/\r?\n/)

const severityOf = (word: string): Severity => {
  const normalized = word.toLowerCase()
  if (normalized === "warning" || normalized === "warn") return "warning"
  if (normalized === "info" || normalized === "note") return "info"
  return "error"
}

const make = (
  file: string | undefined,
  line: number | undefined,
  column: number | undefined,
  severity: Severity,
  message: string,
  source: Diagnostic["source"],
  code?: string,
): Diagnostic => ({ file, line, column, severity, message: oneLine(message), source, code })

const numberOf = (text: string | undefined) => (text === undefined ? undefined : Number(text))

const TSC = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(error|warning|info)\s+(TS\d+):\s*(.+)$/i

const parseTsc: Parser = (output) =>
  linesOf(output).flatMap((raw) => {
    const match = TSC.exec(raw.trim())
    if (match === null) return []
    return [
      make(match[1], numberOf(match[2]), numberOf(match[3]), severityOf(match[4]), match[6], "tsc", match[5]),
    ]
  })

const ESLINT_STYLISH = /^\s+(\d+):(\d+)\s+(error|warning|info)\s+(.+)$/i
const ESLINT_COMPACT =
  /^(.+?):\s*line (\d+),\s*col (\d+),\s*(error|warning|info)\s*-\s*(.+?)(?:\s+\(([^()]+)\))?$/i
const FILE_HEADER = /^\S.*\.\w+$/

const splitRule = (text: string) => {
  const match = /^(.*?)\s{2,}(\S+)$/.exec(text)
  if (match === null) return { message: text, code: undefined }
  return { message: match[1], code: match[2] }
}

const parseEslint: Parser = (output) => {
  const items: Diagnostic[] = []
  let file: string | undefined
  for (const raw of linesOf(output)) {
    const line = raw.trimEnd()
    const compact = ESLINT_COMPACT.exec(line.trim())
    if (compact !== null) {
      items.push(
        make(
          compact[1],
          numberOf(compact[2]),
          numberOf(compact[3]),
          severityOf(compact[4]),
          compact[5],
          "eslint",
          compact[6],
        ),
      )
      continue
    }
    const stylish = ESLINT_STYLISH.exec(line)
    if (stylish !== null) {
      const { message, code } = splitRule(stylish[4])
      items.push(
        make(file, numberOf(stylish[1]), numberOf(stylish[2]), severityOf(stylish[3]), message, "eslint", code),
      )
      continue
    }
    if (line === "") {
      file = undefined
      continue
    }
    if (FILE_HEADER.test(line)) file = line.trim()
  }
  return items
}

const CARGO_HEAD = /^(error|warning)(?:\[([A-Za-z]+\d+)\])?:\s*(.+)$/i
const CARGO_LOCATION = /^\s*-->\s*(.+?):(\d+):(\d+)\s*$/

const parseCargo: Parser = (output) => {
  const items: Diagnostic[] = []
  let pending: { severity: Severity; code?: string; message: string } | undefined
  for (const raw of linesOf(output)) {
    const head = CARGO_HEAD.exec(raw)
    if (head !== null && /^\S/.test(raw)) {
      pending = { severity: severityOf(head[1]), code: head[2], message: head[3] }
      continue
    }
    const location = CARGO_LOCATION.exec(raw)
    if (location !== null && pending !== undefined) {
      items.push(
        make(
          location[1],
          numberOf(location[2]),
          numberOf(location[3]),
          pending.severity,
          pending.message,
          "cargo",
          pending.code,
        ),
      )
      pending = undefined
    }
  }
  return items
}

const PY_FILE = /^\s*File "([^"]+)", line (\d+)(?:, in .*)?$/
const PY_SUMMARY = /^(\S+\.py):(\d+):\s*(.+)$/
const PY_EXCEPTION = /^(?:[A-Za-z_][\w.]*)?(?:Error|Exception|Warning|Exit|Interrupt|Failure|Failed)\b/

const nextPytestMessage = (lines: ReadonlyArray<string>, start: number) => {
  let fallback: string | undefined
  const end = Math.min(lines.length, start + 4)
  for (let index = start; index < end; index++) {
    const text = lines[index].trim()
    if (text === "") continue
    if (text.startsWith('File "')) return fallback === undefined ? undefined : oneLine(fallback)
    if (fallback === undefined) fallback = text
    if (PY_EXCEPTION.test(text)) return oneLine(text)
  }
  return fallback === undefined ? undefined : oneLine(fallback)
}

const parsePytest: Parser = (output) => {
  const items: Diagnostic[] = []
  const lines = linesOf(output)
  for (let index = 0; index < lines.length; index++) {
    const frame = PY_FILE.exec(lines[index].trimEnd())
    if (frame !== null) {
      const message = nextPytestMessage(lines, index + 1)
      if (message !== undefined) items.push(make(frame[1], numberOf(frame[2]), undefined, "error", message, "pytest"))
      continue
    }
    const summary = PY_SUMMARY.exec(lines[index].trimEnd())
    if (summary !== null) {
      items.push(make(summary[1], numberOf(summary[2]), undefined, "error", summary[3], "pytest"))
    }
  }
  return items
}

const GO_LOCATION = /^(.+?\.go):(\d+):(\d+):\s*(.+)$/
const GO_LOCATION_NO_COLUMN = /^(.+?\.go):(\d+):\s*(.+)$/
const SEVERITY_PREFIX = /^(error|warning|info)\s*:\s*(.+)$/i

const parseGoMessage = (message: string) => {
  const prefixed = SEVERITY_PREFIX.exec(message)
  if (prefixed === null) return { severity: "error" as Severity, message }
  return { severity: severityOf(prefixed[1]), message: prefixed[2] }
}

const parseGo: Parser = (output) =>
  linesOf(output).flatMap((raw) => {
    const line = raw.trimEnd()
    const located = GO_LOCATION.exec(line)
    if (located !== null) {
      const parsed = parseGoMessage(located[4])
      return [make(located[1], numberOf(located[2]), numberOf(located[3]), parsed.severity, parsed.message, "go")]
    }
    const loose = GO_LOCATION_NO_COLUMN.exec(line)
    if (loose !== null) {
      const parsed = parseGoMessage(loose[3])
      return [make(loose[1], numberOf(loose[2]), undefined, parsed.severity, parsed.message, "go")]
    }
    return []
  })

const GENERIC = /^(.+?):(\d+)(?::(\d+))?:\s*(?:(error|warning|info)\s*:?\s*)?(.+)$/i

const parseGeneric: Parser = (output) =>
  linesOf(output).flatMap((raw) => {
    const match = GENERIC.exec(raw.trim())
    if (match === null) return []
    const severity = match[4] === undefined ? severityOf("") : severityOf(match[4])
    return [make(match[1], numberOf(match[2]), numberOf(match[3]), severity, match[5], "other")]
  })

const PARSERS: ReadonlyArray<Parser> = [parseTsc, parseEslint, parseCargo, parsePytest, parseGo, parseGeneric]

const parserFor = (source: Diagnostic["source"]): Parser => {
  if (source === "tsc") return parseTsc
  if (source === "eslint") return parseEslint
  if (source === "cargo") return parseCargo
  if (source === "pytest") return parsePytest
  if (source === "go") return parseGo
  return parseGeneric
}

const detect = (output: string) => {
  let best = PARSERS[0]
  let bestCount = best(output).length
  for (const parser of PARSERS.slice(1)) {
    const count = parser(output).length
    if (count > bestCount) {
      best = parser
      bestCount = count
    }
  }
  return best
}

const compareText = (left: string, right: string) => {
  if (left === right) return 0
  return left < right ? -1 : 1
}

const compareDiagnostics = (left: Diagnostic, right: Diagnostic) => {
  const byFile = compareText(left.file ?? FILELESS, right.file ?? FILELESS)
  if (byFile !== 0) return byFile
  const byLine = (left.line ?? 0) - (right.line ?? 0)
  if (byLine !== 0) return byLine
  return (left.column ?? 0) - (right.column ?? 0)
}

const identity = (item: Diagnostic) =>
  [item.source, item.file ?? "", item.line ?? "", item.column ?? "", item.severity, item.code ?? "", item.message].join(
    "\u0000",
  )

export const parseDiagnostics = (output: string, source?: Diagnostic["source"]): Diagnostic[] => {
  const parse = source === undefined ? detect(output) : parserFor(source)
  return unique(parse(output), identity).sort(compareDiagnostics)
}

const countOf = (items: ReadonlyArray<Diagnostic>, severity: Severity) =>
  items.filter((item) => item.severity === severity).length

const filesOf = (items: ReadonlyArray<Diagnostic>) =>
  [...new Set(items.flatMap((item) => (item.file === undefined ? [] : [item.file])))].sort(compareText)

const where = (item: Diagnostic) => {
  const file = item.file ?? "<unknown>"
  if (item.line === undefined) return file
  if (item.column === undefined) return `${file}:${item.line}`
  return `${file}:${item.line}:${item.column}`
}

const display = (item: Diagnostic) => `${where(item)} ${item.severity} ${item.message}`

const displayWithCode = (item: Diagnostic) => {
  if (item.code === undefined) return display(item)
  return `${where(item)} ${item.severity} ${item.code} ${item.message}`
}

const limitOf = (value: number | undefined, fallback: number) => {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

export const summarize = (
  items: ReadonlyArray<Diagnostic>,
  options?: { maxItems?: number },
): { errors: number; warnings: number; info: number; files: string[]; text: string; clean: boolean } => {
  const errors = countOf(items, "error")
  const warnings = countOf(items, "warning")
  const info = countOf(items, "info")
  const limit = limitOf(options?.maxItems, DEFAULT_MAX_ITEMS)
  const shown = items.slice(0, limit).map(display)
  const omitted = items.length - shown.length
  const text = omitted > 0 ? [...shown, `... ${omitted} more`].join("\n") : shown.join("\n")
  return { errors, warnings, info, files: filesOf(items), text, clean: errors === 0 }
}

export const groupByFile = (items: ReadonlyArray<Diagnostic>): { file: string; items: Diagnostic[] }[] => {
  const buckets = new Map<string, Diagnostic[]>()
  for (const item of items) {
    const file = item.file ?? ""
    const bucket = buckets.get(file)
    if (bucket === undefined) buckets.set(file, [item])
    else bucket.push(item)
  }
  return [...buckets.keys()].sort(compareText).map((file) => ({ file, items: buckets.get(file) ?? [] }))
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

export const toFixPrompt = (items: ReadonlyArray<Diagnostic>): string => {
  if (items.length === 0) return "No diagnostics to fix."
  const errors = countOf(items, "error")
  const warnings = countOf(items, "warning")
  const info = countOf(items, "info")
  const files = filesOf(items)
  const listed = files.slice(0, PROMPT_MAX_FILES).map((file) => `- ${file}`)
  const extraFiles = files.length - Math.min(files.length, PROMPT_MAX_FILES)
  if (extraFiles > 0) listed.push(`- ... ${extraFiles} more files`)
  const limit = Math.min(items.length, PROMPT_MAX_ITEMS)
  const shown = items.slice(0, limit).map(displayWithCode)
  const omitted = items.length - limit
  const block = [
    "Fix the diagnostics below. Resolve errors first, then warnings; skip info unless it blocks verification.",
    "Scope:",
    `- Edit at most ${PROMPT_MAX_FILES} files, and only the files listed below.`,
    "- Keep each change minimal; do not rename, restructure, or refactor unrelated code.",
    "- Re-run the failing check after fixing, and stop when it reports no errors.",
    "Files:",
    ...listed,
    `Counts: ${plural(errors, "error")}, ${plural(warnings, "warning")}, ${plural(info, "info")}`,
    "Diagnostics:",
    ...shown,
  ]
  if (omitted > 0) block.push(`... ${omitted} more`)
  return block.join("\n")
}
