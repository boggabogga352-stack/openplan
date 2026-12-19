export * as EventFeed from "./event-feed"

import { Bus } from "@openplan/core/bus"
import { Event } from "@openplan/schema/event"
import { isOpenPlanEvent, type OpenPlanEvent } from "@openplan/protocol/groups/event"
import { Cause, Context, Duration, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect"

export const SubscriberCapacity = 4_096

export const HeartbeatInterval = Duration.seconds(15)

/** SSE comments are ignored by clients, so keep-alives never reach their parsed event stream. */
export const HeartbeatFrame = ": heartbeat\n\n"

const DropMarkerPrefix = ": dropped "

/** Coalesced gap marker: one comment per burst of dropped frames, carrying the count since the last marker. */
export const dropMarker = (dropped: number) => `${DropMarkerPrefix}${dropped} event${dropped === 1 ? "" : "s"}\n\n`

export class SubscriberOverflowError extends Schema.TaggedError<SubscriberOverflowError>()(
  "EventFeed.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export class EncodingError extends Schema.TaggedError<EncodingError>()("EventFeed.EncodingError", {
  eventID: Event.ID,
  eventType: Schema.String,
  cause: Schema.Defect(),
}) {}

export type Error = SubscriberOverflowError | EncodingError

export interface SubscriberStats {
  readonly id: string
  readonly types: ReadonlyArray<string> | undefined
  /** Frames currently buffered for this subscriber, never more than the configured capacity. */
  readonly queued: number
  /** Frames dropped for this subscriber since it subscribed. */
  readonly dropped: number
}

export interface Interface {
  /** Opens a stream of encoded events, with the random ID that addresses it, e.g. to subscribe it to more events. */
  readonly subscribe: (
    types?: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly id: string; readonly events: Stream.Stream<string, Error> }, never, Scope.Scope>
  /** Number of currently attached subscribers, for diagnostics. */
  readonly subscriberCount: Effect.Effect<number>
  /** Per-subscriber backlog and drop counters, for diagnostics. */
  readonly stats: Effect.Effect<ReadonlyArray<SubscriberStats>>
}

/**
 * Adds events from outside the bus. `open` runs once for each stream, with its ID and a `send` that reaches that
 * stream, whatever its `types`, until the stream closes along with the scope `open` gets.
 */
