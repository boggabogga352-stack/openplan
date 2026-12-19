import { jaccard, oneLine, relevance, truncate, unique } from "./text.js"

export type MemoryEntry = {
  id: string
  text: string
  tags: readonly string[]
  createdAt: number
  updatedAt: number
  importance: number
  uses: number
}

export type MemoryQuery = {
  text?: string
  tags?: readonly string[]
  limit?: number
  now?: number
  halfLifeDays?: number
}

const DAY_MS = 86_400_000
const DEFAULT_HALF_LIFE_DAYS = 30
const DEFAULT_DEDUPE_THRESHOLD = 0.85
const MAX_USES_FOR_BOOST = 10

const clamp01 = (value: number) => {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

const tokenCount = (text: string) => Math.ceil(text.length / 4)

const normalizeTag = (tag: string) => tag.trim().toLowerCase()

const normalizeTags = (tags: ReadonlyArray<string>) => unique(tags.map(normalizeTag).filter((tag) => tag.length > 0))

const recencyDecay = (updatedAt: number, now: number, halfLifeDays: number) => {
  const halfLife = Number.isFinite(halfLifeDays) && halfLifeDays > 0 ? halfLifeDays : DEFAULT_HALF_LIFE_DAYS
  const ageDays = Math.max(0, (now - updatedAt) / DAY_MS)
  return Math.exp((-ageDays / halfLife) * Math.LN2)
}

const usageBoost = (uses: number) => {
  if (!Number.isFinite(uses) || uses <= 0) return 0
  return clamp01(Math.log1p(uses) / Math.log1p(MAX_USES_FOR_BOOST))
}

const tagOverlap = (entry: MemoryEntry, tags: ReadonlyArray<string> | undefined) => {
  const wanted = normalizeTags(tags ?? [])
  if (wanted.length === 0) return 0
  const owned = new Set(entry.tags.map(normalizeTag))
  const matches = wanted.filter((tag) => owned.has(tag)).length
  return matches / wanted.length
}

const matchesTags = (entry: MemoryEntry, tags: ReadonlyArray<string> | undefined) => {
  const wanted = normalizeTags(tags ?? [])
  if (wanted.length === 0) return true
  return tagOverlap(entry, wanted) > 0
}

export const scoreEntry = (entry: MemoryEntry, query: MemoryQuery): number => {
  if (!matchesTags(entry, query.tags)) return 0
  const now = query.now ?? Date.now()
  const textScore = relevance(query.text ?? "", entry.text)
  const overlap = tagOverlap(entry, query.tags)
  const decay = recencyDecay(entry.updatedAt, now, query.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS)
  const importance = clamp01(entry.importance)
  const usage = usageBoost(entry.uses)
  return clamp01(textScore * 0.55 + overlap * 0.2 + decay * 0.15 + importance * 0.1 + usage * 0.05)
}

const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const byScore = (left: { entry: MemoryEntry; score: number }, right: { entry: MemoryEntry; score: number }) => {
  if (right.score !== left.score) return right.score - left.score
  if (right.entry.updatedAt !== left.entry.updatedAt) return right.entry.updatedAt - left.entry.updatedAt
  return compareId(left.entry.id, right.entry.id)
}

export const rank = (entries: ReadonlyArray<MemoryEntry>, query: MemoryQuery): MemoryEntry[] => {
  const limit = query.limit ?? entries.length
  if (limit <= 0) return []
  return entries
    .filter((entry) => matchesTags(entry, query.tags))
    .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
    .sort(byScore)
    .slice(0, limit)
    .map((scored) => scored.entry)
}

const newer = (left: MemoryEntry, right: MemoryEntry) => {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? left : right
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? left : right
  return compareId(left.id, right.id) <= 0 ? left : right
}

export const merge = (left: MemoryEntry, right: MemoryEntry): MemoryEntry => {
  const base = newer(left, right)
  const other = base === left ? right : left
  return {
    id: base.id,
    text: base.text,
    tags: unique([...base.tags, ...other.tags]),
    createdAt: Math.min(left.createdAt, right.createdAt),
    updatedAt: Math.max(left.updatedAt, right.updatedAt),
    importance: clamp01(Math.max(clamp01(left.importance), clamp01(right.importance))),
    uses: Math.max(0, left.uses) + Math.max(0, right.uses),
  }
}

const byRecency = (left: MemoryEntry, right: MemoryEntry) => {
  if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt
  if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt
  return compareId(left.id, right.id)
}

export const dedupe = (entries: ReadonlyArray<MemoryEntry>, threshold = DEFAULT_DEDUPE_THRESHOLD): MemoryEntry[] => {
  const sorted = [...entries].sort(byRecency)
  const kept: MemoryEntry[] = []
  for (const entry of sorted) {
    const index = kept.findIndex((candidate) => jaccard(candidate.text, entry.text) >= threshold)
    if (index < 0) {
      kept.push(entry)
      continue
    }
    kept[index] = merge(kept[index]!, entry)
  }
  return kept
}

export const prune = (
  entries: ReadonlyArray<MemoryEntry>,
  options: { maxEntries?: number; maxTokens?: number; now?: number },
): MemoryEntry[] => {
  const now = options.now ?? Date.now()
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY
  const maxTokens = options.maxTokens ?? Number.POSITIVE_INFINITY
  if (maxEntries <= 0) return []
  const scored = entries
    .map((entry) => {
      const decay = recencyDecay(entry.updatedAt, now, DEFAULT_HALF_LIFE_DAYS)
      return { entry, score: clamp01(entry.importance) * decay }
    })
    .sort(byScore)
  const kept: MemoryEntry[] = []
  let tokens = 0
  for (const item of scored) {
    if (kept.length >= maxEntries) break
    const cost = tokenCount(item.entry.text)
    if (tokens + cost > maxTokens) continue
    kept.push(item.entry)
    tokens += cost
  }
  return kept
}

const line = (entry: MemoryEntry) => `- [${entry.tags.map(oneLine).join(", ")}] ${oneLine(entry.text)}`

export const render = (entries: ReadonlyArray<MemoryEntry>, maxTokens = Number.POSITIVE_INFINITY): string => {
  const lines: string[] = []
  let used = 0
  for (const entry of entries) {
    const text = line(entry)
    const separator = lines.length === 0 ? "" : "\n"
    const cost = tokenCount(`${separator}${text}`)
    if (used + cost <= maxTokens) {
      lines.push(text)
      used += cost
      continue
    }
    const remaining = maxTokens - used
    if (remaining > 0) {
      const room = Math.floor(remaining * 4) - separator.length
      const trimmed = room > 0 ? truncate(text, room) : ""
      const trimmedCost = tokenCount(`${separator}${trimmed}`)
      if (trimmed.length > 0 && used + trimmedCost <= maxTokens) {
        lines.push(trimmed)
        used += trimmedCost
      }
    }
    break
  }
  return lines.join("\n")
}
