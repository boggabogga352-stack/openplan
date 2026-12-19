/**
 * Model-free measurements of one candidate answer. Every field is a plain count or ratio derived from the text, so two
 * runs over the same input produce byte-identical results.
 */
export interface TextAnalysis {
  readonly words: readonly string[]
  readonly wordCount: number
  readonly sentences: readonly string[]
  readonly sentenceCount: number
  readonly avgSentenceWords: number
  readonly codeBlocks: number
  readonly inline: readonly string[]
  readonly commands: readonly string[]
  readonly paths: readonly string[]
  readonly lineRefs: readonly string[]
  readonly identifiers: readonly string[]
  readonly numbers: readonly string[]
  readonly hedges: readonly string[]
  readonly hedgeCount: number
  readonly filler: readonly string[]
  readonly absolutes: readonly string[]
  readonly verification: readonly string[]
  readonly imperatives: readonly string[]
  readonly listItems: number
  readonly headings: number
  /** Share of three-word windows that are not unique; 0 for text shorter than nine words. */
  readonly repetition: number
  readonly duplicateSentences: number
}

/**
 * Words that make a claim weaker without adding information. Matched on word boundaries, case-insensitively, so
 * `maybe` counts but `mayonnaise` does not.
 */
export const VAGUE_TERMS: readonly string[] = [
  "maybe",
  "probably",
  "perhaps",
  "possibly",
  "might",
  "may",
  "seems",
  "seem",
  "appears",
  "appear",
  "presumably",
  "hopefully",
  "arguably",
  "roughly",
  "approximately",
  "somewhat",
  "various",
  "several",
  "some",
  "usually",
  "generally",
  "typically",
  "often",
  "etc",
  "and so on",
  "or something",
  "or similar",
  "things like that",
  "kind of",
  "sort of",
  "i think",
  "i guess",
  "i believe",
  "not sure",
  "unclear",
  "tbd",
  "to be determined",
  "as needed",
]

/** Phrases that pad a sentence without carrying information. */
export const FILLER_PHRASES: readonly string[] = [
  "in order to",
  "it is important to note",
  "it's important to note",
  "as you know",
  "needless to say",
  "at the end of the day",
  "basically",
  "actually",
  "really",
  "quite",
  "simply",
  "obviously",
  "of course",
  "just",
  "very",
]

/** Unqualified claims that need evidence; they lower the correctness score when nothing was verified. */
export const ABSOLUTE_CLAIMS: readonly string[] = [
  "always",
  "never",
  "guaranteed",
  "guarantee",
  "definitely",
  "certainly",
  "impossible",
  "everyone",
  "nobody",
  "no one",
  "without a doubt",
  "100%",
]

/**
 * Evidence that the author checked the result rather than guessing. Each pattern counts once, so a distinct cluster of
 * signals (tests plus an exit code plus a cited line) beats one signal repeated.
 */
const VERIFICATION_SIGNALS: readonly RegExp[] = [
  /\b(?:bun|npm|pnpm|yarn) (?:run )?test\b/,
  /\btests? (?:pass|passes|passed|passing|fail|failed)\b/,
  /\b(?:ran|run|running) (?:the )?tests?\b/,
  /\btypecheck\b/,
  /\blint(?:er|ing)?\b/,
  /\bverif(?:y|ied|ication)\b/,
  /\bconfirmed\b/,
  /\bexit code\b/,
  /\breproduc(?:e|ed|es|tion)\b/,
  /\bassertions?\b/,
  /\bexpected (?:output|result|value)\b/,
  /\bobserved\b/,
  /\bgit status\b/,
  /\bcompiles?\b/,
  /\bbuild (?:succeeded|passes|passed)\b/,
  /\b\d+ tests? (?:pass|passed)\b/,
]

/** Verbs that start an instruction; their variety signals steps a reader can follow. */
const IMPERATIVE_VERBS = [
  "run",
  "install",
  "add",
  "set",
  "open",
  "create",
  "update",
  "remove",
  "check",
  "verify",
  "edit",
  "configure",
  "call",
  "import",
  "export",
  "build",
  "deploy",
  "execute",
  "ensure",
  "use",
  "replace",
  "restart",
  "clone",
  "apply",
  "review",
  "read",
]

/** Executables whose appearance at the start of a line or a backticked snippet marks it as a command to run. */
const TOOLS = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "node",
  "deno",
  "tsc",
  "git",
  "gh",
  "docker",
  "kubectl",
  "helm",
  "terraform",
  "curl",
  "wget",
  "cargo",
  "rustc",
  "go",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "pytest",
  "jest",
  "vitest",
  "make",
  "cmake",
  "brew",
  "apt",
  "apt-get",
  "sudo",
  "systemctl",
  "ssh",
  "scp",
  "rsync",
  "chmod",
  "mkdir",
  "rg",
  "grep",
  "sed",
  "awk",
  "jq",
  "flock",
  "touch",
  "cp",
  "mv",
  "rm",
  "ln",
  "env",
]

