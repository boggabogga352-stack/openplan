import { describe, expect, test } from "bun:test"
import { claimsFromPatch, detectConflicts, normalizePath, planWaves } from "../../src/nexus/conflict"
import type { Claim } from "../../src/nexus/conflict"

const claim = (task: string, path: string, mode: Claim["mode"]): Claim => ({ task, path, mode })
const write = (task: string, path: string) => claim(task, path, "write")
const read = (task: string, path: string) => claim(task, path, "read")

describe("normalizePath", () => {
  test("strips leading ./, collapses //, and drops trailing slashes", () => {
    expect(normalizePath("./src//nexus/conflict.ts")).toBe("src/nexus/conflict.ts")
    expect(normalizePath("src/./nexus/")).toBe("src/./nexus")
    expect(normalizePath("././packages//core//")).toBe("packages/core")
  })

  test("keeps case and converts windows separators", () => {
    expect(normalizePath("Src/Nexus/Conflict.TS")).toBe("Src/Nexus/Conflict.TS")
    expect(normalizePath("src\\nexus\\conflict.ts")).toBe("src/nexus/conflict.ts")
  })

  test("treats blank and dot paths as empty", () => {
    expect(normalizePath("")).toBe("")
    expect(normalizePath("  ")).toBe("")
    expect(normalizePath("./")).toBe("")
  })
})

describe("detectConflicts", () => {
  test("reports write-write as blocking", () => {
    expect(detectConflicts([write("a", "src/x.ts"), write("b", "./src//x.ts")])).toEqual([
      { path: "src/x.ts", tasks: ["a", "b"], kind: "write-write", severity: "blocking" },
    ])
  })

  test("reports write-read as advisory", () => {
    expect(detectConflicts([write("a", "src/x.ts"), read("b", "src/x.ts")])).toEqual([
      { path: "src/x.ts", tasks: ["a", "b"], kind: "write-read", severity: "advisory" },
    ])
  })

  test("ignores read-read and single-writer paths", () => {
    expect(detectConflicts([read("a", "src/x.ts"), read("b", "src/x.ts")])).toEqual([])
    expect(detectConflicts([write("a", "src/x.ts"), read("a", "src/x.ts")])).toEqual([])
  })

  test("prefers write-write over write-read on the same path", () => {
    const conflicts = detectConflicts([write("a", "src/x.ts"), read("b", "src/x.ts"), write("c", "src/x.ts")])
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]).toMatchObject({ kind: "write-write", severity: "blocking", tasks: ["a", "c"] })
  })

  test("dedupes duplicate claims from the same task", () => {
    const conflicts = detectConflicts([
      write("a", "src/x.ts"),
      write("a", "src/x.ts"),
      write("b", "src/x.ts"),
      write("b", "src/x.ts"),
    ])
    expect(conflicts).toEqual([
      { path: "src/x.ts", tasks: ["a", "b"], kind: "write-write", severity: "blocking" },
    ])
  })

  test("tracks multiple paths per task", () => {
    const conflicts = detectConflicts([
      write("a", "src/one.ts"),
      read("a", "src/two.ts"),
      write("b", "src/two.ts"),
      read("b", "src/one.ts"),
    ])
    expect(conflicts.map((conflict) => [conflict.path, conflict.kind])).toEqual([
      ["src/one.ts", "write-read"],
      ["src/two.ts", "write-read"],
    ])
  })

  test("orders conflicts by first appearance of the path", () => {
    const conflicts = detectConflicts([
      write("b", "src/z.ts"),
      write("c", "src/z.ts"),
      write("a", "src/a.ts"),
      write("d", "src/a.ts"),
    ])
    expect(conflicts.map((conflict) => conflict.path)).toEqual(["src/z.ts", "src/a.ts"])
  })
})

