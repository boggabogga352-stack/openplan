/**
 * Verification. Each claim is routed to the one checker that can decide it; when that checker is absent the claim is
 * `unverified`, never `verified`. A checker that throws degrades only its own claim, and no input makes `check` throw.
 */
import type {
  Checker,
  CheckResult,
  Claim,
  CommandRanClaim,
  CountClaim,
  FileExistsClaim,
  LineRefClaim,
  Outcome,
  TestsPassClaim,
  TypecheckPassClaim,
  VerifyEnv,
} from "./types.js"

type Invocation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const invoke = async <T>(run: () => T | Promise<T>): Promise<Invocation<T>> => {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const result = (
  claim: Claim,
  status: CheckResult["status"],
  evidence: string,
  checker: Checker | null,
): CheckResult => ({ claim, status, evidence, checker })

const unverified = (claim: Claim, evidence: string, checker: Checker | null = null) =>
  result(claim, "unverified", evidence, checker)

const outcomeEvidence = (label: string, outcome: Outcome) => {
  const parts = [outcome.passed ? `${label} passed` : `${label} failed`]
  if (outcome.total !== undefined) parts.push(`${outcome.total} total`)
  if (outcome.failed !== undefined) parts.push(`${outcome.failed} failed`)
  if (outcome.detail !== undefined && outcome.detail !== "") parts.push(outcome.detail)
  return parts.join(", ")
}

const outcomeResult = async (
  claim: TestsPassClaim | TypecheckPassClaim,
  run: VerifyEnv["testResult"],
  checker: "testResult" | "typecheckResult",
  label: string,
): Promise<CheckResult> => {
  if (run === undefined) return unverified(claim, `no ${checker} checker in env`, null)

  const outcome = await invoke(run)
  if (!outcome.ok) return unverified(claim, `${checker} checker failed: ${outcome.error}`, checker)

  return result(
    claim,
    outcome.value.passed ? "verified" : "failed",
    outcomeEvidence(label, outcome.value),
    checker,
  )
}

const fileExistsResult = async (claim: FileExistsClaim, env: VerifyEnv): Promise<CheckResult> => {
  if (env.fileExists === undefined) return unverified(claim, `no fileExists checker in env`, null)

  const exists = await invoke(() => env.fileExists!(claim.path))
  if (!exists.ok) return unverified(claim, `fileExists checker failed: ${exists.error}`, "fileExists")

  return result(
    claim,
    exists.value ? "verified" : "failed",
    exists.value ? `file "${claim.path}" exists` : `file "${claim.path}" does not exist`,
    "fileExists",
  )
}

const lineRefResult = async (claim: LineRefClaim, env: VerifyEnv): Promise<CheckResult> => {
  if (env.readFileLine !== undefined) {
    const read = await invoke(() => env.readFileLine!(claim.path, claim.line))
    if (!read.ok) return unverified(claim, `readFileLine checker failed: ${read.error}`, "readFileLine")

    if (read.value === null || read.value === undefined) {
      return result(claim, "failed", `"${claim.path}" has no line ${claim.line}`, "readFileLine")
    }

    const preview = read.value.trim().replace(/\s+/g, " ").slice(0, 80)
    const content = preview === "" ? "blank line" : preview
    return result(
      claim,
      "verified",
      `line ${claim.line} of "${claim.path}": ${content}`,
      "readFileLine",
    )
  }

  if (env.fileExists !== undefined) {
    const exists = await invoke(() => env.fileExists!(claim.path))
    if (!exists.ok) return unverified(claim, `fileExists checker failed: ${exists.error}`, "fileExists")
    if (!exists.value) return result(claim, "failed", `file "${claim.path}" does not exist`, "fileExists")
    return unverified(claim, `file "${claim.path}" exists but line ${claim.line} was not checked`, "fileExists")
  }

  return unverified(claim, `no readFileLine or fileExists checker in env`, null)
}

const commandRanResult = async (claim: CommandRanClaim, env: VerifyEnv): Promise<CheckResult> => {
  if (env.commandRan === undefined) return unverified(claim, `no commandRan checker in env`, null)

  const ran = await invoke(() => env.commandRan!(claim.command))
  if (!ran.ok) return unverified(claim, `commandRan checker failed: ${ran.error}`, "commandRan")

  return result(
    claim,
    ran.value ? "verified" : "failed",
    ran.value
      ? `command ran: ${claim.command}`
      : `command not found in run log: ${claim.command}`,
    "commandRan",
  )
}

const isTestCount = (unit: string) => /^(?:test|spec|case|check|assertion|failure)/.test(unit)

const countResult = async (claim: CountClaim, env: VerifyEnv): Promise<CheckResult> => {
  if (!isTestCount(claim.unit)) {
    return unverified(claim, `no checker for count of ${claim.unit}`, null)
  }

  if (env.testResult === undefined) return unverified(claim, `no testResult checker in env`, null)

  const outcome = await invoke(env.testResult)
  if (!outcome.ok) return unverified(claim, `testResult checker failed: ${outcome.error}`, "testResult")

  const reported = claim.unit.startsWith("failure") ? outcome.value.failed : outcome.value.total
  if (reported === undefined) {
    return unverified(claim, `testResult did not report a ${claim.unit} count`, "testResult")
  }

  return result(
    claim,
    reported === claim.count ? "verified" : "failed",
    reported === claim.count
      ? `testResult reported ${reported} ${claim.unit}`
      : `testResult reported ${reported} ${claim.unit}, not ${claim.count}`,
    "testResult",
  )
}

const verify = async (claim: Claim, env: VerifyEnv): Promise<CheckResult> => {
  switch (claim.kind) {
    case "testsPass":
      return outcomeResult(claim, env.testResult, "testResult", "tests")
    case "typecheckPass":
      return outcomeResult(claim, env.typecheckResult, "typecheckResult", "typecheck")
    case "fileExists":
      return fileExistsResult(claim, env)
    case "lineRef":
      return lineRefResult(claim, env)
    case "commandRan":
      return commandRanResult(claim, env)
    case "count":
      return countResult(claim, env)
    case "url":
      return unverified(claim, `no URL checker in env`, null)
    case "version":
      return unverified(claim, `no version checker in env`, null)
  }

  return unverified(claim, `unsupported claim`, null)
}

/** Check each claim in order. Results line up one-to-one with `claims`. */
export const check = async (
  claims: readonly Claim[],
  env: VerifyEnv = {},
): Promise<readonly CheckResult[]> => {
  const list = Array.isArray(claims) ? claims : []
  return Promise.all(list.map((claim) => verify(claim, env ?? {})))
}