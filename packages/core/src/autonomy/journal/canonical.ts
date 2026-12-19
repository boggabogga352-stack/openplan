import { JournalEncodingError } from "./errors.js"

function quote(value: string, path: string): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new JournalEncodingError(path, "string is not encodable")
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
      if (!Number.isFinite(value)) throw new JournalEncodingError(path, `${value} is not a finite number`)
      const encoded = JSON.stringify(value)
      if (encoded === undefined) throw new JournalEncodingError(path, `${value} is not encodable`)
      return encoded
    }
    case "undefined":
      return array ? "null" : "undefined"
    case "bigint":
      throw new JournalEncodingError(path, "bigint is not JSON")
    case "function":
    case "symbol":
      throw new JournalEncodingError(path, `${typeof value} is not JSON`)
  }

  const object = value as Record<string, unknown> | unknown[]
  if (stack.has(object)) throw new JournalEncodingError(path, "circular reference")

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
      throw new JournalEncodingError(path, "only plain objects and arrays are JSON")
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
