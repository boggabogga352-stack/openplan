/**
 * A typed contract broker for delegation.
 *
 * A contract records what a subagent is given (`inputs`), what it must return (`outputs`), and how its result is
 * judged (`acceptance`). `define` freezes the contract and seals it with a hash that ignores object key order and
 * the order of field and check lists, so two callers describing the same work always see the same identity.
 *
 * - `render` turns a contract into the delegation prompt a subagent receives.
 * - `validate` checks a caller's input payload field by field.
 * - `verify` runs the acceptance checks against a subagent's result.
 *
 * Everything is pure. `define` refuses a malformed contract with `ContractError`; the other functions never throw.
 */
import { createHash } from "node:crypto"

export const FieldTypes = ["string", "number", "boolean", "string[]"] as const

export type FieldType = (typeof FieldTypes)[number]

/** One named, typed, described value crossing the delegation boundary. */
export interface FieldSpec {
  readonly name: string
  readonly type: FieldType
  readonly required: boolean
  readonly description: string
}

/**
 * An acceptance rule. `nonEmpty` and `json` take no argument; the rest carry their argument after a colon.
 * `oneOf` separates its options with `|`.
 */
export type Check =
  | "nonEmpty"
  | "json"
  | `contains:${string}`
  | `matches:${string}`
  | `minLength:${number}`
  | `oneOf:${string}`

export interface Contract {
  readonly name: string
  readonly goal: string
  readonly inputs: readonly FieldSpec[]
  readonly outputs: readonly FieldSpec[]
  readonly acceptance: readonly Check[]
  /** SHA-256 of the canonical contract, independent of key and list order. */
  readonly hash: string
}

export interface ContractSpec {
  readonly name: string
  readonly goal: string
  readonly inputs: readonly FieldSpec[]
  readonly outputs: readonly FieldSpec[]
  readonly acceptance: readonly Check[]
}

export type ContractErrorReason = "name" | "goal" | "field" | "duplicate" | "acceptance" | "check" | "regex"

/** The contract itself is malformed: it can never be delegated. */
export class ContractError extends Error {
  readonly _tag = "ContractError"
  readonly reason: ContractErrorReason

  constructor(reason: ContractErrorReason, message: string) {
    super(message)
    this.name = "ContractError"
    this.reason = reason
  }
}

export type ValidationIssue = "missing" | "type" | "empty" | "item"

/** A single input field failed validation. `index` is set for `item` errors. */
export interface ValidationError {
  readonly field: string
  readonly issue: ValidationIssue
  readonly expected: FieldType
  readonly message: string
  readonly index?: number
}

export interface CheckResult {
  readonly check: Check
  readonly ok: boolean
  readonly message: string
}

export interface Verification {
  readonly ok: boolean
  readonly checks: readonly CheckResult[]
}

const quote = (value: string) => JSON.stringify(value)

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const byName = (left: { readonly name: string }, right: { readonly name: string }) => compare(left.name, right.name)

