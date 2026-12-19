import { describe, expect, test } from "bun:test"
import { Budget } from "../../src/nexus/budget"

describe("Budget", () => {
  test("treats an empty policy as unlimited and always admits", () => {
    const budget = new Budget({})

    expect(budget.reserve({ tokens: 1_000_000, cost: 500 })).toBeDefined()
    expect(budget.spend({ tokens: 1_000_000 }, "worker")).toBe(true)
    expect(budget.ratio()).toBe(0)
    expect(budget.status()).toBe("ok")
    expect(budget.remaining()).toEqual({})
    expect(budget.snapshot().policy).toEqual({ warnAt: 0.8 })
  })

  test("admits token reservations up to the ceiling and refuses beyond it", () => {
    const budget = new Budget({ tokens: 100 })

    expect(budget.reserve({ tokens: 60 }, "a")).toEqual({ id: "a", tokens: 60, cost: 0 })
    expect(budget.reserve({ tokens: 41 })).toBeUndefined()
    expect(budget.reserve({ tokens: 40 }, "b")).toEqual({ id: "b", tokens: 40, cost: 0 })
    expect(budget.remaining()).toEqual({ tokens: 0 })
    expect(budget.reserved()).toEqual({ tokens: 100, cost: 0 })
  })

  test("admits cost reservations up to the ceiling and refuses beyond it", () => {
    const budget = new Budget({ cost: 2.5 })

    expect(budget.spend({ cost: 1.25 })).toBe(true)
    expect(budget.spend({ cost: 1.26 })).toBe(false)
    expect(budget.spend({ cost: 1.25 })).toBe(true)
    expect(budget.spend({ cost: 0.01 })).toBe(false)
    expect(budget.remaining()).toEqual({ cost: 0 })
  })

  test("uses the tightest ceiling for ratio", () => {
    const budget = new Budget({ tokens: 1_000, cost: 10 })

    budget.spend({ tokens: 250, cost: 8 })
    expect(budget.ratio()).toBeCloseTo(0.8, 10)

    budget.spend({ tokens: 250 })
    expect(budget.ratio()).toBeCloseTo(0.8, 10)

    budget.spend({ cost: 1 })
    expect(budget.ratio()).toBeCloseTo(0.9, 10)
  })

  test("warns at the configured ratio and defaults to 0.8", () => {
    const strict = new Budget({ tokens: 100, warnAt: 0.5 })
    strict.spend({ tokens: 49 })
    expect(strict.status()).toBe("ok")
    strict.spend({ tokens: 1 })
    expect(strict.status()).toBe("warn")

    const relaxed = new Budget({ tokens: 100 })
    relaxed.spend({ tokens: 79 })
    expect(relaxed.status()).toBe("ok")
    relaxed.spend({ tokens: 1 })
    expect(relaxed.status()).toBe("warn")
    relaxed.spend({ tokens: 20 })
    expect(relaxed.status()).toBe("exhausted")
  })

  test("honours the exhaustion boundary with a float epsilon", () => {
    const budget = new Budget({ cost: 0.3 })

    expect(budget.spend({ cost: 0.1 + 0.2 })).toBe(true)
    expect(budget.status()).toBe("exhausted")

    const exact = new Budget({ tokens: 10 })
    expect(exact.spend({ tokens: 10 })).toBe(true)
    expect(exact.spend({ tokens: 1e-10 })).toBe(true)
    expect(exact.spend({ tokens: 1e-6 })).toBe(false)
  })

  test("runs the reserve, settle and release lifecycle", () => {
    const budget = new Budget({ tokens: 100, cost: 10 })

    const reservation = budget.reserve({ tokens: 80, cost: 8 }, "child")
    expect(reservation).toEqual({ id: "child", tokens: 80, cost: 8 })
    expect(budget.reserved()).toEqual({ tokens: 80, cost: 8 })
    expect(budget.spent()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.remaining()).toEqual({ tokens: 20, cost: 2 })

    budget.settle(reservation!, { tokens: 30, cost: 3 })
    expect(budget.reserved()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.spent()).toEqual({ tokens: 30, cost: 3 })
    expect(budget.remaining()).toEqual({ tokens: 70, cost: 7 })

    const released = budget.reserve({ tokens: 50 }, "second")
    budget.release(released!)
    expect(budget.reserved()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.spent()).toEqual({ tokens: 30, cost: 3 })
  })

  test("makes a double settle a no-op", () => {
    const budget = new Budget({ tokens: 100 })
    const reservation = budget.reserve({ tokens: 40 }, "child")!

    budget.settle(reservation, { tokens: 35 })
    budget.settle(reservation, { tokens: 35 })

    expect(budget.spent()).toEqual({ tokens: 35, cost: 0 })
    expect(budget.reserved()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.remaining()).toEqual({ tokens: 65 })
  })

  test("records an overshoot instead of hiding it", () => {
    const budget = new Budget({ tokens: 100 })
    const reservation = budget.reserve({ tokens: 80 }, "child")!

    budget.settle(reservation, { tokens: 140 })

    expect(budget.spent()).toEqual({ tokens: 140, cost: 0 })
    expect(budget.remaining()).toEqual({ tokens: 0 })
    expect(budget.ratio()).toBeCloseTo(1.4, 10)
    expect(budget.status()).toBe("exhausted")
    expect(budget.affordable({ tokens: 1 })).toBe(false)
  })

  test("records spend for a settle with no live reservation", () => {
    const budget = new Budget({ tokens: 50 })

    budget.settle({ id: "ghost", tokens: 10, cost: 0 }, { tokens: 20 })

    expect(budget.spent()).toEqual({ tokens: 20, cost: 0 })
    expect(budget.reserved()).toEqual({ tokens: 0, cost: 0 })
  })

  test("attributes direct spend per role", () => {
    const budget = new Budget({ tokens: 1_000, cost: 10 })

    budget.spend({ tokens: 100, cost: 1 }, "planner")
    budget.spend({ tokens: 50, cost: 0.5 }, "worker")
    budget.spend({ tokens: 25 }, "worker")
    budget.spend({ tokens: 5 })

    expect(budget.byRole()).toEqual([
      { role: "planner", tokens: 100, cost: 1 },
      { role: "unassigned", tokens: 5, cost: 0 },
      { role: "worker", tokens: 75, cost: 0.5 },
    ])
    expect(budget.spent()).toEqual({ tokens: 180, cost: 1.5 })
  })

  test("projects fan-out cost against the remaining budget", () => {
    const budget = new Budget({ tokens: 1_000, cost: 10 })
    budget.spend({ tokens: 400, cost: 4 })

    expect(budget.project({ tokens: 100, cost: 1 }, 6)).toEqual({ tokens: 600, cost: 6, fits: true })
    expect(budget.project({ tokens: 100, cost: 1 }, 7)).toEqual({ tokens: 700, cost: 7, fits: false })
    expect(budget.project({ tokens: 100, cost: 1 }, 0)).toEqual({ tokens: 0, cost: 0, fits: true })
  })

  test("refuses a projection that only fits before reservations", () => {
    const budget = new Budget({ tokens: 100 })
    budget.reserve({ tokens: 60 }, "child")

    expect(budget.project({ tokens: 20 }, 2)).toEqual({ tokens: 40, cost: 0, fits: true })
    expect(budget.project({ tokens: 20 }, 3)).toEqual({ tokens: 60, cost: 0, fits: false })
  })

  test("resets every counter and admission state", () => {
    const budget = new Budget({ tokens: 100 })
    budget.reserve({ tokens: 30 }, "live")
    budget.spend({ tokens: 20 }, "worker")
    const stale = budget.reserve({ tokens: 10 }, "stale")!

    budget.reset()

    expect(budget.spent()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.reserved()).toEqual({ tokens: 0, cost: 0 })
    expect(budget.byRole()).toEqual([])
    expect(budget.ratio()).toBe(0)
    expect(budget.status()).toBe("ok")
    expect(budget.remaining()).toEqual({ tokens: 100 })
    expect(budget.spend({ tokens: 100 })).toBe(true)
    budget.settle(stale, { tokens: 100 })
    expect(budget.spent()).toEqual({ tokens: 200, cost: 0 })
  })

  test("keeps snapshots stable and detached from internal state", () => {
    const budget = new Budget({ tokens: 100, cost: 1 })
    budget.reserve({ tokens: 40 }, "child")
    budget.spend({ tokens: 20, cost: 0.2 }, "worker")

    const first = budget.snapshot()
    const second = budget.snapshot()

    expect(second).toEqual(first)
    expect(first).toEqual({
      policy: { tokens: 100, cost: 1, warnAt: 0.8 },
      spent: { tokens: 20, cost: 0.2 },
      reserved: { tokens: 40, cost: 0 },
      ratio: 0.6,
      status: "ok",
    })

    first.policy.tokens = 1
    first.spent.tokens = 1
    expect(budget.snapshot()).toEqual(second)
    expect(budget.remaining()).toEqual({ tokens: 40, cost: 0.8 })
  })
})
