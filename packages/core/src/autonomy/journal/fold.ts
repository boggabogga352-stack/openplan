import { JournalError } from "./errors.js"
import { emptyState, freezeTask } from "./state.js"
import type { JournalEntry, JournalEvent, JournalState, Note, TaskState } from "./types.js"
import { validateEntry } from "./validate.js"

function later(left: number, right: number): number {
  return right > left ? right : left
}

function attemptsAfter(task: TaskState): number {
  return task.attempts === 0 ? 1 : task.attempts
}

function spawnTask(id: string, at: number): TaskState {
  return { id, status: "pending", attempts: 0, notes: [], createdAt: at, updatedAt: at }
}

function baseTask(task: TaskState): TaskState {
  return {
    id: task.id,
    status: task.status,
    attempts: task.attempts,
    notes: task.notes,
    ...(task.owner === undefined ? {} : { owner: task.owner }),
    ...(task.createdAt === undefined ? {} : { createdAt: task.createdAt }),
    ...(task.updatedAt === undefined ? {} : { updatedAt: task.updatedAt }),
    ...(task.completedAt === undefined ? {} : { completedAt: task.completedAt }),
    ...(task.failedAt === undefined ? {} : { failedAt: task.failedAt }),
  }
}

function withTask(tasks: JournalState["tasks"], task: TaskState): JournalState["tasks"] {
  const next = { ...tasks }
  Object.defineProperty(next, task.id, {
    value: freezeTask(task),
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return Object.freeze(next)
}

function nextState(state: JournalState, event: JournalEvent, tasks: JournalState["tasks"]): JournalState {
  return Object.freeze({
    version: 1,
    seq: event.seq,
    at: later(state.at, event.at),
    tasks,
  })
}

function existingTask(state: JournalState, taskId: string): TaskState | undefined {
  return Object.hasOwn(state.tasks, taskId) ? state.tasks[taskId] : undefined
}

export function applyEvent(state: JournalState, event: JournalEvent): JournalState {
  const existing = existingTask(state, event.taskId)

  switch (event.type) {
    case "task.created": {
      if (existing) return state
      return nextState(state, event, withTask(state.tasks, spawnTask(event.taskId, event.at)))
    }
    case "task.claimed": {
      if (existing?.status === "completed") return state
      const base = existing ?? spawnTask(event.taskId, event.at)
      const updatedAt = later(base.updatedAt ?? base.createdAt ?? event.at, event.at)
      const task: TaskState = {
        ...baseTask(base),
        status: "claimed",
        attempts: base.attempts + 1,
        owner: event.data?.owner as string,
        updatedAt,
      }
      return nextState(state, event, withTask(state.tasks, task))
    }
    case "task.completed": {
      if (existing?.status === "completed") return state
      const base = existing ?? spawnTask(event.taskId, event.at)
      const updatedAt = later(base.updatedAt ?? base.createdAt ?? event.at, event.at)
      const task: TaskState = {
        ...baseTask(base),
        status: "completed",
        attempts: attemptsAfter(base),
        completedAt: updatedAt,
        updatedAt,
      }
      return nextState(state, event, withTask(state.tasks, task))
    }
    case "task.failed": {
      if (existing?.status === "completed") return state
      const base = existing ?? spawnTask(event.taskId, event.at)
      const updatedAt = later(base.updatedAt ?? base.createdAt ?? event.at, event.at)
      const reason = event.data?.reason
      const task: TaskState = {
        ...baseTask(base),
        status: "failed",
        attempts: attemptsAfter(base),
        failedAt: updatedAt,
        updatedAt,
        ...(typeof reason === "string" ? { error: reason } : {}),
      }
      return nextState(state, event, withTask(state.tasks, task))
    }
    case "note": {
      const base = existing ?? spawnTask(event.taskId, event.at)
      const updatedAt = later(base.updatedAt ?? base.createdAt ?? event.at, event.at)
      const note: Note = { seq: event.seq, at: event.at, text: event.data?.text as string }
      const task: TaskState = {
        ...baseTask(base),
        notes: Object.freeze([...base.notes, note]),
        updatedAt,
      }
      return nextState(state, event, withTask(state.tasks, task))
    }
  }
}

export function replay(entries: readonly JournalEntry[]): JournalState {
  const validated = entries.map(validateEntry)
  validated.sort((left, right) => left.seq - right.seq)

  let state = emptyState()
  let lastSeq = 0

  for (let index = 0; index < validated.length; index++) {
    const entry = validated[index]!
    if (entry.type === "snapshot") {
      if (index !== 0) throw new JournalError("misplaced-snapshot", "A snapshot event must be the first entry")
      state = entry.state
      lastSeq = entry.seq
      continue
    }
    if (entry.seq === lastSeq) {
      throw new JournalError("duplicate-seq", `Journal entry sequence ${entry.seq} appears more than once`)
    }
    if (entry.seq < lastSeq) {
      throw new JournalError("duplicate-seq", `Journal entry sequence ${entry.seq} is not increasing`)
    }
    state = applyEvent(state, entry)
    lastSeq = entry.seq
  }

  return state
}