export interface Extension {
  readonly open: (
    stream: string,
    send: (event: OpenPlanEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/server/EventFeed") {}

export function frame(event: OpenPlanEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

interface Subscriber {
  readonly id: string
  readonly queue: Queue.Queue<string, Error>
  readonly types: ReadonlySet<string> | undefined
  /** Frames dropped for this subscriber since it subscribed. */
  dropped: number
  /** Frames dropped since the consumer last took an event. A full window means it is gone, not slow. */
  lagDropped: number
  /** Drops not yet announced ahead of the next delivered frame. */
  unannounced: number
  closed: boolean
}

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: {
    readonly capacity?: number
    readonly heartbeat?: Duration.Input
    readonly encode?: (event: OpenPlanEvent) => string
    readonly extensions?: ReadonlyArray<Extension>
  },
) {
  const capacity = Math.max(1, options?.capacity ?? SubscriberCapacity)
  const heartbeat = options?.heartbeat ?? HeartbeatInterval
  const render = options?.encode ?? frame
  const subscribers = new Map<string, Subscriber>()

  const fail = (error: Error) =>
    Effect.sync(() => {
      const current = Array.from(subscribers.values())
      subscribers.clear()
      for (const subscriber of current) {
        subscriber.closed = true
        Queue.failCauseUnsafe(subscriber.queue, Cause.fail(error))
      }
    })

  const disconnect = (subscriber: Subscriber) => {
    subscribers.delete(subscriber.id)
    subscriber.closed = true
    Queue.failCauseUnsafe(subscriber.queue, Cause.fail(new SubscriberOverflowError({ capacity })))
  }

  /**
   * Never blocks the producer and never exceeds `capacity`. A full queue drops its oldest frames and keeps the
   * newest; the next frame the consumer pulls is preceded by a coalesced gap marker.
   */
  const offer = (subscriber: Subscriber, encoded: string) => {
    if (subscriber.closed) return
    let size = Queue.sizeUnsafe(subscriber.queue)
    let dropped = 0
    while (size >= capacity) {
      if (Queue.takeUnsafe(subscriber.queue) === undefined) break
      size -= 1
      dropped += 1
    }
    subscriber.dropped += dropped
    subscriber.lagDropped += dropped
    subscriber.unannounced += dropped
    // A consumer that has not read while a whole buffer was dropped is gone; retire it instead of buffering forever.
    if (subscriber.lagDropped >= capacity) return disconnect(subscriber)
    if (Queue.offerUnsafe(subscriber.queue, encoded)) return
    subscriber.dropped += 1
    subscriber.lagDropped += 1
    subscriber.unannounced += 1
    if (subscriber.lagDropped >= capacity) disconnect(subscriber)
  }

  const publish = Effect.fnUntraced(function* (event: Event.Payload) {
    if (!isOpenPlanEvent(event)) return
    let encoded: string | undefined
    for (const subscriber of subscribers.values()) {
      if (subscriber.types && !subscriber.types.has(event.type)) continue
      encoded ??= yield* Effect.try({
        try: () => render(event),
        catch: (cause) => new EncodingError({ eventID: event.id, eventType: event.type, cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("Failed to encode public event", {
            eventID: error.eventID,
            eventType: error.eventType,
            cause: error.cause,
          }).pipe(Effect.andThen(fail(error)), Effect.as(undefined)),
        ),
      )
      if (encoded === undefined) return
      offer(subscriber, encoded)
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  return Service.of({
    subscribe: (types) =>
      Effect.gen(function* () {
        const id = crypto.randomUUID()
        const subscriber = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* Queue.bounded<string, Error>(capacity)
            const subscriber: Subscriber = {
              id,
              queue,
              types: types?.length ? new Set(types) : undefined,
              dropped: 0,
              lagDropped: 0,
              unannounced: 0,
              closed: false,
            }
            subscribers.set(id, subscriber)
            yield* Effect.logDebug("Event feed subscriber connected", {
              stream: id,
              subscribers: subscribers.size,
            })
            return subscriber
          }),
          (subscriber) =>
            Effect.sync(() => {
              subscribers.delete(subscriber.id)
              subscriber.closed = true
            }).pipe(
              Effect.andThen(
                Effect.logDebug("Event feed subscriber disconnected", {
                  stream: subscriber.id,
                  subscribers: subscribers.size,
                  dropped: subscriber.dropped,
                }),
              ),
              Effect.andThen(Queue.shutdown(subscriber.queue)),
              Effect.asVoid,
            ),
        )
        // An extension never fails the stream: an event it cannot encode is dropped, and a failed `open` only loses
        // that extension's events for this stream.
        const send = (event: OpenPlanEvent) =>
          Effect.suspend(() => {
            if (subscriber.closed || subscribers.get(id) !== subscriber) return Effect.void
            return Effect.try(() => render(event)).pipe(
              Effect.flatMap((encoded) => Effect.sync(() => offer(subscriber, encoded))),
              Effect.catchCause((cause) =>
                Effect.logError("Failed to encode extension event", { type: event.type, cause }),
              ),
            )
          })
        const scope = yield* Scope.Scope
        yield* Effect.forEach(
          options?.extensions ?? [],
          (extension) =>
            Effect.gen(function* () {
              const child = yield* Scope.fork(scope)
              yield* extension.open(id, send).pipe(
                Scope.provide(child),
                Effect.catchCause((cause) =>
                  Effect.logError("Event stream extension failed", { cause }).pipe(
                    Effect.andThen(Scope.close(child, Exit.void)),
                  ),
                ),
              )
            }),
          { discard: true },
        )
        const events = Stream.fromQueue(subscriber.queue).pipe(
          Stream.flatMap((encoded) => {
            subscriber.lagDropped = 0
            if (subscriber.unannounced === 0) return Stream.make(encoded)
            const marker = dropMarker(subscriber.unannounced)
            subscriber.unannounced = 0
            return Stream.make(marker, encoded)
          }),
          // The first tick is delayed, so a subscription never emits a keep-alive before its events.
          Stream.merge(Stream.fromEffectRepeat(Effect.sleep(heartbeat).pipe(Effect.as(HeartbeatFrame))), {
            haltStrategy: "left",
          }),
        )
        return { id, events }
      }),
    subscriberCount: Effect.sync(() => subscribers.size),
    stats: Effect.sync(() =>
      Array.from(subscribers.values(), (subscriber) => ({
        id: subscriber.id,
        types: subscriber.types ? Array.from(subscriber.types) : undefined,
        queued: Queue.sizeUnsafe(subscriber.queue),
        dropped: subscriber.dropped,
      })),
    ),
  })
})

export const layer = <R>(...extensions: ReadonlyArray<Effect.Effect<Extension, never, R>>) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* make(bus.listen, { extensions: yield* Effect.all(extensions) })
    }),
  )
