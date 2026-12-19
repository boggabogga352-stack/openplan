/**
 * Versioned prompt-template registry.
 *
 * Registration is strict: an id + version pair can only exist once, every `{{name}}` in the template must be declared
 * in `variables`, and every declared variable must appear at least once. Declared variables and tags are deduplicated
 * and sorted, so the catalogue never depends on input order.
 *
 * `list` returns exactly one entry per id — the newest version under a numeric-aware comparison (`1.10.0` beats
 * `1.9.0`) — sorted by id. `render` resolves the newest version unless one is named explicitly and can run in strict
 * mode (unknown variables are an error) or lenient mode (unknown variables are ignored); missing variables always fail
 * with a typed error that names them.
 *
 * `score` records a normalised utility per version:
 *
 *     utility = 0.60 × success + 0.25 × 1 / (1 + latencyMs / 2000) + 0.15 × 4000 / (4000 + tokens)
 *
 * `best` returns the highest recorded utility, breaking ties toward the newer version.
 */
import { diffLines, diffVariables } from "./diff.js"
import { PromptError } from "./errors.js"
import { utility } from "./score.js"
import { PLACEHOLDER, normalizeTags, normalizeVariables, scan } from "./template.js"
import type {
  ListOptions,
  PromptDefinition,
  PromptDiff,
  PromptEntry,
  PromptMetrics,
  PromptMode,
  PromptRegistry,
  PromptRegistryOptions,
  PromptScore,
  PromptVariables,
  RenderOptions,
} from "./types.js"
import { compareStrings, compareVersions } from "./version.js"

export type {
  ListOptions,
  PromptDefinition,
  PromptDiff,
  PromptEntry,
  PromptMetrics,
  PromptMode,
  PromptRegistry,
  PromptRegistryOptions,
  PromptScore,
  PromptVariableChange,
  PromptVariableValue,
  PromptVariables,
  RenderOptions,
} from "./types.js"
export { diffLines, diffVariables } from "./diff.js"
export { PromptError } from "./errors.js"
export type { PromptErrorReason } from "./errors.js"
export {
  LATENCY_BUDGET_MS,
  LATENCY_WEIGHT,
  SUCCESS_WEIGHT,
  TOKEN_BUDGET,
  TOKEN_WEIGHT,
  latencyFactor,
  normalizeSuccess,
  tokenFactor,
  utility,
} from "./score.js"
export { PLACEHOLDER, VARIABLE_NAME } from "./template.js"
export { compareVersions } from "./version.js"

const resolveMode = (value: PromptMode | undefined, fallback: PromptMode): PromptMode => {
  if (value === undefined) return fallback
  if (value !== "strict" && value !== "lenient") {
    throw new PromptError("invalid-mode", `Prompt mode must be "strict" or "lenient"`)
  }
  return value
}

const copyEntry = (entry: PromptEntry): PromptEntry => ({
  ...entry,
  variables: [...entry.variables],
  tags: [...entry.tags],
})

const copyScore = (score: PromptScore): PromptScore => ({
  ...score,
  metrics: { ...score.metrics },
})

const validateMetrics = (metrics: PromptMetrics): PromptMetrics => {
  if (typeof metrics !== "object" || metrics === null) {
    throw new PromptError("invalid-metric", "Prompt metrics must be an object")
  }
  const { successRate, avgLatencyMs, tokens } = metrics
  if (typeof successRate !== "number" || !Number.isFinite(successRate) || successRate < 0 || successRate > 100) {
    throw new PromptError("invalid-metric", "successRate must be a ratio in [0, 1] or a percentage in (1, 100]")
  }
  if (typeof avgLatencyMs !== "number" || !Number.isFinite(avgLatencyMs) || avgLatencyMs < 0) {
    throw new PromptError("invalid-metric", "avgLatencyMs must be a non-negative finite number")
  }
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    throw new PromptError("invalid-metric", "tokens must be a non-negative finite number")
  }
  return { successRate, avgLatencyMs, tokens }
}

