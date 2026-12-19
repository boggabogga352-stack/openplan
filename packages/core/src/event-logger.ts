export * as EventLogger from "./event-logger.js"

import { Clock, Effect, Layer } from "effect"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { Bus } from "./bus.js"

export const EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent.updated",
  "provider.updated",
  "model.updated",
  "command.updated",
  "config.updated",
])

export const DEFAULT_LIMIT = 100
export const DEFAULT_WINDOW_MS = 60_000

export type Fields = Readonly<Record<string, unknown>>
export type Sink = (message: string, fields: Fields) => Effect.Effect<void>

export interface Options {
  readonly limit?: number
  readonly windowMs?: number
  readonly now?: Effect.Effect<number>
  readonly sink?: Sink
}

export type Stats = {
  readonly kind: string
  readonly seen: number
  readonly emitted: number
  readonly suppressed: number
  readonly windowStart: number
  readonly limit: number
  readonly windowMs: number
}

export type Summary = {
  readonly kind: string
  readonly suppressed: number
  readonly windowStart: number
  readonly windowEnd: number
  readonly windowMs: number
  readonly summary: string
}

export interface Interface {
  readonly handle: <E extends { readonly type: string; readonly id?: string }>(event: E) => Effect.Effect<void>
  readonly stats: Effect.Effect<ReadonlyArray<Stats>>
  readonly flush: Effect.Effect<ReadonlyArray<Summary>>
}

type Window = {
  start: number
  seen: number
  emitted: number
  suppressed: number
}

export function make(options?: Options): Interface {
  const limit = Math.max(0, Math.floor(options?.limit ?? DEFAULT_LIMIT))
  const windowMs = Math.max(1, Math.floor(options?.windowMs ?? DEFAULT_WINDOW_MS))
  const now = options?.now ?? Clock.currentTimeMillis
  const sink = options?.sink ?? ((message: string, fields: Fields) => Effect.logInfo(message, fields))
  const windows = new Map<string, Window>()

  const summarize = (kind: string, window: Window, end: number): Summary => ({
    kind,
    suppressed: window.suppressed,
    windowStart: window.start,
    windowEnd: end,
    windowMs,
    summary: `${window.suppressed} events suppressed`,
  })

  const handle = <E extends { readonly type: string; readonly id?: string }>(event: E) =>
    Effect.gen(function* () {
      if (!EVENT_TYPES.has(event.type)) return
      const at = yield* now
      let window = windows.get(event.type)
      if (window && at - window.start >= windowMs) {
        if (window.suppressed > 0) yield* sink("events suppressed", summarize(event.type, window, at))
        window = undefined
      }
      if (!window) {
        window = { start: at, seen: 0, emitted: 0, suppressed: 0 }
        windows.set(event.type, window)
      }
      window.seen += 1
      if (window.emitted >= limit) {
        window.suppressed += 1
        return
      }
      window.emitted += 1
      yield* sink("event", { event }).pipe(
        Effect.annotateLogs({
          kind: event.type,
          eventType: event.type,
          eventID: event.id,
          emitted: window.emitted,
          suppressed: window.suppressed,
          limit,
          windowMs,
        }),
      )
    })

  const stats: Effect.Effect<ReadonlyArray<Stats>> = Effect.sync(() =>
    Array.from(windows, ([kind, window]) => ({
      kind,
      seen: window.seen,
      emitted: window.emitted,
      suppressed: window.suppressed,
      windowStart: window.start,
      limit,
      windowMs,
    })),
  )

  const flush: Effect.Effect<ReadonlyArray<Summary>> = Effect.gen(function* () {
    const at = yield* now
    const summaries: Summary[] = []
    for (const [kind, window] of windows) {
      if (window.suppressed === 0) continue
      const summary = summarize(kind, window, at)
      summaries.push(summary)
      window.suppressed = 0
      yield* sink("events suppressed", summary)
    }
    return summaries
  })

  return { handle, stats, flush }
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const logger = make()
    const unsubscribe = yield* bus.listen((event) => logger.handle(event))
    yield* Effect.addFinalizer(() => unsubscribe.pipe(Effect.andThen(logger.flush), Effect.asVoid))
  }),
)

export const node = makeGlobalNode({ name: "event-logger", layer, deps: [Bus.node] })