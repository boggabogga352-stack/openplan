/**
 * Record/replay of tool interactions.
 *
 * A run happens twice: once live, once from a tape. `recorder()` wraps the side-effecting functions (`wrap(name, fn)`)
 * and appends `{ seq, name, input, output | error, ms }` for every call. `stop()` freezes the tape. `tape(records)`
 * replays it: each `call(name, input)` consumes the earliest unconsumed record whose name and canonical input match, so
 * object key order never matters. A miss raises `UnrecordedCall` with the nearest recorded call; a recorded throw
 * replays as `ReplayedError`. `assertExhausted()` proves the replay made every call the recording made.
 *
 * The tape is plain JSON (`serialize`/`parse`, versioned envelope). Secret-looking keys are redacted at record time, so
 * credentials never reach the tape — see `DEFAULT_REDACT_PATTERN`; pass `{ redact: false }` to keep them, or a predicate
 * to decide per key.
 *
 * The recorder is invisible to the code under test. A wrapped function returns exactly what it returned and throws
 * exactly what it threw (the same error instance); recording only observes. Promises are observed on settlement, and the
 * returned promise resolves or rejects with the original value.
 */
import { canonicalize, preview, similarity } from "./canonical.js"
import { TapeExhausted, TapeNotExhausted, UnrecordedCall, ReplayedError } from "./errors.js"
import { REDACTED, redact, redaction, type RedactionKey } from "./redact.js"
import type { RecordedCall, RecordedError } from "./types.js"

export { canonicalize, preview } from "./canonical.js"
export { parse, serialize, TAPE_FORMAT } from "./codec.js"
export {
  ReplayedError,
  TapeEncodingError,
  TapeExhausted,
  TapeFormatError,
  TapeNotExhausted,
  UnrecordedCall,
} from "./errors.js"
export { DEFAULT_REDACT_PATTERN, REDACTED, redaction, type RedactionKey } from "./redact.js"
export type { RecordedCall, RecordedError } from "./types.js"

export interface RecorderOptions {
  /** `true` (default) redacts keys matching `DEFAULT_REDACT_PATTERN`; `false` keeps them; a predicate decides per key. */
  readonly redact?: boolean | RedactionKey
  /** Clock used for `ms`. Defaults to `performance.now`. */
  readonly now?: () => number
  /** Keep the stack of recorded errors. Defaults to `true`. */
  readonly stack?: boolean
}

export interface Recorder {
  /**
   * Wraps `fn`, recording every call under `name`. The wrapper has the same arguments, return value, and throws as
   * `fn`. With no arguments the recorded input is `undefined`; with one it is that argument; with several it is the
   * argument array.
   */
  readonly wrap: <TArgs extends unknown[], TResult>(
    name: string,
    fn: (...args: TArgs) => TResult,
  ) => (...args: TArgs) => TResult
  /** Freezes the tape and returns it. Later calls through existing wrappers pass through without recording. */
  readonly stop: () => readonly RecordedCall[]
  /** A snapshot of the tape so far. */
  readonly entries: readonly RecordedCall[]
}

function isThenable(value: unknown): value is Promise<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function describeThrown(error: unknown, keepStack: boolean): RecordedError {
  if (error instanceof Error) {
    const recorded: { name: string; message: string; stack?: string } = {
      name: error.name.length > 0 ? error.name : "Error",
      message: error.message,
    }
    if (keepStack && typeof error.stack === "string") recorded.stack = error.stack
    return recorded
  }
  let message: string
  try {
    message = typeof error === "string" ? error : String(error)
  } catch {
    message = "unknown thrown value"
  }
  return { name: "Error", message }
}

