/** A source file handed to the indexer. `path` is project-relative and `text` is its full contents. */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

/** Declaration kinds the regex indexer understands. */
export const SymbolKinds = ["function", "class", "interface", "type", "const", "struct", "enum"] as const

export type SymbolKind = (typeof SymbolKinds)[number]

/** One top-level declaration found in a file. `line` is 1-based. */
export interface SymbolDefinition {
  readonly name: string
  readonly kind: SymbolKind
  readonly path: string
  readonly line: number
  readonly exported: boolean
}

/** `dependencies` follows outgoing imports; `dependents` follows incoming imports. */
export type Direction = "dependencies" | "dependents"

export interface TransitiveOptions {
  readonly direction: Direction
  /** Maximum edges from the start node. Defaults to unlimited. */
  readonly maxDepth?: number
}

export interface TransitiveNode {
  readonly path: string
  /** Shortest import distance from the start node; a direct edge has depth 1. */
  readonly depth: number
}

export interface ImpactOptions {
  readonly maxDepth?: number
  /** Maximum ranked paths returned. Defaults to 25. */
  readonly limit?: number
}

export interface ImpactNode {
  readonly path: string
  /** Shortest import distance from the nearest source path. */
  readonly distance: number
}

export type PathMap<T> = Readonly<Record<string, T>>

export interface Graph {
  /** Indexed paths, sorted. Unknown paths never appear in a map and every query on one returns empty. */
  readonly files: readonly string[]
  readonly symbolsByFile: PathMap<readonly SymbolDefinition[]>
  /** Resolved in-project imports, sorted and de-duplicated. */
  readonly importsByFile: PathMap<readonly string[]>
  /** Names the file exports, sorted and de-duplicated. */
  readonly exportedByFile: PathMap<readonly string[]>
  /** Raw import specifiers before resolution, sorted and de-duplicated. */
  readonly specifiersByFile: PathMap<readonly string[]>
  /** Specifiers that do not resolve to an indexed file: external packages, aliases, missing files. */
  readonly unresolvedByFile: PathMap<readonly string[]>
  dependents(path: string): readonly string[]
  dependencies(path: string): readonly string[]
  transitive(path: string, options: TransitiveOptions): readonly TransitiveNode[]
  symbols(name: string): readonly SymbolDefinition[]
  /** Reverse closure over imports, nearest first, capped by `limit` (default 25). */
  impact(paths: readonly string[], options?: ImpactOptions): readonly ImpactNode[]
  /** Strongly connected components of two or more files, members and components sorted. */
  cycles(): readonly (readonly string[])[]
}

export const DEFAULT_IMPACT_LIMIT = 25
