import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { Cause, Data, Duration, Effect, Schema, Semaphore } from "effect"
import type { Handoff } from "@openplan/schema/persistent-pty"
import { DEFAULT_HISTORY_BYTES, OutputRingBuffer, type Replay } from "./ring-buffer.js"

const ProtocolVersion = 9
const MaxFrameBytes = 8 * 1024 * 1024

const Lifecycle = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running") }),
  Schema.Struct({
    status: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
])

const PtyInfo = Schema.Struct({
  title: Schema.String,
  user_title: Schema.NullOr(Schema.String),
  foreground_process: Schema.NullOr(Schema.String),
  cols: Schema.Number,
  rows: Schema.Number,
})

export const Metadata = Schema.Record(Schema.String, Schema.Unknown)
export type Metadata = typeof Metadata.Type

const PipeInfo = Schema.Struct({
  output_path: Schema.String,
  output_lines: Schema.Number,
  output_error: Schema.optional(Schema.NullOr(Schema.String)),
  metadata: Metadata,
})

export const ProcessInfo = Schema.Struct({
  id: Schema.Number,
  mode: Schema.Literals(["pty", "pipe"]),
  pid: Schema.NullOr(Schema.Number),
  command: Schema.Array(Schema.String),
  cwd: Schema.String,
  group_id: Schema.String,
  lifecycle: Lifecycle,
  output_head: Schema.Number,
  output_tail: Schema.Number,
  started_at: Schema.Number,
  exited_at: Schema.optional(Schema.NullOr(Schema.Number)),
  pty: Schema.optional(Schema.NullOr(PtyInfo)),
  pipe: Schema.optional(Schema.NullOr(PipeInfo)),
})
export type ProcessInfo = typeof ProcessInfo.Type

export type Signal = "SIGTERM" | "SIGINT" | "SIGKILL"

const Registration = Schema.Struct({
  instance_id: Schema.String,
  pid: Schema.Number,
  protocol: Schema.Number,
  socket: Schema.String,
  token: Schema.String,
  features: Schema.Array(Schema.String),
})
type Registration = typeof Registration.Type

