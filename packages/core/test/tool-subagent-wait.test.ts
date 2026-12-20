import { describe, expect, test } from "bun:test"
import { ToolFailure } from "@openplan/ai/effect"
import { SessionSchema } from "@openplan/core/session/schema"
import { SubagentWait } from "@openplan/core/tool/subagent-wait"
import { Effect } from "effect"
import { it } from "./lib/effect"

const child = SessionSchema.ID.make("ses_child")

const sessions = (options: { wait?: Effect.Effect<void>; interrupt?: () => boolean } = {}) => {
  const interrupted: SessionSchema.ID[] = []
  return {
    interrupted,
    service: {
      wait: () => options.wait ?? Effect.void,
      interrupt: (sessionID: SessionSchema.ID) =>
        Effect.sync(() => {
          interrupted.push(sessionID)
          return options.interrupt?.() ?? true
        }),
    },
  }
}

describe("SubagentWait.clamp", () => {
  test("falls back for a missing or unusable deadline", () => {
    expect(SubagentWait.clamp(undefined)).toBe(SubagentWait.DEFAULT_TIMEOUT_MS)
    expect(SubagentWait.clamp(Number.NaN)).toBe(SubagentWait.DEFAULT_TIMEOUT_MS)
    expect(SubagentWait.clamp(undefined, 1_000)).toBe(1_000)
  })

  test("clamps a requested deadline into the supported range", () => {
    expect(SubagentWait.clamp(1)).toBe(SubagentWait.MIN_TIMEOUT_MS)
    expect(SubagentWait.clamp(SubagentWait.MAX_TIMEOUT_MS * 10)).toBe(SubagentWait.MAX_TIMEOUT_MS)
    expect(SubagentWait.clamp(60_000)).toBe(60_000)
  })
})

describe("SubagentWait.untilIdle", () => {
  it.effect("resolves when the child goes idle", () =>
    Effect.gen(function* () {
      const { service, interrupted } = sessions()
      yield* SubagentWait.untilIdle(service, child, 1_000)
      expect(interrupted).toEqual([])
    }),
  )

  it.live("stops a child that overruns its deadline", () =>
    Effect.gen(function* () {
      const { service, interrupted } = sessions({ wait: Effect.never })
      const failure = yield* SubagentWait.untilIdle(service, child, 50).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(ToolFailure)
      expect(failure.message).toContain("timed out after 50ms")
      expect(interrupted).toEqual([child])
    }),
  )

  it.live("says so when a timed-out child could not be stopped", () =>
    Effect.gen(function* () {
      const { service } = sessions({ wait: Effect.never, interrupt: () => false })
      const failure = yield* SubagentWait.untilIdle(service, child, 50).pipe(Effect.flip)
      expect(failure.message).toContain("could not be stopped")
    }),
  )

  it.effect("reports a child that cannot be waited on", () =>
    Effect.gen(function* () {
      const { service } = sessions({
        wait: Effect.fail({ _tag: "Session.NotFoundError", sessionID: child } as never),
      })
      const failure = yield* SubagentWait.untilIdle(service, child, 1_000).pipe(Effect.flip)
      expect(failure.message).toBe(`Subagent ${child} did not finish`)
    }),
  )
})
