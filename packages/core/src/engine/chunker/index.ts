/**
 * Structure-aware splitting of text and code into retrieval chunks.
 *
 * The module answers one question — "how do I cut this document so a retrieved slice still reads like a unit?" —
 * and returns contiguous spans over the original string. Splitting always prefers the strongest available boundary:
 * markdown sections first, then blank lines, then lines, then sentences, then words, and only then a hard cut. In code
 * mode the top-level blank-line and `function` / `class` / `def` / `impl` / `fn` boundaries are preferred, and a fenced
 * block is never cut when it fits on its own.
 *
 * The invariants: `start`/`end` are offsets into the input (so `text.slice(start, end)` equals `chunk.text` and the
 * chunks tile the whole input), every chunk fits `maxChars` except one that is a single token longer than that, ids are
 * a stable FNV-1a hash of `index + text` so re-chunking the same input yields the same ids, and the result is sorted by
 * `start` with no gaps. Whitespace-only input yields no chunks. `overlapChars` repeats the tail of the previous chunk
 * aligned to a word start, bounded by both `overlapChars` and `maxChars`, so a chunk is never only overlap.
 *
 *     const chunks = chunk(markdown, { maxChars: 800, overlapChars: 120 })
 *     // [{ id: "1a2b3c4d", index: 0, start: 0, end: 742, text: "# Title\n...", heading: "# Title" }, ...]
 */

export type ChunkKind = "code" | "prose" | "markdown"

export interface ChunkOptions {
  /** Maximum characters per chunk. Defaults to 2000, must be at least 64. */
  readonly maxChars?: number
  /** Characters of the previous chunk repeated at the front of the next one. Defaults to 0, below `maxChars`. */
  readonly overlapChars?: number
  /** Override the detected document kind. */
  readonly kind?: ChunkKind
}

export interface Chunk {
  readonly id: string
  readonly index: number
  readonly start: number
  readonly end: number
  readonly text: string
  /** Nearest markdown heading at or before `start`, kept verbatim (`"## Install"`). Markdown mode only. */
  readonly heading?: string
}

export const DEFAULT_MAX_CHARS = 2000
export const MIN_MAX_CHARS = 64

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

