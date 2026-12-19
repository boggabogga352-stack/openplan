const encoder = new TextEncoder()

/** UTF-8 byte length, the unit every budget in this module is expressed in. */
export const byteLength = (text: string): number => encoder.encode(text).byteLength

/** Collapse every run of whitespace to one space and trim. */
export const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim()

/** Lowercase, NFKC-normalized text with punctuation folded to single spaces. */
export const normalize = (text: string): string =>
  collapse(
    text
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}]+/gu, " "),
  )

/** Distinct keywords, in first-seen order. */
export const keywords = (text: string): string[] => {
  const normalized = normalize(text)
  if (normalized === "") return []
  const seen = new Set<string>()
  for (const keyword of normalized.split(" ")) seen.add(keyword)
  return [...seen]
}

/** Distinct 3-grams over keywords, by code point so surrogate pairs are never split. */
export const trigrams = (text: string): Set<string> => {
  const grams = new Set<string>()
  for (const keyword of keywords(text)) {
    const points = Array.from(keyword)
    for (let index = 0; index + 3 <= points.length; index++) grams.add(points.slice(index, index + 3).join(""))
  }
  return grams
}

/** One line, truncated to `maxChars` code points. */
export const summary = (text: string, maxChars: number): string => {
  const line = collapse(text)
  const points = Array.from(line)
  const width = Math.max(0, Math.trunc(maxChars))
  if (points.length <= width) return line
  return `${points.slice(0, width).join("").trimEnd()}…`
}

/** First and last `chars` code points, elided in the middle when the text is longer than both ends. */
export const excerpt = (text: string, chars: number): string => {
  const width = Math.max(0, Math.trunc(chars))
  const points = Array.from(text)
  if (points.length <= width * 2) return text
  return `${points.slice(0, width).join("")}…${points.slice(-width).join("")}`
}