export function makePromptRegistry(options: PromptRegistryOptions = {}): PromptRegistry {
  const defaultMode = resolveMode(options.mode, "strict")
  const entries = new Map<string, Map<string, PromptEntry>>()
  const recorded = new Map<string, Map<string, PromptScore>>()

  const latest = (id: string): PromptEntry | undefined => {
    const versions = entries.get(id)
    if (!versions) return undefined
    let newest: PromptEntry | undefined
    for (const entry of versions.values()) {
      if (!newest || compareVersions(entry.version, newest.version) > 0) newest = entry
    }
    return newest
  }

  const requireLatest = (id: string): PromptEntry => {
    const entry = latest(id)
    if (!entry) throw new PromptError("unknown-prompt", `Unknown prompt "${id}"`)
    return entry
  }

  const requireVersion = (id: string, version: string): PromptEntry => {
    if (!entries.has(id)) throw new PromptError("unknown-prompt", `Unknown prompt "${id}"`)
    const entry = entries.get(id)?.get(version)
    if (!entry) throw new PromptError("unknown-version", `Prompt "${id}" has no version "${version}"`)
    return entry
  }

  const register = (definition: PromptDefinition): PromptEntry => {
    if (typeof definition?.id !== "string" || definition.id.trim() === "") {
      throw new PromptError("invalid-id", "Prompt id must be a non-empty string")
    }
    if (typeof definition.version !== "string" || definition.version.trim() === "") {
      throw new PromptError("invalid-version", `Prompt "${definition.id}" needs a non-empty version`)
    }
    const id = definition.id.trim()
    const version = definition.version.trim()
    if (entries.get(id)?.has(version)) {
      throw new PromptError("duplicate-version", `Prompt "${id}" version "${version}" is already registered`, [id])
    }
    if (typeof definition.template !== "string") {
      throw new PromptError("invalid-template", `Prompt "${id}" v${version} needs a string template`)
    }

    const variables = normalizeVariables(definition.variables)
    const tags = normalizeTags(definition.tags)
    const found = scan(definition.template)
    const unknown = found.names.filter((name) => !variables.includes(name))
    if (unknown.length > 0) {
      throw new PromptError(
        "unknown-placeholder",
        `Prompt "${id}" v${version} uses undeclared variables: ${unknown.join(", ")}`,
        unknown,
      )
    }
    const unused = variables.filter((name) => !found.counts.has(name))
    if (unused.length > 0) {
      throw new PromptError(
        "unused-variable",
        `Prompt "${id}" v${version} declares unused variables: ${unused.join(", ")}`,
        unused,
      )
    }

    const entry: PromptEntry = { id, version, template: definition.template, variables, tags }
    const versions = entries.get(id) ?? new Map<string, PromptEntry>()
    versions.set(version, entry)
    entries.set(id, versions)
    return copyEntry(entry)
  }

  const get = (id: string, version?: string): PromptEntry | undefined => {
    const entry = version === undefined ? latest(id) : entries.get(id)?.get(version)
    return entry ? copyEntry(entry) : undefined
  }

  const versions = (id: string): readonly PromptEntry[] => {
    const registered = entries.get(id)
    if (!registered) return []
    return [...registered.values()].sort((left, right) => compareVersions(right.version, left.version)).map(copyEntry)
  }

  function render(id: string, variables?: PromptVariables, options?: RenderOptions): string
  function render(
    id: string,
    version: string,
    variables?: PromptVariables,
    options?: RenderOptions,
  ): string
  function render(
    id: string,
    versionOrVariables?: string | PromptVariables,
    variablesOrOptions?: PromptVariables | RenderOptions,
    maybeOptions?: RenderOptions,
  ): string {
    const version = typeof versionOrVariables === "string" ? versionOrVariables : undefined
    const variables = (typeof versionOrVariables === "string" ? variablesOrOptions : versionOrVariables) as
      | PromptVariables
      | undefined
    const options = (typeof versionOrVariables === "string" ? maybeOptions : variablesOrOptions) as
      | RenderOptions
      | undefined
    const entry = version === undefined ? requireLatest(id) : requireVersion(id, version)
    const mode = resolveMode(options?.mode, defaultMode)

    if (variables !== undefined && (typeof variables !== "object" || variables === null || Array.isArray(variables))) {
      throw new PromptError("invalid-variable-value", "Prompt variables must be an object")
    }
    const provided = variables ?? {}
    const missing = entry.variables.filter((name) => provided[name] === undefined)
    if (missing.length > 0) {
      throw new PromptError(
        "missing-variables",
        `Prompt "${entry.id}" v${entry.version} is missing variables: ${missing.join(", ")}`,
        missing,
      )
    }

    const declared = new Set(entry.variables)
    const extra = Object.keys(provided)
      .filter((name) => !declared.has(name))
      .sort(compareStrings)
    if (extra.length > 0 && mode === "strict") {
      throw new PromptError(
        "unknown-variables",
        `Prompt "${entry.id}" v${entry.version} received unknown variables: ${extra.join(", ")}`,
        extra,
      )
    }

    const values = new Map<string, string>()
    for (const name of entry.variables) {
      const value = provided[name]
      if (typeof value === "string") values.set(name, value)
      else if (typeof value === "number" && Number.isFinite(value)) values.set(name, String(value))
      else if (typeof value === "boolean") values.set(name, String(value))
      else {
        throw new PromptError(
          "invalid-variable-value",
          `Prompt "${entry.id}" v${entry.version} variable "${name}" must be a string, number or boolean`,
          [name],
        )
      }
    }

    return entry.template.replace(PLACEHOLDER, (_match, name: string) => values.get(name)!)
  }

  const list = (listOptions: ListOptions = {}): readonly PromptEntry[] => {
    if (listOptions.tag !== undefined && (typeof listOptions.tag !== "string" || listOptions.tag.trim() === "")) {
      throw new PromptError("invalid-tag", "Tag filter must be a non-empty string")
    }
    return [...entries.keys()]
      .sort(compareStrings)
      .map((id) => latest(id)!)
      .filter((entry) => listOptions.tag === undefined || entry.tags.includes(listOptions.tag))
      .map(copyEntry)
  }

  const diff = (id: string, from: string, to: string): PromptDiff => {
    const before = requireVersion(id, from)
    const after = requireVersion(id, to)
    const lines = diffLines(before.template, after.template)
    return {
      id,
      from,
      to,
      added: lines.added,
      removed: lines.removed,
      variables: diffVariables(before, after, scan(before.template).counts, scan(after.template).counts),
    }
  }

  const record = (entry: PromptEntry, metrics: PromptMetrics): PromptScore => {
    const score: PromptScore = { id: entry.id, version: entry.version, utility: utility(metrics), metrics }
    const byVersion = recorded.get(entry.id) ?? new Map<string, PromptScore>()
    byVersion.set(entry.version, score)
    recorded.set(entry.id, byVersion)
    return copyScore(score)
  }

  function score(id: string, metrics: PromptMetrics): PromptScore
  function score(id: string, version: string, metrics: PromptMetrics): PromptScore
  function score(id: string, versionOrMetrics: string | PromptMetrics, maybeMetrics?: PromptMetrics): PromptScore {
    const version = typeof versionOrMetrics === "string" ? versionOrMetrics : undefined
    const metrics = typeof versionOrMetrics === "string" ? maybeMetrics : versionOrMetrics
    if (metrics === undefined) throw new PromptError("invalid-metric", "Prompt metrics are required")
    const entry = version === undefined ? requireLatest(id) : requireVersion(id, version)
    return record(entry, validateMetrics(metrics))
  }

  const scores = (id: string): readonly PromptScore[] => {
    const byVersion = recorded.get(id)
    if (!byVersion) return []
    return [...byVersion.values()]
      .sort((left, right) => compareVersions(right.version, left.version))
      .map(copyScore)
  }

  const best = (id: string): PromptScore | undefined => {
    const byVersion = recorded.get(id)
    if (!byVersion) return undefined
    let winner: PromptScore | undefined
    for (const candidate of byVersion.values()) {
      if (!winner) {
        winner = candidate
        continue
      }
      const delta = candidate.utility - winner.utility
      if (delta > 0 || (delta === 0 && compareVersions(candidate.version, winner.version) > 0)) winner = candidate
    }
    return winner ? copyScore(winner) : undefined
  }

  return { register, get, versions, render, list, diff, score, best, scores }
}