import { describe, expect, test } from "bun:test"
import {
  buildBrief,
  extractFindings,
  mergeReports,
  summarizeReport,
  type Handoff,
} from "@openplan/core/nexus/handoff"
import { estimateTokens } from "@openplan/core/nexus/text"

const headings = (text: string) =>
  [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? "")

const longText = (prefix: string, repeats: number, suffix: string) =>
  `${prefix}${" middle ".repeat(repeats)}${suffix}`

describe("buildBrief", () => {
  test("renders every section in the required order", () => {
    const text = buildBrief(
      {
        goal: "Ship the importer",
        role: "parser specialist",
        constraints: ["stay offline"],
        files: ["src/import.ts"],
        context: [{ label: "spec", text: "rows are comma separated" }],
        acceptance: ["imports a fixture"],
        avoid: ["touching the network"],
        notes: "the fixture lives in test/fixtures",
      },
      { maxTokens: 2_000, style: "detailed" },
    )

    expect(headings(text)).toEqual([
      "Goal",
      "Role",
      "Constraints",
      "Files",
      "Context",
      "Acceptance",
      "Avoid",
      "Notes",
    ])
    expect(text).toContain("spec: rows are comma separated")
    expect(text).toContain("the fixture lives in test/fixtures")
  })

  test("omits optional sections that are not set", () => {
    const text = buildBrief({ goal: "Only a goal" })
    expect(text).toBe("## Goal\nOnly a goal")
    expect(text).not.toContain("## Role")
    expect(text).not.toContain("## Context")
    expect(text).not.toContain("## Notes")
  })

  test("returns an empty string for an empty handoff", () => {
    expect(buildBrief({ goal: "" })).toBe("")
    expect(buildBrief({ goal: "   " })).toBe("")
  })

  test("stays within the token budget for a large handoff", () => {
    const text = buildBrief(
      {
        goal: "Refactor the parser",
        role: "worker",
        constraints: Array.from({ length: 8 }, (_, index) => `constraint ${index} ${"detail ".repeat(12)}`),
        files: Array.from({ length: 12 }, (_, index) => `src/file-${index}.ts`),
        context: [{ label: "code", text: longText("start ", 400, " end") }],
        acceptance: Array.from({ length: 6 }, (_, index) => `acceptance ${index} ${"ok ".repeat(12)}`),
        avoid: ["rewriting"],
        notes: "notes ".repeat(400),
      },
      { maxTokens: 120 },
    )

    expect(estimateTokens(text)).toBeLessThanOrEqual(120)
    expect(text.startsWith("## Goal")).toBe(true)
  })

  test("clips long context snippets head and tail", () => {
    const text = buildBrief(
      {
        goal: "G",
        context: [{ label: "log", text: longText("HEAD-ALPHA ", 300, " TAIL-OMEGA") }],
      },
      { maxTokens: 100, style: "detailed" },
    )

    expect(text).toContain("log:")
    expect(text).toContain("HEAD-ALPHA")
    expect(text).toContain("TAIL-OMEGA")
    expect(text).toContain("…")
  })

  test("reduces constraints to the first five under pressure", () => {
    const text = buildBrief(
      {
        goal: "Do it",
        constraints: Array.from({ length: 10 }, (_, index) => `C${index + 1} ${"detail ".repeat(10)}`),
      },
      { maxTokens: 150, style: "detailed" },
    )

    expect(text).toContain("C1")
    expect(text).toContain("C5")
    expect(text).not.toContain("C6")
    expect(text.split("\n- C").length - 1).toBe(5)
  })

  test("never drops goal or acceptance even when the budget is tiny", () => {
    const text = buildBrief(
      {
        goal: "goal ".repeat(300),
        acceptance: ["acceptance ".repeat(300)],
        notes: "notes ".repeat(3000),
      },
      { maxTokens: 40 },
    )

    expect(text).toContain("## Goal")
    expect(text).toContain("## Acceptance")
    expect(estimateTokens(text)).toBeLessThanOrEqual(40)
  })

  test("detailed briefs carry more than concise ones", () => {
    const handoff: Handoff = {
      goal: "Audit the queue",
      constraints: Array.from({ length: 8 }, (_, index) => `rule ${index}`),
      context: [{ label: "code", text: longText("head ", 120, " tail") }],
      acceptance: ["all rules checked"],
      notes: "extra detail ".repeat(40),
    }
    const concise = buildBrief(handoff, { maxTokens: 3_000, style: "concise" })
    const detailed = buildBrief(handoff, { maxTokens: 3_000, style: "detailed" })

    expect(detailed.length).toBeGreaterThan(concise.length)
    expect(detailed).toContain("rule 7")
    expect(concise).not.toContain("rule 7")
  })

  test("honors a huge notes field without exceeding the ceiling", () => {
    const text = buildBrief(
      { goal: "Check status", acceptance: ["status checked"], notes: "note ".repeat(20_000) },
      { maxTokens: 80, style: "detailed" },
    )

    expect(estimateTokens(text)).toBeLessThanOrEqual(80)
    expect(text).toContain("## Goal")
    expect(text).toContain("## Acceptance")
  })

  test("is deterministic", () => {
    const handoff: Handoff = {
      goal: "Same input",
      constraints: ["one", "two"],
      context: [{ label: "doc", text: longText("a ", 80, " z") }],
      acceptance: ["done"],
      notes: "steady",
    }
    expect(buildBrief(handoff, { maxTokens: 90 })).toBe(buildBrief(handoff, { maxTokens: 90 }))
  })
})

