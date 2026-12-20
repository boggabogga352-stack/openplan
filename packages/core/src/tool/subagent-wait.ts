/**
 * Shared deadline for a parent waiting on a child session it spawned.
 *
 * A child that never goes idle - a model stuck in a tool loop, a provider that keeps the stream open - would
 * otherwise hold the parent's tool call, and with it the parent's whole step, for as long as the process lives.
 * Every fan-out tool that waits on children goes through here so they all bound that wait the same way.
 */
export * as SubagentWait from "./subagent-wait.js"

import { ToolFailure } from "@openplan/ai/effect"
import { Duration, Effect, Option } from "effect"
import type { Session } from "../session.js"
import type { SessionSchema } from "../session/schema.js"

/** How long a child may run when the caller names no deadline. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000

/** Shortest and longest deadline a caller may ask for. */
export const MIN_TIMEOUT_MS = 30_000
export const MAX_TIMEOUT_MS = 30 * 60_000

/** A requested deadline in milliseconds, clamped to the supported range; anything unusable falls back. */
export const clamp = (ms: number | undefined, fallback: number = DEFAULT_TIMEOUT_MS) =>
  ms === undefined || !Number.isFinite(ms) ? fallback : Math.max(MIN_TIMEOUT_MS, Math.min(Math.floor(ms), MAX_TIMEOUT_MS))

/**
 * Wait for a child session to go idle, stopping it when it overruns `timeoutMs`. The child keeps working past its
 * deadline otherwise, so it is interrupted before the failure is reported.
 */
export const untilIdle = (
  sessions: Pick<Session.Interface, "wait" | "interrupt">,
  childID: SessionSchema.ID,
  timeoutMs: number,
): Effect.Effect<void, ToolFailure> =>
  Effect.gen(function* () {
    const waited = yield* sessions
      .wait(childID)
      .pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.mapError((error) => new ToolFailure({ message: `Subagent ${childID} did not finish`, error })),
      )
    if (Option.isSome(waited)) return
    const stopped = yield* sessions.interrupt(childID)
    const waitedFor = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${Math.round(timeoutMs)}ms`
    return yield* new ToolFailure({
      message: `Subagent ${childID} timed out after ${waitedFor}${
        stopped ? "" : " (it could not be stopped and may still be running)"
      }`,
    })
  })
