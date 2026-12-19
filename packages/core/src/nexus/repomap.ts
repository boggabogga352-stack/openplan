/**
 * A cheap, deterministic repository map: no embeddings, no network, no filesystem.
 *
 * `buildRepoMap` takes `{ path, text }` pairs, extracts exported symbols and resolved relative/alias imports,
 * then ranks the files so an agent reads the most relevant parts of a codebase first. Ranking blends import
 * centrality (PageRank), focus relevance, symbol density, a changed-file boost and a size sanity term.
 *
 * Import resolution is heuristic and works without a filesystem: relative specifiers resolve against the
 * provided files, trying the exact path, `.ts`/`.tsx`/`.js`/`.jsx` siblings, `index.*`, and the source
 * sibling of an emitted `.js` extension. Alias specifiers such as `@scope/pkg/sub` map best effort onto
 * `packages/pkg/src/sub`, and `@/foo` onto `src/foo`. Bare packages (`zod`, `node:fs`) are ignored.
 */

import { estimateTokens, relevance, tokenize, truncate } from "./text.js"

export type FileFacts = { path: string; text: string }

export type RepoMapOptions = {
  focus?: string
  limit?: number
  changed?: ReadonlyArray<string>
  maxTokensPerFile?: number
}

export type RepoMapFile = {
  path: string
  score: number
  imports: string[]
  importedBy: number
  symbols: string[]
  rank: number
}

export type RepoMap = { files: RepoMapFile[]; text: string; tokens: number }

const DEFAULT_LIMIT = 60
const DEFAULT_MAX_TOKENS_PER_FILE = 24

const CENTRALITY_WEIGHT = 0.45
const FOCUS_WEIGHT = 0.25
const DENSITY_WEIGHT = 0.15
const CHANGED_WEIGHT = 0.1
const SIZE_WEIGHT = 0.05

const DAMPING = 0.85
const ITERATIONS = 8
const LARGE_FILE_LINES = 1500
const SYMBOL_DENSITY_SCALE = 25

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"] as const

const SOURCE_EXTENSION: Record<string, string> = {
  ".js": ".ts",
  ".jsx": ".tsx",
  ".mjs": ".mts",
  ".cjs": ".cts",
}

const EXTERNAL_SCOPES = new Set([
  "@ai-sdk",
  "@anthropic-ai",
  "@babel",
  "@effect",
  "@ff-labs",
  "@modelcontextprotocol",
  "@parcel",
  "@silvia-odwyer",
  "@standard-schema",
  "@tsconfig",
  "@types",
])

const EXCLUDED_SEGMENTS = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "third-party",
  "dist",
  "build",
  "out",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "generated",
  "__generated__",
  "fixtures",
  "fixture",
])

const TEST_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const GENERATED_PATTERN = /(?:\.d|\.gen|\.generated|_generated|-generated)\.[cm]?[jt]sx?$/

const SPECIFIER_PATTERN = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g

const NAMED_DECLARATIONS: ReadonlyArray<RegExp> = [
  /^[ \t]*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:declare\s+)?enum\s+([A-Za-z_$][\w$]*)/gm,
  /^[ \t]*export\s+(?:declare\s+)?namespace\s+([A-Za-z_$][\w$]*)/gm,
]

const NAMED_EXPORTS = /^[ \t]*export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/gm
const DEFAULT_EXPORT = /^[ \t]*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?[ \t]*$/gm

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const uniqueSorted = (values: ReadonlyArray<string>) => [...new Set(values)].sort(compare)

const round = (value: number) => Math.round(value * 1e6) / 1e6

const normalize = (path: string) => {
  const parts: string[] = []
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/")
}

const dirname = (path: string) => {
  const at = path.lastIndexOf("/")
  return at === -1 ? "" : path.slice(0, at)
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1)

const join = (base: string, rest: string) => normalize(base === "" ? rest : `${base}/${rest}`)

