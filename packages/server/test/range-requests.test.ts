import { describe, expect, test } from "bun:test"
import {
  boundary,
  BOUNDARY_PREFIX,
  contentRange,
  ifRangeMatches,
  MAX_RANGES,
  multipart,
  multipartContentType,
  parse,
  parseRanges,
  unsatisfiedContentRange,
} from "../src/range"
import type { Range } from "../src/range"

const size = 20
const payload = new TextEncoder().encode("0123456789abcdefghij")
const read = (range: Range) => payload.slice(range.start, range.end + 1)

describe("parse keeps the single-range API", () => {
  test.each([
    ["bytes=0-0", 10, { start: 0, end: 0 }],
    ["bytes=2-5", 10, { start: 2, end: 5 }],
    ["bytes=7-99", 10, { start: 7, end: 9 }],
    ["bytes=6-", 10, { start: 6, end: 9 }],
    ["bytes=-3", 10, { start: 7, end: 9 }],
    ["bytes=-99", 10, { start: 0, end: 9 }],
    ["BYTES = 1 - 2", 10, { start: 1, end: 2 }],
  ] as const)("%s of %i bytes parses to its inclusive range", (header, total, expected) => {
    expect(parse(header, total)).toEqual(expected)
  })

  test.each([
    ["bytes=10-12", 10],
    ["bytes=10-", 10],
    ["bytes=5-2", 10],
    ["bytes=-0", 10],
    ["bytes=0-0", 0],
  ] as const)("%s of %i bytes is unsatisfiable, not ignored", (header, total) => {
    expect(parse(header, total)).toBe("unsatisfiable")
  })

  test.each([
    undefined,
    "",
    "items=0-3",
    "bytes=",
    "bytes=-",
    "bytes=abc-def",
    "bytes=0-1-2",
    "bytes=0-1,",
    // Callers that read only `{ start, end }` cannot render multipart, so a set falls back to the whole body.
    "bytes=0-1, 4-5",
  ] as const)("%s is ignored and serves the whole body", (header) => {
    expect(parse(header, 10)).toBeUndefined()
  })
})

describe("parseRanges", () => {
  test("a single range is still a set of one", () => {
    expect(parseRanges("bytes=2-5", 10)).toEqual({ type: "ranges", ranges: [{ start: 2, end: 5 }] })
  })

  test("multiple ranges keep their request order", () => {
    expect(parseRanges("bytes=0-1, 4-5", 10)).toEqual({
      type: "ranges",
      ranges: [
        { start: 0, end: 1 },
        { start: 4, end: 5 },
      ],
    })
  })

  test("suffix ranges resolve against the body size", () => {
    expect(parseRanges("bytes=-500", 1000)).toEqual({ type: "ranges", ranges: [{ start: 500, end: 999 }] })
    expect(parseRanges("bytes=-2000", 1000)).toEqual({ type: "ranges", ranges: [{ start: 0, end: 999 }] })
    expect(parseRanges("bytes=-3, 0-0", 10)).toEqual({
      type: "ranges",
      ranges: [
        { start: 7, end: 9 },
        { start: 0, end: 0 },
      ],
    })
  })

  test("members that miss the body are dropped while the rest are served", () => {
    expect(parseRanges("bytes=0-1, 20-30, -2", 10)).toEqual({
      type: "ranges",
      ranges: [
        { start: 0, end: 1 },
        { start: 8, end: 9 },
      ],
    })
  })

  test.each([
    ["bytes=20-30, 50-", 10],
    ["bytes=5-2", 10],
    ["bytes=-0", 10],
    ["bytes=0-0", 0],
  ] as const)("%s leaves nothing satisfiable for a 416", (header, total) => {
    expect(parseRanges(header, total)).toEqual({ type: "unsatisfiable" })
  })

  test.each([undefined, "items=0-3", "bytes=", "bytes=-", "bytes=0-1-2", "bytes=0-1,"] as const)(
    "%s is ignored rather than rejected",
    (header) => {
      expect(parseRanges(header, 10)).toEqual({ type: "none" })
    },
  )

  test("a set with more specs than the cap is ignored", () => {
    const specs = (count: number) =>
      `bytes=${Array.from({ length: count }, (_, index) => `${index}-${index}`).join(",")}`
    expect(parseRanges(specs(MAX_RANGES), 1000)).toMatchObject({ type: "ranges" })
    expect(parseRanges(specs(MAX_RANGES + 1), 1000)).toEqual({ type: "none" })
    expect(parse(specs(MAX_RANGES + 1), 1000)).toBeUndefined()
  })
})

