/**
 * A lightweight symbol and import graph over source text, with no parser dependency.
 *
 * `index` takes `{ path, text }` pairs and extracts three things per file with regexes: top-level declarations
 * (`symbolsByFile`), imports resolved to other indexed files (`importsByFile`) and the names the file exports
 * (`exportedByFile`). Unresolved specifiers stay visible in `unresolvedByFile` instead of silently disappearing.
 *
 * Supported syntax:
 * - TS/JS: `import ... from "..."`, `import "..."`, `import type ... from`, `export ... from`, `export * from`, and
 *   `export { a, b as c }`; declarations `const`/`let`/`var`, `function`, `class`, `interface`, `type`, `enum`.
 * - Rust: `use` trees with braces and aliases, `pub fn`, `fn`, `struct`, `enum`.
 *
 * Only top-level declarations are indexed: a declaration must start a line, which excludes class members and nested
 * functions in conventionally formatted source. Queries never throw on unknown paths; they return empty results.
 */
import { breadthFirst, comparePaths, rank, stronglyConnected } from "./analyze.js"
import { isRust, maskComments, parseExports, parseImports, parseSymbols } from "./parse.js"
import { normalizePath, resolveRust, resolveTypeScript } from "./resolve.js"
import {
  DEFAULT_IMPACT_LIMIT,
  type Graph,
  type ImpactNode,
  type ImpactOptions,
  type SourceFile,
  type SymbolDefinition,
  type TransitiveNode,
  type TransitiveOptions,
} from "./types.js"

const uniqueSorted = (values: Iterable<string>): readonly string[] => [...new Set(values)].sort(comparePaths)

const depthOf = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

export const buildGraph = (source: readonly SourceFile[]): Graph => {
  const entries = new Map<string, { path: string; text: string }>()
  for (const file of source) {
    if (!file || typeof file.path !== "string" || typeof file.text !== "string") continue
    const path = normalizePath(file.path)
    if (path === "") continue
    entries.set(path, { path, text: file.text })
  }

  const paths = new Set(entries.keys())
  const files = [...paths].sort(comparePaths)

  const imports = new Map<string, readonly string[]>()
  const reverse = new Map<string, Set<string>>()
  for (const path of files) reverse.set(path, new Set<string>())

  const symbolsByFile: Record<string, readonly SymbolDefinition[]> = {}
  const importsByFile: Record<string, readonly string[]> = {}
  const exportedByFile: Record<string, readonly string[]> = {}
  const specifiersByFile: Record<string, readonly string[]> = {}
  const unresolvedByFile: Record<string, readonly string[]> = {}
  const symbolsByName = new Map<string, SymbolDefinition[]>()

  for (const path of files) {
    const text = entries.get(path)?.text ?? ""
    const masked = maskComments(text)
    const definitions = parseSymbols(masked, path)
    const exported = parseExports(masked, path)
    const parsed = parseImports(masked, path)
    const resolve = (specifier: string): string | undefined =>
      isRust(path) ? resolveRust(path, specifier, paths) : resolveTypeScript(path, specifier, paths)

    const resolved = new Set<string>()
    const unresolved = new Set<string>()
    for (const specifier of [...parsed.specifiers, ...exported.specifiers]) {
      const target = resolve(specifier)
      if (target === undefined) unresolved.add(specifier)
      else if (target !== path) resolved.add(target)
    }

    const local = new Set(exported.names)
    const marked = definitions.map((definition) =>
      definition.exported || local.has(definition.name) ? { ...definition, exported: true } : definition,
    )
    for (const definition of marked) {
      const list = symbolsByName.get(definition.name)
      if (list) list.push(definition)
      else symbolsByName.set(definition.name, [definition])
    }

    const edges = uniqueSorted(resolved)
    imports.set(path, edges)
    for (const target of edges) reverse.get(target)?.add(path)

    symbolsByFile[path] = marked
    importsByFile[path] = edges
    exportedByFile[path] = uniqueSorted([
      ...marked.filter((definition) => definition.exported).map((definition) => definition.name),
      ...exported.reExported,
    ])
    specifiersByFile[path] = uniqueSorted([...parsed.specifiers, ...exported.specifiers])
    unresolvedByFile[path] = uniqueSorted(unresolved)
  }

  const reverseEdges = new Map<string, readonly string[]>()
  for (const path of files) reverseEdges.set(path, uniqueSorted(reverse.get(path) ?? []))

  const dependents = (path: string): readonly string[] =>
    typeof path === "string" ? (reverseEdges.get(normalizePath(path)) ?? []) : []

  const dependencies = (path: string): readonly string[] =>
    typeof path === "string" ? (imports.get(normalizePath(path)) ?? []) : []

  const transitive = (path: string, options: TransitiveOptions): readonly TransitiveNode[] => {
    const start = typeof path === "string" ? normalizePath(path) : ""
    if (!paths.has(start)) return []
    const direction = options?.direction
    if (direction !== "dependencies" && direction !== "dependents") {
      throw new Error(`Unknown direction "${String(direction)}": expected "dependencies" or "dependents"`)
    }
    const edges = direction === "dependencies" ? imports : reverseEdges
    const depth = breadthFirst([start], edges, depthOf(options?.maxDepth, Infinity))
    depth.delete(start)
    return [...depth]
      .map(([node, value]) => ({ path: node, depth: value }))
      .sort((left, right) => left.depth - right.depth || comparePaths(left.path, right.path))
  }

  const symbols = (name: string): readonly SymbolDefinition[] =>
    typeof name === "string" ? [...(symbolsByName.get(name) ?? [])] : []

  const impact = (starts: readonly string[], options?: ImpactOptions): readonly ImpactNode[] => {
    const seeds = uniqueSorted(
      (starts ?? []).filter((path) => typeof path === "string").map((path) => normalizePath(path)),
    ).filter((path) => path !== "")
    if (seeds.length === 0) return []
    const depth = breadthFirst(seeds, reverseEdges, depthOf(options?.maxDepth, Infinity))
    return rank(depth, new Set(seeds), depthOf(options?.limit, DEFAULT_IMPACT_LIMIT))
  }

  let cachedCycles: readonly (readonly string[])[] | undefined
  const cycles = (): readonly (readonly string[])[] => {
    if (cachedCycles === undefined) cachedCycles = stronglyConnected(files, imports)
    return cachedCycles
  }

  return {
    files,
    symbolsByFile,
    importsByFile,
    exportedByFile,
    specifiersByFile,
    unresolvedByFile,
    dependents,
    dependencies,
    transitive,
    symbols,
    impact,
    cycles,
  }
}

/** The exported entry point named after the operation it performs. */
export const index = buildGraph

export { breadthFirst, comparePaths, rank, stronglyConnected } from "./analyze.js"
export { isRust, isTypeScript, parseExports, parseImports, parseSymbols } from "./parse.js"
export { basename, dirname, normalizePath, resolveRust, resolveTypeScript } from "./resolve.js"
export {
  DEFAULT_IMPACT_LIMIT,
  SymbolKinds,
  type Direction,
  type Graph,
  type ImpactNode,
  type ImpactOptions,
  type PathMap,
  type SourceFile,
  type SymbolDefinition,
  type SymbolKind,
  type TransitiveNode,
  type TransitiveOptions,
} from "./types.js"