const stripComments = (text: string) =>
  text.replaceAll(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1")

/** Splits camelCase boundaries so `InvoiceTotal` matches a `invoice` focus query. */
const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2")

const exportedNames = (clause: string): string[] =>
  clause.split(",").flatMap((entry) => {
    const cleaned = entry.trim().replace(/^type\s+/, "")
    if (cleaned === "") return []
    const name = cleaned.split(/\s+as\s+/).pop() ?? cleaned
    return /^[A-Za-z_$][\w$]*$/.test(name) ? [name] : []
  })

/** Exported declarations, functions, classes, interfaces, types, enums, namespaces and export lists. */
export const extractSymbols = (text: string): string[] => {
  const source = stripComments(text)
  const found: { index: number; name: string }[] = []
  for (const pattern of NAMED_DECLARATIONS)
    for (const match of source.matchAll(pattern)) found.push({ index: match.index ?? 0, name: match[1] })
  for (const match of source.matchAll(NAMED_EXPORTS))
    for (const name of exportedNames(match[1])) found.push({ index: match.index ?? 0, name })
  for (const match of source.matchAll(DEFAULT_EXPORT)) found.push({ index: match.index ?? 0, name: match[1] })
  found.sort((left, right) => left.index - right.index)
  return [...new Set(found.map((entry) => entry.name))]
}

const specifiers = (text: string): string[] =>
  [...stripComments(text).matchAll(SPECIFIER_PATTERN)].map((match) => match[1])

const candidates = (base: string): string[] => {
  if (base === "") return []
  const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "")
  const roots = stem === base ? [base] : [base, stem]
  return roots.flatMap((root) => {
    const direct = [root, ...EXTENSIONS.map((extension) => `${root}${extension}`)]
    return [...direct, ...EXTENSIONS.map((extension) => `${root}/index${extension}`)]
  })
}

const guessPath = (base: string) => {
  const extension = basename(base).match(/\.[A-Za-z0-9]+$/)?.[0] ?? ""
  const mapped = SOURCE_EXTENSION[extension]
  if (mapped !== undefined) return `${base.slice(0, -extension.length)}${mapped}`
  if (extension !== "") return base
  return `${base}.ts`
}

const basePath = (from: string, specifier: string): string | undefined => {
  if (specifier.startsWith(".")) return join(dirname(from), specifier)
  if (specifier.startsWith("/")) return normalize(specifier)
  if (specifier.startsWith("@/")) return join("src", specifier.slice(2))
  if (!specifier.startsWith("@")) return undefined
  const parts = specifier.split("/").filter((part) => part !== "")
  if (parts.length < 2 || EXTERNAL_SCOPES.has(parts[0])) return undefined
  const rest = parts.slice(2).join("/")
  return rest === "" ? `packages/${parts[1]}/src/index` : `packages/${parts[1]}/src/${rest}`
}

const resolveSpecifier = (from: string, specifier: string, paths?: ReadonlySet<string>) => {
  const base = basePath(from, specifier)
  if (base === undefined || base === "") return undefined
  if (paths !== undefined) return candidates(base).find((candidate) => paths.has(candidate))
  return guessPath(base)
}

const resolvedTargets = (from: string, specs: ReadonlyArray<string>, paths?: ReadonlySet<string>) =>
  uniqueSorted(
    specs.flatMap((specifier) => {
      const target = resolveSpecifier(from, specifier, paths)
      if (target === undefined || target === from) return []
      return [target]
    }),
  )

/** Relative and `@scope/pkg/sub` alias imports, resolved to best-effort repository paths. */
export const parseImports = (path: string, text: string): string[] =>
  resolvedTargets(normalize(path), specifiers(text))

const importTargets = (from: string, text: string, paths: ReadonlySet<string>) =>
  resolvedTargets(from, specifiers(text), paths)

const lineCount = (text: string) => (text === "" ? 0 : text.split("\n").length)

const isExcluded = (path: string) => {
  const segments = path.toLowerCase().split("/")
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return true
  const name = basename(path)
  return TEST_PATTERN.test(name) || GENERATED_PATTERN.test(name)
}

const focusMatch = (focus: string, path: string, symbols: ReadonlyArray<string>) => {
  if (focus === "") return 0
  return relevance(focus, words(`${path} ${symbols.join(" ")}`))
}

const symbolDensity = (symbols: number, lines: number) => {
  if (symbols === 0 || lines === 0) return 0
  return Math.min(1, (symbols * SYMBOL_DENSITY_SCALE) / lines)
}

const sizeSanity = (lines: number) => {
  if (lines === 0) return 0
  if (lines <= LARGE_FILE_LINES) return 1
  return Math.max(0.25, LARGE_FILE_LINES / lines)
}