export const WireResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pong"),
    instance_id: Schema.String,
    pid: Schema.Number,
    protocol: Schema.Number,
    features: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("created"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("processes"), processes: Schema.Array(ProcessInfo) }),
  Schema.Struct({ type: Schema.Literal("process"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({ type: Schema.Literal("owned") }),
  Schema.Struct({ type: Schema.Literal("handoff"), ticket: Schema.String, expires_at: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    process: ProcessInfo,
    text: Schema.String,
    checkpoint_base64: Schema.String,
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("rows"),
    process: ProcessInfo,
    lines: Schema.Array(Schema.String),
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("attached"),
    process: ProcessInfo,
    role: Schema.Literals(["controller", "observer"]),
    generation: Schema.Number,
    requested_offset: Schema.Number,
    available_offset: Schema.Number,
    end_offset: Schema.Number,
    truncated: Schema.Boolean,
    replay_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("resized"),
    cols: Schema.Number,
    rows: Schema.Number,
    generation: Schema.Number,
    checkpoint_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
    final_offset: Schema.Number,
    // Pipe processes only.
    output_lines: Schema.optional(Schema.Number),
    output_error: Schema.optional(Schema.NullOr(Schema.String)),
    exited_at: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("controller_changed"),
    attachment_id: Schema.NullOr(Schema.String),
    generation: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("title_changed"), title: Schema.String }),
  Schema.Struct({ type: Schema.Literal("foreground_process_changed"), process: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
])
export type WireResponse = typeof WireResponse.Type
export type Exited = Extract<WireResponse, { type: "exited" }>

export type Role = "controller" | "observer"

export type StreamEvent =
  | { readonly type: "output"; readonly start: number; readonly end: number; readonly data: Uint8Array }
  | {
      readonly type: "resized"
      readonly cols: number
      readonly rows: number
      readonly generation: number
      readonly checkpoint: Uint8Array
    }
  | { readonly type: "exited"; readonly exitCode?: number; readonly finalOffset: number }
  | {
      /** Bytes the daemon no longer retains could not be recovered, so the stream skips from `offset`. */
      readonly type: "output_gap"
      readonly offset: number
      readonly bytes: number
      readonly chunks: number
    }
  | { readonly type: "controller_changed"; readonly attachmentID?: string; readonly generation: number }
  | { readonly type: "title_changed"; readonly title: string }
  | { readonly type: "foreground_process_changed"; readonly process: string | null }

export type SubscribeInput = {
  readonly cursor: number
  readonly attachmentID: string
  readonly role: Role
  readonly takeover?: boolean
  readonly onEvent: (event: StreamEvent) => void
  readonly onEnd: () => void
}

export type DaemonAttachment = {
  readonly terminal: ProcessInfo
  readonly role: Role
  readonly generation: number
  readonly replay: {
    readonly requestedOffset: number
    readonly availableOffset: number
    readonly endOffset: number
    readonly truncated: boolean
    readonly data: Uint8Array
  }
  readonly activate: () => void
  readonly detach: () => void
}

/** How a live subscription ended: the process exited, the caller detached, or its connection dropped. */
type SubscriptionEnd = "exited" | "detached" | "closed"

type LiveSubscription = DaemonAttachment & { readonly ended: Promise<SubscriptionEnd> }

export type TransportOptions = {
  /** Recent output retained per terminal for a reader that attaches late or reconnects. */
  readonly historyBytes?: number
  /** Re-subscribing after a dropped daemon connection: how many times, and the backoff range in milliseconds. */
  readonly reconnect?: {
    readonly attempts?: number
    readonly delay?: number
    readonly maxDelay?: number
  }
}

/**
 * `connect`, `spawn`, `registration` and `protocol` mean the daemon could not be reached or started and the
 * request never ran. `response` means the request was sent but its reply was lost. `request` is the daemon's
 * own `error` reply.
 */
export class DaemonError extends Data.TaggedError("PersistentPty.DaemonError")<{
  readonly kind: "connect" | "response" | "registration" | "protocol" | "spawn" | "request"
  readonly message: string
  readonly pid?: number
}> {}

export interface DaemonTransport {
  readonly request: (value: object, start?: boolean) => Effect.Effect<WireResponse, DaemonError>
  readonly requestIfRunning: (value: object) => Effect.Effect<WireResponse | undefined, DaemonError>
  /** Waits on its own connection, with no timeout, until the pipe process exits. Never starts the daemon. */
  readonly wait: (id: number) => Effect.Effect<Exited, DaemonError>
  readonly shutdown: Effect.Effect<WireResponse | undefined, DaemonError>
  readonly handoff: Effect.Effect<Handoff | null, DaemonError>
  readonly subscribe: (id: number, input: SubscribeInput) => Effect.Effect<DaemonAttachment, DaemonError>
  /** Recent output this server retained for a terminal, from `from` on; undefined when nothing was recorded. */
  readonly history: (id: number, from?: number) => Replay | undefined
}

export const makeDaemonTransport = Effect.fn("PersistentPty.makeDaemonTransport")(function* (
  root: string,
  initialID: string,
  binary: () => Promise<string> = () => Promise.resolve(process.env.OPENPLAN_PTY_BIN || "openplan-pty"),
  inherited?: Handoff,
  options?: TransportOptions,
) {
  const startup = Semaphore.makeUnsafe(1)
  // Follow loops outlive a single attachment but end with the transport, so that a dropped connection can resume.
  const scope = yield* Effect.scope
  // Each daemon owns the runtime directory `<root>/<id>`.
  let id = initialID
  let registration: Registration | undefined
  let owner: Awaited<ReturnType<typeof openOwner>> | undefined
  let closed = false
  const historyBytes = options?.historyBytes ?? DEFAULT_HISTORY_BYTES
  // Recent output per terminal, shared by every subscription, so a late reader can replay what it missed.
  const history = new Map<number, OutputRingBuffer>()
  const tail = (terminalID: number) => {
    const existing = history.get(terminalID)
    if (existing) return existing
    const created = new OutputRingBuffer(historyBytes)
    history.set(terminalID, created)
    return created
  }
  // Set once a daemon we spawned turned out to speak another protocol.
  let incompatible: DaemonError | undefined
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true
      owner?.socket.destroy()
    }),
  )

  const claim = (current: Registration, ticket?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const connection = await openOwner(current, ticket, signal)
        if (closed || signal.aborted) {
          connection.socket.destroy()
          throw new Error("PTY owner scope is closed")
        }
        owner = connection
        registration = current
        connection.socket.once("close", () => {
          if (owner !== connection) return
          owner = undefined
          registration = undefined
        })
      },
      catch: (cause) => failure("connect", cause),
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () => Effect.fail(new DaemonError({ kind: "connect", message: "PTY ownership claim timed out" })),
      }),
    )

  const discover = Effect.fn("PersistentPty.daemon.discover")(function* (directory = path.join(root, id)) {
    const value = yield* Effect.tryPromise({
      try: () => readFile(path.join(directory, "service.json"), "utf8"),
      catch: (cause) => failure("connect", cause),
    })
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Registration))(value).pipe(
      Effect.mapError((cause) => failure("protocol", cause)),
    )
    if (decoded.protocol !== ProtocolVersion)
      return yield* Effect.fail(
        new DaemonError({
          kind: "protocol",
          message: `openplan-pty protocol mismatch: daemon=${decoded.protocol}, client=${ProtocolVersion}`,
          pid: decoded.pid,
        }),
      )
    const response = yield* oneShot(decoded, { op: "ping" })
    if (
      response.type !== "pong" ||
      response.instance_id !== decoded.instance_id ||
      response.pid !== decoded.pid ||
      response.protocol !== ProtocolVersion
    )
      return yield* Effect.fail(new DaemonError({ kind: "protocol", message: "openplan-pty registration mismatch" }))
    return decoded
  })

  const spawnDaemon = Effect.fn("PersistentPty.daemon.spawn")(function* () {
    const executable = yield* Effect.tryPromise({ try: binary, catch: (cause) => failure("spawn", cause) })
    const child = yield* Effect.tryPromise({
      try: () =>
        new Promise<ReturnType<typeof spawn>>((resolve, reject) => {
          const child = spawn(executable, ["daemon", "--runtime-dir", root, "--name", id], {
            detached: true,
            windowsHide: true,
            stdio: "ignore",
          })
          child.once("spawn", () => {
            child.unref()
            resolve(child)
          })
          child.once("error", reject)
        }),
      catch: (cause) => failure("spawn", cause),
    })
    return yield* Effect.gen(function* () {
      const deadline = Date.now() + 5_000
      let last: DaemonError | undefined
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        const found = yield* discover().pipe(
          Effect.map((value) => ({ value })),
          Effect.catch((error) => {
            // The binary we just started speaks another protocol: waiting longer cannot help.
            if (error.kind === "protocol" && error.pid !== undefined && error.pid === child.pid) {
              incompatible = error
              return Effect.fail(error)
            }
            last = error
            return Effect.succeed(undefined)
          }),
        )
        if (found) {
          yield* claim(found.value)
          return found.value
        }
        yield* Effect.sleep(50)
      }
      return yield* Effect.fail(
        last ?? new DaemonError({ kind: "connect", message: "openplan-pty did not become ready" }),
      )
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          child.kill("SIGTERM")
        }),
      ),
    )
  })

  // An unreachable daemon, or one left by another release, can still hold this directory's lock, so retry once in a
  // fresh directory. A binary that cannot be spawned, or that speaks another protocol, fails the same way again.
  const start = () =>
    spawnDaemon().pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.kind === "spawn" || error === incompatible) return yield* Effect.fail(error)
          yield* Effect.logWarning("Starting openplan-pty in a fresh runtime directory", { cause: error.message })
          abandon()
          return yield* spawnDaemon()
        }),
      ),
    )

  const abandon = () => {
    owner?.socket.destroy()
    owner = undefined
    registration = undefined
    id = crypto.randomUUID()
  }

  const connect = Effect.fn("PersistentPty.daemon.connect")(function* (shouldStart: boolean) {
    if (closed) return yield* Effect.fail(new DaemonError({ kind: "connect", message: "PTY owner scope is closed" }))
    if (registration) return registration
    return yield* startup.withPermit(
      Effect.gen(function* () {
        if (registration) return registration
        const found = yield* discover().pipe(
          Effect.catch((error) => {
            // Starting the same incompatible binary again would only fail again.
            if (shouldStart && error.kind === "connect") return incompatible ? Effect.fail(incompatible) : start()
            return Effect.fail(error)
          }),
        )
        if (!owner) yield* claim(found)
        registration = found
        return found
      }),
    )
  })

  // Runs against the live registration and forgets it when the daemon rejects it as stale.
  const withRegistration = <A>(shouldStart: boolean, run: (current: Registration) => Effect.Effect<A, DaemonError>) =>
    Effect.gen(function* () {
      const current = yield* connect(shouldStart)
      return yield* run(current).pipe(
        Effect.catch((error) => {
          if (error.kind === "registration" && registration === current) registration = undefined
          return Effect.fail(error)
        }),
      )
    })

  const attempt = (value: object, shouldStart: boolean) =>
    withRegistration(shouldStart, (current) => oneShot(current, value))

  const request = Effect.fnUntraced(function* (value: object, shouldStart = false) {
    const response = yield* attempt(value, shouldStart).pipe(
      Effect.catch((error) => {
        if (error.kind === "registration") return attempt(value, shouldStart)
        if (error.kind !== "connect") return Effect.fail(error)
        registration = undefined
        if (!shouldStart) return Effect.fail(error)
        return attempt(value, true)
      }),
    )
    // A terminated terminal is gone for good, so its retained output must not be replayed to the next reader.
    const target = value as { op?: unknown; id?: unknown }
    if (target.op === "terminate" && typeof target.id === "number") history.delete(target.id)
    return response
  })

  const requestIfRunning = (value: object) =>
    request(value).pipe(
      Effect.catch((error) => (error.kind === "connect" ? Effect.succeed(undefined) : Effect.fail(error))),
    )

  const wait = Effect.fn("PersistentPty.daemon.wait")(function* (processID: number) {
    const attempt = withRegistration(false, (current) =>
      Effect.tryPromise({
        try: (signal) => waitPromise(current, processID, signal),
        catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
      }),
    )
    return yield* attempt.pipe(Effect.catch((error) => (error.kind === "registration" ? attempt : Effect.fail(error))))
  })

  const shutdown = Effect.gen(function* () {
    const response = yield* requestIfRunning({ op: "shutdown" })
    registration = undefined
    history.clear()
    if (!response) return undefined
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const running = yield* discover().pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (!running) return response
      yield* Effect.sleep(50)
    }
    return yield* Effect.fail(new DaemonError({ kind: "connect", message: "openplan-pty did not stop" }))
  })

  const handoff = startup.withPermit(
    Effect.gen(function* () {
      const current = owner
      const registered = registration
      if (!current || !registered) return null
      const response = yield* Effect.tryPromise({
        try: (signal) => current.exchange({ op: "prepare_handoff" }, signal),
        catch: (cause) => failure("response", cause),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () =>
            Effect.fail(new DaemonError({ kind: "response", message: "PTY handoff preparation timed out" })),
        }),
      )
      if (response.type !== "handoff")
        return yield* Effect.fail(new DaemonError({ kind: "protocol", message: "Expected PTY handoff ticket" }))
      return {
        directory: path.join(root, id),
        instanceID: registered.instance_id,
        ticket: response.ticket,
        expiresAt: response.expires_at,
      }
    }),
  )

  const subscribe = Effect.fn("PersistentPty.daemon.subscribe")(function* (terminalID: number, input: SubscribeInput) {
    const retained = tail(terminalID)
    // Where the reader is: replayed bytes never repeat, even when the daemon resends an overlap.
    const cursor = { value: input.cursor }
    const state = { detached: false }

    const open = (from: number, retries = 1): Effect.Effect<LiveSubscription, DaemonError> =>
      withRegistration(false, (current) =>
        Effect.tryPromise({
          try: () => subscribePromise(current, terminalID, input, from, cursor, retained),
          catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
        }),
      ).pipe(
        Effect.catch((error) =>
          error.kind === "registration" && retries > 0 ? open(from, retries - 1) : Effect.fail(error),
        ),
      )

    const first = yield* open(input.cursor)
    cursor.value = Math.max(cursor.value, first.replay.endOffset)
    // Keep what the daemon replayed, so a later reader can start here even if the daemon cannot replay it again.
    retained.push(first.replay.availableOffset, first.replay.data)

    // The daemon may drop a connection while the terminal keeps running. Its offset-addressed replay lets this
    // subscription resume where the last one stopped instead of ending the caller's stream.
    const follow = Effect.gen(function* () {
      let live: LiveSubscription = first
      let attempt = 0
      while (true) {
        const reason = yield* Effect.promise(() => live.ended)
        if (state.detached) return
        if (reason !== "closed") {
          if (reason === "exited") input.onEnd()
          return
        }
        const limit = options?.reconnect?.attempts ?? 10
        const base = options?.reconnect?.delay ?? 50
        const maxDelay = options?.reconnect?.maxDelay ?? 2_000
        let next: LiveSubscription | undefined
        while (next === undefined && !state.detached) {
          if (attempt >= limit) {
            input.onEnd()
            return
          }
          yield* Effect.sleep(Math.min(base * 2 ** attempt, maxDelay))
          if (state.detached) return
          attempt++
          // A daemon that answers that the terminal is gone will answer the same way again.
          let permanent = false
          next = yield* open(cursor.value).pipe(
            Effect.catch((error) => {
              permanent = error.kind !== "connect" && error.kind !== "registration" && error.kind !== "response"
              return Effect.succeed(undefined)
            }),
          )
          if (permanent) {
            input.onEnd()
            return
          }
        }
        if (!next) return
        if (state.detached) {
          next.detach()
          return
        }
        attempt = 0
        replayMissed(input, cursor, retained, next.replay)
        live = next
        next.activate()
      }
    })

    yield* follow.pipe(Effect.forkIn(scope, { startImmediately: true }))

    const close = first.detach
    return {
      ...first,
      detach: () => {
        state.detached = true
        close()
      },
    }
  })

  // A replacement must own its inherited daemon before the server becomes ready. Terminals are
  // best-effort: any failure abandons the old daemon so the restart itself always succeeds.
  if (inherited) {
    let found: Registration | undefined
    yield* Effect.gen(function* () {
      if (inherited.expiresAt <= Date.now())
        return yield* Effect.fail(new DaemonError({ kind: "registration", message: "PTY restart handoff expired" }))
      id = path.basename(inherited.directory)
      found = yield* discover(inherited.directory)
      if (found.instance_id !== inherited.instanceID)
        return yield* Effect.fail(new DaemonError({ kind: "registration", message: "PTY restart daemon changed" }))
      yield* claim(found, inherited.ticket)
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
          yield* Effect.logWarning("Discarding PTY restart handoff; persistent terminals will start fresh", {
            cause: Cause.pretty(cause),
          })
          if (found) yield* oneShot(found, { op: "shutdown" }).pipe(Effect.ignore)
          abandon()
        }),
      ),
    )
  }

  return {
    request,
    requestIfRunning,
    wait,
    shutdown,
    handoff,
    subscribe,
    history: (terminalID: number, from?: number) => history.get(terminalID)?.replay(from),
  } satisfies DaemonTransport
})

