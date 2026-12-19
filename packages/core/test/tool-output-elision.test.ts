import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { ToolOutput } from "@openplan/core/tool-output"
import type { Tool } from "@openplan/core/tool"
import { FSUtil } from "@openplan/util/fs-util"
import { Global } from "@openplan/util/global"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const withStore = <A, E, R>(
  body: (output: ToolOutput.Interface, fs: FSUtil.Interface) => Effect.Effect<A, E, R>,
  limits?: Parameters<ToolOutput.Editor["configure"]>[0],
) =>
  withTempDir((tmp) => {
    const layer = AppNodeBuilder.build(LayerNode.group([ToolOutput.node, FSUtil.node]), [
      Global.node.replace(Global.layerWith({ data: tmp.path })),
    ])
    return Effect.gen(function* () {
      const output = yield* ToolOutput.Service
      const fs = yield* FSUtil.Service
      if (limits) yield* output.transform((editor) => editor.configure(limits))
      return yield* body(output, fs)
    }).pipe(Effect.provide(layer))
  })

const textOf = (result: Tool.NormalizedResult) =>
  result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

/** The preview halves `truncate` would keep for `text`, without touching the filesystem. */
const elide = (text: string, maxBytes: number, maxLines: number) => {
  const bytes = Buffer.from(text, "utf-8")
  return ToolOutput.keepEnds(bytes, bytes, 0, bytes.length, maxBytes, maxLines)
}

const line = (index: number) => `line ${index}`

