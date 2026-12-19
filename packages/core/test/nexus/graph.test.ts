import { describe, expect, test } from "bun:test"
import { WorkGraph, fromJSON, type GraphNode } from "../../src/nexus/graph"

const diamond = () =>
  new WorkGraph()
    .add({ id: "plan", title: "Plan work", role: "planner" })
    .add({ id: "code", title: "Write code", deps: ["plan"] })
    .add({ id: "docs", title: "Write docs", deps: ["plan"] })
    .add({ id: "ship", title: "Ship release", deps: ["code", "docs"] })

const chain = () =>
  new WorkGraph()
    .add({ id: "a", title: "A" })
    .add({ id: "b", title: "B", deps: ["a"] })
    .add({ id: "c", title: "C", deps: ["b"] })

const snapshotNode = (node: Partial<GraphNode> & { id: string }): GraphNode => ({
  title: node.id.toUpperCase(),
  deps: [],
  state: "pending",
  attempts: 0,
  ...node,
})

describe("WorkGraph ready", () => {
  test("exposes roots in declaration order and unlocks dependents only after completion", () => {
    const graph = diamond()

    expect(graph.ready().map((node) => node.id)).toEqual(["plan"])

    graph.start("plan")
    expect(graph.ready()).toEqual([])

    graph.complete("plan")
    expect(graph.ready().map((node) => node.id)).toEqual(["code", "docs"])

    graph.start("code")
    graph.start("docs")
    graph.complete("docs")
    expect(graph.ready().map((node) => node.id)).toEqual([])

    graph.complete("code")
    expect(graph.ready().map((node) => node.id)).toEqual(["ship"])
  })

  test("hands out defensive copies from ready, get and nodes", () => {
    const graph = diamond()
    const ready = graph.ready()[0]!
    ready.state = "completed"
    ready.deps.push("ghost")

    expect(graph.get("plan")).toMatchObject({ state: "pending", deps: [] })
    expect(graph.nodes()).toHaveLength(4)
    graph.nodes()[0]!.title = "tampered"
    expect(graph.get("plan")!.title).toBe("Plan work")
  })
})

describe("WorkGraph add", () => {
  test("rejects duplicate ids from add and from the constructor", () => {
    const graph = diamond()

    expect(() => graph.add({ id: "plan", title: "Again" })).toThrow(/duplicate node id: plan/)
    expect(() => new WorkGraph([{ id: "x", title: "X" }, { id: "x", title: "X" }])).toThrow(/duplicate/)
    expect(graph.nodes()).toHaveLength(4)
  })

  test("rejects unknown dependencies instead of deferring them", () => {
    const graph = diamond()

    expect(() => graph.add({ id: "deploy", title: "Deploy", deps: ["missing"] })).toThrow(
      /unknown dependency: missing \(node deploy\)/,
    )
    expect(() => new WorkGraph([{ id: "a", title: "A", deps: ["later"] }])).toThrow(/unknown dependency: later/)
    expect(graph.get("deploy")).toBeUndefined()
  })

  test("rejects self-dependency as a cycle at insertion time", () => {
    expect(() => new WorkGraph([{ id: "loop", title: "Loop", deps: ["loop"] }])).toThrow(/cycle detected/)
    expect(() => new WorkGraph().add({ id: "loop", title: "Loop", deps: ["loop"] })).toThrow(/cycle/)
  })

  test("rejects empty ids", () => {
    expect(() => new WorkGraph().add({ id: "  ", title: "Blank" })).toThrow(/must not be empty/)
  })

  test("copies the input and dedupes dependencies so callers cannot mutate internal state", () => {
    const deps = ["a", "a"]
    const graph = new WorkGraph().add({ id: "a", title: "A" }).add({ id: "b", title: "B", deps })

    deps.push("ghost")

    expect(graph.get("b")!.deps).toEqual(["a"])
  })
})

