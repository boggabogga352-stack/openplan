import { expect, test } from "bun:test"
import { Effect, Option, Ref, Scope, Tracer } from "effect"
import { HttpMiddleware, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"
import {
  CurrentRequestId,
  REQUEST_ID_HEADER,
  requestTracing,
  type RequestTracingOptions,
  withoutParentSpan,
} from "../src/request-tracing"

function capture() {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return { spans, tracer }
}

function request(path: string, headers?: Record<string, string>) {
  return HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { headers }))
}

const ok = Effect.succeed(HttpServerResponse.empty())

function serve(
  tracer: Tracer.Tracer,
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, never, any>,
  source: HttpServerRequest.HttpServerRequest,
  options?: RequestTracingOptions,
): Promise<HttpServerResponse.HttpServerResponse> {
  const effect = HttpMiddleware.tracer(requestTracing(options)(app)).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, source),
    Effect.provideService(Tracer.Tracer, tracer),
    withoutParentSpan,
  )
  return Effect.runPromise(effect as Effect.Effect<HttpServerResponse.HttpServerResponse>)
}

function serverSpan(spans: Tracer.NativeSpan[]) {
  return spans.find((span) => span.kind === "server")
}

test("a request produces a server span with method, status, duration and correlation id", async () => {
  const { spans, tracer } = capture()
  const response = await serve(tracer, ok, request("/traced?secret=one"))

  const span = serverSpan(spans)
  expect(span).toBeDefined()
  expect(span!.attributes.get("http.request.method")).toBe("GET")
  expect(span!.attributes.get("http.response.status_code")).toBe(204)

  const id = span!.attributes.get("http.request.id")
  expect(typeof id).toBe("string")
  expect(id).not.toBe("")
  expect(response.headers[REQUEST_ID_HEADER]).toBe(id as string)

  const duration = span!.attributes.get("http.request.duration_ms")
  expect(typeof duration).toBe("number")
  expect(duration).toBeGreaterThanOrEqual(0)
  const queue = span!.attributes.get("http.request.queue_ms") as number
  const handler = span!.attributes.get("http.request.handler_ms") as number
  const serialize = span!.attributes.get("http.request.serialize_ms") as number
  expect(queue).toBeTypeOf("number")
  expect(handler).toBeTypeOf("number")
  expect(serialize).toBeTypeOf("number")
  expect(queue + handler + serialize).toBeCloseTo(duration as number, 5)
  expect(span!.attributes.get("http.request.slow_threshold_ms")).toBe(1_000)
})

test("the correlation id round-trips from an incoming header", async () => {
  const { spans, tracer } = capture()
  const response = await serve(tracer, ok, request("/traced", { "x-request-id": "client-correlation-42" }))

  expect(response.headers[REQUEST_ID_HEADER]).toBe("client-correlation-42")
  expect(serverSpan(spans)!.attributes.get("http.request.id")).toBe("client-correlation-42")
})

test("the correlation id is readable by the handler", async () => {
  const { tracer } = capture()
  const seen = await Effect.runPromise(Ref.make(""))
  await serve(
    tracer,
    Effect.gen(function* () {
      yield* Ref.set(seen, yield* CurrentRequestId)
      return HttpServerResponse.empty()
    }),
    request("/traced", { "x-request-id": "visible-to-handler" }),
  )

  expect(await Effect.runPromise(Ref.get(seen))).toBe("visible-to-handler")
})

test("slow requests are flagged above the configured threshold", async () => {
  const slow = capture()
  await serve(slow.tracer, Effect.sleep("25 millis").pipe(Effect.as(HttpServerResponse.empty())), request("/slow"), {
    slowThresholdMs: 5,
  })
  expect(serverSpan(slow.spans)!.attributes.get("http.request.slow")).toBe(true)

  const fast = capture()
  await serve(fast.tracer, ok, request("/fast"), { slowThresholdMs: 5 })
  expect(serverSpan(fast.spans)!.attributes.get("http.request.slow")).toBe(false)
})

test("concurrent requests get distinct correlation ids", async () => {
  const { spans, tracer } = capture()
  const app = requestTracing()(ok)
  const invoke = (path: string) =>
    HttpMiddleware.tracer(app).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request(path)))

  const responses = await Effect.runPromise(
    Effect.all([invoke("/a"), invoke("/b"), invoke("/c")], { concurrency: "unbounded" }).pipe(
      Effect.provideService(Tracer.Tracer, tracer),
      withoutParentSpan,
    ) as Effect.Effect<ReadonlyArray<HttpServerResponse.HttpServerResponse>>,
  )

  const ids = spans
    .filter((span) => span.kind === "server")
    .map((span) => span.attributes.get("http.request.id"))
    .filter((id): id is string => typeof id === "string")
  expect(ids).toHaveLength(3)
  expect(new Set(ids).size).toBe(3)
  expect(responses.map((response) => response.headers[REQUEST_ID_HEADER]).sort()).toEqual([...ids].sort())
})

test("requests ignore ambient parents and continue inbound trace context", async () => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  const app = Effect.gen(function* () {
    yield* Scope.Scope
    return yield* HttpMiddleware.tracer(Effect.succeed(HttpServerResponse.empty()))
  })
  const request = (traceparent?: string) =>
    app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/trace", {
            headers: traceparent === undefined ? undefined : { traceparent },
          }),
        ),
      ),
      withoutParentSpan,
    )

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* request()
      yield* request()
      yield* request("00-11111111111111111111111111111111-2222222222222222-01")
      yield* Effect.yieldNow
    }).pipe(Effect.withSpan("fixture.lifecycle"), Effect.provideService(Tracer.Tracer, tracer), Effect.scoped),
  )

  const requests = spans.filter((span) => span.kind === "server")
  expect(requests).toHaveLength(3)
  expect(requests[0]?.traceId).not.toBe(requests[1]?.traceId)
  expect(Option.getOrUndefined(requests[0]?.parent ?? Option.none())).toBeUndefined()
  expect(Option.getOrUndefined(requests[1]?.parent ?? Option.none())).toBeUndefined()
  expect(requests[2]?.traceId).toBe("11111111111111111111111111111111")
  expect(Option.getOrUndefined(requests[2]?.parent ?? Option.none())?.spanId).toBe("2222222222222222")
})

it.live("handler spans nest under their request, not under server startup", () => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
    })
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/session", HttpServer.formatAddress(server.address)), {
        method: "POST",
        headers: { authorization: `Basic ${btoa("openplan:secret")}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Traced" }),
      }),
    )
    expect(response.status).toBe(200)

    const startup = spans.find((span) => span.name === "ServerProcess.start")
    const request = spans.find((span) => span.kind === "server" && span.attributes.get("http.route") === "/api/session")
    const create = spans.find((span) => span.name === "Session.create")
    expect(request).toBeDefined()
    expect(Option.isNone(request!.parent)).toBe(true)
    expect(create?.traceId).toBe(request!.traceId)
    expect(create?.traceId).not.toBe(startup?.traceId)
  }).pipe(Effect.withTracer(tracer), Effect.scoped)
})
