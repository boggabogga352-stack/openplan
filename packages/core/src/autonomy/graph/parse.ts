/**
 * Regex extraction of declarations and module references from TS/JS and Rust source text.
 *
 * Comments are masked (replaced with spaces, newlines preserved) before scanning so commented-out code is ignored and
 * line numbers stay exact. Strings are not masked because import specifiers live in them, so a string literal that
 * spells an import statement can still be picked up; that is the price of not shipping a parser.
 */
import type { SymbolDefinition, SymbolKind } from "./types.js"

export interface ParsedImports {
  /** TS/JS module specifiers and Rust paths, in source order. */
  readonly specifiers: readonly string[]
}

export interface ParsedExports {
  /** Locally declared names re-exported through `export { ... }` without a source. */
  readonly names: readonly string[]
  /** Names exported from a source through `export { ... } from "..."`. */
  readonly reExported: readonly string[]
  /** Specifiers from `export ... from "..."`. */
  readonly specifiers: readonly string[]
}

const TS_FILE = /\.(?:[cm]?[jt]sx?)$/
const RUST_FILE = /\.rs$/

export const isTypeScript = (path: string): boolean => TS_FILE.test(path)

export const isRust = (path: string): boolean => RUST_FILE.test(path)

const maskComments = (text: string): string => {
  const out = text.split("")
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code"
  for (let index = 0; index < out.length; index++) {
    const char = out[index]
    const next = out[index + 1]
    if (state === "code") {
      if (char === "/" && next === "/") {
        out[index] = " "
        out[index + 1] = " "
        index += 1
        state = "line"
      } else if (char === "/" && next === "*") {
        out[index] = " "
        out[index + 1] = " "
        index += 1
        state = "block"
      } else if (char === "'") {
        state = "single"
      } else if (char === '"') {
        state = "double"
      } else if (char === "`") {
        state = "template"
      }
    } else if (state === "line") {
      if (char === "\n") state = "code"
      else out[index] = " "
    } else if (state === "block") {
      if (char === "*" && next === "/") {
        out[index] = " "
        out[index + 1] = " "
        index += 1
        state = "code"
      } else if (char !== "\n") {
        out[index] = " "
      }
    } else if (char === "\\") {
      index += 1
    } else if (state === "single" && char === "'") {
      state = "code"
    } else if (state === "double" && char === '"') {
      state = "code"
    } else if (state === "template" && char === "`") {
      state = "code"
    }
  }
  return out.join("")
}

export { maskComments }

const lineStarts = (text: string): readonly number[] => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === "\n") starts.push(index + 1)
  return starts
}

const lineAt = (starts: readonly number[], offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (starts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

interface DeclarationRule {
  readonly kind: SymbolKind
  readonly pattern: RegExp
}

const TS_RULES: readonly DeclarationRule[] = [
  {
    kind: "function",
    pattern:
      /^((?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:async[ \t]+)?function[ \t]*\*?[ \t]*)([A-Za-z_$][\w$]*)/gm,
  },
  {
    kind: "class",
    pattern:
      /^((?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?class[ \t]+)([A-Za-z_$][\w$]*)/gm,
  },
  {
    kind: "interface",
    pattern: /^((?:export[ \t]+)?(?:declare[ \t]+)?interface[ \t]+)([A-Za-z_$][\w$]*)/gm,
  },
  {
    kind: "type",
    pattern: /^((?:export[ \t]+)?(?:declare[ \t]+)?type[ \t]+)([A-Za-z_$][\w$]*)[ \t]*(?:<[^>{}]*>)?[ \t]*=/gm,
  },
  {
    kind: "enum",
    pattern: /^((?:export[ \t]+)?(?:declare[ \t]+)?(?:const[ \t]+)?enum[ \t]+)([A-Za-z_$][\w$]*)/gm,
  },
  {
    kind: "const",
    pattern: /^((?:export[ \t]+)?(?:declare[ \t]+)?(?:const|let|var)[ \t]+)(?!enum\b)([A-Za-z_$][\w$]*)/gm,
  },
]

const RUST_RULES: readonly DeclarationRule[] = [
  {
    kind: "function",
    pattern:
      /^((?:pub(?:[ \t]*\([^)]*\))?[ \t]+)?(?:async[ \t]+)?(?:unsafe[ \t]+)?(?:const[ \t]+)?fn[ \t]+)([A-Za-z_]\w*)/gm,
  },
  {
    kind: "struct",
    pattern: /^((?:pub(?:[ \t]*\([^)]*\))?[ \t]+)?struct[ \t]+)([A-Za-z_]\w*)/gm,
  },
  {
    kind: "enum",
    pattern: /^((?:pub(?:[ \t]*\([^)]*\))?[ \t]+)?enum[ \t]+)([A-Za-z_]\w*)/gm,
  },
]

