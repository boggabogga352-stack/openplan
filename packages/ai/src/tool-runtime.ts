import { Clock, Effect, Schema } from "effect"
import {
  AIError,
  StreamEvent,
  type ToolCallPart,
  ToolFailure,
  ToolResultValue,
  type ToolResultValue as ToolResultValueType,
} from "./schema/index.js"
import { compiled, project, type AnyTool, type ToolExecuteContext } from "./tool.js"

const isToolResultValue = Schema.is(ToolResultValue)

/** Default duration above which a tool logs a slow-tool warning, in milliseconds. A tool's `slowThresholdMs` overrides it. */
export const DEFAULT_SLOW_TOOL_THRESHOLD_MS = 10_000

/**
 * How many of a step's tool calls run at once by default. A model can emit dozens of calls in one step, and each one
 * may hold a subprocess, a socket or a model call of its own, so the fan-out is bounded rather than unbounded.
 */
export const DEFAULT_TOOL_CONCURRENCY = 8

// `Tool.idempotent(execute)` marks the handler itself, so a wrapped core tool keeps its declaration.
const IDEMPOTENT = Symbol.for("@openplan/Tool/idempotent")

/** Structured detail for an error tool result, kept next to the model-facing error text. */
export interface ToolFailureDetail {
  /** The qualified tool name, as the model called it. */
  readonly tool: string
  readonly message: string
  /** The failure's underlying cause, when there is one. */
  readonly cause: unknown
  /** How many execution attempts ran; 0 when the tool never ran, such as an invalid input. */
  readonly attempts: number
  readonly timedOut: boolean
}

export interface DispatchResult {
  readonly result: ToolResultValueType
  readonly events: ReadonlyArray<StreamEvent>
  /** Present on an error result; carries the tool name, cause and attempt count for callers that need them. */
  readonly failure?: ToolFailureDetail
}

/**
 * Execute one canonical tool call without owning provider IO or continuation. The model gets back an error result for
 * a call it got wrong or a `ToolFailure`; a value that breaks the tool's own `output` schema is a bug in the tool, so
 * it fails with an `AIError` instead.
 *
 * A tool may declare runtime behavior in its options, or on the tool object itself:
 * - `timeoutMs`: deadline for one attempt; absent or `0` leaves the tool untimed.
 * - `idempotent`: on a failed attempt, run at most one more time. A non-idempotent tool never retries.
 * - `slowThresholdMs`: log a warning when the call takes longer than this (default 10s, `0` disables).
 *
 * The effect may be `Tool.idempotent(...)` to mark a handler, and a core tool's `options.codemode.idempotent` is
 * honored too.
 */
export const dispatch = (tools: ReadonlyArray<AnyTool>, call: ToolCallPart): Effect.Effect<DispatchResult, AIError> => {
  const name = qualifiedName(call)
  const tool = tools.find((item) => item.name === name)
  if (!tool)
    return Effect.succeed(
      failed(
        call,
        name,
        `No tool named "${name}" is currently available. Please use a tool from the available tool list.`,
        undefined,
        0,
      ),
    )
  const execute = tool.execute as ExecuteFn | undefined
  if (!execute) return Effect.succeed(failed(call, name, `Tool has no execute handler: ${name}`, undefined, 0))

  const attempts = { count: 0 }
  return decodeAndExecute(tool, execute, call, attempts).pipe(
    Effect.map((value) => result(call, value)),
    Effect.catchTag("Tool.Error", (error) =>
      Effect.succeed(failed(call, name, error.message, error.error, attempts.count, error.metadata?.timedOut === true)),
    ),
  )
}

/** A call the loop answers after a step. With `error`, it is not run and the model gets that back. */
export interface PendingCall {
  readonly call: ToolCallPart
  readonly error?: string
}

/** Run a step's tool calls concurrently, with results in call order. */
export const runTools = (
  tools: ReadonlyArray<AnyTool>,
  calls: ReadonlyArray<PendingCall>,
  concurrency: number = DEFAULT_TOOL_CONCURRENCY,
) =>
  Effect.forEach(
    calls,
    (item) =>
      item.error !== undefined
        ? Effect.succeed(failed(item.call, qualifiedName(item.call), item.error, undefined, 0))
        : dispatch(tools, item.call),
    { concurrency: Math.max(1, Math.floor(concurrency)) },
  )

const qualifiedName = (call: ToolCallPart) =>
  call.namespace === undefined ? call.name : `${call.namespace}.${call.name}`

const toToolFailure = (error: unknown) =>
  new ToolFailure({ message: error instanceof Error ? error.message : String(error), error })

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function"

type ExecuteFn = (input: unknown, context: ToolExecuteContext & { readonly signal: AbortSignal }) => unknown

// `execute` may be a Promise tool's, which reads `context.signal`; it is aborted when the call is interrupted.
const invoke = (execute: ExecuteFn, input: unknown, context: ToolExecuteContext): Effect.Effect<unknown, ToolFailure> =>
  Effect.suspend(() => {
    const controller = new AbortController()
    return Effect.try({
      try: () => execute(input, { ...context, signal: controller.signal }),
      catch: toToolFailure,
    }).pipe(
      Effect.flatMap((output) => {
        if (Effect.isEffect(output)) return output as Effect.Effect<unknown, ToolFailure>
        if (isPromiseLike(output))
          return Effect.tryPromise({ try: () => Promise.resolve(output), catch: toToolFailure })
        return Effect.succeed(output)
      }),
      Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
    )
  })