describe("WorkGraph transitions", () => {
  test("enforces the state machine and counts attempts", () => {
    const graph = chain()

    expect(() => graph.complete("a")).toThrow(/cannot complete a: expected running, got pending/)
    expect(() => graph.start("ghost")).toThrow(/unknown node: ghost/)
    expect(() => graph.retry("a")).toThrow(/cannot retry a: expected failed, got pending/)

    graph.start("a")
    expect(() => graph.start("a")).toThrow(/cannot start a: expected pending, got running/)
    graph.complete("a")
    expect(graph.get("a")).toMatchObject({ state: "completed", attempts: 1 })
    expect(graph.get("a")!.result).toBeUndefined()

    graph.start("b")
    graph.fail("b", "compile error")
    expect(graph.get("b")).toMatchObject({ state: "failed", attempts: 1, error: "compile error" })
  })

  test("retry returns a failed node to the queue, keeps attempts and clears the error", () => {
    const graph = chain()
    graph.start("a")
    graph.fail("a", "timeout")

    graph.retry("a")

    expect(graph.get("a")).toMatchObject({ state: "pending", attempts: 1 })
    expect(graph.get("a")!.error).toBeUndefined()
    expect(graph.ready().map((node) => node.id)).toEqual(["a"])

    graph.start("a")
    graph.complete("a", "done")
    expect(graph.get("a")).toMatchObject({ state: "completed", attempts: 2, result: "done" })
    expect(() => graph.retry("a")).toThrow(/expected failed/)
  })
})

describe("WorkGraph blocked propagation", () => {
  test("cascades through the whole dependent chain and reports ids in declaration order", () => {
    const graph = chain()
    graph.add({ id: "side", title: "Side" })

    graph.start("a")
    graph.fail("a", "boom")

    expect(graph.propagateBlocked()).toEqual(["b", "c"])
    expect(graph.get("b")!.state).toBe("blocked")
    expect(graph.get("c")!.state).toBe("blocked")
    expect(graph.get("side")!.state).toBe("pending")
    expect(graph.propagateBlocked()).toEqual([])
  })

  test("leaves running and completed work alone", () => {
    const graph = chain()
    graph.start("a")
    graph.start("b")
    graph.fail("a", "boom")

    expect(graph.propagateBlocked()).toEqual([])
    expect(graph.get("b")!.state).toBe("running")
    expect(graph.get("c")!.state).toBe("pending")
  })
})

describe("WorkGraph waves", () => {
  test("layers a diamond without putting a dependency in the same wave as its dependent", () => {
    expect(diamond().waves()).toEqual([["plan"], ["code", "docs"], ["ship"]])
  })

  test("projects only the pending remainder and shifts layers as work completes", () => {
    const graph = diamond()
    graph.start("plan")
    graph.complete("plan")

    expect(graph.waves()).toEqual([["code", "docs"], ["ship"]])

    graph.start("code")

    expect(graph.waves()).toEqual([["docs"]])

    graph.complete("code")
    expect(graph.waves()).toEqual([["docs"], ["ship"]])

    graph.start("docs")
    graph.complete("docs")
    expect(graph.waves()).toEqual([["ship"]])
  })

  test("keeps chained nodes in strict order", () => {
    expect(chain().waves()).toEqual([["a"], ["b"], ["c"]])
  })

  test("omits work stranded behind a failure", () => {
    const graph = diamond()
    graph.start("plan")
    graph.fail("plan", "boom")
    graph.propagateBlocked()

    expect(graph.waves()).toEqual([])
    expect(graph.ready()).toEqual([])
  })
})

describe("WorkGraph criticalPath", () => {
  test("returns the longest dependency chain", () => {
    expect(diamond().criticalPath()).toEqual(["plan", "code", "ship"])

    const graph = new WorkGraph()
      .add({ id: "left", title: "Left" })
      .add({ id: "left-child", title: "Left child", deps: ["left"] })
      .add({ id: "right", title: "Right" })
      .add({ id: "right-mid", title: "Right middle", deps: ["right"] })
      .add({ id: "right-deep", title: "Right deep", deps: ["right-mid"] })

    expect(graph.criticalPath()).toEqual(["right", "right-mid", "right-deep"])
  })

  test("breaks equal-length ties by declaration order", () => {
    const graph = new WorkGraph()
      .add({ id: "left", title: "Left" })
      .add({ id: "left-child", title: "Left child", deps: ["left"] })
      .add({ id: "right", title: "Right" })
      .add({ id: "right-child", title: "Right child", deps: ["right"] })

    expect(graph.criticalPath()).toEqual(["left", "left-child"])
    expect(graph.criticalPath()).toHaveLength(2)
  })

  test("throws on a cyclic snapshot while still allowing snapshots to load", () => {
    const cyclic = fromJSON([
      snapshotNode({ id: "a", deps: ["b"] }),
      snapshotNode({ id: "b", deps: ["a"] }),
    ])

    expect(cyclic.nodes()).toHaveLength(2)
    expect(() => cyclic.criticalPath()).toThrow(/cycle detected/)
    expect(() => cyclic.depth("a")).toThrow(/cycle detected/)
    expect(cyclic.waves()).toEqual([])
  })
})