async function openOwner(registration: Registration, ticket: string | undefined, signal: AbortSignal) {
  const socket = net.createConnection({ path: registration.socket })
  const frames = decoder(socket)
  const abort = () => socket.destroy()
  signal.addEventListener("abort", abort, { once: true })
  const exchange = async (request: object, signal: AbortSignal) => {
    if (signal.aborted) throw new Error("PTY ownership request interrupted")
    signal.addEventListener("abort", abort, { once: true })
    try {
      socket.write(encode({ token: registration.token, request }))
      const frame = await frames.next()
      if (frame.done) throw new Error("PTY daemon closed its ownership connection")
      const response = decode(frame.value)
      if (response.type === "error") throw new Error(response.message)
      return response
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
      socket.once("close", () => reject(new Error("PTY ownership connection closed")))
    })
    const response = await exchange({ op: "own", instance_id: registration.instance_id, ticket }, signal)
    if (response.type !== "owned") throw new Error("PTY daemon does not support server ownership")
    socket.unref()
    return { socket, exchange }
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

const oneShot = Effect.fnUntraced(function* (registration: Registration, request: object) {
  const payload = yield* Effect.try({
    try: () => encode({ token: registration.token, request }),
    catch: (cause) => failure("protocol", cause),
  })
  let dispatched = false
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: (signal) =>
        new Promise<net.Socket>((resolve, reject) => {
          const socket = net.createConnection({ path: registration.socket, signal })
          socket.once("connect", () => resolve(socket))
          socket.once("error", reject)
        }),
      catch: (cause) => failure("connect", cause),
    }),
    (socket) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            dispatched = true
            socket.write(payload)
          },
          catch: (cause) => failure("response", cause),
        })
        const first = yield* Effect.tryPromise({
          try: async (signal) => {
            const frames = decoder(socket)
            const abort = () => socket.destroy()
            signal.addEventListener("abort", abort, { once: true })
            try {
              const frame = await frames.next()
              if (frame.done) throw new Error("openplan-pty closed without response")
              return frame.value
            } finally {
              signal.removeEventListener("abort", abort)
            }
          },
          catch: (cause) => failure("response", cause),
        })
        const response = yield* Effect.try({
          try: () => decode(first),
          catch: (cause) => failure("response", cause),
        })
        if (response.type === "error") return yield* Effect.fail(responseError(response.message))
        return response
      }),
    (socket) => Effect.sync(() => socket.destroy()),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () =>
        Effect.fail(
          new DaemonError({
            kind: dispatched ? "response" : "connect",
            message: "openplan-pty request timed out",
          }),
        ),
    }),
  )
})

