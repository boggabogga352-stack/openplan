import { describe, expect, test } from "bun:test"
import { Effect, Logger, Ref } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Database } from "@openplan/core/database/database"
import { Bus } from "@openplan/core/bus"
import { EventLogger } from "@openplan/core/event-logger"
import { Agent } from "@openplan/schema/agent"
import { Model } from "@openplan/schema/model"
import { Provider } from "@openplan/schema/provider"
import { Command } from "@openplan/schema/command"
import { Config } from "@openplan/schema/config"
import { McpEvent } from "@openplan/schema/mcp-event"

type Line = { readonly message: string; readonly fields: EventLogger.Fields }
type EventInput = { readonly id: string; readonly type: string; readonly data: Record<string, number> }

const event = (type: string, index: number): EventInput => ({
  id: `evt_${type}_${index}`,
  type,
  data: { index },
})

const harness = async (options?: { readonly limit?: number; readonly windowMs?: number }) => {
  const lines: Line[] = []
  const clock = await Effect.runPromise(Ref.make(0))
  const logger = EventLogger.make({
    ...options,
    now: Ref.get(clock),
    sink: (message, fields) =>
      Effect.sync(() => {
        lines.push({ message, fields })
      }),
  })
  const advance = (ms: number) => Effect.runPromise(Ref.update(clock, (at) => at + ms))
  const send = (events: ReadonlyArray<EventInput>) =>
    Effect.runPromise(Effect.forEach(events, (input) => logger.handle(input), { discard: true }))
  return { lines, logger, advance, send }
}

