import { describe, expect, test } from "bun:test"
import { affectedBy, buildReverseGraph, impact, isTestPath } from "../../src/nexus/impact"
import type { FileFacts } from "../../src/nexus/impact"

const file = (path: string, text = ""): FileFacts => ({ path, text })

const chain = (affected: number) => {
  const files = [file("src/a.ts")]
  for (let index = 0; index < affected; index++) {
    const target = index === 0 ? "a" : `f${index - 1}`
    files.push(file(`src/f${index}.ts`, `import { value } from "./${target}"`))
  }
  return files
}

describe("isTestPath", () => {
  test("matches test and spec suffixes", () => {
    expect(isTestPath("src/impact.test.ts")).toBe(true)
    expect(isTestPath("src/impact.spec.tsx")).toBe(true)
    expect(isTestPath("test/nexus/impact.test.mjs")).toBe(true)
    expect(isTestPath("src/a/b.spec.jsx")).toBe(true)
  })

  test("matches anything inside __tests__", () => {
    expect(isTestPath("packages/core/__tests__/helper.ts")).toBe(true)
    expect(isTestPath("__tests__/fixtures.tsx")).toBe(true)
  })

  test("rejects source files, lookalikes and blanks", () => {
    expect(isTestPath("src/nexus/impact.ts")).toBe(false)
    expect(isTestPath("src/test-utils.ts")).toBe(false)
    expect(isTestPath("src/latest.ts")).toBe(false)
    expect(isTestPath("")).toBe(false)
  })
})

describe("buildReverseGraph", () => {
  test("maps an imported file to its importer", () => {
    const graph = buildReverseGraph([file("src/a.ts"), file("src/b.ts", `import { a } from "./a"`)])
    expect([...graph.entries()]).toEqual([["src/a.ts", ["src/b.ts"]]])
  })

  test("resolves .js specifiers to .ts and directory imports to index files", () => {
    const graph = buildReverseGraph([
      file("src/text.ts"),
      file("src/index.ts", `export * from "./text.js"`),
      file("src/app.ts", `const x = require("./index")`),
    ])
    expect([...graph.entries()]).toEqual([
      ["src/index.ts", ["src/app.ts"]],
      ["src/text.ts", ["src/index.ts"]],
    ])
  })

  test("captures static, re-export, dynamic and require forms", () => {
    const graph = buildReverseGraph([
      file("src/a.ts"),
      file("src/b.ts"),
      file("src/c.ts"),
      file("src/d.ts"),
      file("src/all.ts", `export { a } from "./a"\nexport * from "./b"\nimport("./c")\nrequire("./d")`),
    ])
    expect(graph.get("src/a.ts")).toEqual(["src/all.ts"])
    expect(graph.get("src/b.ts")).toEqual(["src/all.ts"])
    expect(graph.get("src/c.ts")).toEqual(["src/all.ts"])
    expect(graph.get("src/d.ts")).toEqual(["src/all.ts"])
  })

  test("ignores unresolved packages, self imports and duplicate specifiers", () => {
    const graph = buildReverseGraph([
      file("src/a.ts", `import "react"\nimport "./missing"\nimport "./a"`),
      file("src/b.ts", `import "./a"\nimport { a } from "./a"\nrequire("./a")`),
      file("src/c.ts", `import "./a"`),
    ])
    expect([...graph.keys()]).toEqual(["src/a.ts"])
    expect(graph.get("src/a.ts")).toEqual(["src/b.ts", "src/c.ts"])
  })
})

describe("affectedBy", () => {
  test("returns the transitive closure of dependents", () => {
    expect(affectedBy(chain(3), ["src/a.ts"])).toEqual(["src/f0.ts", "src/f1.ts", "src/f2.ts"])
  })

  test("excludes the changed files even inside a cycle", () => {
    const files = [
      file("src/a.ts", `import "./b"`),
      file("src/b.ts", `import "./a"`),
      file("src/c.ts", `import "./b"`),
    ]
    expect(affectedBy(files, ["src/a.ts"])).toEqual(["src/b.ts", "src/c.ts"])
    expect(affectedBy(files, ["src/a.ts", "src/b.ts"])).toEqual(["src/c.ts"])
  })

  test("survives a three-node cycle without looping", () => {
    const files = [
      file("src/a.ts", `import "./b"`),
      file("src/b.ts", `import "./c"`),
      file("src/c.ts", `import "./a"`),
    ]
    expect(affectedBy(files, ["src/a.ts"])).toEqual(["src/b.ts", "src/c.ts"])
  })

  test("dedupes a diamond of importers", () => {
    const files = [
      file("src/a.ts"),
      file("src/b.ts", `import "./a"`),
      file("src/c.ts", `import "./a"`),
      file("src/d.ts", `import "./b"\nimport "./c"`),
    ]
    expect(affectedBy(files, ["src/a.ts"])).toEqual(["src/b.ts", "src/c.ts", "src/d.ts"])
  })

  test("returns nothing for an empty changed list", () => {
    expect(affectedBy(chain(2), [])).toEqual([])
  })

  test("returns nothing for a changed path outside the file set", () => {
    expect(affectedBy([file("src/a.ts", `import "./gone"`)], ["src/gone.ts"])).toEqual([])
  })

  test("is deterministic across input order", () => {
    const forward = affectedBy(chain(4), ["src/a.ts"])
    const shuffled = affectedBy([...chain(4)].reverse(), ["src/a.ts"])
    expect(shuffled).toEqual(forward)
    expect(forward).toEqual([...forward].sort())
    expect(new Set(forward).size).toBe(forward.length)
  })
})

