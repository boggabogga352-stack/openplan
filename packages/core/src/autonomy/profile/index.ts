import { ProfileError } from "./errors.js"
import { addSample, buildReport, makeBucket } from "./stats.js"
import type { Bucket } from "./stats.js"
import type { ProfileMeta, ProfileReport, ProfileSample, Profiler, ProfilerOptions } from "./types.js"

export { ProfileError } from "./errors.js"
export type { ProfileErrorReason } from "./errors.js"
export type {
  AgentStat,
  ProfileEntry,
  ProfileMeta,
  ProfileReport,
  ProfileSample,
  ProfileStat,
  Profiler,
  ProfilerOptions,
} from "./types.js"

export const DEFAULT_CAPACITY = 1_024
export const DEFAULT_CRITICAL_SHARE = 0.5

function checkCapacity(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CAPACITY
  if (!Number.isInteger(value) || value < 1) {
    throw new ProfileError("capacity", `Profiler capacity must be a positive integer, not ${value}`)
  }
  return value
}

function checkCriticalShare(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CRITICAL_SHARE
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new ProfileError("threshold", `Critical share must be between 0 and 1, not ${value}`)
  }
  return value
}

function checkName(name: unknown): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new ProfileError("name", "A span name must be a non-empty string")
  }
  return name
}

function checkMs(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new ProfileError("ms", `A sample duration must be a finite, non-negative number, not ${String(ms)}`)
  }
  return ms
}

function checkOk(ok: unknown): boolean {
  if (ok === undefined) return true
  if (typeof ok !== "boolean") {
    throw new ProfileError("ok", `A sample's ok flag must be a boolean, not ${typeof ok}`)
  }
  return ok
}

function checkMeta(meta: unknown): ProfileMeta | undefined {
  if (meta === undefined) return undefined
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    throw new ProfileError("meta", "Sample metadata must be a plain object")
  }
  const agent = (meta as ProfileMeta).agent
  if (agent !== undefined && (typeof agent !== "string" || agent.trim().length === 0)) {
    throw new ProfileError("agent", "Sample metadata's agent must be a non-empty string")
  }
  return { ...(meta as ProfileMeta) }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false
  return typeof (value as { then?: unknown }).then === "function"
}

/**
 * Creates an empty profiler. `span` wraps work and records it, `record` accepts
 * measurements taken elsewhere, and `report` returns a deterministic snapshot.
 */
export function makeProfiler(options: ProfilerOptions = {}): Profiler {
  const capacity = checkCapacity(options.capacity)
  const criticalShare = checkCriticalShare(options.criticalShare)
  let groups = new Map<string, Map<string, Bucket>>()

  function write(name: string, ms: number, ok: boolean, meta: ProfileMeta | undefined): void {
    const agent = meta?.agent
    let agents = groups.get(name)
    if (!agents) {
      agents = new Map()
      groups.set(name, agents)
    }
    const key = agent ?? ""
    let bucket = agents.get(key)
    if (!bucket) {
      bucket = makeBucket(name, agent, capacity)
      agents.set(key, bucket)
    }
    addSample(bucket, ms, ok)
  }

  function record(sample: ProfileSample): void {
    if (sample === null || typeof sample !== "object") {
      throw new ProfileError("name", "A sample must be an object with a name and a duration")
    }
    const name = checkName(sample.name)
    const ms = checkMs(sample.ms)
    const ok = checkOk(sample.ok)
    const meta = checkMeta(sample.meta)
    write(name, ms, ok, meta)
  }

  function span<T>(name: string, fn: () => Promise<T>, meta?: ProfileMeta): Promise<T>
  function span<T>(name: string, fn: () => T, meta?: ProfileMeta): T
  function span<T>(name: string, fn: () => T | Promise<T>, meta?: ProfileMeta): T | Promise<T> {
    checkName(name)
    const checked = checkMeta(meta)
    const started = performance.now()
    let result: T | Promise<T>
    try {
      result = fn()
    } catch (error) {
      record({ name, ms: performance.now() - started, ok: false, ...(checked === undefined ? {} : { meta: checked }) })
      throw error
    }

    if (!isThenable(result)) {
      record({ name, ms: performance.now() - started, ok: true, ...(checked === undefined ? {} : { meta: checked }) })
      return result
    }

    const pending = result as PromiseLike<T>
    return new Promise<T>((resolve, reject) => {
      pending.then(
        (value) => {
          record({ name, ms: performance.now() - started, ok: true, ...(checked === undefined ? {} : { meta: checked }) })
          resolve(value)
        },
        (error) => {
          record({
            name,
            ms: performance.now() - started,
            ok: false,
            ...(checked === undefined ? {} : { meta: checked }),
          })
          reject(error)
        },
      )
    })
  }

  function report(): ProfileReport {
    return buildReport(
      [...groups.values()].map((agents) => [...agents.values()]),
      criticalShare,
    )
  }

  function reset(): void {
    groups = new Map()
  }

  return { span, record, report, reset }
}