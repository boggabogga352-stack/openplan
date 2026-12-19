import { describe, expect, test } from "bun:test"
import {
  makePromptRegistry,
  PromptError,
  utility,
  type PromptDefinition,
  type PromptMetrics,
} from "@openplan/core/autonomy/prompts/index"

const greeting = (version: string, template = "Hello {{name}}"): PromptDefinition => ({
  id: "greeting",
  version,
  template,
  variables: ["name"],
  tags: ["chat"],
})

const expectPromptError = (run: () => unknown): PromptError => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(PromptError)
    return error as PromptError
  }
  throw new Error("expected a PromptError")
}

describe("Autonomy prompt registry", () => {
  test("rejects placeholders that were never declared", () => {
    const registry = makePromptRegistry()
    const error = expectPromptError(() =>
      registry.register({
        id: "answer",
        version: "1.0.0",
        template: "Explain {{topic}} for {{audience}}.",
        variables: ["topic"],
      }),
    )
    expect(error.reason).toBe("unknown-placeholder")
    expect(error.variables).toEqual(["audience"])
    expect(error.message).toContain("audience")
  })

  test("rejects declared variables the template never uses", () => {
    const registry = makePromptRegistry()
    const error = expectPromptError(() =>
      registry.register({
        id: "answer",
        version: "1.0.0",
        template: "Explain {{topic}}.",
        variables: ["topic", "audience"],
      }),
    )
    expect(error.reason).toBe("unused-variable")
    expect(error.variables).toEqual(["audience"])
    expect(error.message).toContain("audience")
  })

  test("renders in strict mode and rejects unknown variables, while lenient mode ignores them", () => {
    const registry = makePromptRegistry()
    registry.register({
      id: "answer",
      version: "1.0.0",
      template: "Explain {{topic}} in {{count}} words.",
      variables: ["topic", "count"],
    })

    expect(registry.render("answer", { topic: "vectors", count: 50 })).toBe("Explain vectors in 50 words.")

    const error = expectPromptError(() => registry.render("answer", { topic: "vectors", count: 50, extra: "x" }))
    expect(error.reason).toBe("unknown-variables")
    expect(error.variables).toEqual(["extra"])

    expect(registry.render("answer", { topic: "vectors", count: 50, extra: "x" }, { mode: "lenient" })).toBe(
      "Explain vectors in 50 words.",
    )

    const lenient = makePromptRegistry({ mode: "lenient" })
    lenient.register({ id: "plain", version: "1", template: "{{value}}", variables: ["value"] })
    expect(lenient.render("plain", { value: "kept", ignored: "dropped" })).toBe("kept")
  })

  test("missing variables fail with a typed error that names every one", () => {
    const registry = makePromptRegistry()
    registry.register({
      id: "answer",
      version: "1.0.0",
      template: "Explain {{topic}} for {{audience}} in a {{tone}} tone.",
      variables: ["audience", "tone", "topic"],
    })

    for (const mode of ["strict", "lenient"] as const) {
      const error = expectPromptError(() => registry.render("answer", { topic: "vectors" }, { mode }))
      expect(error.reason).toBe("missing-variables")
      expect(error.variables).toEqual(["audience", "tone"])
      expect(error.message).toContain("audience")
      expect(error.message).toContain("tone")
    }
  })

  test("lists one latest entry per id, sorted by id and filtered by tag", () => {
    const registry = makePromptRegistry()
    registry.register(greeting("1.9.0", "Hi {{name}}"))
    registry.register({ ...greeting("1.10.0", "Hello {{name}}"), tags: ["chat", "final"] })
    registry.register({
      id: "summarize",
      version: "0.1.0",
      template: "Summarize {{text}}",
      variables: ["text"],
      tags: ["text"],
    })

    const listed = registry.list()
    expect(listed.map((entry) => entry.id)).toEqual(["greeting", "summarize"])
    expect(listed[0]?.version).toBe("1.10.0")
    expect(listed[0]?.tags).toEqual(["chat", "final"])

    expect(registry.render("greeting", { name: "Ada" })).toBe("Hello Ada")
    expect(registry.render("greeting", "1.9.0", { name: "Ada" })).toBe("Hi Ada")
    expect(registry.versions("greeting").map((entry) => entry.version)).toEqual(["1.10.0", "1.9.0"])

    expect(registry.list({ tag: "chat" }).map((entry) => entry.id)).toEqual(["greeting"])
    expect(registry.list({ tag: "text" }).map((entry) => entry.id)).toEqual(["summarize"])
    expect(registry.list({ tag: "missing" })).toEqual([])
  })

  test("diffs lines and variable usage between versions", () => {
    const registry = makePromptRegistry()
    registry.register({
      id: "answer",
      version: "1.0.0",
      template: "Hello {{name}}\nContext: {{context}}\nAnswer in {{tone}}.",
      variables: ["name", "context", "tone"],
    })
    registry.register({
      id: "answer",
      version: "2.0.0",
      template: "Hello {{name}} from {{org}}\nAnswer in {{tone}} tone: {{tone}}.",
      variables: ["name", "tone", "org"],
    })

    const result = registry.diff("answer", "1.0.0", "2.0.0")
    expect(result.added).toEqual([
      "Hello {{name}} from {{org}}",
      "Answer in {{tone}} tone: {{tone}}.",
    ])
    expect(result.removed).toEqual(["Hello {{name}}", "Context: {{context}}", "Answer in {{tone}}."])
    expect(result.variables.added).toEqual(["org"])
    expect(result.variables.removed).toEqual(["context"])
    expect(result.variables.changed).toEqual(["tone"])

    const empty = registry.diff("answer", "1.0.0", "1.0.0")
    expect(empty.added).toEqual([])
    expect(empty.removed).toEqual([])
    expect(empty.variables.changed).toEqual([])
  })

  test("scores versions on a normalised utility and picks the best one", () => {
    expect(utility({ successRate: 1, avgLatencyMs: 0, tokens: 0 })).toBe(1)
    expect(utility({ successRate: 0, avgLatencyMs: 0, tokens: 0 })).toBe(0.4)
    expect(utility({ successRate: 90, avgLatencyMs: 0, tokens: 0 })).toBe(utility({ successRate: 0.9, avgLatencyMs: 0, tokens: 0 }))

    const registry = makePromptRegistry()
    registry.register({ id: "assistant", version: "1.0.0", template: "{{question}}", variables: ["question"] })
    registry.register({ id: "assistant", version: "2.0.0", template: "Help: {{question}}", variables: ["question"] })

    const slow: PromptMetrics = { successRate: 0.5, avgLatencyMs: 1_000, tokens: 2_000 }
    const fast: PromptMetrics = { successRate: 0.95, avgLatencyMs: 500, tokens: 1_000 }
    expect(registry.score("assistant", "1.0.0", slow).utility).toBeLessThan(registry.score("assistant", "2.0.0", fast).utility)
    expect(registry.best("assistant")?.version).toBe("2.0.0")

    const perfect = registry.score("assistant", "1.0.0", { successRate: 1, avgLatencyMs: 0, tokens: 0 })
    expect(perfect.utility).toBe(1)
    expect(registry.best("assistant")?.version).toBe("1.0.0")

    registry.score("assistant", { successRate: 0.8, avgLatencyMs: 200, tokens: 500 })
    expect(registry.scores("assistant").map((entry) => entry.version)).toEqual(["2.0.0", "1.0.0"])
    expect(registry.scores("assistant").find((entry) => entry.version === "2.0.0")?.metrics.successRate).toBe(0.8)
  })

  test("rejects duplicate id and version registrations", () => {
    const registry = makePromptRegistry()
    registry.register(greeting("1.0.0"))

    const error = expectPromptError(() => registry.register(greeting("1.0.0")))
    expect(error.reason).toBe("duplicate-version")
    expect(error.message).toContain("1.0.0")

    registry.register(greeting("1.1.0"))
    expect(registry.versions("greeting")).toHaveLength(2)
  })
})