describe("risk", () => {
  test("is low below three affected files", () => {
    expect(impact(chain(2), ["src/a.ts"]).risk).toBe("low")
  })

  test("is medium from three affected files", () => {
    expect(impact(chain(3), ["src/a.ts"]).risk).toBe("medium")
  })

  test("is high from eight affected files", () => {
    expect(impact(chain(8), ["src/a.ts"]).risk).toBe("high")
  })

  test("is high when a changed file is an index barrel", () => {
    const report = impact(
      [file("src/index.ts", `export * from "./a"`), file("src/a.ts"), file("src/app.ts", `import "./index"`)],
      ["src/index.ts"],
    )
    expect(report.risk).toBe("high")
    expect(report.reasons.some((reason) => reason.includes("barrel/index"))).toBe(true)
  })

  test("is high when a changed file is a re-export-only barrel", () => {
    const report = impact(
      [file("src/public.ts", `export * from "./a"\nexport { b } from "./b"`), file("src/a.ts"), file("src/b.ts")],
      ["src/public.ts"],
    )
    expect(report.risk).toBe("high")
  })

  test("is high when a changed file is a config file", () => {
    expect(impact([file("package.json", "{}")], ["package.json"]).risk).toBe("high")
    expect(impact([file("tsconfig.base.json", "{}")], ["tsconfig.base.json"]).risk).toBe("high")
    expect(impact([file("src/a.ts")], ["vite.config.ts"]).risk).toBe("high")
  })
})

describe("impact", () => {
  test("reports missing changed paths in reasons without throwing", () => {
    const report = impact([file("src/a.ts"), file("src/b.ts", `import "./a"`)], ["src/a.ts", "src/gone.ts"])
    expect(report.changed).toEqual(["src/a.ts", "src/gone.ts"])
    expect(report.affected).toEqual(["src/b.ts"])
    expect(report.reasons.some((reason) => reason.includes("src/gone.ts"))).toBe(true)
    expect(report.reasons.some((reason) => reason.includes("not in the file set"))).toBe(true)
  })

  test("counts consumers and names the top ones", () => {
    const files = [
      file("src/a.ts"),
      file("src/b.ts", `import "./a"`),
      file("src/c.ts", `import "./a"`),
      file("src/d.ts", `import "./b"`),
    ]
    const report = impact(files, ["src/a.ts"])
    expect(report.reasons).toContain("2 files import src/a.ts")
  })

  test("lists affected tests and dedupes them", () => {
    const files = [
      file("src/lib.ts"),
      file("src/app.ts", `import "./lib"`),
      file("test/app.test.ts", `import "../src/app"`),
      file("test/lib.test.ts", `import "../src/lib"\nimport "../src/lib"`),
      file("test/notes.spec.tsx", `import "../src/app"`),
    ]
    const report = impact(files, ["src/lib.ts"])
    expect(report.affected).toEqual(["src/app.ts", "test/app.test.ts", "test/lib.test.ts", "test/notes.spec.tsx"])
    expect(report.tests).toEqual(["test/app.test.ts", "test/lib.test.ts", "test/notes.spec.tsx"])
    expect(new Set(report.tests).size).toBe(report.tests.length)
  })

  test("normalizes and dedupes the changed list", () => {
    const report = impact([file("src/a.ts")], ["./src/a.ts", "src//a.ts"])
    expect(report.changed).toEqual(["src/a.ts"])
  })

  test("writes a one-line summary with counts and risk", () => {
    const files = [file("src/lib.ts"), file("src/app.ts", `import "./lib"`), file("test/app.test.ts", `import "../src/app"`)]
    const report = impact(files, ["src/lib.ts"])
    expect(report.summary).toContain("1 changed file")
    expect(report.summary).toContain("2 files")
    expect(report.summary).toContain("1 test")
    expect(report.summary).toContain("risk")
    expect(report.summary).not.toContain("\n")
  })

  test("handles an empty changed list", () => {
    const report = impact(chain(2), [])
    expect(report.changed).toEqual([])
    expect(report.affected).toEqual([])
    expect(report.tests).toEqual([])
    expect(report.risk).toBe("low")
    expect(report.reasons).toContain("no changed files provided")
    expect(report.summary).toContain("0 changed files")
  })
})
