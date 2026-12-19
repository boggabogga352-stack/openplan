import { describe, expect, test } from "bun:test"
import { Verify } from "@openplan/core/autonomy/verify/index"
import type { CheckResult, VerifyEnv } from "@openplan/core/autonomy/verify/index"

const mixed =
  "All tests pass. Typecheck passed. Updated `README.md`. See `src/app.ts:12`. Ran `bun test`. Fixed 3 tests. Docs at https://example.com/docs. Bumped to v2.6.4."

const statuses = async (text: string, env: VerifyEnv = {}): Promise<readonly CheckResult["status"][]> =>
  (await Verify.audit(text, env)).claims.map((entry) => entry.status)

const only = async (text: string, env: VerifyEnv = {}) => {
  const audit = await Verify.audit(text, env)
  expect(audit.claims).toHaveLength(1)

  const claim = audit.claims[0]
  if (claim === undefined) throw new Error("expected one claim")

  return claim
}

describe("extract", () => {
  test("returns every claim kind in document order with a sentence and confidence", () => {
    const claims = Verify.extract(mixed)

    expect(claims.map((claim) => claim.kind)).toEqual([
      "testsPass",
      "typecheckPass",
      "fileExists",
      "lineRef",
      "commandRan",
      "count",
      "url",
      "version",
    ])
    expect(claims.map(Verify.label)).toEqual([
      "testsPass:pass",
      "typecheckPass:pass",
      "fileExists:README.md",
      "lineRef:src/app.ts:12",
      "commandRan:bun test",
      "count:3 tests",
      "url:https://example.com/docs",
      "version:2.6.4",
    ])
    expect(claims.every((claim) => claim.sentence.length > 0)).toBe(true)
    expect(claims.every((claim) => claim.confidence > 0 && claim.confidence <= 1)).toBe(true)
  })

  test("keeps a line reference from also becoming a fileExists claim", () => {
    const claims = Verify.extract("The fix lives at `src/app.ts:12`.")

    expect(claims.map((claim) => claim.kind)).toEqual(["lineRef"])

    const claim = claims[0]
    if (claim?.kind !== "lineRef") throw new Error("expected a lineRef")

    expect(claim.path).toBe("src/app.ts")
    expect(claim.line).toBe(12)
  })

  test("ignores claims in code spans on conditional sentences", () => {
    expect(Verify.extract("If tests pass, deploy.")).toEqual([])
  })

  test("is stable across repeated calls", () => {
    expect(Verify.extract(mixed)).toEqual(Verify.extract(mixed))
  })

  test("treats odd input as empty text", () => {
    expect(Verify.extract(undefined as unknown as string)).toEqual([])
    expect(Verify.extract(42 as unknown as string)).toEqual([])
  })
})

