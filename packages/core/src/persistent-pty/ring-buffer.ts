/** Default bytes of recent terminal output a server retains for late readers and reconnects. */
export const DEFAULT_HISTORY_BYTES = 1024 * 1024

/** A counted marker for output that is no longer retained. */
export type Dropped = {
  /** Absolute stream offset of the first missing byte. */
  readonly offset: number
  readonly bytes: number
  /** Output chunks that contributed to the missing bytes. */
  readonly chunks: number
}

export type Replay = {
  readonly requestedOffset: number
  /** First offset still retained; `requestedOffset` when nothing was dropped. */
  readonly availableOffset: number
  readonly endOffset: number
  /** The reader asked for bytes that were dropped to keep the window bounded. */
  readonly truncated: boolean
  /** Counted marker for the missing prefix, when `truncated`. */
  readonly dropped: Dropped | undefined
  readonly data: Uint8Array
}

type Chunk = { start: number; data: Uint8Array }
type Span = { start: number; end: number; chunks: number }

// Drop spans only exist to count chunks in a replay, so an old daemon-lifetime of dropping can be coalesced.
const MAX_SPANS = 64

/**
 * A bounded, offset-addressed retention window for terminal output.
 *
 * Bytes are kept in arrival order and addressed by their absolute stream offset, so a reader that attaches late
 * (or reconnects after its session dropped) can ask for everything after the offset it last saw. When the window
 * is full the oldest bytes are dropped and counted: `replay` reports how many bytes and chunks are missing rather
 * than letting the window grow without bound. Recent output is never lost to an incoming chunk.
 */
export class OutputRingBuffer {
  readonly capacity: number
  #chunks: Chunk[] = []
  #available = 0
  #end = 0
  #droppedBytes = 0
  #droppedChunks = 0
  #spans: Span[] = []

  constructor(capacity = DEFAULT_HISTORY_BYTES) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new RangeError(`output history capacity must be a positive integer, got ${capacity}`)
    this.capacity = capacity
  }

  /** Absolute offset of the first retained byte, or of the end when nothing is retained. */
  get availableOffset() {
    return this.#available
  }

  /** Absolute offset just past the last retained byte. */
  get endOffset() {
    return this.#end
  }

  get size() {
    return this.#end - this.#available
  }

  get droppedBytes() {
    return this.#droppedBytes
  }

  get droppedChunks() {
    return this.#droppedChunks
  }

  /**
   * Appends output at its absolute offset. Overlapping bytes are ignored, a forward jump restarts the window (a
   * contiguous replay cannot express a hole), and overflow drops the oldest bytes. Returns the counted marker when
   * this push dropped anything.
   */
  push(start: number, data: Uint8Array): Dropped | undefined {
    if (!Number.isSafeInteger(start) || start < 0)
      throw new RangeError(`output offset must be a non-negative integer, got ${start}`)
    if (data.byteLength === 0) return undefined

    let droppedFrom: number | undefined
    let droppedBytes = 0
    let droppedChunks = 0
    const discard = (offset: number, bytes: number, chunks: number) => {
      if (bytes <= 0) return
      droppedFrom ??= offset
      droppedBytes += bytes
      droppedChunks += chunks
      this.#record(offset, bytes, chunks)
    }

    if (this.#chunks.length > 0 && start < this.#end) {
      // Already seen: keep only the bytes past the retained end.
      if (start + data.byteLength <= this.#end) return undefined
      data = data.subarray(this.#end - start)
      start = this.#end
    }
    if (this.#chunks.length > 0 && start > this.#end) {
      // Output we never saw sits between the window and this chunk, so the older window can only mislead a reader.
      discard(this.#available, this.#end - this.#available, this.#chunks.length)
      this.#chunks = []
      this.#available = start
    }
    if (this.#chunks.length === 0) this.#available = start

    this.#chunks.push({ start, data })
    this.#end = start + data.byteLength

    const excess = this.size - this.capacity
    if (excess > 0) {
      const available = this.#available
      let bytes = 0
      let chunks = 0
      while (this.size - bytes > this.capacity) {
        const first = this.#chunks[0]
        const remove = this.size - bytes - this.capacity
        if (first.data.byteLength <= remove) {
          this.#chunks.shift()
          bytes += first.data.byteLength
          chunks += 1
          continue
        }
        this.#chunks[0] = { start: first.start + remove, data: first.data.subarray(remove) }
        bytes += remove
        chunks += 1
        break
      }
      this.#available = available + bytes
      discard(available, bytes, chunks)
    }

    return droppedFrom === undefined
      ? undefined
      : { offset: droppedFrom, bytes: droppedBytes, chunks: droppedChunks }
  }

  /** Retained output from `from` (clamped to the window) to the end, with a marker for what was dropped. */
  replay(from = this.#available): Replay {
    const requested = Number.isSafeInteger(from) && from >= 0 ? from : 0
    const start = Math.min(Math.max(requested, this.#available), this.#end)
    const data = new Uint8Array(this.#end - start)
    let position = 0
    for (const chunk of this.#chunks) {
      if (chunk.start + chunk.data.byteLength <= start) continue
      const offset = Math.max(start, chunk.start) - chunk.start
      const piece = chunk.data.subarray(offset)
      data.set(piece, position)
      position += piece.byteLength
    }
    const truncated = requested < this.#available
    return {
      requestedOffset: requested,
      availableOffset: this.#available,
      endOffset: this.#end,
      truncated,
      dropped: truncated
        ? { offset: requested, bytes: this.#available - requested, chunks: this.#missingChunks(requested) }
        : undefined,
      data,
    }
  }

  /** Forgets every retained byte and drop count, as when its terminal is removed. */
  clear() {
    this.#chunks = []
    this.#available = 0
    this.#end = 0
    this.#droppedBytes = 0
    this.#droppedChunks = 0
    this.#spans = []
  }

  #record(offset: number, bytes: number, chunks: number) {
    this.#droppedBytes += bytes
    this.#droppedChunks += chunks
    const end = offset + bytes
    const last = this.#spans.at(-1)
    if (last && offset <= last.end) {
      last.end = Math.max(last.end, end)
      last.chunks += chunks
      return
    }
    this.#spans.push({ start: offset, end, chunks })
    if (this.#spans.length > MAX_SPANS) {
      const [first, second] = this.#spans.splice(0, 2)
      this.#spans.unshift({ start: first.start, end: second.end, chunks: first.chunks + second.chunks })
    }
  }

  #missingChunks(from: number) {
    let chunks = 0
    for (const span of this.#spans) {
      if (span.end <= from) continue
      chunks += span.chunks
    }
    return chunks
  }
}