export const EventTypes = ["task.created", "task.claimed", "task.completed", "task.failed", "note"] as const

export type EventType = (typeof EventTypes)[number]

export const TaskStatuses = ["pending", "claimed", "completed", "failed"] as const

export type TaskStatus = (typeof TaskStatuses)[number]

export type EventData = Readonly<Record<string, unknown>>

export interface EventInput {
  readonly type: EventType
  readonly taskId: string
  readonly at: number
  readonly data?: EventData
}

export interface JournalEvent extends EventInput {
  readonly seq: number
}

export interface Note {
  readonly seq: number
  readonly at: number
  readonly text: string
}

export interface TaskState {
  readonly id: string
  readonly status: TaskStatus
  readonly attempts: number
  readonly owner?: string
  readonly notes: readonly Note[]
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly completedAt?: number
  readonly failedAt?: number
  readonly error?: string
}

export interface JournalState {
  readonly version: 1
  readonly seq: number
  readonly at: number
  readonly tasks: Readonly<Record<string, TaskState>>
}

export interface SnapshotEvent {
  readonly type: "snapshot"
  readonly seq: number
  readonly at: number
  readonly state: JournalState
}

export type JournalEntry = JournalEvent | SnapshotEvent