async function subscribePromise(
  registration: Registration,
  id: number,
  input: SubscribeInput,
  from: number,
  cursor: { value: number },
  retained: OutputRingBuffer,
): Promise<LiveSubscription> {
  const socket = net.createConnection(registration.socket)
  const frames = decoder(socket)
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
    })
    socket.write(
      encode({
        token: registration.token,
        request: {
          op: "subscribe",
          id,
          offset: from,
          attachment_id: input.attachmentID,
          role: input.role,
          takeover: input.takeover ?? false,
        },
      }),
    )
    const initial = await frames.next()
    if (initial.done) throw new Error("openplan-pty closed before attachment")
    const response = decode(initial.value)
    if (response.type === "error") throw responseError(response.message)
    if (response.type !== "attached") throw new Error(`unexpected openplan-pty response: ${response.type}`)
    let detached = false
    let activated = false
    let exited = false
    let ended = false
    let finish!: (reason: SubscriptionEnd) => void
    const settled = new Promise<SubscriptionEnd>((resolve) => {
      finish = (reason) => {
        if (ended) return
        ended = true
        resolve(reason)
      }
    })
    const pump = async () => {
      try {
        for await (const frame of frames) {
          if (frame[0] === 0) {
            if (frame.length < 17) throw new Error("invalid openplan-pty output frame")
            const start = Number(frame.readBigUInt64BE(1))
            const end = Number(frame.readBigUInt64BE(9))
            const data = frame.subarray(17)
            retained.push(start, data)
            // A replayed chunk may cover part of this one; the caller sees each byte once.
            if (end > cursor.value) {
              const offset = Math.max(start, cursor.value)
              input.onEvent({
                type: "output",
                start: offset,
                end,
                data: offset === start ? data : data.subarray(offset - start),
              })
              cursor.value = end
            }
            continue
          }
          const event = decode(frame)
          if (event.type === "resized")
            input.onEvent({
              type: "resized",
              cols: event.cols,
              rows: event.rows,
              generation: event.generation,
              checkpoint: Buffer.from(event.checkpoint_base64, "base64"),
            })
          if (event.type === "controller_changed")
            input.onEvent({
              type: "controller_changed",
              attachmentID: event.attachment_id ?? undefined,
              generation: event.generation,
            })
          if (event.type === "title_changed") input.onEvent({ type: "title_changed", title: event.title })
          if (event.type === "foreground_process_changed")
            input.onEvent({ type: "foreground_process_changed", process: event.process })
          if (event.type === "exited") {
            exited = true
            input.onEvent({
              type: "exited",
              exitCode: event.exit_code ?? undefined,
              finalOffset: event.final_offset,
            })
            return
          }
        }
      } finally {
        // The owner of the subscription decides whether a close ends the caller's stream or resumes it.
        finish(detached ? "detached" : exited ? "exited" : "closed")
      }
    }
    return {
      terminal: response.process,
      role: response.role,
      generation: response.generation,
      replay: {
        requestedOffset: response.requested_offset,
        availableOffset: response.available_offset,
        endOffset: response.end_offset,
        truncated: response.truncated,
        data: Buffer.from(response.replay_base64, "base64"),
      },
      activate() {
        if (activated || detached) return
        activated = true
        void pump().catch(() => finish("closed"))
      },
      detach() {
        if (detached) return
        detached = true
        socket.destroy()
        if (!activated) finish("detached")
      },
      ended: settled,
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

/**
 * Hands a reconnecting reader the bytes it missed: first what this server retained itself (the daemon may have
 * dropped them), then the daemon's own replay. Bytes that are gone from both are reported as one counted gap.
 */
function replayMissed(
  input: SubscribeInput,
  cursor: { value: number },
  retained: OutputRingBuffer,
  replay: DaemonAttachment["replay"],
) {
  // A daemon that no longer has the terminal starts its stream over; follow it rather than staying ahead forever.
  if (replay.endOffset < cursor.value) cursor.value = replay.availableOffset
  if (replay.truncated && cursor.value < replay.availableOffset) {
    const local = retained.replay(cursor.value)
    deliver(cursor, local.availableOffset, local.data, input)
    if (cursor.value < replay.availableOffset) {
      input.onEvent({
        type: "output_gap",
        offset: cursor.value,
        bytes: replay.availableOffset - cursor.value,
        chunks: local.dropped?.chunks ?? 0,
      })
      cursor.value = replay.availableOffset
    }
  }
  retained.push(replay.availableOffset, replay.data)
  deliver(cursor, replay.availableOffset, replay.data, input)
  cursor.value = Math.max(cursor.value, replay.endOffset)
}

function deliver(
  cursor: { value: number },
  start: number,
  data: Uint8Array,
  input: SubscribeInput,
) {
  const end = start + data.byteLength
  if (end <= cursor.value) return
  const offset = Math.max(start, cursor.value)
  input.onEvent({
    type: "output",
    start: offset,
    end,
    data: offset === start ? data : data.subarray(offset - start),
  })
  cursor.value = end
}

async function waitPromise(registration: Registration, id: number, signal: AbortSignal): Promise<Exited> {
  const socket = net.createConnection({ path: registration.socket })
  const abort = () => socket.destroy()
  signal.addEventListener("abort", abort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
    })
    socket.write(encode({ token: registration.token, request: { op: "wait", id } }))
    const frame = await decoder(socket).next()
    // The connection was open, so a missing reply means the daemon went away while the process ran.
    if (frame.done) throw failure("connect", "openplan-pty closed before the process exited")
    const response = decode(frame.value)
    if (response.type === "error") throw responseError(response.message)
    if (response.type !== "exited") throw failure("response", `unexpected openplan-pty response: ${response.type}`)
    return response
  } finally {
    signal.removeEventListener("abort", abort)
    socket.destroy()
  }
}

function encode(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value))
  if (payload.length > MaxFrameBytes) throw new Error("openplan-pty frame too large")
  const output = Buffer.allocUnsafe(payload.length + 4)
  output.writeUInt32BE(payload.length)
  payload.copy(output, 4)
  return output
}

async function* decoder(socket: net.Socket) {
  let pending = Buffer.alloc(0)
  for await (const value of socket) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0)
      if (length > MaxFrameBytes) throw new Error("openplan-pty frame too large")
      if (pending.length < length + 4) break
      yield pending.subarray(4, length + 4)
      pending = pending.subarray(length + 4)
    }
  }
  if (pending.length !== 0) throw new Error("openplan-pty truncated frame")
}

const decodeWireResponse = Schema.decodeUnknownSync(Schema.fromJsonString(WireResponse))

function decode(payload: Uint8Array) {
  return decodeWireResponse(Buffer.from(payload).toString("utf8"))
}

function responseError(message: string) {
  return new DaemonError({ kind: message === "authentication failed" ? "registration" : "request", message })
}

function failure(kind: DaemonError["kind"], cause: unknown) {
  return new DaemonError({ kind, message: cause instanceof Error ? cause.message : String(cause) })
}
