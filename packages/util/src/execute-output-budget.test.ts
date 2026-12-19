import { describe, expect, test } from "bun:test"
import { formatExecuteOutput } from "./execute-output.js"

const bytes = (text: string) => Buffer.byteLength(text, "utf8")

describe("execute output byte budget", () => {
  test("keeps short output unchanged", () => {
    const output = "exit 0\nok"
    expect(formatExecuteOutput(output, { maxBytes: 1024 })).toEqual({
      json: undefined,
      rest: undefined,
      text: output,
    })
  })

  test("keeps both ends of long output and reports the bytes cut", () => {
    const output = `${"a".repeat(400)}MIDDLE${"z".repeat(400)}`
    const result = formatExecuteOutput(output, { maxBytes: 100 })
    expect(result.text).toBe(`${"a".repeat(50)}\n\n… [output truncated: 706 bytes cut] …\n\n${"z".repeat(50)}`)
    expect(result.text).not.toContain("MIDDLE")
    expect(result.json).toBeUndefined()
    expect(result.rest).toBeUndefined()
  })

  test("keeps the tail sections that sit after a long result", () => {
    const output = `${"r".repeat(500)}\n\nLogs:\nhi`
    const result = formatExecuteOutput(output, { maxBytes: 100 })
    expect(result.text.endsWith("Logs:\nhi")).toBe(true)
    expect(result.text).toContain("[output truncated:")
  })

  test("never splits a UTF-8 sequence", () => {
    const output = "😀".repeat(100)
    const result = formatExecuteOutput(output, { maxBytes: 41 })
    expect(result.text).toBe(
      `${"😀".repeat(5)}\n\n… [output truncated: 360 bytes cut] …\n\n${"😀".repeat(5)}`,
    )
    expect(result.text.isWellFormed()).toBe(true)
    expect(result.text).not.toContain("\uFFFD")
  })

  test("names the stream in the marker", () => {
    const output = "x".repeat(1000)
    const stdout = formatExecuteOutput(output, { maxBytes: 100, stream: "stdout" })
    const stderr = formatExecuteOutput(output, { maxBytes: 100, stream: "stderr" })
    expect(stdout.text).toContain("[stdout truncated: 900 bytes cut]")
    expect(stderr.text).toContain("[stderr truncated: 900 bytes cut]")
    expect(stdout.text).not.toBe(stderr.text)
  })

  test("leaves output exactly at the budget alone and cuts one byte past it", () => {
    const output = "y".repeat(128)
    expect(formatExecuteOutput(output, { maxBytes: bytes(output) }).text).toBe(output)
    const cut = formatExecuteOutput(output, { maxBytes: bytes(output) - 1 })
    expect(cut.text).not.toBe(output)
    expect(cut.text).toContain("[output truncated: 1 byte cut]")
  })

  test("stays within the budget when a multibyte boundary is in the way", () => {
    const output = "😀".repeat(10)
    expect(formatExecuteOutput(output, { maxBytes: bytes(output) }).text).toBe(output)
    const result = formatExecuteOutput(output, { maxBytes: bytes(output) - 1 })
    expect(result.text).toBe(
      `${"😀".repeat(5)}\n\n… [output truncated: 4 bytes cut] …\n\n${"😀".repeat(4)}`,
    )
    expect(bytes("😀".repeat(5) + "😀".repeat(4))).toBeLessThanOrEqual(bytes(output) - 1)
    expect(result.text.isWellFormed()).toBe(true)
  })

  test("renders a cut JSON result as plain text", () => {
    const output = JSON.stringify({ data: "x".repeat(2000) })
    const result = formatExecuteOutput(output, { maxBytes: 128 })
    expect(result.json).toBeUndefined()
    expect(result.rest).toBeUndefined()
    expect(result.text.startsWith('{\n  "data": "')).toBe(true)
    expect(result.text.endsWith('"\n}')).toBe(true)
    expect(result.text).toContain("[output truncated:")
  })
})
