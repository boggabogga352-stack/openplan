/**
 * Claim extraction. Text is split into sentences, then each sentence is scanned with fixed patterns. Nothing here is
 * probabilistic: the same text always yields the same claims, in document order, with the same confidence.
 */
import type { Claim, Sentence } from "./types.js"

/** Runners and tools whose name in the first token makes a code span a command rather than a path or identifier. */
const COMMANDS = new Set([
  "awk",
  "bash",
  "bun",
  "bundle",
  "cargo",
  "cat",
  "chmod",
  "cmake",
  "composer",
  "cp",
  "curl",
  "dart",
  "deno",
  "docker",
  "dotnet",
  "find",
  "fish",
  "flake",
  "flutter",
  "git",
  "go",
  "gradle",
  "grep",
  "helm",
  "java",
  "jest",
  "kubectl",
  "ls",
  "make",
  "mkdir",
  "mvn",
  "mv",
  "node",
  "npm",
  "npx",
  "openplan",
  "oxlint",
  "php",
  "pip",
  "pip3",
  "playwright",
  "pnpm",
  "pytest",
  "python",
  "python3",
  "rg",
  "rm",
  "ruby",
  "sed",
  "sh",
  "sleep",
  "swift",
  "terraform",
  "touch",
  "tsc",
  "turbo",
  "uv",
  "vitest",
  "wget",
  "which",
  "xcodebuild",
  "yarn",
  "zsh",
])

const TESTS_PASS = [
  /\b(?:all\s+(?:the\s+)?)?tests?\s+(?:now\s+)?(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?)\b/i,
  /\btests?\s+(?:are|is|were|was)\s+(?:all\s+)?(?:passing|green)\b/i,
  /\b(?:test\s+suite|suite)\s+(?:passes|passed|is\s+green|succeeds?)\b/i,
  /\b(?:0|no)\s+(?:test\s+)?failures?\b/i,
]

const TYPECHECK_PASS = [
  /\btype[\s-]?check(?:s|ed|ing)?\s+(?:pass(?:es|ed)?|is\s+(?:clean|green)|clean|succeeds?|exited\s+(?:with\s+)?(?:code\s+)?0)\b/i,
  /\b(?:tsc|bun\s+typecheck)\s+(?:pass(?:es|ed)?|is\s+clean|succeeds?|exited\s+(?:with\s+)?(?:code\s+)?0)\b/i,
  /\btype[\s-]?check\s+(?:exited|returns?|returned)\s+(?:with\s+)?(?:code\s+)?0\b/i,
  /\bno\s+type\s*(?:check\s*)?errors\b/i,
]

const FILE_PATH =
  /[\w@./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|ya?ml|toml|css|scss|html|rs|go|py|rb|java|kt|swift|sh|bash|zsh|sql|lock|txt|svg|png|jpe?g|gif|webp|pdf|csv|xml|proto|graphql|gql|lua|php|cs|cpp|hpp|c|h)\b/g

const LINE_REF = /([\w@./-]+\.\w+):(\d{1,7})(?:-\d{1,7})?/g

const RUN_VERB = /\b(?:ran|run|executed?|invoked?|launched?)\b/i

