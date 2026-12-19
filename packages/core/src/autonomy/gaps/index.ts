/**
 * Test-gap analysis for autonomous work.
 *
 * Before an agent claims a change is done, it should know which exported symbols no test even mentions. `analyse`
 * produces that view without a model: it parses exports with regexes, follows re-export and import chains inside the
 * supplied sources, and marks a symbol tested when its name appears as a whole word in a test file.
 *
 * ```ts
 * const analysis = analyse([{ path: "src/math.ts", text }], [{ path: "test/math.test.ts", text: tests }])
 * analysis.files[0]?.symbols[0]?.coverageHint // what to test next
 * analysis.report().summary.ratio            // 0..1
 * ```
 *
 * Ignored: barrels (`index.*` with no exports of its own), `.d.ts`, `*.test.*`, `*.spec.*`, generated files, and
 * exported names starting with `_`.
 */
export { analyse, report } from "./analyse.js"
export { isBarrel, isDeclarationFile, isGeneratedFile, isIgnoredSymbol, isReportable, isTestFile } from "./rules.js"
export { SymbolKinds } from "./types.js"
export type {
  Analysis,
  FileCoverage,
  Finding,
  GapReport,
  GapSummary,
  SourceFile,
  SymbolCoverage,
  SymbolKind,
} from "./types.js"