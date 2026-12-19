/**
 * Regex extraction of declarations, exports and imports from TS/JS source text.
 *
 * Comments are masked (replaced with spaces, newlines preserved) so commented-out code is ignored. Strings are left
 * intact because import specifiers live in them. Only a small, documented slice of the syntax is understood; anything
 * else is skipped rather than guessed at.
 *
 * Supported:
 * - declarations at the start of a line: `export const|let|var|function|class|interface|type|enum|namespace|module`,
 *   with `declare`, `default`, `async` and `abstract` modifiers; `export default function name` / `class Name`
 * - `export { a, b as c }` with or without `from "..."`, plus `export type { ... }`
 * - `export * from "..."` and `export * as ns from "..."`
 * - `import defaultExport from`, `import { a as b } from`, `import * as ns from`, including `import type`
 *
 * Not supported (silently ignored): destructured exports, `export default <expression>`, multi-declarator `const`
 * lines, and JSX-aware parsing.
 */
import type { SymbolKind } from "./types.js"

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*/

const DECLARATION =
  /^[ \t]*(export[ \t]+)?((?:(?:declare|default|async|abstract)[ \t]+)*)(function|class|interface|type|enum|namespace|module|const|let|var)[ \t]*\*?[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/gm

const NAMED_EXPORT = /^[ \t]*export[ \t]+(?:type[ \t]+)?\{([^}]*)\}[ \t]*(?:from[ \t]*["']([^"']+)["'])?/gm

const STAR_EXPORT = /^[ \t]*export[ \t]*\*[ \t]*(?:as[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*)?from[ \t]*["']([^"']+)["']/gm

const IMPORT = /\bimport[ \t]+(?:type[ \t]+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g

const KINDS: Record<string, SymbolKind> = {
  function: "function",
  class: "class",
  interface: "interface",
  type: "type",
  enum: "enum",
  namespace: "namespace",
  module: "namespace",
  const: "const",
  let: "let",
  var: "var",
}

/** One name exported from another module, optionally renamed. */
export interface NamedExport {
  readonly local: string
  readonly exported: string
  readonly from?: string
}

export interface ImportBinding {
  readonly local: string
  readonly imported: string
  readonly from: string
  /** Namespace import (`* as ns`). `imported` is `"*"`. */
  readonly namespace: boolean
}

/** A re-export or imported-binding export that must be followed to find the defining symbol. */
export type ExportRule =
  | { readonly kind: "named"; readonly exported: string; readonly imported: string; readonly from: string }
  | { readonly kind: "binding"; readonly exported: string; readonly local: string }
  | { readonly kind: "star"; readonly from: string }
  | { readonly kind: "namespace"; readonly name: string; readonly from: string }

export interface ParsedModule {
  /** Every top-level declaration name and kind, exported or not. */
  readonly declarations: ReadonlyMap<string, SymbolKind>
  /** Names the file declares or re-exports locally, mapped to their kind. Pure re-exports are excluded. */
  readonly exported: ReadonlyMap<string, SymbolKind>
  /** Name of a named `export default function|class`, when present. */
  readonly defaultExport?: string
  /** Re-exports and imported-binding exports, in source order. */
  readonly rules: readonly ExportRule[]
  readonly imports: readonly ImportBinding[]
}

/** Replace comments with spaces while preserving offsets and newlines. */
export const maskComments = (text: string): string => {
  const out = text.split("")
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code"
  for (let index = 0; index < out.length; index++) {
    const char = out[index]
    const next = out[index + 1]
    if (state === "code") {
      if (char === "/" && next === "/") {
        out[index] = " "
        out[index + 1] = " "
        index++
        state = "line"
        continue
      }
      if (char === "/" && next === "*") {
        out[index] = " "
        out[index + 1] = " "
        index++
        state = "block"
        continue
      }
      if (char === "'") state = "single"
      else if (char === '"') state = "double"
      else if (char === "`") state = "template"
      continue
    }
    if (state === "line") {
      if (char === "\n") state = "code"
      else out[index] = " "
      continue
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        out[index] = " "
        out[index + 1] = " "
        index++
        state = "code"
        continue
      }
      if (char !== "\n") out[index] = " "
      continue
    }
    if (char === "\\") {
      index++
      continue
    }
    if (state === "single" && char === "'") state = "code"
    else if (state === "double" && char === '"') state = "code"
    else if (state === "template" && char === "`") state = "code"
  }
  return out.join("")
}

const cleanName = (value: string): string => value.trim().replace(/^type\s+/, "").trim()

const parseList = (raw: string): NamedExport[] => {
  const entries: NamedExport[] = []
  for (const part of raw.split(",")) {
    const entry = cleanName(part)
    if (entry === "") continue
    const pieces = entry.split(/\s+as\s+/)
    const local = pieces[0]?.trim() ?? ""
    const exported = cleanName(pieces[1] ?? local)
    if (!IDENTIFIER.test(local) || !IDENTIFIER.test(exported)) continue
    entries.push({ local, exported })
  }
  return entries
}

const parseImportClause = (raw: string, from: string): ImportBinding[] => {
  const bindings: ImportBinding[] = []
  const clause = raw.replace(/\s+/g, " ").trim()
  if (clause === "") return bindings

  const named = /\{([^}]*)\}/.exec(clause)
  if (named) {
    for (const entry of parseList(named[1] ?? "")) {
      bindings.push({ local: entry.exported, imported: entry.local, from, namespace: false })
    }
  }

  const namespace = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause)
  if (namespace) bindings.push({ local: namespace[1] ?? "", imported: "*", from, namespace: true })

  const head = (named ? clause.slice(0, clause.indexOf("{")) : clause).replace(/,\s*$/, "").trim()
  if (IDENTIFIER.test(head)) bindings.push({ local: head, imported: "default", from, namespace: false })

  return bindings.filter((binding) => binding.local !== "")
}

