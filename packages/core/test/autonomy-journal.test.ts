import { describe, expect, test } from "bun:test"
import {
  canonicalJson,
  createJournal,
  encodeState,
  JournalError,
  replay,
  type EventInput,
  type JournalEntry,
  type JournalState,
} from "@openplan/core/autonomy/journal/index"

function task(state: JournalState, id: string) {
  const found = state.tasks[id]
  if (!found) throw new Error(`missing task ${id}`)
  return found
}

function lastSeq(journal: ReturnType<typeof createJournal>): number {
  const events = journal.events()
  return events.length === 0 ? 0 : events[events.length - 1]!.seq
}

describe("Autonomy journal", () => {
  test("folds task status, attempts, owner and notes", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 2, data: { owner: "planner" } })
    journal.append({ type: "note", taskId: "alpha", at: 3, data: { text: "halfway" } })
    journal.append({ type: "task.completed", taskId: "alpha", at: 4 })
    journal.append({ type: "task.created", taskId: "beta", at: 5 })
    journal.append({ type: "task.claimed", taskId: "beta", at: 6, data: { owner: "worker" } })
    journal.append({ type: "task.failed", taskId: "beta", at: 7, data: { reason: "timeout" } })

    const state = journal.replay()
    const alpha = task(state, "alpha")
    expect(alpha.status).toBe("completed")
    expect(alpha.attempts).toBe(1)
    expect(alpha.owner).toBe("planner")
    expect(alpha.notes).toEqual([{ seq: 3, at: 3, text: "halfway" }])
    expect(alpha.completedAt).toBe(4)

    const beta = task(state, "beta")
    expect(beta.status).toBe("failed")
    expect(beta.attempts).toBe(1)
    expect(beta.owner).toBe("worker")
    expect(beta.error).toBe("timeout")

    expect(state.seq).toBe(7)
    expect(state.at).toBe(7)
    expect(journal.events().map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test("orders by sequence, not by at, so out-of-order timestamps are deterministic", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 300 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 100, data: { owner: "planner" } })
    journal.append({ type: "task.completed", taskId: "alpha", at: 200 })

    const state = journal.replay()
    expect(task(state, "alpha").status).toBe("completed")
    expect(task(state, "alpha").attempts).toBe(1)
    expect(state.seq).toBe(3)
    expect(state.at).toBe(300)
    expect(task(state, "alpha").updatedAt).toBe(300)

    const entries = journal.events()
    expect(replay([...entries].reverse())).toEqual(state)
    expect(replay([entries[2]!, entries[0]!, entries[1]!])).toEqual(state)
    expect(encodeState(replay([...entries].reverse()))).toBe(encodeState(state))
  })

  test("compaction replaces the prefix with a snapshot without changing replay", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 2, data: { owner: "planner" } })
    journal.append({ type: "note", taskId: "alpha", at: 3, data: { text: "one" } })
    journal.append({ type: "task.completed", taskId: "alpha", at: 4 })
    journal.append({ type: "task.created", taskId: "beta", at: 5 })

    const full = journal.replay()
    const json = journal.encode()

    const partial = journal.compact(3)
    expect(partial).toHaveLength(3)
    expect(partial[0]).toMatchObject({ type: "snapshot", seq: 3 })
    expect(journal.size()).toBe(3)
    expect(journal.replay()).toEqual(full)
    expect(journal.encode()).toBe(json)

    const whole = journal.compact()
    expect(whole).toHaveLength(1)
    expect(whole[0]!.type).toBe("snapshot")
    expect(whole[0]!.seq).toBe(5)
    expect(journal.replay()).toEqual(full)
    expect(journal.encode()).toBe(json)

    journal.append({ type: "note", taskId: "beta", at: 6, data: { text: "after compact" } })
    expect(lastSeq(journal)).toBe(6)
    expect(task(journal.replay(), "beta").notes).toEqual([{ seq: 6, at: 6, text: "after compact" }])
  })

  test("a rejected event leaves the log and the folded state unchanged", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })

    const events = journal.events()
    const state = journal.snapshot()
    const json = journal.encode()

    function rejectionReason(event: unknown): JournalError {
      try {
        journal.append(event as EventInput)
      } catch (error) {
        if (error instanceof JournalError) return error
        throw error
      }
      throw new Error("expected append to reject")
    }

    expect(rejectionReason({ type: "task.claimed", taskId: "alpha", at: 2 }).reason).toBe("missing-owner")
    expect(rejectionReason({ type: "note", taskId: "alpha", at: 2 }).reason).toBe("missing-text")
    expect(rejectionReason({ type: "task.unknown", taskId: "alpha", at: 2 }).reason).toBe("unknown-type")
    expect(rejectionReason({ type: "task.created", taskId: "", at: 2 }).reason).toBe("invalid-task")
    expect(rejectionReason({ type: "task.created", taskId: "alpha", at: Number.NaN }).reason).toBe("invalid-at")
    expect(rejectionReason({ type: "task.created", taskId: "alpha", at: 2, data: { bad: 1n } }).reason).toBe(
      "invalid-data",
    )
    expect(rejectionReason({ type: "task.created", taskId: "alpha", at: 2, seq: 99 }).reason).toBe("unexpected-field")
    expect(rejectionReason(null).reason).toBe("invalid-event")

    expect(journal.events()).toEqual(events)
    expect(journal.snapshot()).toEqual(state)
    expect(journal.encode()).toBe(json)
    expect(journal.size()).toBe(1)

    expect(journal.append({ type: "task.created", taskId: "beta", at: 2 }).seq).toBe(2)
  })

  test("restore from canonical JSON round-trips and resumes the sequence", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 2, data: { owner: "planner" } })
    journal.append({ type: "note", taskId: "alpha", at: 3, data: { text: "persist me" } })

    const snapshot = journal.snapshot()
    const json = journal.encode()

    expect(journal.encode()).toBe(encodeState(snapshot))
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      canonicalJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    )

    const restored = createJournal()
    restored.restore(json)
    expect(restored.snapshot()).toEqual(snapshot)
    expect(restored.encode()).toBe(json)
    expect(restored.events()).toHaveLength(1)
    expect(restored.events()[0]!.type).toBe("snapshot")

    const fromObject = createJournal()
    fromObject.restore(JSON.parse(json) as JournalState)
    expect(fromObject.snapshot()).toEqual(snapshot)
    expect(createJournal(json).snapshot()).toEqual(snapshot)
    expect(createJournal(snapshot).snapshot()).toEqual(snapshot)

    const rebuilt = createJournal(journal.events())
    expect(rebuilt.snapshot()).toEqual(snapshot)
    expect(rebuilt.events()).toEqual(journal.events())

    const appended = restored.append({ type: "note", taskId: "alpha", at: 4, data: { text: "resumed" } })
    expect(appended.seq).toBe(snapshot.seq + 1)
    expect(task(restored.snapshot(), "alpha").notes).toHaveLength(2)
    expect(restored.snapshot()).toEqual({
      ...snapshot,
      seq: snapshot.seq + 1,
      at: 4,
      tasks: {
        ...snapshot.tasks,
        alpha: {
          ...task(snapshot, "alpha"),
          notes: [...task(snapshot, "alpha").notes, { seq: snapshot.seq + 1, at: 4, text: "resumed" }],
          updatedAt: 4,
        },
      },
    })
  })

  test("duplicate completion is idempotent", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 2, data: { owner: "planner" } })
    journal.append({ type: "task.completed", taskId: "alpha", at: 3 })

    const before = journal.snapshot()
    const duplicate = journal.append({ type: "task.completed", taskId: "alpha", at: 99 })
    expect(duplicate.seq).toBe(4)
    expect(journal.events()).toHaveLength(4)

    expect(journal.snapshot()).toEqual(before)
    expect(journal.snapshot().seq).toBe(3)
    expect(task(journal.snapshot(), "alpha").status).toBe("completed")
    expect(task(journal.snapshot(), "alpha").attempts).toBe(1)
    expect(task(journal.snapshot(), "alpha").completedAt).toBe(3)
    expect(journal.replay()).toEqual(replay(journal.events()))

    const compacted = journal.compact()
    expect(compacted).toHaveLength(1)
    expect(compacted[0]!.seq).toBe(4)
    expect(journal.replay()).toEqual(before)
    expect(journal.snapshot()).toEqual(before)
    expect(journal.append({ type: "note", taskId: "alpha", at: 100, data: { text: "after" } }).seq).toBe(5)
  })

  test("a terminal event without a claim still records one attempt", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "done", at: 1 })
    journal.append({ type: "task.completed", taskId: "done", at: 2 })
    journal.append({ type: "task.created", taskId: "broken", at: 3 })
    journal.append({ type: "task.failed", taskId: "broken", at: 4, data: { reason: "never started" } })

    expect(task(journal.replay(), "done").attempts).toBe(1)
    expect(task(journal.replay(), "broken").attempts).toBe(1)
  })

  test("retry after failure increments attempts and replaces the owner", () => {
    const journal = createJournal()
    journal.append({ type: "task.created", taskId: "alpha", at: 1 })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 2, data: { owner: "first" } })
    journal.append({ type: "task.failed", taskId: "alpha", at: 3, data: { reason: "boom" } })
    journal.append({ type: "task.claimed", taskId: "alpha", at: 4, data: { owner: "second" } })

    const state = journal.replay()
    expect(task(state, "alpha").status).toBe("claimed")
    expect(task(state, "alpha").attempts).toBe(2)
    expect(task(state, "alpha").owner).toBe("second")
    expect(task(state, "alpha").error).toBeUndefined()
  })

  test("replay rejects corrupt entries instead of skipping them", () => {
    const created = { seq: 1, type: "task.created", taskId: "alpha", at: 1 } as const
    const badNote = { seq: 2, type: "note", taskId: "alpha", at: 2 } as unknown as JournalEntry
    const duplicate = { ...created } as unknown as JournalEntry
    const unknown = { ...created, seq: 2, type: "task.bogus" } as unknown as JournalEntry

    expect(() => replay([created, badNote])).toThrow(JournalError)
    expect(() => replay([created, duplicate])).toThrow(JournalError)
    expect(() => replay([created, unknown])).toThrow(JournalError)
  })
})
