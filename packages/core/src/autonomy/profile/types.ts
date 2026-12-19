/**
 * A span aggregator that answers "where did the time go" for a multi-agent run.
 *
 * Samples are bucketed by span name and, when supplied, `meta.agent`. Every
 * bucket keeps a fixed-size ring of the most recent durations, so a long run
 * cannot grow memory without bound; count, total, slowest, and failures are
 * all-time. Percentiles are computed from the retained ring and use the
 * nearest-rank definition, so a percentile is always an observed duration.
 */

/** Free-form sample metadata. `agent` splits a span's timings per sub-agent. */
export type ProfileMeta = {
  /** Sub-agent or worker label. Samples with distinct agents stay separable. */
  readonly agent?: string
  readonly [key: string]: unknown
}

/** A sample to record directly, for work that is measured elsewhere. */
export type ProfileSample = {
  readonly name: string
  readonly ms: number
  /** Defaults to `true`. */
  readonly ok?: boolean
  readonly meta?: ProfileMeta
}

/** Metrics shared by a span, one of its agents, and the whole run. */
export type ProfileStat = {
  /** Every sample ever recorded, including evicted ones. */
  readonly count: number
  /** Sum of every sample in milliseconds, including evicted ones. */
  readonly total: number
  /** `total / count`. */
  readonly mean: number
  /** Nearest-rank percentiles over the retained ring. */
  readonly p50: number
  readonly p90: number
  readonly p99: number
  /** Largest duration ever recorded, even if it has since been evicted. */
  readonly slowest: number
  /** Samples recorded with `ok: false`. */
  readonly failures: number
  /** `failures / count`, in `0..1`. */
  readonly failureRate: number
  /** Samples still held in the retention ring. */
  readonly retained: number
  /** Samples evicted from the retention ring. */
  readonly dropped: number
  /** True when at least one sample was evicted, so percentiles are a window. */
  readonly truncated: boolean
}

/** One agent's slice of a span. `undefined` groups samples without `meta.agent`. */
export type AgentStat = ProfileStat & {
  readonly agent: string | undefined
  /** Fraction of this span's total across every agent. */
  readonly share: number
}

/** Aggregated timings for one span name, with a per-agent breakdown. */
export type ProfileEntry = ProfileStat & {
  readonly name: string
  /** Fraction of the run's total time. */
  readonly share: number
  /** Per-agent breakdown, ordered by total desc then agent label. */
  readonly agents: readonly AgentStat[]
}

export type ProfileReport = {
  /** One entry per span name, ordered by total desc then name. */
  readonly entries: readonly ProfileEntry[]
  /**
   * Names whose share of total time exceeds the profiler's `criticalShare`,
   * in the same order as `entries`.
   */
  readonly criticalPath: readonly string[]
  readonly count: number
  readonly total: number
  readonly failures: number
  readonly failureRate: number
  /** Samples evicted across every bucket. */
  readonly dropped: number
  /** True when any bucket evicted a sample. */
  readonly truncated: boolean
}

export type ProfilerOptions = {
  /** Ring size per span/agent bucket. Defaults to 1,024. */
  readonly capacity?: number
  /** Share of total time above which a span joins `criticalPath`. Defaults to 0.5. */
  readonly criticalShare?: number
}

/** The profiler handle. All methods are synchronous except the work `span` wraps. */
export type Profiler = {
  /** Runs `fn`, records its elapsed time, and rethrows any failure unchanged. */
  span<T>(name: string, fn: () => Promise<T>, meta?: ProfileMeta): Promise<T>
  span<T>(name: string, fn: () => T, meta?: ProfileMeta): T
  /** Records an externally measured sample. */
  record(sample: ProfileSample): void
  /** A deterministic snapshot of every span recorded since construction or `reset`. */
  report(): ProfileReport
  /** Discards every sample and restores the empty report. */
  reset(): void
}