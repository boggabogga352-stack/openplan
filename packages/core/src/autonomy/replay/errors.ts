import type { RecordedCall, RecordedError } from "./types.js"
import { preview } from "./canonical.js"

/**
 * A replay asked for a call the tape never recorded. `closest` is the nearest unconsumed record (by name and canonical
 * input), which is almost always the call the test meant to make.
 */
export class UnrecordedCall extends Error {
  readonly _tag = "UnrecordedCall"
  readonly tool: string
  readonly input: unknown
  readonly closest: RecordedCall | undefined
  readonly similarity: number

  constructor(tool: string, input: unknown, closest: RecordedCall | undefined, similarity: number) {
    const request = `"${tool}"(${preview(input)})`
    const nearest =
      closest === undefined
        ? "No other record is available."
        : `Closest recorded call is #${closest.seq} "${closest.name}"(${preview(closest.input)}) at ${Math.round(similarity * 100)}% similarity.`
    super(`No recorded call matches ${request}. ${nearest}`)
    this.name = "UnrecordedCall"
    this.tool = tool
    this.input = input
    this.closest = closest
    this.similarity = similarity
  }
}

/** A replay called past the last record. `input` is the unmatched request, for the failure report. */
export class TapeExhausted extends Error {
  readonly _tag = "TapeExhausted"
  readonly tool: string
  readonly input: unknown
  readonly consumed: number

  constructor(tool: string, input: unknown, consumed: number) {
    super(`Replay tape exhausted: no records remain for "${tool}"(${preview(input)}); ${consumed} call(s) were consumed.`)
    this.name = "TapeExhausted"
    this.tool = tool
    this.input = input
    this.consumed = consumed
  }
}

/** `assertExhausted` found records that were never replayed, usually because a test forgot to assert the outcome. */
export class TapeNotExhausted extends Error {
  readonly _tag = "TapeNotExhausted"
  readonly remaining: readonly RecordedCall[]

  constructor(remaining: readonly RecordedCall[]) {
    const pending = remaining.map((record) => `#${record.seq} "${record.name}"`).join(", ")
    super(`Replay tape not exhausted: ${remaining.length} record(s) remain (${pending}).`)
    this.name = "TapeNotExhausted"
    this.remaining = remaining
  }
}

/**
 * A recorded throw, replayed. The original class cannot cross a JSON boundary, so the recorded `name` and `message` are
 * restored and `recorded` keeps the full payload; `instanceof` checks against the original class will not hold.
 */
export class ReplayedError extends Error {
  readonly _tag = "ReplayedError"
  readonly recorded: RecordedError

  constructor(recorded: RecordedError) {
    super(recorded.message)
    this.name = recorded.name
    this.recorded = recorded
    if (recorded.stack !== undefined) this.stack = recorded.stack
  }
}

/** A tape could not be parsed: the JSON is valid but the shape is not a tape. */
export class TapeFormatError extends Error {
  readonly _tag = "TapeFormatError"
  readonly path: string

  constructor(path: string, detail: string) {
    super(`Malformed replay tape at ${path}: ${detail}`)
    this.name = "TapeFormatError"
    this.path = path
  }
}

/** A tape could not be serialized because a recorded value is not JSON-representable. */
export class TapeEncodingError extends Error {
  readonly _tag = "TapeEncodingError"
  readonly path: string

  constructor(path: string, detail: string) {
    super(`Cannot encode replay tape at ${path}: ${detail}`)
    this.name = "TapeEncodingError"
    this.path = path
  }
}