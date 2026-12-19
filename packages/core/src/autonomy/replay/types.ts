/** A thrown value, flattened into the JSON-safe shape the tape stores. */
export interface RecordedError {
  readonly name: string
  readonly message: string
  readonly stack?: string
}

/**
 * One interaction on the tape.
 *
 * `seq` starts at 1 and is assigned in call order. Exactly one of `output` and `error` is meaningful: an entry with an
 * `error` replayed by `Tape.call` throws, every other entry returns `output`. A successful call that returned `undefined`
 * simply has no `output` key, which is why `output` is optional rather than nullable.
 */
export interface RecordedCall {
  readonly seq: number
  readonly name: string
  readonly input: unknown
  readonly output?: unknown
  readonly error?: RecordedError
  /** Wall time of the original call, as reported by the recorder's clock. Never negative. */
  readonly ms: number
}