import { describe, expect, test } from "bun:test"
import {
  parse,
  review,
  RULE_TABLE,
  type DiffErrorReason,
  type ReviewResult,
  type RuleId,
} from "@openplan/core/autonomy/review/index"

/** Build one valid file patch. Body lines keep their `+`, `-` or ` ` prefix. */
const patch = (path: string, body: readonly string[], start = 1) => {
  const context = body.filter((line) => line.startsWith(" ")).length
  const removed = body.filter((line) => line.startsWith("-")).length
  const added = body.filter((line) => line.startsWith("+")).length
  const oldCount = context + removed
  const newCount = context + added
  const oldStart = oldCount === 0 ? 0 : start

  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldStart},${oldCount} +${start},${newCount} @@`,
    ...body,
  ].join("\n")
}

const findingsOf = (result: ReviewResult, rule: RuleId) => {
  if (!result.ok) throw new Error(`expected a parsed review, got ${result.error.reason}`)
  return result.findings.filter((finding) => finding.rule === rule)
}

const clean = [
  patch("packages/core/src/retry.ts", [
    "+export const backoff = (attempt: number): number => Math.min(2 ** attempt, 30_000)",
    "+",
    "+export const retry = async <T>(run: () => Promise<T>): Promise<T> => {",
    "+  for (let attempt = 0; attempt < 3; attempt++) {",
    "+    try {",
    "+      return await run()",
    "+    } catch (error) {",
    "+      if (attempt === 2) throw error",
    "+    }",
    "+  }",
    '+  throw new Error("unreachable")',
    "+}",
  ]),
  patch("packages/core/test/retry.test.ts", [
    '+import { expect, test } from "bun:test"',
    '+test("retries three times", async () => {',
    "+  expect(await retry(run)).toBe(1)",
    "+})",
  ]),
].join("\n")

describe("autonomy diff review", () => {
  test("a clean diff scores 100 with no blockers", () => {
    const result = review(clean)

    if (!result.ok) throw new Error(result.error.message)

    expect(result.findings).toEqual([])
    expect(result.summary.blockers).toBe(0)
    expect(result.summary.score).toBe(100)
    expect(result.summary.files).toBe(2)
    expect(result.summary.additions).toBe(16)
  })

  test("exposes the rule table", () => {
    expect(RULE_TABLE.map((rule) => rule.id)).toEqual([
      "explicit-any",
      "ts-ignore",
      "debug-print",
      "empty-catch",
      "todo-comment",
      "secret-literal",
      "test-skip",
      "test-deleted",
      "unbounded-loop",
      "unguarded-recursion",
      "destructive-shell",
      "debug-flag",
      "large-deletion",
    ])
    expect(RULE_TABLE.find((rule) => rule.id === "secret-literal")?.severity).toBe("blocker")
    expect(RULE_TABLE.find((rule) => rule.id === "todo-comment")?.severity).toBe("nit")
  })

  const cases: readonly {
    readonly rule: RuleId
    readonly path: string
    readonly body: readonly string[]
    readonly line: number
    readonly count: number
    readonly severity: "blocker" | "warning" | "nit"
  }[] = [
    {
      rule: "explicit-any",
      path: "src/value.ts",
      body: ["+const value: any = read()", "+const cast = input as any"],
      line: 1,
      count: 2,
      severity: "warning",
    },
    {
      rule: "ts-ignore",
      path: "src/value.ts",
      body: ["+// @ts-ignore", "+const value: number = read()"],
      line: 1,
      count: 1,
      severity: "blocker",
    },
    {
      rule: "debug-print",
      path: "src/value.ts",
      body: ["+const value = 1", "+console.log(value)"],
      line: 2,
      count: 1,
      severity: "warning",
    },
    {
      rule: "empty-catch",
      path: "src/run.ts",
      body: ["+try {", "+  run()", "+} catch (error) {", "+}"],
      line: 3,
      count: 1,
      severity: "warning",
    },
    {
      rule: "todo-comment",
      path: "src/run.ts",
      body: ["+// TODO: handle the retry path"],
      line: 1,
      count: 1,
      severity: "nit",
    },
    {
      rule: "secret-literal",
      path: "src/config.ts",
      body: ['+const key = "sk-1234567890abcdefghij"'],
      line: 1,
      count: 1,
      severity: "blocker",
    },
    {
      rule: "test-skip",
      path: "src/run.test.ts",
      body: ['+it.skip("retries", async () => {'],
      line: 1,
      count: 1,
      severity: "blocker",
    },
    {
      rule: "test-deleted",
      path: "src/run.test.ts",
      body: ['-it("retries three times", async () => {'],
      line: 1,
      count: 1,
      severity: "blocker",
    },
    {
      rule: "unbounded-loop",
      path: "src/loop.ts",
      body: ["+while (true) {", "+  step()", "+}"],
      line: 1,
      count: 1,
      severity: "warning",
    },
    {
      rule: "unguarded-recursion",
      path: "src/walk.ts",
      body: ["+function walk(node) {", "+  walk(node.next)", "+}"],
      line: 1,
      count: 1,
      severity: "warning",
    },
    {
      rule: "destructive-shell",
      path: "scripts/clean.sh",
      body: ["+rm -rf /tmp/openplan-build"],
      line: 1,
      count: 1,
      severity: "blocker",
    },
    { rule: "debug-flag", path: "src/run.ts", body: ["+debugger"], line: 1, count: 1, severity: "warning" },
    {
      rule: "large-deletion",
      path: "src/legacy.ts",
      body: [...Array.from({ length: 45 }, (_, index) => `-const unused${index} = ${index}`), "+const kept = 1"],
      line: 1,
      count: 1,
      severity: "warning",
    },
  ]

  for (const item of cases) {
    test(`${item.rule} fires at the right line`, () => {
      const result = review(patch(item.path, item.body))

      if (!result.ok) throw new Error(result.error.message)

      const findings = findingsOf(result, item.rule)
      expect(findings.length).toBe(item.count)
      expect(findings[0]?.severity).toBe(item.severity)
      expect(findings[0]?.line).toBe(item.line)
      expect(findings[0]?.file).toBe(item.path)
      expect(findings[0]?.message.length).toBeGreaterThan(0)
    })
  }

  test("reports new-file line numbers across hunks", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,2 +10,2 @@",
      "-const a = 1",
      "-const b = 2",
      "+const a = 2",
      "+const b = 3",
      "@@ -40,1 +40,2 @@ export const boot",
      " const c = 3",
      "+console.log(c)",
    ].join("\n")

    const parsed = parse(diff)
    if (!parsed.ok) throw new Error(parsed.error.message)

    const [file] = parsed.files
    expect(file?.hunks.length).toBe(2)
    expect(file?.hunks[1]?.lines[1]).toMatchObject({ kind: "add", line: 41, newLine: 41 })
    expect(findingsOf(review(diff), "debug-print")[0]?.line).toBe(41)
  })

  test("distinguishes an added test from a deleted one", () => {
    const added = review(
      patch("src/run.test.ts", ['+test("covers retry", async () => {', "+  expect(run).toBe(1)", "+})"]),
    )
    expect(findingsOf(added, "test-deleted")).toEqual([])

    const removed = review(
      patch("src/run.test.ts", ['-test("covers retry", async () => {', "-  expect(run).toBe(1)", "-})"]),
    )
    const deleted = findingsOf(removed, "test-deleted")
    expect(deleted.length).toBe(1)
    expect(deleted[0]).toMatchObject({ line: 1, side: "old", severity: "blocker" })
    expect(deleted[0]?.message).toContain("covers retry")

    const renamed = review(
      patch("src/run.test.ts", ['-test("covers retry", async () => {', '+test("covers retry", () => {']),
    )
    expect(findingsOf(renamed, "test-deleted")).toEqual([])
  })

  test("detects secret-shaped literals but not placeholders", () => {
    const secrets = review(
      patch("src/keys.ts", [
        '+const aws = "AKIAZZ7Q3XK9LMNOPQRS"',
        '+const github = "ghp_1234567890abcdefghijklmnopqrstuvwx"',
        '+const hex = "9f86d081884c7d659a2feaa0c55ad015"',
      ]),
    )
    expect(findingsOf(secrets, "secret-literal").length).toBe(3)

    const placeholders = review(
      patch("src/keys.ts", [
        '+const fake = "sk-xxxxxxxxxxxxxxxx"',
        '+const sample = "ghp_sampleplaceholder0000000000"',
        '+const zeros = "00000000000000000000000000000000"',
      ]),
    )
    expect(findingsOf(placeholders, "secret-literal")).toEqual([])
  })

  test("orders findings by file, line, then rule id", () => {
    const diff = [
      patch("b.ts", ["+debugger", "+const value = 1", "+console.log(value)"]),
      patch("a.ts", ["+const x = 1", "+// @ts-ignore", "+const y: number = x"]),
    ].join("\n")

    const result = review(diff)
    if (!result.ok) throw new Error(result.error.message)

    expect(result.findings.map((finding) => [finding.file, finding.line, finding.rule])).toEqual([
      ["a.ts", 2, "ts-ignore"],
      ["b.ts", 1, "debug-flag"],
      ["b.ts", 3, "debug-print"],
    ])
    expect(review(diff)).toEqual(result)
  })

  test("does not treat a sibling call site as recursion", () => {
    const result = review(
      patch("src/tools.ts", [
        "+const qualify = (tool: Tool) => `${tool.name}.${tool.id}`",
        "+const render = (tool: Tool) => collect(qualify(tool))",
      ]),
    )
    expect(findingsOf(result, "unguarded-recursion")).toEqual([])
  })

  test("does not flag a loop whose body exits", () => {
    const result = review(
      patch("src/drain.ts", [
        "+while (true) {",
        "+  const next = shift()",
        "+  if (next === undefined) break",
        "+  run(next)",
        "+}",
      ]),
    )
    expect(findingsOf(result, "unbounded-loop")).toEqual([])
  })

  test("replacing a test with another keeps the count, deleting one lowers it", () => {
    const rewritten = review(
      patch("src/run.test.ts", ['-test("old behavior", () => {', '+test("new behavior", () => {']),
    )
    expect(findingsOf(rewritten, "test-deleted")).toEqual([])

    const deleted = review(
      patch("src/run.test.ts", ['-test("old behavior", () => {', '-test("other behavior", () => {']),
    )
    expect(findingsOf(deleted, "test-deleted").length).toBe(2)
  })

  test("ignores destructive commands shown in prose", () => {
    const result = review(patch("docs/cleanup.md", ["+Run `rm -rf .cache` to reset the build cache."]))
    expect(findingsOf(result, "destructive-shell")).toEqual([])
  })

  test("blockers lower the score and are counted in the summary", () => {
    const result = review(patch("src/run.ts", ["+// @ts-ignore", "+const value = 1", "+console.log(value)"]))

    if (!result.ok) throw new Error(result.error.message)

    expect(result.summary.blockers).toBe(1)
    expect(result.summary.warnings).toBe(1)
    expect(result.summary.score).toBe(100 - 25 - 8)
    expect(result.summary.score).toBeLessThan(100)
  })

  test("parses renames, new files, deletions and binaries", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1,1 +1,1 @@",
      "-const a = 1",
      "+const a = 2",
      "diff --git a/src/added.ts b/src/added.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1",
      "+export const b = 2",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "deleted file mode 100644",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const gone = true",
      "diff --git a/logo.png b/logo.png",
      "Binary files a/logo.png and b/logo.png differ",
    ].join("\n")

    const parsed = parse(diff)
    if (!parsed.ok) throw new Error(parsed.error.message)

    expect(parsed.files.map((file) => [file.file, file.status])).toEqual([
      ["src/new.ts", "renamed"],
      ["src/added.ts", "added"],
      ["src/gone.ts", "deleted"],
      ["logo.png", "modified"],
    ])
    expect(parsed.files[0]?.oldFile).toBe("src/old.ts")
    expect(parsed.files[1]?.additions).toBe(2)
    expect(parsed.files[3]?.binary).toBe(true)
    expect(review(diff).ok).toBe(true)
  })

  test("tolerates no-newline markers and plain unified diffs", () => {
    const diff = [
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,1 +1,2 @@",
      " const a = 1",
      "+const b = 2",
      "\\ No newline at end of file",
    ].join("\n")

    const parsed = parse(diff)
    if (!parsed.ok) throw new Error(parsed.error.message)

    expect(parsed.files[0]?.additions).toBe(1)
    expect(parsed.files[0]?.hunks[0]?.lines.at(-1)).toMatchObject({ kind: "add", line: 2 })
  })

  test("returns typed errors for malformed diffs instead of throwing", () => {
    const malformed: readonly { readonly diff: string; readonly reason: DiffErrorReason }[] = [
      { diff: "", reason: "empty" },
      { diff: "this is not a diff\njust prose", reason: "no-file-headers" },
      { diff: ["--- a/x.ts", "+++ b/x.ts", "@@ -1,x +1,2 @@", "+const a = 1"].join("\n"), reason: "bad-hunk-header" },
      { diff: ["--- a/x.ts", "+++ b/x.ts", "@@ -1,3 +1,3 @@", "+const a = 1"].join("\n"), reason: "hunk-length" },
      { diff: ["--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "!bogus"].join("\n"), reason: "unexpected-line" },
    ]

    for (const item of malformed) {
      expect(() => review(item.diff)).not.toThrow()
      const result = review(item.diff)
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected a failure")
      expect(result.error._tag).toBe("DiffError")
      expect(result.error.reason).toBe(item.reason)
      expect(typeof result.error.message).toBe("string")
    }
  })
})
