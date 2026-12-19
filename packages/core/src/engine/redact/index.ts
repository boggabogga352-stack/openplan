/**
 * Secret redaction for logs, telemetry and tool output.
 *
 * The module answers one question — "what in this string must never be written down?" — and returns the same string
 * with every detected secret replaced by a fixed placeholder. Three invariants hold: nothing that matched is echoed
 * back (a `Finding.preview` carries at most the first four characters), the same input always produces the same output
 * (every detector is a fixed regular expression, findings are sorted by position, overlap resolves leftmost-longest)
 * and one call costs linear time in the length of the input.
 *
 * Detectors cover the credential shapes that leak most often — AWS, GitHub, Slack, Stripe, OpenAI and Google keys,
 * bearer tokens, JWTs, PEM blocks, URLs with embedded passwords and long hex assignments — plus an optional
 * Shannon-entropy sweep for anything else that looks like a secret. `allow` keeps known-safe values verbatim.
 *
 *     const redactor = createRedactor()
 *     redactor.redact("curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz'")
 *     // { text: "curl -H 'Authorization: Bearer [redacted:bearer-token]'", findings: [...], changed: true }
 */

export interface Finding {
  kind: string
  start: number
  end: number
  /** At most the first four characters of the matched text, then an ellipsis. Never the middle. */
  preview: string
}

export interface RedactOptions {
  /** Extra detectors, applied alongside the built-ins. Patterns are cloned, so `/g` state never leaks between calls. */
  extra?: readonly { kind: string; pattern: RegExp }[]
  /** Whole matched texts to keep verbatim. Compared case-sensitively. */
  allow?: readonly string[]
  /** Enable the Shannon-entropy sweep over 24+ character tokens. Default false. */
  entropy?: boolean
  /** Replacement template; every `KIND` is substituted with the detector kind. Default "[redacted:KIND]". */
  placeholder?: string
}

export interface Redaction {
  text: string
  findings: readonly Finding[]
  changed: boolean
}

export interface Redactor {
  redact(text: string): Redaction
  contains(text: string): boolean
  kinds(): readonly string[]
}

export const DEFAULT_PLACEHOLDER = "[redacted:KIND]"
export const PREVIEW_CHARS = 4

interface Detector {
  kind: string
  pattern: RegExp
}

interface Candidate {
  kind: string
  start: number
  end: number
  text: string
}

const ENTROPY_RUN = /[A-Za-z0-9+/=_-]{24,}/g
const ENTROPY_MIN_LENGTH = 24
const ENTROPY_THRESHOLD = 3.5

