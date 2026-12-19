/** How much a finding should hold up a change. `blocker` means do not ship without addressing it. */
export type Severity = "blocker" | "warning" | "nit"

/** The stable identifier of a review rule. Findings never carry an id outside this union. */
export type RuleId =
  | "debug-flag"
  | "debug-print"
  | "destructive-shell"
  | "empty-catch"
  | "explicit-any"
  | "large-deletion"
  | "secret-literal"
  | "test-deleted"
  | "test-skip"
  | "todo-comment"
  | "ts-ignore"
  | "unbounded-loop"
  | "unguarded-recursion"

/** What happened to a file across the diff. */
export type FileStatus = "added" | "deleted" | "modified" | "renamed"

/** One line inside a hunk, with the file line numbers it occupies. */
export interface DiffLine {
  readonly kind: "add" | "remove" | "context"
  /** Line content with the diff marker removed. */
  readonly text: string
  /** New-file line for an addition or context line, old-file line for a removal. */
  readonly line: number
  readonly oldLine?: number
  readonly newLine?: number
}

/** A contiguous changed region. `section` is the text after the closing `@@`, often the enclosing symbol. */
export interface Hunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly section: string
  readonly lines: readonly DiffLine[]
}

/** One file in the diff, including header-only entries such as renames and mode changes. */
export interface FileDiff {
  readonly file: string
  readonly oldFile?: string
  readonly status: FileStatus
  readonly binary: boolean
  readonly hunks: readonly Hunk[]
  readonly additions: number
  readonly deletions: number
}

/** Why a diff could not be parsed. Every case is recoverable: the caller gets a value, not an exception. */
export type DiffErrorReason = "bad-hunk-header" | "empty" | "hunk-length" | "no-file-headers" | "unexpected-line"

/** A typed parse failure. `line` is 1-based in the diff text when the failure is tied to one. */
export interface DiffError {
  readonly _tag: "DiffError"
  readonly reason: DiffErrorReason
  readonly message: string
  readonly line?: number
}

export type ParseResult =
  | { readonly ok: true; readonly files: readonly FileDiff[] }
  | { readonly ok: false; readonly error: DiffError }

/** One rule violation. `line` is in the new file, except for findings on removed lines which carry `side: "old"`. */
export interface Finding {
  readonly rule: RuleId
  readonly severity: Severity
  readonly file: string
  readonly line: number
  readonly message: string
  readonly snippet?: string
  readonly side?: "new" | "old"
}

/** Aggregate counts plus the 0..100 confidence score. */
export interface Summary {
  readonly score: number
  readonly blockers: number
  readonly warnings: number
  readonly nits: number
  readonly files: number
  readonly additions: number
  readonly deletions: number
}

export type ReviewResult =
  | {
      readonly ok: true
      readonly files: readonly FileDiff[]
      readonly findings: readonly Finding[]
      readonly summary: Summary
    }
  | { readonly ok: false; readonly error: DiffError }
