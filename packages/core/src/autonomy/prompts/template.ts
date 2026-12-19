import { PromptError } from "./errors.js"
import { compareStrings } from "./version.js"

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

export interface Scan {
  readonly names: readonly string[]
  readonly counts: ReadonlyMap<string, number>
}

/**
 * Find every `{{name}}` placeholder. Unclosed braces and names that are not identifiers are rejected here rather than
 * being left in the rendered text.
 */
export const scan = (template: string): Scan => {
  const counts = new Map<string, number>()
  let index = 0
  while (true) {
    const open = template.indexOf("{{", index)
    if (open === -1) break
    const close = template.indexOf("}}", open + 2)
    if (close === -1) {
      throw new PromptError("invalid-template", `Unclosed placeholder at offset ${open}`)
    }
    const raw = template.slice(open + 2, close).trim()
    if (!VARIABLE_NAME.test(raw)) {
      throw new PromptError("invalid-variable-name", `Invalid placeholder "{{${raw}}}"`, [raw])
    }
    counts.set(raw, (counts.get(raw) ?? 0) + 1)
    index = close + 2
  }
  return { names: [...counts.keys()].sort(compareStrings), counts }
}

/** Declared names must be unique identifiers, returned sorted. */
export const normalizeVariables = (variables: readonly string[]): readonly string[] => {
  if (!Array.isArray(variables)) {
    throw new PromptError("invalid-variable-name", "Prompt variables must be an array of names")
  }
  const seen = new Set<string>()
  for (const variable of variables) {
    if (typeof variable !== "string" || variable.trim() !== variable || !VARIABLE_NAME.test(variable)) {
      throw new PromptError("invalid-variable-name", `Invalid prompt variable name "${String(variable)}"`)
    }
    if (seen.has(variable)) {
      throw new PromptError("duplicate-variable", `Prompt variable "${variable}" is declared twice`, [variable])
    }
    seen.add(variable)
  }
  return [...seen].sort(compareStrings)
}

export const normalizeTags = (tags: readonly string[] | undefined): readonly string[] => {
  if (tags === undefined) return []
  if (!Array.isArray(tags)) {
    throw new PromptError("invalid-tag", "Prompt tags must be an array of strings")
  }
  const seen = new Set<string>()
  for (const tag of tags) {
    if (typeof tag !== "string" || tag.trim() === "" || tag.trim() !== tag) {
      throw new PromptError("invalid-tag", `Invalid prompt tag "${String(tag)}"`)
    }
    seen.add(tag)
  }
  return [...seen].sort(compareStrings)
}