describe("WorkGraph depth", () => {
  test("measures distance from the nearest root", () => {
    const graph = diamond()

    expect(graph.depth("plan")).toBe(0)
    expect(graph.depth("code")).toBe(1)
    expect(graph.depth("docs")).toBe(1)
    expect(graph.depth("ship")).toBe(2)
    expect(() => graph.depth("ghost")).toThrow(/unknown node: ghost/)
  })
})

describe("WorkGraph stats and render", () => {
  test("counts every state and reports progress as finished work", () => {
    const graph = diamond()

    expect(graph.stats()).toEqual({
      total: 4,
      pending: 4,
      running: 0,
      completed: 0,
      failed: 0,
      blocked: 0,
      progress: 0,
    })

    graph.start("plan")
    expect(graph.stats()).toMatchObject({ pending: 3, running: 1, progress: 0 })

    graph.complete("plan", "planned")
    expect(graph.stats()).toMatchObject({ pending: 3, completed: 1, progress: 0.25 })

    graph.start("code")
    graph.fail("code", "boom")
    expect(graph.stats()).toMatchObject({ pending: 2, failed: 1, completed: 1, progress: 0.5 })

    expect(graph.propagateBlocked()).toEqual(["ship"])
    expect(graph.stats()).toMatchObject({ pending: 1, blocked: 1, progress: 0.75 })
  })

  test("reports an empty graph without dividing by zero", () => {
    const graph = new WorkGraph()

    expect(graph.stats()).toEqual({
      total: 0,
      pending: 0,
      running: 0,
      completed: 0,
      failed: 0,
      blocked: 0,
      progress: 0,
    })
    expect(graph.waves()).toEqual([])
    expect(graph.criticalPath()).toEqual([])
    expect(graph.render()).toBe("WorkGraph 0/0 completed · 0%")
  })

  test("renders a header plus one line per node with state, role, deps and results", () => {
    const graph = diamond()
    graph.start("plan")
    graph.complete("plan", "3 tasks")

    const lines = graph.render().split("\n")

    expect(lines).toHaveLength(5)
    expect(lines[0]).toBe("WorkGraph 1/4 completed · 25%")
    expect(lines[1]).toContain("[x] plan")
    expect(lines[1]).toContain("@planner")
    expect(lines[1]).toContain("result: 3 tasks")
    expect(lines[2]).toContain("[ ] code")
    expect(lines[2]).toContain("deps: plan")
    expect(lines[4]).toContain("deps: code, docs")
  })
})

describe("WorkGraph JSON", () => {
  test("round-trips states, attempts, results and errors", () => {
    const graph = diamond()
    graph.start("plan")
    graph.complete("plan", "planned")
    graph.start("code")
    graph.fail("code", "compile error")

    const snapshot = graph.toJSON()
    const restored = fromJSON(snapshot)

    expect(restored.toJSON()).toEqual(snapshot)
    expect(restored.stats()).toEqual(graph.stats())
    expect(restored.criticalPath()).toEqual(graph.criticalPath())
    expect(restored.ready().map((node) => node.id)).toEqual(["docs"])
    expect(restored.get("code")).toMatchObject({ state: "failed", attempts: 1, error: "compile error" })

    restored.retry("code")
    expect(restored.get("code")).toMatchObject({ state: "pending", attempts: 1 })
  })

  test("isolates snapshots from the live graph and from each other", () => {
    const graph = diamond()
    const snapshot = graph.toJSON()
    const restored = fromJSON(snapshot)
    snapshot[0]!.state = "blocked"
    snapshot[1]!.deps.push("ghost")
    restored.toJSON()[0]!.title = "tampered"
    restored.toJSON()[1]!.deps.push("phantom")

    expect(graph.get("plan")).toMatchObject({ state: "pending", title: "Plan work" })
    expect(graph.get("code")!.deps).toEqual(["plan"])
    expect(restored.get("plan")!.title).toBe("Plan work")
    expect(restored.get("code")!.deps).toEqual(["plan"])
  })

  test("rejects duplicate ids and unknown dependencies in a snapshot", () => {
    expect(() => fromJSON([snapshotNode({ id: "x" }), snapshotNode({ id: "x" })])).toThrow(/duplicate node id/)
    expect(() => fromJSON([snapshotNode({ id: "x", deps: ["ghost"] })])).toThrow(/unknown dependency: ghost/)
  })
})
