import { describe, expect, test } from "bun:test"
import { byteLength, compress, explain, type Compression, type Item } from "@openplan/core/autonomy/compress/index"

const item = (id: string, text: string, kind = "note"): Item => ({ id, text, kind })

const contentLines = (text: string): string[] => text.split("\n").map((line) => line.replace(/ x\d+$/u, ""))

const assertGrounded = (inputs: readonly Item[], result: Compression) => {
  for (const kept of result.items) {
    for (const line of contentLines(kept.text)) {
      expect(inputs.some((input) => input.text.includes(line))).toBe(true)
    }
  }
}

describe("Autonomy context compressor", () => {
  test("merges near-duplicates and keeps the richest variant", () => {
    const inputs = [
      item("short", "Ship the parser behind a feature flag."),
      item("rich", "Ship the parser behind a feature flag before Friday."),
      item("other", "The support rotation moves to Monday."),
    ]

    const result = compress(inputs, { budgetBytes: 10_000 })

    expect(result.items.map((kept) => kept.id)).toEqual(["rich", "other"])
    expect(explain(result)).toEqual(result.explain())
    expect(result.items[0]?.text).toBe(inputs[1]?.text as string)
    expect(result.items[0]?.sources).toEqual(["short", "rich"])
    expect(result.dropped).toEqual(["short"])

    const merged = result.explain().find((entry) => entry.id === "short")
    expect(merged?.action).toBe("merged")
    expect(merged?.mergedInto).toBe("rich")
    expect(merged?.bytesAfter).toBe(0)
    expect(merged?.reason).toContain("Jaccard")

    const winner = result.explain().find((entry) => entry.id === "rich")
    expect(winner?.action).toBe("merged")
    expect(winner?.sources).toEqual(["short", "rich"])
  })

  test("leaves items apart when they fall below the similarity threshold", () => {
    const inputs = [item("a", "Ship the parser behind a feature flag."), item("b", "Ship the indexer after lunch.")]

    expect(compress(inputs, { budgetBytes: 10_000 }).items).toHaveLength(2)
    expect(compress(inputs, { budgetBytes: 10_000, mergeThreshold: 0.99 }).items).toHaveLength(2)
  })

  test("collapses repeated log lines into an xN form", () => {
    const input = item(
      "log",
      ["retrying connection", "retrying connection", "retrying connection", "retrying connection", "connected"].join(
        "\n",
      ),
      "log",
    )

    const result = compress([input], { budgetBytes: 10_000 })

    expect(result.items[0]?.text).toBe("retrying connection x4\nconnected")
    expect(result.items[0]?.sources).toEqual(["log"])
    expect(result.explain()[0]?.action).toBe("stripped")
    expect(result.explain()[0]?.reason).toContain("repeated line(s) removed")
  })

  test("removes license headers, shell banners and progress noise", () => {
    const input = item(
      "file",
      [
        "/*",
        " * Copyright (c) 2024 Acme Corp.",
        " * SPDX-License-Identifier: MIT",
        " */",
        "decision: keep the compressor model-free.",
        "==> Building core",
        "[####      ] 40%",
        "40%",
      ].join("\n"),
      "file",
    )

    const result = compress([input], { budgetBytes: 10_000 })

    expect(result.items[0]?.text).toBe("decision: keep the compressor model-free.")
    expect(result.report.inputBytes).toBeGreaterThan(result.report.outputBytes)
    expect(result.explain()[0]?.action).toBe("stripped")
  })

  test("keeps decision sentences and drops prose when over budget", () => {
    const inputs = [
      item(
        "plan",
        "We must keep the API backwards compatible. Extra background detail follows here for context.",
        "decision",
      ),
      item(
        "notes",
        "The cache warms slowly in winter. Rendering happens on the server. The team liked the blue theme.",
      ),
    ]

    const result = compress(inputs, { budgetBytes: 60 })

    const plan = result.items.find((kept) => kept.id === "plan")
    expect(plan?.text).toContain("We must keep the API backwards compatible.")
    expect(plan?.text).not.toContain("Extra background detail")
    expect(result.items.some((kept) => kept.id === "notes")).toBe(false)
    expect(result.report.outputBytes).toBeLessThanOrEqual(60)
    expect(result.report.shortened).toBe(1)
    expect(result.explain().find((entry) => entry.id === "plan")?.action).toBe("shortened")
    expect(result.explain().find((entry) => entry.id === "notes")?.action).toBe("dropped")
  })

  test("never emits text that is not a substring of an input", () => {
    const inputs = [
      item(
        "dump",
        [
          "Copyright 2024 Acme — all rights reserved.",
          "décision: garder le compresseur sans modèle ✓",
          "==> Installing",
          "[===>      ] 30%",
          "migration step one",
          "migration step one",
          "migration step one",
          "We must not lose the audit trail.",
        ].join("\r\n"),
        "file",
      ),
      item("dup", "décision: garder le compresseur sans modèle ✓ et sans réseau."),
      item("plan", "We must not lose the audit trail. Padding sentence with many extra words that cost bytes."),
      item(
        "repeat",
        "The service restarts nightly. Keep the restart window short.\nThe service restarts nightly. Keep the restart window short.",
      ),
    ]

    for (const budget of [0, 15, 60, 200, 10_000]) {
      const result = compress(inputs, { budgetBytes: budget })
      assertGrounded(inputs, result)
    }
  })

  test("respects the byte budget across sizes", () => {
    const inputs = [
      item("a", "alpha beta gamma delta epsilon. deuxième phrase de remplissage ici."),
      item("b", "We must keep the ledger append-only. The ledger stores events in order of arrival."),
      item("c", "zêta ".repeat(200), "log"),
      item("d", "unrelated note about the office plant"),
    ]

    for (const budget of [0, 1, 20, 64, 150, 400, 2_000, 20_000]) {
      const result = compress(inputs, { budgetBytes: budget })
      const total = result.items.reduce((sum, kept) => sum + byteLength(kept.text), 0)
      expect(result.report.budgetBytes).toBe(budget)
      expect(result.report.outputBytes).toBe(total)
      expect(total).toBeLessThanOrEqual(budget)
      expect(total).toBe(result.items.reduce((sum, kept) => sum + kept.bytes, 0))
      for (const kept of result.items) expect(kept.bytes).toBe(byteLength(kept.text))
      expect(result.report.savedBytes).toBe(result.report.inputBytes - result.report.outputBytes)
    }
  })

  test("explains every action exactly once per input", () => {
    const inputs = [
      item("theme", "Theme is blue."),
      item("dup-short", "Ship the parser behind a feature flag."),
      item("dup-rich", "Ship the parser behind a feature flag before Friday."),
      item("license", "/*\n * Copyright (c) 2024 Acme\n * SPDX-License-Identifier: MIT\n */", "file"),
      item("policy", "Never store plaintext passwords."),
      item(
        "rollout",
        "We must rotate credentials quarterly. The rollout notes are long and purely descriptive filler text for padding.",
      ),
      item("warm", "==> Building core\nwarm the cache before benchmarks."),
    ]

    const result = compress(inputs, { budgetBytes: 205 })
    const explanation = result.explain()

    expect(explanation.map((entry) => entry.id).sort()).toEqual(inputs.map((input) => input.id).sort())
    expect(new Set(explanation.map((entry) => entry.id)).size).toBe(inputs.length)
    expect(explanation.map((entry) => entry.id)).toEqual(inputs.map((input) => input.id))
    expect(new Set(explanation.map((entry) => entry.action))).toEqual(
      new Set(["kept", "stripped", "merged", "shortened", "dropped"]),
    )
    for (const entry of explanation) {
      expect(entry.reason.length).toBeGreaterThan(0)
      expect(entry.bytesBefore).toBe(byteLength(inputs.find((input) => input.id === entry.id)?.text ?? ""))
    }
    expect(explanation.find((entry) => entry.id === "license")?.bytesAfter).toBe(0)
    expect(result.dropped).toContain("dup-short")
    expect(result.dropped).toContain("license")
  })

  test("is deterministic and keeps input order", () => {
    const inputs = [
      item("z", "We must keep logs for ninety days."),
      item("a", "alpha note"),
      item("m", "alpha note"),
      item("b", "beta note"),
    ]

    const first = compress(inputs, { budgetBytes: 60 })
    const second = compress(inputs, { budgetBytes: 60 })

    expect(JSON.stringify(second.items)).toBe(JSON.stringify(first.items))
    expect(JSON.stringify(second.report)).toBe(JSON.stringify(first.report))
    expect(JSON.stringify(second.explain())).toBe(JSON.stringify(first.explain()))
    expect(first.items.map((kept) => kept.id)).toEqual(["z", "a", "b"])
  })
})