const collect = (
  rules: readonly DeclarationRule[],
  masked: string,
  path: string,
  isExported: (prefix: string) => boolean,
): readonly SymbolDefinition[] => {
  const starts = lineStarts(masked)
  const found = new Map<string, SymbolDefinition>()
  for (const rule of rules) {
    rule.pattern.lastIndex = 0
    for (const match of masked.matchAll(rule.pattern)) {
      const prefix = match[1] ?? ""
      const name = match[2]
      if (!name) continue
      const line = lineAt(starts, match.index ?? 0)
      const key = `${line}:${rule.kind}:${name}`
      if (found.has(key)) continue
      found.set(key, { name, kind: rule.kind, path, line, exported: isExported(prefix) })
    }
  }
  return [...found.values()].sort((left, right) => left.line - right.line || left.name.localeCompare(right.name))
}

export const parseSymbols = (masked: string, path: string): readonly SymbolDefinition[] => {
  if (isTypeScript(path)) return collect(TS_RULES, masked, path, (prefix) => prefix.startsWith("export"))
  if (isRust(path)) return collect(RUST_RULES, masked, path, (prefix) => prefix.startsWith("pub"))
  return []
}

const TS_IMPORT = /(?:^|[\n;])[ \t]*import[ \t]+(?:type[ \t]+)?(?:[\w$*{},\s]+?[ \t]+from[ \t]+)?(["'])([^"'\n]+)\1/g

const RUST_USE = /(?:^|[\n;])[ \t]*(?:pub(?:[ \t]*\([^)]*\))?[ \t]+)?use[ \t]+([^;]+);/g

const splitTopLevel = (text: string): readonly string[] => {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === "{") depth += 1
    else if (char === "}") depth -= 1
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  const tail = text.slice(start)
  if (tail.trim() !== "") parts.push(tail)
  return parts.map((part) => part.trim()).filter((part) => part !== "")
}

const closingBrace = (text: string, open: number): number => {
  let depth = 0
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth += 1
    else if (text[index] === "}") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return text.length
}

const expandUseTree = (node: string, prefix: string, out: string[]): void => {
  const open = node.indexOf("{")
  if (open === -1) {
    const joined = `${prefix}${node}`.replace(/::+$/g, "")
    if (joined === "" || joined === "*") return
    out.push(joined.endsWith("::*") ? joined.slice(0, -3) : joined)
    return
  }
  const head = node.slice(0, open)
  const close = closingBrace(node, open)
  const inner = node.slice(open + 1, close)
  for (const part of splitTopLevel(inner)) expandUseTree(part, `${prefix}${head}`, out)
  const tail = node.slice(close + 1)
  if (tail !== "") expandUseTree(tail, `${prefix}${head}`, out)
}

/** Flattens a Rust `use` tree into one path per imported item: `crate::a::{b, c::d}` → `crate::a::b`, `crate::a::c::d`. */
export const parseUseTree = (text: string): readonly string[] => {
  const out: string[] = []
  const cleaned = text.replace(/\s+as\s+[A-Za-z_]\w*/g, "").replace(/\s+/g, "")
  expandUseTree(cleaned, "", out)
  return out
}

export const parseImports = (masked: string, path: string): ParsedImports => {
  if (isRust(path)) {
    const specifiers: string[] = []
    for (const match of masked.matchAll(RUST_USE)) specifiers.push(...parseUseTree(match[1] ?? ""))
    return { specifiers }
  }
  if (!isTypeScript(path)) return { specifiers: [] }
  const specifiers: string[] = []
  for (const match of masked.matchAll(TS_IMPORT)) {
    const specifier = match[2]
    if (specifier) specifiers.push(specifier)
  }
  return { specifiers }
}

const TS_EXPORT_LIST = /(?:^|[\n;])[ \t]*export[ \t]+(?:type[ \t]+)?\{([^}]*)\}[ \t]*(?:from[ \t]*(["'])([^"'\n]+)\2)?/g

const TS_EXPORT_STAR = /(?:^|[\n;])[ \t]*export[ \t]+(?:type[ \t]+)?\*[ \t]+from[ \t]*(["'])([^"'\n]+)\1/g

const exportNameOf = (entry: string): string | undefined => {
  const cleaned = entry.trim().replace(/^type[ \t]+/, "")
  const parts = cleaned.split(/\s+as\s+/)
  const name = parts[parts.length - 1]?.trim()
  return name && /^[A-Za-z_$][\w$]*$/.test(name) ? name : undefined
}

export const parseExports = (masked: string, path: string): ParsedExports => {
  if (!isTypeScript(path)) return { names: [], reExported: [], specifiers: [] }
  const names: string[] = []
  const reExported: string[] = []
  const specifiers: string[] = []
  for (const match of masked.matchAll(TS_EXPORT_LIST)) {
    const list = match[1] ?? ""
    const specifier = match[3]
    for (const entry of list.split(",")) {
      const name = exportNameOf(entry)
      if (!name) continue
      if (specifier) reExported.push(name)
      else names.push(name)
    }
    if (specifier) specifiers.push(specifier)
  }
  for (const match of masked.matchAll(TS_EXPORT_STAR)) {
    const specifier = match[2]
    if (specifier) specifiers.push(specifier)
  }
  return { names, reExported, specifiers }
}
