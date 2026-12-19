/**
 * Small, dependency-free text utilities shared by the Nexus backend engines.
 *
 * Everything here is deterministic and synchronous so the orchestration layer can
 * rank, dedupe, and budget text without touching Effect services, the filesystem,
 * or a model provider.
 */

/** Rough token estimate: English prose is ~4 characters per token, code is denser. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4)

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "for",
  "from",
  "has",
  "have",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "this",
  "to",
  "was",
  "were",
  "will",
  "with",
])

/** Lowercase alphanumeric words, with prose stopwords removed. */
export const tokenize = (text: string) => {
  const words = text.toLowerCase().match(/[a-z0-9_$]+/g) ?? []
  return words.filter((word) => word.length > 1 && !STOPWORDS.has(word))
}

const termCounts = (text: string) => {
  const counts = new Map<string, number>()
  for (const token of tokenize(text)) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

/** Jaccard similarity of the token sets, in `[0, 1]`. */
export const jaccard = (a: string, b: string) => {
  const left = new Set(tokenize(a))
  const right = new Set(tokenize(b))
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  const shared = [...left].filter((token) => right.has(token)).length
  return shared / (left.size + right.size - shared)
}

/**
 * BM25-lite relevance of `text` to `query`, in `[0, 1]`. The score saturates so it can
 * be blended with recency or importance weights without one term swamping the others.
 */
export const relevance = (query: string, text: string) => {
  const wanted = tokenize(query)
  if (wanted.length === 0) return 0
  const counts = termCounts(text)
  if (counts.size === 0) return 0
  const lengthNorm = 1 + Math.log(1 + counts.size)
  const matched = wanted.reduce((score, token) => {
    const count = counts.get(token) ?? 0
    if (count === 0) return score
    return score + (count * 2.2) / (count + 1.2 * lengthNorm + 0.3)
  }, 0)
  return matched / (matched + wanted.length)
}

/** Extracts `@scope/name/sub`-style identifiers for repo-map symbol hints. */
export const identifiers = (text: string) => {
  const found = text.match(/\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g) ?? []
  return [...new Set(found)]
}

/** Collapses all whitespace runs into single spaces. */
export const oneLine = (text: string) => text.replaceAll(/\s+/g, " ").trim()

/** Truncates to `limit` characters on a word boundary where possible. */
export const truncate = (text: string, limit: number) => {
  if (!(limit > 0)) return ""
  if (text.length <= limit) return text
  const cut = text.slice(0, Math.max(0, limit - 1))
  const boundary = cut.lastIndexOf(" ")
  const head = boundary > limit * 0.6 ? cut.slice(0, boundary) : cut
  return `${head.trimEnd()}…`
}

/** Keeps the head and tail of long text, dropping the middle. */
export const clipMiddle = (text: string, head: number, tail: number) => {
  if (text.length <= head + tail + 16) return text
  return `${text.slice(0, head).trimEnd()}\n…\n${text.slice(text.length - tail).trimStart()}`
}

/** Stable 32-bit FNV-1a hash, rendered as hex. */
export const hash = (text: string) => {
  let value = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index)
    value = Math.imul(value, 0x01000193)
  }
  return (value >>> 0).toString(16).padStart(8, "0")
}

/** Dedupes while preserving the first occurrence. */
export const unique = <A>(items: ReadonlyArray<A>, key: (item: A) => string = (item) => String(item)) => {
  const seen = new Set<string>()
  return items.filter((item) => {
    const id = key(item)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** Renders a flat list as `- item` bullets. */
export const bullets = (items: ReadonlyArray<string>) => items.map((item) => `- ${item}`).join("\n")

/** Fixed-width progress bar, used by status renderers. */
export const bar = (ratio: number, width = 12) => {
  const clamped = Math.max(0, Math.min(1, ratio))
  const filled = Math.round(clamped * width)
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`
}
