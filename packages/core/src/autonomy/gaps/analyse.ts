/**
 * A model-free test-gap analyser.
 *
 * `analyse(files, tests)` indexes the exported symbols of every source file, proves which of them a test refers to,
 * and returns a report an agent can read before claiming work is done. Reference detection is name based: a symbol
 * counts when its name appears as a whole word anywhere in a test file. Re-export and import chains are followed
 * inside the provided sources, so a test that imports `sum` from a barrel which re-exports `add as sum` still marks
 * `add` as tested.
 *
 * Nothing here calls a model, reads the filesystem or mutates its input. Malformed entries are skipped, duplicate
 * paths keep the first occurrence after sorting, and no input shape can make the analyser throw.
 */
import { parseModule, type ImportBinding, type ParsedModule } from "./parse.js"
import { isReportable, isTestFile } from "./rules.js"
import { normalizePath, resolveSpecifier } from "./resolve.js"
import type {
  Analysis,
  FileCoverage,
  Finding,
  GapReport,
  SourceFile,
  SymbolCoverage,
  SymbolKind,
} from "./types.js"

interface Origin {
  readonly path: string
  readonly symbol: string
}

interface PreparedTest {
  readonly path: string
  readonly text: string
  readonly tokens: ReadonlySet<string>
  readonly imported: ReadonlyMap<string, readonly Origin[]>
  readonly dotted: ReadonlyMap<string, readonly Origin[]>
}

const originKey = (origin: Origin): string => `${origin.path}\u0000${origin.symbol}`

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g

const tokenize = (text: string): ReadonlySet<string> => new Set(text.match(TOKEN) ?? [])

const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/

/** Whole-word search that also works for dotted names such as `math.add`. */
const mentions = (text: string, name: string): boolean => {
  if (name === "") return false
  let index = text.indexOf(name)
  while (index !== -1) {
    const before = index === 0 ? "" : text[index - 1]
    const after = text[index + name.length] ?? ""
    if (!IDENTIFIER_CHAR.test(before) && !IDENTIFIER_CHAR.test(after)) return true
    index = text.indexOf(name, index + 1)
  }
  return false
}

const dedupe = (origins: readonly Origin[]): readonly Origin[] => {
  const seen = new Set<string>()
  const out: Origin[] = []
  for (const origin of origins) {
    const key = originKey(origin)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(origin)
  }
  return out
}

const sanitize = (input: unknown): SourceFile[] => {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: SourceFile[] = []
  for (const item of input) {
    if (!item || typeof item !== "object") continue
    const path = (item as { readonly path?: unknown }).path
    const text = (item as { readonly text?: unknown }).text
    if (typeof path !== "string" || typeof text !== "string") continue
    const normalized = normalizePath(path.trim())
    if (normalized === "" || seen.has(normalized)) continue
    seen.add(normalized)
    out.push({ path: normalized, text })
  }
  return out.sort((left, right) => compare(left.path, right.path))
}

const hint = (name: string, kind: SymbolKind, testFiles: readonly string[]): string =>
  testFiles.length === 0
    ? `No test references "${name}"; add a test that exercises this ${kind}.`
    : `Referenced by ${testFiles.length} test file${testFiles.length === 1 ? "" : "s"}: ${testFiles.join(", ")}.`

