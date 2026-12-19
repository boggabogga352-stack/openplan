import { describe, expect, test } from "bun:test"
import { groupByFile, parseDiagnostics, summarize, toFixPrompt } from "@openplan/core/nexus/diagnostics"

const tscOutput = [
  "src/app.ts(10,5): error TS2304: Cannot find name 'value'.",
  "src/app.ts(12,1): warning TS6133: 'unused' is declared but its value is never read.",
  "src/util.ts(3,7): error TS1005: ';' expected.",
].join("\n")

describe("tsc", () => {
  test("parses file, position, severity, code, and message", () => {
    const items = parseDiagnostics(tscOutput, "tsc")

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      file: "src/app.ts",
      line: 10,
      column: 5,
      severity: "error",
      code: "TS2304",
      message: "Cannot find name 'value'.",
      source: "tsc",
    })
    expect(items[1]).toMatchObject({ line: 12, column: 1, severity: "warning", code: "TS6133" })
    expect(items[2]).toMatchObject({ file: "src/util.ts", line: 3, column: 7, code: "TS1005" })
  })

  test("keeps a Windows drive path intact", () => {
    const items = parseDiagnostics("C:\\proj\\src\\app.ts(4,2): error TS2304: Cannot find name 'x'.", "tsc")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ file: "C:\\proj\\src\\app.ts", line: 4, column: 2 })
  })

  test("accepts a position without a column", () => {
    const items = parseDiagnostics("src/app.ts(7): error TS1005: ';' expected.", "tsc")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ file: "src/app.ts", line: 7, column: undefined })
  })
})

describe("eslint", () => {
  test("parses stylish output under its file header", () => {
    const output = [
      "/Users/dev/project/src/app.js",
      "  4:10  error  'value' is defined but never used  no-unused-vars",
      "  9:3   warning  Unexpected console statement  no-console",
      "",
      "/Users/dev/project/src/util.js",
      "  2:1  error  Parsing error: Unexpected token",
    ].join("\n")

    const items = parseDiagnostics(output, "eslint")

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      file: "/Users/dev/project/src/app.js",
      line: 4,
      column: 10,
      severity: "error",
      code: "no-unused-vars",
    })
    expect(items[1]).toMatchObject({ line: 9, column: 3, severity: "warning", code: "no-console" })
    expect(items[2]).toMatchObject({
      file: "/Users/dev/project/src/util.js",
      code: undefined,
      message: "Parsing error: Unexpected token",
    })
  })

  test("parses compact output and keeps the rule in parentheses", () => {
    const output = [
      "src/a.js: line 3, col 7, Error - 'x' is not defined (no-undef)",
      "src/b.js: line 8, col 2, Warning - Unexpected var (no-var)",
      "src/c.js: line 1, col 1, Info - Prefer const (prefer-const)",
    ].join("\n")

    const items = parseDiagnostics(output, "eslint")

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({ file: "src/a.js", line: 3, column: 7, severity: "error", code: "no-undef" })
    expect(items[1]).toMatchObject({ severity: "warning", code: "no-var" })
    expect(items[2]).toMatchObject({ severity: "info", code: "prefer-const" })
  })
})

describe("cargo", () => {
  test("attaches the location line that follows a multiline error", () => {
    const output = [
      "   Compiling demo v0.1.0",
      "error[E0308]: mismatched types",
      " --> src/main.rs:10:5",
      "   |",
      '10 |     let x: u32 = "hi";',
      "   |                  ^^^^ expected `u32`, found `&str`",
      "",
      "warning: unused variable: `y`",
      "  --> src/lib.rs:4:9",
      "   |",
    ].join("\n")

    const items = parseDiagnostics(output, "cargo")

    expect(items).toHaveLength(2)
    const error = items.find((item) => item.file === "src/main.rs")
    const warning = items.find((item) => item.file === "src/lib.rs")
    expect(error).toMatchObject({
      line: 10,
      column: 5,
      severity: "error",
      code: "E0308",
      message: "mismatched types",
      source: "cargo",
    })
    expect(warning).toMatchObject({ line: 4, column: 9, severity: "warning", code: undefined })
    expect(warning?.message).toBe("unused variable: `y`")
  })
})

