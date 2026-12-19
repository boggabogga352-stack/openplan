import { describe, expect, test } from "bun:test"
import { buildRepoMap, extractSymbols, parseImports, type FileFacts } from "@openplan/core/nexus/repomap"

const file = (path: string, text: string): FileFacts => ({ path, text })

describe("parseImports", () => {
  test("resolves relative specifiers with a TypeScript extension", () => {
    expect(parseImports("src/a.ts", 'import { b } from "./b"')).toEqual(["src/b.ts"])
  })

  test("resolves extensionless imports to their best-effort source sibling", () => {
    expect(parseImports("src/a.ts", 'export { b } from "./index"')).toEqual(["src/index.ts"])
    expect(parseImports("src/nexus/a.ts", 'import { text } from "../lib"')).toEqual(["src/lib.ts"])
  })

  test("resolves parent-relative imports and root-level files", () => {
    expect(parseImports("src/nexus/a.ts", 'import { x } from "../lib/x"')).toEqual(["src/lib/x.ts"])
    expect(parseImports("a.ts", 'import "./b"')).toEqual(["b.ts"])
  })

  test("maps @scope/pkg/sub aliases onto packages/pkg/src", () => {
    expect(parseImports("packages/core/src/a.ts", 'import { text } from "@openplan/util/text"')).toEqual([
      "packages/util/src/text.ts",
    ])
    expect(parseImports("packages/core/src/a.ts", 'import { util } from "@openplan/util"')).toEqual([
      "packages/util/src/index.ts",
    ])
  })

  test("maps the @/ alias onto src", () => {
    expect(parseImports("src/a.ts", 'import { Button } from "@/ui/button"')).toEqual(["src/ui/button.ts"])
  })

  test("ignores external packages, platform builtins and declaration packages", () => {
    const text = [
      'import { z } from "zod"',
      'import { Effect } from "effect"',
      'import { readFile } from "node:fs/promises"',
      'import { describe } from "bun:test"',
      'import type { BunFile } from "@types/bun"',
      'import "#sqlite"',
    ].join("\n")
    expect(parseImports("src/a.ts", text)).toEqual([])
  })

  test("resolves emitted .js extensions back to source and dedupes specifiers", () => {
    const text = ['import { b } from "./b.js"', 'import { c } from "./c"', 'export { c } from "./c"'].join("\n")
    expect(parseImports("src/a.ts", text)).toEqual(["src/b.ts", "src/c.ts"])
  })

  test("covers type imports, dynamic imports and require", () => {
    const text = [
      'import type { Shape } from "./shape"',
      'const later = () => import("./later")',
      'const legacy = require("./legacy")',
    ].join("\n")
    expect(parseImports("src/a.ts", text)).toEqual(["src/later.ts", "src/legacy.ts", "src/shape.ts"])
  })

  test("drops self imports", () => {
    expect(parseImports("src/a.ts", 'export { a } from "./a"')).toEqual([])
  })
})

describe("extractSymbols", () => {
  test("collects exported declarations in source order and ignores internals and comments", () => {
    const text = [
      'import { z } from "./z"',
      "export const alpha = 1",
      "export function beta() {}",
      "export class Gamma {}",
      "export interface Delta { a: string }",
      "export type Epsilon = string",
      "export enum Zeta { A }",
      "const hidden = 1",
      "function internal() {}",
      "// export const commented = 1",
      "/* export const blocked = 1 */",
    ].join("\n")
    expect(extractSymbols(text)).toEqual(["alpha", "beta", "Gamma", "Delta", "Epsilon", "Zeta"])
  })

  test("reads export lists, aliases and default exports", () => {
    expect(extractSymbols("export { alpha as first, type Beta }")).toEqual(["first", "Beta"])
    expect(extractSymbols("export default function named() {}")).toEqual(["named"])
    expect(extractSymbols("export default thing")).toEqual(["thing"])
  })

  test("does not treat re-exports as local symbols", () => {
    expect(extractSymbols('export { remote } from "./remote"')).toEqual([])
    expect(extractSymbols('export type { Remote } from "./remote"')).toEqual([])
  })
})

