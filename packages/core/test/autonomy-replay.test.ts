import { describe, expect, test } from "bun:test"
import {
  parse,
  recorder,
  serialize,
  tape,
  ReplayedError,
  TapeEncodingError,
  TapeExhausted,
  TapeFormatError,
  TapeNotExhausted,
  UnrecordedCall,
  TAPE_FORMAT,
  REDACTED,
  type RecordedCall,
} from "@openplan/core/autonomy/replay/index"

function catchError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("Expected the call to throw")
}

function miss(run: () => unknown): UnrecordedCall {
  const error = catchError(run)
  if (error instanceof UnrecordedCall) return error
  throw error
}

function notExhausted(run: () => unknown): TapeNotExhausted {
  const error = catchError(run)
  if (error instanceof TapeNotExhausted) return error
  throw error
}

function exhausted(run: () => unknown): TapeExhausted {
  const error = catchError(run)
  if (error instanceof TapeExhausted) return error
  throw error
}

function formatError(run: () => unknown): TapeFormatError {
  const error = catchError(run)
  if (error instanceof TapeFormatError) return error
  throw error
}

describe("Autonomy replay recorder", () => {
  test("records calls in order and replays identical outputs", () => {
    let executed = 0
    const session = recorder()
    const add = session.wrap("add", (a: number, b: number) => {
      executed++
      return a + b
    })
    const lookup = session.wrap("lookup", (input: { id: string }) => ({ ok: true, id: input.id }))

    expect(add(2, 3)).toBe(5)
    expect(lookup({ id: "a" })).toEqual({ ok: true, id: "a" })
    const records = session.stop()

    expect(records.map((record) => [record.seq, record.name])).toEqual([
      [1, "add"],
      [2, "lookup"],
    ])
    expect(records[0].input).toEqual([2, 3])
    expect(typeof records[0].ms).toBe("number")

    const replay = tape(records)
    expect(replay.call("lookup", { id: "a" })).toEqual({ ok: true, id: "a" })
    expect(replay.call("add", [2, 3])).toBe(5)
    replay.assertExhausted()
    expect(executed).toBe(1)
  })

  test("matches input by canonical form, independent of key order", () => {
    const session = recorder()
    const inspect = session.wrap("inspect", (input: { alpha: number; beta: number }) => input.alpha + input.beta)
    expect(inspect({ alpha: 1, beta: 2 })).toBe(3)
    const replay = tape(session.stop())

    expect(replay.call("inspect", { beta: 2, alpha: 1 })).toBe(3)
    replay.assertExhausted()
  })

  test("records settled promises without changing their value", async () => {
    const session = recorder()
    const fetch = session.wrap("fetch", async (id: string) => ({ id }))
    await expect(fetch("x")).resolves.toEqual({ id: "x" })
    const replay = tape(session.stop())

    expect(replay.call("fetch", "x")).toEqual({ id: "x" })
    replay.assertExhausted()
  })

  test("a mismatched input reports UnrecordedCall with the nearest recorded call", () => {
    const session = recorder()
    const double = session.wrap("double", (n: number) => n * 2)
    double(2)
    double(40)
    const replay = tape(session.stop())

    const error = miss(() => replay.call("double", 3))

    expect(error.tool).toBe("double")
    expect(error.input).toBe(3)
    expect(error.closest?.seq).toBe(1)
    expect(error.message).toContain('No recorded call matches "double"(3).')
    expect(error.message).toContain('Closest recorded call is #1 "double"(2)')
    expect(replay.remaining).toBe(2)
  })

  test("errors replay as errors, carrying the recorded name and message", () => {
    const session = recorder()
    const boom = new TypeError("boom")
    const fail = session.wrap("fail", (): never => {
      throw boom
    })

    expect(catchError(() => fail())).toBe(boom)
    const records = session.stop()
    expect(records[0].error?.name).toBe("TypeError")
    expect(records[0].output).toBeUndefined()

    const replay = tape(records)
    const error = catchError(() => replay.call("fail"))

    expect(error).toBeInstanceOf(ReplayedError)
    expect((error as Error).name).toBe("TypeError")
    expect((error as Error).message).toBe("boom")
    expect((error as ReplayedError).recorded.stack).toContain("TypeError")
    replay.assertExhausted()
  })

  test("redacts secret-looking keys at record time and round-trips them", () => {
    const session = recorder()
    const login = session.wrap(
      "login",
      (input: { user: string; password: string; nested: { apiToken: string; ok: boolean } }) => ({
        token: "session-abc",
        user: input.user,
        nested: input.nested,
      }),
    )
    login({ user: "ada", password: "hunter2", nested: { apiToken: "t0k", ok: true } })
    const records = session.stop()

    expect(records[0].input).toEqual({
      user: "ada",
      password: REDACTED,
      nested: { apiToken: REDACTED, ok: true },
    })
    expect(records[0].output).toEqual({
      token: REDACTED,
      user: "ada",
      nested: { apiToken: REDACTED, ok: true },
    })
    expect(JSON.stringify(records)).not.toContain("hunter2")

    const roundTripped = parse(serialize(records))
    expect(roundTripped).toEqual(records)

    const replay = tape(roundTripped)
    expect(
      replay.call("login", { user: "ada", password: REDACTED, nested: { apiToken: REDACTED, ok: true } }),
    ).toEqual({ token: REDACTED, user: "ada", nested: { apiToken: REDACTED, ok: true } })
    replay.assertExhausted()
  })

  test("redaction can be disabled or narrowed with a predicate", () => {
    const open = recorder({ redact: false })
    open.wrap("send", (input: { apiKey: string }) => input.apiKey)({ apiKey: "sk-live" })
    expect(open.stop()[0].output).toBe("sk-live")

    const narrow = recorder({ redact: (key) => key === "password" })
    narrow.wrap("send", (input: { apiKey: string; password: string }) => input)({
      apiKey: "sk-live",
      password: "hunter2",
    })
    expect(narrow.stop()[0].input).toEqual({ apiKey: "sk-live", password: REDACTED })
  })

  test("reports a partially and a fully consumed tape", () => {
    const session = recorder()
    session.wrap("a", () => 1)()
    session.wrap("b", () => 2)()
    const replay = tape(session.stop())

    expect(replay.call("a")).toBe(1)
    const pending = notExhausted(() => replay.assertExhausted())
    expect(pending.remaining.map((record) => record.name)).toEqual(["b"])
    expect(pending.message).toContain('#2 "b"')

    expect(replay.call("b")).toBe(2)
    replay.assertExhausted()

    const empty = exhausted(() => replay.call("a"))
    expect(empty.consumed).toBe(2)
    expect(empty.message).toContain("Replay tape exhausted")
    expect(replay.remaining).toBe(0)
  })

  test("a wrapped function keeps its return and throw semantics, including after stop", () => {
    const session = recorder()
    const boom = new Error("nope")
    const fn = session.wrap("f", (n: number) => {
      if (n < 0) throw boom
      return n * 2
    })

    expect(fn(2)).toBe(4)
    expect(catchError(() => fn(-1))).toBe(boom)

    const records = session.stop()
    expect(records.map((record) => record.seq)).toEqual([1, 2])
    expect(records[1].error?.message).toBe("nope")

    const after = session.wrap("g", () => 7)
    expect(after()).toBe(7)
    expect(session.stop()).toEqual(records)
    expect(session.entries).toEqual(records)
  })

  test("a failed call on a tape with records left is still UnrecordedCall", () => {
    const session = recorder()
    session.wrap("one", () => 1)()
    const replay = tape(session.stop())

    const error = miss(() => replay.call("two", { id: 2 }))
    expect(error.closest?.seq).toBe(1)
    expect(error.message).toContain('Closest recorded call is #1 "one"')
  })

  test("the empty-input call is distinct from an explicit null argument", () => {
    const session = recorder()
    session.wrap("zero", () => "zero")()
    session.wrap("nil", (_value: null) => "nil")(null)
    const replay = tape(session.stop())

    expect(replay.call("zero")).toBe("zero")
    expect(replay.call("nil", null)).toBe("nil")
    replay.assertExhausted()
  })
})