/** Starts a recording session. */
export function recorder(options: RecorderOptions = {}): Recorder {
  const records: RecordedCall[] = []
  const clock = options.now ?? (() => performance.now())
  const rule = redaction(options.redact)
  const keepStack = options.stack ?? true
  let stopped = false

  const capture = (value: unknown): unknown => {
    try {
      return redact(value, rule)
    } catch {
      return REDACTED
    }
  }

  const record = (entry: { name: string; input: unknown; output?: unknown; error?: RecordedError; ms: number }) => {
    const seq = records.length + 1
    records.push(
      entry.error === undefined
        ? { seq, name: entry.name, input: entry.input, output: entry.output, ms: entry.ms }
        : { seq, name: entry.name, input: entry.input, error: entry.error, ms: entry.ms },
    )
  }

  const wrap = <TArgs extends unknown[], TResult>(
    name: string,
    fn: (...args: TArgs) => TResult,
  ): ((...args: TArgs) => TResult) => {
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("A recorded tool needs a non-empty name")
    }
    return (...args: TArgs): TResult => {
      if (stopped) return fn(...args)

      const input = args.length === 0 ? undefined : args.length === 1 ? args[0] : args.slice()
      const started = clock()
      const elapsed = () => Math.max(0, clock() - started)
      let result: TResult
      try {
        result = fn(...args)
      } catch (error) {
        record({ name, input: capture(input), error: describeThrown(error, keepStack), ms: elapsed() })
        throw error
      }
      if (isThenable(result)) {
        return result.then(
          (value) => {
            record({ name, input: capture(input), output: capture(value), ms: elapsed() })
            return value
          },
          (error: unknown) => {
            record({ name, input: capture(input), error: describeThrown(error, keepStack), ms: elapsed() })
            throw error
          },
        ) as unknown as TResult
      }
      record({ name, input: capture(input), output: capture(result), ms: elapsed() })
      return result
    }
  }

  return {
    wrap,
    stop: () => {
      stopped = true
      return records.slice()
    },
    get entries() {
      return records.slice()
    },
  }
}

export interface Tape {
  /** Replays a recorded call. Throws `ReplayedError` for a recorded throw, or `UnrecordedCall`/`TapeExhausted`. */
  readonly call: <T = unknown>(name: string, input?: unknown) => T
  /** Throws `TapeNotExhausted` unless every record has been consumed. */
  readonly assertExhausted: () => void
  /** The records this tape was built from, in `seq` order. */
  readonly records: readonly RecordedCall[]
  /** How many records have not been consumed yet. */
  readonly remaining: number
}

function nearest(
  records: readonly RecordedCall[],
  used: readonly boolean[],
  name: string,
  input: string,
): { record: RecordedCall; score: number } | undefined {
  const request = `${name}\u0000${input}`
  let best: { record: RecordedCall; score: number } | undefined
  for (let index = 0; index < records.length; index++) {
    if (used[index]) continue
    const record = records[index]!
    const score = similarity(`${record.name}\u0000${canonicalize(record.input)}`, request)
    if (best === undefined || score > best.score) best = { record, score }
  }
  return best
}

/** Builds a replay tape over recorded calls. Records are consumed at most once, in `seq` order. */
export function tape(records: readonly RecordedCall[]): Tape {
  const source = records.slice()
  const used = source.map(() => false)

  const pending = () => source.filter((_, index) => !used[index])

  const call = <T = unknown>(name: string, input?: unknown): T => {
    const target = canonicalize(input)
    for (let index = 0; index < source.length; index++) {
      if (used[index]) continue
      const record = source[index]!
      if (record.name !== name || canonicalize(record.input) !== target) continue
      used[index] = true
      if (record.error !== undefined) throw new ReplayedError(record.error)
      return record.output as T
    }
    if (source.every((_, index) => used[index])) throw new TapeExhausted(name, input, source.length)
    const closest = nearest(source, used, name, target)
    throw new UnrecordedCall(name, input, closest?.record, closest?.score ?? 0)
  }

  return {
    call,
    assertExhausted: () => {
      const left = pending()
      if (left.length > 0) throw new TapeNotExhausted(left)
    },
    records: source,
    get remaining() {
      return source.filter((_, index) => !used[index]).length
    },
  }
}

/** Renders a tape for a failure report, one call per line. */
export function describe(records: readonly RecordedCall[]): string {
  return records
    .map((record) => {
      const outcome = record.error === undefined ? preview(record.output) : `threw ${record.error.name}`
      return `#${record.seq} ${record.name}(${preview(record.input)}) -> ${outcome} in ${record.ms}ms`
    })
    .join("\n")
}