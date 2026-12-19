/**
 * Deterministic model routing: given the models this process may call, which one should answer this request, and why.
 *
 * A candidate is a model plus the facts we know about it: `quality` and `reliability` in [0, 1], `costPerMTok`, base
 * `latencyMs`, an optional `contextWindow` and an optional capability list. Requirements are hard constraints —
 * a candidate that misses one is rejected with a human-readable reason, never silently down-ranked.
 *
 * Eligible candidates are scored by a weighted sum:
 *
 *     score = wq × quality + wc × cost' + wl × latency' + wr × reliability
 *
 * `quality` and `reliability` are used as-is. `cost'` and `latency'` are min/max-normalised across the candidate set,
 * inverted so cheaper and faster score higher; when every candidate shares a value the normalised term is 1 rather
 * than a division by zero. Weights default to 0.4 / 0.25 / 0.2 / 0.15. The sum is clamped to [0, 1] and rounded to six
 * decimals, so ranking never depends on floating-point noise.
 *
 * `observe` folds real samples into an EWMA (alpha 0.2) over latency and reliability, which is the only mutable state.
 * `reset` restores the declared characteristics. Every list the router returns is sorted by score (best first, ties by
 * id ascending), so two identical calls always produce deep-equal output.
 *
 *     const router = createRouter({ candidates: models })
 *     const choice = router.pick({ capabilities: ["vision"], maxCost: 5 })
 *     if (choice.ok) console.log(choice.id, choice.reasons)
 */
export interface ModelCandidate {
  readonly id: string
  readonly quality: number
  readonly costPerMTok: number
  readonly latencyMs: number
  readonly reliability: number
  readonly contextWindow?: number
  readonly capabilities?: readonly string[]
}

export interface Requirements {
  readonly capabilities?: readonly string[]
  readonly minQuality?: number
  readonly maxCost?: number
  readonly minContextWindow?: number
}

export interface Weights {
  readonly quality?: number
  readonly cost?: number
  readonly latency?: number
  readonly reliability?: number
}

export interface Scored {
  readonly id: string
  readonly score: number
  readonly components: {
    readonly quality: number
    readonly cost: number
    readonly latency: number
    readonly reliability: number
  }
  readonly rejected?: string
}

export type Rejection = { readonly id: string; readonly reason: string }

export type PickResult =
  | { readonly ok: true; readonly id: string; readonly score: number; readonly reasons: readonly string[] }
  | { readonly ok: false; readonly reason: "no-candidate" | "empty"; readonly rejected: readonly Rejection[] }

export interface Router {
  rank(requirements?: Requirements): readonly Scored[]
  pick(requirements?: Requirements): PickResult
  explain(id: string, requirements?: Requirements): readonly string[]
  observe(id: string, sample: { readonly latencyMs: number; readonly ok: boolean }): void
  reset(): void
  candidates(): readonly ModelCandidate[]
}

export interface RouterOptions {
  readonly candidates: readonly ModelCandidate[]
  readonly weights?: Weights
  /** Clock used to stamp observations; defaults to `Date.now`. It never enters a score. */
  readonly now?: () => number
}

export type RouterErrorCode = "invalid-candidate" | "duplicate-id" | "invalid-weight" | "invalid-sample"

export class RouterError extends Error {
  readonly code: RouterErrorCode

  constructor(code: RouterErrorCode, message: string) {
    super(message)
    this.name = "RouterError"
    this.code = code
  }
}

export const DEFAULT_WEIGHTS: Required<Weights> = {
  quality: 0.4,
  cost: 0.25,
  latency: 0.2,
  reliability: 0.15,
}

/** Weight folded into the running estimate by each `observe` sample. */
export const ALPHA = 0.2

const DECIMALS = 6

interface State {
  readonly id: string
  readonly quality: number
  readonly costPerMTok: number
  readonly contextWindow?: number
  readonly capabilities: readonly string[]
  /** Declared values, restored by `reset`. */
  readonly baseLatencyMs: number
  readonly baseReliability: number
  latencyMs: number
  reliability: number
  samples: number
  observedAt: number
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)

const round = (value: number): number => Math.round(value * 10 ** DECIMALS) / 10 ** DECIMALS

/** Compact number rendering: at most six decimals, no trailing zeros, stable across platforms. */
const fmt = (value: number): string => String(round(value))

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const resolveWeights = (weights: Weights | undefined): Required<Weights> => {
  const resolved: Required<Weights> = {
    quality: weights?.quality ?? DEFAULT_WEIGHTS.quality,
    cost: weights?.cost ?? DEFAULT_WEIGHTS.cost,
    latency: weights?.latency ?? DEFAULT_WEIGHTS.latency,
    reliability: weights?.reliability ?? DEFAULT_WEIGHTS.reliability,
  }
  for (const [name, value] of Object.entries(resolved)) {
    if (!finite(value) || value < 0) {
      throw new RouterError("invalid-weight", `Weight "${name}" must be a finite, non-negative number`)
    }
  }
  return resolved
}