describe("pytest", () => {
  test("reads a traceback frame and the exception line", () => {
    const output = [
      "Traceback (most recent call last):",
      '  File "app/main.py", line 3, in <module>',
      "    run()",
      "ValueError: bad input",
    ].join("\n")

    const items = parseDiagnostics(output, "pytest")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      file: "app/main.py",
      line: 3,
      column: undefined,
      severity: "error",
      message: "ValueError: bad input",
      source: "pytest",
    })
  })

  test("reads the short test summary line", () => {
    const output = [
      "=========================== short test summary info ============================",
      "FAILED tests/test_math.py::test_add - assert 3 == 4",
      "tests/test_math.py:5: AssertionError",
    ].join("\n")

    const items = parseDiagnostics(output, "pytest")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ file: "tests/test_math.py", line: 5, message: "AssertionError" })
  })
})

describe("go", () => {
  test("parses file, line, column, and message", () => {
    const output = ["./main.go:12:3: undefined: helper", "main.go:20:5: too many arguments in call to add"].join("\n")

    const items = parseDiagnostics(output, "go")

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ file: "./main.go", line: 12, column: 3, severity: "error", source: "go" })
    expect(items[0]?.message).toBe("undefined: helper")
    expect(items[1]).toMatchObject({ file: "main.go", line: 20, column: 5 })
  })

  test("uses the line when the column is missing", () => {
    const items = parseDiagnostics("pkg/util.go:9: missing return", "go")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ file: "pkg/util.go", line: 9, column: undefined, message: "missing return" })
  })
})

describe("autodetect", () => {
  test("picks the parser that matches the output", () => {
    const items = parseDiagnostics(tscOutput)

    expect(items).toHaveLength(3)
    expect(items.every((item) => item.source === "tsc")).toBe(true)
  })

  test("keeps the parser with the most matches in mixed output", () => {
    const output = [
      "src/a.ts(1,1): error TS1005: ';' expected.",
      "src/a.ts(2,1): error TS1005: ';' expected.",
      "src/b.ts(3,2): error TS1005: ';' expected.",
      "src/c.js: line 4, col 1, Error - oops (no-undef)",
    ].join("\n")

    const items = parseDiagnostics(output)

    expect(items).toHaveLength(3)
    expect(items.every((item) => item.source === "tsc")).toBe(true)
  })

  test("falls back to the generic parser for an unknown tool", () => {
    const items = parseDiagnostics("src/conf.yaml:4:2: error: unknown key")

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ source: "other", file: "src/conf.yaml", line: 4, column: 2, severity: "error" })
    expect(items[0]?.message).toBe("unknown key")
  })
})

describe("normalization", () => {
  test("dedupes identical diagnostics", () => {
    const repeated = [tscOutput, tscOutput].join("\n")
    const items = parseDiagnostics(repeated, "tsc")

    expect(items).toHaveLength(3)
  })

  test("sorts by file, then line, then column", () => {
    const output = [
      "src/b.ts(9,1): error TS1005: ';' expected.",
      "src/a.ts(10,2): error TS1005: ';' expected.",
      "src/a.ts(2,5): error TS1005: ';' expected.",
    ].join("\n")

    const items = parseDiagnostics(output, "tsc")

    expect(items.map((item) => `${item.file}:${item.line}:${item.column}`)).toEqual([
      "src/a.ts:2:5",
      "src/a.ts:10:2",
      "src/b.ts:9:1",
    ])
  })

  test("ignores blank and noise lines", () => {
    const output = [
      "",
      "Building project...",
      "",
      "Done in 2.1s",
      "src/a.ts(1,1): error TS1005: ';' expected.",
      "",
    ].join("\n")

    const items = parseDiagnostics(output)

    expect(items).toHaveLength(1)
    expect(parseDiagnostics("")).toEqual([])
    expect(parseDiagnostics("\n\n  \n")).toEqual([])
  })
})

