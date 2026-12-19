/**
 * Cache warming with bounded concurrency.
 *
 * `warm` runs one load per candidate path with at most `concurrency` in flight and never rejects: a failing load is
 * recorded in `failed` and the rest of the batch continues. Paths that are empty, malformed or already queued are
 * reported as `skipped` instead of being loaded twice. Every list preserves the input order, so a caller can compare
 * two passes directly even though loads finish out of order.
 */
import type { WarmOptions, WarmResult } from "./types.js"

/** Anything the warmer accepts: a bare path or a scored candidate from `predict`. */
export type WarmTarget = string | { readonly path: string }

const DEFAULT_CONCURRENCY = 4

const pathOf = (target: WarmTarget): string | undefined => {
  if (typeof target === "string") return target
  if (target !== null && typeof target === "object" && typeof target.path === "string") return target.path
  return undefined
}

const concurrencyOf = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONCURRENCY
  return Math.max(1, Math.floor(value))
}

interface Outcome {
  readonly status: "loaded" | "failed" | "skipped"
  readonly path: string
  readonly error?: unknown
}

const collect = (outcomes: (Outcome | undefined)[]): WarmResult => {
  const loaded: string[] = []
  const failed: { path: string; error: unknown }[] = []
  const skipped: string[] = []
  for (const outcome of outcomes) {
    if (!outcome) continue
    if (outcome.status === "loaded") loaded.push(outcome.path)
    else if (outcome.status === "failed") failed.push({ path: outcome.path, error: outcome.error })
    else skipped.push(outcome.path)
  }
  return { loaded, failed, skipped }
}

export const warm = async (
  targets: readonly WarmTarget[],
  load: (path: string) => unknown | Promise<unknown>,
  options: WarmOptions = {},
): Promise<WarmResult> => {
  const outcomes: (Outcome | undefined)[] = []

  try {
    const entries = Array.isArray(targets) ? targets : []
    const seen = new Set<string>()
    const queue: { path: string; index: number }[] = []

    entries.forEach((target, index) => {
      const path = pathOf(target)
      if (path === undefined || path === "" || seen.has(path)) {
        outcomes[index] = { status: "skipped", path: path ?? "" }
        return
      }
      seen.add(path)
      queue[index] = { path, index }
    })

    if (typeof load !== "function") {
      for (const entry of queue) {
        if (entry) outcomes[entry.index] = { status: "failed", path: entry.path, error: new TypeError("load must be a function") }
      }
      return collect(outcomes)
    }

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < entries.length) {
        const index = cursor
        cursor += 1
        const entry = queue[index]
        if (!entry) continue
        try {
          await load(entry.path)
          outcomes[index] = { status: "loaded", path: entry.path }
        } catch (error) {
          outcomes[index] = { status: "failed", path: entry.path, error }
        }
      }
    }

    const workers = Math.min(concurrencyOf(options.concurrency), queue.filter(Boolean).length)
    await Promise.all(Array.from({ length: workers }, worker))
  } catch {
    // `warm` never throws; anything unexpected leaves those candidates out of the result instead.
  }

  return collect(outcomes)
}
