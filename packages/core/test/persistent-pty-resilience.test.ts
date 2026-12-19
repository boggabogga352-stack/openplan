import { describe, expect } from "bun:test"
import net from "node:net"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Effect } from "effect"
import { makeDaemonTransport, type StreamEvent } from "../src/persistent-pty/daemon"
import { OutputRingBuffer } from "../src/persistent-pty/ring-buffer"
import { frame, listen, pong, temporaryDirectory, terminal, writeRegistration } from "./fixture/persistent-pty-daemon"
import { it } from "./lib/effect"

const text = (data: Uint8Array) => Buffer.from(data).toString("utf8")

const outputs = (events: readonly StreamEvent[]) => events.flatMap((event) => (event.type === "output" ? [event] : []))

// The daemon's binary output frame: one byte of tag, two absolute offsets, then the chunk.
function outputFrame(start: number, end: number, value: string) {
  const data = Buffer.from(value)
  const payload = Buffer.alloc(17 + data.byteLength)
  payload[0] = 0
  payload.writeBigUInt64BE(BigInt(start), 1)
  payload.writeBigUInt64BE(BigInt(end), 9)
  data.copy(payload, 17)
  const output = Buffer.allocUnsafe(payload.byteLength + 4)
  output.writeUInt32BE(payload.byteLength, 0)
  payload.copy(output, 4)
  return output
}

const attached = (offset: number, availableOffset: number, endOffset: number, replay = "", truncated = false) => ({
  type: "attached",
  process: terminal(1),
  role: "observer",
  generation: 1,
  requested_offset: offset,
  available_offset: availableOffset,
  end_offset: endOffset,
  truncated,
  replay_base64: Buffer.from(replay).toString("base64"),
})

describe("persistent PTY output retention", () => {
  it.effect("replays recent output to a reader that attaches late", () =>
    Effect.gen(function* () {
      const buffer = new OutputRingBuffer(64)
      buffer.push(0, Buffer.from("hello "))
      buffer.push(6, Buffer.from("world"))

      const all = buffer.replay(0)
      expect(all).toMatchObject({
        requestedOffset: 0,
        availableOffset: 0,
        endOffset: 11,
        truncated: false,
        dropped: undefined,
      })
      expect(text(all.data)).toBe("hello world")
      // A reader that already saw the first chunk gets only what follows it.
      expect(text(buffer.replay(6).data)).toBe("world")
    }),
  )

  it.effect("drops the oldest output when the window is full and reports the count", () =>
    Effect.gen(function* () {
      const buffer = new OutputRingBuffer(8)
      expect(buffer.push(0, Buffer.from("abcdef"))).toBeUndefined()
      expect(buffer.push(6, Buffer.from("ghij"))).toEqual({ offset: 0, bytes: 2, chunks: 1 })
      expect(buffer.availableOffset).toBe(2)
      expect(buffer.endOffset).toBe(10)
      expect(buffer.size).toBe(8)
      expect(buffer.droppedBytes).toBe(2)

      const late = buffer.replay(0)
      expect(late.truncated).toBe(true)
      expect(late.dropped).toEqual({ offset: 0, bytes: 2, chunks: 1 })
      expect(text(late.data)).toBe("cdefghij")
      // A reader already inside the window loses nothing.
      expect(buffer.replay(2).truncated).toBe(false)

      // Continued output keeps the window bounded rather than growing it.
      buffer.push(10, Buffer.from("kl"))
      expect(buffer.size).toBe(8)
      expect(buffer.availableOffset).toBe(4)
      expect(buffer.droppedBytes).toBe(4)

      // A single chunk larger than the window keeps its newest bytes.
      const newest = new OutputRingBuffer(4)
      newest.push(0, Buffer.from("abcdefgh"))
      expect(newest.availableOffset).toBe(4)
      expect(text(newest.replay(0).data)).toBe("efgh")
    }),
  )
})

