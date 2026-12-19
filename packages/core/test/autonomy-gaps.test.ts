import { describe, expect, test } from "bun:test"
import { analyse, report, type SourceFile } from "@openplan/core/autonomy/gaps/index"

const math: SourceFile = {
  path: "src/math.ts",
  text: [
    "export const add = (a: number, b: number) => a + b",
    "export function subtract(a: number, b: number) {",
    "  return a - b",
    "}",
    "export interface Point { x: number; y: number }",
    "export type Pair = [number, number]",
  ].join("\n"),
}

const mathTest: SourceFile = {
  path: "test/math.test.ts",
  text: [
    'import { add } from "../src/math"',
    'test("adds", () => expect(add(1, 2)).toBe(3))',
    "const point: Point = { x: 0, y: 0 }",
  ].join("\n"),
}

describe("autonomy gaps", () => {
  test("reports exactly the unreferenced exports with their names and kinds", () => {
    const analysis = analyse([math], [mathTest])
    const { findings, summary } = analysis.report()

    expect(findings).toHaveLength(4)
    expect(summary.gaps.map((gap) => [gap.symbol, gap.kind])).toEqual([
      ["Pair", "type"],
      ["subtract", "function"],
    ])
    expect(summary.testedSymbols).toBe(2)
    expect(summary.untestedSymbols).toBe(2)
  })

  test("exposes a coverage hint per symbol", () => {
    const symbols = analyse([math], [mathTest]).files[0]!.symbols
    const add = symbols.find((symbol) => symbol.name === "add")!
    const pair = symbols.find((symbol) => symbol.name === "Pair")!

    expect(add.tested).toBe(true)
    expect(add.testFiles).toEqual(["test/math.test.ts"])
    expect(add.coverageHint).toContain("Referenced by 1 test file")
    expect(pair.tested).toBe(false)
    expect(pair.coverageHint).toContain('No test references "Pair"')
    expect(pair.coverageHint).toContain("type")
  })

  test("ignores barrels, declaration files and generated files", () => {
    const files: SourceFile[] = [
      math,
      { path: "src/index.ts", text: ['export * from "./math"', 'export { add as sum } from "./math"'].join("\n") },
      { path: "src/types.d.ts", text: "export interface Hidden { value: number }" },
      { path: "src/generated/client.ts", text: "export const client = 1" },
    ]
    const tests: SourceFile[] = [
      { path: "test/barrel.test.ts", text: 'import { add } from "../src/index"\nexpect(add(1, 2)).toBe(3)' },
    ]

    const analysis = analyse(files, tests)
    const paths = analysis.files.map((file) => file.path)
    const symbols = analysis.report().findings.map((finding) => finding.symbol)

    expect(paths).toEqual(["src/math.ts"])
    expect(symbols).not.toContain("Hidden")
    expect(symbols).not.toContain("client")
    expect(symbols).not.toContain("sum")
    expect(analysis.report().findings.find((finding) => finding.symbol === "add")?.tested).toBe(true)
  })

  test("a fully tested file reports no gaps and a ratio of one", () => {
    const source: SourceFile = {
      path: "src/strings.ts",
      text: ["export const upper = (value: string) => value.toUpperCase()", "export type Upper = string"].join("\n"),
    }
    const tests: SourceFile[] = [
      { path: "test/strings.test.ts", text: "expect(upper(value)).toBe(value)\nconst text: Upper = value" },
    ]

    const { findings, summary } = analyse([source], tests).report()

    expect(findings.every((finding) => finding.tested)).toBe(true)
    expect(summary.gaps).toEqual([])
    expect(summary.exportedSymbols).toBe(2)
    expect(summary.testedSymbols).toBe(2)
    expect(summary.ratio).toBe(1)
    expect(summary.filesWithZeroTests).toEqual([])
  })

  test("computes the ratio and lists files with zero tests", () => {
    const untouched: SourceFile = {
      path: "src/untouched.ts",
      text: ["export function alpha() {}", "export function beta() {}"].join("\n"),
    }

    const summary = analyse([math, untouched], [mathTest]).report().summary

    expect(summary.exportedSymbols).toBe(6)
    expect(summary.testedSymbols).toBe(2)
    expect(summary.untestedSymbols).toBe(4)
    expect(summary.ratio).toBe(0.3333)
    expect(summary.filesWithZeroTests).toEqual(["src/untouched.ts"])
  })

  test("sorts findings by path then symbol", () => {
    const files: SourceFile[] = [
      { path: "src/b.ts", text: ["export function zeta() {}", "export function alpha() {}"].join("\n") },
      { path: "src/a.ts", text: ["export function omega() {}", "export function delta() {}"].join("\n") },
    ]

    const findings = analyse(files, []).report().findings

    expect(findings.map((finding) => `${finding.path}:${finding.symbol}`)).toEqual([
      "src/a.ts:delta",
      "src/a.ts:omega",
      "src/b.ts:alpha",
      "src/b.ts:zeta",
    ])
  })

  test("follows re-export and import chains, including aliases", () => {
    const files: SourceFile[] = [
      math,
      { path: "src/index.ts", text: 'export { add as sum } from "./math"' },
    ]
    const tests: SourceFile[] = [
      {
        path: "test/sum.test.ts",
        text: ['import { sum as total } from "../src/index"', "expect(total(1, 2)).toBe(3)"].join("\n"),
      },
    ]

    const add = analyse(files, tests)
      .report()
      .findings.find((finding) => finding.symbol === "add")

    expect(add?.tested).toBe(true)
  })

  test("skips exported names that start with an underscore", () => {
    const source: SourceFile = {
      path: "src/internal.ts",
      text: ["export function _helper() {}", "export function visible() {}"].join("\n"),
    }

    const symbols = analyse([source], []).report().findings.map((finding) => finding.symbol)

    expect(symbols).toEqual(["visible"])
  })

  test("is safe on empty and malformed input", () => {
    const empty = analyse().report()
    expect(empty.findings).toEqual([])
    expect(empty.summary).toEqual({
      files: 0,
      filesWithZeroTests: [],
      exportedSymbols: 0,
      testedSymbols: 0,
      untestedSymbols: 0,
      ratio: 0,
      gaps: [],
    })

    const malformed = analyse(
      [null, { path: 1, text: "x" }, { path: "src/odd.ts" }, { path: "src/odd.ts", text: 42 }, math] as never,
      [{ path: "test/odd.test.ts", text: null }] as never,
    )
    expect(malformed.report().summary.exportedSymbols).toBe(4)
    expect(malformed.tests).toEqual([])
  })

  test("report is also available as a standalone helper", () => {
    const analysis = analyse([math], [mathTest])

    expect(report(analysis)).toEqual(analysis.report())
  })
})