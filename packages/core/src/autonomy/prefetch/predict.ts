/**
 * File prefetch predictor.
 *
 * Given a task prompt and the repository tree it ranks the paths the task is most likely to touch, so a cache can be
 * warmed before the agent asks for anything. Ranking is a sum of independent signals, each with a fixed weight:
 *
 *     explicit   120  the prompt names the path, e.g. `src/a.ts` or `foo/bar.ts`
 *     mention     90  the prompt names the file, e.g. `a.ts`, and a tree path ends with it
 *     pair        80  a mentioned file's test or source counterpart is in the tree
 *     identifier  60  a multi-word file stem matches prompt words across camel/kebab/snake/pascal spellings;
 *                     when stems nest (`user-data` inside `fetch-user-data`) only the most specific one counts
 *     directory   12  the prompt names a directory of the path (capped at two segments)
 *
 * Ties break on the path itself, and the tree is sorted before scoring, so the same prompt and tree always produce the
 * same ranking no matter what order the tree arrived in. The result is truncated to `budget` entries exactly.
 */
import { basename, dirname, normalise, stem, tokenize } from "./naming.js"
import { type Candidate, type PredictInput, type Signal, SIGNALS, WEIGHTS } from "./types.js"

const FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "json",
  "jsonc",
  "md",
  "mdx",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "rb",
  "php",
  "sql",
  "css",
  "scss",
  "html",
  "vue",
  "svelte",
  "yml",
  "yaml",
  "toml",
  "sh",
])

const GENERIC_DIRS = new Set([
  "src",
  "lib",
  "libs",
  "app",
  "apps",
  "test",
  "tests",
  "spec",
  "specs",
  "packages",
  "package",
  "node_modules",
  "dist",
  "build",
  "out",
  "internal",
  "core",
  "shared",
  "common",
  "index",
  "main",
  "mod",
  "tmp",
  "public",
  "static",
  "assets",
])

