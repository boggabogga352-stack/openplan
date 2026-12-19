import { describe, expect, test } from "bun:test"
import { buildGraph, index, type SourceFile } from "@openplan/core/autonomy/graph/index"

const project: readonly SourceFile[] = [
  {
    path: "src/a.ts",
    text: [
      'import { beta } from "./b"',
      'import { gamma } from "./c"',
      'import type { Kind } from "./types"',
      "",
      'export const alpha: Kind = "a"',
      "",
      "export type Alpha = { value: number }",
      "",
      "export interface Config {",
      "  name: string",
      "}",
      "",
      "export function run() {",
      "  return beta() + gamma() + alpha",
      "}",
      "",
      "const hidden = 2",
      "",
      "function internal() {",
      "  return hidden",
      "}",
    ].join("\n"),
  },
  {
    path: "src/b.ts",
    text: [
      'import { gamma } from "./c"',
      "",
      "export function beta() {",
      "  return gamma() + 1",
      "}",
      "",
      "export class Beta {}",
      "",
      "function secret() {}",
    ].join("\n"),
  },
  {
    path: "src/c.ts",
    text: [
      'import { alpha } from "./a"',
      "",
      "export function gamma() {",
      "  return alpha",
      "}",
      "",
      "export interface Gamma {",
      "  value: number",
      "}",
      "",
      "enum Internal {",
      "  One,",
      "}",
    ].join("\n"),
  },
  {
    path: "src/types.ts",
    text: ['export type Kind = "a" | "b"', "", "export interface Point {", "  x: number", "  y: number", "}"].join(
      "\n",
    ),
  },
]

