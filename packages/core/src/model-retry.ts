export * as ModelRetry from "./model-retry.js"

import { AIError } from "@openplan/ai/effect"
import { Clock, Duration, Effect, Pull, Schedule } from "effect"

interface Input {
  readonly cause: AIError
  readonly retry: boolean
}

/** Why a retry was scheduled, or the kind of failure that made one terminal. */
export type Reason =
  | "retry-after"
  | "unreachable"
  | "rate-limit"
  | "provider"
  | "timeout"
  | "network"
  | "certificate"
  | "authentication"
  | "invalid-request"
  | "context-overflow"
  | "payload-too-large"
  | "media-limit"
  | "invalid-reasoning"
  | "content-filter"
  | "invalid-output"
  | "unsupported"
  | "configuration"
  | "quota-exceeded"
  | "incomplete"
  | "job-incomplete"
  | "unknown"

/** What the retry policy concluded about a failure, independent of whether the caller allows repeating the call. */
export interface Classification {
  readonly retryable: boolean
  readonly reason: Reason
}

/** The policy's answer for one failure. `retry` false is terminal; `delay` is what to wait before the next attempt. */
export interface Decision {
  readonly retry: boolean
  readonly attempt: number
  readonly delay: number
  readonly reason: Reason
}

/** Bound provider-requested delays so a hostile or buggy retry-after cannot stall a call for hours. */
export const RETRY_AFTER_MAX = Duration.toMillis("15 minutes")

/**
 * The longest one operation may spend retrying, including waits. Larger than a single maximum provider hint so that
 * hint is honoured after a slow attempt, but small enough that repeated hints cannot stall a call indefinitely.
 */
export const RETRY_BUDGET = Duration.minutes(20)

/** Retries the general schedule may schedule before it gives up. */
export const MAX_RETRIES = 10

const retryAfter = (error: AIError) =>
  error.retryAfterMs === undefined ? undefined : Math.min(error.retryAfterMs, RETRY_AFTER_MAX)

// This machine has no network path to the provider: the host name didn't resolve, or there is no route or interface.
// While that lasts every attempt fails before reaching the provider, and the outage behind it (a router restart, a
// dropped VPN, a laptop between networks) usually outlasts the general allowance, so these retry on their own budget:
// exponential from 2s capped at 30s per gap, for up to an hour after the first one. A refused connection is left out:
// something answered, so it is the server's state.
const UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"])
export const UNREACHABLE_WINDOW = Duration.hours(1)
const UNREACHABLE_GAP_MAX = 30_000

/** Whether the failure says this machine has no network path to the provider's host. */
export const isUnreachable = (error: AIError) =>
  error.reason._tag === "Network" && error.reason.code !== undefined && UNREACHABLE_CODES.has(error.reason.code)

// A certificate failure is permanent until the trust store changes, so another attempt cannot fix it.
const CERTIFICATE_FAILURE =
  /(?:ERR_CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|CERT_REVOKED|HOSTNAME_MISMATCH|UNKNOWN_CA|certificate verify failed|self[ -]signed certificate)/i

/** Whether the failure is certificate validation that another attempt cannot fix. */
export const isCertificateFailure = (reason: AIError["reason"]) =>
  reason._tag === "Network" && CERTIFICATE_FAILURE.test(`${reason.code ?? ""} ${reason.message}`)

// Failures that resending the same request cannot fix: credentials, the request itself, or a configuration problem.
// Recorded explicitly so a retry is a decision, not an accident of which error class happened to be constructed.
const TERMINAL: Partial<Record<AIError["reason"]["_tag"], Reason>> = {
  Authentication: "authentication",
  InvalidRequest: "invalid-request",
  ContextOverflow: "context-overflow",
  PayloadTooLarge: "payload-too-large",
  MediaLimit: "media-limit",
  InvalidReasoning: "invalid-reasoning",
  ContentFilter: "content-filter",
  InvalidOutput: "invalid-output",
  Unsupported: "unsupported",
  ProviderConfiguration: "configuration",
  QuotaExceeded: "quota-exceeded",
  Incomplete: "incomplete",
  JobIncomplete: "job-incomplete",
}

const TRANSIENT: Partial<Record<AIError["reason"]["_tag"], Reason>> = {
  RateLimit: "rate-limit",
  Provider: "provider",
  Timeout: "timeout",
  Network: "network",
}

/**
 * Classify a failure as retryable provider/transport trouble or as a terminal error resending cannot fix. Certificate
 * validation and the terminal tags win over `isRetryable`, whose provider header override must not resurrect them.
 */