/** Extract declarations, exported names, re-export rules and imports from one module. */
export const parseModule = (text: string): ParsedModule => {
  const masked = maskComments(text)
  const declarations = new Map<string, SymbolKind>()
  const exported = new Map<string, SymbolKind>()
  const rules: ExportRule[] = []
  const imports: ImportBinding[] = []
  let defaultExport: string | undefined

  for (const match of masked.matchAll(DECLARATION)) {
    const isExported = match[1] !== undefined
    const modifiers = match[2] ?? ""
    const keyword = match[3] ?? ""
    const name = match[4] ?? ""
    const kind = KINDS[keyword]
    if (!kind || name === "") continue
    if (!declarations.has(name)) declarations.set(name, kind)
    if (!isExported) continue
    if (!exported.has(name)) exported.set(name, kind)
    if (/\bdefault\b/.test(modifiers) && defaultExport === undefined) defaultExport = name
  }

  const namedExports: NamedExport[] = []
  for (const match of masked.matchAll(NAMED_EXPORT)) {
    const from = match[2]
    for (const entry of parseList(match[1] ?? "")) {
      namedExports.push(from === undefined ? entry : { ...entry, from })
    }
  }

  for (const entry of namedExports) {
    if (entry.from !== undefined) {
      rules.push({ kind: "named", exported: entry.exported, imported: entry.local, from: entry.from })
      continue
    }
    const kind = declarations.get(entry.local)
    if (kind) {
      if (!exported.has(entry.exported)) exported.set(entry.exported, kind)
      continue
    }
    rules.push({ kind: "binding", exported: entry.exported, local: entry.local })
  }

  for (const match of masked.matchAll(STAR_EXPORT)) {
    const namespace = match[1]
    const from = match[2] ?? ""
    if (from === "") continue
    if (namespace === undefined) rules.push({ kind: "star", from })
    else rules.push({ kind: "namespace", name: namespace, from })
  }

  for (const match of masked.matchAll(IMPORT)) {
    imports.push(...parseImportClause(match[1] ?? "", match[2] ?? ""))
  }

  return { declarations, exported, ...(defaultExport === undefined ? {} : { defaultExport }), rules, imports }
}