describe("Autonomy replay codec", () => {
  function sample(): readonly RecordedCall[] {
    const session = recorder({ now: () => 4 })
    session.wrap("add", (a: number, b: number) => a + b)(1, 2)
    catchError(() =>
      session.wrap("fail", (): never => {
        throw new RangeError("out of range")
      })(),
    )
    return session.stop()
  }

  test("serializes the versioned envelope and round-trips error records", () => {
    const records = sample()
    const decoded = JSON.parse(serialize(records)) as { openplan: string; records: Record<string, unknown>[] }

    expect(decoded.openplan).toBe(TAPE_FORMAT)
    expect(Object.keys(decoded.records[0])).toEqual(["seq", "name", "input", "output", "ms"])
    expect(Object.keys(decoded.records[1])).toEqual(["seq", "name", "error", "ms"])
    expect(parse(serialize(records))).toEqual(records)
  })

  test("rejects malformed tapes with the JSON path of the defect", () => {
    expect(formatError(() => parse("{")).path).toBe("$")
    expect(formatError(() => parse("[]")).path).toBe("$")
    expect(formatError(() => parse(JSON.stringify({ openplan: "v9", records: [] }))).path).toBe("$.openplan")
    expect(formatError(() => parse(JSON.stringify({ openplan: TAPE_FORMAT, records: {} }))).path).toBe("$.records")
    expect(formatError(() => parse(JSON.stringify({ openplan: TAPE_FORMAT, records: [{}] }))).path).toBe(
      "$.records[0].seq",
    )
    expect(
      formatError(() =>
        parse(
          JSON.stringify({
            openplan: TAPE_FORMAT,
            records: [{ seq: 1, name: "a", output: 1, error: { name: "E", message: "x" }, ms: 0 }],
          }),
        ),
      ).path,
    ).toBe("$.records[0]")
    expect(
      formatError(() =>
        parse(JSON.stringify({ openplan: TAPE_FORMAT, records: [{ seq: 1, name: "a", extra: true, ms: 0 }] })),
      ).path,
    ).toBe("$.records[0].extra")
    expect(
      formatError(() =>
        parse(
          JSON.stringify({
            openplan: TAPE_FORMAT,
            records: [
              { seq: 2, name: "a", ms: 0 },
              { seq: 1, name: "b", ms: 0 },
            ],
          }),
        ),
      ).path,
    ).toBe("$.records[1].seq")
  })

  test("refuses to serialize values JSON cannot represent", () => {
    const session = recorder()
    session.wrap("big", () => 1n)()
    const error = catchError(() => serialize(session.stop()))
    expect(error).toBeInstanceOf(TapeEncodingError)
    expect((error as TapeEncodingError).path).toBe("$.records[0].output")
  })
})