describe("check", () => {
  test("all tests pass without a testResult is unverified", async () => {
    const claim = await only("All tests pass.")
    const audit = await Verify.audit("All tests pass.")

    expect(claim.status).toBe("unverified")
    expect(claim.evidence).toContain("testResult")
    expect(audit.summary.unverified).toBe(1)
    expect(audit.summary.score).toBe(0)
  })

  test("all tests pass with a passing testResult is verified", async () => {
    const env: VerifyEnv = { testResult: () => ({ passed: true, total: 3, failed: 0 }) }
    const claim = await only("All tests pass.", env)

    expect(claim.status).toBe("verified")
    expect(claim.evidence).toContain("tests passed")
    expect(claim.evidence).toContain("3 total")
  })

  test("a failing testResult contradicts the claim", async () => {
    const env: VerifyEnv = { testResult: () => ({ passed: false, total: 3, failed: 1, detail: "1 test failed" }) }
    const audit = await Verify.audit("All tests pass.", env)
    const claim = audit.claims[0]

    expect(claim?.status).toBe("failed")
    expect(claim?.evidence).toContain("tests failed")
    expect(audit.summary.contradicted).toBe(1)
    expect(audit.summary.verified).toBe(0)
  })

  test("typecheck follows the same rule", async () => {
    expect(await statuses("Typecheck passed.")).toEqual(["unverified"])
    expect(await statuses("Typecheck passed.", { typecheckResult: () => ({ passed: true }) })).toEqual(["verified"])
    expect(await statuses("Typecheck passed.", { typecheckResult: () => ({ passed: false }) })).toEqual(["failed"])
  })

  test("a lineRef to an existing line is verified", async () => {
    const env: VerifyEnv = {
      readFileLine: (path, line) => (path === "file.ts" && line === 12 ? "  export const answer = 42" : null),
    }
    const claim = await only("The fix is at `file.ts:12`.", env)

    expect(claim.status).toBe("verified")
    expect(claim.evidence).toContain("line 12")
    expect(claim.evidence).toContain("export const answer = 42")
  })

  test("a lineRef to a missing line is contradicted", async () => {
    const env: VerifyEnv = { readFileLine: (path, line) => (path === "file.ts" && line === 12 ? "ok" : null) }
    const audit = await Verify.audit("The fix is at `file.ts:999`.", env)
    const claim = audit.claims[0]

    expect(claim?.status).toBe("failed")
    expect(claim?.evidence).toContain("no line 999")
    expect(audit.summary.contradicted).toBe(1)
  })

  test("a fileExists checker alone cannot verify a line", async () => {
    expect(await statuses("The fix is at `file.ts:12`.", { fileExists: () => true })).toEqual(["unverified"])
    expect(await statuses("The fix is at `file.ts:12`.", { fileExists: () => false })).toEqual(["failed"])
  })

  test("fileExists is verified only by its checker", async () => {
    expect(await statuses("Updated `README.md`.")).toEqual(["unverified"])
    expect(await statuses("Updated `README.md`.", { fileExists: (path) => path === "README.md" })).toEqual([
      "verified",
    ])
    expect(await statuses("Updated `README.md`.", { fileExists: () => false })).toEqual(["failed"])
  })

  test("commandRan is honoured only for a command in the env log", async () => {
    const logged = (log: readonly string[]): VerifyEnv => ({ commandRan: (command) => log.includes(command) })

    expect(await statuses("Ran `bun test` to confirm.", logged(["bun test"]))).toEqual(["verified"])
    expect(await statuses("Ran `bun test` to confirm.", logged(["bun run typecheck"]))).toEqual(["failed"])
    expect(await statuses("Ran `bun test` to confirm.")).toEqual(["unverified"])
  })

  test("a count is compared with the reported test total", async () => {
    const env: VerifyEnv = { testResult: () => ({ passed: true, total: 14 }) }
    const claims = await Verify.check(Verify.extract("14 tests passed."), env)

    expect(claims.map((entry) => entry.status)).toEqual(["verified", "verified"])
    expect(await statuses("12 tests passed.", env)).toEqual(["failed", "verified"])
    expect(await statuses("12 files changed.")).toEqual(["unverified"])
  })

  test("url and version claims have no checker here and stay unverified", async () => {
    expect(await statuses("Docs: https://example.com/docs")).toEqual(["unverified"])
    expect(await statuses("Released v2.6.4.")).toEqual(["unverified"])
  })

  test("a throwing checker downgrades to unverified instead of throwing", async () => {
    const env: VerifyEnv = {
      testResult: () => {
        throw new Error("runner exploded")
      },
    }
    const claim = await only("All tests pass.", env)

    expect(claim.status).toBe("unverified")
    expect(claim.evidence).toContain("runner exploded")
  })

  test("an empty claim list produces an empty result list", async () => {
    expect(await Verify.check([])).toEqual([])
  })
})

describe("audit", () => {
  test("reports score math and the sentences that lack evidence", async () => {
    const env: VerifyEnv = { fileExists: (path) => path === "a.ts" }
    const audit = await Verify.audit("`a.ts` exists, `b.ts` exists, and all tests pass.", env)

    expect(audit.summary).toEqual({ verified: 1, unverified: 1, contradicted: 1, total: 3, score: 0.3333 })
    expect(audit.missingEvidence).toEqual(["`a.ts` exists, `b.ts` exists, and all tests pass."])
  })

  test("flags vague quantifiers that have no count claim", async () => {
    const audit = await Verify.audit("All tests pass. Every file was updated. 100% of the suite is green.")

    expect(audit.flagged.map((flag) => flag.quantifier)).toEqual(["all", "every", "100%"])
    expect(audit.flagged[0]?.sentence).toBe("All tests pass.")
  })

  test("does not flag a quantifier next to a count claim", async () => {
    const audit = await Verify.audit("All 14 tests pass.")

    expect(audit.flagged).toEqual([])
    expect(audit.claims.map((entry) => entry.claim.kind)).toContain("count")
  })

  test("orders claims deterministically", async () => {
    const audit = await Verify.audit(mixed)
    const again = await Verify.audit(mixed)

    expect(audit).toEqual(again)
    expect(audit.claims.map((entry) => Verify.label(entry.claim))).toEqual(
      Verify.extract(mixed).map(Verify.label),
    )

    const starts = audit.claims.map((entry) => entry.claim.start)
    expect(starts).toEqual([...starts].sort((left, right) => left - right))
  })

  test("handles empty text without throwing", async () => {
    const audit = await Verify.audit("")

    expect(audit.claims).toEqual([])
    expect(audit.missingEvidence).toEqual([])
    expect(audit.flagged).toEqual([])
    expect(audit.summary).toEqual({ verified: 0, unverified: 0, contradicted: 0, total: 0, score: 0 })
  })
})