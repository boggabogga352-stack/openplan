const encoder = new TextEncoder()
const ANSI = /\u001b\[[0-9;]*m/gu

/** UTF-8 byte length, the unit every budget in this module is expressed in. */
export const byteLength = (text: string): number => encoder.encode(text).byteLength

/** Collapse every run of whitespace to one space and trim. */
export const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim()

const uncolor = (text: string): string => text.replace(ANSI, "")

/** Lowercase, NFKC-normalized text with punctuation folded to single spaces. */
export const normalize = (text: string): string =>
  collapse(
    uncolor(text)
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}]+/gu, " "),
  )

/** Distinct 3-grams over code points, including the folded spaces, so phrase order matters. */
export const trigrams = (text: string): Set<string> => {
  const normalized = normalize(text)
  const points = Array.from(normalized)
  const grams = new Set<string>()
  if (points.length === 0) return grams
  if (points.length < 3) {
    grams.add(normalized)
    return grams
  }
  for (let index = 0; index + 3 <= points.length; index++) grams.add(points.slice(index, index + 3).join(""))
  return grams
}

export const jaccard = (left: Set<string>, right: Set<string>): number => {
  if (left.size === 0 && right.size === 0) return 1
  const small = left.size <= right.size ? left : right
  const large = left.size <= right.size ? right : left
  let shared = 0
  for (const gram of small) if (large.has(gram)) shared++
  const union = left.size + right.size - shared
  return union === 0 ? 1 : shared / union
}

/** Sentences in source order. Every returned sentence is a trimmed substring of `text`. */
export const sentences = (text: string): string[] =>
  text
    .split("\n")
    .flatMap((line) => line.split(/(?<=[.!?])\s+/u))
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "")

const DECISION =
  /\b(?:deci(?:de|ded|ding|sion)|agreed|agrees|chose|chosen|choose|verdict|resolved|plan is|approach is|conclusion)\b/iu
const CONSTRAINT =
  /\b(?:must|mustn'?t|shall|required?|requires?|requirement|constraints?|invariant|do not|don'?t|never|always|only|cannot|can'?t|may not|prohibited|forbidden|limits?|budget|cap|policy|rules?|ensure|guarantee)\b/iu

/** Whether a sentence states a decision or a constraint, and so outranks explanatory prose when bytes are short. */
export const isDecision = (sentence: string): boolean => DECISION.test(sentence) || CONSTRAINT.test(sentence)

const LICENSE =
  /(?:spdx-license-identifier|©|\(c\)\s*\d{4}\b|copyright\b|all rights reserved|licen[cs]ed under|permission is hereby granted|(?:mit|apache|bsd|isc|gpl|lgpl|agpl|mpl)\b.{0,20}licen[cs]e|licen[cs]e\b.{0,20}\b(?:mit|apache|bsd|isc|gpl|lgpl|agpl|mpl)\b|gnu (?:general|lesser) public license|mozilla public license)/iu

const COMMENT = /^\s*(?:\/\*|\*|\/\/|#|--|;)/u
const RULE = /^\s*([=_*#~+<>-])\1{2,}\s*$/u
const SHELL_BANNER = /^(?:={2,}>|-{2,}>|\*{3,}>)\s+\S/u
const WRAPPED_BANNER = /^\s*[=*#~_-]{3,}\s+\S.*\s+[=*#~_-]{3,}\s*$/u
const SPINNER = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\-]\s*$/u
const BAR = /^\s*\[[#=>.\-\s]{4,}\]\s*(?:\d{1,3}\s*%)?\s*$/u
const PERCENT = /^\s*\d{1,3}\s*%\s*$/u
const DOTS = /^\s*(?:\.{3,}|…+)\s*$/u
const PROGRESS =
  /(?:\b(?:download(?:ing)?|fetch(?:ing)?|resolv(?:ing)?|install(?:ing)?|build(?:ing)?|compil(?:ing)?|upload(?:ing)?|extract(?:ing)?|progress|loading)\b[^\n]*\d{1,3}\s*%|\d{1,3}\s*%\s*(?:\[|\(|eta\b|complete\b|done\b))/iu

const isNoise = (line: string): boolean => {
  const plain = uncolor(line).trim()
  if (plain === "") return false
  return (
    RULE.test(plain) ||
    SHELL_BANNER.test(plain) ||
    WRAPPED_BANNER.test(plain) ||
    SPINNER.test(plain) ||
    BAR.test(plain) ||
    PERCENT.test(plain) ||
    DOTS.test(plain) ||
    PROGRESS.test(plain)
  )
}

export interface Stripped {
  /** The text with boilerplate lines removed; identical to the input when nothing was removed. */
  readonly text: string
  readonly removed: readonly string[]
}

/** Drop license headers, rules and shell banners, and redraw/progress noise, line by line. */
export const stripBoilerplate = (text: string): Stripped => {
  const lines = text.split("\n")
  const kept: string[] = []
  const removed: string[] = []

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ""
    const plain = uncolor(line).trim()

    if (plain.startsWith("/*")) {
      let end = index
      while (end < lines.length && !uncolor(lines[end] ?? "").includes("*/")) end++
      const block = lines.slice(index, end + 1)
      if (block.some((entry) => LICENSE.test(uncolor(entry)))) {
        removed.push(...block)
        index = end
        continue
      }
    }

    if (LICENSE.test(plain) && (COMMENT.test(plain) || /^all rights reserved/u.test(plain))) {
      removed.push(line)
      continue
    }

    if (line.includes("\r")) {
      const segments = line
        .split("\r")
        .map((segment) => segment.trim())
        .filter((segment) => segment !== "")
      const survivors = segments.filter((segment) => !isNoise(segment))
      if (survivors.length !== segments.length) {
        removed.push(line)
        if (survivors.length > 0) kept.push(survivors[survivors.length - 1] ?? "")
        continue
      }
    }

    if (isNoise(line)) {
      removed.push(line)
      continue
    }

    kept.push(line)
  }

  if (removed.length === 0) return { text, removed }
  return { text: kept.join("\n"), removed }
}

export interface Collapsed {
  /** The text with repeated lines folded into `line xN`; identical to the input when nothing repeated. */
  readonly text: string
  readonly removed: readonly string[]
  readonly repeats: readonly { readonly text: string; readonly count: number }[]
}

/** Fold every line seen `minRepeat` or more times into its first occurrence plus an `xN` marker. */
export const collapseRepeats = (text: string, minRepeat: number): Collapsed => {
  const lines = text.split("\n")
  const first = new Map<string, number>()
  const counts = new Map<string, number>()
  const out: string[] = []
  const removed: string[] = []

  for (const line of lines) {
    const key = normalize(line)
    if (key === "") {
      out.push(line)
      continue
    }
    const at = first.get(key)
    if (at === undefined) {
      first.set(key, out.length)
      counts.set(key, 1)
      out.push(line)
      continue
    }
    counts.set(key, (counts.get(key) ?? 1) + 1)
    removed.push(line)
  }

  const repeats = [...counts.entries()]
    .filter(([, count]) => count >= minRepeat)
    .map(([key, count]) => ({ text: key, count }))

  if (repeats.length === 0) return { text, removed: [], repeats: [] }

  for (const [key, count] of counts) {
    if (count < minRepeat) continue
    const at = first.get(key)
    if (at === undefined) continue
    const line = out[at] ?? ""
    if (/ x\d+$/u.test(line)) continue
    out[at] = `${line.trimEnd()} x${count}`
  }

  return { text: out.join("\n"), removed, repeats }
}
