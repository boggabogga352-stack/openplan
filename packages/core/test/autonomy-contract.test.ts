import { describe, expect, test } from "bun:test"
import {
  ContractError,
  define,
  render,
  validate,
  verify,
  type Check,
  type ContractSpec,
  type FieldSpec,
} from "@openplan/core/autonomy/contract/index"

const field = (
  name: string,
  type: FieldSpec["type"],
  required = true,
  description = `${name} description`,
): FieldSpec => ({ name, type, required, description })

const raw = (value: string) => value as unknown as Check

const base = (overrides: Partial<ContractSpec> = {}): ContractSpec => ({
  name: "translate",
  goal: "Translate the supplied text into the requested language.",
  inputs: [
    field("text", "string", true, "Text to translate."),
    field("target", "string", true, "BCP-47 language tag."),
    field("tone", "string", false, "Optional tone hint."),
    field("glossary", "string[]", false, "Terms to preserve."),
    field("verbose", "boolean", false, "Include translator notes."),
    field("limit", "number", false, "Maximum characters."),
  ],
  outputs: [
    field("translation", "string", true, "Translated text."),
    field("terms", "string[]", true, "Glossary terms encountered."),
    field("confidence", "number", true, "Confidence between 0 and 1."),
  ],
  acceptance: ["nonEmpty", "contains:translated", "matches:^Translated:", "minLength:20", "json", "oneOf:high|low"],
  ...overrides,
})

function rejection(run: () => unknown): ContractError {
  try {
    run()
  } catch (error) {
    if (error instanceof ContractError) return error
    throw error
  }
  throw new Error("Expected a ContractError")
}

describe("Autonomy contract render", () => {
  test("includes the goal, every field with its type, and every acceptance rule", () => {
    const contract = define(base())
    const prompt = render(contract)

    expect(prompt).toContain("## Goal")
    expect(prompt).toContain(contract.goal)
    expect(prompt).toContain("## Inputs")
    expect(prompt).toContain("## Required outputs")
    expect(prompt).toContain("## Acceptance")
    for (const spec of [...contract.inputs, ...contract.outputs]) {
      expect(prompt).toContain(`${spec.name}: ${spec.type}`)
      expect(prompt).toContain(spec.description)
    }
    for (const check of contract.acceptance) expect(prompt).toContain(check)
    expect(prompt).toContain(contract.hash)
  })

  test("marks required and optional fields", () => {
    const prompt = render(define(base()))
    expect(prompt).toContain("text: string (required)")
    expect(prompt).toContain("tone: string (optional)")
    expect(prompt).toContain("glossary: string[] (optional)")
  })
})

