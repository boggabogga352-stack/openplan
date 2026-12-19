import { backoff, BASE_DELAY_MS, MAX_DELAY_MS } from "./backoff.js"
import type { Class, Classification } from "./taxonomy.js"

export type Action =
  | "retry"
  | "retry-with-shorter-input"
  | "request-permission"
  | "fix-input"
  | "replan"
  | "escalate"
  | "give-up"

export interface Decision {
  readonly action: Action
  /** The failing attempt this decision addresses. */
  readonly attempt: number
  /** How long to wait before acting, 0 when the action is not an automatic retry. */
  readonly backoffMs: number
  /** What the agent should do next, in plain language. Never empty. */
  readonly guidance: string
  readonly class: Class
  readonly matched: string
}

export interface Context {
  /** Next attempt override; defaults to the classification's attempt. */
  readonly attempt?: number
  /** Attempts allowed before a retry family escalates. Defaults to 5. */
  readonly maxAttempts?: number
  /** Jitter source in `[0, 1)`, injected for determinism. */
  readonly random?: () => number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  /** Set when a previous decision was `escalate`; a repeat terminal decision becomes `give-up`. */
  readonly escalated?: boolean
  /** Optional character/token budget to mention when asking for a shorter input. */
  readonly inputLimit?: number
}

/** Retries a transient failure may make before the planner escalates instead of looping. */
export const DEFAULT_MAX_ATTEMPTS = 5

/** Absolute attempt ceiling; a caller cannot configure its way past this. */
export const HARD_ATTEMPT_CEILING = 12

/** Unknown failures get at most this many attempts, then escalate. */
export const UNKNOWN_RETRY_LIMIT = 2

/** Attempts allowed when shrinking an oversized input. */
export const SHRINK_RETRY_LIMIT = 3

/** Attempts allowed for repairs that need a new plan (not-found, conflict). */
export const REPLAN_LIMIT = 3

const clampAttempts = (value: number | undefined, fallback: number) => {
  const numeric = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value)
  return Math.min(HARD_ATTEMPT_CEILING, Math.max(1, numeric))
}

const subject = (classification: Classification) =>
  classification.toolName === undefined ? "The operation" : `"${classification.toolName}"`

const reason = (classification: Classification) => `${classification.class}/${classification.matched}`

/**
 * Turn one classification into a concrete next step. Deterministic apart from the injected jitter
 * source: retry families back off exponentially and escalate at their attempt ceiling, while
 * permission and resource-exhaustion failures are never retried automatically.
 */
export function decide(classification: Classification, context: Context = {}): Decision {
  const attempt = clampAttempts(context.attempt ?? classification.attempt, 1)
  const maxAttempts = clampAttempts(context.maxAttempts, DEFAULT_MAX_ATTEMPTS)
  const baseDelayMs = context.baseDelayMs ?? BASE_DELAY_MS
  const maxDelayMs = context.maxDelayMs ?? MAX_DELAY_MS
  const who = subject(classification)
  const why = reason(classification)
  const delay = (at: number) =>
    backoff({ attempt: at, baseDelayMs, maxDelayMs, ...(context.random === undefined ? {} : { random: context.random }) })

  const terminal = (guidance: (action: Action) => string): Decision => {
    const action: Action = context.escalated === true ? "give-up" : "escalate"
    return { action, attempt, backoffMs: 0, guidance: guidance(action), class: classification.class, matched: classification.matched }
  }

  const escalateGuidance = (action: Action) =>
    action === "give-up"
      ? `Give up on ${who} after ${attempt} attempt(s) (${why}) and a prior escalation. Report the failure and switch tasks rather than retrying again.`
      : `${who} still fails after ${attempt} attempt(s) (${why}). Stop retrying and hand off to a human with the failure text, the attempts made, and the inputs used.`

  if (classification.class === "permission")
    return {
      action: "request-permission",
      attempt,
      backoffMs: 0,
      guidance: `${who} needs authorization (${why}). Do not retry the same call or shorten the input; ask the user or operator to grant the missing permission or consent, or switch to an operation they already allow.`,
      class: classification.class,
      matched: classification.matched,
    }

  if (classification.class === "exhausted")
    return terminal((action) =>
      action === "give-up"
        ? `Give up on ${who}: resources stay exhausted (${why}). Report what ran out and stop instead of asking for another attempt.`
        : `${who} ran out of resources (${why}). Do not retry; reduce the scope or payload, release the resource, or ask the operator for more capacity before continuing.`,
    )

  if (classification.class === "invalid-input" && classification.matched === "oversized-input") {
    const limit = Math.min(maxAttempts, SHRINK_RETRY_LIMIT)
    if (attempt >= limit) return terminal(escalateGuidance)
    const bound = context.inputLimit === undefined ? "" : ` to about ${context.inputLimit} characters`
    const wait = delay(attempt)
    return {
      action: "retry-with-shorter-input",
      attempt,
      backoffMs: wait,
      guidance: `${who} rejected an oversized input (${why}). Trim the argument, file, or context${bound}, keep only what the task needs, and retry as attempt ${attempt + 1} of ${limit} after ${wait}ms.`,
      class: classification.class,
      matched: classification.matched,
    }
  }

  if (classification.class === "invalid-input") {
    if (attempt >= maxAttempts) return terminal(escalateGuidance)
    return {
      action: "fix-input",
      attempt,
      backoffMs: 0,
      guidance: `${who} rejected the request as invalid (${why}). Inspect the arguments against the tool's schema and preconditions, correct them, then reissue the call instead of resending the same input.`,
      class: classification.class,
      matched: classification.matched,
    }
  }

  if (classification.class === "not-found" || classification.class === "conflict") {
    if (attempt >= Math.min(maxAttempts, REPLAN_LIMIT)) return terminal(escalateGuidance)
    return {
      action: "replan",
      attempt,
      backoffMs: 0,
      guidance:
        classification.class === "not-found"
          ? `${who} could not find the target (${why}). Re-read the directory or index to confirm the real path or name, then choose a different target or approach rather than repeating the same lookup.`
          : `${who} hit a conflict with current state (${why}). Re-read the file or resource, rebuild the change against what is there now, and retry only if the conflict is gone.`,
      class: classification.class,
      matched: classification.matched,
    }
  }

  if (classification.class === "transient") {
    if (attempt >= maxAttempts) return terminal(escalateGuidance)
    const wait = delay(attempt)
    return {
      action: "retry",
      attempt,
      backoffMs: wait,
      guidance: `${who} failed transiently (${why}). Retry as attempt ${attempt + 1} of ${maxAttempts} after ${wait}ms; if the same failure repeats, escalate instead of looping.`,
      class: classification.class,
      matched: classification.matched,
    }
  }

  const limit = Math.min(maxAttempts, UNKNOWN_RETRY_LIMIT)
  if (attempt >= limit) return terminal(escalateGuidance)
  const wait = delay(attempt)
  return {
    action: "retry",
    attempt,
    backoffMs: wait,
    guidance: `${who} failed for an unrecognized reason (${why}). Retry once as attempt ${attempt + 1} of ${limit} after ${wait}ms to rule out a fluke, then stop and diagnose the failure manually if it repeats.`,
    class: classification.class,
    matched: classification.matched,
  }
}