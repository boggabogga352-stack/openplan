import { describe, expect, test } from "bun:test"
import { criticalPath, plan, ready, waves } from "../src/autonomy/planner/index"
import type { Outcome, PlanError, Task } from "../src/autonomy/planner/index"

const task = (id: string, dependsOn: string[] = [], cost?: number): Task => ({
  id,
  title: `Task ${id}`,
  dependsOn,
  cost,
})

const ids = (tasks: readonly Task[]) => tasks.map((task) => task.id)

const value = <Value>(outcome: Outcome<Value>): Value => {
  if (!outcome.ok) throw new Error(`expected ok, received ${JSON.stringify(outcome.errors)}`)
  return outcome.value
}

const errors = (outcome: Outcome<unknown>): readonly PlanError[] => {
  if (outcome.ok) throw new Error("expected errors")
  return outcome.errors
}

// a → b,c → d,e → f
const diamond = (): Task[] => [
  task("a"),
  task("b", ["a"]),
  task("c", ["a"]),
  task("d", ["b"]),
  task("e", ["c"]),
  task("f", ["d", "e"]),
]

describe("plan", () => {
  test("returns tasks sorted by id with waves and critical path", () => {
    const result = value(plan([...diamond()].reverse()))
    expect(ids(result.tasks)).toEqual(["a", "b", "c", "d", "e", "f"])
    expect(result.waves.map(ids)).toEqual([["a"], ["b", "c"], ["d", "e"], ["f"]])
    expect(ids(result.criticalPath)).toEqual(["a", "b", "d", "f"])
  })

  test("detects cycles", () => {
    const result = errors(plan([task("a", ["b"]), task("b", ["c"]), task("c", ["a"])]))
    expect(result).toEqual([{ _tag: "CycleDetected", path: ["a", "b", "c", "a"] }])
  })

  test("detects self dependencies", () => {
    expect(errors(plan([task("a", ["a"])]))).toEqual([{ _tag: "CycleDetected", path: ["a", "a"] }])
  })

  test("detects unknown dependencies", () => {
    const result = errors(plan([task("b", ["z", "a", "y"]), task("a")]))
    expect(result).toEqual([
      { _tag: "UnknownDependency", task: "b", dependency: "y" },
      { _tag: "UnknownDependency", task: "b", dependency: "z" },
    ])
  })

  test("detects duplicate ids", () => {
    const result = errors(plan([task("b"), task("a"), task("a"), task("b"), task("b")]))
    expect(result).toEqual([
      { _tag: "DuplicateId", id: "a" },
      { _tag: "DuplicateId", id: "b" },
    ])
  })

  test("accepts an empty graph", () => {
    expect(value(plan([]))).toEqual({ tasks: [], waves: [], criticalPath: [] })
  })
})

describe("waves", () => {
  test("groups the six-task diamond into four waves", () => {
    expect(value(waves(diamond())).map(ids)).toEqual([["a"], ["b", "c"], ["d", "e"], ["f"]])
  })

  test("puts independent tasks in one wave sorted by id", () => {
    expect(value(waves([task("c"), task("a"), task("b")])).map(ids)).toEqual([["a", "b", "c"]])
  })

  test("rejects an invalid graph", () => {
    expect(errors(waves([task("a", ["b"]), task("b", ["a"])]))).toEqual([
      { _tag: "CycleDetected", path: ["a", "b", "a"] },
    ])
  })
})

describe("criticalPath", () => {
  test("picks the longest chain and breaks ties by id order", () => {
    expect(ids(value(criticalPath(diamond())))).toEqual(["a", "b", "d", "f"])
  })

  test("respects cost weights", () => {
    const weighted = diamond().map((entry) => (entry.id === "c" || entry.id === "e" ? { ...entry, cost: 10 } : entry))
    expect(ids(value(criticalPath(weighted)))).toEqual(["a", "c", "e", "f"])
  })

  test("returns a single task unchanged", () => {
    expect(ids(value(criticalPath([task("solo")])))).toEqual(["solo"])
  })
})

describe("ready", () => {
  test("returns tasks whose dependencies are all done", () => {
    expect(ids(ready(diamond(), new Set(["a"])))).toEqual(["b", "c"])
    expect(ids(ready(diamond(), new Set(["a", "b", "c"])))).toEqual(["d", "e"])
    expect(ids(ready(diamond(), new Set(["a", "b", "c", "d", "e"])))).toEqual(["f"])
  })

  test("excludes completed tasks and sorts the output", () => {
    expect(ids(ready(diamond(), new Set(["a", "b"])))).toEqual(["c", "d"])
    expect(ready(diamond(), new Set(["a", "b", "c", "d", "e", "f"]))).toEqual([])
  })

  test("returns dependency-free tasks in id order", () => {
    expect(ids(ready([task("c"), task("a"), task("b")], new Set()))).toEqual(["a", "b", "c"])
  })
})

describe("determinism", () => {
  const permutations = (): Task[][] => [
    diamond(),
    [...diamond()].reverse(),
    [...diamond()].slice(2).concat([...diamond()].slice(0, 2)),
    [diamond()[5], diamond()[0], diamond()[3], diamond()[2], diamond()[1], diamond()[4]],
  ]

  test("plan output is stable across input permutations", () => {
    const [first, ...rest] = permutations().map((tasks) => value(plan(tasks)))
    for (const next of rest) expect(next).toEqual(first)
  })

  test("errors are stable across input permutations", () => {
    const duplicated = [task("b"), task("a"), task("a"), task("c"), task("b")]
    expect(errors(plan([...duplicated].reverse()))).toEqual(errors(plan(duplicated)))

    const unknown = [task("b", ["z", "a"]), task("c", ["y"]), task("a")]
    expect(errors(plan([...unknown].reverse()))).toEqual(errors(plan(unknown)))
  })
})
