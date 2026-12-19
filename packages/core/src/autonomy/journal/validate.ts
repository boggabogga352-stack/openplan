import { canonicalJson } from "./canonical.js"
import { JournalError } from "./errors.js"
import { decodeState } from "./state.js"
import { EventTypes, type EventData, type EventInput, type EventType, type JournalEntry } from "./types.js"

const EventFields = new Set(["type", "taskId", "at", "data"])
const SnapshotFields = new Set(["type", "seq", "at", "state"])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertFields(value: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new JournalError("unexpected-field", `Field "${key}" is not part of the event model`)
  }
}

function checkData(type: EventType, data: EventData | undefined): void {
  if (type === "task.claimed") {
    const owner = data?.owner
    if (typeof owner !== "string" || owner.length === 0) {
      throw new JournalError("missing-owner", "task.claimed requires data.owner to be a non-empty string")
    }
  }
  if (type === "note") {
    const text = data?.text
    if (typeof text !== "string" || text.length === 0) {
      throw new JournalError("missing-text", "note requires data.text to be a non-empty string")
    }
  }
  if (type === "task.failed" && data?.reason !== undefined && typeof data.reason !== "string") {
    throw new JournalError("invalid-data", "task.failed data.reason must be a string when present")
  }
}

export function validateEventInput(value: unknown): EventInput {
  if (!isPlainObject(value)) throw new JournalError("invalid-event", "An event must be a plain object")
  assertFields(value, EventFields)

  const type = value.type
  if (typeof type !== "string") throw new JournalError("invalid-event", "Event type must be a string")
  if (!EventTypes.includes(type as EventType)) throw new JournalError("unknown-type", `Unknown event type "${type}"`)

  const taskId = value.taskId
  if (typeof taskId !== "string" || taskId.length === 0) {
    throw new JournalError("invalid-task", "taskId must be a non-empty string")
  }

  const at = value.at
  if (typeof at !== "number" || !Number.isFinite(at)) {
    throw new JournalError("invalid-at", "at must be a finite number")
  }

  let data: EventData | undefined
  if (value.data !== undefined) {
    if (!isPlainObject(value.data)) throw new JournalError("invalid-data", "data must be a plain object")
    try {
      canonicalJson(value.data)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new JournalError("invalid-data", `data must be JSON encodable: ${detail}`)
    }
    data = value.data
  }

  checkData(type as EventType, data)

  return {
    type: type as EventType,
    taskId,
    at: at === 0 ? 0 : at,
    ...(data === undefined ? {} : { data }),
  }
}

export function validateEntry(value: unknown): JournalEntry {
  if (!isPlainObject(value)) throw new JournalError("invalid-event", "A journal entry must be a plain object")

  if (value.type === "snapshot") {
    assertFields(value, SnapshotFields)
    if (!Number.isInteger(value.seq) || (value.seq as number) < 0) {
      throw new JournalError("invalid-snapshot", "Snapshot seq must be a non-negative integer")
    }
    if (typeof value.at !== "number" || !Number.isFinite(value.at)) {
      throw new JournalError("invalid-snapshot", "Snapshot at must be a finite number")
    }
    const seq = value.seq as number
    const state = decodeState(value.state)
    if (state.seq > seq) {
      throw new JournalError("invalid-snapshot", "Snapshot state seq must not exceed the snapshot seq")
    }
    return Object.freeze({ type: "snapshot", seq, at: value.at as number, state })
  }

  assertFields(value, new Set([...EventFields, "seq"]))
  if (!Number.isInteger(value.seq) || (value.seq as number) < 1) {
    throw new JournalError("invalid-event", "Event seq must be a positive integer")
  }
  const seq = value.seq as number
  const input = validateEventInput({
    type: value.type,
    taskId: value.taskId,
    at: value.at,
    data: value.data,
  })
  return Object.freeze({ seq, ...input })
}