describe("content ranges", () => {
  test("names the served range or the missing one", () => {
    expect(contentRange({ start: 2, end: 5 }, 10)).toBe("bytes 2-5/10")
    expect(unsatisfiedContentRange(10)).toBe("bytes */10")
    expect(unsatisfiedContentRange(0)).toBe("bytes */0")
  })
})

describe("multipart", () => {
  const boundaryValue = "TEST-BOUNDARY"
  const contentType = "video/mp4"

  test("frames each part with its own Content-Type and Content-Range", () => {
    const expected =
      "--TEST-BOUNDARY\r\n" +
      "Content-Type: video/mp4\r\n" +
      "Content-Range: bytes 0-4/20\r\n" +
      "\r\n" +
      "01234\r\n" +
      "--TEST-BOUNDARY\r\n" +
      "Content-Type: video/mp4\r\n" +
      "Content-Range: bytes 12-14/20\r\n" +
      "\r\n" +
      "cde\r\n" +
      "--TEST-BOUNDARY--\r\n"
    const body = multipart(
      [
        { start: 0, end: 4 },
        { start: 12, end: 14 },
      ],
      { size, boundary: boundaryValue, contentType, read },
    )
    expect(new TextDecoder().decode(body)).toBe(expected)
    expect(body.byteLength).toBe(new TextEncoder().encode(expected).byteLength)
  })

  test("reads every part from the requested range", () => {
    const body = new TextDecoder().decode(
      multipart([{ start: 18, end: 19 }], { size, boundary: boundaryValue, contentType, read }),
    )
    expect(body).toContain("\r\n\r\nij\r\n")
  })

  test("names the boundary it was framed with", () => {
    expect(multipartContentType(boundaryValue)).toBe("multipart/byteranges; boundary=TEST-BOUNDARY")
  })
})

describe("boundary", () => {
  test("is unique per response and cannot look like a body", () => {
    const first = boundary()
    const second = boundary()
    expect(first).toMatch(/^openplan-bytes-[0-9a-f]{32}$/)
    expect(first.startsWith(BOUNDARY_PREFIX)).toBe(true)
    expect(first).not.toBe(second)
  })
})

describe("ifRangeMatches", () => {
  const etag = '"abc"'
  const lastModified = "Wed, 01 Jan 2020 00:00:00 GMT"

  test("an absent or empty If-Range leaves the range in force", () => {
    expect(ifRangeMatches(undefined, { etag })).toBe(true)
    expect(ifRangeMatches("  ", { etag })).toBe(true)
  })

  test("only a strong entity-tag match applies the range", () => {
    expect(ifRangeMatches(etag, { etag })).toBe(true)
    expect(ifRangeMatches('"other"', { etag })).toBe(false)
    expect(ifRangeMatches(`W/${etag}`, { etag })).toBe(false)
    expect(ifRangeMatches(etag, { etag: `W/${etag}` })).toBe(false)
    expect(ifRangeMatches(etag, {})).toBe(false)
  })

  test("an HTTP-date must equal Last-Modified exactly", () => {
    expect(ifRangeMatches(lastModified, { etag, lastModified })).toBe(true)
    expect(ifRangeMatches("Thu, 02 Jan 2020 00:00:00 GMT", { etag, lastModified })).toBe(false)
    expect(ifRangeMatches(lastModified, { etag })).toBe(false)
    expect(ifRangeMatches("not-a-date", { etag, lastModified })).toBe(false)
  })
})