export const classify = (error: AIError): Classification => {
  if (isCertificateFailure(error.reason)) return { retryable: false, reason: "certificate" }
  const terminal = TERMINAL[error.reason._tag]
  if (terminal !== undefined) return { retryable: false, reason: terminal }
  return { retryable: error.isRetryable, reason: TRANSIENT[error.reason._tag] ?? "unknown" }
}

// Exponential from 2s capped at 10s per gap, for 10 retries: 2, 4, 8, then 10 × 7, about 84s of
// waiting when every attempt fails (67–101s with jitter). `min` takes the faster schedule, so the
// cap applies per gap; `max` with `recurs` bounds the count.
const schedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("10 seconds")]),
  Schedule.recurs(MAX_RETRIES),
]).pipe(Schedule.jittered)

const unreachableSchedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced(Duration.millis(UNREACHABLE_GAP_MAX))]),
  Schedule.during(UNREACHABLE_WINDOW),
]).pipe(
  Schedule.jittered,
  Schedule.setInputType<Input>(),
  // Jitter scales the capped gap by up to 1.2, so cap it again after.
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.millis(Math.min(Math.ceil(Duration.toMillis(duration)), UNREACHABLE_GAP_MAX))),
  ),
)

// A timed-out attempt already waited minutes before failing, so the general allowance would let a
// dead provider hold a call for most of an hour. Cap those attempts well below it.
const MAX_TIMEOUT_RETRIES = 3

export const policy = Effect.gen(function* () {
  const step = yield* Schedule.toStep(schedule)
  const unreachable = yield* Schedule.toStep(unreachableSchedule)
  const started = yield* Clock.currentTimeMillis
  let attempt = 1
  let timeouts = 0
  return (input: Input): Effect.Effect<Decision | undefined> =>
    Effect.gen(function* () {
      const classification = classify(input.cause)
      const unreachableFailure = isUnreachable(input.cause)
      const retryable = input.retry && classification.retryable
      // Terminal failures never touch the schedule, so they cannot spend an allowance a transient failure needs. The
      // attempt is still numbered because provider hooks recover a 401 by taking over the next attempt.
      if (!retryable)
        return {
          retry: false as const,
          attempt: ++attempt,
          delay: 0,
          reason: unreachableFailure ? "unreachable" : classification.reason,
        }
      const now = yield* Clock.currentTimeMillis
      // Unreachable failures don't spend the general allowance, so a flaky link that also drops streams keeps it.
      const next = yield* (unreachableFailure ? unreachable : step)(now, input).pipe(
        Pull.catchDone(() => Effect.succeed(undefined)),
      )
      if (!next) return undefined
      const [, duration] = next
      const hint = retryAfter(input.cause)
      const delay = Math.ceil(
        Duration.toMillis(hint === undefined ? duration : Duration.max(duration, Duration.millis(hint))),
      )
      // Bound the whole operation, hints included, so a provider that keeps asking for more time cannot run forever.
      // An unreachable host has its own hour-long budget; the general one would cut that outage recovery short.
      if (!unreachableFailure && now - started + delay > Duration.toMillis(RETRY_BUDGET)) return undefined
      attempt++
      if (input.cause.reason._tag === "Timeout") timeouts++
      const retry = input.cause.reason._tag !== "Timeout" || timeouts <= MAX_TIMEOUT_RETRIES
      return {
        retry,
        attempt,
        delay: retry ? delay : 0,
        reason:
          retry && hint !== undefined ? "retry-after" : unreachableFailure ? "unreachable" : classification.reason,
      }
    })
})

/** Retry a buffered model call from scratch; failed attempts never contribute to its returned output. */
export const retry = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: result.failure.isRetryable })
      if (!decision?.retry) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })

// One-shot generations (stateless text, images, decisions) can be billed per attempt, so they retry only failures
// the provider never ran, a few times, with the same backoff and retry-after handling.
const ONE_SHOT_RETRIES = 3
// Only codes that fail before a connection exists: a dropped interface or route can also fail a response already being read.
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])

const notRun = (error: AIError) => {
  if (error.reason._tag === "ContentFilter") return false
  if (error.reason.http !== undefined && error.reason.http.status >= 400) {
    const hint = error.reason.http.headers["x-should-retry"]
    if (hint === "true" || hint === "false") return hint === "true"
  }
  const reason = error.reason
  if (reason._tag === "RateLimit") return true
  if (reason._tag === "Provider") return reason.http?.status === 503 || reason.http?.status === 529
  if (reason._tag === "Network")
    return reason.delivery === "not-sent" || (reason.code !== undefined && NOT_SENT_CODES.has(reason.code))
  return false
}

/** Retry a one-shot call only when the provider clearly didn't run it: rate limits, overload, unreachable hosts. */
export const retryOneShot = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy
    let retries = 0
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: notRun(result.failure) })
      if (!decision?.retry || retries++ >= ONE_SHOT_RETRIES) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })
