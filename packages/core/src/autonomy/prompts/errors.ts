export type PromptErrorReason =
  | "invalid-id"
  | "invalid-version"
  | "invalid-template"
  | "invalid-variable-name"
  | "duplicate-variable"
  | "duplicate-version"
  | "unknown-placeholder"
  | "unused-variable"
  | "unknown-prompt"
  | "unknown-version"
  | "missing-variables"
  | "unknown-variables"
  | "invalid-variable-value"
  | "invalid-metric"
  | "invalid-mode"
  | "invalid-tag"

/**
 * One error type for every registry rejection. `variables` names the offending placeholders or arguments so callers can
 * react without parsing the message.
 */
export class PromptError extends Error {
  readonly _tag = "PromptError"
  readonly reason: PromptErrorReason
  readonly variables: readonly string[]

  constructor(reason: PromptErrorReason, message: string, variables: readonly string[] = []) {
    super(message)
    this.name = "PromptError"
    this.reason = reason
    this.variables = variables
  }
}