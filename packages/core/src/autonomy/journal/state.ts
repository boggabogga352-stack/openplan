import { canonicalJson } from "./canonical.js"
import { JournalError } from "./errors.js"
import { TaskStatuses, type JournalState, type Note, type TaskState, type TaskStatus } from "./types.js"

const StateFields = new Set(["version", "seq", "at", "tasks"])
const TaskFields = new Set([
  "id",
  "status",
  "attempts",
  "owner",
  "notes",
  "createdAt",
  "updatedAt",
  "completedAt",
  "failedAt",
  "error",
])
const NoteFields = new Set(["seq", "at", "text"])

const EmptyTasks: Readonly<Record<string, TaskState>> = Object.freeze({})

function plain(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new JournalError("invalid-state", `${path} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new JournalError("invalid-state", `${path} must be a plain object`)
  }
  return value as Record<string, unknown>
}

function assertFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new JournalError("invalid-state", `${path}.${key} is not part of the state model`)
  }
}

function optionalNumber(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new JournalError("invalid-state", `${path} must be a finite number when present`)
  }
  return value
}

function decodeNote(value: unknown, path: string, stateSeq: number): Note {
  const raw = plain(value, path)
  assertFields(raw, NoteFields, path)
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 0) {
    throw new JournalError("invalid-state", `${path}.seq must be a non-negative integer`)
  }
  const seq = raw.seq as number
  if (seq > stateSeq) throw new JournalError("invalid-state", `${path}.seq must not exceed the state seq`)
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) {
    throw new JournalError("invalid-state", `${path}.at must be a finite number`)
  }
  if (typeof raw.text !== "string") throw new JournalError("invalid-state", `${path}.text must be a string`)
  return Object.freeze({ seq, at: raw.at, text: raw.text })
}

function decodeTask(value: unknown, id: string, stateSeq: number): TaskState {
  const path = `tasks.${id}`
  const raw = plain(value, path)
  assertFields(raw, TaskFields, path)
  if (raw.id !== id) throw new JournalError("invalid-state", `${path}.id must equal its task key`)
  if (typeof raw.status !== "string" || !TaskStatuses.includes(raw.status as TaskStatus)) {
    throw new JournalError("invalid-state", `${path}.status is not a known task status`)
  }
  if (!Number.isInteger(raw.attempts) || (raw.attempts as number) < 0) {
    throw new JournalError("invalid-state", `${path}.attempts must be a non-negative integer`)
  }

  const owner = raw.owner
  if (owner !== undefined && (typeof owner !== "string" || owner.length === 0)) {
    throw new JournalError("invalid-state", `${path}.owner must be a non-empty string when present`)
  }

  if (!Array.isArray(raw.notes)) throw new JournalError("invalid-state", `${path}.notes must be an array`)
  const notes = raw.notes.map((note, index) => decodeNote(note, `${path}.notes[${index}]`, stateSeq))
  notes.sort((left, right) => left.seq - right.seq)
  for (let index = 1; index < notes.length; index++) {
    if (notes[index]!.seq === notes[index - 1]!.seq) {
      throw new JournalError("invalid-state", `${path}.notes contain duplicate seq ${notes[index]!.seq}`)
    }
  }

  const createdAt = optionalNumber(raw.createdAt, `${path}.createdAt`)
  const updatedAt = optionalNumber(raw.updatedAt, `${path}.updatedAt`)
  const completedAt = optionalNumber(raw.completedAt, `${path}.completedAt`)
  const failedAt = optionalNumber(raw.failedAt, `${path}.failedAt`)
  const error = raw.error
  if (error !== undefined && typeof error !== "string") {
    throw new JournalError("invalid-state", `${path}.error must be a string when present`)
  }

  return {
    id,
    status: raw.status as TaskStatus,
    attempts: raw.attempts as number,
    notes: Object.freeze(notes),
    ...(owner === undefined ? {} : { owner }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(failedAt === undefined ? {} : { failedAt }),
    ...(error === undefined ? {} : { error }),
  }
}

export function freezeTask(task: TaskState): TaskState {
  const notes = Object.freeze(task.notes.map((note) => Object.freeze({ seq: note.seq, at: note.at, text: note.text })))
  return Object.freeze({ ...task, notes })
}

export function freezeState(state: JournalState): JournalState {
  const tasks: Record<string, TaskState> = {}
  for (const id of Object.keys(state.tasks)) {
    Object.defineProperty(tasks, id, {
      value: freezeTask(state.tasks[id]!),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return Object.freeze({ version: 1, seq: state.seq, at: state.at, tasks: Object.freeze(tasks) })
}

export function emptyState(): JournalState {
  return Object.freeze({ version: 1, seq: 0, at: 0, tasks: EmptyTasks })
}

export function decodeState(value: JournalState | string | unknown): JournalState {
  let parsed: unknown = value
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new JournalError("invalid-json", `State is not valid JSON: ${detail}`)
    }
  }

  const raw = plain(parsed, "state")
  assertFields(raw, StateFields, "state")
  if (raw.version !== 1) throw new JournalError("invalid-state", "state.version must be 1")
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 0) {
    throw new JournalError("invalid-state", "state.seq must be a non-negative integer")
  }
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) {
    throw new JournalError("invalid-state", "state.at must be a finite number")
  }

  const seq = raw.seq as number
  const rawTasks = plain(raw.tasks, "state.tasks")
  const tasks: Record<string, TaskState> = {}
  for (const id of Object.keys(rawTasks)) {
    if (id.length === 0) throw new JournalError("invalid-state", "state.tasks keys must be non-empty task ids")
    Object.defineProperty(tasks, id, {
      value: decodeTask(rawTasks[id], id, seq),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }

  return freezeState({ version: 1, seq, at: raw.at, tasks })
}

export function encodeState(state: JournalState | string): string {
  return canonicalJson(decodeState(state))
}