const HEADING = /^#{1,6}(?:[ \t]+|$)/m
const FENCE = /^[ \t]*(?:```|~~~)/m
const DEFINITION = /^[ \t]*(?:(?:export|pub|async|static|default)\s+)*(?:function|class|def|impl|fn)(?:\s|\{|\()/m

type Level = "block" | "blank" | "line" | "sentence" | "word"

const LEVELS: Readonly<Record<ChunkKind, readonly Level[]>> = {
  markdown: ["blank", "line", "sentence", "word"],
  code: ["block", "blank", "line", "sentence", "word"],
  prose: ["blank", "sentence", "word"],
}

interface Span {
  start: number
  end: number
  section?: boolean
}

interface Line {
  start: number
  end: number
  text: string
}

/**
 * Stable 32-bit FNV-1a hash of `${index}:${text}`, rendered as eight lowercase hex digits. Deterministic across
 * processes and independent of chunking options, so ids survive re-chunking when the span content is unchanged.
 */
export function chunkId(text: string, index: number): string {
  const input = `${index}:${text}`
  let hash = FNV_OFFSET
  for (let position = 0; position < input.length; position++) {
    hash ^= input.charCodeAt(position)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** Splits `text` into contiguous, structure-aware chunks. See the module comment for the invariants. */
export function chunk(text: string, options: ChunkOptions = {}): readonly Chunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const overlapChars = options.overlapChars ?? 0
  if (!Number.isInteger(maxChars) || maxChars < MIN_MAX_CHARS) {
    throw new RangeError(`maxChars must be an integer of at least ${MIN_MAX_CHARS}`)
  }
  if (!Number.isInteger(overlapChars) || overlapChars < 0) {
    throw new RangeError("overlapChars must be a non-negative integer")
  }
  if (overlapChars >= maxChars) throw new RangeError("overlapChars must be smaller than maxChars")
  if (text.length === 0 || text.trim().length === 0) return []

  const kind = options.kind ?? detectKind(text)
  const lines = splitLines(text)
  const fences = findFences(lines)
  const protectedRanges = fences.filter((fence) => fence.end - fence.start <= maxChars)
  const headings = kind === "markdown" ? headingsOf(lines, fences) : []
  const headingStarts = headings.map((line) => line.start)

  const isInside = (offset: number, ranges: readonly Span[]): boolean =>
    ranges.some((range) => offset > range.start && offset < range.end)

  const blankBreaks: number[] = []
  for (let index = 1; index < lines.length; index++) {
    if (lines[index - 1]!.text.trim() === "") blankBreaks.push(lines[index]!.start)
  }
  const definitionBreaks = lines
    .filter((line) => DEFINITION.test(line.text))
    .map((line) => line.start)
    .filter((start) => !isInside(start, fences))
  const lineBreaks = lines.map((line) => line.start).slice(1)
  const blockBreaks = [...new Set([...blankBreaks, ...definitionBreaks])].sort((left, right) => left - right)

  const units: Span[] = []

  const within = (offsets: readonly number[], start: number, end: number): number[] =>
    offsets.filter((offset) => offset > start && offset < end && !isInside(offset, protectedRanges))

  const scan = (pattern: RegExp, start: number, end: number): number[] => {
    const result: number[] = []
    const slice = text.slice(start, end)
    pattern.lastIndex = 0
    for (let match = pattern.exec(slice); match; match = pattern.exec(slice)) {
      const at = start + match.index + match[0].length
      if (at > start && at < end && !isInside(at, protectedRanges)) result.push(at)
    }
    return result
  }

  const breaksAt = (level: Level, start: number, end: number): number[] => {
    switch (level) {
      case "block":
        return within(blockBreaks, start, end)
      case "blank":
        return within(blankBreaks, start, end)
      case "line":
        return within(lineBreaks, start, end)
      case "sentence":
        return scan(/[.!?]["')\]]*\s+/g, start, end)
      case "word":
        return scan(/\s+/g, start, end)
    }
  }

  const hardCut = (start: number, end: number): void => {
    let cursor = start
    while (cursor < end) {
      let next = Math.min(cursor + maxChars, end)
      if (next < end) {
        const blocked = protectedRanges.find((range) => range.start < next && next < range.end)
        if (blocked) next = blocked.start > cursor ? blocked.start : Math.min(blocked.end, end)
        if (next < end && !/\s/.test(text.slice(cursor, end))) {
          units.push({ start: cursor, end })
          return
        }
      }
      if (next <= cursor) next = Math.min(cursor + maxChars, end)
      units.push({ start: cursor, end: next })
      cursor = next
    }
  }

  const levels = LEVELS[kind]

  const splitRange = (start: number, end: number, depth: number): void => {
    if (end - start <= maxChars) {
      units.push({ start, end })
      return
    }
    let breaks: number[] = []
    let next = depth
    while (next < levels.length && breaks.length === 0) {
      breaks = breaksAt(levels[next]!, start, end)
      next++
    }
    if (breaks.length === 0) {
      hardCut(start, end)
      return
    }
    let cursor = start
    for (const boundary of breaks) {
      if (boundary > cursor) splitRange(cursor, boundary, next)
      cursor = boundary
    }
    if (cursor < end) splitRange(cursor, end, next)
  }

  const sections = sectionize(text, headingStarts)
  sections.forEach((section, index) => {
    const first = units.length
    splitRange(section.start, section.end, 0)
    if (index > 0 && units.length > first) units[first]!.section = true
  })

  const packed: Span[] = []
  let current: Span | undefined
  for (const unit of units) {
    if (current && (unit.end - current.start > maxChars || (unit.section === true && unit.start > current.start))) {
      packed.push(current)
      current = undefined
    }
    current = current ? { start: current.start, end: unit.end } : { start: unit.start, end: unit.end }
  }
  if (current) packed.push(current)

  const spans: Span[] = []
  for (let index = 0; index < packed.length; index++) {
    const base = packed[index]!
    let start = base.start
    if (index > 0 && overlapChars > 0) {
      const previous = packed[index - 1]!
      const floor = Math.max(base.start - overlapChars, previous.start, base.end - maxChars)
      let candidate = floor
      while (candidate < base.start && !/\s/.test(text.charAt(candidate - 1))) candidate++
      while (candidate < base.start && /\s/.test(text.charAt(candidate))) candidate++
      if (candidate < base.start) start = candidate
    }
    spans.push({ start, end: base.end })
  }

  const headingAt = (offset: number): string | undefined => {
    let found: string | undefined
    for (const heading of headings) {
      if (heading.start > offset) break
      found = heading.text.trim()
    }
    return found
  }

  return spans.map((span, index) => {
    const body = text.slice(span.start, span.end)
    const result: Chunk = { id: chunkId(body, index), index, start: span.start, end: span.end, text: body }
    const heading = kind === "markdown" ? headingAt(span.start) : undefined
    return heading === undefined ? result : { ...result, heading }
  })
}

function detectKind(text: string): ChunkKind {
  if (HEADING.test(text)) return "markdown"
  if (FENCE.test(text) || DEFINITION.test(text) || /=>\s*\{/.test(text)) return "code"
  return "prose"
}

function splitLines(text: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (;;) {
    const newline = text.indexOf("\n", start)
    const end = newline === -1 ? text.length : newline
    lines.push({ start, end, text: text.slice(start, end) })
    if (newline === -1) break
    start = newline + 1
  }
  return lines
}

function findFences(lines: readonly Line[]): Span[] {
  const fences: Span[] = []
  let open: Span | undefined
  for (const line of lines) {
    if (!FENCE.test(line.text)) continue
    if (open) {
      fences.push({ start: open.start, end: line.end })
      open = undefined
    } else {
      open = { start: line.start, end: line.end }
    }
  }
  if (open) fences.push({ start: open.start, end: lines[lines.length - 1]!.end })
  return fences
}

function headingsOf(lines: readonly Line[], fences: readonly Span[]): Line[] {
  const inside = (offset: number): boolean => fences.some((fence) => offset > fence.start && offset < fence.end)
  return lines.filter((line) => HEADING.test(line.text) && !inside(line.start))
}

function sectionize(text: string, headingStarts: readonly number[]): Span[] {
  if (headingStarts.length === 0) return [{ start: 0, end: text.length }]
  const cuts = headingStarts.filter((start) => start > 0 && start < text.length)
  const raw: Span[] = []
  let cursor = 0
  for (const cut of cuts) {
    raw.push({ start: cursor, end: cut })
    cursor = cut
  }
  raw.push({ start: cursor, end: text.length })

  const sections: Span[] = []
  let pending: Span | undefined
  for (const span of raw) {
    if (text.slice(span.start, span.end).trim() === "") {
      if (sections.length > 0) {
        sections[sections.length - 1] = { start: sections[sections.length - 1]!.start, end: span.end }
      } else {
        pending = pending ? { start: pending.start, end: span.end } : span
      }
      continue
    }
    sections.push(pending ? { start: pending.start, end: span.end } : span)
    pending = undefined
  }
  if (pending && sections.length > 0) {
    sections[sections.length - 1] = { start: sections[sections.length - 1]!.start, end: pending.end }
  }
  return sections
}
