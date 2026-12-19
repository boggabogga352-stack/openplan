import { describe, expect, test } from "bun:test"
import { Agent } from "@openplan/core/agent"
import { Bus } from "@openplan/core/bus"
import { Event } from "@openplan/schema/event"
import { Effect, Fiber, Stream } from "effect"
import { advance } from "../../core/test/lib/clock"
import { it } from "../../core/test/lib/effect"
import { EventFeed } from "../src/event-feed"

const event = (id: string): Event.Payload<typeof Agent.Event.Updated> => ({
  id: Event.ID.make(`evt_${id}`),
  created: Date.now(),
  type: Agent.Event.Updated.type,
  data: {},
})

function makeSource() {
  let subscriber: Bus.Subscriber | undefined
  return {
    observe: (next: Bus.Subscriber) =>
      Effect.sync(() => {
        subscriber = next
        return Effect.sync(() => {
          if (subscriber === next) subscriber = undefined
        })
      }),
    publish: (payload: Event.Payload) => Effect.suspend(() => (subscriber ? subscriber(payload) : Effect.void)),
  }
}

const until = Effect.fnUntraced(function* (condition: () => boolean) {
  while (!condition()) yield* Effect.yieldNow
})

const collect = (stream: Stream.Stream<string, EventFeed.Error>, count: number) =>
  stream.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((frames) => Array.from(frames)),
  )

describe("EventFeed backpressure", () => {
  test("frame encoding stays SSE-compatible", () => {
    const payload = event("wire")
    expect(EventFeed.frame(payload)).toBe(`data: ${JSON.stringify(payload)}\n\n`)
    expect(EventFeed.HeartbeatFrame.startsWith(":")).toBeTrue()
    expect(EventFeed.dropMarker(1)).toBe(": dropped 1 event\n\n")
    expect(EventFeed.dropMarker(3)).toBe(": dropped 3 events\n\n")
  })

  it.effect("a slow subscriber never blocks or drops frames for a fast one", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 8, encode: (payload) => payload.id })
      const slow = yield* feed.subscribe()
      const fast = yield* feed.subscribe()
      const received: string[] = []
      const fastFiber = yield* fast.events.pipe(
        Stream.take(12),
        Stream.runForEach((frame) => Effect.sync(() => received.push(frame))),
        Effect.forkScoped,
      )

      let delivered = 0
      for (const id of [
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
        "ten",
        "eleven",
        "twelve",
      ]) {
        yield* source.publish(event(id))
        delivered += 1
        yield* until(() => received.length === delivered)
      }

      yield* Fiber.join(fastFiber)

      expect(received).toEqual([
        "evt_one",
        "evt_two",
        "evt_three",
        "evt_four",
        "evt_five",
        "evt_six",
        "evt_seven",
        "evt_eight",
        "evt_nine",
        "evt_ten",
        "evt_eleven",
        "evt_twelve",
      ])
      const slowStats = (yield* feed.stats).find((entry) => entry.id === slow.id)
      expect(slowStats?.queued).toBeLessThanOrEqual(8)
      expect(slowStats?.dropped).toBeGreaterThan(0)
      expect((yield* feed.stats).find((entry) => entry.id === fast.id)?.dropped).toBe(0)
    }),
  )

  it.effect("bounds a slow queue and coalesces drops behind a single marker", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 8, encode: (payload) => payload.id })
      const slow = yield* feed.subscribe()

      for (const id of [
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
        "ten",
        "eleven",
        "twelve",
      ])
        yield* source.publish(event(id))

      const stats = yield* feed.stats
      expect(stats).toEqual([{ id: slow.id, types: undefined, queued: 8, dropped: 4 }])

      const frames = yield* collect(slow.events, 9)
      expect(frames).toEqual([
        EventFeed.dropMarker(4),
        "evt_five",
        "evt_six",
        "evt_seven",
        "evt_eight",
        "evt_nine",
        "evt_ten",
        "evt_eleven",
        "evt_twelve",
      ])
      expect((yield* feed.stats)[0]?.dropped).toBe(4)
    }),
  )

  it.effect("emits a keep-alive comment on an idle subscription", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (payload) => payload.type })
      const idle = yield* feed.subscribe()
      const frames: string[] = []
      yield* idle.events.pipe(
        Stream.take(1),
        Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
        Effect.forkScoped,
      )

      yield* advance(() => frames.length > 0)

      expect(frames).toEqual([EventFeed.HeartbeatFrame])
    }),
  )

  it.effect("reports the subscriber count and frees its queue on unsubscribe", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (payload) => payload.type })
      expect(yield* feed.subscriberCount).toBe(0)

      const subscription = yield* Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* feed.subscribe([Agent.Event.Updated.type])
          expect(yield* feed.subscriberCount).toBe(1)
          expect((yield* feed.stats)[0]?.types).toEqual([Agent.Event.Updated.type])
          yield* source.publish(event("queued"))
          expect((yield* feed.stats)[0]?.queued).toBe(1)
          return subscription
        }),
      )

      expect(yield* feed.subscriberCount).toBe(0)
      expect(yield* feed.stats).toEqual([])

      // Re-subscribing does not resurrect the retired stream.
      const next = yield* feed.subscribe()
      expect(next.id).not.toBe(subscription.id)
      expect(yield* feed.subscriberCount).toBe(1)
    }),
  )
})
