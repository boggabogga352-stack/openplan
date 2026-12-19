import { describe, expect } from "bun:test"
import { ToolFailure } from "@openplan/ai/effect"
import { Batch } from "@openplan/core/tool/batch"
import { Deferred, Effect, Exit, Ref } from "effect"
import { it } from "./lib/effect"

describe("Batch.run", () => {
  it.effect("returns items in submission order and counts every success", () =>
    Effect.gen(function* () {
      const result = yield* Batch.run({
        inputs: ["alpha", "beta", "gamma"],
        run: (input) => Effect.succeed(`out:${input}`),
      })

      expect(result.succeeded).toBe(3)
      expect(result.failed).toBe(0)
      expect(result.items).toEqual([
        { index: 0, ok: true, output: "out:alpha" },
        { index: 1, ok: true, output: "out:beta" },
        { index: 2, ok: true, output: "out:gamma" },
      ])
    }),
  )

  it.effect("collects a failing item without aborting the rest of the batch", () =>
    Effect.gen(function* () {
      const result = yield* Batch.run({
        inputs: [0, 1, 2, 3],
        run: (input) =>
          input === 2
            ? Effect.fail(new ToolFailure({ message: `cannot read item ${input}` }))
            : Effect.succeed(`item-${input}`),
      })

      expect(result.succeeded).toBe(3)
      expect(result.failed).toBe(1)
      expect(result.items[2]).toEqual({ index: 2, ok: false, error: "cannot read item 2" })
      expect(result.items.filter((item) => item.ok).map((item) => item.output)).toEqual([
        "item-0",
        "item-1",
        "item-3",
      ])
    }),
  )

  it.effect("preserves submission order when an earlier item finishes last", () =>
    Effect.gen(function* () {
      // A Deferred stands in for a sleep so the slow item is guaranteed to
      // finish after the fast one without any wall-clock dependency.
      const slow = yield* Deferred.make<void>()
      const finished = yield* Ref.make<ReadonlyArray<number>>([])
      const result = yield* Batch.run({
        inputs: ["slow", "fast"],
        run: (input, index) =>
          index === 0
            ? Effect.gen(function* () {
                yield* Deferred.await(slow)
                yield* Ref.update(finished, (seen) => [...seen, index])
                return `done:${input}`
              })
            : Effect.gen(function* () {
                yield* Ref.update(finished, (seen) => [...seen, index])
                yield* Deferred.succeed(slow, void 0)
                return `done:${input}`
              }),
      })

      expect(yield* Ref.get(finished)).toEqual([1, 0])
      expect(result.items.map((item) => item.index)).toEqual([0, 1])
      expect(result.items[0]?.output).toBe("done:slow")
      expect(result.items[1]?.output).toBe("done:fast")
      expect(result.succeeded).toBe(2)
      expect(result.failed).toBe(0)
    }),
  )

  it.effect("never runs more than the configured concurrency at once", () =>
    Effect.gen(function* () {
      const inFlight = yield* Ref.make(0)
      const peak = yield* Ref.make(0)
      const pair = yield* Deferred.make<void>()
      const result = yield* Batch.run({
        inputs: [0, 1, 2, 3, 4, 5],
        concurrency: 2,
        run: (input) =>
          Effect.gen(function* () {
            const current = yield* Ref.updateAndGet(inFlight, (count) => count + 1)
            yield* Ref.update(peak, (max) => Math.max(max, current))
            if (current === 2) yield* Deferred.succeed(pair, void 0)
            if (input < 2) yield* Deferred.await(pair)
            yield* Ref.update(inFlight, (count) => count - 1)
            return `item-${input}`
          }),
      })

      expect(yield* Ref.get(peak)).toBe(2)
      expect(yield* Ref.get(inFlight)).toBe(0)
      expect(result.succeeded).toBe(6)
      expect(result.failed).toBe(0)
    }),
  )

  it.effect("reports a thrown plain Error as a failed item instead of a defect", () =>
    Effect.gen(function* () {
      const result = yield* Batch.run({
        inputs: ["ok", "bad"],
        run: (input) =>
          input === "bad"
            ? Effect.try({
                try: (): string => {
                  throw new Error("plain boom")
                },
                catch: (error) => error as Error,
              }).pipe(Effect.mapError((error) => error as unknown as ToolFailure))
            : Effect.succeed("fine"),
      })

      expect(result.succeeded).toBe(1)
      expect(result.failed).toBe(1)
      expect(result.items[0]?.output).toBe("fine")
      expect(result.items[1]).toEqual({ index: 1, ok: false, error: "plain boom" })
    }),
  )
})

describe("Batch.guardSize", () => {
  it.effect("rejects batches above MAX_ITEMS and accepts exactly MAX_ITEMS", () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* Batch.guardSize(Batch.MAX_ITEMS).pipe(Effect.exit))).toBe(true)

      const failure = yield* Batch.guardSize(Batch.MAX_ITEMS + 1).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(ToolFailure)
      expect(failure.message).toContain(String(Batch.MAX_ITEMS))
      expect(failure.message).toContain(String(Batch.MAX_ITEMS + 1))
    }),
  )
})

describe("Batch.summarize", () => {
  it.effect("renders one line per item with counts and failure reasons", () =>
    Effect.sync(() => {
      const text = Batch.summarize(
        {
          items: [
            { index: 0, ok: true, output: "alpha" },
            { index: 1, ok: false, error: "missing file" },
            { index: 2, ok: true, output: "gamma" },
          ],
          succeeded: 2,
          failed: 1,
        },
        "read",
      )

      expect(text.split("\n")).toEqual([
        "read: 2 succeeded, 1 failed.",
        "- [0] ok: alpha",
        "- [1] failed: missing file",
        "- [2] ok: gamma",
      ])
    }),
  )
})