describe("summarize", () => {
  test("counts severities, lists unique files, and renders lines", () => {
    const summary = summarize(parseDiagnostics(tscOutput))

    expect(summary.errors).toBe(2)
    expect(summary.warnings).toBe(1)
    expect(summary.info).toBe(0)
    expect(summary.files).toEqual(["src/app.ts", "src/util.ts"])
    expect(summary.clean).toBe(false)
    expect(summary.text).toBe(
      [
        "src/app.ts:10:5 error Cannot find name 'value'.",
        "src/app.ts:12:1 warning 'unused' is declared but its value is never read.",
        "src/util.ts:3:7 error ';' expected.",
      ].join("\n"),
    )
  })

  test("is clean for empty and warning-only input", () => {
    const empty = summarize([])
    expect(empty).toEqual({ errors: 0, warnings: 0, info: 0, files: [], text: "", clean: true })

    const warnings = summarize(parseDiagnostics("src/a.ts(1,1): warning TS6133: unused.", "tsc"))
    expect(warnings).toMatchObject({ errors: 0, warnings: 1, clean: true })
  })

  test("truncates to maxItems and counts the remainder", () => {
    const items = parseDiagnostics(tscOutput)
    const summary = summarize(items, { maxItems: 2 })

    expect(summary.text.split("\n")).toHaveLength(3)
    expect(summary.text.endsWith("... 1 more")).toBe(true)
    expect(summarize(items, { maxItems: 0 }).text).toBe("... 3 more")
  })

  test("counts info separately", () => {
    const items = parseDiagnostics("src/c.js: line 1, col 1, Info - Prefer const (prefer-const)", "eslint")
    const summary = summarize(items)

    expect(summary).toMatchObject({ errors: 0, warnings: 0, info: 1, clean: true })
  })
})

describe("groupByFile", () => {
  test("groups diagnostics per file in sorted file order", () => {
    const groups = groupByFile(parseDiagnostics(tscOutput))

    expect(groups.map((group) => group.file)).toEqual(["src/app.ts", "src/util.ts"])
    expect(groups.map((group) => group.items.length)).toEqual([2, 1])
    expect(groups[0]?.items.map((item) => item.line)).toEqual([10, 12])
  })

  test("puts diagnostics without a file under an empty key", () => {
    const groups = groupByFile([
      { severity: "error", message: "unknown", source: "other" },
      { severity: "error", message: "known", source: "tsc", file: "src/a.ts", line: 1 },
    ])

    expect(groups.map((group) => group.file)).toEqual(["", "src/a.ts"])
  })
})

describe("toFixPrompt", () => {
  test("asks for errors first, lists files, and caps the scope", () => {
    const prompt = toFixPrompt(parseDiagnostics(tscOutput))

    expect(prompt).toContain("Resolve errors first")
    expect(prompt).toContain("- Edit at most 8 files")
    expect(prompt).toContain("Files:")
    expect(prompt).toContain("- src/app.ts")
    expect(prompt).toContain("Counts: 2 errors, 1 warning, 0 info")
    expect(prompt).toContain("Diagnostics:")
    expect(prompt).toContain("src/app.ts:10:5 error TS2304 Cannot find name 'value'.")
    expect(prompt).toContain("src/util.ts:3:7 error TS1005 ';' expected.")
  })

  test("truncates long input", () => {
    const items = Array.from({ length: 60 }, (_, index) => ({
      severity: "error" as const,
      message: `failure ${index}`,
      file: `src/file${index}.ts`,
      line: index + 1,
      source: "tsc" as const,
    }))
    const prompt = toFixPrompt(items)

    expect(prompt).toContain("... 10 more")
    expect(prompt).toContain("... 52 more files")
    expect(prompt).not.toContain("failure 59")
  })

  test("returns a short message when there is nothing to fix", () => {
    expect(toFixPrompt([])).toBe("No diagnostics to fix.")
  })
})
