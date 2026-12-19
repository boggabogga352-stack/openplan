export * as Bus from "./bus.js"

import { Cause, Clock, Context, Effect, Layer, Option, PubSub, Schema, Stream } from "effect"
import { Event } from "@openplan/schema/event"
import type { EventLog } from "@openplan/schema/event-log"
import { and, asc, eq, gt, lte, sql } from "drizzle-orm"
import { Database } from "./database/database.js"
import { EventSequenceTable, EventTable } from "./event/sql.js"
import { SessionInboxTable, SessionMessageTable } from "./session/sql.js"
import type { Location } from "@openplan/schema/location"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { isDeepStrictEqual } from "node:util"
import { isSqlError } from "effect/sql/SqlError"
import { Durable } from "@openplan/schema/durable-event-manifest"
import { SessionEvent } from "@openplan/schema/session-event"
import { SessionLegacy } from "@openplan/schema/session-legacy"
import { SessionID } from "@openplan/schema/session-id"
import { AbsolutePath } from "@openplan/schema/schema"

export type Subscriber<D extends Event.Definition = Event.Definition> = (event: Event.Payload<D>) => Effect.Effect<void>
export type Unsubscribe = Effect.Effect<void>

/**
 * Per-subscriber delivery limits for the volatile channels.
 *
 * Delivery is isolated and bounded: each subscriber owns a FIFO queue, so a
 * slow or failing consumer cannot block a publisher or starve the other
 * subscribers. When the queue is full the newest event is dropped and counted
 * instead of buffering without limit.
 */
export interface DeliveryOptions {
  /** Events buffered for one subscriber before new events are dropped. Defaults to 1024. */
  readonly capacity?: number
  /** Called with the cumulative number of events dropped for this subscriber. */
  readonly onDrop?: (dropped: number) => void
}

const isSession = Schema.is(SessionID)

const cursor = (db: Database.Interface["db"], aggregateID: string) =>
  db
    .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
    .get()
    .pipe(Effect.orDie)

export const latestSequence = Effect.fnUntraced(function* (db: Database.Interface["db"], aggregateID: string) {
  if (!isSession(aggregateID)) return (yield* cursor(db, aggregateID))?.seq ?? -1

  // A missing or rewound cursor must not reuse a sequence still occupied by a projection.
  // Event retention is optional, so check each indexed tail in the same statement.
  const row = yield* db
    .get<{ seq: number }>(
      sql`
        SELECT max(
          coalesce((SELECT seq FROM ${EventSequenceTable} WHERE aggregate_id = ${aggregateID}), -1),
          coalesce((SELECT max(seq) FROM ${EventTable} WHERE aggregate_id = ${aggregateID}), -1),
          coalesce((SELECT max(seq) FROM ${SessionMessageTable} WHERE session_id = ${aggregateID}), -1),
          coalesce((SELECT max(enqueued_seq) FROM ${SessionInboxTable} WHERE session_id = ${aggregateID}), -1)
        ) AS seq
      `,
    )
    .pipe(Effect.orDie)
  return row?.seq ?? -1
})

export const reserveSequence = Effect.fn("Bus.reserveSequence")(function* (
  db: Database.Interface["db"],
  aggregateID: string,
  seq: number,
) {
  yield* db
    .insert(EventSequenceTable)
    .values([{ aggregate_id: aggregateID, seq }])
    .onConflictDoUpdate({
      target: EventSequenceTable.aggregate_id,
      set: { seq: sql`max(${EventSequenceTable.seq}, ${seq})` },
    })
    .run()
    .pipe(Effect.orDie)
})

export type SerializedEvent = {
  readonly id: Event.ID
  readonly type: string
  readonly created?: number
  readonly seq: number
  readonly aggregateID: string
  readonly data: Record<string, unknown>
}

export class InvalidDurableEventError extends Schema.TaggedError<InvalidDurableEventError>()(
  "Bus.InvalidDurableEvent",
  {
    type: Schema.String,
    message: Schema.String,
  },
) {}

const envelope = (aggregateID: string, seq: number, version: number) => ({
  aggregateID,
  seq: Event.Seq.make(seq),
  version: Event.Version.make(version),
})

const requireAggregateID = (type: string, aggregate: string, data: unknown) => {
  const aggregateID = (data as Record<string, unknown>)[aggregate]
  if (typeof aggregateID === "string") return Effect.succeed(aggregateID)
  return Effect.die(new InvalidDurableEventError({ type, message: `Expected string aggregate field ${aggregate}` }))
}

// Every stored event decodes through here, so payloads written in older shapes are upgraded in one place.
const decodeStoredData = (definition: Event.DurableDefinition, data: unknown) =>
  Schema.decodeUnknownSync(definition.data)(SessionLegacy.event(definition.type, data))

