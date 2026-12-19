import { describe, expect, test } from "bun:test"
import { BudgetError, BudgetExceeded, makeGovernor, ROOT, type Governor } from "@openplan/core/autonomy/budget/index"

function exceeded(run: () => unknown): BudgetExceeded {
  try {
    run()
  } catch (error) {
    if (error instanceof BudgetExceeded) return error
    throw error
  }
  throw new Error("Expected a BudgetExceeded")
}

function refused(run: () => unknown): BudgetError {
  try {
    run()
  } catch (error) {
    if (error instanceof BudgetError) return error
    throw error
  }
  throw new Error("Expected a BudgetError")
}

describe("Autonomy budget governor", () => {
  test("grants a child a share of the parent's remaining budget", () => {
    const governor = makeGovernor({ tokens: 100, ms: 1_000, calls: 10, cost: 2 })

    expect(governor.open("worker", 0.25)).toEqual({ tokens: 25, ms: 250, calls: 2, cost: 0.5 })
    expect(governor.open("worker/scout", 0.5)).toEqual({ tokens: 12, ms: 125, calls: 1, cost: 0.25 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 100, ms: 1_000, calls: 10, cost: 2 })
  })

  test("refuses a spend beyond the child's share without mutating anything", () => {
    const governor = makeGovernor({ tokens: 100 })
    governor.open("worker", 0.4)
    governor.spend("worker", { tokens: 15 })
    const before = governor.snapshot()

    const error = exceeded(() => governor.spend("worker", { tokens: 26 }))

    expect(error.label).toBe("worker")
    expect(error.dimension).toBe("tokens")
    expect(error.requested).toBe(26)
    expect(error.available).toBe(25)
    expect(governor.snapshot()).toEqual(before)
    expect(governor.spend("worker", { tokens: 25 })).toEqual({ tokens: 0 })
  })

  test("rolls spend up to every ancestor", () => {
    const governor = makeGovernor({ tokens: 1_000 })
    governor.open("planner", 0.5)
    governor.open("planner/researcher", 0.5)

    expect(governor.spend("planner/researcher", { tokens: 250 })).toEqual({ tokens: 0 })
    expect(governor.remaining("planner/researcher")).toEqual({ tokens: 0 })
    expect(governor.remaining("planner")).toEqual({ tokens: 250 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 750 })

    governor.spend("planner", { tokens: 100 })

    expect(governor.remaining("planner")).toEqual({ tokens: 150 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 650 })
    const snapshot = governor.snapshot()
    expect(snapshot.find((entry) => entry.label === "planner")?.consumed).toEqual({ tokens: 350 })
    expect(snapshot.find((entry) => entry.label === "planner/researcher")?.consumed).toEqual({ tokens: 250 })
    expect(snapshot.find((entry) => entry.label === ROOT)?.consumed).toEqual({ tokens: 350 })
  })

  test("keeps three nested levels consistent", () => {
    const governor = makeGovernor({ tokens: 800 })

    expect(governor.open("a", 0.5)).toEqual({ tokens: 400 })
    expect(governor.open("a/b", 0.5)).toEqual({ tokens: 200 })
    expect(governor.open("a/b/c", 0.5)).toEqual({ tokens: 100 })

    governor.spend("a/b/c", { tokens: 60 })

    expect(governor.remaining("a/b/c")).toEqual({ tokens: 40 })
    expect(governor.remaining("a/b")).toEqual({ tokens: 140 })
    expect(governor.remaining("a")).toEqual({ tokens: 340 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 740 })

    const parents = Object.fromEntries(governor.snapshot().map((entry) => [entry.label, entry.parent]))
    expect(parents).toEqual({ [ROOT]: null, a: ROOT, "a/b": "a", "a/b/c": "a/b" })

    const error = exceeded(() => governor.spend("a", { tokens: 201 }))
    expect(error.label).toBe("a")
    expect(error.available).toBe(200)
  })

  test("closing releases the unused grant and freezes the budget", () => {
    const governor = makeGovernor({ tokens: 100 })
    governor.open("worker", 0.5)
    governor.spend("worker", { tokens: 10 })

    expect(governor.close("worker")).toEqual({ tokens: 40 })
    expect(governor.close("worker")).toEqual({})
    expect(governor.close("never-opened")).toEqual({})
    expect(governor.remaining("worker")).toEqual({ tokens: 40 })
    expect(() => governor.spend("worker", { tokens: 1 })).toThrow(BudgetError)
    expect(() => governor.open("worker", 0.5)).toThrow(BudgetError)

    expect(governor.open("finisher", 0.5)).toEqual({ tokens: 45 })
  })

  test("reports remaining accurately, with unbounded dimensions omitted", () => {
    const governor = makeGovernor({ tokens: 100, cost: 1 })
    governor.open("a", 0.5)
    governor.spend("a", { tokens: 20, cost: 0.25 })

    expect(governor.remaining("a")).toEqual({ tokens: 30, cost: 0.25 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 80, cost: 0.75 })
    expect(Object.keys(governor.remaining(ROOT))).toEqual(["tokens", "cost"])

    expect(governor.open("a/b", 0.5)).toEqual({ tokens: 15, cost: 0.125 })
    expect(governor.remaining("a")).toEqual({ tokens: 30, cost: 0.25 })
    expect(governor.remaining("a/b")).toEqual({ tokens: 15, cost: 0.125 })

    governor.spend("a/b", { tokens: 5, cost: 0.125 })

    expect(governor.remaining("a/b")).toEqual({ tokens: 10, cost: 0 })
    expect(governor.remaining("a")).toEqual({ tokens: 25, cost: 0.125 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 75, cost: 0.625 })
  })

  test("reserves the root's remaining budget from its own direct spend", () => {
    const governor = makeGovernor({ tokens: 100 })
    governor.spend(ROOT, { tokens: 30 })
    governor.open("a", 1)

    expect(governor.remaining(ROOT)).toEqual({ tokens: 70 })
    expect(governor.open("b", 1)).toEqual({ tokens: 0 })

    const error = exceeded(() => governor.spend(ROOT, { tokens: 1 }))
    expect(error.label).toBe(ROOT)
    expect(error.available).toBe(0)

    governor.spend("a", { tokens: 70 })
    expect(governor.remaining(ROOT)).toEqual({ tokens: 0 })
    expect(exceeded(() => governor.spend("a", { tokens: 1 })).available).toBe(0)
  })

  test("refuses a multi-dimension spend atomically", () => {
    const governor = makeGovernor({ tokens: 100, calls: 10 })
    governor.open("a", 0.5)
    const before = governor.snapshot()

    const error = exceeded(() => governor.spend("a", { tokens: 1, calls: 6 }))

    expect(error.dimension).toBe("calls")
    expect(error.requested).toBe(6)
    expect(error.available).toBe(5)
    expect(governor.snapshot()).toEqual(before)
    expect(governor.spend("a", { tokens: 1, calls: 5 })).toEqual({ tokens: 49, calls: 0 })
  })

  test("makes open and close idempotent-safe", () => {
    const governor = makeGovernor({ tokens: 100 })

    expect(governor.open("a", 0.5)).toEqual({ tokens: 50 })
    expect(governor.open("a", 0.5)).toEqual({ tokens: 50 })
    expect(governor.open("b", 1)).toEqual({ tokens: 50 })

    expect(governor.close("a")).toEqual({ tokens: 50 })
    expect(governor.close("a")).toEqual({})
    expect(governor.open("b", 1)).toEqual({ tokens: 50 })
  })

  test("is deterministic and label-sorted regardless of open order", () => {
    const first: Governor = makeGovernor({ tokens: 100 })
    const second: Governor = makeGovernor({ tokens: 100 })

    first.open("b", 0)
    first.open("a", 0)
    first.open("a/x", 0)
    first.close("b")

    second.open("a", 0)
    second.open("b", 0)
    second.open("a/x", 0)
    second.close("b")

    const snapshot = first.snapshot()
    expect(snapshot.map((entry) => entry.label)).toEqual([ROOT, "a", "a/x", "b"])
    expect(snapshot).toEqual(first.snapshot())
    expect(snapshot).toEqual(second.snapshot())
    expect(snapshot.find((entry) => entry.label === "b")?.open).toBe(false)
  })

  test("rejects malformed usage with a typed error", () => {
    const governor = makeGovernor({ tokens: 10 })

    expect(() => governor.open("", 0.5)).toThrow(BudgetError)
    expect(() => governor.open("a//b", 0.5)).toThrow(BudgetError)
    expect(() => governor.open("a", 1.5)).toThrow(BudgetError)
    expect(() => governor.open("missing/child", 0.5)).toThrow(BudgetError)
    expect(() => governor.spend("missing", { tokens: 1 })).toThrow(BudgetError)
    expect(() => governor.spend(ROOT, { tokens: -1 })).toThrow(BudgetError)
    expect(refused(() => governor.close(ROOT)).reason).toBe("root")
  })
})