const toState = (candidate: ModelCandidate): State => {
  if (typeof candidate?.id !== "string" || candidate.id.trim() === "") {
    throw new RouterError("invalid-candidate", "Every candidate needs a non-empty string id")
  }
  const fields = [candidate.quality, candidate.costPerMTok, candidate.latencyMs, candidate.reliability]
  if (!fields.every(finite)) {
    throw new RouterError("invalid-candidate", `Candidate "${candidate.id}" has a non-finite characteristic`)
  }
  if (candidate.costPerMTok < 0 || candidate.latencyMs < 0) {
    throw new RouterError("invalid-candidate", `Candidate "${candidate.id}" has a negative cost or latency`)
  }
  if (candidate.contextWindow !== undefined && (!finite(candidate.contextWindow) || candidate.contextWindow <= 0)) {
    throw new RouterError("invalid-candidate", `Candidate "${candidate.id}" has an invalid contextWindow`)
  }
  return {
    id: candidate.id,
    quality: candidate.quality,
    costPerMTok: candidate.costPerMTok,
    contextWindow: candidate.contextWindow,
    capabilities: [...(candidate.capabilities ?? [])],
    baseLatencyMs: candidate.latencyMs,
    baseReliability: candidate.reliability,
    latencyMs: candidate.latencyMs,
    reliability: candidate.reliability,
    samples: 0,
    observedAt: 0,
  }
}

const normaliseBounds = (states: readonly State[]) => {
  const costs = states.map((state) => state.costPerMTok)
  const latencies = states.map((state) => state.latencyMs)
  return {
    minCost: Math.min(...costs),
    maxCost: Math.max(...costs),
    minLatency: Math.min(...latencies),
    maxLatency: Math.max(...latencies),
  }
}

/** Inverted min/max: cheaper and faster approach 1. A flat range scores 1 for everyone, never NaN. */
const invert = (value: number, min: number, max: number): number => (max === min ? 1 : (max - value) / (max - min))

const unmet = (state: State, requirements: Requirements): string[] => {
  const reasons: string[] = []
  for (const capability of requirements.capabilities ?? []) {
    if (!state.capabilities.includes(capability)) reasons.push(`needs capability '${capability}'`)
  }
  if (requirements.minQuality !== undefined && state.quality < requirements.minQuality) {
    reasons.push(`quality ${fmt(state.quality)} < minQuality ${fmt(requirements.minQuality)}`)
  }
  if (requirements.maxCost !== undefined && state.costPerMTok > requirements.maxCost) {
    reasons.push(`cost ${fmt(state.costPerMTok)} > maxCost ${fmt(requirements.maxCost)}`)
  }
  if (requirements.minContextWindow !== undefined) {
    const minimum = requirements.minContextWindow
    if (state.contextWindow === undefined) reasons.push(`contextWindow unknown < minContextWindow ${fmt(minimum)}`)
    else if (state.contextWindow < minimum) {
      reasons.push(`contextWindow ${fmt(state.contextWindow)} < minContextWindow ${fmt(minimum)}`)
    }
  }
  return reasons
}

const satisfied = (state: State, requirements: Requirements): string[] => {
  const reasons: string[] = []
  for (const capability of requirements.capabilities ?? []) reasons.push(`supports capability '${capability}'`)
  if (requirements.minQuality !== undefined) {
    reasons.push(`quality ${fmt(state.quality)} >= minQuality ${fmt(requirements.minQuality)}`)
  }
  if (requirements.maxCost !== undefined) {
    reasons.push(`cost ${fmt(state.costPerMTok)} <= maxCost ${fmt(requirements.maxCost)}`)
  }
  if (requirements.minContextWindow !== undefined) {
    const window = state.contextWindow ?? 0
    reasons.push(`contextWindow ${fmt(window)} >= minContextWindow ${fmt(requirements.minContextWindow)}`)
  }
  return reasons
}

