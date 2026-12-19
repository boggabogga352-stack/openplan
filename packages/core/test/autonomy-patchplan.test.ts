import { describe, expect, test } from "bun:test"
import { PatchPlanError, plan, render } from "../src/autonomy/patchplan/index"
import type { FileInput } from "../src/autonomy/patchplan/index"

const file = (path: string, lines: readonly string[]): FileInput => ({ path, text: lines.join("\n") })

const refusal = (run: () => unknown): PatchPlanError => {
  try {
    run()
  } catch (error) {
    if (error instanceof PatchPlanError) return error
    throw error
  }
  throw new Error("expected a PatchPlanError")
}

describe("plan", () => {
  test("plans one edit for a single unambiguous match", () => {
    const result = plan({
      intent: { find: "const timeout = 1", replace: "const timeout = 5" },
      files: [
        file("src/config.ts", ["export const retries = 3", "export const timeout = 1", "export const verbose = false"]),
      ],
    })

    expect(result.primary.path).toBe("src/config.ts")
    expect(result.primary.rank).toBe(1)
    expect(result.primary.matchCount).toBe(1)
    expect(result.alternatives).toEqual([])
    expect(result.edits).toHaveLength(1)
    expect(result.edits[0]).toMatchObject({
      path: "src/config.ts",
      occurrence: 0,
      startLine: 2,
      endLine: 2,
      before: "const timeout = 1",
      after: "const timeout = 5",
    })
  })

  test("refuses multiple matches without replaceAll and lists their lines", () => {
    const result = refusal(() =>
      plan({
        intent: { find: "retry", replace: "attempt" },
        files: [file("src/loop.ts", ["start()", "retry()", "work()", "retry()", "done()"])],
      }),
    )

    expect(result.reason).toBe("AmbiguousMatch")
    expect(result.path).toBe("src/loop.ts")
    expect(result.lines).toEqual([2, 4])
    expect(result.count).toBe(2)
    expect(result.message).toContain("src/loop.ts")
  })

  test("plans every occurrence with replaceAll in ascending order", () => {
    const result = plan({
      intent: { find: "retry", replace: "attempt", replaceAll: true },
      files: [file("src/loop.ts", ["retry()", "work()", "retry()", "done()", "retry()"])],
    })

    expect(result.edits).toHaveLength(3)
    expect(result.edits.map((edit) => edit.startLine)).toEqual([1, 3, 5])
    expect(result.edits.map((edit) => edit.occurrence)).toEqual([0, 1, 2])
    expect(result.edits.map((edit) => edit.after)).toEqual(["attempt", "attempt", "attempt"])
  })

  test("refuses a replacement identical to the find text", () => {
    const result = refusal(() =>
      plan({
        intent: { find: "const x = 1", replace: "const x = 1" },
        files: [file("src/x.ts", ["const x = 1"])],
      }),
    )

    expect(result.reason).toBe("IdenticalReplacement")
    expect(result.path).toBe("src/x.ts")
    expect(result.lines).toEqual([1])
  })

  test("refuses when no file contains the find text", () => {
    const result = refusal(() =>
      plan({
        intent: { find: "missingSymbol", replace: "foundSymbol" },
        files: [file("src/a.ts", ["const a = 1"]), file("src/b.ts", ["const b = 2"])],
      }),
    )

    expect(result.reason).toBe("NoMatch")
    expect(result.count).toBe(0)
    expect(result.message).toContain("missingSymbol")
  })

  test("ranks the file with the fewest matches first and never edits the alternatives", () => {
    const result = plan({
      intent: { find: "target", replace: "replacement" },
      files: [
        file("src/alpha.ts", ["target()", "work()", "target()", "more()", "target()"]),
        file("src/zebra.ts", ["const target = 1", "const other = 2"]),
      ],
    })

    expect(result.primary.path).toBe("src/zebra.ts")
    expect(result.primary.matchCount).toBe(1)
    expect(result.alternatives.map((candidate) => candidate.path)).toEqual(["src/alpha.ts"])
    expect(result.alternatives[0].rank).toBe(2)
    expect(result.alternatives[0].matchCount).toBe(3)
    expect(result.alternatives[0].reason).toContain("3 vs 1")
    expect(result.alternatives[0].edits).toHaveLength(3)
    expect(result.edits).toHaveLength(1)
    expect(result.edits[0].path).toBe("src/zebra.ts")
  })

  test("breaks match-count ties by path regardless of input order", () => {
    const files = [file("src/b.ts", ["target"]), file("src/a.ts", ["target"])]
    const result = plan({ intent: { find: "target", replace: "replacement" }, files: [...files].reverse() })

    expect(result.primary.path).toBe("src/a.ts")
    expect(result.alternatives.map((candidate) => candidate.path)).toEqual(["src/b.ts"])
    expect(result.primary.reason).toContain("tie")
  })
})

describe("render", () => {
  test("shows the changed line with two lines of context on each side", () => {
    const result = plan({
      intent: { find: "const target = 3", replace: "const target = 30" },
      files: [
        file("src/context.ts", [
          "const a = 1",
          "const b = 2",
          "const target = 3",
          "const c = 4",
          "const d = 5",
          "const e = 6",
        ]),
      ],
    })

    expect(render(result)).toBe(
      [
        "--- a/src/context.ts",
        "+++ b/src/context.ts",
        "@@ -1,5 +1,5 @@",
        " const a = 1",
        " const b = 2",
        "-const target = 3",
        "+const target = 30",
        " const c = 4",
        " const d = 5",
      ].join("\n"),
    )
    expect(render(result)).not.toContain("const e = 6")
  })

  test("renders every replaceAll occurrence in one pass", () => {
    const result = plan({
      intent: { find: "retry", replace: "attempt", replaceAll: true },
      files: [file("src/loop.ts", ["retry()", "work()", "retry()"])],
    })

    const preview = render(result)
    expect(preview.match(/^-retry\(\)$/gm)).toHaveLength(2)
    expect(preview.match(/^\+attempt\(\)$/gm)).toHaveLength(2)
  })
})
