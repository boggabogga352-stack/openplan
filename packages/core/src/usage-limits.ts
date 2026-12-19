export * as UsageLimits from "./usage-limits.js"

import { Model } from "@openplan/schema/model"
import { Money } from "@openplan/schema/money"
import { Provider } from "@openplan/schema/provider"
import { UsageLimits } from "@openplan/schema/usage-limits"
import { makeLocationNode } from "@openplan/util/effect/app-node"
import { httpClient } from "@openplan/util/effect/app-node-platform"
import { Context, Clock, Duration, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ConsoleAccess } from "./console-access.js"
import type { Credential } from "./credential.js"
import { Integration } from "./integration.js"
import { ProviderRefresh } from "./plugin/provider/refresh.js"

export const Info = UsageLimits.Info
export type Info = UsageLimits.Info

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("UsageLimits.UnavailableError", {
  message: Schema.String,
}) {}

export interface Interface {
  /** The usage limits of the OpenPlan Console workspace this location is signed in to, if it is. */
  readonly get: () => Effect.Effect<Info | undefined, UnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/UsageLimits") {}

/** What one key has used of its allowance, and when the window next frees a slot. */
export interface Usage {
  readonly limit: number
  readonly windowMs: number
  /** Uses counted in the window now. */
  readonly used: number
  /** Uses still allowed before the limit. */
  readonly remaining: number
  /** Monotonic millisecond at which the oldest counted use leaves the window, freeing a slot; the current time when nothing is used. */
  readonly resetAt: number
  /** Milliseconds until `resetAt`; 0 when nothing is used. */
  readonly resetInMs: number
}

/** A use refused because its key already spent the window's allowance. The use was not counted. */
export class LimitExceeded extends Schema.TaggedError<LimitExceeded>()("UsageLimits.LimitExceeded", {
  key: Schema.String,
  limit: Schema.Int,
  used: Schema.Int,
  /** Milliseconds until the oldest counted use leaves the window and the refused use would fit. */
  retryAfterMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

export interface LimiterOptions {
  /** Uses allowed in any window. */
  readonly limit: number
  /** Length of the sliding window in milliseconds. */
  readonly windowMs: number
}

export interface Limiter {
  /**
   * Counts one use of `key`. A use over the allowance is refused without being counted, failing with
   * `LimitExceeded` whose `retryAfterMs` says when it would fit.
   */
  readonly acquire: (key: string) => Effect.Effect<Usage, LimitExceeded>
  /** What `key` has used and when a slot frees, without counting a use. */
  readonly status: (key: string) => Effect.Effect<Usage>
  /** Forgets every use of `key`. */
  readonly reset: (key: string) => Effect.Effect<void>
}

const NANOS_PER_MILLI = 1_000_000n
const SWEEP_EVERY = 1_024
const EXPIRED: ReadonlyArray<bigint> = []

/**
 * A sliding-window usage limiter: each key may make `limit` uses in any `windowMs` span, so a burst cannot straddle a
 * fixed reset boundary. Uses are tracked on the monotonic clock, whose delays cannot be shortened by a wall-clock
 * adjustment, so expiring usage is never early or late.
 */
export function makeLimiter(options: LimiterOptions): Limiter {
  const limit = Math.max(0, Math.floor(options.limit))
  const windowMs = Math.max(1, Math.floor(options.windowMs))
  const windowNanos = BigInt(windowMs) * NANOS_PER_MILLI
  // Each key's counted uses, oldest first. Appends keep this ordered because the clock is monotonic, so the head is the
  // next use to expire and its expiry is when a slot frees.
  const buckets = new Map<string, Array<bigint>>()
  let acquisitions = 0

  const toMillis = (nanos: bigint) => Number(nanos / NANOS_PER_MILLI)
  const toMillisCeil = (nanos: bigint) => Number((nanos + NANOS_PER_MILLI - 1n) / NANOS_PER_MILLI)

  const expire = (times: Array<bigint>, at: bigint) => {
    let count = 0
    while (count < times.length && at - times[count] >= windowNanos) count++
    if (count > 0) times.splice(0, count)
  }

  const snapshot = (at: bigint, times: ReadonlyArray<bigint>): Usage => {
    if (times.length === 0) {
      return {
        limit,
        windowMs,
        used: 0,
        remaining: limit,
        resetAt: toMillis(at),
        resetInMs: 0,
      }
    }
    const resetsAt = times[0] + windowNanos
    return {
      limit,
      windowMs,
      used: times.length,
      remaining: Math.max(0, limit - times.length),
      resetAt: toMillis(resetsAt),
      resetInMs: toMillisCeil(resetsAt - at),
    }
  }

  // Drop keys whose uses all aged out so a long-lived process does not accumulate one entry per key ever seen.
  const sweep = (at: bigint) => {
    for (const [key, times] of buckets) {
      expire(times, at)
      if (times.length === 0) buckets.delete(key)
    }
  }

  const acquire = Effect.fn("UsageLimits.acquire")(function* (key: string) {
    const at = yield* Clock.monotonicTimeNanos
    if (limit === 0) return yield* Effect.fail(new LimitExceeded({ key, limit, used: 0, retryAfterMs: 0 }))
    if (++acquisitions % SWEEP_EVERY === 0) sweep(at)
    let times = buckets.get(key)
    if (times === undefined) {
      times = []
      buckets.set(key, times)
    } else {
      expire(times, at)
    }
    if (times.length >= limit) {
      // The oldest counted use is when the next slot frees.
      const retryAfterMs = toMillisCeil(times[0] + windowNanos - at)
      return yield* Effect.fail(new LimitExceeded({ key, limit, used: times.length, retryAfterMs }))
    }
    times.push(at)
    return snapshot(at, times)
  })

  const status = Effect.fn("UsageLimits.status")(function* (key: string) {
    const at = yield* Clock.monotonicTimeNanos
    const times = buckets.get(key)
    if (times === undefined) return snapshot(at, EXPIRED)
    expire(times, at)
    if (times.length === 0) {
      buckets.delete(key)
      return snapshot(at, EXPIRED)
    }
    return snapshot(at, times)
  })

  const reset = (key: string) =>
    Effect.sync(() => {
      buckets.delete(key)
    })

  return { acquire, status, reset }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const http = yield* HttpClient.HttpClient
    const refreshes = yield* ProviderRefresh.Service
    // A Console config fetched before the workspace subscribed to Go still lacks its provider, so the first read that
    // reports Go asks the provider plugin to reload. A one-use-per-minute window per workspace keeps checkout polling,
    // which reads this every few seconds, from re-fetching while Console still lags behind the purchase.
    const announced = makeLimiter({ limit: 1, windowMs: Duration.toMillis(Duration.minutes(1)) })
    const announce = Effect.fnUntraced(function* (workspaceID: string) {
      const allowed = yield* announced.acquire(workspaceID).pipe(
        Effect.as(true),
        Effect.catchTag("UsageLimits.LimitExceeded", () => Effect.succeed(false)),
      )
      if (!allowed) return
      yield* refreshes.request("openplan")
    })

    const get = Effect.fn("UsageLimits.get")(function* () {
      const connection = yield* integrations.connection.active(Integration.ID.make("openplan"))
      if (!connection) return undefined
      const credential = yield* integrations.connection
        .resolve(connection)
        .pipe(Effect.mapError((error) => new UnavailableError({ message: error.message })))
      if (!credential || credential.type === "external") return undefined
      const workspaceID = credential.metadata?.orgID
      if (typeof workspaceID !== "string") return undefined
      const server = ConsoleAccess.server(credential)
      const [budgets, go] = yield* Effect.all(
        [readBudgets(http, server, credential), readGo(http, server, credential, workspaceID)],
        { concurrency: 2 },
      ).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(15),
          orElse: () => Effect.fail(new UnavailableError({ message: "OpenPlan Console usage limits timed out" })),
        }),
      )
      if (go !== undefined) yield* announce(workspaceID)
      return {
        workspace: {
          id: workspaceID,
          ...(typeof credential.metadata?.orgName === "string" ? { name: credential.metadata.orgName } : {}),
          usageURL: `${server}/${workspaceID}/activity/overview`,
        },
        ...(go === undefined ? {} : { go }),
        budgets,
      }
    })

