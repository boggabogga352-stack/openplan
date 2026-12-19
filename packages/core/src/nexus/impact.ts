/**
 * Change-impact engine for the Nexus orchestrator.
 *
 * Given the files a task is about to touch, this module walks the import graph
 * backwards to find every dependent, so an agent can verify the smallest sufficient
 * set instead of re-running the whole suite. Import parsing is local and best effort:
 * relative specifiers are resolved against the provided file set, including the
 * TypeScript `.js` -> `.ts` extension dance and `index` files. Everything is pure,
 * synchronous, and dependency free.
 */

export type FileFacts = { path: string; text: string }

export type ImpactReport = {
  changed: string[]
  affected: string[]
  tests: string[]
  risk: "low" | "medium" | "high"
  reasons: string[]
  summary: string
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]

/** Specifier extension -> plausible on-disk extensions, best match first. */
const EXTENSION_SWAPS: Readonly<Record<string, ReadonlyArray<string>>> = {
  ".js": [".ts", ".tsx", ".jsx", ".mts", ".cts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts", ".ts", ".js"],
  ".cjs": [".cts", ".ts", ".js"],
  ".ts": [".tsx", ".js"],
  ".tsx": [".ts"],
  ".mts": [".ts", ".mjs"],
  ".cts": [".ts", ".cjs"],
}

const TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/
const INDEX_FILE = /(?:^|\/)index\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/
const CONFIG_FILE =
  /^(?:package\.json|bunfig\.toml|tsconfig(?:\.[\w.-]+)?\.json|[\w.-]+\.config\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|json))$/
const REEXPORT_LINE = /^export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["'][^"']+["']\s*;?$/
const IMPORT_STATEMENT = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[\w*$\s{},]+?\s+from\s+)?["']([^"'\n]+)["']/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g
const REQUIRE_CALL = /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g

/** Normalizes a repo-relative path: posix separators, no `./`, no `//`, no trailing slash. */
const normalize = (path: string) => {
  const slashed = path.trim().replaceAll("\\", "/").replaceAll(/\/{2,}/g, "/")
  const stripped = slashed.replace(/^(\.\/)+/, "")
  if (stripped === "" || stripped === ".") return ""
  return stripped.replace(/\/+$/, "")
}

const basename = (path: string) => {
  const index = path.lastIndexOf("/")
  return index === -1 ? path : path.slice(index + 1)
}

const dirname = (path: string) => {
  const index = path.lastIndexOf("/")
  return index === -1 ? "" : path.slice(0, index)
}

const extension = (path: string) => {
  const name = basename(path)
  const index = name.lastIndexOf(".")
  if (index <= 0) return ""
  return name.slice(index)
}

const joinPath = (base: string, relative: string) => {
  const parts = base.split("/").filter((part) => part !== "")
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/")
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

const uniqueSorted = (items: ReadonlyArray<string>) => [...new Set(items)].sort()

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** True for `*.test.*`, `*.spec.*`, and anything under a `__tests__` directory. */
export const isTestPath = (path: string) => {
  const normalized = normalize(path)
  if (normalized === "") return false
  if (normalized.split("/").some((segment) => segment === "__tests__")) return true
  return TEST_FILE.test(normalized)
}

const specifiersOf = (text: string) => {
  const found: string[] = []
  const collect = (pattern: RegExp) => {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1]
      if (specifier !== undefined && specifier !== "") found.push(specifier)
    }
  }
  collect(IMPORT_STATEMENT)
  collect(DYNAMIC_IMPORT)
  collect(REQUIRE_CALL)
  return [...new Set(found)]
}

const variantsOf = (path: string) => {
  const candidates = [path]
  const ext = extension(path)
  if (ext === "") {
    for (const candidate of SOURCE_EXTENSIONS) candidates.push(path + candidate)
    for (const candidate of SOURCE_EXTENSIONS) candidates.push(`${path}/index${candidate}`)
    return candidates
  }
  const stem = path.slice(0, path.length - ext.length)
  for (const swap of EXTENSION_SWAPS[ext] ?? []) candidates.push(stem + swap)
  return candidates
}

