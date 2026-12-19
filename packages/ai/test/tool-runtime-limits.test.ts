import { describe, expect, test } from "bun:test"
import { Effect, Logger, Schema } from "effect"
import { StreamEvent, ToolCallPart, ToolFailure, ToolRuntime, tool } from "../src/effect.js"

const call = (name: string, input: unknown = {}) => ToolCallPart.make({ id: `call_${name}`, name, input })

const flaky = (succeedOn: number, result = "recovered") => {
  let calls = 0
  const value = tool({
    name: "flaky",
    description: "Fails until the configured attempt.",
    input: Schema.Struct({}),
    output: Schema.String,
    execute: () =>
      Effect.suspend(() => {
        calls += 1
        return calls >= succeedOn
          ? Effect.succeed(result)
          : Effect.fail(new ToolFailure({ message: "temporary outage" }))
      }),
  })
  return { value, calls: () => calls }
}

describe("tool runtime limits", () => {
  test("times out a tool with a clear message", async () => {
    const slow = {
      ...tool({
        name: "slow",
        description: "Never finishes.",
        input: Schema.Struct({}),
        output: Schema.String,
        execute: () => Effect.never,
      }),
      timeoutMs: 10,
    }

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([slow], call("slow")))

    expect(dispatched.result).toEqual({ type: "error", value: 'Tool "slow" timed out after 10ms' })
    expect(dispatched.failure).toEqual({
      tool: "slow",
      message: 'Tool "slow" timed out after 10ms',
      cause: expect.anything(),
      attempts: 1,
      timedOut: true,
    })
  })

  test("retries an idempotent tool once on a transient failure", async () => {
    const { value, calls } = flaky(2)
    const idempotent = { ...value, idempotent: true }

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([idempotent], call("flaky")))

    expect(dispatched.result).toEqual({ type: "text", value: "recovered" })
    expect(dispatched.failure).toBeUndefined()
    expect(calls()).toBe(2)
  })

  test("honors idempotency declared in a tool's options", async () => {
    const { value, calls } = flaky(2)
    const idempotent = { ...value, options: { codemode: { idempotent: true } } }

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([idempotent], call("flaky")))

    expect(dispatched.result).toEqual({ type: "text", value: "recovered" })
    expect(calls()).toBe(2)
  })

  test("does not retry a non-idempotent tool", async () => {
    const { value, calls } = flaky(2)

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([value], call("flaky")))

    expect(dispatched.result).toEqual({ type: "error", value: "temporary outage" })
    expect(dispatched.failure).toMatchObject({ tool: "flaky", message: "temporary outage", attempts: 1 })
    expect(calls()).toBe(1)
  })

  test("keeps the tool name and cause on a failure result", async () => {
    const cause = new Error("backend unavailable")
    const broken = tool({
      name: "broken",
      description: "Fails with a cause.",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: () => Effect.fail(new ToolFailure({ message: "lookup failed", error: cause })),
    })

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([broken], call("broken")))

    expect(dispatched.result).toEqual({ type: "error", value: "lookup failed" })
    expect(dispatched.failure).toMatchObject({
      tool: "broken",
      message: "lookup failed",
      attempts: 1,
      timedOut: false,
    })
    expect(dispatched.failure?.cause).toBe(cause)
  })

  test("logs a warning when a tool exceeds its slow threshold", async () => {
    const warnings: string[] = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel !== "Warn") return
      warnings.push(String(Array.isArray(entry.message) ? entry.message[0] : entry.message))
    })
    const slow = {
      ...tool({
        name: "sluggish",
        description: "Takes a while.",
        input: Schema.Struct({}),
        output: Schema.String,
        execute: () => Effect.sleep(20).pipe(Effect.as("done")),
      }),
      slowThresholdMs: 5,
    }

    const dispatched = await Effect.runPromise(
      ToolRuntime.dispatch([slow], call("sluggish")).pipe(Effect.provide(Logger.layer([logger]))),
    )

    expect(dispatched.result).toEqual({ type: "text", value: "done" })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('Tool "sluggish" took')
    expect(warnings[0]).toContain("slow-tool threshold")
  })

  test("leaves a normal call unchanged", async () => {
    const greet = tool({
      name: "greet",
      description: "Return a greeting.",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: () => Effect.succeed("hello"),
    })

    const dispatched = await Effect.runPromise(ToolRuntime.dispatch([greet], call("greet")))

    expect(dispatched).toEqual({
      result: { type: "text", value: "hello" },
      events: [
        StreamEvent.toolResult({
          id: "call_greet",
          name: "greet",
          result: { type: "text", value: "hello" },
        }),
      ],
    })
    expect(dispatched.failure).toBeUndefined()
  })
})
