import { TapeEncodingError, TapeFormatError } from "./errors.js"
import type { RecordedCall, RecordedError } from "./types.js"

/**
 * JSON transport for tapes.
 *
 * The envelope is `{ "openplan": "openplan/autonomy/replay/v1", "records": [...] }`. Each record keeps the field order
 * `seq, name, input, output|error, ms`. JSON has no `undefined`, so an absent input or a call that returned nothing is
 * stored by omitting that field; on parse a missing `input` or `output` is restored as `undefined`, so an empty argument
 * list stays distinct from an explicit `null`. Values JSON cannot represent (bigint, functions, symbols, non-finite numbers, cycles) are rejected by
 * `serialize` with a `TapeEncodingError` naming the JSON path, instead of being silently mangled.
 */

export const TAPE_FORMAT = "openplan/autonomy/replay/v1"

const RECORD_FIELDS = new Set(["seq", "name", "input", "output", "error", "ms"])
const ERROR_FIELDS = new Set(["name", "message", "stack"])

type RecordSource = { readonly records: readonly RecordedCall[] } | readonly RecordedCall[]

function recordsOf(source: RecordSource): readonly RecordedCall[] {
  return Array.isArray(source) ? source : (source as { readonly records: readonly RecordedCall[] }).records
}

function assertEncodable(value: unknown, path: string, stack: Set<object>): void {
  if (value === null || value === undefined) return
  switch (typeof value) {
    case "boolean":
    case "string":
      return
    case "number":
      if (!Number.isFinite(value)) throw new TapeEncodingError(path, `${value} is not a finite number`)
      return
    case "bigint":
      throw new TapeEncodingError(path, "bigint is not JSON")
    case "function":
    case "symbol":
      throw new TapeEncodingError(path, `${typeof value} is not JSON`)
  }

  const object = value as object
  if (stack.has(object)) throw new TapeEncodingError(path, "circular reference")
  stack.add(object)
  try {
    if (Array.isArray(object)) {
      for (let index = 0; index < object.length; index++) {
        assertEncodable(object[index], `${path}[${index}]`, stack)
      }
      return
    }
    const prototype = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TapeEncodingError(path, "only plain objects and arrays can be recorded")
    }
    for (const key of Object.keys(object)) {
      assertEncodable((object as Record<string, unknown>)[key], `${path}.${key}`, stack)
    }
  } finally {
    stack.delete(object)
  }
}

function encodeError(error: RecordedError, path: string): RecordedError {
  if (typeof error.name !== "string" || error.name.length === 0) {
    throw new TapeEncodingError(`${path}.name`, "expected a non-empty string")
  }
  if (typeof error.message !== "string") throw new TapeEncodingError(`${path}.message`, "expected a string")
  const encoded: { name: string; message: string; stack?: string } = { name: error.name, message: error.message }
  if (error.stack !== undefined) {
    if (typeof error.stack !== "string") throw new TapeEncodingError(`${path}.stack`, "expected a string")
    encoded.stack = error.stack
  }
  return encoded
}

/** Encodes a tape (or a bare record list) as pretty-printed JSON. */
export function serialize(source: RecordSource): string {
  const records = recordsOf(source)
  const entries = records.map((record, index) => {
    const path = `$.records[${index}]`
    if (typeof record.name !== "string" || record.name.length === 0) {
      throw new TapeEncodingError(`${path}.name`, "expected a non-empty string")
    }
    if (!Number.isInteger(record.seq) || record.seq < 1) {
      throw new TapeEncodingError(`${path}.seq`, "expected a positive integer")
    }
    if (!Number.isFinite(record.ms) || record.ms < 0) {
      throw new TapeEncodingError(`${path}.ms`, "expected a non-negative finite number")
    }
    if (record.error !== undefined && record.output !== undefined) {
      throw new TapeEncodingError(path, "a record cannot have both an output and an error")
    }
    assertEncodable(record.input, `${path}.input`, new Set())
    assertEncodable(record.output, `${path}.output`, new Set())

    const entry: Record<string, unknown> = { seq: record.seq, name: record.name, input: record.input }
    if (record.error !== undefined) entry.error = encodeError(record.error, `${path}.error`)
    else entry.output = record.output
    entry.ms = record.ms
    return entry
  })

  return `${JSON.stringify({ openplan: TAPE_FORMAT, records: entries }, null, 2)}\n`
}

function fail(path: string, detail: string): never {
  throw new TapeFormatError(path, detail)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseError(value: unknown, path: string): RecordedError {
  if (!isRecord(value)) fail(path, "expected an object")
  for (const key of Object.keys(value)) {
    if (!ERROR_FIELDS.has(key)) fail(`${path}.${key}`, "unexpected field")
  }
  const name = value.name
  const message = value.message
  const stack = value.stack
  if (typeof name !== "string" || name.length === 0) fail(`${path}.name`, "expected a non-empty string")
  if (typeof message !== "string") fail(`${path}.message`, "expected a string")
  if (stack !== undefined && typeof stack !== "string") fail(`${path}.stack`, "expected a string")
  return stack === undefined ? { name, message } : { name, message, stack }
}

function parseRecord(value: unknown, path: string, previous: number): RecordedCall {
  if (!isRecord(value)) fail(path, "expected an object")
  for (const key of Object.keys(value)) {
    if (!RECORD_FIELDS.has(key)) fail(`${path}.${key}`, "unexpected field")
  }

  const seq = value.seq
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) fail(`${path}.seq`, "expected a positive integer")
  if (seq <= previous) fail(`${path}.seq`, `expected a sequence greater than ${previous}`)

  const name = value.name
  if (typeof name !== "string" || name.length === 0) fail(`${path}.name`, "expected a non-empty string")

  const ms = value.ms
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    fail(`${path}.ms`, "expected a non-negative finite number")
  }

  if (value.error !== undefined && value.output !== undefined) {
    fail(path, "a record cannot have both an output and an error")
  }
  if (value.error === null) fail(`${path}.error`, "expected an object")

  const input = value.input
  if (value.error !== undefined) {
    return { seq, name, input, error: parseError(value.error, `${path}.error`), ms }
  }
  return { seq, name, input, output: value.output, ms }
}

/** Parses a serialized tape. Malformed input raises `TapeFormatError` with the JSON path of the first defect. */
export function parse(text: string): readonly RecordedCall[] {
  if (typeof text !== "string") fail("$", "expected a JSON string")
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch (error) {
    fail("$", `not valid JSON: ${(error as Error).message}`)
  }
  if (!isRecord(root)) fail("$", "expected a JSON object")
  if (root.openplan !== TAPE_FORMAT) {
    fail("$.openplan", `unsupported format ${JSON.stringify(root.openplan)}; expected ${JSON.stringify(TAPE_FORMAT)}`)
  }
  if (!Array.isArray(root.records)) fail("$.records", "expected an array of records")

  const records: RecordedCall[] = []
  let previous = 0
  for (let index = 0; index < root.records.length; index++) {
    const record = parseRecord(root.records[index], `$.records[${index}]`, previous)
    records.push(record)
    previous = record.seq
  }
  return records
}