/** Runtime options a tool declares on itself or through its options, whether or not its type names them. */
interface ToolRuntimeHints {
  readonly idempotent?: boolean
  readonly timeoutMs?: number
  readonly slowThresholdMs?: number
  readonly slowMs?: number
  readonly runtime?: {
    readonly idempotent?: boolean
    readonly timeoutMs?: number
    readonly slowThresholdMs?: number
  }
  readonly options?: {
    readonly idempotent?: boolean
    readonly timeoutMs?: number
    readonly slowThresholdMs?: number
    readonly codemode?: boolean | { readonly idempotent?: boolean }
  }
}

interface ToolPolicy {
  readonly idempotent: boolean
  readonly timeoutMs?: number
  readonly slowThresholdMs: number
}

const finiteMs = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback

const positiveMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined

const policyOf = (tool: AnyTool): ToolPolicy => {
  const hints = tool as AnyTool & ToolRuntimeHints
  const execute = hints.execute as ({ readonly idempotent?: boolean } & Record<PropertyKey, unknown>) | undefined
  const codemode = hints.options?.codemode
  return {
    idempotent:
      execute?.[IDEMPOTENT] === true ||
      execute?.idempotent === true ||
      hints.idempotent === true ||
      hints.runtime?.idempotent === true ||
      hints.options?.idempotent === true ||
      (typeof codemode === "object" && codemode !== null && codemode.idempotent === true),
    timeoutMs: positiveMs(hints.timeoutMs ?? hints.runtime?.timeoutMs ?? hints.options?.timeoutMs),
    slowThresholdMs: finiteMs(
      hints.slowThresholdMs ?? hints.slowMs ?? hints.runtime?.slowThresholdMs ?? hints.options?.slowThresholdMs,
      DEFAULT_SLOW_TOOL_THRESHOLD_MS,
    ),
  }
}

/**
 * Whether a failed attempt may succeed when repeated. An idempotent call can safely repeat anything its handler raises,
 * except an `AIError` that says it is not retryable; a timeout is always transient. Input decode failures happen
 * before execution and are never retried.
 */
const isTransient = (failure: ToolFailure) =>
  failure.metadata?.timedOut === true || !(failure.error instanceof AIError && !failure.error.isRetryable)

const executeWithPolicy = (
  tool: AnyTool,
  execute: ExecuteFn,
  input: unknown,
  context: ToolExecuteContext,
  policy: ToolPolicy,
  attempts: { count: number },
): Effect.Effect<unknown, ToolFailure> => {
  const timeoutMs = policy.timeoutMs
  const timed =
    timeoutMs === undefined
      ? invoke(execute, input, context)
      : invoke(execute, input, context).pipe(
          Effect.timeout(timeoutMs),
          Effect.catchTag("TimeoutError", (error) =>
            Effect.fail(
              new ToolFailure({
                message: `Tool "${tool.name}" timed out after ${timeoutMs}ms`,
                error,
                metadata: { timedOut: true, timeoutMs },
              }),
            ),
          ),
        )

  const once = Effect.suspend(() => {
    attempts.count += 1
    return timed
  })

  return withSlowWarning(
    policy.idempotent
      ? once.pipe(Effect.catchTag("Tool.Error", (failure) => (isTransient(failure) ? once : Effect.fail(failure))))
      : once,
    tool.name,
    policy.slowThresholdMs,
  )
}

const withSlowWarning = <A, E, R>(effect: Effect.Effect<A, E, R>, tool: string, thresholdMs: number) =>
  thresholdMs <= 0
    ? effect
    : Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        return yield* effect.pipe(
          Effect.onExit(() =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => {
                const elapsed = now - started
                if (elapsed <= thresholdMs) return Effect.void
                const durationMs = Math.round(elapsed)
                return Effect.logWarning(
                  `Tool "${tool}" took ${durationMs}ms, above the ${thresholdMs}ms slow-tool threshold`,
                  { tool, durationMs, thresholdMs },
                )
              }),
            ),
          ),
        )
      })

const decodeAndExecute = (tool: AnyTool, execute: ExecuteFn, call: ToolCallPart, attempts: { count: number }) => {
  const codecs = compiled(tool)
  const policy = policyOf(tool)
  return codecs.decode(call.input).pipe(
    Effect.mapError((error) => new ToolFailure({ message: `Invalid tool input: ${error.message}`, error })),
    Effect.flatMap((decoded) =>
      executeWithPolicy(
        tool,
        execute,
        decoded,
        {
          id: call.id,
          name: call.name,
          namespace: call.namespace,
        },
        policy,
        attempts,
      ).pipe(
        Effect.flatMap((value) =>
          codecs.encode(value).pipe(
            Effect.mapError(
              (error) =>
                new AIError({
                  reason: new AIError.InvalidOutput({
                    message: `Tool ${tool.name} returned a value that doesn't match its output schema: ${error.message}`,
                  }),
                }),
            ),
          ),
        ),
        Effect.map((encoded) =>
          codecs.legacyResult && isToolResultValue(encoded) ? encoded : project(tool, decoded, call.id, encoded),
        ),
      ),
    ),
  )
}

const failed = (
  call: ToolCallPart,
  tool: string,
  message: string,
  cause: unknown,
  attempts: number,
  timedOut = false,
): DispatchResult => result(call, { type: "error", value: message }, { tool, message, cause, attempts, timedOut })

const result = (call: ToolCallPart, value: ToolResultValueType, failure?: ToolFailureDetail): DispatchResult => ({
  result: value,
  events: [
    StreamEvent.toolResult({
      id: call.id,
      name: call.name,
      namespace: call.namespace,
      result: value,
      native: call.native,
    }),
  ],
  ...(failure === undefined ? {} : { failure }),
})

export const ToolRuntime = { dispatch } as const
