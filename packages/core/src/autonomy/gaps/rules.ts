/**
 * What the analyser refuses to report on. These files can still take part in import resolution, so a test that imports
 * a symbol through a barrel is still counted; they just never produce findings of their own.
 */

const TEST_FILE = /\.(?:test|spec)\.[^.\/]+$/
const DECLARATION_FILE = /\.d\.[cm]?ts$/
const INDEX_FILE = /(?:^|\/)index\.[cm]?[jt]sx?$/
const GENERATED_SEGMENT = /(?:^|\/)(?:__generated__|generated)(?:\/|$)/
const GENERATED_FILE = /\.(?:generated|gen)\.[^.\/]+$/
const GENERATED_MARKER = /(?:@generated\b|\bDO NOT EDIT\b)/i

export const isTestFile = (path: string): boolean => TEST_FILE.test(path)

export const isDeclarationFile = (path: string): boolean => DECLARATION_FILE.test(path)

/** Generated files are recognised by path convention or a marker near the top of the text. */
export const isGeneratedFile = (path: string, text: string): boolean => {
  if (GENERATED_SEGMENT.test(path) || GENERATED_FILE.test(path)) return true
  return GENERATED_MARKER.test(text.slice(0, 2048))
}

/** A barrel is an `index.*` file that declares no exports of its own, only re-exports. */
export const isBarrel = (path: string, exportedCount: number): boolean => INDEX_FILE.test(path) && exportedCount === 0

export const isIgnoredSymbol = (name: string): boolean => name.startsWith("_") || name === "default"

/** True when the file should produce its own findings. */
export const isReportable = (path: string, text: string, exportedCount: number): boolean => {
  if (isTestFile(path) || isDeclarationFile(path) || isGeneratedFile(path, text)) return false
  return !isBarrel(path, exportedCount)
}