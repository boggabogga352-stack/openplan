/**
 * Precision and utility for a predictor pass.
 *
 * A hit is a predicted path the task actually opened; a miss is a predicted path it never touched. `precision` is
 * `hits / total`, the share of the warmed cache that paid off, and `utility` is `(hits - misses) / total`, which turns
 * negative when a predictor costs more in wasted warming than it saves. Both are `0` when nothing was predicted, and
 * non-finite or negative inputs are treated as `0` so a caller can pass raw counters without sanitising them.
 */
import type { ScoreReport } from "./types.js"

const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)

export const score = (hits: number, misses: number): ScoreReport => {
  const hit = count(hits)
  const miss = count(misses)
  const total = hit + miss
  return {
    hits: hit,
    misses: miss,
    total,
    precision: total === 0 ? 0 : hit / total,
    utility: total === 0 ? 0 : (hit - miss) / total,
  }
}