function canonical(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => compare(left, right))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`
}

function seal(contract: Omit<Contract, "hash">): string {
  return createHash("sha256")
    .update(
      canonical({
        acceptance: [...contract.acceptance].sort(compare),
        goal: contract.goal,
        inputs: [...contract.inputs].sort(byName),
        name: contract.name,
        outputs: [...contract.outputs].sort(byName),
      }),
    )
    .digest("hex")
}

function normalizeCheck(check: string): Check {
  if (check === "nonEmpty" || check === "json") return check
  const separator = check.indexOf(":")
  const kind = separator === -1 ? check : check.slice(0, separator)
  const argument = separator === -1 ? "" : check.slice(separator + 1)
  if (kind === "contains") {
    if (argument.length === 0)
      throw new ContractError("check", `acceptance check ${quote(check)} needs text after "contains:"`)
    return `contains:${argument}`
  }
  if (kind === "matches") {
    if (argument.length === 0)
      throw new ContractError("check", `acceptance check ${quote(check)} needs a pattern after "matches:"`)
    try {
      new RegExp(argument)
    } catch {
      throw new ContractError("regex", `acceptance check ${quote(check)} is not a valid regular expression`)
    }
    return `matches:${argument}`
  }
  if (kind === "minLength") {
    if (!/^\d+$/.test(argument))
      throw new ContractError(
        "check",
        `acceptance check ${quote(check)} needs a non-negative integer after "minLength:"`,
      )
    return `minLength:${Number(argument)}`
  }
  if (kind === "oneOf") {
    const options = argument.split("|").map((option) => option.trim())
    if (options.some((option) => option.length === 0))
      throw new ContractError("check", `acceptance check ${quote(check)} needs "|"-separated options after "oneOf:"`)
    return `oneOf:${options.join("|")}`
  }
  throw new ContractError("check", `unknown acceptance check ${quote(check)}`)
}

function normalizeFields(fields: readonly FieldSpec[], side: "inputs" | "outputs"): readonly FieldSpec[] {
  if (!Array.isArray(fields)) throw new ContractError("field", `contract ${side} must be an array`)
  const seen = new Set<string>()
  return Object.freeze(
    fields.map((field, index) => {
      const name = typeof field?.name === "string" ? field.name.trim() : ""
      if (name.length === 0) throw new ContractError("field", `${side}[${index}] needs a non-empty name`)
      if (seen.has(name)) throw new ContractError("duplicate", `duplicate ${side} field ${quote(name)}`)
      seen.add(name)
      const type = (field as { readonly type?: unknown }).type
      if (typeof type !== "string" || !(FieldTypes as readonly string[]).includes(type))
        throw new ContractError("field", `field ${quote(name)} has unknown type ${quote(String(type))}`)
      if (typeof field.required !== "boolean")
        throw new ContractError("field", `field ${quote(name)} needs a boolean "required"`)
      const description = typeof field.description === "string" ? field.description.trim() : ""
      if (description.length === 0) throw new ContractError("field", `field ${quote(name)} needs a description`)
      return Object.freeze({ name, type: type as FieldType, required: field.required, description })
    }),
  )
}

/** Freeze a delegation contract and compute its stable hash. */
export function define(spec: ContractSpec): Contract {
  if (!spec || typeof spec !== "object") throw new ContractError("name", "contract must be an object")
  const name = typeof spec.name === "string" ? spec.name.trim() : ""
  if (name.length === 0) throw new ContractError("name", "contract name must be a non-empty string")
  const goal = typeof spec.goal === "string" ? spec.goal.trim() : ""
  if (goal.length === 0) throw new ContractError("goal", "contract goal must be a non-empty string")
  const inputs = normalizeFields(spec.inputs, "inputs")
  const outputs = normalizeFields(spec.outputs, "outputs")
  if (!Array.isArray(spec.acceptance)) throw new ContractError("acceptance", "contract acceptance must be an array")
  const acceptance = Object.freeze(spec.acceptance.map((check) => normalizeCheck(check)))
  const body = { name, goal, inputs, outputs, acceptance }
  return Object.freeze({ ...body, hash: seal(body) })
}

function formatField(field: FieldSpec): string {
  return `- ${field.name}: ${field.type} (${field.required ? "required" : "optional"}) — ${field.description}`
}

function gloss(check: Check): string {
  if (check === "nonEmpty") return "every required output must be present and non-empty"
  if (check === "json") return "every provided string output must be valid JSON"
  const separator = check.indexOf(":")
  const kind = check.slice(0, separator)
  const argument = check.slice(separator + 1)
  if (kind === "contains") return `the output text must contain ${quote(argument)}`
  if (kind === "matches") return `the output text must match /${argument}/`
  if (kind === "minLength") return `the output text must be at least ${argument} characters long`
  return `the single output value must be exactly one of ${argument.split("|").map(quote).join(", ")}`
}

/** Render the delegation prompt a subagent receives. */
export function render(contract: Contract): string {
  const section = (heading: string, lines: readonly string[]) =>
    [`## ${heading}`, ...(lines.length > 0 ? lines : ["- none"])].join("\n")
  return [
    `# Delegation contract: ${contract.name}`,
    "",
    "## Goal",
    contract.goal,
    "",
    section("Inputs", contract.inputs.map(formatField)),
    "",
    section("Required outputs", contract.outputs.map(formatField)),
    "",
    "Return only the outputs listed above, honouring their declared types.",
    "",
    section(
      "Acceptance",
      contract.acceptance.map((check) => `- ${check} — ${gloss(check)}`),
    ),
    "",
    `Contract hash: ${contract.hash}`,
  ].join("\n")
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const describeType = (value: unknown) => {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function fieldError(
  field: string,
  issue: ValidationIssue,
  expected: FieldType,
  message: string,
  index?: number,
): ValidationError {
  return index === undefined ? { field, issue, expected, message } : { field, issue, expected, message, index }
}

/** Check an input payload against the contract's inputs. An empty array means the payload is valid. */
export function validate(contract: Contract, payload: unknown): readonly ValidationError[] {
  const record = isRecord(payload) ? payload : {}
  const errors: ValidationError[] = []
  for (const spec of contract.inputs) {
    const value = record[spec.name]
    if (value === undefined || value === null) {
      if (spec.required)
        errors.push(fieldError(spec.name, "missing", spec.type, `field ${quote(spec.name)} is required but missing`))
      continue
    }
    if (spec.type === "string") {
      if (typeof value !== "string") {
        errors.push(
          fieldError(
            spec.name,
            "type",
            spec.type,
            `field ${quote(spec.name)} must be a string, received ${describeType(value)}`,
          ),
        )
      } else if (value.trim().length === 0) {
        errors.push(fieldError(spec.name, "empty", spec.type, `field ${quote(spec.name)} must not be empty`))
      }
      continue
    }
    if (spec.type === "number") {
      if (typeof value !== "number") {
        errors.push(
          fieldError(
            spec.name,
            "type",
            spec.type,
            `field ${quote(spec.name)} must be a number, received ${describeType(value)}`,
          ),
        )
      } else if (!Number.isFinite(value)) {
        errors.push(fieldError(spec.name, "type", spec.type, `field ${quote(spec.name)} must be a finite number`))
      }
      continue
    }
    if (spec.type === "boolean") {
      if (typeof value !== "boolean") {
        errors.push(
          fieldError(
            spec.name,
            "type",
            spec.type,
            `field ${quote(spec.name)} must be a boolean, received ${describeType(value)}`,
          ),
        )
      }
      continue
    }
    if (!Array.isArray(value)) {
      errors.push(
        fieldError(
          spec.name,
          "type",
          spec.type,
          `field ${quote(spec.name)} must be an array of strings, received ${describeType(value)}`,
        ),
      )
      continue
    }
    value.forEach((item, index) => {
      if (typeof item !== "string") {
        errors.push(
          fieldError(
            spec.name,
            "item",
            spec.type,
            `field ${quote(spec.name)} item ${index} must be a string, received ${describeType(item)}`,
            index,
          ),
        )
      }
    })
  }
  return errors
}

interface Present {
  readonly spec: FieldSpec
  readonly value: unknown
}

function presentOutputs(contract: Contract, result: Record<string, unknown>): Present[] {
  const present: Present[] = []
  for (const spec of contract.outputs) {
    const value = result[spec.name]
    if (value === undefined || value === null) continue
    present.push({ spec, value })
  }
  return present
}

function asText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : String(item))).join("\n")
  return String(value)
}