    return Service.of({ get })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, ProviderRefresh.node, httpClient],
})

// One budget as `GET /api/policies/current-budgets` describes it.
const ConsoleBudget = Schema.Struct({
  ruleID: Schema.String,
  limitDollars: Schema.Finite,
  spentDollars: Schema.Finite,
  scope: UsageLimits.Budget.fields.scope,
  per: UsageLimits.Budget.fields.per,
  coverage: UsageLimits.Budget.fields.coverage,
  models: Schema.Array(
    Schema.Struct({
      providerID: Schema.String,
      modelID: Schema.String,
      name: Schema.String,
      spentDollars: Schema.optional(Schema.Finite),
    }),
  ),
  vendors: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  inputPriceAtLeast: Schema.optional(Schema.Finite),
  picked: Schema.Boolean,
  shared: Schema.Boolean,
  resetsAt: Schema.DateFromString,
})

const GoMeter = Schema.Struct({
  status: Schema.Literals(["ok", "rate-limited"]),
  percent: Schema.Finite,
  resetsAt: Schema.DateFromString,
})
const GoUsage = Schema.Struct({ usage: Schema.Struct({ rolling: GoMeter, weekly: GoMeter, monthly: GoMeter }) })

/** Every budget covering the member. Console refuses a service account's key with 403, and it has no budgets. */
function readBudgets(http: HttpClient.HttpClient, server: string, credential: Credential.Key | Credential.OAuth) {
  return ConsoleAccess.request(http, {
    url: `${server}/api/policies/current-budgets`,
    headers: ConsoleAccess.headers(credential),
  }).pipe(
    Effect.flatMap((response) =>
      response.status === 403
        ? Effect.succeed([])
        : HttpClientResponse.filterStatusOk(response).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(ConsoleBudget))),
            Effect.map((budgets) =>
              budgets.map((budget) => ({
                id: budget.ruleID,
                limit: Money.USD.make(budget.limitDollars),
                spent: Money.USD.make(budget.spentDollars),
                scope: budget.scope,
                per: budget.per,
                coverage: budget.coverage,
                models: budget.models.map((model) => ({
                  providerID: Provider.ID.make(model.providerID),
                  modelID: Model.ID.make(model.modelID),
                  name: model.name,
                  ...(model.spentDollars === undefined ? {} : { spent: Money.USD.make(model.spentDollars) }),
                })),
                vendors: budget.vendors.map((vendor) => vendor.name),
                ...(budget.inputPriceAtLeast === undefined
                  ? {}
                  : { inputPriceAtLeast: Money.USDPerMillionTokens.make(budget.inputPriceAtLeast) }),
                picked: budget.picked,
                shared: budget.shared,
                resetsAt: budget.resetsAt.getTime(),
              })),
            ),
          ),
    ),
    Effect.scoped,
    Effect.mapError(
      (error) => new UnavailableError({ message: `OpenPlan Console budgets are unavailable: ${error.message}` }),
    ),
  )
}

/**
 * The Go allowance, from the inference API that shares the Console's origin. Go refuses (403) a workspace the member
 * doesn't subscribe to Go in, which has no allowance to show.
 */
function readGo(
  http: HttpClient.HttpClient,
  server: string,
  credential: Credential.Key | Credential.OAuth,
  workspaceID: string,
) {
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get(`${new URL(server).origin}/zen/go/v1/usage`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(credential.type === "oauth" ? credential.access : credential.key),
        HttpClientRequest.setHeader("x-openplan-org-id", workspaceID),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        response.status === 403
          ? Effect.succeed(undefined)
          : HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(GoUsage)),
              Effect.map((body) => ({
                rolling: meter(body.usage.rolling),
                weekly: meter(body.usage.weekly),
                monthly: meter(body.usage.monthly),
              })),
            ),
      ),
      Effect.scoped,
      Effect.mapError(
        (error) => new UnavailableError({ message: `OpenPlan Go usage is unavailable: ${error.message}` }),
      ),
    )
}

function meter(value: typeof GoMeter.Type) {
  return { percent: value.percent, limited: value.status === "rate-limited", resetsAt: value.resetsAt.getTime() }
}