const resolveSpecifier = (importer: string, specifier: string, known: ReadonlySet<string>) => {
  const cleaned = specifier.split(/[?#]/)[0]?.trim()
  if (cleaned === undefined || cleaned === "") return undefined
  const base = cleaned.startsWith(".") ? dirname(importer) : ""
  const target = cleaned.startsWith(".") ? joinPath(base, cleaned) : normalize(cleaned)
  if (target === "") return undefined
  for (const candidate of variantsOf(target)) {
    if (known.has(candidate)) return candidate
  }
  return undefined
}

const importsOf = (path: string, text: string, known: ReadonlySet<string>) => {
  const resolved: string[] = []
  for (const specifier of specifiersOf(text)) {
    const target = resolveSpecifier(path, specifier, known)
    if (target === undefined || target === path) continue
    resolved.push(target)
  }
  return uniqueSorted(resolved)
}

const knownPaths = (files: ReadonlyArray<FileFacts>) => {
  const known = new Set<string>()
  for (const file of files) {
    const path = normalize(file.path)
    if (path !== "") known.add(path)
  }
  return known
}

const orderedFiles = (files: ReadonlyArray<FileFacts>) =>
  [...files].sort((left, right) => compareText(normalize(left.path), normalize(right.path)))

/** Maps every imported file to the files that import it, sorted and deduped. */
export const buildReverseGraph = (files: ReadonlyArray<FileFacts>): Map<string, string[]> => {
  const known = knownPaths(files)
  const edges = new Map<string, Set<string>>()
  for (const file of orderedFiles(files)) {
    const importer = normalize(file.path)
    if (importer === "") continue
    for (const target of importsOf(importer, file.text, known)) {
      const dependents = edges.get(target) ?? new Set<string>()
      dependents.add(importer)
      edges.set(target, dependents)
    }
  }
  const graph = new Map<string, string[]>()
  for (const target of [...edges.keys()].sort()) graph.set(target, uniqueSorted([...(edges.get(target) ?? [])]))
  return graph
}

const affectedUsing = (graph: ReadonlyMap<string, ReadonlyArray<string>>, changed: ReadonlyArray<string>) => {
  const changedSet = new Set(changed.map(normalize).filter((path) => path !== ""))
  const seen = new Set<string>()
  const queue = uniqueSorted([...changedSet])
  const affected = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) continue
    for (const dependent of graph.get(current) ?? []) {
      if (changedSet.has(dependent) || seen.has(dependent)) continue
      seen.add(dependent)
      affected.add(dependent)
      queue.push(dependent)
    }
  }
  return uniqueSorted([...affected])
}

/** Transitive dependents of the changed files, excluding the changed files themselves. */
export const affectedBy = (files: ReadonlyArray<FileFacts>, changed: ReadonlyArray<string>): string[] =>
  affectedUsing(buildReverseGraph(files), changed)

const isBarrel = (path: string, text: string | undefined) => {
  if (INDEX_FILE.test(path)) return true
  if (text === undefined) return false
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//") && !line.startsWith("/*") && !line.startsWith("*"))
  if (lines.length === 0) return false
  return lines.every((line) => REEXPORT_LINE.test(line))
}

const isConfig = (path: string) => CONFIG_FILE.test(basename(path))

const riskOf = (
  affected: number,
  flags: { barrel: boolean; config: boolean; missing: boolean },
): ImpactReport["risk"] => {
  // A path that is not in the index means the analysis is blind to its consumers; never call that low risk.
  if (flags.missing || affected >= 8 || flags.barrel || flags.config) return "high"
  if (affected >= 3) return "medium"
  return "low"
}

export const impact = (files: ReadonlyArray<FileFacts>, changed: ReadonlyArray<string>): ImpactReport => {
  const facts = new Map<string, string>()
  for (const file of files) {
    const path = normalize(file.path)
    if (path !== "" && !facts.has(path)) facts.set(path, file.text)
  }
  const known = new Set(facts.keys())
  const normalizedChanged = uniqueSorted(changed.map(normalize).filter((path) => path !== ""))
  const graph = buildReverseGraph(files)
  const affected = affectedUsing(graph, normalizedChanged)
  const affectedSet = new Set(affected)
  const directTests = orderedFiles(files)
    .map((file) => normalize(file.path))
    .filter((path) => path !== "" && isTestPath(path))
    .filter((path) => {
      if (affectedSet.has(path)) return true
      return importsOf(path, facts.get(path) ?? "", known).some((target) => affectedSet.has(target))
    })
  const tests = uniqueSorted([...affected.filter(isTestPath), ...directTests])
  const missing = normalizedChanged.filter((path) => !known.has(path))
  const barrels = normalizedChanged.filter((path) => isBarrel(path, facts.get(path)))
  const configs = normalizedChanged.filter(isConfig)
  const risk = riskOf(affected.length, {
    barrel: barrels.length > 0,
    config: configs.length > 0,
    missing: missing.length > 0,
  })

  const reasons: string[] = []
  if (normalizedChanged.length === 0) reasons.push("no changed files provided")
  if (missing.length > 0) reasons.push(`${plural(missing.length, "changed path")} not in the file set: ${missing.join(", ")}`)

  const consumers = normalizedChanged
    .map((path) => ({ path, count: graph.get(path)?.length ?? 0 }))
    .filter((entry) => entry.count > 0)
    .sort((left, right) => right.count - left.count || compareText(left.path, right.path))
  for (const entry of consumers.slice(0, 3)) {
    reasons.push(`${plural(entry.count, "file")} ${entry.count === 1 ? "imports" : "import"} ${entry.path}`)
  }

  for (const path of barrels) reasons.push(`${path} is a barrel/index file`)
  for (const path of configs) reasons.push(`${path} is a config file`)
  if (normalizedChanged.length > 0 && affected.length === 0) reasons.push("no dependents found in the file set")

  const lead = `${plural(normalizedChanged.length, "changed file")} ${normalizedChanged.length === 1 ? "affects" : "affect"}`
  const tail = `${plural(tests.length, "test")}; risk ${risk}`
  const summary = `${lead} ${plural(affected.length, "file")} (${tail})${missing.length > 0 ? `; ${plural(missing.length, "path")} missing` : ""}`

  return { changed: normalizedChanged, affected, tests, risk, reasons, summary }
}