describe("persistent PTY reconnect", () => {
  it.live("reconnects a dropped session and replays the missed bytes once", () =>
    Effect.gen(function* () {
      const { root, directory } = yield* temporaryRuntime()
      const socketPath = path.join(directory, "daemon.sock")
      const sockets: net.Socket[] = []
      const requested: number[] = []
      yield* listen(socketPath, (socket, request) => {
        if (request.op === "ping") return pong
        if (request.op !== "subscribe") return { type: "error", message: `unsupported ${String(request.op)}` }
        const offset = Number(request.offset)
        requested.push(offset)
        sockets.push(socket)
        return offset === 0 ? attached(0, 0, 0) : attached(offset, offset, 7, " two")
      })
      yield* Effect.promise(() => writeRegistration(directory, socketPath))
      const daemon = yield* makeDaemonTransport(root, "daemon", undefined, undefined, {
        reconnect: { attempts: 5, delay: 5 },
      })
      const events: StreamEvent[] = []
      let ends = 0
      const attachment = yield* daemon.subscribe(1, {
        cursor: 0,
        attachmentID: "attachment",
        role: "observer",
        onEvent: (event) => events.push(event),
        onEnd: () => ends++,
      })
      expect(attachment.replay.endOffset).toBe(0)
      attachment.activate()

      yield* poll(() => sockets.length === 1)
      sockets[0].write(outputFrame(0, 3, "one"))
      // The connection drops while the terminal keeps running.
      sockets[0].end()

      yield* poll(() => sockets.length === 2 && requested[1] === 3)
      sockets[1].write(outputFrame(7, 13, " three"))
      sockets[1].end(frame({ type: "exited", exit_code: 0, final_offset: 13, exited_at: Date.now() }))

      yield* poll(() => ends === 1)
      expect(requested).toEqual([0, 3])
      expect(outputs(events).map((event) => [event.start, text(event.data)])).toEqual([
        [0, "one"],
        [3, " two"],
        [7, " three"],
      ])
      expect(events.some((event) => event.type === "output_gap")).toBe(false)
      expect(events.filter((event) => event.type === "exited").map((event) => event.finalOffset)).toEqual([13])

      // The bytes seen across both sessions stay replayable for the next reader.
      yield* poll(() => (daemon.history(1)?.endOffset ?? 0) === 13)
      expect(text(daemon.history(1, 0)!.data)).toBe("one two three")
    }),
  )

  it.live("reports a counted gap when neither side retained the missed bytes", () =>
    Effect.gen(function* () {
      const { root, directory } = yield* temporaryRuntime()
      const socketPath = path.join(directory, "daemon.sock")
      const sockets: net.Socket[] = []
      yield* listen(socketPath, (socket, request) => {
        if (request.op === "ping") return pong
        if (request.op !== "subscribe") return { type: "error", message: `unsupported ${String(request.op)}` }
        sockets.push(socket)
        // The first subscribe has nothing to replay; the resumed one only keeps bytes from 4 on.
        return Number(request.offset) === 0 ? attached(0, 0, 0) : attached(3, 4, 7, "wo", true)
      })
      yield* Effect.promise(() => writeRegistration(directory, socketPath))
      // Retain only the first chunk, so the byte the daemon dropped is gone from both windows.
      const daemon = yield* makeDaemonTransport(root, "daemon", undefined, undefined, {
        historyBytes: 3,
        reconnect: { attempts: 5, delay: 5 },
      })
      const events: StreamEvent[] = []
      let ends = 0
      const attachment = yield* daemon.subscribe(1, {
        cursor: 0,
        attachmentID: "attachment",
        role: "observer",
        onEvent: (event) => events.push(event),
        onEnd: () => ends++,
      })
      attachment.activate()

      yield* poll(() => sockets.length === 1)
      sockets[0].write(outputFrame(0, 3, "one"))
      sockets[0].end()

      yield* poll(() => sockets.length === 2)
      sockets[1].end(frame({ type: "exited", exit_code: 0, final_offset: 7, exited_at: Date.now() }))
      yield* poll(() => ends === 1)

      expect(events.filter((event) => event.type === "output_gap")).toEqual([
        { type: "output_gap", offset: 3, bytes: 1, chunks: 0 },
      ])
      expect(outputs(events).map((event) => [event.start, text(event.data)])).toEqual([
        [0, "one"],
        [4, "wo"],
      ])
    }),
  )

  it.live("keeps a normal session unchanged", () =>
    Effect.gen(function* () {
      const { root, directory } = yield* temporaryRuntime()
      const socketPath = path.join(directory, "daemon.sock")
      const sockets: net.Socket[] = []
      yield* listen(socketPath, (socket, request) => {
        if (request.op === "ping") return pong
        if (request.op !== "subscribe") return { type: "error", message: `unsupported ${String(request.op)}` }
        sockets.push(socket)
        return attached(0, 0, 3, "abc")
      })
      yield* Effect.promise(() => writeRegistration(directory, socketPath))
      const daemon = yield* makeDaemonTransport(root, "daemon")
      const events: StreamEvent[] = []
      let ends = 0
      const attachment = yield* daemon.subscribe(1, {
        cursor: 0,
        attachmentID: "attachment",
        role: "observer",
        onEvent: (event) => events.push(event),
        onEnd: () => ends++,
      })
      expect(attachment.role).toBe("observer")
      expect(attachment.replay.truncated).toBe(false)
      expect(text(attachment.replay.data)).toBe("abc")

      attachment.activate()
      yield* poll(() => sockets.length === 1)
      sockets[0].write(outputFrame(3, 6, "def"))
      sockets[0].end(frame({ type: "exited", exit_code: 0, final_offset: 6, exited_at: Date.now() }))

      yield* poll(() => ends === 1)
      expect(outputs(events).map((event) => [event.start, text(event.data)])).toEqual([[3, "def"]])
      expect(events.filter((event) => event.type === "exited").map((event) => event.finalOffset)).toEqual([6])
      // Nothing was dropped and no reconnect happened.
      expect(events.some((event) => event.type === "output_gap")).toBe(false)
      attachment.detach()
      expect(ends).toBe(1)
      expect(text(daemon.history(1, 0)!.data)).toBe("abcdef")
    }),
  )
})

function poll(ready: () => boolean) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 200 && !ready(); attempt++) yield* Effect.sleep(10)
    expect(ready()).toBeTrue()
  })
}

function temporaryRuntime() {
  return Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const directory = path.join(root, "daemon")
    yield* Effect.promise(() => mkdir(directory))
    return { root, directory }
  })
}