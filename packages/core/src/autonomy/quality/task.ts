/** One requirement found in the task, with the terms an answer should mention to count as addressing it. */
export interface SubQuestion {
  readonly text: string
  readonly keywords: readonly string[]
  readonly required: number
}

/** What the task asks for, derived without a model. */
export interface TaskAnalysis {
  readonly prompt?: string
  readonly questions: readonly SubQuestion[]
  readonly impliesCode: boolean
  readonly expectedWords: number
}

/** Which sub-questions an answer covers, and which it ignores. */
export interface Coverage {
  readonly answered: readonly string[]
  readonly missing: readonly string[]
  readonly ratio: number
}

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "to",
  "of",
  "for",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "but",
  "if",
  "then",
  "than",
  "as",
  "there",
  "here",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "i",
  "you",
  "we",
  "they",
  "my",
  "your",
  "our",
  "their",
  "me",
  "us",
  "them",
  "do",
  "does",
  "did",
  "should",
  "would",
  "could",
  "can",
  "will",
  "shall",
  "have",
  "has",
  "had",
  "how",
  "what",
  "which",
  "why",
  "where",
  "when",
  "who",
  "whose",
  "need",
  "needed",
  "tell",
  "give",
  "show",
  "explain",
  "please",
  "help",
  "about",
])

const CODE_HINT =
  /\b(?:code|coding|implement|implementation|script|command|commands|cli|api|function|class|module|test|tests|refactor|deploy|install|configure|config|migrate|migration|query|schema|endpoint|bug|error|stack trace|package|repository|repo)\b/i

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const keywordsIn = (question: string) => {
  const words = question.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? []
  const content = [...new Set(words.filter((word) => word.length >= 3 && !/^\d+$/.test(word) && !STOPWORDS.has(word)))]

  return content.sort((left, right) => right.length - left.length || compareText(left, right)).slice(0, 6)
}

const ask = (text: string): SubQuestion => {
  const keywords = keywordsIn(text)

  return { text: text.trim(), keywords, required: Math.max(1, Math.ceil(keywords.length / 2)) }
}

const sentencesIn = (prompt: string) =>
  prompt
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)

/**
 * A task's requirements are its sentences ending in a question mark; when it asks nothing outright, its bullet or
 * numbered lines are treated as requirements. More than eight are capped, because only the opening requirements change
 * how much an answer must cover.
 */
const questionsIn = (prompt: string): readonly SubQuestion[] => {
  const asked = sentencesIn(prompt).filter((sentence) => sentence.endsWith("?"))

  if (asked.length > 0) return asked.slice(0, 8).map(ask)

  const bullets = prompt
    .split("\n")
    .map((line) => BULLET.exec(line)?.[1])
    .filter((line): line is string => line !== undefined)

  if (bullets.length < 2) return []

  return bullets.slice(0, 8).map(ask)
}

/**
 * Read a task without a model. Complexity is estimated from the number of requirements: 90 words for an unstated task,
 * plus 45 words per requirement, capped at four requirements so a laundry list cannot demand an unbounded answer.
 */
export const readTask = (prompt?: string): TaskAnalysis => {
  if (prompt === undefined || prompt.trim().length === 0)
    return { questions: [], impliesCode: false, expectedWords: 90 }

  const questions = questionsIn(prompt)

  return {
    prompt,
    questions,
    impliesCode: CODE_HINT.test(prompt),
    expectedWords: 90 + 45 * Math.min(questions.length, 4),
  }
}

const covers = (keyword: string, word: string) => {
  if (word === keyword) return true

  const root = keyword.replace(/(?:ing|ed|es|s)$/, "")
  if (root.length >= 4 && word.startsWith(root)) return true
  if (keyword.length >= 4 && word.startsWith(keyword)) return true

  return false
}

/** A sub-question is answered when at least half its distinctive terms, or one for a one-term question, appear. */
export const coverage = (words: readonly string[], task: TaskAnalysis): Coverage => {
  if (task.questions.length === 0) return { answered: [], missing: [], ratio: 1 }

  const answered: string[] = []
  const missing: string[] = []

  for (const question of task.questions) {
    const hits = question.keywords.filter((keyword) => words.some((word) => covers(keyword, word))).length
    if (hits >= question.required) answered.push(question.text)
    else missing.push(question.text)
  }

  return { answered, missing, ratio: answered.length / task.questions.length }
}
