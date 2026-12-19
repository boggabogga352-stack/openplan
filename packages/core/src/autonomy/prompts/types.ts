export type PromptVariableValue = string | number | boolean

export type PromptVariables = Readonly<Record<string, PromptVariableValue>>

export type PromptMode = "strict" | "lenient"

export interface PromptDefinition {
  readonly id: string
  readonly version: string
  readonly template: string
  readonly variables: readonly string[]
  readonly tags?: readonly string[]
}

/** A registered definition after normalisation: variables and tags are unique and sorted. */
export interface PromptEntry {
  readonly id: string
  readonly version: string
  readonly template: string
  readonly variables: readonly string[]
  readonly tags: readonly string[]
}

export interface PromptRegistryOptions {
  /** Default render mode; `strict` rejects unknown variables. */
  readonly mode?: PromptMode
}

export interface RenderOptions {
  readonly mode?: PromptMode
}

export interface PromptMetrics {
  /** Either a ratio in `[0, 1]` or a percentage in `(1, 100]`. */
  readonly successRate: number
  readonly avgLatencyMs: number
  readonly tokens: number
}

export interface PromptScore {
  readonly id: string
  readonly version: string
  /** Normalised utility in `[0, 1]`; higher is better. */
  readonly utility: number
  readonly metrics: PromptMetrics
}

export interface PromptVariableChange {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  /** Declared in both versions but used a different number of times. */
  readonly changed: readonly string[]
}

export interface PromptDiff {
  readonly id: string
  readonly from: string
  readonly to: string
  /** Lines present in `to` but not in `from`, in `to` order. */
  readonly added: readonly string[]
  /** Lines present in `from` but not in `to`, in `from` order. */
  readonly removed: readonly string[]
  readonly variables: PromptVariableChange
}

export interface ListOptions {
  readonly tag?: string
}

export interface PromptRegistry {
  register(definition: PromptDefinition): PromptEntry
  get(id: string, version?: string): PromptEntry | undefined
  /** Every registered version of `id`, newest first. */
  versions(id: string): readonly PromptEntry[]
  render(id: string, variables?: PromptVariables, options?: RenderOptions): string
  render(id: string, version: string, variables?: PromptVariables, options?: RenderOptions): string
  /** One entry per id: the latest version, sorted by id. */
  list(options?: ListOptions): readonly PromptEntry[]
  diff(id: string, from: string, to: string): PromptDiff
  score(id: string, metrics: PromptMetrics): PromptScore
  score(id: string, version: string, metrics: PromptMetrics): PromptScore
  /** Highest recorded utility for `id`, ties broken by the newer version. */
  best(id: string): PromptScore | undefined
  scores(id: string): readonly PromptScore[]
}