const BUILT_INS: readonly Detector[] = [
  { kind: "aws-access-key-id", pattern: /AKIA[0-9A-Z]{16}/g },
  {
    kind: "aws-secret-key",
    pattern: /(?<=(?:aws[_-]?)?secret[_-]?access[_-]?key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}\b/gi,
  },
  { kind: "bearer-token", pattern: /(?<=\bBearer\s+)[A-Za-z0-9._~+/-]{20,}/gi },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g },
  { kind: "github-token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "slack-token", pattern: /xox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "stripe-key", pattern: /[sr]k_live_[A-Za-z0-9]{16,}/g },
  {
    kind: "pem-private-key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { kind: "postgres-url", pattern: /postgres(?:ql)?:\/\/[^\s:@/"']+:[^\s@/"']+@[^\s"'`]+/g },
  { kind: "https-url-credentials", pattern: /https?:\/\/[^\s:@/"']+:[^\s@/"']+@[^\s"'`]+/g },
  { kind: "openai-key", pattern: /sk-[A-Za-z0-9]{20,}/g },
  { kind: "google-api-key", pattern: /AIza[0-9A-Za-z_-]{35}/g },
  {
    kind: "hex-secret",
    pattern:
      /(?<=\b(?:api[_-]?key|secret|token|password|passwd|pwd|key)\s*[=:]\s*["']?)[0-9a-fA-F]{32,}\b/gi,
  },
]

const ENTROPY_KIND = "entropy"

/** A `/g` clone so `lastIndex` on the caller's regex is never read or written. */
const cloneGlobal = (pattern: RegExp): RegExp => {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
  return new RegExp(pattern.source, flags)
}

const previewOf = (text: string): string => `${text.slice(0, PREVIEW_CHARS)}…`

/** Shannon entropy in bits per character. Chars are counted as UTF-16 code units, which is stable across engines. */
const entropyOf = (text: string): number => {
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) {
    const p = count / text.length
    bits -= p * Math.log2(p)
  }
  return bits
}

const collect = (text: string, detector: Detector, into: Candidate[]): void => {
  const pattern = cloneGlobal(detector.pattern)
  let match: RegExpExecArray | null = pattern.exec(text)
  while (match !== null) {
    const value = match[0]
    // A zero-length match cannot consume input; step over it or `exec` would spin forever.
    if (value.length === 0) {
      pattern.lastIndex = match.index + 1
      match = pattern.exec(text)
      continue
    }
    into.push({ kind: detector.kind, start: match.index, end: match.index + value.length, text: value })
    match = pattern.exec(text)
  }
}

const collectEntropy = (text: string, into: Candidate[]): void => {
  const pattern = cloneGlobal(ENTROPY_RUN)
  let match: RegExpExecArray | null = pattern.exec(text)
  while (match !== null) {
    const value = match[0]
    if (value.length >= ENTROPY_MIN_LENGTH && entropyOf(value) > ENTROPY_THRESHOLD) {
      into.push({ kind: ENTROPY_KIND, start: match.index, end: match.index + value.length, text: value })
    }
    match = pattern.exec(text)
  }
}

/**
 * Leftmost-longest: earlier starts win, then longer spans, then the lexicographically smaller kind so ties are stable.
 * A candidate that starts before the previous accepted end is dropped rather than split.
 */
const compare = (a: Candidate, b: Candidate): number => {
  if (a.start !== b.start) return a.start - b.start
  if (a.end !== b.end) return b.end - a.end
  // A specific detector always beats the entropy sweep when both claim the identical span.
  const rank = (kind: string): number => (kind === ENTROPY_KIND ? 1 : 0)
  if (rank(a.kind) !== rank(b.kind)) return rank(a.kind) - rank(b.kind)
  return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0
}

/**
 * Builds a redactor. With no options it applies the built-in detectors only, replaces matches with
 * `[redacted:KIND]` and never consults entropy, so `createRedactor()` is fully deterministic.
 */
export function createRedactor(options: RedactOptions = {}): Redactor {
  const placeholder = options.placeholder ?? DEFAULT_PLACEHOLDER
  const allowSet = new Set(options.allow ?? [])
  const entropy = options.entropy ?? false
  const detectors: readonly Detector[] = [
    ...BUILT_INS,
    ...(options.extra ?? []).map((entry) => ({ kind: entry.kind, pattern: entry.pattern })),
  ]

  const availableKinds = [...new Set(detectors.map((d) => d.kind)), ...(entropy ? [ENTROPY_KIND] : [])].sort()

  const render = (kind: string): string =>
    placeholder.includes("KIND") ? placeholder.split("KIND").join(kind) : placeholder

  const redact = (text: string): Redaction => {
    if (text.length === 0) return { text, findings: [], changed: false }

    const candidates: Candidate[] = []
    for (const detector of detectors) collect(text, detector, candidates)
    if (entropy) collectEntropy(text, candidates)
    if (candidates.length === 0) return { text, findings: [], changed: false }

    const kept: Candidate[] = []
    for (const candidate of candidates) if (!allowSet.has(candidate.text)) kept.push(candidate)
    if (kept.length === 0) return { text, findings: [], changed: false }
    kept.sort(compare)

    const findings: Finding[] = []
    let cursor = 0
    let output = ""
    for (const candidate of kept) {
      if (candidate.start < cursor) continue
      output += text.slice(cursor, candidate.start) + render(candidate.kind)
      findings.push({
        kind: candidate.kind,
        start: candidate.start,
        end: candidate.end,
        preview: previewOf(candidate.text),
      })
      cursor = candidate.end
    }
    if (findings.length === 0) return { text, findings: [], changed: false }

    output += text.slice(cursor)
    return { text: output, findings, changed: true }
  }

  return {
    redact,
    contains: (text: string) => redact(text).findings.length > 0,
    kinds: () => [...availableKinds],
  }
}
