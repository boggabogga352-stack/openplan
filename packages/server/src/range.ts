export * as ByteRange from "./range"

/** An inclusive `bytes=` range of a `size`-byte body. */
export type Range = { readonly start: number; readonly end: number }

/**
 * `none` is a header we serve nothing from (absent, malformed, unknown unit, or too many specs), `unsatisfiable` a
 * well-formed set that misses the body entirely, and `ranges` the satisfiable specs in request order.
 */
export type Parsed =
  | { readonly type: "none" }
  | { readonly type: "unsatisfiable" }
  | { readonly type: "ranges"; readonly ranges: ReadonlyArray<Range> }

/** Above this many specs we ignore the header: a multipart answer would cost more than the whole body. */
export const MAX_RANGES = 100

/**
 * A single `bytes=` range of a `size`-byte body, inclusive. Undefined serves the whole body, which is what a
 * multi-range header gets here too: a caller reading `{ start, end }` cannot render `multipart/byteranges`.
 */
export function parse(header: string | undefined, size: number) {
  const specs = specsOf(header)
  if (specs === undefined || specs.length !== 1) return undefined
  return resolve(specs[0], size) ?? "unsatisfiable"
}

/** Every satisfiable range of a `bytes=` header, so a caller can answer with `multipart/byteranges`. */
export function parseRanges(header: string | undefined, size: number): Parsed {
  const specs = specsOf(header)
  if (specs === undefined) return { type: "none" }
  const ranges = specs.flatMap((spec) => {
    const range = resolve(spec, size)
    return range === undefined ? [] : [range]
  })
  if (ranges.length === 0) return { type: "unsatisfiable" }
  return { type: "ranges", ranges }
}

/** A `206`'s `Content-Range`, for one range of the representation. */
export function contentRange(range: Range, size: number) {
  return `bytes ${range.start}-${range.end}/${size}`
}

/** A `416`'s `Content-Range`, which reports the size but no range. */
export function unsatisfiedContentRange(size: number) {
  return `bytes */${size}`
}

export const BOUNDARY_PREFIX = "openplan-bytes"

/** A boundary no part body can contain by accident; random per response so a concatenation cannot collide. */
export function boundary() {
  return `${BOUNDARY_PREFIX}-${crypto.randomUUID().replaceAll("-", "")}`
}

export function multipartContentType(value: string) {
  return `multipart/byteranges; boundary=${value}`
}

export type MultipartOptions = {
  readonly size: number
  readonly boundary: string
  readonly contentType: string
  /** The bytes of one range; the caller reads them from wherever the body lives. */
  readonly read: (range: Range) => Uint8Array
}

/** Renders `multipart/byteranges` per RFC 9110 14.6: each part repeats the type and names its own range. */
export function multipart(ranges: ReadonlyArray<Range>, options: MultipartOptions): Uint8Array {
  const parts = ranges.flatMap((range) => [
    encoder.encode(
      `--${options.boundary}\r\n` +
        `Content-Type: ${options.contentType}\r\n` +
        `Content-Range: ${contentRange(range, options.size)}\r\n\r\n`,
    ),
    options.read(range),
    encoder.encode("\r\n"),
  ])
  return concat([...parts, encoder.encode(`--${options.boundary}--\r\n`)])
}

/**
 * Whether `Range` applies given `If-Range`, per RFC 9110 13.1.5: an entity-tag must match strongly (a weak tag never
 * does) and an HTTP-date must equal `lastModified` exactly. An absent header leaves the range in force.
 */
export function ifRangeMatches(
  header: string | undefined,
  validator: { readonly etag?: string; readonly lastModified?: string },
) {
  const value = header?.trim()
  if (value === undefined || value === "") return true
  if (value.startsWith('"') || /^w\//i.test(value)) {
    if (validator.etag === undefined || /^w\//i.test(value) || /^w\//i.test(validator.etag.trim())) return false
    return value === validator.etag.trim()
  }
  const date = Date.parse(value)
  if (!Number.isFinite(date) || validator.lastModified === undefined) return false
  return Date.parse(validator.lastModified) === date
}

const encoder = new TextEncoder()

type Spec = { readonly first: string; readonly last: string }

/** Splits `bytes=first-last` specs; undefined means the whole field is to be ignored rather than rejected. */
function specsOf(header: string | undefined): Spec[] | undefined {
  const match = header === undefined ? null : /^bytes\s*=(.*)$/is.exec(header.trim())
  if (match === null) return undefined
  const elements = match[1].split(",")
  if (elements.length > MAX_RANGES) return undefined
  const specs: Spec[] = []
  for (const element of elements) {
    const spec = /^(\d*)\s*-\s*(\d*)$/.exec(element.trim())
    // An empty spec poisons the whole set (`bytes=-`, a trailing comma): no part of it can be guessed at.
    if (spec === null || (spec[1] === "" && spec[2] === "")) return undefined
    specs.push({ first: spec[1], last: spec[2] })
  }
  return specs
}

/** One spec's inclusive range, or undefined when it cannot be met: empty body, past the end, or reversed. */
function resolve(spec: Spec, size: number): Range | undefined {
  if (spec.first === "") {
    const suffix = Number(spec.last)
    if (suffix === 0 || size === 0) return undefined
    return { start: Math.max(size - suffix, 0), end: size - 1 }
  }
  const start = Number(spec.first)
  const end = spec.last === "" ? size - 1 : Number(spec.last)
  if (start > end || start >= size) return undefined
  return { start, end: Math.min(end, size - 1) }
}

function concat(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const body = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}
