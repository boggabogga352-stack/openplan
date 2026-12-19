import { createHash } from "crypto"

/**
 * Canonical JSON for content-addressed keys. Object keys are sorted by UTF-16 code unit, strings are JSON-escaped, and
 * finite numbers use the ECMAScript number-to-string algorithm, so the encoding never depends on insertion order or
 * the host locale. `-0` folds into `0`, as it would in JSON.
 *
 * `undefined` object properties are omitted and `undefined` array elements become `null`, matching JSON. A top-level
 * `undefined` stays the distinct token `undefined` so it cannot collide with `null`.
 *
 * Values JSON cannot represent unambiguously are rejected instead of being coerced: non-finite numbers, bigints,
 * functions, symbols, class instances, and cycles all raise a `LedgerEncodingError` naming the path.
 */
export class LedgerEncodingError extends Error {
  readonly _tag = "LedgerEncodingError"
  readonly path: string

  constructor(path: string, detail: string) {
    super(`Cannot encode ${path} as canonical JSON: ${detail}`)
    this.name = "LedgerEncodingError"
    this.path = path
  }
}

const SCHEME = "openplan/autonomy/ledger/v1\n"

function quote(value: string, path: string): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new LedgerEncodingError(path, "string is not encodable")
  return encoded
}

function encode(value: unknown, path: string, stack: Set<object>, array: boolean): string {
  if (value === null) return "null"
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "string":
      return quote(value, path)
    case "number": {
      if (!Number.isFinite(value)) throw new LedgerEncodingError(path, `${value} is not a finite number`)
      const encoded = JSON.stringify(value)
      if (encoded === undefined) throw new LedgerEncodingError(path, `${value} is not encodable`)
      return encoded
    }
    case "undefined":
      return array ? "null" : "undefined"
    case "bigint":
      throw new LedgerEncodingError(path, "bigint is not JSON")
    case "function":
    case "symbol":
      throw new LedgerEncodingError(path, `${typeof value} is not JSON`)
  }

  const object = value as Record<string, unknown> | unknown[]
  if (stack.has(object)) throw new LedgerEncodingError(path, "circular reference")

  stack.add(object)
  try {
    if (Array.isArray(object)) {
      const items: string[] = []
      for (let index = 0; index < object.length; index++) {
        items.push(encode(object[index], `${path}[${index}]`, stack, true))
      }
      return `[${items.join(",")}]`
    }

    const prototype = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new LedgerEncodingError(path, "only plain objects and arrays are JSON")
    }

    const fields: string[] = []
    for (const key of Object.keys(object).sort()) {
      const item = object[key]
      if (item === undefined) continue
      fields.push(`${quote(key, path)}:${encode(item, `${path}.${key}`, stack, false)}`)
    }
    return `{${fields.join(",")}}`
  } finally {
    stack.delete(object)
  }
}

export function canonicalJson(value: unknown): string {
  return encode(value, "$", new Set(), false)
}

function digest(canonical: string): string {
  return createHash("sha256").update(SCHEME).update(canonical).digest("hex")
}

/** The content hash of a value, used for both call keys and settled result hashes. */
export function contentHash(value: unknown): string {
  return digest(canonicalJson(value))
}

/**
 * The idempotency key for one call. The tool name is always part of the payload, so two tools never collide even when
 * they receive identical input. An omitted input is distinct from an explicit `null`.
 */
export function key(tool: string, input?: unknown): string {
  if (typeof tool !== "string") throw new LedgerEncodingError("$.tool", "the tool name must be a string")
  return digest(canonicalJson(input === undefined ? { tool } : { tool, input }))
}
