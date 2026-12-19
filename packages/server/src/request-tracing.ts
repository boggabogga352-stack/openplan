export { withoutParentSpan } from "@openplan/util/observability/tracing"

import { MACHINE_FILE_TICKET_QUERY } from "@openplan/protocol/groups/machine"
import { Clock, Context, Effect } from "effect"
import { HttpMiddleware, HttpServerRequest, HttpServerResponse, UrlParams } from "effect/http"
import { AUTH_TOKEN_QUERY } from "./middleware/authorization"

/**
 * Query parameters redacted wherever Effect logs or traces a request's URL: its defaults, plus the credentials this
 * server takes in a URL (Basic credentials for links that cannot set a header, and connect and file tickets).
 */
export const REDACTED_URL_PARAMS = [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  AUTH_TOKEN_QUERY,
  MACHINE_FILE_TICKET_QUERY,
]

/** Header used to accept and return the per-request correlation id. */
export const REQUEST_ID_HEADER = "x-request-id"

/** Requests at or above this many milliseconds are marked slow unless the caller picks another threshold. */
export const DEFAULT_SLOW_REQUEST_MS = 1_000

/** The correlation id of the request currently being handled, for handlers that attach it to their own work. */
export class CurrentRequestId extends Context.Service<CurrentRequestId, string>()(
  "@openplan/server/CurrentRequestId",
) {}

export interface RequestTracingOptions {
  /** Header carrying the correlation id in both directions. Defaults to {@link REQUEST_ID_HEADER}. */
  readonly header?: string
  /** Duration at or above which a request is flagged slow. Defaults to {@link DEFAULT_SLOW_REQUEST_MS}. */
  readonly slowThresholdMs?: number
  /** Generates an id when the inbound request does not carry a valid one. Defaults to a UUID. */
  readonly generate?: () => string
}

const VALID_REQUEST_ID = /^[\x21-\x7e]{1,256}$/

function correlationId(value: string | undefined, generate: () => string) {
  const candidate = value?.trim()
  return candidate !== undefined && VALID_REQUEST_ID.test(candidate) ? candidate : generate()
}

function millis(from: bigint, to: bigint) {
  return Math.max(0, Number(to - from) / 1_000_000)
}

/** What {@link requestTracing} records on the active server span. Exported so callers can format logs consistently. */
export interface RequestSpanAttributes {
  readonly "http.request.id": string
  readonly "http.request.duration_ms": number
  readonly "http.request.queue_ms": number
  readonly "http.request.handler_ms": number
  readonly "http.request.serialize_ms": number
  readonly "http.request.slow": boolean
  readonly "http.request.slow_threshold_ms": number
}

/**
 * Middleware that completes the span Effect already opens for a request (`HttpMiddleware.tracer` via `HttpEffect`)
 * with method, status, the correlation id and an additive duration breakdown, and echoes the id back in a header.
 * It only annotates the current span and returns a new response, so handlers observe no behavioral change.
 */
export const requestTracing = (options: RequestTracingOptions = {}) => {
  const header = (options.header ?? REQUEST_ID_HEADER).toLowerCase()
  const slowThresholdMs = Math.max(0, options.slowThresholdMs ?? DEFAULT_SLOW_REQUEST_MS)
  const generate = options.generate ?? (() => globalThis.crypto.randomUUID())

  return HttpMiddleware.make((app) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const id = correlationId(request.headers[header], generate)
      const clock = yield* Clock.Clock
      const received = clock.monotonicTimeNanosUnsafe()
      let handlerStarted = received
      let handlerFinished = received
      let finished = received

      const handler = Effect.suspend(() => {
        handlerStarted = clock.monotonicTimeNanosUnsafe()
        return app
      }).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            handlerFinished = clock.monotonicTimeNanosUnsafe()
          }),
        ),
      )

      const respond = Effect.map(handler, (response) => {
        const traced = HttpServerResponse.setHeader(response, header, id)
        finished = clock.monotonicTimeNanosUnsafe()
        return traced
      })

      return yield* respond.pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (exit._tag === "Failure") finished = clock.monotonicTimeNanosUnsafe()
            const duration = millis(received, finished)
            const queue = millis(received, handlerStarted)
            const handlerDuration = millis(handlerStarted, handlerFinished)
            const attributes: RequestSpanAttributes = {
              "http.request.id": id,
              "http.request.duration_ms": duration,
              "http.request.queue_ms": queue,
              "http.request.handler_ms": handlerDuration,
              "http.request.serialize_ms": Math.max(0, duration - queue - handlerDuration),
              "http.request.slow": duration >= slowThresholdMs,
              "http.request.slow_threshold_ms": slowThresholdMs,
            }
            return Effect.annotateCurrentSpan({
              ...attributes,
              "http.request.method": request.method,
              ...(exit._tag === "Success" ? { "http.response.status_code": exit.value.status } : {}),
            })
          }),
        ),
        Effect.provideService(CurrentRequestId, id),
      )
    }),
  )
}
