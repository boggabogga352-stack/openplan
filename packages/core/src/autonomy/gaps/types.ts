/** Kinds of top-level declarations the analyser recognises. */
export const SymbolKinds = ["function", "class", "interface", "type", "enum", "namespace", "const", "let", "var"] as const

export type SymbolKind = (typeof SymbolKinds)[number]

/** A source file handed to the analyser. `path` is project-relative and `text` is its full contents. */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

/** Coverage verdict for one exported symbol. */
export interface SymbolCoverage {
  readonly name: string
  readonly kind: SymbolKind
  /** True when at least one test refers to the symbol, directly or through a re-export/import chain. */
  readonly tested: boolean
  /** Test files that refer to the symbol, sorted and de-duplicated. */
  readonly testFiles: readonly string[]
  /** Human-readable next step for the agent that is about to claim the work is done. */
  readonly coverageHint: string
}

/** Coverage verdict for one source file. */
export interface FileCoverage {
  readonly path: string
  /** Exported symbols declared by the file, sorted by name. Barrels and generated files are never reported. */
  readonly symbols: readonly SymbolCoverage[]
  /** Every test file that references at least one symbol of the file. */
  readonly testFiles: readonly string[]
}

/** One reportable symbol position with its verdict. */
export interface Finding {
  readonly path: string
  readonly symbol: string
  readonly kind: SymbolKind
  readonly tested: boolean
}

/** Aggregate numbers over every reportable export. */
export interface GapSummary {
  readonly files: number
  /** Source files whose exported symbols are not referenced by any test. */
  readonly filesWithZeroTests: readonly string[]
  readonly exportedSymbols: number
  readonly testedSymbols: number
  readonly untestedSymbols: number
  /** `testedSymbols / exportedSymbols`, rounded to four decimals; `0` when there are no exports. */
  readonly ratio: number
  /** The untested findings, in report order. */
  readonly gaps: readonly Finding[]
}

export interface GapReport {
  /** Every reportable export, sorted by path then symbol. */
  readonly findings: readonly Finding[]
  readonly summary: GapSummary
}

export interface Analysis {
  /** Per-file coverage, sorted by path. */
  readonly files: readonly FileCoverage[]
  /** Test paths that were analysed, sorted. */
  readonly tests: readonly string[]
  report(): GapReport
}