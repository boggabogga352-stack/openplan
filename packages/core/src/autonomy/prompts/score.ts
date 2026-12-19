import type { PromptMetrics } from "./types.js"

export const SUCCESS_WEIGHT = 0.6
export const LATENCY_WEIGHT = 0.25
export const TOKEN_WEIGHT = 0.15

/** Milliseconds at which the latency factor falls to one half. */
export const LATENCY_BUDGET_MS = 2_000

/** Tokens at which the token factor falls to one half. */
export const TOKEN_BUDGET = 4_000

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

/** Accepts a ratio in `[0, 1]` or a percentage in `(1, 100]`. */
export const normalizeSuccess = (rate: number): number => clamp01(rate > 1 ? rate / 100 : rate)

/**
 * Latency and token factors are hyperbolic budgets in `(0, 1]`: zero cost scores 1, spending one full budget scores
 * 0.5, and cost beyond the budget decays without ever going negative.
 */
export const latencyFactor = (avgLatencyMs: number): number =>
  1 / (1 + Math.max(0, Number.isFinite(avgLatencyMs) ? avgLatencyMs : LATENCY_BUDGET_MS) / LATENCY_BUDGET_MS)

export const tokenFactor = (tokens: number): number =>
  TOKEN_BUDGET / (TOKEN_BUDGET + Math.max(0, Number.isFinite(tokens) ? tokens : TOKEN_BUDGET))

/**
 * Normalised utility:
 *
 *     utility = 0.60 × success
 *             + 0.25 × 1 / (1 + latencyMs / 2000)
 *             + 0.15 × 4000 / (4000 + tokens)
 *
 * The weights sum to one, so the result lies in `[0, 1]`; it is rounded to four decimals to keep comparisons stable.
 */
export const utility = (metrics: PromptMetrics): number => {
  const value =
    SUCCESS_WEIGHT * normalizeSuccess(metrics.successRate) +
    LATENCY_WEIGHT * latencyFactor(metrics.avgLatencyMs) +
    TOKEN_WEIGHT * tokenFactor(metrics.tokens)
  return Math.round(value * 10_000) / 10_000
}