const pageRank = (
  paths: ReadonlyArray<string>,
  edges: ReadonlyMap<string, ReadonlyArray<string>>,
): Map<string, number> => {
  const rank = new Map<string, number>()
  if (paths.length === 0) return rank
  const size = paths.length
  for (const path of paths) rank.set(path, 1 / size)

  for (let step = 0; step < ITERATIONS; step++) {
    const next = new Map<string, number>()
    for (const path of paths) next.set(path, (1 - DAMPING) / size)
    let dangling = 0
    for (const path of paths) {
      const value = rank.get(path) ?? 0
      const outgoing = edges.get(path) ?? []
      if (outgoing.length === 0) {
        dangling += value
        continue
      }
      const share = (DAMPING * value) / outgoing.length
      for (const target of outgoing) next.set(target, (next.get(target) ?? 0) + share)
    }
    const spread = (DAMPING * dangling) / size
    for (const path of paths) rank.set(path, (next.get(path) ?? 0) + spread)
  }

  const max = paths.reduce((value, path) => Math.max(value, rank.get(path) ?? 0), 0)
  if (max <= 0) return rank
  for (const path of paths) rank.set(path, (rank.get(path) ?? 0) / max)
  return rank
}

const renderLine = (file: { path: string; imports: ReadonlyArray<string>; symbols: ReadonlyArray<string> }) => {
  const head = `${file.path} — ${file.imports.length} imports, ${file.symbols.length} symbols`
  return file.symbols.length === 0 ? head : `${head}: ${file.symbols.join(", ")}`
}

/**
 * Ranks the provided files and renders one line per file inside a token budget of
 * `limit * maxTokensPerFile`. Import edges only count targets present in the input, and
 * excluded files (tests, vendor, generated) are dropped unless the focus matches them.
 */
export const buildRepoMap = (files: ReadonlyArray<FileFacts>, options: RepoMapOptions = {}): RepoMap => {
  const limit = Math.max(0, Math.floor(options.limit ?? DEFAULT_LIMIT))
  const maxTokensPerFile = Math.max(1, Math.floor(options.maxTokensPerFile ?? DEFAULT_MAX_TOKENS_PER_FILE))
  const focus = options.focus ?? ""
  const focused = tokenize(focus).length > 0
  const changed = new Set((options.changed ?? []).map(normalize))

  const texts = new Map<string, string>()
  for (const file of files) {
    const path = normalize(file.path)
    if (path === "" || texts.has(path)) continue
    texts.set(path, file.text)
  }

  const symbolsByPath = new Map<string, string[]>()
  for (const [path, text] of texts) symbolsByPath.set(path, extractSymbols(text))

  const paths = [...texts.keys()]
    .filter((path) => !isExcluded(path) || (focused && focusMatch(focus, path, symbolsByPath.get(path) ?? []) > 0))
    .sort(compare)
  const inside = new Set(paths)

  const edges = new Map<string, string[]>()
  const importedBy = new Map<string, number>()
  for (const path of paths) {
    importedBy.set(path, 0)
    edges.set(path, importTargets(path, texts.get(path) ?? "", inside))
  }
  for (const path of paths)
    for (const target of edges.get(path) ?? []) importedBy.set(target, (importedBy.get(target) ?? 0) + 1)

  const centrality = pageRank(paths, edges)

  const scored = paths.map((path) => {
    const symbols = symbolsByPath.get(path) ?? []
    const lines = lineCount(texts.get(path) ?? "")
    const score =
      CENTRALITY_WEIGHT * (centrality.get(path) ?? 0) +
      FOCUS_WEIGHT * focusMatch(focus, path, symbols) +
      DENSITY_WEIGHT * symbolDensity(symbols.length, lines) +
      CHANGED_WEIGHT * (changed.has(path) ? 1 : 0) +
      SIZE_WEIGHT * sizeSanity(lines)
    return {
      path,
      score: round(score),
      imports: edges.get(path) ?? [],
      importedBy: importedBy.get(path) ?? 0,
      symbols,
    }
  })
  scored.sort((left, right) => right.score - left.score || compare(left.path, right.path))

  const rendered: string[] = []
  let remaining = limit * maxTokensPerFile
  for (const file of scored.slice(0, limit)) {
    if (remaining <= 0) break
    const allowance = Math.min(maxTokensPerFile * 4 - 1, remaining * 4 - 1)
    if (allowance <= 0) break
    const line = truncate(renderLine(file), allowance)
    const cost = estimateTokens(`${line}\n`)
    if (cost > remaining) break
    rendered.push(line)
    remaining -= cost
  }

  const text = rendered.join("\n")
  return {
    files: scored.slice(0, rendered.length).map((file, index) => ({ ...file, rank: index + 1 })),
    text,
    tokens: estimateTokens(text),
  }
}