describe("buildRepoMap", () => {
  test("PageRank favors highly imported files", () => {
    const map = buildRepoMap([
      file("src/app.ts", 'import { core } from "./core"\nexport const app = core'),
      file("src/hub.ts", 'import { core } from "./core"\nexport const hub = core'),
      file("src/core.ts", "export const core = 1\nexport function run() {}"),
      file("src/orphan.ts", "export const orphan = 1\nexport function skip() {}"),
    ])
    const order = map.files.map((entry) => entry.path)
    expect(order.indexOf("src/core.ts")).toBeLessThan(order.indexOf("src/orphan.ts"))
    expect(map.files[0].path).toBe("src/core.ts")
  })

  test("counts importers for every file", () => {
    const map = buildRepoMap([
      file("src/a.ts", 'import { b } from "./b"'),
      file("src/c.ts", 'import { b } from "./b"'),
      file("src/b.ts", "export const b = 1"),
    ])
    const b = map.files.find((entry) => entry.path === "src/b.ts")
    expect(b?.importedBy).toBe(2)
    expect(map.files.find((entry) => entry.path === "src/a.ts")?.imports).toEqual(["src/b.ts"])
  })

  test("resolves directory indexes and emitted extensions against the actual files", () => {
    const map = buildRepoMap([
      file("src/a.ts", 'import { lib } from "./lib"\nimport { view } from "./view.js"'),
      file("src/lib/index.ts", "export const lib = 1"),
      file("src/view.tsx", "export const view = 1"),
    ])
    expect(map.files.find((entry) => entry.path === "src/a.ts")?.imports).toEqual(["src/lib/index.ts", "src/view.tsx"])
  })

  test("focus boosts a matching path", () => {
    const map = buildRepoMap(
      [
        file("src/billing/invoice.ts", "export const total = 1"),
        file("src/user/profile.ts", "export const name = 1"),
      ],
      { focus: "invoice" },
    )
    expect(map.files[0].path).toBe("src/billing/invoice.ts")
  })

  test("focus boosts matching symbols", () => {
    const map = buildRepoMap(
      [
        file("src/a.ts", "export const InvoiceTotal = 1"),
        file("src/b.ts", "export const UserProfile = 1"),
      ],
      { focus: "invoice" },
    )
    expect(map.files[0].path).toBe("src/a.ts")
  })

  test("changed files get a boost over identical peers", () => {
    const text = "export const value = 1"
    const map = buildRepoMap([file("src/alpha.ts", text), file("src/beta.ts", text)], {
      changed: ["src/beta.ts"],
    })
    expect(map.files.map((entry) => entry.path)).toEqual(["src/beta.ts", "src/alpha.ts"])
  })

  test("excludes tests, vendor and generated files unless focused", () => {
    const files = [
      file("src/app.ts", "export const app = 1"),
      file("src/app.test.ts", "export const test = 1"),
      file("src/__tests__/helper.ts", "export const helper = 1"),
      file("vendor/lib.ts", "export const lib = 1"),
      file("src/generated/schema.ts", "export const schema = 1"),
      file("src/types.d.ts", "export type Types = string"),
    ]
    expect(buildRepoMap(files).files.map((entry) => entry.path)).toEqual(["src/app.ts"])

    const focused = buildRepoMap(files, { focus: "vendor" })
    expect(focused.files.map((entry) => entry.path)).toContain("vendor/lib.ts")
    expect(focused.files.map((entry) => entry.path)).not.toContain("src/app.test.ts")
  })

  test("respects the limit and assigns contiguous ranks", () => {
    const files = ["src/f0.ts", "src/f1.ts", "src/f2.ts", "src/f3.ts", "src/f4.ts"].map((path) =>
      file(path, "export const value = 1"),
    )
    const map = buildRepoMap(files, { limit: 2 })
    expect(map.files).toHaveLength(2)
    expect(map.files.map((entry) => entry.rank)).toEqual([1, 2])
  })

  test("orders ties deterministically by path", () => {
    const text = "export const value = 1"
    const map = buildRepoMap([
      file("src/two.ts", text),
      file("src/one.ts", text),
      file("src/three.ts", text),
    ])
    expect(map.files.map((entry) => entry.path)).toEqual(["src/one.ts", "src/three.ts", "src/two.ts"])
    expect(map.text.split("\n").map((line) => line.split(" — ")[0])).toEqual([
      "src/one.ts",
      "src/three.ts",
      "src/two.ts",
    ])
  })

  test("keeps the rendered text inside the token budget", () => {
    const files = Array.from({ length: 30 }, (_, index) =>
      file(`src/feature-${index}.ts`, `export const VeryLongSymbolNameNumber${index} = ${index}`),
    )
    const map = buildRepoMap(files, { limit: 5, maxTokensPerFile: 6 })
    expect(map.tokens).toBeLessThanOrEqual(30)
    expect(map.files.length).toBeLessThanOrEqual(5)
    expect(map.text.split("\n")).toHaveLength(map.files.length)
    for (const line of map.text.split("\n")) expect(line.length).toBeLessThanOrEqual(23)
  })

  test("returns an empty map for an empty repository", () => {
    expect(buildRepoMap([])).toEqual({ files: [], text: "", tokens: 0 })
  })

  test("terminates on circular imports", () => {
    const map = buildRepoMap([
      file("src/a.ts", 'import { b } from "./b"\nexport const a = b'),
      file("src/b.ts", 'import { a } from "./a"\nexport const b = a'),
    ])
    expect(map.files).toHaveLength(2)
    expect(map.files.every((entry) => Number.isFinite(entry.score) && entry.score > 0)).toBe(true)
    expect(map.files.map((entry) => entry.importedBy)).toEqual([1, 1])
  })

  test("renders one line per file with import and symbol counts", () => {
    const map = buildRepoMap([
      file("src/a.ts", 'import { beta } from "./b"\nexport const alpha = 1\nexport function beta() {}'),
      file("src/b.ts", "export const beta = 1"),
    ])
    const lines = map.text.split("\n")
    expect(lines).toContain("src/a.ts — 1 imports, 2 symbols: alpha, beta")
    expect(lines).toContain("src/b.ts — 0 imports, 1 symbols: beta")
    expect(map.files[0].rank).toBe(1)
    expect(map.files[1].rank).toBe(2)
  })

  test("scoring rewards symbol density and penalizes very large files", () => {
    const dense = file("src/dense.ts", "export const one = 1\nexport const two = 2\nexport const three = 3")
    const empty = file("src/empty.ts", "const nothing = 1")
    const huge = file("src/huge.ts", `${"const filler = 1\n".repeat(6000)}export const only = 1`)
    const map = buildRepoMap([dense, empty, huge], { limit: 3 })
    const score = (path: string) => map.files.find((entry) => entry.path === path)?.score ?? 0
    expect(score("src/dense.ts")).toBeGreaterThan(score("src/empty.ts"))
    expect(score("src/dense.ts")).toBeGreaterThan(score("src/huge.ts"))
  })
})
