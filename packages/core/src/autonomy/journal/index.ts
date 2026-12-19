import { canonicalJson } from "./canonical.js"
import { JournalError } from "./errors.js"
import { applyEvent, replay } from "./fold.js"
import { decodeState, encodeState } from "./state.js"
import type { EventData, EventInput, JournalEntry, JournalEvent, JournalState, SnapshotEvent } from "./types.js"
import { validateEntry, validateEventInput } from "./validate.js"

export * from "./errors.js"
export { canonicalJson } from "./canonical.js"
export { applyEvent, replay } from "./fold.js"
export { decodeState, encodeState, emptyState, freezeState } from "./state.js"
export * from "./types.js"

export const fold = replay

const EmptyLog: readonly JournalEntry[] = Object.freeze([])

function deepFreeze(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  return Object.freeze(value)
}

function cloneData(data: EventData): EventData {
  return deepFreeze(JSON.parse(canonicalJson(data))) as EventData
}

function freezeEvent(event: JournalEvent): JournalEvent {
  return Object.freeze({
    seq: event.seq,
    type: event.type,
    taskId: event.taskId,
    at: event.at,
    ...(event.data === undefined ? {} : { data: cloneData(event.data) }),
  })
}

function freezeSnapshot(event: SnapshotEvent): SnapshotEvent {
  return Object.freeze({ type: "snapshot", seq: event.seq, at: event.at, state: event.state })
}

function normalizeLog(initial: readonly JournalEntry[]): readonly JournalEntry[] {
  if (initial.length === 0) return EmptyLog
  const validated = initial.map(validateEntry)
  validated.sort((left, right) => left.seq - right.seq)
  replay(validated)
  return Object.freeze(
    validated.map((entry) => (entry.type === "snapshot" ? freezeSnapshot(entry) : freezeEvent(entry))),
  )
}

function headSeq(entries: readonly JournalEntry[]): number {
  return entries.length === 0 ? 0 : entries[entries.length - 1]!.seq
}

function logFromState(state: JournalState): readonly JournalEntry[] {
  if (state.seq === 0 && Object.keys(state.tasks).length === 0) return EmptyLog
  return Object.freeze([freezeSnapshot({ type: "snapshot", seq: state.seq, at: state.at, state })])
}

export interface Journal {
  readonly append: (event: EventInput) => JournalEvent
  readonly replay: (entries?: readonly JournalEntry[]) => JournalState
  readonly snapshot: () => JournalState
  readonly restore: (state: JournalState | string) => JournalState
  readonly compact: (through?: number) => readonly JournalEntry[]
  readonly events: () => readonly JournalEntry[]
  readonly encode: (state?: JournalState | string) => string
  readonly size: () => number
  readonly log: readonly JournalEntry[]
  readonly length: number
}

export function createJournal(initial: readonly JournalEntry[] | JournalState | string = []): Journal {
  let entries = Array.isArray(initial) ? normalizeLog(initial) : logFromState(decodeState(initial))
  let state = replay(entries)

  function append(event: EventInput): JournalEvent {
    const input = validateEventInput(event)
    const stored = freezeEvent({
      seq: headSeq(entries) + 1,
      type: input.type,
      taskId: input.taskId,
      at: input.at,
      ...(input.data === undefined ? {} : { data: input.data }),
    })
    const next = applyEvent(state, stored)
    entries = Object.freeze([...entries, stored])
    state = next
    return stored
  }

  function replayJournal(source?: readonly JournalEntry[]): JournalState {
    return source === undefined || source === entries ? state : replay(source)
  }

  function snapshot(): JournalState {
    return state
  }

  function restore(stateOrJson: JournalState | string): JournalState {
    state = decodeState(stateOrJson)
    entries = logFromState(state)
    return state
  }

  function compact(through?: number): readonly JournalEntry[] {
    const target = through ?? headSeq(entries)
    if (!Number.isInteger(target) || target < 0) {
      throw new JournalError("invalid-compaction", "compact(through) requires a non-negative integer")
    }

    const prefix = entries.filter((entry) => entry.seq <= target)
    if (prefix.length === 0) return entries

    const lastPrefixSeq = prefix[prefix.length - 1]!.seq
    const prefixState = replay(prefix)
    const suffix = entries.filter((entry) => entry.seq > lastPrefixSeq)
    const checkpoint = freezeSnapshot({
      type: "snapshot",
      seq: lastPrefixSeq,
      at: prefixState.at,
      state: prefixState,
    })

    entries = Object.freeze([checkpoint, ...suffix])
    state = replay(entries)
    return entries
  }

  function encode(state?: JournalState | string): string {
    return encodeState(state ?? snapshot())
  }

  return {
    append,
    replay: replayJournal,
    snapshot,
    restore,
    compact,
    events: () => entries,
    encode,
    size: () => entries.length,
    get log() {
      return entries
    },
    get length() {
      return entries.length
    },
  }
}

export const makeJournal = createJournal
