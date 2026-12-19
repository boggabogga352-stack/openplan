import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import { Bus } from "@openplan/core/bus"
import { Database } from "@openplan/core/database/database"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Event } from "@openplan/schema/event"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node])))

const Message = Bus.ephemeral({
  type: "test.delivery.message",
  schema: { text: Schema.String },
})

const textOf = (event: Event.Payload) => (event.data as { readonly text: string }).text

describe("Bus delivery", () => {
  it.effect("a throwing subscriber does not prevent others from receiving", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const received = new Array<string>()
      yield* bus.listen(() => {
        throw new Error("subscriber exploded")
      })
      yield* bus.listen((event) => Effect.sync(() => received.push(textOf(event))))

      yield* bus.publish(Message, { text: "hello" })

      expect(received).toEqual(["hello"])
    }),
  )

  it.effect("preserves order per subscriber when it falls behind", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const received = new Array<string>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* bus.listen((event) =>
        Effect.gen(function* () {
          const text = textOf(event)
          received.push(text)
          if (text !== "first") return
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }),
      )

      const slow = yield* bus.publish(Message, { text: "first" }).pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      // The subscriber is still busy with "first": these queue behind it in order.
      yield* bus.publish(Message, { text: "second" })
      yield* bus.publish(Message, { text: "third" })
      expect(received).toEqual(["first"])

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(slow)
      expect(received).toEqual(["first", "second", "third"])
    }),
  )

  it.effect("a slow subscriber drops with a counter instead of blocking the publisher", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const received = new Array<string>()
      const dropped = new Array<number>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* bus.listen(
        (event) =>
          Effect.gen(function* () {
            const text = textOf(event)
            received.push(text)
            if (text !== "first") return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }),
        { capacity: 2, onDrop: (count) => dropped.push(count) },
      )

      const slow = yield* bus.publish(Message, { text: "first" }).pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      // The subscriber is still busy: two events fit the queue, the rest are
      // dropped and counted, and none of these publishes wait for the handler.
      yield* Effect.forEach(["second", "third", "fourth", "fifth", "sixth"], (text) => bus.publish(Message, { text }), {
        discard: true,
      })

      expect(received).toEqual(["first"])
      expect(dropped).toEqual([1, 2, 3])

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(slow)
      expect(received).toEqual(["first", "second", "third"])
    }),
  )

  it.effect("counts drops for a slow stream subscriber without blocking the publisher", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const received = new Array<string>()
      const dropped = new Array<number>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const subscription = yield* bus.subscribe(Message, { capacity: 2, onDrop: (count) => dropped.push(count) }).pipe(
        Stream.take(3),
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const text = textOf(event)
            received.push(text)
            if (text !== "first") return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* bus.publish(Message, { text: "first" })
      yield* Deferred.await(entered)

      yield* Effect.forEach(["second", "third", "fourth", "fifth", "sixth"], (text) => bus.publish(Message, { text }), {
        discard: true,
      })

      expect(received).toEqual(["first"])
      expect(dropped).toEqual([1, 2, 3])

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(subscription)
      expect(received).toEqual(["first", "second", "third"])
    }),
  )

  it.effect("unsubscribe twice is safe and leaves other registrations alone", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const received = new Array<string>()
      const handler = (event: Event.Payload) => Effect.sync(() => received.push(textOf(event)))

      const first = yield* bus.listen(handler)
      const second = yield* bus.listen(handler)
      yield* bus.publish(Message, { text: "before" })
      expect(received).toEqual(["before", "before"])

      yield* first
      yield* first
      yield* bus.publish(Message, { text: "after" })
      expect(received).toEqual(["before", "before", "after"])

      yield* second
      yield* second
      yield* bus.publish(Message, { text: "gone" })
      expect(received).toEqual(["before", "before", "after"])
    }),
  )

  it.effect("delivers concurrent publishes to every subscriber", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const left = new Array<string>()
      const right = new Array<string>()
      yield* bus.listen((event) => Effect.sync(() => left.push(textOf(event))))
      yield* bus.listen((event) => Effect.sync(() => right.push(textOf(event))))

      const texts = Array.from({ length: 32 }, (_, index) => `event-${index}`)
      yield* Effect.forEach(texts, (text) => bus.publish(Message, { text }), {
        discard: true,
        concurrency: "unbounded",
      })

      expect([...left].sort()).toEqual([...texts].sort())
      expect([...right].sort()).toEqual([...texts].sort())
    }),
  )
})