describe("Autonomy contract hash", () => {
  test("is stable across reordered keys and reordered field and check lists", () => {
    const first = define(base())
    const second = define({
      acceptance: ["oneOf:high|low", "json", "minLength:20", "matches:^Translated:", "contains:translated", "nonEmpty"],
      outputs: [...base().outputs].reverse().map((spec) => ({
        description: spec.description,
        required: spec.required,
        type: spec.type,
        name: spec.name,
      })),
      inputs: [...base().inputs].reverse().map((spec) => ({
        required: spec.required,
        name: spec.name,
        description: spec.description,
        type: spec.type,
      })),
      goal: base().goal,
      name: base().name,
    })

    expect(first.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(second.hash).toBe(first.hash)
    expect(define(base()).hash).toBe(first.hash)
  })

  test("changes when the goal or a field changes", () => {
    const first = define(base())
    expect(define(base({ goal: "Translate something else entirely." })).hash).not.toBe(first.hash)
    expect(define(base({ outputs: [...base().outputs, field("notes", "string", false)] })).hash).not.toBe(first.hash)
  })
})

describe("Autonomy contract definition", () => {
  test("is deeply frozen", () => {
    const contract = define(base())
    expect(Object.isFrozen(contract)).toBe(true)
    expect(Object.isFrozen(contract.inputs)).toBe(true)
    expect(Object.isFrozen(contract.outputs)).toBe(true)
    expect(Object.isFrozen(contract.acceptance)).toBe(true)
    expect(Object.isFrozen(contract.inputs[0])).toBe(true)

    const mutable = contract as unknown as {
      name: string
      inputs: FieldSpec[]
      acceptance: Check[]
    }
    expect(() => {
      mutable.name = "mutated"
    }).toThrow()
    expect(() => {
      mutable.inputs.push(field("extra", "string"))
    }).toThrow()
    const first = contract.inputs[0] as unknown as { name: string }
    expect(() => {
      first.name = "renamed"
    }).toThrow()
    expect(() => {
      mutable.acceptance.push("json")
    }).toThrow()
    expect(contract.name).toBe("translate")
  })

  test("rejects malformed contracts", () => {
    expect(rejection(() => define(base({ name: "   " }))).reason).toBe("name")
    expect(rejection(() => define(base({ goal: "" }))).reason).toBe("goal")
    expect(rejection(() => define(base({ inputs: [field("text", "string"), field("text", "number")] }))).reason).toBe(
      "duplicate",
    )
    expect(rejection(() => define(base({ acceptance: [raw("bogus")] }))).reason).toBe("check")
    expect(rejection(() => define(base({ acceptance: [raw("matches:[")] }))).reason).toBe("regex")
    expect(rejection(() => define(base({ acceptance: [raw("minLength:many")] }))).reason).toBe("check")
    expect(rejection(() => define(base({ acceptance: [raw("oneOf:yes|")] }))).reason).toBe("check")
  })
})

describe("Autonomy contract validate", () => {
  const contract = define(
    base({
      inputs: [
        field("title", "string"),
        field("count", "number"),
        field("tags", "string[]", false),
        field("flag", "boolean", false),
      ],
      acceptance: ["nonEmpty"],
    }),
  )

  test("accepts a complete payload and omits optional fields", () => {
    expect(validate(contract, { title: "Launch", count: 0 })).toEqual([])
    expect(validate(contract, { title: "Launch", count: 3, tags: ["a", "b"], flag: false })).toEqual([])
  })

  test("reports a missing required field", () => {
    const errors = validate(contract, { count: 1 })
    expect(errors).toHaveLength(1)
    expect(errors[0].field).toBe("title")
    expect(errors[0].issue).toBe("missing")
    expect(errors[0].message).toContain("required")
  })

  test("reports every wrong field type", () => {
    const errors = validate(contract, { title: 7, count: "1", tags: "a", flag: "no" })
    expect(errors.map((error) => [error.field, error.issue])).toEqual([
      ["title", "type"],
      ["count", "type"],
      ["tags", "type"],
      ["flag", "type"],
    ])
  })

  test("reports an empty or blank string", () => {
    const errors = validate(contract, { title: "   ", count: 1 })
    expect(errors).toHaveLength(1)
    expect(errors[0].issue).toBe("empty")
  })

  test("reports array items of the wrong type with their index", () => {
    const errors = validate(contract, { title: "Launch", count: 1, tags: ["ok", 2, false] })
    expect(errors.map((error) => [error.issue, error.index])).toEqual([
      ["item", 1],
      ["item", 2],
    ])
    expect(errors[0].message).toContain("item 1")
  })

  test("rejects a non-finite number", () => {
    const errors = validate(contract, { title: "Launch", count: Number.NaN })
    expect(errors[0].issue).toBe("type")
    expect(errors[0].message).toContain("finite")
  })
})

describe("Autonomy contract verify", () => {
  const judged = (acceptance: Check[], outputs: FieldSpec[] = [field("answer", "string")]) =>
    define({
      name: "judged",
      goal: "Produce a judged answer.",
      inputs: [],
      outputs,
      acceptance,
    })

  test("nonEmpty passes and fails per required output", () => {
    const contract = judged(["nonEmpty"])
    expect(verify(contract, { answer: "ready" }).ok).toBe(true)

    const empty = verify(contract, { answer: "   " })
    expect(empty.ok).toBe(false)
    expect(empty.checks[0].check).toBe("nonEmpty")
    expect(empty.checks[0].message).toContain("answer")

    expect(verify(contract, {}).ok).toBe(false)
    expect(verify(judged(["nonEmpty"], [field("answer", "string[]")]), { answer: ["a"] }).ok).toBe(true)
    expect(verify(judged(["nonEmpty"], [field("answer", "string[]")]), { answer: [] }).ok).toBe(false)
  })

  test("contains passes and fails", () => {
    const contract = judged(["contains:shipped"])
    expect(verify(contract, { answer: "order shipped today" }).ok).toBe(true)
    const failure = verify(contract, { answer: "order pending" })
    expect(failure.ok).toBe(false)
    expect(failure.checks[0].message).toContain("shipped")
  })

  test("matches passes and fails", () => {
    const contract = judged(["matches:^ok$"])
    expect(verify(contract, { answer: "ok" }).ok).toBe(true)
    expect(verify(contract, { answer: "ok!" }).ok).toBe(false)
  })

  test("minLength passes and fails", () => {
    const contract = judged(["minLength:5"])
    expect(verify(contract, { answer: " 12345 " }).ok).toBe(true)
    const failure = verify(contract, { answer: "1234" })
    expect(failure.ok).toBe(false)
    expect(failure.checks[0].message).toContain("minimum 5")
  })

  test("json passes and fails", () => {
    const contract = judged(["json"])
    expect(verify(contract, { answer: '{"ok":true}' }).ok).toBe(true)

    const failure = verify(contract, { answer: "not json" })
    expect(failure.ok).toBe(false)
    expect(failure.checks[0].message).toContain('"answer"')
    expect(verify(contract, {}).ok).toBe(false)
  })

  test("oneOf passes and fails", () => {
    const contract = judged(["oneOf:yes|no"])
    expect(verify(contract, { answer: " yes " }).ok).toBe(true)
    const failure = verify(contract, { answer: "maybe" })
    expect(failure.ok).toBe(false)
    expect(failure.checks[0].message).toContain("yes")
  })

  test("oneOf requires exactly one output value", () => {
    const contract = judged(["oneOf:yes|no"], [field("first", "string"), field("second", "string")])
    const failure = verify(contract, { first: "yes", second: "no" })
    expect(failure.ok).toBe(false)
    expect(failure.checks[0].message).toContain("exactly one")
  })

  test("reports every acceptance rule in order with mixed outcomes", () => {
    const contract = judged(["nonEmpty", "contains:ok", "matches:o", "minLength:2", "json", "oneOf:ok|fine"])
    const report = verify(contract, { answer: "ok" })
    expect(report.checks.map((check) => check.check)).toEqual([...contract.acceptance])
    expect(report.checks.map((check) => check.ok)).toEqual([true, true, true, true, false, true])
    expect(report.ok).toBe(false)
    expect(report.checks.every((check) => check.message.length > 0)).toBe(true)
  })
})
