/** Recency half-life used when a pager does not choose one: one hour. */
export const DEFAULT_HALF_LIFE_MS = 60 * 60 * 1000

export const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * Exponential recency decay in `(0, 1]`. `reference` is the newest timestamp the pager knows about, so scores do not
 * depend on wall-clock time or insertion order. A zero or negative half-life disables decay.
 */
export const recencyDecay = (ts: number, reference: number, halfLifeMs: number): number => {
  if (!Number.isFinite(ts) || !Number.isFinite(reference)) return 0
  if (!(halfLifeMs > 0)) return 1
  const age = Math.max(0, reference - ts)
  return 0.5 ** (age / halfLifeMs)
}

/** Logarithmic access frequency so a burst of reads cannot swamp importance or recency. */
export const accessFrequency = (accesses: number): number => 1 + Math.log1p(Math.max(0, accesses))

/** `importance × recency decay × access frequency`. */
export const retainScore = (
  entry: { readonly importance: number; readonly ts: number; readonly accesses: number },
  reference: number,
  halfLifeMs: number,
): number => clamp01(entry.importance) * recencyDecay(entry.ts, reference, halfLifeMs) * accessFrequency(entry.accesses)
