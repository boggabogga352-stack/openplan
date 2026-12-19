/**
 * A deterministic priority scheduler for parallel agent jobs.
 *
 * Jobs are admitted from the queue by descending priority. When priorities tie, the job that has waited longest goes
 * first, and a full tie falls back to the id so the same queue always produces the same order.
 *
 * Waiting is not free: once a job has waited `agingMs`, it earns one priority point for every further `agingMs` of
 * wait. A long-starved low-priority job therefore overtakes freshly submitted high-priority work instead of being
 * pushed back forever. Omit `agingMs` to rank strictly by priority.
 *
 * `run` keeps at most `concurrency` jobs in flight and starts the next queued job as soon as a slot frees. A failure
 * stays attached to its own job and never rejects the run. Only queued jobs can be cancelled; a job that has already
 * started always finishes. `stats` groups started, completed, failed, and total wait time by agent, which makes
 * starvation visible.
 *
 * The clock is injectable so ordering can be reproduced exactly; it defaults to `Date.now`.
 */

export type Job = {
  readonly id: string
  readonly priority: number
  /** Fairness bucket used by `stats`; jobs without an agent land in `UNASSIGNED`. */
  readonly agent?: string
  /** Carried for callers that weigh work. Ordering is defined only by priority and wait. */
  readonly cost?: number
}

export type JobResult<Value> =
  | { readonly status: "completed"; readonly value: Value }
  | { readonly status: "failed"; readonly error: unknown }

export type AgentStats = {
  readonly started: number
  readonly completed: number
  readonly failed: number
  /** Total time between submission and start across this agent's started jobs. */
  readonly waitMs: number
}

export type Stats = {
  readonly queued: number
  readonly running: number
  readonly agents: Record<string, AgentStats>
}

export type SchedulerOptions = {
  /** Maximum number of jobs in flight during a single `run`. */
  readonly concurrency: number
  /** Milliseconds of waiting per extra priority point. Omit for strict priority ordering. */
  readonly agingMs?: number
  /** Clock used for queue age and wait accounting; defaults to `Date.now`. */
  readonly now?: () => number
}

export type SchedulerErrorReason =
  | "invalid-concurrency"
  | "invalid-aging"
  | "invalid-job"
  | "duplicate-id"
  | "busy"

export class SchedulerError extends Error {
  readonly _tag = "SchedulerError"
  readonly reason: SchedulerErrorReason

  constructor(reason: SchedulerErrorReason, message: string) {
    super(message)
    this.name = "SchedulerError"
    this.reason = reason
  }
}

/** The fairness bucket for jobs that do not name an agent. */
export const UNASSIGNED = "unassigned"

export type Scheduler = {
  /** Queues a job. Duplicate ids are refused for the lifetime of the scheduler. */
  readonly submit: (job: Job) => void
  /**
   * Drains the queue with bounded concurrency and resolves to one result per started job, keyed by id. Cancelled
   * jobs have no entry. A second concurrent `run` is refused with a `busy` error.
   */
  readonly run: <Value>(exec: (job: Job) => Value | Promise<Value>) => Promise<Record<string, JobResult<Value>>>
  /** Snapshot of queue depth, running jobs, and per-agent counters. */
  readonly stats: () => Stats
  /** Removes a queued job. Returns `false` for unknown, already started, or already cancelled jobs. */
  readonly cancel: (id: string) => boolean
}

type Entry = {
  readonly job: Job
  readonly enqueuedAt: number
}

type MutableAgentStats = {
  started: number
  completed: number
  failed: number
  waitMs: number
}

const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

function checkJob(job: Job): void {
  if (typeof job.id !== "string" || job.id.length === 0) {
    throw new SchedulerError("invalid-job", "A job needs a non-empty string id")
  }
  if (!Number.isFinite(job.priority)) {
    throw new SchedulerError("invalid-job", `Job "${job.id}" needs a finite priority, not ${job.priority}`)
  }
  if (job.agent !== undefined && job.agent.length === 0) {
    throw new SchedulerError("invalid-job", `Job "${job.id}" has an empty agent name`)
  }
  if (job.cost !== undefined && (!Number.isFinite(job.cost) || job.cost < 0)) {
    throw new SchedulerError("invalid-job", `Job "${job.id}" has an invalid cost: ${job.cost}`)
  }
}

