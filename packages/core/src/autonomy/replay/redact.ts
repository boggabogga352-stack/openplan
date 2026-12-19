/**
 * Secret hygiene for recorded interactions.
 *
 * Redaction is key-driven: a property whose key matches `DEFAULT_REDACT_PATTERN` is replaced by `REDACTED`, at any
 * depth, in both input and output. Arrays keep their shape; only object values are replaced. Redaction happens while
 * recording, so a secret never reaches the tape, a serialized tape, or a log built from one.
 *
 * Nothing here leaks into the caller's data: values are copied, never mutated in place.
 */

export const REDACTED = "[redacted]"

/** Keys matching this pattern are redacted by default. It intentionally over-matches (for example `monkey`). */
export const DEFAULT_REDACT_PATTERN = /token|secret|password|key/i

/** Decides whether the value at `key` (reachable at `path`) is redacted. */
export type RedactionKey = (key: string, path: readonly string[]) => boolean

const CIRCULAR = "[circular]"

/**
 * Normalises the `redact` option: `undefined` and `true` mean the default pattern, `false` disables redaction, and a
 * function decides per key.
 */
export function redaction(option: boolean | RedactionKey | undefined): RedactionKey {
  if (option === undefined || option === true) return (key) => DEFAULT_REDACT_PATTERN.test(key)
  if (option === false) return () => false
  return option
}

/** Deep copy of `value` with secret-looking properties replaced. Never mutates the source. */
export function redact(value: unknown, rule: RedactionKey, path: readonly string[] = [], stack: Set<object> = new Set()): unknown {
  if (value === null || typeof value !== "object") return value
  if (stack.has(value)) return CIRCULAR
  stack.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => redact(item, rule, [...path, String(index)], stack))
    }
    if (value instanceof Date) return value.toISOString()
    if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
    if (value instanceof Map) {
      const mapped: Record<string, unknown> = {}
      for (const [key, item] of value) {
        const name = String(key)
        mapped[name] = rule(name, [...path, name]) ? REDACTED : redact(item, rule, [...path, name], stack)
      }
      return mapped
    }
    if (value instanceof Set) {
      return [...value].map((item, index) => redact(item, rule, [...path, String(index)], stack))
    }

    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      copy[key] = rule(key, [...path, key]) ? REDACTED : redact(item, rule, [...path, key], stack)
    }
    return copy
  } finally {
    stack.delete(value)
  }
}