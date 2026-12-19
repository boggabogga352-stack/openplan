import { describe, expect, test } from "bun:test"
import { key, LedgerEncodingError, makeLedger, type LedgerRecord } from "@openplan/core/autonomy/ledger/index"

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

function record(ledger: ReturnType<typeof makeLedger>, key: string): LedgerRecord {
  const found = ledger.status(key)
  if (!found) throw new Error(`missing ledger record for ${key}`)
  return found
}

describe("Autonomy idempotency ledger", () => {
  test("runs once when concurrent callers share a key", async () => {
    const gate = deferred<string>()
    const ledger = makeLedger()
    let runs = 0
    const run = () => {
      runs += 1
      return gate.promise
    }

    const first = ledger.once("same", run)
    const second = ledger.once("same", run)

    expect(runs).toBe(1)
    expect(record(ledger, "same")).toEqual({ key: "same", state: "pending", attempts: 1 })

    gate.resolve("result")

    expect(await first).toBe("result")
    expect(await second).toBe("result")
    expect(runs).toBe(1)
    expect(
      await ledger.once("same", () => {
        runs += 1
        return "other"
      }),
    ).toBe("result")
    expect(runs).toBe(1)

    const settled = record(ledger, "same")
    expect(settled.state).toBe("settled")
    expect(settled.attempts).toBe(1)
    expect(settled.resultHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test("keys different tools and inputs apart", () => {
    expect(key("write", { path: "a" })).toBe(key("write", { path: "a" }))
    expect(key("write", { path: "a" })).not.toBe(key("read", { path: "a" }))
    expect(key("write", { path: "a" })).not.toBe(key("write", { path: "b" }))
    expect(key("write", { n: 1 })).not.toBe(key("write", { n: "1" }))
    expect(key("write", { n: 1 })).not.toBe(key("write", { n: true }))
    expect(key("write", [1, 2])).not.toBe(key("write", [2, 1]))
    expect(key("write")).not.toBe(key("write", null))
  })

  test("canonical hashing ignores object key order", () => {
    const left = { z: 1, a: { y: [1, { c: true, b: null }], x: "1" } }
    const right = { a: { x: "1", y: [1, { b: null, c: true }] }, z: 1 }

    expect(key("tool", left)).toBe(key("tool", right))
    expect(key("tool", left)).toBe(key("tool", left))
  })

  test("a failed key can be retried", async () => {
    const ledger = makeLedger()
    let runs = 0

    await expect(
      ledger.once("job", () => {
        runs += 1
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")

    expect(record(ledger, "job")).toEqual({ key: "job", state: "failed", attempts: 1 })

    expect(
      await ledger.once("job", () => {
        runs += 1
        return "ok"
      }),
    ).toBe("ok")

    expect(runs).toBe(2)
    const retried = record(ledger, "job")
    expect(retried.state).toBe("settled")
    expect(retried.attempts).toBe(2)
    expect(retried.resultHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test("an asynchronous failure is retryable", async () => {
    const ledger = makeLedger()

    await expect(
      ledger.once("job", async () => {
        throw new Error("async boom")
      }),
    ).rejects.toThrow("async boom")
    expect(record(ledger, "job").state).toBe("failed")
    expect(await ledger.once("job", async () => "ok")).toBe("ok")
    expect(record(ledger, "job").state).toBe("settled")
  })

  test("a settled key is terminal", async () => {
    const ledger = makeLedger()
    let runs = 0
    const first = { n: 1 }

    expect(
      await ledger.once("done", () => {
        runs += 1
        return first
      }),
    ).toBe(first)
    expect(
      await ledger.once("done", () => {
        runs += 1
        return { n: 2 }
      }),
    ).toBe(first)

    const before = ledger.entries()
    expect(ledger.fail("done", new Error("late")).state).toBe("settled")
    expect(ledger.settle("done", { n: 3 }).state).toBe("settled")
    expect(
      await ledger.once("done", () => {
        runs += 1
        return { n: 4 }
      }),
    ).toBe(first)

    expect(runs).toBe(1)
    expect(ledger.entries()).toEqual(before)
  })

  test("eviction never drops pending entries", async () => {
    const gate = deferred<number>()
    const ledger = makeLedger({ capacity: 1 })
    const pending = ledger.once("pending", () => gate.promise)

    ledger.settle("s1", 1)
    expect(ledger.entries().map((entry) => entry.key)).toEqual(["pending", "s1"])
    expect(record(ledger, "pending").state).toBe("pending")

    ledger.settle("s2", 2)
    expect(ledger.entries().map((entry) => entry.key)).toEqual(["pending", "s2"])
    expect(ledger.status("s1")).toBeUndefined()
    expect(record(ledger, "pending").state).toBe("pending")

    gate.resolve(7)
    expect(await pending).toBe(7)
  })

  test("evicts the least recently used settled entry", async () => {
    const ledger = makeLedger({ capacity: 2 })

    ledger.settle("a", 1)
    ledger.settle("b", 2)
    expect(await ledger.once("a", () => 99)).toBe(1)
    ledger.settle("c", 3)

    expect(ledger.entries().map((entry) => entry.key)).toEqual(["a", "c"])
    expect(ledger.status("b")).toBeUndefined()
  })

  test("eviction keeps failed entries for retry", () => {
    const ledger = makeLedger({ capacity: 1 })

    ledger.fail("failed", new Error("x"))
    ledger.settle("s1", 1)
    ledger.settle("s2", 2)

    expect(record(ledger, "failed").state).toBe("failed")
    expect(ledger.entries().map((entry) => entry.key)).toEqual(["failed", "s2"])
  })

  test("entries are sorted and deterministic", () => {
    const first = makeLedger()
    first.settle("b", { v: 2, u: 1 })
    first.fail("c", new Error("x"))
    first.settle("a", [1, 2])

    const second = makeLedger()
    second.settle("a", [1, 2])
    second.settle("b", { u: 1, v: 2 })
    second.fail("c", new Error("y"))

    expect(first.entries().map((entry) => entry.key)).toEqual(["a", "b", "c"])
    expect(first.entries()).toEqual(second.entries())
    expect(first.entries()).toEqual(first.entries())
    expect(first.entries()[2]).toEqual({ key: "c", state: "failed", attempts: 0 })
  })

  test("settling a pending key resolves waiters and ignores the late run", async () => {
    const gate = deferred<string>()
    const ledger = makeLedger()
    const running = ledger.once("job", () => gate.promise)

    const settled = ledger.settle("job", "external")

    expect(settled.state).toBe("settled")
    expect(settled.attempts).toBe(1)
    expect(await running).toBe("external")

    gate.resolve("late")
    await Promise.resolve()

    expect(await ledger.once("job", () => "never")).toBe("external")
    expect(record(ledger, "job").resultHash).toBe(settled.resultHash)
  })

  test("failing a pending key rejects waiters and permits a retry", async () => {
    const gate = deferred<string>()
    const ledger = makeLedger()
    const running = ledger.once("job", () => gate.promise)

    ledger.fail("job", new Error("manual"))

    await expect(running).rejects.toThrow("manual")
    expect(record(ledger, "job")).toEqual({ key: "job", state: "failed", attempts: 1 })
    expect(await ledger.once("job", () => "retry")).toBe("retry")

    gate.resolve("late")
  })

  test("settles unhashable results without a result hash", async () => {
    const ledger = makeLedger()

    expect(await ledger.once("weird", () => 10n)).toBe(10n)
    expect(record(ledger, "weird")).toEqual({ key: "weird", state: "settled", attempts: 1 })
  })

  test("rejects inputs that cannot be canonicalised", () => {
    expect(() => key("tool", { n: Number.NaN })).toThrow(LedgerEncodingError)
    expect(() => key("tool", 10n)).toThrow(LedgerEncodingError)

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => key("tool", cyclic)).toThrow(LedgerEncodingError)
  })
})