export function makeScheduler(options: SchedulerOptions): Scheduler {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new SchedulerError(
      "invalid-concurrency",
      `Concurrency must be a positive integer, not ${options.concurrency}`,
    )
  }
  if (options.agingMs !== undefined && (!Number.isFinite(options.agingMs) || options.agingMs <= 0)) {
    throw new SchedulerError("invalid-aging", `Aging must be a positive number of milliseconds, not ${options.agingMs}`)
  }

  const concurrency = options.concurrency
  const agingMs = options.agingMs
  const clock = options.now ?? Date.now

  const queue: Entry[] = []
  const known = new Set<string>()
  const running = new Set<string>()
  const agents = new Map<string, MutableAgentStats>()
  let draining = false

  function statsFor(agent: string): MutableAgentStats {
    const existing = agents.get(agent)
    if (existing) return existing
    const created: MutableAgentStats = { started: 0, completed: 0, failed: 0, waitMs: 0 }
    agents.set(agent, created)
    return created
  }

  /** Priority after aging. A job earns one point for each full `agingMs` it has spent in the queue. */
  function effectivePriority(entry: Entry, at: number): number {
    if (agingMs === undefined) return entry.job.priority
    return entry.job.priority + Math.floor(Math.max(0, at - entry.enqueuedAt) / agingMs)
  }

  function before(left: Entry, right: Entry, at: number): number {
    const priority = effectivePriority(right, at) - effectivePriority(left, at)
    if (priority !== 0) return priority
    const age = left.enqueuedAt - right.enqueuedAt
    if (age !== 0) return age
    return compareId(left.job.id, right.job.id)
  }

  /** Removes and returns the best queued job as of `at`, scanning in queue order so ties stay deterministic. */
  function pick(at: number): Entry | undefined {
    if (queue.length === 0) return undefined
    let best = 0
    for (let index = 1; index < queue.length; index++) {
      if (before(queue[index], queue[best], at) < 0) best = index
    }
    return queue.splice(best, 1)[0]
  }

  function submit(job: Job): void {
    checkJob(job)
    if (known.has(job.id)) {
      throw new SchedulerError("duplicate-id", `Job "${job.id}" was already submitted`)
    }
    known.add(job.id)
    queue.push({ job, enqueuedAt: clock() })
  }

  function cancel(id: string): boolean {
    const index = queue.findIndex((entry) => entry.job.id === id)
    if (index === -1) return false
    queue.splice(index, 1)
    return true
  }

  async function run<Value>(exec: (job: Job) => Value | Promise<Value>): Promise<Record<string, JobResult<Value>>> {
    if (draining) throw new SchedulerError("busy", "The scheduler is already running")
    draining = true
    const results: Record<string, JobResult<Value>> = {}
    const active = new Map<string, Promise<void>>()

    try {
      while (queue.length > 0 || active.size > 0) {
        while (active.size < concurrency && queue.length > 0) {
          const at = clock()
          const entry = pick(at)
          if (!entry) break

          const agent = statsFor(entry.job.agent ?? UNASSIGNED)
          agent.started += 1
          agent.waitMs += Math.max(0, at - entry.enqueuedAt)
          running.add(entry.job.id)

          const task = (async () => {
            try {
              results[entry.job.id] = { status: "completed", value: await exec(entry.job) }
              agent.completed += 1
            } catch (error) {
              results[entry.job.id] = { status: "failed", error }
              agent.failed += 1
            } finally {
              running.delete(entry.job.id)
            }
          })()

          active.set(
            entry.job.id,
            task.finally(() => {
              active.delete(entry.job.id)
            }),
          )
        }

        if (active.size > 0) await Promise.race(active.values())
      }
    } finally {
      draining = false
    }

    return results
  }

  function stats(): Stats {
    return {
      queued: queue.length,
      running: running.size,
      agents: Object.fromEntries(
        [...agents.entries()]
          .sort(([left], [right]) => compareId(left, right))
          .map(([agent, counters]) => [agent, { ...counters }]),
      ),
    }
  }

  return { submit, run, stats, cancel }
}