export function createRouter(options: RouterOptions): Router {
  const weights = resolveWeights(options.weights)
  const clock = options.now ?? Date.now
  const declared = options.candidates.map(toState)
  const seen = new Set<string>()
  for (const state of declared) {
    if (seen.has(state.id)) throw new RouterError("duplicate-id", `Candidate "${state.id}" is declared twice`)
    seen.add(state.id)
  }

  const states = new Map<string, State>(declared.map((state) => [state.id, { ...state }]))

  const sortedStates = (): readonly State[] =>
    [...states.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))

  const scored = (requirements: Requirements) => {
    const all = sortedStates()
    const bounds = all.length > 0 ? normaliseBounds(all) : undefined
    const eligible: { state: State; score: number; components: Scored["components"] }[] = []
    const rejected: Rejection[] = []
    for (const state of all) {
      const failures = unmet(state, requirements)
      if (failures.length > 0) {
        rejected.push({ id: state.id, reason: failures.join("; ") })
        continue
      }
      const components = {
        quality: round(clamp01(state.quality)),
        cost: round(bounds ? clamp01(invert(state.costPerMTok, bounds.minCost, bounds.maxCost)) : 1),
        latency: round(bounds ? clamp01(invert(state.latencyMs, bounds.minLatency, bounds.maxLatency)) : 1),
        reliability: round(clamp01(state.reliability)),
      }
      const total =
        weights.quality * components.quality +
        weights.cost * components.cost +
        weights.latency * components.latency +
        weights.reliability * components.reliability
      eligible.push({ state, score: round(clamp01(total)), components })
    }
    eligible.sort((left, right) =>
      right.score !== left.score
        ? right.score - left.score
        : left.state.id < right.state.id
          ? -1
          : left.state.id > right.state.id
            ? 1
            : 0,
    )
    return { eligible, rejected }
  }

  const breakdown = (entry: { score: number; components: Scored["components"] }): string => {
    const { quality, cost, latency, reliability } = entry.components
    return (
      `score ${entry.score.toFixed(DECIMALS)}: quality ${fmt(quality)} (x${fmt(weights.quality)}), ` +
      `cost ${fmt(cost)} (x${fmt(weights.cost)}), latency ${fmt(latency)} (x${fmt(weights.latency)}), ` +
      `reliability ${fmt(reliability)} (x${fmt(weights.reliability)})`
    )
  }

  const explainInto = (id: string, requirements: Requirements): string[] => {
    const state = states.get(id)
    if (!state) return [`unknown candidate '${id}'`]
    const failures = unmet(state, requirements)
    if (failures.length > 0) return failures.map((failure) => `rejected: ${failure}`)
    const { eligible } = scored(requirements)
    const index = eligible.findIndex((entry) => entry.state.id === id)
    const entry = eligible[index]
    if (!entry) return [`unknown candidate '${id}'`]
    const reasons = satisfied(state, requirements)
    reasons.push(breakdown(entry))
    const runnerUp = eligible[index + 1]
    if (runnerUp) {
      const margin = (entry.score - runnerUp.score).toFixed(DECIMALS)
      reasons.push(`beats ${runnerUp.state.id} (${runnerUp.score.toFixed(DECIMALS)}) by ${margin}`)
    } else if (eligible.length === 1) {
      reasons.push("only candidate passing the constraints")
    }
    if (state.samples > 0) reasons.push(`observed ${state.samples} sample${state.samples === 1 ? "" : "s"}`)
    return reasons
  }

  const rank = (requirements: Requirements = {}): readonly Scored[] => {
    const { eligible } = scored(requirements)
    return eligible.map((entry) => ({ id: entry.state.id, score: entry.score, components: { ...entry.components } }))
  }

  const pick = (requirements: Requirements = {}): PickResult => {
    if (states.size === 0) return { ok: false, reason: "empty", rejected: [] }
    const { eligible, rejected } = scored(requirements)
    const winner = eligible[0]
    if (!winner) {
      const ordered = [...rejected].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      return { ok: false, reason: "no-candidate", rejected: ordered }
    }
    return { ok: true, id: winner.state.id, score: winner.score, reasons: explainInto(winner.state.id, requirements) }
  }

  const explain = (id: string, requirements: Requirements = {}): readonly string[] => explainInto(id, requirements)

  const observe = (id: string, sample: { readonly latencyMs: number; readonly ok: boolean }): void => {
    const state = states.get(id)
    if (!state) return
    if (!finite(sample?.latencyMs) || sample.latencyMs < 0) {
      throw new RouterError("invalid-sample", `Sample for "${id}" needs a finite, non-negative latencyMs`)
    }
    state.latencyMs = ALPHA * sample.latencyMs + (1 - ALPHA) * state.latencyMs
    state.reliability = ALPHA * (sample.ok ? 1 : 0) + (1 - ALPHA) * state.reliability
    state.samples += 1
    state.observedAt = clock()
  }

  const reset = (): void => {
    for (const state of states.values()) {
      state.latencyMs = state.baseLatencyMs
      state.reliability = state.baseReliability
      state.samples = 0
      state.observedAt = 0
    }
  }

  const candidates = (): readonly ModelCandidate[] =>
    sortedStates().map((state) => ({
      id: state.id,
      quality: state.quality,
      costPerMTok: state.costPerMTok,
      latencyMs: round(state.latencyMs),
      reliability: round(state.reliability),
      ...(state.contextWindow === undefined ? {} : { contextWindow: state.contextWindow }),
      ...(state.capabilities.length === 0 ? {} : { capabilities: [...state.capabilities] }),
    }))

  return { rank, pick, explain, observe, reset, candidates }
}