function outputText(contract: Contract, result: Record<string, unknown>): string {
  return presentOutputs(contract, result)
    .map((entry) => asText(entry.value))
    .join("\n")
    .trim()
}

const passed = (check: Check, message: string): CheckResult => ({ check, ok: true, message })
const failed = (check: Check, message: string): CheckResult => ({ check, ok: false, message })

function runNonEmpty(contract: Contract, result: Record<string, unknown>, check: Check): CheckResult {
  const empty = contract.outputs
    .filter((output) => output.required)
    .filter((output) => {
      const value = result[output.name]
      if (value === undefined || value === null) return true
      if (typeof value === "string") return value.trim().length === 0
      if (Array.isArray(value)) return value.length === 0
      return false
    })
    .map((output) => output.name)
  return empty.length === 0
    ? passed(check, "every required output is present and non-empty")
    : failed(check, `required outputs are missing or empty: ${empty.join(", ")}`)
}

function runJSON(contract: Contract, result: Record<string, unknown>, check: Check): CheckResult {
  const strings = presentOutputs(contract, result).flatMap((entry) =>
    typeof entry.value === "string" ? [{ name: entry.spec.name, value: entry.value }] : [],
  )
  if (strings.length === 0) return failed(check, "no string output to parse as JSON")
  for (const entry of strings) {
    try {
      JSON.parse(entry.value)
    } catch {
      return failed(check, `output ${quote(entry.name)} is not valid JSON`)
    }
  }
  return passed(check, `every string output parses as JSON (${strings.length})`)
}

function runCheck(contract: Contract, result: Record<string, unknown>, check: Check): CheckResult {
  if (check === "nonEmpty") return runNonEmpty(contract, result, check)
  if (check === "json") return runJSON(contract, result, check)
  const separator = check.indexOf(":")
  const kind = check.slice(0, separator)
  const argument = check.slice(separator + 1)
  if (kind === "contains") {
    const text = outputText(contract, result)
    return text.includes(argument)
      ? passed(check, `output text contains ${quote(argument)}`)
      : failed(check, `output text does not contain ${quote(argument)}`)
  }
  if (kind === "matches") {
    const text = outputText(contract, result)
    return new RegExp(argument).test(text)
      ? passed(check, `output text matches /${argument}/`)
      : failed(check, `output text does not match /${argument}/`)
  }
  if (kind === "minLength") {
    const text = outputText(contract, result)
    const minimum = Number(argument)
    return text.length >= minimum
      ? passed(check, `output text has ${text.length} characters, minimum ${minimum}`)
      : failed(check, `output text has ${text.length} characters, minimum ${minimum}`)
  }
  if (kind === "oneOf") {
    const options = argument.split("|")
    const values = presentOutputs(contract, result)
    if (values.length !== 1) return failed(check, `oneOf needs exactly one output value, received ${values.length}`)
    const value = asText(values[0].value).trim()
    const allowed = options.map(quote).join(", ")
    return options.includes(value)
      ? passed(check, `output value ${quote(value)} is one of ${allowed}`)
      : failed(check, `output value ${quote(value)} is not one of ${allowed}`)
  }
  return failed(check, `unknown acceptance check ${quote(check)}`)
}

/** Run every acceptance check against a subagent result. */
export function verify(contract: Contract, result: unknown): Verification {
  const record = isRecord(result) ? result : {}
  const checks = contract.acceptance.map((check) => runCheck(contract, record, check))
  return { ok: checks.every((check) => check.ok), checks }
}
