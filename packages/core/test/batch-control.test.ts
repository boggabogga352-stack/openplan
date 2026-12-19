import { describe, expect } from "bun:test"
import { ToolFailure } from "@openplan/ai/effect"
import { Batch } from "@openplan/core/tool/batch"
import { Cause, Deferred, Effect, Exit, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

describe("Batch.run control options", () => {
  it.effect("failFast stops launching after the first failure and marks the rest skipped", () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<ReadonlyArray<number>>([])
      const result = yield* Batch.run({
        inputs: [0, 1, 2, 3, 4],
        concurrency: 1,
        failFast: true,
        run: (input, index) =>
          Effect.gen(function* () {
            yield* Ref.update(started, (seen) => [...seen, index])
            return yield* input === 1
              ? Effect.fail(new ToolFailure({ message: "first failure" }))
              : Effect.succeed(`item-${input}`)
          }),
      })

      expect(yield* Ref.get(started)).toEqual([0, 1])
      expect(result.succeeded).toBe(1)
      expect(result.failed).toBe(1)
      expect(result.items[0]).toEqual({ index: 0, ok: true, output: "item-0" })
      expect(result.items[1]).toEqual({ index: 1, ok: false, error: "first failure" })
      expect(result.items.slice(2)).toEqual([
        { index: 2, ok: false, skipped: true },
        { index: 3, ok: false, skipped: true },
        { index: 4, ok: false, skipped: true },
      ])
      expect(Batch.summarize(result, "read")).toBe(
        [
          "read: 1 succeeded, 1 failed, 3 skipped.",
          "- [0] ok: item-0",
          "- [1] failed: first failure",
          "- [2] skipped",
          "- [3] skipped",
          "- [4] skipped",
        ].join("\n"),
      )
    }),
  )

  it.effect("without failFast every item runs even after a failure", () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<ReadonlyArray<number>>([])
      const result = yield* Batch.run({
        inputs: [0, 1, 2, 3, 4],
        concurrency: 1,
        run: (input, index) =>
          Effect.gen(function* () {
            yield* Ref.update(started, (seen) => [...seen, index])
            return yield* input === 1
              ? Effect.fail(new ToolFailure({ message: "first failure" }))
              : Effect.succeed(`item-${input}`)
          }),
      })

      expect(yield* Ref.get(started)).toEqual([0, 1, 2, 3, 4])
      expect(result.succeeded).toBe(4)
      expect(result.failed).toBe(1)
      expect(result.items.some((item) => item.skipped === true)).toBe(false)
      expect(result.items.map((item) => item.index)).toEqual([0, 1, 2, 3, 4])
    }),
  )

  it.effect("retry turns a fail-twice-then-succeed item into ok with three tries", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const result = yield* Batch.run({
        inputs: ["flaky"],
        retry: { attempts: 2 },
        run: () =>
          Effect.gen(function* () {
            const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1)
            return yield* attempt < 3
              ? Effect.fail(new ToolFailure({ message: `flaky attempt ${attempt}` }))
              : Effect.succeed("finally")
          }),
      })

      expect(yield* Ref.get(attempts)).toBe(3)
      expect(result.succeeded).toBe(1)
      expect(result.failed).toBe(0)
      expect(result.items[0]).toEqual({ index: 0, ok: true, output: "finally" })
    }),
  )

  it.effect("retry respects the attempt ceiling and still reports the last failure", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const result = yield* Batch.run({
        inputs: ["doomed"],
        retry: { attempts: 2 },
        run: () =>
          Effect.gen(function* () {
            const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1)
            return yield* Effect.fail(new ToolFailure({ message: `attempt ${attempt} failed` }))
          }),
      })

      expect(yield* Ref.get(attempts)).toBe(3)
      expect(result.succeeded).toBe(0)
      expect(result.failed).toBe(1)
      expect(result.items[0]).toEqual({ index: 0, ok: false, error: "attempt 3 failed" })
    }),
  )

  it.effect("retry never retries a non-ToolFailure defect", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const exit = yield* Batch.run({
        inputs: ["boom"],
        retry: { attempts: 2 },
        run: () =>
          Effect.gen(function* () {
            yield* Ref.update(attempts, (count) => count + 1)
            return yield* Effect.die(new Error("defect boom"))
          }),
      }).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.prettyErrors(exit.cause).join("\n")).toContain("defect boom")
      }
      expect(yield* Ref.get(attempts)).toBe(1)
    }),
  )

  it.effect("retry never retries a typed failure that is not a ToolFailure", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const result = yield* Batch.run({
        inputs: ["foreign"],
        retry: { attempts: 2 },
        run: () =>
          Effect.gen(function* () {
            yield* Ref.update(attempts, (count) => count + 1)
            return yield* Effect.fail(new Error("foreign failure") as unknown as ToolFailure)
          }),
      })

      expect(yield* Ref.get(attempts)).toBe(1)
      expect(result.items[0]).toEqual({ index: 0, ok: false, error: "foreign failure" })
    }),
  )

  it.effect("timeout fails only the slow item while its siblings succeed", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const hang = yield* Deferred.make<void>()
      const fiber = yield* Batch.run({
        inputs: ["slow", "fast"],
        timeoutMs: 1000,
        run: (input) =>
          input === "slow"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(started, void 0)
                yield* Deferred.await(hang)
                return "never"
              })
            : Effect.succeed("on time"),
      }).pipe(Effect.forkChild)
      // The timeout timer is armed before the item body, so once the body has
      // signalled, the sleeper is registered and one adjustment settles it.
      yield* Deferred.await(started)
      yield* TestClock.adjust("1000 millis")
      const result = yield* Fiber.join(fiber)

      expect(result.succeeded).toBe(1)
      expect(result.failed).toBe(1)
      expect(result.items[0]?.ok).toBe(false)
      expect(result.items[0]?.error).toContain("1000ms")
      expect(result.items[1]).toEqual({ index: 1, ok: true, output: "on time" })
    }),
  )

  it.effect("retry waits through the virtual clock between tries", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const fiber = yield* Batch.run({
        inputs: ["flaky"],
        retry: { attempts: 2, delayMs: 100 },
        run: () =>
          Effect.gen(function* () {
            const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1)
            return yield* attempt < 3
              ? Effect.fail(new ToolFailure({ message: `flaky attempt ${attempt}` }))
              : Effect.succeed("finally")
          }),
      }).pipe(Effect.forkChild)
      // Advance in steps, yielding between them, so each retry delay is settled
      // on the virtual clock rather than by wall-clock time.
      const advance = Effect.forEach(
        Array.from({ length: 20 }, (_, index) => index),
        () => TestClock.adjust("100 millis").pipe(Effect.andThen(Effect.yieldNow)),
        { discard: true },
      )
      const result = yield* Effect.raceFirst(Fiber.join(fiber), advance.pipe(Effect.andThen(Effect.die("clock driver exhausted"))))

      expect(yield* Ref.get(attempts)).toBe(3)
      expect(result.items[0]).toEqual({ index: 0, ok: true, output: "finally" })
    }),
  )

  it.effect("defaults are unchanged: no options runs everything and reports no skipped items", () =>
    Effect.gen(function* () {
      const result = yield* Batch.run({
        inputs: ["alpha", "beta", "gamma"],
        run: (input) =>
          input === "beta"
            ? Effect.fail(new ToolFailure({ message: "cannot read beta" }))
            : Effect.succeed(`out:${input}`),
      })

      expect(result.succeeded).toBe(2)
      expect(result.failed).toBe(1)
      expect(result.items).toEqual([
        { index: 0, ok: true, output: "out:alpha" },
        { index: 1, ok: false, error: "cannot read beta" },
        { index: 2, ok: true, output: "out:gamma" },
      ])
      expect(Batch.summarize(result, "read")).toBe(
        ["read: 2 succeeded, 1 failed.", "- [0] ok: out:alpha", "- [1] failed: cannot read beta", "- [2] ok: out:gamma"].join(
          "\n",
        ),
      )
    }),
  )
})