describe("ToolOutput elision", () => {
  test("reports the same marker for a byte and a line cut", () => {
    const ends = elide("a".repeat(3000), 1_000, 100)
    expect(ends.start.length).toBe(500)
    expect(ends.end.length).toBe(500)
    expect(ends.cut).toBe(2_000)
    expect(ToolOutput.cutNote(ends, 1, "full output saved to /tmp/full.txt")).toBe(
      "[part of line 1 of 1 cut (2 KB); full output saved to /tmp/full.txt]",
    )

    const lines = Array.from({ length: 100 }, (_, index) => line(index + 1))
    const text = lines.join("\n")
    const ranged = elide(text, 100_000, 10)
    expect(ranged.start.toString("utf-8")).toBe(`${lines.slice(0, 5).join("\n")}\n`)
    expect(ranged.end.toString("utf-8")).toBe(lines.slice(95).join("\n"))
    expect(ranged.cut).toBe(Buffer.byteLength(lines.slice(5, 95).join("\n") + "\n"))
    expect(ToolOutput.cutNote(ranged, 100, "full output saved to /tmp/full.txt")).toBe(
      `[lines 6-95 of 100 cut (${ToolOutput.formatSize(ranged.cut)}); full output saved to /tmp/full.txt]`,
    )
  })

  test("never cuts through a multibyte character", () => {
    const checks = elide("✓".repeat(1_000), 1_000, 100)
    expect(checks.start.toString("utf-8")).toBe("✓".repeat(166))
    expect(checks.end.toString("utf-8")).toBe("✓".repeat(166))

    const emoji = elide("😀".repeat(1_000), 1_000, 100)
    expect(emoji.start.toString("utf-8")).toBe("😀".repeat(125))
    expect(emoji.end.toString("utf-8")).toBe("😀".repeat(125))

    const han = elide("漢".repeat(400), 1_000, 100)
    expect(han.start.toString("utf-8")).toBe("漢".repeat(166))
    expect(han.end.toString("utf-8")).toBe("漢".repeat(166))

    for (const ends of [checks, emoji, han]) {
      for (const bytes of [ends.start, ends.end]) {
        const text = bytes.toString("utf-8")
        expect(text.isWellFormed()).toBe(true)
        expect(text).not.toContain("\uFFFD")
        expect(Buffer.byteLength(text, "utf-8")).toBe(bytes.length)
      }
    }
  })

  test("keeps whole characters when a line break lands just past the cut", () => {
    const text = ["short", "😀".repeat(200), "tail"].join("\n")
    const ends = elide(text, 200, 100)
    expect(ends.start.toString("utf-8").isWellFormed()).toBe(true)
    expect(ends.end.toString("utf-8").isWellFormed()).toBe(true)
    expect(text.startsWith(ends.start.toString("utf-8"))).toBe(true)
    expect(text.endsWith(ends.end.toString("utf-8"))).toBe(true)
  })

  test("never keeps the same bytes twice and always accounts for every cut byte", () => {
    const text = Array.from({ length: 40 }, (_, index) => `${index}:${"x".repeat(index % 7)}`).join("\n")
    const bytes = Buffer.from(text, "utf-8")
    for (const maxBytes of [0, 1, 2, 3, 7, 16, 33, 64, 100, 1_000])
      for (const maxLines of [0, 1, 2, 3, 9, 50, 1_000]) {
        const ends = ToolOutput.keepEnds(bytes, bytes, 0, bytes.length, maxBytes, maxLines)
        expect(ends.start.length + ends.end.length).toBeLessThanOrEqual(bytes.length)
        expect(ends.cut).toBe(bytes.length - ends.start.length - ends.end.length)
        expect(text.startsWith(ends.start.toString("utf-8"))).toBe(true)
        expect(text.endsWith(ends.end.toString("utf-8"))).toBe(true)
      }
  })

  test("treats unusable limits as no room rather than producing a broken preview", () => {
    const bytes = Buffer.from("one\ntwo\nthree", "utf-8")
    for (const [maxBytes, maxLines] of [
      [-1, 100],
      [100, -1],
      [Number.NaN, 100],
      [100, Number.NaN],
    ] as const) {
      const ends = ToolOutput.keepEnds(bytes, bytes, 0, bytes.length, maxBytes, maxLines)
      expect(ends.start.length).toBe(0)
      expect(ends.end.length).toBe(0)
      expect(ends.cut).toBe(bytes.length)
    }
  })

  it.live("passes output within the limits through unchanged", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const content: Tool.NormalizedResult["content"] = [
          { type: "text", text: "short\noutput" },
          { type: "file", uri: "file:///image.png", mime: "image/png" },
        ]
        const result = yield* output.truncate({ content })
        expect(result.content).toEqual(content)
        expect(result.metadata).toEqual({ truncated: false })
      }),
    ),
  )

  it.live("keeps the head and the tail of a long output and drops the middle", () =>
    withStore(
      (output, fs) =>
        Effect.gen(function* () {
          const lines = Array.from({ length: 100 }, (_, index) => line(index + 1))
          const full = lines.join("\n")
          const result = yield* output.truncate({ content: [{ type: "text", text: full }] })
          const outputPath = result.metadata?.outputPath
          if (typeof outputPath !== "string") throw new Error("expected an output path")
          expect(yield* fs.readFileString(outputPath)).toBe(full)
          const cut = Buffer.byteLength(lines.slice(5, 95).join("\n") + "\n")
          const shown = textOf(result)
          expect(shown).toBe(
            [
              lines.slice(0, 5).join("\n"),
              `[lines 6-95 of 100 cut (${cut} bytes); full output saved to ${outputPath}]`,
              lines.slice(95).join("\n"),
            ].join("\n\n"),
          )
          expect(shown).not.toContain(line(50))
        }),
      { maxLines: 10, maxBytes: 100_000 },
    ),
  )

  it.live("keeps the beginning and end of one long multibyte line", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({ content: [{ type: "text", text: "😀".repeat(1_000) }] })
          const shown = textOf(result)
          expect(shown.split("\n\n")[0]).toBe("😀".repeat(125))
          expect(shown.split("\n\n").at(-1)).toBe("😀".repeat(125))
          expect(shown).toContain("[part of line 1 of 1 cut (")
          expect(shown.isWellFormed()).toBe(true)
          expect(shown).not.toContain("\uFFFD")
        }),
      { maxLines: 100, maxBytes: 1_000 },
    ),
  )

  it.live("leaves output exactly at a limit unchanged and cuts one byte past it", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const atLimit = yield* output.truncate({ content: [{ type: "text", text: "a".repeat(ToolOutput.MAX_BYTES) }] })
        expect(atLimit.metadata).toEqual({ truncated: false })
        expect(textOf(atLimit)).toBe("a".repeat(ToolOutput.MAX_BYTES))

        const overLimit = yield* output.truncate({
          content: [{ type: "text", text: "a".repeat(ToolOutput.MAX_BYTES + 1) }],
        })
        expect(overLimit.metadata?.truncated).toBe(true)
        expect(textOf(overLimit)).toMatch(
          /^a{25600}\n\n\[part of line 1 of 1 cut \(1 byte\); full output saved to .+\]\n\na{25600}$/,
        )

        const lines = Array.from({ length: ToolOutput.MAX_LINES }, (_, index) => line(index + 1))
        const atLineLimit = yield* output.truncate({ content: [{ type: "text", text: lines.join("\n") }] })
        expect(atLineLimit.metadata).toEqual({ truncated: false })

        const overLineLimit = yield* output.truncate({
          content: [{ type: "text", text: [...lines, line(ToolOutput.MAX_LINES + 1)].join("\n") }],
        })
        expect(overLineLimit.metadata?.truncated).toBe(true)
        expect(textOf(overLineLimit)).toMatch(
          /^line 1\n(?:.*\n)*line 1000\n\n\[line 1001 of 2001 cut \(\d+ bytes\); full output saved to .+\]\n\nline 1002\n(?:.*\n)*line 2001$/,
        )
      }),
    ),
  )

  it.live("does not count a trailing newline as a line at the limit", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const lines = Array.from({ length: ToolOutput.MAX_LINES }, (_, index) => line(index + 1))
        const text = lines.join("\n") + "\n"
        expect(yield* output.truncate({ content: [{ type: "text", text }] })).toEqual({
          content: [{ type: "text", text }],
          metadata: { truncated: false },
        })
      }),
    ),
  )
})