const LEADING = /^[`'"([{<]+/
const TRAILING = /[`'")\]}>.,;:!?]+$/
const PATH_SEPARATOR = "/"

interface Mention {
  readonly text: string
  readonly file: boolean
}

interface Hit {
  readonly signal: Signal
  readonly weight: number
  readonly reason: string
}

const clean = (raw: string): string =>
  raw
    .replace(LEADING, "")
    .replace(TRAILING, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")

const extensionOf = (value: string): string | undefined => {
  const match = /\.([A-Za-z0-9]+)$/.exec(value)
  return match?.[1]?.toLowerCase()
}

const isFileLike = (value: string): boolean => {
  const extension = extensionOf(value)
  return extension !== undefined && FILE_EXTENSIONS.has(extension)
}

/** Split the prompt into path-shaped mentions, keeping whether each one names a file or a directory. */
const mentionsOf = (prompt: string): Mention[] => {
  const found = new Map<string, Mention>()
  for (const raw of prompt.split(/\s+/)) {
    const text = clean(raw).toLowerCase()
    if (text === "" || text.includes("://") || text.includes("..")) continue
    const file = isFileLike(text)
    const directory = !file && text.includes(PATH_SEPARATOR)
    if (!file && !directory) continue
    if (!found.has(text)) found.set(text, { text, file })
  }
  return [...found.values()]
}

const join = (directory: string, name: string): string => (directory === "" ? name : `${directory}/${name}`)

/** Test/source counterparts of a path, without checking the tree. */
const counterpartsOf = (path: string): string[] => {
  const directory = dirname(path)
  const base = basename(path)
  const paired = /^(.*)\.(test|spec)(\.[^./]+)$/.exec(base)
  if (paired) {
    const name = paired[1]
    const extension = paired[3]
    return [join(directory, `${name}${extension}`), join("test", `${name}.test${extension}`), join("tests", `${name}.test${extension}`)]
  }
  const extension = extensionOf(base)
  if (extension === undefined) return []
  const name = base.slice(0, -(extension.length + 1))
  return [
    join(directory, `${name}.test.${extension}`),
    join(directory, `${name}.spec.${extension}`),
    join("test", `${name}.test.${extension}`),
    join("tests", `${name}.test.${extension}`),
  ]
}

const describe = (signal: Signal, detail: string): string => {
  if (signal === "explicit") return `explicit mention ${detail}`
  if (signal === "mention") return `file mention ${detail}`
  if (signal === "pair") return `test/source pair of ${detail}`
  if (signal === "identifier") return `identifier match ${detail}`
  return `directory hint ${detail}`
}

const rank = (a: Hit, b: Hit): number => {
  if (b.weight !== a.weight) return b.weight - a.weight
  return SIGNALS.indexOf(a.signal) - SIGNALS.indexOf(b.signal)
}

const comparePaths = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const containsRun = (haystack: readonly string[], needle: readonly string[]): boolean => {
  if (needle.length > haystack.length) return false
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    if (needle.every((word, offset) => haystack[start + offset] === word)) return true
  }
  return false
}

export const predict = ({ prompt, tree, budget }: PredictInput): Candidate[] => {
  const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0
  if (limit === 0 || typeof prompt !== "string") return []

  const paths = [...new Set(tree.filter((path): path is string => typeof path === "string" && path !== ""))].sort(
    comparePaths,
  )
  if (paths.length === 0) return []

  const present = new Set(paths)
  const mentions = mentionsOf(prompt)
  const promptTokens = new Set(tokenize(prompt))
  const promptText = normalise(prompt)

  const hits = new Map<string, Hit[]>(paths.map((path) => [path, []]))
  const seeds: string[] = []
  const identifierWords = new Map<string, string[]>()

  for (const path of paths) {
    const lower = path.toLowerCase()
    const name = basename(lower)
    const directory = dirname(lower)
    const entries = hits.get(path)!

    for (const mention of mentions) {
      if (mention.file) {
        if (lower === mention.text) {
          entries.push({ signal: "explicit", weight: WEIGHTS.explicit, reason: describe("explicit", `\`${mention.text}\``) })
          seeds.push(path)
          continue
        }
        if (lower.endsWith(`${PATH_SEPARATOR}${mention.text}`)) {
          entries.push({
            signal: "explicit",
            weight: WEIGHTS.explicit,
            reason: describe("explicit", `\`${mention.text}\``),
          })
          seeds.push(path)
          continue
        }
        if (name === mention.text) {
          entries.push({ signal: "mention", weight: WEIGHTS.mention, reason: describe("mention", `\`${mention.text}\``) })
          seeds.push(path)
        }
        continue
      }

      if (lower === mention.text || lower.startsWith(`${mention.text}.`)) {
        entries.push({ signal: "mention", weight: WEIGHTS.mention, reason: describe("mention", `\`${mention.text}\``) })
        seeds.push(path)
        continue
      }
      if (directory === mention.text || directory.endsWith(`${PATH_SEPARATOR}${mention.text}`)) {
        entries.push({ signal: "mention", weight: WEIGHTS.mention, reason: describe("mention", `${mention.text}/`) })
      }
    }

    const words = tokenize(stem(path))
    if (words.length >= 2 && words.every((word) => promptTokens.has(word)) && promptText.includes(normalise(words.join("-")))) {
      identifierWords.set(path, words)
      entries.push({ signal: "identifier", weight: WEIGHTS.identifier, reason: describe("identifier", `\`${stem(path)}\``) })
    }

    const segments = [...new Set(tokenize(directory))]
    const hinted = segments.filter((segment) => segment.length >= 3 && !GENERIC_DIRS.has(segment) && promptTokens.has(segment))
    for (const segment of hinted.slice(0, 2)) {
      entries.push({ signal: "directory", weight: WEIGHTS.directory, reason: describe("directory", `${segment}/`) })
    }
  }

  for (const [short, words] of identifierWords) {
    for (const [long, longer] of identifierWords) {
      if (short === long || longer.length <= words.length) continue
      if (containsRun(longer, words)) {
        hits.set(
          short,
          hits.get(short)!.filter((entry) => entry.signal !== "identifier"),
        )
        break
      }
    }
  }

  for (const seed of new Set(seeds)) {
    for (const candidate of counterpartsOf(seed)) {
      if (!present.has(candidate) || candidate === seed) continue
      hits.get(candidate)!.push({ signal: "pair", weight: WEIGHTS.pair, reason: describe("pair", seed) })
    }
  }

  const ranked: Candidate[] = []
  for (const path of paths) {
    const entries = hits.get(path)!
    if (entries.length === 0) continue
    const best = [...entries].sort(rank)[0]!
    ranked.push({
      path,
      score: entries.reduce((total, entry) => total + entry.weight, 0),
      reason: best.reason,
      signals: [...new Set(entries.sort(rank).map((entry) => entry.signal))],
    })
  }

  ranked.sort((a, b) => b.score - a.score || comparePaths(a.path, b.path))
  return ranked.slice(0, limit)
}