const decodeSerializedEvent = (event: SerializedEvent): Event.Payload => {
  const definition = Durable.get(event.type)
  if (!definition?.durable) {
    throw new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` })
  }
  return {
    id: event.id,
    created: event.created ?? 0,
    type: definition.type,
    durable: envelope(event.aggregateID, event.seq, definition.durable.version),
    data: decodeStoredData(definition, event.data),
  }
}

export const versionedType = Event.versionedType
export const durable = Event.durable
export const ephemeral = Event.ephemeral

export interface PublishOptions<E = never> {
  readonly id?: Event.ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
  readonly global?: boolean
  /**
   * Local operational projection committed atomically with a new durable event. Not replayed or serialized.
   * A failure rolls back the transaction, publishes nothing and surfaces from `publish`.
   */
  readonly commit?: (seq: number) => Effect.Effect<void, E>
}

export type PublishInput<D extends Event.DurableDefinition = Event.DurableDefinition, E = never> = readonly [
  definition: D,
  data: Event.Data<D>,
  options?: PublishOptions<E>,
]

type AnyPublishInput = PublishInput<Event.DurableDefinition, unknown>

export type PublishResult<I extends readonly AnyPublishInput[]> = {
  readonly [K in keyof I]: I[K] extends PublishInput<infer D, unknown> ? Event.Payload<D> : never
}

export type PublishError<I extends readonly AnyPublishInput[]> = I[number][2] extends infer O
  ? O extends { readonly commit?: infer C }
    ? C extends (seq: number) => Effect.Effect<void, infer E>
      ? E
      : never
    : never
  : never

/** Marker/event union emitted by `log`. */
export type LogItem = Event.Payload | EventLog.Synced

export const isSynced = (item: LogItem): item is EventLog.Synced => item.type === "log.synced"

export type SubscribePayload<D extends readonly Event.Definition[]> = D[number] extends infer Item
  ? Item extends Event.Definition
    ? Event.Payload<Item>
    : never
  : never

export interface Subscribe {
  /**
   * Volatile live channel: every event published from now on, nothing before or
   * across a disconnect. Consumers that need reliability combine it with `log`.
   * With an ambient Location, delivery is restricted to that Location and global
   * events. Unlocated Session events use the Session's owner at publication time.
   * Session moves reach both the old and new Location, without changing the event.
   *
   * Delivery is buffered per subscription with `DeliveryOptions.capacity`; a
   * consumer that falls behind drops (and counts) events instead of blocking the
   * publisher or growing without limit.
   */
  (): Stream.Stream<Event.Payload>
  <D extends Event.Definition>(definition: D, options?: DeliveryOptions): Stream.Stream<Event.Payload<D>>
  <const D extends readonly [Event.Definition, ...Event.Definition[]]>(
    definitions: D,
    options?: DeliveryOptions,
  ): Stream.Stream<SubscribePayload<D>>
  (options: DeliveryOptions): Stream.Stream<Event.Payload>
}

const isDefinition = (input: Event.Definition | readonly Event.Definition[]): input is Event.Definition =>
  !Array.isArray(input)

export interface Interface {
  readonly publish: <D extends Event.Definition, E = never>(
    definition: D,
    data: Event.Data<D>,
    options?: PublishOptions<E>,
  ) => Effect.Effect<Event.Payload<D>, E>
  readonly publishAll: <const I extends readonly [AnyPublishInput, ...AnyPublishInput[]]>(
    events: I,
  ) => Effect.Effect<PublishResult<I>, PublishError<I>>
  readonly subscribe: Subscribe
  /**
   * Durable, ordered per-aggregate log read. Forked aggregates may reserve an
   * inherited prefix before their first child-authored event. `follow: false`
   * completes at the end of the log; `follow: true` replays then transitions
   * to live. Both modes emit one `Synced` marker at the captured replay
   * watermark.
   */
  readonly log: (input: {
    readonly aggregateID: string
    readonly after?: number
    readonly follow?: boolean
  }) => Stream.Stream<LogItem>
  /** @deprecated Use `subscribe()` and consume the returned stream. */
  readonly listen: (listener: Subscriber, options?: DeliveryOptions) => Effect.Effect<Unsubscribe>
  /** Registers a projector run inside each event's commit; the returned effect unregisters it. */
  readonly project: <D extends Event.Definition>(definition: D, projector: Subscriber<D>) => Effect.Effect<Unsubscribe>
  readonly replay: (
    event: SerializedEvent,
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<void>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/Bus") {}

interface Options {
  readonly beforeAggregateRead?: (aggregateID: string) => Effect.Effect<void>
  /** Maximum durable rows read per page while replaying or tailing an aggregate log. */
  readonly logReadPageSize?: number
  /** Retain durable event payloads for historical log reads and replay. */
  readonly persist?: boolean
}

export function configured(options?: Options) {
  return makeGlobalNode({
    service: Service,
    deps: [Database.node],
    layer: Layer.effect(
      Service,
      Effect.gen(function* () {
        // Deferred import: a static one would close the module cycle
        // bus → location → project → bus and hit the node bindings in TDZ.
        const { Location } = yield* Effect.promise(() => import("./location.js"))
        const { SessionTable } = yield* Effect.promise(() => import("./session/sql.js"))
        const DEFAULT_DELIVERY_CAPACITY = 1024
        /** One bounded live channel per stream subscription. */
        interface Channel {
          readonly pubsub: PubSub.PubSub<Event.Payload>
          readonly onDrop?: (dropped: number) => void
          dropped: number
          closed: boolean
        }
        /** One bounded FIFO per `listen` subscriber, drained by whichever publisher finds it idle. */
        interface Listener {
          readonly subscriber: Subscriber
          readonly capacity: number
          readonly onDrop?: (dropped: number) => void
          readonly queue: Event.Payload[]
          draining: boolean
          closed: boolean
          dropped: number
        }
        const channels = {
          live: new Set<Channel>(),
          typed: new Map<string, Set<Channel>>(),
        }
        const wakes = new Map<string, Set<PubSub.PubSub<void>>>()
        const projectors = new Map<string, Subscriber[]>()
        const listeners = new Set<Listener>()
        const durableLocks = KeyedMutex.makeUnsafe<string>()
        const { db } = yield* Database.Service
        const logReadPageSize = options?.logReadPageSize ?? 512
        const persist = options?.persist ?? false
        const sessions = new Map<SessionID, Location.Ref>()
        // Keep routing separate from the public event, and retain its snapshot
        // while a slow subscriber drains events queued before a move or deletion.
        const routes = new WeakMap<Event.Payload, readonly Location.Ref[]>()

        const capacityOf = (options?: DeliveryOptions) => Math.max(1, options?.capacity ?? DEFAULT_DELIVERY_CAPACITY)

        // Drops are reported once per subscriber so a slow consumer is visible
        // without letting its observer (or a full queue) reach the publisher.
        const countDrop = (state: { dropped: number; readonly onDrop?: (dropped: number) => void }) => {
          state.dropped += 1
          if (!state.onDrop) return
          try {
            state.onDrop(state.dropped)
          } catch {
            // A drop observer must never take down the publisher.
          }
        }

        const offer = (subscribers: Iterable<Channel>, event: Event.Payload) => {
          // Snapshot: a drop callback may unsubscribe while we iterate.
          for (const channel of [...subscribers]) {
            if (channel.closed) continue
            // Dropping publish: a full subscriber buffer drops this event and
            // reports it, while the publisher keeps going.
            if (PubSub.publishUnsafe(channel.pubsub, event)) continue
            countDrop(channel)
          }
        }

        const closeChannel = (channel: Channel) =>
          Effect.sync(() => {
            channel.closed = true
          }).pipe(Effect.andThen(PubSub.shutdown(channel.pubsub)))

        const makeChannel = Effect.fnUntraced(function* (
          types: readonly string[] | undefined,
          options?: DeliveryOptions,
        ) {
          const channel: Channel = {
            pubsub: yield* PubSub.dropping<Event.Payload>(capacityOf(options)),
            onDrop: options?.onDrop,
            dropped: 0,
            closed: false,
          }
          if (types === undefined) channels.live.add(channel)
          else
            for (const type of types) {
              const subscribers = channels.typed.get(type) ?? new Set<Channel>()
              subscribers.add(channel)
              channels.typed.set(type, subscribers)
            }
          return channel
        })

        const releaseChannel = (channel: Channel, types: readonly string[] | undefined) =>
          Effect.sync(() => {
            channel.closed = true
            if (types === undefined) channels.live.delete(channel)
            else
              for (const type of types) {
                const subscribers = channels.typed.get(type)
                subscribers?.delete(channel)
                if (subscribers?.size === 0) channels.typed.delete(type)
              }
          }).pipe(Effect.andThen(PubSub.shutdown(channel.pubsub)))

        const isSessionEvent = (event: Event.Payload): event is SessionEvent.Event =>
          Object.hasOwn(SessionEvent.All.cases, event.type)

        const prepareRoutes = Effect.fnUntraced(function* (events: readonly Event.Payload[]) {
          const updates = new Map<SessionID, Location.Ref | undefined>()
          const resolved = new Map<Event.Payload, readonly Location.Ref[]>()
          for (const event of events) {
            if (!isSessionEvent(event)) continue
            const id = event.data.sessionID
            if (event.type === "session.created") {
              updates.set(id, event.data.location)
              resolved.set(event, [event.location ?? event.data.location])
              continue
            }
            if (event.location && event.type !== "session.forked" && event.type !== "session.moved") {
              if (event.type === "session.deleted") updates.set(id, undefined)
              continue
            }
            const owner = event.type === "session.forked" ? event.data.parentID : id
            let ref = updates.has(owner) ? updates.get(owner) : sessions.get(owner)
            if (!ref && !updates.has(owner)) {
              const row = yield* db
                .select({ directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
                .from(SessionTable)
                .where(eq(SessionTable.id, owner))
                .get()
                .pipe(Effect.orDie)
              ref = row
                ? { directory: AbsolutePath.make(row.directory), workspaceID: row.workspaceID ?? undefined }
                : undefined
              updates.set(owner, ref)
            }
            if (event.type === "session.moved") {
              // Both owners need the transition, even if the producer supplied
              // an envelope location. Later events use only the destination.
              updates.set(id, event.data.location)
              resolved.set(event, ref ? [ref, event.data.location] : [event.data.location])
              continue
            }
            if (event.type === "session.forked") updates.set(id, ref)
            resolved.set(event, event.location ? [event.location] : ref ? [ref] : [])
            if (event.type === "session.deleted") updates.set(id, undefined)
          }
          // Apply only after the projection transaction commits. A failed move
          // must not redirect events away from the Session's actual location.
          return () => {
            for (const [id, ref] of updates) {
              if (ref) sessions.set(id, ref)
              else sessions.delete(id)
            }
            for (const [event, ref] of resolved) routes.set(event, ref)
          }
        })

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.forEach(
              new Set([...channels.live, ...[...channels.typed.values()].flatMap((subscribers) => [...subscribers])]),
              closeChannel,
              { discard: true },
            )
            yield* Effect.forEach(
              wakes.values(),
              (subscribers) => Effect.forEach(subscribers, PubSub.shutdown, { discard: true }),
              { discard: true },
            )
          }),
        )

        function commitDurableEvent<E = never>(
          definition: Event.DurableDefinition,
          event: Event.Payload,
          input?: {
            readonly seq: number
            readonly aggregateID: string
            readonly ownerID?: string
            readonly strictOwner?: boolean
          },
          commit?: (seq: number) => Effect.Effect<void, E>,
        ) {
          return Effect.gen(function* () {
            const durable = definition.durable
            const aggregateID = yield* requireAggregateID(event.type, durable.aggregate, event.data)
            if (input && input.aggregateID !== aggregateID) {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
                }),
              )
            }
            const list = projectors.get(versionedType(definition.type, durable.version)) ?? []
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const committed = yield* db
                  .transaction(
                    () =>
                      Effect.gen(function* () {
                        // Replay validates the supplied sequence against the owner's actual cursor.
                        const row = input ? yield* cursor(db, aggregateID) : undefined
                        const latest = input ? (row?.seq ?? -1) : yield* latestSequence(db, aggregateID)
                        const encode = () =>
                          Schema.encodeUnknownSync(definition.data)(event.data) as Record<string, unknown>
                        if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
                          yield* Effect.die(
                            new InvalidDurableEventError({
                              type: event.type,
                              message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
                            }),
                          )
                        }
                        if (input && input.seq <= latest) {
                          if (!persist) return
                          const stored = yield* db
                            .select()
                            .from(EventTable)
                            .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, input.seq)))
                            .get()
                            .pipe(Effect.orDie)
                          if (
                            stored?.id === event.id &&
                            stored.type === versionedType(definition.type, durable.version) &&
                            stored.created === (event.created ?? 0) &&
                            // Rows written before a payload rename compare in their upgraded shape.
                            isDeepStrictEqual(SessionLegacy.event(definition.type, stored.data), encode())
                          ) {
                            if (input.ownerID && row?.ownerID == null) {
                              yield* db
                                .update(EventSequenceTable)
                                .set({ owner_id: input.ownerID })
                                .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                                .run()
                                .pipe(Effect.orDie)
                            }
                            return
                          }
                          yield* Effect.die(
                            new InvalidDurableEventError({
                              type: event.type,
                              message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
                            }),
                          )
                        }
                        if (input && row?.ownerID && row.ownerID !== input.ownerID) {
                          return
                        }
                        const seq = input?.seq ?? latest + 1
                        if (input && seq !== latest + 1) {
                          yield* Effect.die(
                            new InvalidDurableEventError({
                              type: event.type,
                              message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
                            }),
                          )
                        }
                        if (persist) {
                          const stored = yield* db
                            .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                            .from(EventTable)
                            .where(eq(EventTable.id, event.id))
                            .get()
                            .pipe(Effect.orDie)
                          if (stored)
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Event ${event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                              }),
                            )
                        }
                        const committed = {
                          ...event,
                          durable: { aggregateID, seq, version: durable.version },
                        } as Event.Payload
                        const route = yield* prepareRoutes([committed])
                        for (const projector of list) {
                          yield* projector(committed)
                        }
                        if (commit) yield* commit(seq)
                        yield* db
                          .insert(EventSequenceTable)
                          .values([{ aggregate_id: aggregateID, seq, owner_id: input?.ownerID }])
                          .onConflictDoUpdate({
                            target: EventSequenceTable.aggregate_id,
                            set: {
                              seq: sql`max(${EventSequenceTable.seq}, ${seq})`,
                              ...(input?.ownerID && row?.ownerID == null ? { owner_id: input.ownerID } : {}),
                            },
                          })
                          .run()
                          .pipe(Effect.orDie)
                        if (persist)
                          yield* db
                            .insert(EventTable)
                            .values([
                              {
                                id: event.id,
                                aggregate_id: aggregateID,
                                seq,
                                created: event.created ?? 0,
                                type: versionedType(definition.type, durable.version),
                                data: encode(),
                              },
                            ])
                            .run()
                            .pipe(Effect.orDie)
                        return { aggregateID, seq, event: committed, route }
                      }),
                    { behavior: "immediate" },
                  )
                  .pipe(Effect.catchIf(isSqlError, Effect.die))
                if (committed) {
                  committed.route()
                  yield* Effect.forEach(
                    wakes.get(committed.aggregateID) ?? [],
                    (wake) => PubSub.publish(wake, undefined),
                    { discard: true },
                  )
                }
                return committed
              }),
            )
          })
        }

        function publishEvent<D extends Event.Definition, E>(
          definition: D,
          event: Event.Payload<D>,
          commit?: PublishOptions<E>["commit"],
        ) {
          return Effect.gen(function* () {
            if (!definition.durable && commit)
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: "Local commit hooks require a durable event",
                }),
              )
            if (definition.durable) {
              const aggregateID = yield* requireAggregateID(event.type, definition.durable.aggregate, event.data)
              return yield* durableLocks.withLock(aggregateID)(
                Effect.gen(function* () {
                  const committed = yield* commitDurableEvent(definition, event as Event.Payload, undefined, commit)
                  if (!committed) return event
                  event = committed.event as Event.Payload<D>
                  yield* notify(event as Event.Payload, true)
                  return event
                }),
              )
            }
            const route = yield* prepareRoutes([event as Event.Payload])
            route()
            yield* notify(event as Event.Payload, false)
            return event
          })
        }

        const reportListenerFailure = (event: Event.Payload, cause: unknown) =>
          Effect.logError("Event listener failed", { eventID: event.id, eventType: event.type, cause })

        const deliver = (listener: Listener, event: Event.Payload, isolate: boolean) => {
          let result: Effect.Effect<void>
          try {
            result = listener.subscriber(event)
          } catch (cause) {
            // A handler that throws before returning an Effect is a subscriber bug,
            // not a publish failure: record it and keep delivering to the others.
            return reportListenerFailure(event, cause)
          }
          // Durable listeners are observers and already isolate their own failures;
          // volatile listeners stay fail-fast for Effect-level defects (and interrupts).
          if (!isolate) return result
          return result.pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => reportListenerFailure(event, cause),
            ),
          )
        }

        // Per-subscriber FIFO. An idle subscriber is drained inline so publishers
        // observe delivery before returning; a busy subscriber queues (or drops)
        // so another publisher never waits on it. Either way one subscriber keeps
        // event order, and one slow or throwing subscriber cannot starve the rest.
        const dispatch = (listener: Listener, event: Event.Payload, isolate: boolean) =>
          Effect.gen(function* () {
            if (listener.closed) return
            if (listener.draining || listener.queue.length >= listener.capacity) {
              if (listener.queue.length < listener.capacity) listener.queue.push(event)
              else countDrop(listener)
              return
            }
            listener.queue.push(event)
            listener.draining = true
            try {
              let next = listener.queue.shift()
              while (next !== undefined) {
                yield* deliver(listener, next, isolate)
                next = listener.queue.shift()
              }
            } finally {
              listener.draining = false
            }
          })

        function notify(event: Event.Payload, isolateListeners: boolean) {
          return Effect.gen(function* () {
            yield* Effect.forEach([...listeners], (listener) => dispatch(listener, event, isolateListeners), {
              discard: true,
              concurrency: "unbounded",
            })
            // Type subscribers resume inline and may publish follow-up events, so live subscribers get this one first.
            offer(channels.live, event)
            offer(channels.typed.get(event.type) ?? [], event)
          })
        }

        const makePayload = (
          definition: Event.Definition,
          data: unknown,
          options: PublishOptions<unknown> | undefined,
        ) =>
          Effect.gen(function* () {
            const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
            const location = options?.global
              ? undefined
              : (options?.location ??
                (serviceLocation
                  ? { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
                  : undefined))
            return {
              id: options?.id ?? Event.ID.create(),
              created: yield* Clock.currentTimeMillis,
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(location ? { location } : {}),
              data,
            } as Event.Payload
          })

        function publish<D extends Event.Definition, E = never>(
          definition: D,
          data: Event.Data<D>,
          options?: PublishOptions<E>,
        ) {
          return Effect.gen(function* () {
            const event = (yield* makePayload(definition, data, options)) as Event.Payload<D>
            return yield* publishEvent(definition, event, options?.commit)
          })
        }

        function publishAll<const I extends readonly [AnyPublishInput, ...AnyPublishInput[]]>(events: I) {
          return Effect.gen(function* () {
            const payloads = yield* Effect.forEach(events, ([definition, data, options]) =>
              Effect.gen(function* () {
                const aggregateID = yield* requireAggregateID(definition.type, definition.durable.aggregate, data)
                return {
                  definition,
                  aggregateID,
                  // The tuple's own commit types are what PublishError<I> reads; the loop erases them to unknown.
                  commit: options?.commit as PublishOptions<PublishError<I>>["commit"],
                  event: yield* makePayload(definition, data, options),
                }
              }),
            )
            const aggregateID = payloads[0].aggregateID
            if (payloads.some((item) => item.aggregateID !== aggregateID)) {
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: payloads[0].definition.type,
                  message: "Published events must belong to the same aggregate",
                }),
              )
            }
            return yield* durableLocks.withLock(aggregateID)(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const committed = yield* db
                    .transaction(
                      () =>
                        Effect.gen(function* () {
                          const firstSeq = (yield* latestSequence(db, aggregateID)) + 1
                          const finalSeq = firstSeq + payloads.length - 1
                          const queued = payloads.map((item, index) => ({
                            ...item.event,
                            durable: envelope(aggregateID, firstSeq + index, item.definition.durable.version),
                          }))
                          const route = yield* prepareRoutes(queued)
                          const rows = new Array<typeof EventTable.$inferInsert>()
                          const ids = new Set<Event.ID>()
                          for (const [index, item] of payloads.entries()) {
                            const seq = firstSeq + index
                            if (persist) {
                              if (ids.has(item.event.id))
                                yield* Effect.die(
                                  new InvalidDurableEventError({
                                    type: item.event.type,
                                    message: `Event ${item.event.id} appears more than once in the batch`,
                                  }),
                                )
                              ids.add(item.event.id)
                              const stored = yield* db
                                .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                                .from(EventTable)
                                .where(eq(EventTable.id, item.event.id))
                                .get()
                                .pipe(Effect.orDie)
                              if (stored)
                                yield* Effect.die(
                                  new InvalidDurableEventError({
                                    type: item.event.type,
                                    message: `Event ${item.event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                                  }),
                                )
                            }
                            const event = queued[index]
                            for (const projector of projectors.get(
                              versionedType(item.definition.type, item.definition.durable.version),
                            ) ?? []) {
                              yield* projector(event)
                            }
                            if (item.commit) yield* item.commit(seq)
                            if (persist)
                              rows.push({
                                id: event.id,
                                aggregate_id: aggregateID,
                                seq,
                                created: event.created,
                                type: versionedType(item.definition.type, item.definition.durable.version),
                                data: Schema.encodeUnknownSync(item.definition.data)(item.event.data) as Record<
                                  string,
                                  unknown
                                >,
                              })
                          }
                          yield* db
                            .insert(EventSequenceTable)
                            .values([{ aggregate_id: aggregateID, seq: finalSeq }])
                            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: finalSeq } })
                            .run()
                            .pipe(Effect.orDie)
                          if (persist) yield* db.insert(EventTable).values(rows).run().pipe(Effect.orDie)
                          return { events: queued, route }
                        }),
                      { behavior: "immediate" },
                    )
                    .pipe(Effect.catchIf(isSqlError, Effect.die))
                  committed.route()
                  yield* Effect.forEach(wakes.get(aggregateID) ?? [], (wake) => PubSub.publish(wake, undefined), {
                    discard: true,
                  })
                  yield* Effect.forEach(committed.events, (event) => notify(event, true), { discard: true })
                  return committed.events as PublishResult<I>
                }),
              ),
            )
          })
        }

        function replay(
          event: SerializedEvent,
          options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
        ) {
          return Effect.gen(function* () {
            const definition = Durable.get(event.type)
            if (!definition?.durable)
              return yield* Effect.die(
                new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` }),
              )
            yield* durableLocks.withLock(event.aggregateID)(
              Effect.gen(function* () {
                const payload = {
                  id: event.id,
                  created: event.created ?? 0,
                  type: definition.type,
                  data: decodeStoredData(definition, event.data),
                } as Event.Payload
                const committed = yield* commitDurableEvent(definition, payload, {
                  seq: event.seq,
                  aggregateID: event.aggregateID,
                  ownerID: options?.ownerID,
                  strictOwner: options?.strictOwner,
                })
                if (committed && options?.publish) {
                  yield* notify(committed.event, true)
                }
              }),
            )
          })
        }

        function remove(aggregateID: string) {
          return db
            .transaction(() =>
              Effect.gen(function* () {
                yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
                yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
              }),
            )
            .pipe(
              Effect.tap(() => Effect.sync(() => sessions.delete(aggregateID as SessionID))),
              Effect.orDie,
            )
        }

        function claim(aggregateID: string, ownerID: string) {
          return db
            .update(EventSequenceTable)
            .set({ owner_id: ownerID })
            .where(eq(EventSequenceTable.aggregate_id, aggregateID))
            .run()
            .pipe(Effect.orDie)
        }

        const local = <A extends Event.Payload>(stream: Stream.Stream<A>) =>
          Stream.unwrap(
            Effect.serviceOption(Location.Service).pipe(
              Effect.map((location) =>
                Option.match(location, {
                  onNone: () => stream,
                  onSome: (location) => {
                    const matches = (ref: Location.Ref) =>
                      ref.directory === location.directory && ref.workspaceID === location.workspaceID
                    return stream.pipe(
                      Stream.filter((event) => {
                        const refs = routes.get(event)
                        if (refs) return refs.some(matches)
                        return !event.location || matches(event.location)
                      }),
                    )
                  },
                }),
              ),
            ),
          )

        const isDelivery = (input: unknown): input is DeliveryOptions =>
          typeof input === "object" && input !== null && !Array.isArray(input) && !("type" in input)

        function subscribe(): Stream.Stream<Event.Payload>
        function subscribe<D extends Event.Definition>(
          definition: D,
          options?: DeliveryOptions,
        ): Stream.Stream<Event.Payload<D>>
        function subscribe<const D extends readonly [Event.Definition, ...Event.Definition[]]>(
          definitions: D,
          options?: DeliveryOptions,
        ): Stream.Stream<SubscribePayload<D>>
        function subscribe(options: DeliveryOptions): Stream.Stream<Event.Payload>
        function subscribe(
          input?: Event.Definition | readonly Event.Definition[] | DeliveryOptions,
          options?: DeliveryOptions,
        ): Stream.Stream<Event.Payload> {
          const delivery = isDelivery(input) ? input : options
          if (input === undefined || isDelivery(input)) return streamLive(delivery)
          const types = (isDefinition(input) ? [input] : input).map((definition) => definition.type)
          const channel = (types: readonly string[] | undefined): Stream.Stream<Event.Payload> =>
            Stream.unwrap(
              Effect.acquireRelease(makeChannel(types, delivery), (channel) => releaseChannel(channel, types)).pipe(
                Effect.flatMap((channel) => PubSub.subscribe(channel.pubsub)),
                Effect.map(Stream.fromSubscription),
              ),
            )
          // One bounded channel per subscription, registered under each type, keeps publish order across types.
          return local(channel(types))
        }

        const streamLive = (options?: DeliveryOptions): Stream.Stream<Event.Payload> =>
          local(
            Stream.unwrap(
              Effect.acquireRelease(makeChannel(undefined, options), (channel) =>
                releaseChannel(channel, undefined),
              ).pipe(
                Effect.flatMap((channel) => PubSub.subscribe(channel.pubsub)),
                Effect.map(Stream.fromSubscription),
              ),
            ),
          )

        const readAfter = (
          aggregateID: string,
          after: number,
          input: { readonly through: number; readonly limit: number },
        ) =>
          (options?.beforeAggregateRead?.(aggregateID) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const query = db
                  .select()
                  .from(EventTable)
                  .where(
                    and(
                      eq(EventTable.aggregate_id, aggregateID),
                      gt(EventTable.seq, after),
                      lte(EventTable.seq, input.through),
                    ),
                  )
                  .orderBy(asc(EventTable.seq))
                return query.limit(input.limit).all()
              }),
            ),
            Effect.orDie,
            // Skip types missing from the durable manifest instead of failing the
            // read: the aggregate may hold events this process cannot decode. The
            // raw tail seq keeps cursors advancing across the resulting gaps.
            Effect.map((rows) => ({
              seq: rows.at(-1)?.seq,
              events: rows.flatMap((event) => {
                if (!Durable.get(event.type)?.durable) return []
                return [
                  decodeSerializedEvent({
                    id: event.id,
                    created: event.created,
                    aggregateID: event.aggregate_id,
                    seq: event.seq,
                    type: event.type,
                    data: event.data,
                  }),
                ]
              }),
            })),
          )

        const subscribeDurable = (aggregateID: string) =>
          Effect.gen(function* () {
            const wake = yield* PubSub.sliding<void>(1)
            const subscription = yield* PubSub.subscribe(wake)
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const subscribers = wakes.get(aggregateID) ?? new Set()
                subscribers.add(wake)
                wakes.set(aggregateID, subscribers)
              }),
              () =>
                Effect.sync(() => {
                  const subscribers = wakes.get(aggregateID)
                  subscribers?.delete(wake)
                  if (subscribers?.size === 0) wakes.delete(aggregateID)
                }).pipe(Effect.andThen(PubSub.shutdown(wake))),
            )
            return subscription
          })

        const log = (input: {
          readonly aggregateID: string
          readonly after?: number
          readonly follow?: boolean
        }): Stream.Stream<LogItem> =>
          Stream.unwrap(
            Effect.gen(function* () {
              let sequence = input.after ?? -1
              const readThrough = (through: number): Stream.Stream<Event.Payload> =>
                Stream.paginate(sequence, (cursor) =>
                  readAfter(input.aggregateID, cursor, { through, limit: logReadPageSize }).pipe(
                    Effect.tap((page) =>
                      Effect.sync(() => {
                        sequence = page.seq ?? sequence
                      }),
                    ),
                    Effect.map(
                      (page) =>
                        [
                          page.events,
                          page.seq !== undefined && page.seq < through ? Option.some(page.seq) : Option.none<number>(),
                        ] as const,
                    ),
                  ),
                )
              // Subscribing before the historical read means events committed during
              // replay either appear in the read or arrive through a post-marker wake.
              const wakes = input.follow ? yield* subscribeDurable(input.aggregateID) : undefined
              const target = yield* latestSequence(db, input.aggregateID)
              const marker: EventLog.Synced = {
                type: "log.synced",
                aggregateID: input.aggregateID,
                ...(target >= 0 ? { seq: Event.Seq.make(target) } : {}),
              }
              const replay: Stream.Stream<LogItem> = readThrough(target).pipe(Stream.concat(Stream.make(marker)))
              if (!wakes) return replay
              const live: Stream.Stream<LogItem> = Stream.fromSubscription(wakes).pipe(
                Stream.mapEffect(() => latestSequence(db, input.aggregateID)),
                Stream.filter((target) => target > sequence),
                Stream.flatMap((target) => readThrough(target)),
              )
              return Stream.concat(replay, live)
            }),
          )

        const listen = (listener: Subscriber, options?: DeliveryOptions): Effect.Effect<Unsubscribe> =>
          Effect.sync(() => {
            const state: Listener = {
              subscriber: listener,
              capacity: capacityOf(options),
              onDrop: options?.onDrop,
              queue: [],
              draining: false,
              closed: false,
              dropped: 0,
            }
            listeners.add(state)
            // Identity-based and idempotent: unsubscribing twice is safe, and
            // unsubscribing one registration never removes another.
            return Effect.sync(() => {
              if (state.closed) return
              state.closed = true
              state.queue.length = 0
              listeners.delete(state)
            })
          })

        const project = <D extends Event.Definition>(
          definition: D,
          projector: Subscriber<D>,
        ): Effect.Effect<Unsubscribe> =>
          Effect.sync(() => {
            const key = definition.durable
              ? versionedType(definition.type, definition.durable.version)
              : definition.type
            const list = projectors.get(key) ?? []
            const registered: Subscriber = (event) => projector(event as Event.Payload<D>)
            list.push(registered)
            projectors.set(key, list)
            let removed = false
            return Effect.sync(() => {
              if (removed) return
              removed = true
              const current = projectors.get(key)
              const index = current?.indexOf(registered) ?? -1
              if (index >= 0) current?.splice(index, 1)
            })
          })

        return Service.of({
          publish,
          publishAll,
          subscribe,
          log,
          listen,
          project,
          replay,
          remove,
          claim,
        })
      }),
    ),
  })
}

export const node = configured()