const BARE_COMMAND =
  /\b(?:ran|run|executed|invoked|launched)\s+(?:the\s+)?(?:command\s+)?([a-z][\w.-]*(?:\s+[^\s,;.!?`]+){0,4})/gi

const CODE_SPAN = /`([^`\n]{1,200})`/g

const COUNT =
  /(?<![\w.])(\d{1,3}(?:,\d{3})+|\d{1,6})\s+(?:of\s+\d+\s+)?(tests?|test\s+cases?|cases?|specs?|files?|lines?|checks?|assertions?|commits?|packages?|errors?|failures?|warnings?|steps?|endpoints?|functions?|bugs?)\b/gi

const URL = /\bhttps?:\/\/[^\s<>"'`]+/gi

const VERSION = /(?<![\w.])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![\w]|\.\d)/g

const CONDITIONAL = /^(?:if|when|unless|until|once|after|before|should|would|could|expect(?:ed|s)?)\b/i

const STOP = new Set([".", ",", ";", ":", "!", "?"])

const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char)

const pushSentence = (out: Sentence[], source: string, from: number, to: number) => {
  const raw = source.slice(from, to)
  const text = raw.trim()
  if (text === "") return
  out.push({ text, index: out.length, start: from + raw.length - raw.trimStart().length })
}

/** Split on sentence terminators and line breaks, ignoring terminators inside inline code spans. */
export const sentences = (text: string): readonly Sentence[] => {
  const source = typeof text === "string" ? text : ""
  const out: Sentence[] = []
  let start = 0
  let index = 0
  let code = false

  while (index < source.length) {
    const char = source[index]

    if (char === "`") code = !code

    if (char === "\n") {
      pushSentence(out, source, start, index)
      index += 1
      start = index
      continue
    }

    if (!code && (char === "." || char === "!" || char === "?") && isSpace(source[index + 1])) {
      pushSentence(out, source, start, index + 1)
      index += 1
      start = index
      continue
    }

    index += 1
  }

  pushSentence(out, source, start, source.length)
  return out
}

const inCodeSpan = (text: string, index: number) => {
  let ticks = 0
  for (let position = 0; position < index; position++) if (text[position] === "`") ticks++
  return ticks % 2 === 1
}

/** True when `index` sits inside a bare URL, so path and version patterns do not fire on URL segments. */
const insideUrl = (text: string, index: number) => {
  let start = index
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--
  return text.slice(start, index).includes("://")
}

const trimmedUrl = (raw: string) => {
  let end = raw.length
  while (end > 0) {
    const char = raw[end - 1]!
    if (STOP.has(char) || char === ")" || char === "]" || char === "}" || char === ">") end--
    else break
  }
  return raw.slice(0, end)
}

const firstIndex = (text: string, patterns: readonly RegExp[]) => {
  let best: number | undefined
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.index === undefined) continue
    if (best === undefined || match.index < best) best = match.index
  }
  return best
}

const commandName = (value: string) => value.trim().split(/\s+/)[0]?.toLowerCase() ?? ""

const looksLikeCommand = (value: string) => COMMANDS.has(commandName(value))

const base = (sentence: Sentence, offset: number, confidence: number) => ({
  sentence: sentence.text,
  sentenceIndex: sentence.index,
  start: sentence.start + offset,
  confidence,
})

/** Collects claims for one sentence, de-duplicating identical `kind:value` pairs. */
const claimsIn = (sentence: Sentence): Claim[] => {
  const text = sentence.text
  const found = new Map<string, Claim>()
  const add = (claim: Claim, value: string) => {
    const key = `${claim.kind}:${value}`
    if (!found.has(key)) found.set(key, claim)
  }

  if (!CONDITIONAL.test(text)) {
    const tests = firstIndex(text, TESTS_PASS)
    if (tests !== undefined) add({ ...base(sentence, tests, 0.9), kind: "testsPass" }, "pass")

    const typecheck = firstIndex(text, TYPECHECK_PASS)
    if (typecheck !== undefined) add({ ...base(sentence, typecheck, 0.9), kind: "typecheckPass" }, "pass")
  }

  for (const match of text.matchAll(LINE_REF)) {
    const index = match.index
    const path = match[1]
    const line = match[2]
    if (index === undefined || path === undefined || line === undefined) continue
    if (insideUrl(text, index)) continue
    add({ ...base(sentence, index, 0.9), kind: "lineRef", path, line: Number(line) }, `${path}:${line}`)
  }

  for (const match of text.matchAll(FILE_PATH)) {
    const index = match.index
    const path = match[0]
    if (index === undefined) continue
    if (insideUrl(text, index)) continue
    if (/^:\d/.test(text.slice(index + path.length))) continue
    const confidence = inCodeSpan(text, index) ? 0.8 : 0.55
    add({ ...base(sentence, index, confidence), kind: "fileExists", path }, path)
  }

  if (RUN_VERB.test(text)) {
    const spans = [...text.matchAll(CODE_SPAN)]
    for (const match of spans) {
      const index = match.index
      const raw = match[1]
      if (index === undefined || raw === undefined) continue
      const command = raw.replace(/^\$\s*/, "").trim()
      if (!looksLikeCommand(command)) continue
      add(
        { ...base(sentence, index, 0.85), kind: "commandRan", command: command.replace(/\s+/g, " ") },
        command,
      )
    }

    if (![...found.keys()].some((key) => key.startsWith("commandRan:"))) {
      for (const match of text.matchAll(BARE_COMMAND)) {
        const index = match.index
        const raw = match[1]
        if (index === undefined || raw === undefined) continue
        const command = raw.trim().replace(/[.;:,!?]+$/, "").replace(/\s+/g, " ")
        if (!looksLikeCommand(command)) continue
        add({ ...base(sentence, index, 0.6), kind: "commandRan", command }, command)
        break
      }
    }
  }

  for (const match of text.matchAll(COUNT)) {
    const index = match.index
    const digits = match[1]
    const unit = match[2]
    if (index === undefined || digits === undefined || unit === undefined) continue
    const count = Number(digits.replace(/,/g, ""))
    if (!Number.isFinite(count)) continue
    add({ ...base(sentence, index, 0.8), kind: "count", count, unit: unit.toLowerCase() }, `${count}:${unit}`)
  }

  for (const match of text.matchAll(URL)) {
    const index = match.index
    const url = trimmedUrl(match[0])
    if (index === undefined || url.length <= "https://".length) continue
    add({ ...base(sentence, index, 0.95), kind: "url", url }, url)
  }

  for (const match of text.matchAll(VERSION)) {
    const index = match.index
    const version = match[1]
    if (index === undefined || version === undefined) continue
    if (insideUrl(text, index)) continue
    const before = text.slice(Math.max(0, index - 10), index)
    const stated = /(?:version|release|v|@)\s*$/i.test(before) || match[0].startsWith("v")
    add({ ...base(sentence, index, stated ? 0.75 : 0.5), kind: "version", version }, version)
  }

  return [...found.values()]
}

const KIND_ORDER = new Map<string, number>([
  ["testsPass", 0],
  ["typecheckPass", 1],
  ["fileExists", 2],
  ["lineRef", 3],
  ["commandRan", 4],
  ["count", 5],
  ["url", 6],
  ["version", 7],
])

/** Extract every claim in `text`, ordered by position and then by kind. Odd input is treated as empty text. */
export const extract = (text: string): readonly Claim[] =>
  sentences(text)
    .flatMap(claimsIn)
    .sort(
      (left, right) =>
        left.start - right.start ||
        (KIND_ORDER.get(left.kind) ?? 0) - (KIND_ORDER.get(right.kind) ?? 0) ||
        label(left).localeCompare(label(right)),
    )

/** The `kind:value` form used in reports and as the claim's identity. */
export const label = (claim: Claim): string => {
  switch (claim.kind) {
    case "fileExists":
      return `fileExists:${claim.path}`
    case "lineRef":
      return `lineRef:${claim.path}:${claim.line}`
    case "commandRan":
      return `commandRan:${claim.command}`
    case "count":
      return `count:${claim.count} ${claim.unit}`
    case "url":
      return `url:${claim.url}`
    case "version":
      return `version:${claim.version}`
    default:
      return `${claim.kind}:pass`
  }
}