describe("extractFindings", () => {
  test("extracts bullets, numbered items and headings", () => {
    const findings = extractFindings(
      ["- alpha", "* beta", "1. gamma", "## Delta", "+ epsilon"].join("\n"),
    )
    expect(findings).toEqual(["alpha", "beta", "gamma", "Delta", "epsilon"])
  })

  test("dedupes findings case-insensitively and skips fenced code", () => {
    const findings = extractFindings(
      ["- Repeat me", "- repeat me", "```", "- inside code", "```", "### Done"].join("\n"),
    )
    expect(findings).toEqual(["Repeat me", "Done"])
  })

  test("caps findings at twelve", () => {
    const findings = extractFindings(
      Array.from({ length: 20 }, (_, index) => `- item ${index + 1}`).join("\n"),
    )
    expect(findings).toHaveLength(12)
    expect(findings.at(-1)).toBe("item 12")
  })

  test("returns nothing for plain prose", () => {
    expect(extractFindings("no bullets or headings here")).toEqual([])
  })
})

describe("summarizeReport", () => {
  test("keeps the opening lines and every verdict line", () => {
    const report = [
      "Started the migration",
      "Second line",
      "Third line",
      "Fourth line should be dropped",
      "Tests pass on all targets",
      "Risk: schema drift",
      "Todo: extract the loader",
    ].join("\n")

    const summary = summarizeReport(report)
    expect(summary).toContain("Started the migration")
    expect(summary).toContain("Second line")
    expect(summary).toContain("Third line")
    expect(summary).not.toContain("Fourth line should be dropped")
    expect(summary).toContain("Tests pass on all targets")
    expect(summary).toContain("Risk: schema drift")
    expect(summary).toContain("Todo: extract the loader")
    expect(summary.split("\n").at(-1)).toBe("(7 lines, 6 kept, 3 verdicts)")
  })

  test("closes with counts and respects the token ceiling", () => {
    const report = Array.from({ length: 60 }, (_, index) => `line ${index} changed`).join("\n")
    const summary = summarizeReport(report, 40)
    expect(estimateTokens(summary)).toBeLessThanOrEqual(40)
    expect(summary.split("\n").at(-1)).toContain("60 lines")
  })

  test("returns an empty string for an empty report", () => {
    expect(summarizeReport("")).toBe("")
  })
})

describe("mergeReports", () => {
  test("renders author sections and dedupes shared findings", () => {
    const merged = mergeReports([
      { author: "agent-a", text: "- shared finding\n- only from a" },
      { author: "agent-b", text: "- shared finding\n- only from b" },
    ])

    expect(merged).toContain("## agent-a")
    expect(merged).toContain("## agent-b")
    expect(merged).toContain("only from a")
    expect(merged).toContain("only from b")
    expect(merged.split("shared finding")).toHaveLength(2)
  })

  test("falls back to a first line when a report has no bullets", () => {
    const merged = mergeReports([{ author: "agent-c", text: "Plain summary of work" }])
    expect(merged).toBe("## agent-c\n- Plain summary of work")
  })

  test("is deterministic and stays within the ceiling", () => {
    const reports = [
      { author: "one", text: "- a\n- b" },
      { author: "two", text: "- b\n- c" },
    ]
    const first = mergeReports(reports, 20)
    expect(first).toBe(mergeReports(reports, 20))
    expect(estimateTokens(first)).toBeLessThanOrEqual(20)
  })
})
