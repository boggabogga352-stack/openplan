export type JournalErrorReason =
  | "invalid-event"
  | "unknown-type"
  | "invalid-task"
  | "invalid-at"
  | "invalid-data"
  | "missing-owner"
  | "missing-text"
  | "unexpected-field"
  | "duplicate-seq"
  | "invalid-snapshot"
  | "misplaced-snapshot"
  | "invalid-state"
  | "invalid-json"
  | "invalid-compaction"

export class JournalError extends Error {
  readonly _tag = "JournalError"
  readonly reason: JournalErrorReason

  constructor(reason: JournalErrorReason, message: string) {
    super(message)
    this.name = "JournalError"
    this.reason = reason
  }
}

export class JournalEncodingError extends Error {
  readonly _tag = "JournalEncodingError"
  readonly path: string

  constructor(path: string, detail: string) {
    super(`Cannot encode ${path} as canonical JSON: ${detail}`)
    this.name = "JournalEncodingError"
    this.path = path
  }
}
