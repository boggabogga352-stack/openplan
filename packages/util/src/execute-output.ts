import { Option, Schema } from "effect"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** UTF-8 bytes of formatted output to keep before a long result is cut down to its ends. */
export const EXECUTE_OUTPUT_MAX_BYTES = 64 * 1024

export type ExecuteOutputStream = "stdout" | "stderr"

export type FormatExecuteOutputOptions = {
  /** Bytes of formatted output to keep; the cut marker is added on top. Defaults to EXECUTE_OUTPUT_MAX_BYTES. */
  readonly maxBytes?: number
  /** The stream that produced the output, named in the cut marker. */
  readonly stream?: ExecuteOutputStream
}

/**
 * Code Mode's `execute` output for display. The tool returns its result (compact JSON for structured values) followed
 * by optional "Warnings:" and "Logs:" sections. A JSON result comes back indented as `json`, the sections as `rest`,
 * and `text` joins them.
 *
 * Output over the byte budget keeps its first and last bytes and joins them with a marker that names the stream and
 * how many bytes were cut. Cuts move back to a UTF-8 character boundary, so a preview never holds half a character.
 * A truncated preview is no longer JSON, so `json` and `rest` are undefined and the preview is plain `text`.
 */
export function formatExecuteOutput(output: string, options: FormatExecuteOutputOptions = {}) {
  const end = output.search(/\n\n(Warnings|Logs):\n/)
  const result = end === -1 ? output : output.slice(0, end)
  const rest = end === -1 ? undefined : output.slice(end).trim()
  const json = indentedJson(result)
  const text = rest === undefined ? (json ?? result) : `${json ?? result}\n\n${rest}`
  const requested = options.maxBytes ?? EXECUTE_OUTPUT_MAX_BYTES
  const budget = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : EXECUTE_OUTPUT_MAX_BYTES
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length <= budget) return { json, rest, text }
  return { json: undefined, rest: undefined, text: preview(bytes, budget, options.stream) }
}

function preview(bytes: Buffer, budget: number, stream: ExecuteOutputStream | undefined) {
  const head = headEnd(bytes, Math.ceil(budget / 2))
  const tail = tailStart(bytes, Math.floor(budget / 2))
  const cut = tail - head
  const streamName = stream ?? "output"
  const marker = `\n\n… [${streamName} truncated: ${cut} ${cut === 1 ? "byte" : "bytes"} cut] …\n\n`
  return bytes.subarray(0, head).toString("utf8") + marker + bytes.subarray(tail).toString("utf8")
}

/** Where a head of at most `limit` bytes ends, moved back off a continuation byte it would split. */
function headEnd(bytes: Buffer, limit: number) {
  const end = Math.min(limit, bytes.length)
  if (end === bytes.length) return end
  let cut = end
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--
  return cut
}

/** Where a tail of at most `limit` bytes starts, moved forward off a continuation byte it would split. */
function tailStart(bytes: Buffer, limit: number) {
  let start = Math.max(0, bytes.length - limit)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return start
}

function indentedJson(text: string) {
  if (!text.startsWith("{") && !text.startsWith("[")) return
  const decoded = decodeJson(text)
  if (Option.isNone(decoded)) return
  return JSON.stringify(decoded.value, null, 2)
}