const WORD = /[a-z0-9][a-z0-9']*/g
const CODE_FENCE = /```[\s\S]*?```/g
const INLINE_CODE = /`([^`\n]+)`/g
const PATH =
  /(?:^|[\s("'`])((?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+|[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|py|go|rs|toml|ya?ml|sh|sql|css|html|txt|lock))/g
const LINE_REF = /\b[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|md|json):\d+\b/g
const IDENTIFIER =
  /(?:[a-z]+(?:[A-Z][A-Za-z0-9]*)+|[a-z][a-z0-9]*_[a-z0-9_]+|[A-Z][A-Z0-9_]{2,}|@[a-z0-9-]+\/[a-z0-9.-]+)/g
const NUMBER = /\b\d+(?:\.\d+)?(?:%|ms|s|x)?\b/g
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/
const HEADING = /^\s{0,3}#{1,6}\s+\S/
const COMMAND_LINE = new RegExp(`^[-*+]?\\s*(?:\\$|>|%)?\\s*(?:${TOOLS.join("|")})\\b`)
const INLINE_COMMAND = new RegExp(`^(?:\\$\\s+)?(?:${TOOLS.join("|")})\\b`)
const IMPERATIVE = new RegExp(`(?:^|[.!?:;]\\s+|\\n\\s*(?:[-*+]|\\d+[.)])\\s*)(${IMPERATIVE_VERBS.join("|")})\\b`, "gi")

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const occurrences = (text: string, phrase: string) => {
  const pattern = new RegExp(`(?<![a-z0-9])${escape(phrase)}(?![a-z0-9])`, "g")
  return text.match(pattern)?.length ?? 0
}

const phrasesIn = (text: string, phrases: readonly string[]) => {
  const found: string[] = []
  let count = 0

  for (const phrase of phrases) {
    const hits = occurrences(text, phrase)
    if (hits === 0) continue
    count += hits
    found.push(phrase)
  }

  return { found, count }
}

const unique = (values: readonly string[]) => [...new Set(values)]

const analyzeLines = (text: string) => {
  const lines = text.split("\n")
  const commands = new Set<string>()
  let listItems = 0
  let headings = 0

  for (const line of lines) {
    if (LIST_ITEM.test(line)) listItems++
    if (HEADING.test(line)) headings++

    const candidate = line.trim().replace(/^\$\s+/, "")
    // A sentence that merely begins with a tool name ("bun is fast.") is prose, not a runnable command.
    const prose =
      candidate.endsWith(".") && !candidate.includes("/") && !candidate.includes(" -") && !candidate.includes("=")
    if (!prose && COMMAND_LINE.test(candidate)) commands.add(candidate.slice(0, 120))
  }

  return { commands, listItems, headings }
}

const trigramRepetition = (words: readonly string[]) => {
  if (words.length < 9) return 0

  const windows: string[] = []
  for (let index = 0; index + 2 < words.length; index++) windows.push(words.slice(index, index + 3).join(" "))

  return 1 - new Set(windows).size / windows.length
}

const duplicatedSentences = (sentences: readonly string[]) => {
  const normalized = sentences
    .map((sentence) =>
      sentence
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim(),
    )
    .filter((sentence) => sentence.split(" ").length >= 5)

  return normalized.length - new Set(normalized).size
}

/** Measure one candidate answer exactly once; every scorer and every improvement hint reads from this object. */
export const analyze = (text: string): TextAnalysis => {
  const lower = text.toLowerCase()
  const words = lower.match(WORD) ?? []
  const sentences = text
    .split(/[.!?]+(?=\s|$)|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)

  const fenced = text.match(CODE_FENCE) ?? []
  const inline = unique([...text.matchAll(INLINE_CODE)].map((match) => match[1]))
  const { commands, listItems, headings } = analyzeLines(text)
  for (const snippet of inline) {
    const candidate = snippet.trim().replace(/^\$\s+/, "")
    if (INLINE_COMMAND.test(candidate)) commands.add(candidate.slice(0, 120))
  }

  const hedges = phrasesIn(lower, VAGUE_TERMS)
  const filler = phrasesIn(lower, FILLER_PHRASES)
  const absolutes = phrasesIn(lower, ABSOLUTE_CLAIMS)
  const verification = VERIFICATION_SIGNALS.filter((signal) => signal.test(lower)).map((signal) => signal.source)
  const imperatives = unique([...text.matchAll(IMPERATIVE)].map((match) => match[1].toLowerCase()))

  return {
    words,
    wordCount: words.length,
    sentences,
    sentenceCount: sentences.length,
    avgSentenceWords: sentences.length === 0 ? 0 : words.length / sentences.length,
    codeBlocks: fenced.length,
    inline,
    commands: [...commands],
    paths: unique([...text.matchAll(PATH)].map((match) => match[1])),
    lineRefs: unique(text.match(LINE_REF) ?? []),
    identifiers: unique(text.match(IDENTIFIER) ?? []),
    numbers: text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "").match(NUMBER) ?? [],
    hedges: hedges.found,
    hedgeCount: hedges.count,
    filler: filler.found,
    absolutes: absolutes.found,
    verification,
    imperatives,
    listItems,
    headings,
    repetition: trigramRepetition(words),
    duplicateSentences: duplicatedSentences(sentences),
  }
}