describe("EventLogger", () => {
  test("events below the limit pass through unchanged", async () => {
    const { lines, logger, send } = await harness({ limit: 5, windowMs: 1_000 })
    const events = [event("agent.updated", 0), event("agent.updated", 1), event("agent.updated", 2)]

    await send(events)

    expect(lines.map((line) => line.message)).toEqual(["event", "event", "event"])
    expect(lines.map((line) => line.fields.event)).toEqual(events)
    expect(lines.map((line) => Object.keys(line.fields))).toEqual([["event"], ["event"], ["event"]])
    expect(await Effect.runPromise(logger.stats)).toEqual([
      {
        kind: "agent.updated",
        seen: 3,
        emitted: 3,
        suppressed: 0,
        windowStart: 0,
        limit: 5,
        windowMs: 1_000,
      },
    ])
  })

  test("pass-through lines keep the payload and add structured annotations", async () => {
    const entries = new Array<ReturnType<typeof Logger.formatStructured.log>>()
    const capture = Logger.map(Logger.formatStructured, (entry) => {
      entries.push(entry)
    })
    const logger = EventLogger.make({ limit: 5, windowMs: 1_000 })
    const input = event("agent.updated", 0)

    await Effect.runPromise(logger.handle(input).pipe(Effect.provide(Logger.layer([capture]))))

    expect(entries).toHaveLength(1)
    expect(entries[0]?.message).toEqual(["event", { event: input }])
    expect(entries[0]?.annotations).toMatchObject({
      kind: "agent.updated",
      eventType: "agent.updated",
      eventID: input.id,
      emitted: 1,
      suppressed: 0,
      limit: 5,
      windowMs: 1_000,
    })
  })

  test("events above the limit are suppressed and counted", async () => {
    const { lines, logger, send } = await harness({ limit: 2, windowMs: 1_000 })
    const events = Array.from({ length: 5 }, (_, index) => event("config.updated", index))

    await send(events)

    expect(lines).toHaveLength(2)
    expect(lines.map((line) => line.fields.event)).toEqual(events.slice(0, 2))
    expect(await Effect.runPromise(logger.stats)).toMatchObject([
      { kind: "config.updated", seen: 5, emitted: 2, suppressed: 3 },
    ])
  })

  test("a summary reports the suppressed count for the completed window", async () => {
    const { lines, logger, advance, send } = await harness({ limit: 1, windowMs: 1_000 })

    await send([event("model.updated", 0), event("model.updated", 1), event("model.updated", 2)])
    expect(lines).toHaveLength(1)

    await advance(1_000)
    await send([event("model.updated", 3)])

    expect(lines).toHaveLength(3)
    expect(lines[1]).toEqual({
      message: "events suppressed",
      fields: {
        kind: "model.updated",
        suppressed: 2,
        windowStart: 0,
        windowEnd: 1_000,
        windowMs: 1_000,
        summary: "2 events suppressed",
      },
    })
    expect(lines[2]?.message).toBe("event")
    expect(await Effect.runPromise(logger.stats)).toMatchObject([{ kind: "model.updated", seen: 1, emitted: 1, suppressed: 0 }])
  })

  test("flush reports pending suppressions and clears their counters", async () => {
    const { lines, logger, send } = await harness({ limit: 1, windowMs: 60_000 })
    await send([event("command.updated", 0), event("command.updated", 1), event("command.updated", 2)])

    const summaries = await Effect.runPromise(logger.flush)

    expect(summaries).toEqual([
      {
        kind: "command.updated",
        suppressed: 2,
        windowStart: 0,
        windowEnd: 0,
        windowMs: 60_000,
        summary: "2 events suppressed",
      },
    ])
    expect(lines.map((line) => line.message)).toEqual(["event", "events suppressed"])
    expect(await Effect.runPromise(logger.stats)).toMatchObject([{ suppressed: 0 }])
    expect(await Effect.runPromise(logger.flush)).toEqual([])
  })

  test("different kinds are limited independently", async () => {
    const { lines, logger, send } = await harness({ limit: 1, windowMs: 1_000 })
    await send([
      event("agent.updated", 0),
      event("agent.updated", 1),
      event("provider.updated", 0),
      event("provider.updated", 1),
      event("provider.updated", 2),
    ])

    expect(lines.map((line) => (line.fields.event as EventInput).type)).toEqual(["agent.updated", "provider.updated"])
    expect(await Effect.runPromise(logger.stats)).toMatchObject([
      { kind: "agent.updated", seen: 2, emitted: 1, suppressed: 1 },
      { kind: "provider.updated", seen: 3, emitted: 1, suppressed: 2 },
    ])
  })

  test("untracked event types are ignored entirely", async () => {
    const { lines, logger, send } = await harness({ limit: 1, windowMs: 1_000 })
    await send([event("session.updated", 0), event("message.part.updated", 1)])

    expect(lines).toEqual([])
    expect(await Effect.runPromise(logger.stats)).toEqual([])
  })

  test("the window resets after the configured duration", async () => {
    const { lines, logger, advance, send } = await harness({ limit: 1, windowMs: 1_000 })
    await send([event("config.updated", 0), event("config.updated", 1)])
    await advance(1_000)
    await send([event("config.updated", 2)])

    expect(lines.map((line) => line.message)).toEqual(["event", "events suppressed", "event"])
    expect(await Effect.runPromise(logger.stats)).toMatchObject([{ seen: 1, emitted: 1, suppressed: 0, windowStart: 1_000 }])
  })

  test("layer logs only the listed updated events", async () => {
    const output = new Array<ReturnType<typeof Logger.formatStructured.log>>()
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      output.push(entry)
    })

    await Effect.gen(function* () {
      const bus = yield* Bus.Service
      yield* bus.publish(Agent.Event.Updated, {})
      yield* bus.publish(Provider.Event.Updated, {})
      yield* bus.publish(Model.Event.Updated, {})
      yield* bus.publish(Command.Event.Updated, {})
      yield* bus.publish(Config.Event.Updated, {})
      yield* bus.publish(McpEvent.StatusChanged, { server: "example" })
    }).pipe(
      Effect.provide(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, EventLogger.node]))),
      Effect.provide(Logger.layer([logger])),
      Effect.scoped,
      Effect.runPromise,
    )

    const logged = output.flatMap((entry) =>
      Array.isArray(entry.message) && entry.message[0] === "event"
        ? [
            {
              event: (entry.message[1] as { event: { type: string } }).event,
              eventType: entry.annotations.eventType,
            },
          ]
        : [],
    )
    expect(logged.map((item) => item.event.type)).toEqual([
      "agent.updated",
      "provider.updated",
      "model.updated",
      "command.updated",
      "config.updated",
    ])
    expect(logged.every((item) => item.eventType === item.event.type)).toBe(true)
  })
})