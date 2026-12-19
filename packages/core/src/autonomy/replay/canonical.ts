/**
 * Tolerant canonical encoding used to compare a live call with a recorded one.
 *
 * Matching must never throw: a replay miss is reported as `UnrecordedCall`, not as an encoding failure. So unlike the
 * ledger's content hash, values JSON cannot represent are given stable tokens instead of being rejected. Object keys are
 * sorted, so `{ b: 1, a: 2 }` and `{ a: 2, b: 1 }` compare equal, and cycles collapse to a marker rather than looping.
 */

const CIRCULAR = "[circular]"

function encode(value: unknown, stack: Set<object>): string {
  if (value === undefined) return "undefined"
  if (value === null) return "null"
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "string":
      return JSON.stringify(value) ?? '""'
    case "number":
      if (Number.isNaN(value)) return "NaN"
      if (value === Number.POSITIVE_INFINITY) return "Infinity"
      if (value === Number.NEGATIVE_INFINITY) return "-Infinity"
      return Object.is(value, -0) ? "0" : (JSON.stringify(value) ?? "null")
    case "bigint":
      return `${value}n`
    case "function":
      return "[function]"
    case "symbol":
      return value.toString()
  }

  const object = value as object
  if (stack.has(object)) return JSON.stringify(CIRCULAR)
  stack.add(object)
  try {
    if (Array.isArray(object)) return `[${object.map((item) => encode(item, stack)).join(",")}]`
    if (object instanceof Date) {
      return Number.isNaN(object.getTime()) ? '"<date:invalid>"' : JSON.stringify(`<date:${object.toISOString()}>`)
    }
    if (object instanceof Map) {
      const entries = [...object.entries()]
        .map(([key, item]) => `${encode(key, stack)}:${encode(item, stack)}`)
        .sort()
      return `map{${entries.join(",")}}`
    }
    if (object instanceof Set) {
      const items = [...object].map((item) => encode(item, stack)).sort()
      return `set[${items.join(",")}]`
    }
    if (object instanceof Error) {
      return encode({ name: object.name, message: object.message }, stack)
    }
    const fields = Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${encode((object as Record<string, unknown>)[key], stack)}`)
    return `{${fields.join(",")}}`
  } finally {
    stack.delete(object)
  }
}

/** Deterministic text for a value, independent of object key order. */
export function canonicalize(value: unknown): string {
  return encode(value, new Set())
}

/** A short, single-line canonical rendering for error messages. */
export function preview(value: unknown, limit = 80): string {
  const text = canonicalize(value)
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

function bigrams(text: string): Map<string, number> {
  const grams = new Map<string, number>()
  if (text.length < 2) {
    if (text.length === 1) grams.set(text, 1)
    return grams
  }
  for (let index = 0; index < text.length - 1; index++) {
    const gram = text.slice(index, index + 2)
    grams.set(gram, (grams.get(gram) ?? 0) + 1)
  }
  return grams
}

/** Sørensen–Dice similarity of two strings, in the range 0 to 1. Used only to rank suggestions. */
export function similarity(left: string, right: string): number {
  if (left === right) return 1
  const a = bigrams(left)
  const b = bigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const [gram, count] of a) shared += Math.min(count, b.get(gram) ?? 0)
  let total = 0
  for (const count of a.values()) total += count
  for (const count of b.values()) total += count
  return total === 0 ? 0 : (2 * shared) / total
}