describe("Autonomy repo dependency graph", () => {
  test("indexes a four-file project into symbols, imports and exports", () => {
    const graph = index(project)

    expect(graph.files).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/types.ts"])
    expect(graph.dependencies("src/a.ts")).toEqual(["src/b.ts", "src/c.ts", "src/types.ts"])
    expect(graph.dependencies("src/types.ts")).toEqual([])
    expect(graph.exportedByFile["src/a.ts"]).toEqual(["Alpha", "Config", "alpha", "run"])
    expect(graph.exportedByFile["src/c.ts"]).toEqual(["Gamma", "gamma"])
    expect(graph.symbolsByFile["src/b.ts"]?.map((symbol) => symbol.name)).toEqual(["beta", "Beta", "secret"])
  })

  test("resolves direct dependents and dependencies", () => {
    const graph = buildGraph(project)

    expect(graph.dependencies("src/a.ts")).toEqual(["src/b.ts", "src/c.ts", "src/types.ts"])
    expect(graph.dependents("src/a.ts")).toEqual(["src/c.ts"])
    expect(graph.dependents("src/b.ts")).toEqual(["src/a.ts"])
    expect(graph.dependents("src/c.ts")).toEqual(["src/a.ts", "src/b.ts"])
    expect(graph.dependents("src/types.ts")).toEqual(["src/a.ts"])
  })

  test("transitive traversal respects direction and maxDepth", () => {
    const graph = index(project)

    expect(graph.transitive("src/c.ts", { direction: "dependencies", maxDepth: 1 })).toEqual([
      { path: "src/a.ts", depth: 1 },
    ])
    expect(graph.transitive("src/c.ts", { direction: "dependencies", maxDepth: 2 })).toEqual([
      { path: "src/a.ts", depth: 1 },
      { path: "src/b.ts", depth: 2 },
      { path: "src/types.ts", depth: 2 },
    ])
    expect(graph.transitive("src/types.ts", { direction: "dependents", maxDepth: 1 })).toEqual([
      { path: "src/a.ts", depth: 1 },
    ])
    expect(graph.transitive("src/types.ts", { direction: "dependents", maxDepth: 3 })).toEqual([
      { path: "src/a.ts", depth: 1 },
      { path: "src/c.ts", depth: 2 },
      { path: "src/b.ts", depth: 3 },
    ])
  })

  test("symbol lookup reports kind, line and exported flag across files", () => {
    const graph = index(project)

    expect(graph.symbols("gamma")).toEqual([
      { name: "gamma", kind: "function", path: "src/c.ts", line: 3, exported: true },
    ])
    expect(graph.symbols("hidden")).toEqual([
      { name: "hidden", kind: "const", path: "src/a.ts", line: 17, exported: false },
    ])
    expect(graph.symbols("Point")).toEqual([
      { name: "Point", kind: "interface", path: "src/types.ts", line: 3, exported: true },
    ])
  })

  test("impact ranks reverse closure by distance and honours the cap", () => {
    const graph = index(project)

    expect(graph.impact(["src/a.ts"])).toEqual([
      { path: "src/c.ts", distance: 1 },
      { path: "src/b.ts", distance: 2 },
    ])
    expect(graph.impact(["src/types.ts"])).toEqual([
      { path: "src/a.ts", distance: 1 },
      { path: "src/c.ts", distance: 2 },
      { path: "src/b.ts", distance: 3 },
    ])
    expect(graph.impact(["src/types.ts"], { limit: 1 })).toEqual([{ path: "src/a.ts", distance: 1 }])
    expect(graph.impact(["src/types.ts"], { maxDepth: 1 })).toEqual([{ path: "src/a.ts", distance: 1 }])
  })

  test("detects a three-file import cycle and ignores acyclic leaves", () => {
    const graph = index(project)

    expect(graph.cycles()).toEqual([["src/a.ts", "src/b.ts", "src/c.ts"]])
  })

  test("unknown paths and names return empty results instead of throwing", () => {
    const graph = index(project)

    expect(graph.dependencies("src/missing.ts")).toEqual([])
    expect(graph.dependents("src/missing.ts")).toEqual([])
    expect(graph.transitive("src/missing.ts", { direction: "dependencies", maxDepth: 3 })).toEqual([])
    expect(graph.symbols("missing")).toEqual([])
    expect(graph.impact(["src/missing.ts"])).toEqual([])
    expect(graph.impact([])).toEqual([])
    expect(index([]).cycles()).toEqual([])
  })

  test("unresolved specifiers stay visible and re-exports become edges", () => {
    const graph = index([
      {
        path: "src/entry.ts",
        text: ['import "./missing"\nimport { x } from "external"\nexport * from "./barrel"'].join("\n"),
      },
      { path: "src/barrel.ts", text: 'export { x } from "./entry"\nexport const y = 1' },
    ])

    expect(graph.importsByFile["src/entry.ts"]).toEqual(["src/barrel.ts"])
    expect(graph.unresolvedByFile["src/entry.ts"]).toEqual(["./missing", "external"])
    expect(graph.exportedByFile["src/barrel.ts"]).toEqual(["x", "y"])
    expect(graph.dependencies("src/barrel.ts")).toEqual(["src/entry.ts"])
    expect(graph.cycles()).toEqual([["src/barrel.ts", "src/entry.ts"]])
  })

  test("indexes Rust use trees, functions, structs and enums", () => {
    const graph = index([
      {
        path: "src/lib.rs",
        text: [
          "use crate::model::Thing;",
          "",
          "pub fn run(item: Thing) -> i32 {",
          "    item.value",
          "}",
          "",
          "pub struct Engine {",
          "    size: i32,",
          "}",
          "",
          "pub enum Mode {",
          "    Fast,",
          "}",
        ].join("\n"),
      },
      {
        path: "src/model.rs",
        text: ["pub struct Thing {", "    pub value: i32,", "}", "", "fn helper() {}"].join("\n"),
      },
    ])

    expect(graph.dependencies("src/lib.rs")).toEqual(["src/model.rs"])
    expect(graph.symbols("run")).toEqual([
      { name: "run", kind: "function", path: "src/lib.rs", line: 3, exported: true },
    ])
    expect(graph.symbols("Engine")).toEqual([
      { name: "Engine", kind: "struct", path: "src/lib.rs", line: 7, exported: true },
    ])
    expect(graph.symbols("Mode")).toEqual([
      { name: "Mode", kind: "enum", path: "src/lib.rs", line: 11, exported: true },
    ])
    expect(graph.symbols("helper")).toEqual([
      { name: "helper", kind: "function", path: "src/model.rs", line: 5, exported: false },
    ])
  })
})