export const analyse = (
  files: readonly SourceFile[] = [],
  tests: readonly SourceFile[] = [],
): Analysis => {
  const sources = sanitize(files).filter((file) => !isTestFile(file.path))
  const testFiles = sanitize(tests)

  const modules = new Map<string, ParsedModule>()
  for (const file of sources) modules.set(file.path, parseModule(file.text))
  const available = new Set(modules.keys())

  const originMemo = new Map<string, readonly Origin[]>()
  const nameMemo = new Map<string, readonly string[]>()

  const resolveFrom = (from: string, specifier: string): string | undefined =>
    resolveSpecifier(from, specifier, available)

  function exposedNames(path: string, seen: Set<string>): readonly string[] {
    const memo = nameMemo.get(path)
    if (memo) return memo
    if (seen.has(path)) return []
    const parsed = modules.get(path)
    if (!parsed) return []
    seen.add(path)
    const names = new Set(parsed.exported.keys())
    for (const rule of parsed.rules) {
      if (rule.kind === "named" || rule.kind === "binding") names.add(rule.exported)
      else if (rule.kind === "namespace") names.add(rule.name)
      else {
        const target = resolveFrom(path, rule.from)
        if (target === undefined) continue
        for (const name of exposedNames(target, seen)) names.add(name)
      }
    }
    seen.delete(path)
    const result = [...names].sort(compare)
    nameMemo.set(path, result)
    return result
  }

  function bindingOrigins(from: string, binding: ImportBinding, seen: Set<string>): readonly Origin[] {
    const target = resolveFrom(from, binding.from)
    if (target === undefined) return []
    if (binding.namespace) return []
    const nested = resolveOrigin(target, binding.imported, seen)
    return nested.length === 0 ? [{ path: target, symbol: binding.imported }] : nested
  }

  function resolveOrigin(path: string, name: string, seen: Set<string>): readonly Origin[] {
    const key = `${path}\u0000${name}`
    const memo = originMemo.get(key)
    if (memo) return memo
    if (seen.has(key)) return []
    seen.add(key)

    const found: Origin[] = []
    const parsed = modules.get(path)
    if (parsed) {
      if (parsed.exported.has(name)) {
        found.push({ path, symbol: name })
      } else if (name === "default" && parsed.defaultExport !== undefined) {
        found.push({ path, symbol: parsed.defaultExport })
      } else {
        for (const rule of parsed.rules) {
          if (rule.kind === "named" && rule.exported === name) {
            const target = resolveFrom(path, rule.from)
            if (target === undefined) continue
            const nested = resolveOrigin(target, rule.imported, seen)
            if (nested.length > 0) found.push(...nested)
            else found.push({ path: target, symbol: rule.imported })
          } else if (rule.kind === "binding" && rule.exported === name) {
            for (const binding of parsed.imports) {
              if (binding.local !== rule.local) continue
              found.push(...bindingOrigins(path, binding, seen))
            }
          } else if (rule.kind === "star") {
            const target = resolveFrom(path, rule.from)
            if (target === undefined) continue
            found.push(...resolveOrigin(target, name, seen))
          }
        }
      }
    }

    seen.delete(key)
    const unique = dedupe(found)
    if (unique.length > 0) originMemo.set(key, unique)
    return unique
  }

  const addAlias = (map: Map<string, Origin[]>, name: string, origins: readonly Origin[]): void => {
    if (name === "" || name === "default") return
    const existing = map.get(name)
    if (!existing) {
      const unique = dedupe(origins)
      if (unique.length > 0) map.set(name, [...unique])
      return
    }
    for (const origin of origins) {
      if (existing.some((entry) => entry.path === origin.path && entry.symbol === origin.symbol)) continue
      existing.push(origin)
    }
  }

  const reportable = sources.filter((file) => {
    const parsed = modules.get(file.path)
    return parsed !== undefined && isReportable(file.path, file.text, parsed.exported.size)
  })

  const nameOwners = new Map<string, Origin[]>()
  for (const file of reportable) {
    const parsed = modules.get(file.path)
    if (!parsed) continue
    for (const name of parsed.exported.keys()) addAlias(nameOwners, name, [{ path: file.path, symbol: name }])
  }

  const aliasMap = new Map<string, Origin[]>()
  const dottedMap = new Map<string, Origin[]>()
  for (const [path, parsed] of modules) {
    for (const rule of parsed.rules) {
      if (rule.kind === "named" || rule.kind === "binding") {
        addAlias(aliasMap, rule.exported, resolveOrigin(path, rule.exported, new Set()))
      } else if (rule.kind === "namespace") {
        const target = resolveFrom(path, rule.from)
        if (target === undefined) continue
        for (const name of exposedNames(target, new Set())) {
          addAlias(dottedMap, `${rule.name}.${name}`, resolveOrigin(target, name, new Set()))
        }
      } else {
        const target = resolveFrom(path, rule.from)
        if (target === undefined) continue
        for (const name of exposedNames(target, new Set())) {
          addAlias(aliasMap, name, resolveOrigin(path, name, new Set()))
        }
      }
    }
  }

  const prepared: PreparedTest[] = testFiles.map((file) => {
    const parsed = parseModule(file.text)
    const imported = new Map<string, Origin[]>()
    const dotted = new Map<string, Origin[]>()
    for (const binding of parsed.imports) {
      const target = resolveFrom(file.path, binding.from)
      if (target === undefined) continue
      if (binding.namespace) {
        for (const name of exposedNames(target, new Set())) {
          addAlias(dotted, `${binding.local}.${name}`, resolveOrigin(target, name, new Set()))
        }
        continue
      }
      addAlias(imported, binding.local, bindingOrigins(file.path, binding, new Set()))
    }
    return { path: file.path, text: file.text, tokens: tokenize(file.text), imported, dotted }
  })

  const references = (test: PreparedTest): ReadonlySet<string> => {
    const found = new Set<string>()
    for (const token of test.tokens) {
      for (const origin of nameOwners.get(token) ?? []) found.add(originKey(origin))
      for (const origin of aliasMap.get(token) ?? []) found.add(originKey(origin))
      for (const origin of test.imported.get(token) ?? []) found.add(originKey(origin))
    }
    for (const [name, origins] of test.dotted) {
      if (!mentions(test.text, name)) continue
      for (const origin of origins) found.add(originKey(origin))
    }
    for (const [name, origins] of dottedMap) {
      if (!mentions(test.text, name)) continue
      for (const origin of origins) found.add(originKey(origin))
    }
    return found
  }

  const testReferences = prepared.map((test) => ({ path: test.path, references: references(test) }))

  const coverage: FileCoverage[] = reportable.map((file) => {
    const parsed = modules.get(file.path)
    const symbols: SymbolCoverage[] = []
    if (parsed) {
      for (const [name, kind] of parsed.exported) {
        if (name === "default" || name.startsWith("_")) continue
        const key = originKey({ path: file.path, symbol: name })
        const testPaths = testReferences
          .filter((test) => test.references.has(key))
          .map((test) => test.path)
          .sort(compare)
        symbols.push({
          name,
          kind,
          tested: testPaths.length > 0,
          testFiles: testPaths,
          coverageHint: hint(name, kind, testPaths),
        })
      }
    }
    symbols.sort((left, right) => compare(left.name, right.name))
    return {
      path: file.path,
      symbols,
      testFiles: [...new Set(symbols.flatMap((symbol) => symbol.testFiles))].sort(compare),
    }
  })

  coverage.sort((left, right) => compare(left.path, right.path))

  const report = (): GapReport => {
    const findings: Finding[] = coverage
      .flatMap((file) =>
        file.symbols.map((symbol) => ({
          path: file.path,
          symbol: symbol.name,
          kind: symbol.kind,
          tested: symbol.tested,
        })),
      )
      .sort((left, right) => compare(left.path, right.path) || compare(left.symbol, right.symbol))
    const gaps = findings.filter((finding) => !finding.tested)
    const exportedSymbols = findings.length
    const testedSymbols = exportedSymbols - gaps.length
    return {
      findings,
      summary: {
        files: coverage.length,
        filesWithZeroTests: coverage.filter((file) => file.testFiles.length === 0).map((file) => file.path),
        exportedSymbols,
        testedSymbols,
        untestedSymbols: gaps.length,
        ratio: exportedSymbols === 0 ? 0 : Math.round((testedSymbols / exportedSymbols) * 10_000) / 10_000,
        gaps,
      },
    }
  }

  return { files: coverage, tests: testFiles.map((file) => file.path), report }
}

/** Convenience wrapper for callers holding an `Analysis` rather than an analyser instance. */
export const report = (analysis: Analysis): GapReport => analysis.report()