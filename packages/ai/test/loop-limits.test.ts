import { describe, expect, test } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import { ai, StreamEvent, tool, ToolCallPart, ToolFailure, ToolRuntime } from "../src/effect.js"
import { DEFAULT_TOOL_CONCURRENCY, runTools } from "../src/tool-runtime.js"
import { OpenAIChat } from "../src/protocols/openai-chat.js"
import { TestLLM } from "../src/testing.js"
import { testEffect } from "./lib/effect.js"
import { languageModel } from "./lib/model.js"

const model = languageModel({ id: "fictional-model", provider: "fixture", api: OpenAIChat.api })
const it = testEffect(TestLLM.layer())

const read_file = tool({
  name: "read_file",
  description: "Read a file.",
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.String,
  execute: ({ path }) =>
    path === "missing.txt" ? new ToolFailure({ message: `No such file: ${path}` }) : Effect.succeed("hello"),
})

const collect = (input: { maxSteps?: number; toolConcurrency?: number } = {}) =>
  ai
    .loop({ model, prompt: "Read the file.", tools: [read_file], ...input })
    .pipe(Stream.runCollect, Effect.map((events) => Array.from(events)))

describe("ai.loop limits", () => {
  it.effect("stops after maxSteps even when the model keeps calling tools", () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(
        TestLLM.toolCall("call-1", "read_file", { path: "a.txt" }),
        TestLLM.toolCall("call-2", "read_file", { path: "b.txt" }),
        TestLLM.toolCall("call-3", "read_file", { path: "c.txt" }),
      )

      const events = yield* collect({ maxSteps: 2 })

      // The second step's calls are never run, so a runaway model cannot spend more than `maxSteps` model calls.
      expect(yield* client.requests()).toHaveLength(2)
      expect(events.filter((event) => event.type === "tool-result")).toHaveLength(1)
      expect(events.filter((event) => event.type === "step-finish").map((event) => event.index)).toEqual([0, 1])
      expect(events.at(-1)?.type).toBe("finish")
    }),
  )

  it.effect("runs every step when maxSteps is above the number of steps taken", () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(
        TestLLM.toolCall("call-1", "read_file", { path: "a.txt" }),
        TestLLM.text("The file says hello.", "text-1"),
      )

      const events = yield* collect({ maxSteps: 5 })

      expect(yield* client.requests()).toHaveLength(2)
      expect(events.filter((event) => event.type === "tool-result")).toHaveLength(1)
      expect(events.at(-1)).toEqual(expect.objectContaining({ type: "finish", reason: "stop" }))
    }),
  )

  it.effect("answers a call reported as both a call and an input error once", () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(
        TestLLM.toolCalls(
          StreamEvent.toolCall({ id: "call-1", name: "read_file", input: { path: "a.txt" } }),
          StreamEvent.toolInputError({ id: "call-1", name: "read_file", raw: "{" }),
        ),
        TestLLM.text("The file says hello.", "text-1"),
      )

      const events = yield* collect()

      expect(events.filter((event) => event.type === "tool-result")).toHaveLength(1)
    }),
  )

  it.effect("truncates a huge malformed argument blob in the error it sends back", () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(
        TestLLM.toolCalls(StreamEvent.toolInputError({ id: "call-1", name: "read_file", raw: "x".repeat(5_000) })),
        TestLLM.text("The file says hello.", "text-1"),
      )

      const events = yield* collect()
      const result = events.find((event) => event.type === "tool-result")

      expect(result?.type === "tool-result" && result.result.type === "error" ? result.result.value : "").toContain(
        "truncated",
      )
      expect(
        (result?.type === "tool-result" && result.result.type === "error" ? result.result.value : "").length,
      ).toBeLessThan(1_000)
    }),
  )
})

describe("tool concurrency", () => {
  test("runs at most the requested number of calls at once, in call order", async () => {
    let active = 0
    let peak = 0
    const slow = tool({
      name: "slow",
      description: "Takes a moment.",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: (_input, context) =>
        Effect.gen(function* () {
          active += 1
          peak = Math.max(peak, active)
          yield* Effect.sleep(5)
          active -= 1
          return context.id
        }),
    })
    const calls = Array.from({ length: 8 }, (_, index) => ({
      call: ToolCallPart.make({ id: `call-${index}`, name: "slow", input: {} }),
    }))

    const results = await Effect.runPromise(runTools([slow], calls, 2))

    expect(peak).toBe(2)
    expect(results.map((item) => (item.result.type === "text" ? item.result.value : ""))).toEqual(
      calls.map((item) => item.call.id),
    )
  })

  test("defaults to a bounded fan-out", async () => {
    let active = 0
    let peak = 0
    const slow = tool({
      name: "slow",
      description: "Takes a moment.",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: () =>
        Effect.gen(function* () {
          active += 1
          peak = Math.max(peak, active)
          yield* Effect.sleep(5)
          active -= 1
          return "ok"
        }),
    })
    const calls = Array.from({ length: 32 }, (_, index) => ({
      call: ToolCallPart.make({ id: `call-${index}`, name: "slow", input: {} }),
    }))

    await Effect.runPromise(runTools([slow], calls))

    expect(peak).toBeLessThanOrEqual(DEFAULT_TOOL_CONCURRENCY)
  })
})

describe("tool runtime hints declared in tool options", () => {
  test("honors a timeout declared in the tool's options", async () => {
    const slow = tool({
      name: "slow",
      description: "Never finishes.",
      input: Schema.Struct({}),
      output: Schema.String,
      timeoutMs: 10,
      execute: () => Effect.never,
    })

    const dispatched = await Effect.runPromise(
      ToolRuntime.dispatch([slow], ToolCallPart.make({ id: "call-1", name: "slow", input: {} })),
    )

    expect(dispatched.result).toEqual({ type: "error", value: 'Tool "slow" timed out after 10ms' })
    expect(dispatched.failure?.timedOut).toBe(true)
  })

  test("honors idempotency declared in the tool's options", async () => {
    let calls = 0
    const flaky = tool({
      name: "flaky",
      description: "Fails once.",
      input: Schema.Struct({}),
      output: Schema.String,
      idempotent: true,
      execute: () =>
        Effect.suspend(() => {
          calls += 1
          return calls >= 2 ? Effect.succeed("recovered") : Effect.fail(new ToolFailure({ message: "temporary" }))
        }),
    })

    const dispatched = await Effect.runPromise(
      ToolRuntime.dispatch([flaky], ToolCallPart.make({ id: "call-1", name: "flaky", input: {} })),
    )

    expect(dispatched.result).toEqual({ type: "text", value: "recovered" })
    expect(calls).toBe(2)
  })
})
