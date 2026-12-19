/**
 * Text similarity for consensus clustering. Both measures run on a normalized form of the text, so casing,
 * punctuation and whitespace never keep two copies of the same answer apart. Nothing here calls a model: every value
 * is a ratio over the input strings, so the same pair always produces the same number.
 */

/** Candidates whose similarity is at least this value are treated as the same answer. */
export const SIMILARITY_AT = 0.62

/** Lowercase, unify compatibility forms, and reduce every run of punctuation to a single space. */
export const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()

const tokens = (text: string) => normalize(text).split(" ").filter((token) => token.length > 0)

/** Character trigrams over the padded normalized text, counted so repeated phrasing weighs more. */
const trigrams = (text: string) => {
  const value = ` ${normalize(text)} `
  const counts = new Map<string, number>()
  for (let index = 0; index + 3 <= value.length; index += 1) {
    const gram = value.slice(index, index + 3)
    counts.set(gram, (counts.get(gram) ?? 0) + 1)
  }
  return counts
}

const magnitude = (counts: ReadonlyMap<string, number>) =>
  Math.sqrt([...counts.values()].reduce((sum, count) => sum + count * count, 0))

/** Share of distinct words the two texts have in common. */
export const jaccard = (left: string, right: string) => {
  const a = new Set(tokens(left))
  const b = new Set(tokens(right))
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  const shared = [...a].filter((token) => b.has(token)).length
  return shared / (a.size + b.size - shared)
}

/** Cosine over counted character trigrams, which survives reordering better than shared whole words. */
export const cosine = (left: string, right: string) => {
  const a = trigrams(left)
  const b = trigrams(right)
  const dot = [...a].reduce((sum, [gram, count]) => sum + count * (b.get(gram) ?? 0), 0)
  return dot / (magnitude(a) * magnitude(b))
}

/**
 * Agreement between two answers: the lower of token Jaccard and trigram cosine, so a pair merges only when both
 * measures agree. Cosine alone is generous with short sentences that share a frame but swap the decisive word
 * ("increase ... ten" versus "decrease ... two"), and Jaccard alone splits reordered phrasing; the minimum keeps
 * either failure from merging two different answers.
 */
export const similarity = (left: string, right: string) => Math.min(jaccard(left, right), cosine(left, right))