describe("planWaves", () => {
  test("puts independent tasks in a single wave", () => {
    const plan = planWaves([write("a", "src/a.ts"), write("b", "src/b.ts"), read("c", "src/c.ts")])
    expect(plan.waves).toEqual([["a", "b", "c"]])
    expect(plan.conflicts).toEqual([])
    expect(plan.unsafe).toEqual([])
  })

  test("serializes two writers of one file into two waves", () => {
    const plan = planWaves([write("a", "src/x.ts"), write("b", "src/x.ts")])
    expect(plan.waves).toEqual([["a"], ["b"]])
    expect(plan.conflicts).toHaveLength(1)
  })

  test("minimizes waves across overlapping paths", () => {
    const plan = planWaves([
      write("a", "src/x.ts"),
      write("b", "src/x.ts"),
      write("c", "src/y.ts"),
      write("d", "src/y.ts"),
    ])
    expect(plan.waves).toEqual([
      ["a", "c"],
      ["b", "d"],
    ])
  })

  test("serializes a three-way overlap into three waves", () => {
    const plan = planWaves([write("a", "src/x.ts"), write("b", "src/x.ts"), write("c", "src/x.ts")])
    expect(plan.waves).toEqual([["a"], ["b"], ["c"]])
    expect(plan.conflicts[0]!.tasks).toEqual(["a", "b", "c"])
  })

  test("keeps readers alongside the writer because advisory conflicts do not block", () => {
    const plan = planWaves([write("a", "src/x.ts"), read("b", "src/x.ts"), read("c", "src/x.ts")])
    expect(plan.waves).toEqual([["a", "b", "c"]])
    expect(plan.conflicts).toEqual([
      { path: "src/x.ts", tasks: ["a", "b", "c"], kind: "write-read", severity: "advisory" },
    ])
  })

  test("marks tasks with no usable path as unsafe without blocking them", () => {
    const plan = planWaves([write("a", "src/x.ts"), write("b", ""), write("c", "src/x.ts")])
    expect(plan.unsafe).toEqual(["b"])
    expect(plan.waves).toEqual([["a", "b"], ["c"]])
    expect(plan.conflicts).toHaveLength(1)
    expect(plan.conflicts[0]!.tasks).toEqual(["a", "c"])
  })

  test("is stable by first appearance", () => {
    const plan = planWaves([write("z", "src/x.ts"), write("y", "src/x.ts"), write("x", "src/z.ts")])
    expect(plan.waves).toEqual([["z", "x"], ["y"]])
  })

  test("summarizes counts in one sentence", () => {
    const plan = planWaves([write("a", "src/x.ts"), write("b", "src/x.ts"), read("c", "src/x.ts")])
    expect(plan.summary).toBe("3 tasks in 2 waves with 1 conflict (1 blocking, 0 advisory)")
  })

  test("handles empty input", () => {
    const plan = planWaves([])
    expect(plan).toEqual({
      conflicts: [],
      waves: [],
      unsafe: [],
      summary: "0 tasks in 0 waves with 0 conflicts (0 blocking, 0 advisory)",
    })
  })
})

describe("claimsFromPatch", () => {
  test("parses update, add, and delete headers as writes", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ context",
      "-old",
      "+new",
      "*** Add File: ./src/b.ts",
      "+fresh",
      "*** Delete File: src//c.ts",
      "*** End Patch",
    ].join("\n")
    expect(claimsFromPatch("task-1", patch)).toEqual([
      { task: "task-1", path: "src/a.ts", mode: "write" },
      { task: "task-1", path: "src/b.ts", mode: "write" },
      { task: "task-1", path: "src/c.ts", mode: "write" },
    ])
  })

  test("ignores body lines that look like headers and dedupes repeats", () => {
    const patch = [
      "*** Update File: src/a.ts",
      "+*** Update File: src/not-a-header.ts",
      "*** Update File: ./src/a.ts",
      "*** Move to: src/moved.ts",
    ].join("\n")
    expect(claimsFromPatch("t", patch)).toEqual([{ task: "t", path: "src/a.ts", mode: "write" }])
  })

  test("returns nothing for a patch without file headers", () => {
    expect(claimsFromPatch("t", "*** Begin Patch\n*** End Patch")).toEqual([])
  })

  test("feeds the planner end to end", () => {
    const plan = planWaves([
      ...claimsFromPatch("a", "*** Update File: src/x.ts"),
      ...claimsFromPatch("b", "*** Delete File: src/x.ts"),
    ])
    expect(plan.waves).toEqual([["a"], ["b"]])
    expect(plan.conflicts[0]).toMatchObject({ path: "src/x.ts", kind: "write-write", severity: "blocking" })
  })
})
