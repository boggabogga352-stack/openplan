/** The failure families the recovery planner can reason about. */
export const Classes = [
  "transient",
  "permission",
  "invalid-input",
  "not-found",
  "conflict",
  "exhausted",
  "unknown",
] as const

export type Class = (typeof Classes)[number]

/** One observed failure, as reported by a tool, provider call, or shell command. */
export interface Failure {
  /** The raw error text. Rules match against this, lowered internally. */
  readonly message: string
  /** An optional machine code, such as `EACCES`, `ETIMEDOUT`, or an HTTP status as a string. */
  readonly kind?: string
  /** Which attempt just failed, 1-based. */
  readonly attempt: number
  /** The tool or operation that failed, used in guidance. */
  readonly toolName?: string
}

export interface Classification {
  readonly class: Class
  /** How sure the rules are, 0..1. Exact code/status matches score higher than prose matches. */
  readonly confidence: number
  /** The id of the rule that produced this classification, for observability. */
  readonly matched: string
  readonly attempt: number
  readonly toolName?: string
  readonly message: string
}

interface Rule {
  readonly id: string
  readonly class: Class
  readonly kinds?: readonly string[]
  readonly statuses?: readonly number[]
  readonly patterns?: readonly RegExp[]
  /** Confidence when only prose matches, or when nothing but the class default applies. */
  readonly confidence: number
}

const MATCH_CONFIDENCE = 0.75
const EXACT_CONFIDENCE = 0.95

// Order is precedence: the first rule that matches wins. Safety-critical families come first so a
// message that also contains a transient word ("403 ... try again") is still treated as permission.
const RULES: readonly Rule[] = [
  {
    id: "permission-denied",
    class: "permission",
    kinds: ["EACCES", "EPERM", "EROFS", "EISDIR"],
    statuses: [401, 403, 407],
    patterns: [
      /permission denied/i,
      /access (?:is )?denied/i,
      /not permitted/i,
      /unauthori[sz]ed/i,
      /forbidden/i,
      /requires? (?:authentication|authori[sz]ation|approval|consent)/i,
      /approval (?:is )?(?:required|needed)/i,
      /(?:missing|expired|invalid|revoked) (?:credential|credentials|token|api key)/i,
      /login required/i,
      /not (?:logged|signed) in/i,
      /insufficient (?:privileges|scope|permissions)/i,
    ],
    confidence: 0.85,
  },
  {
    id: "oversized-input",
    class: "invalid-input",
    kinds: ["E2BIG", "EMSGSIZE", "EFBIG"],
    statuses: [413, 414, 431],
    patterns: [
      /payload too large/i,
      /request entity too large/i,
      /(?:body|input|argument|prompt|message)s? (?:is |are )?too (?:large|long|big)/i,
      /(?:exceeds?|exceeded) (?:the )?(?:maximum |max )?(?:size|length|token|character) limit/i,
      /context (?:window|length)/i,
      /max(?:imum)? (?:context|tokens?) (?:length |window )?(?:exceeded|reached|too)/i,
      /too many tokens/i,
      /truncat(?:e|ed|ion) (?:required|needed)/i,
      /(?:input|prompt) (?:is )?too long/i,
    ],
    confidence: 0.85,
  },
  {
    id: "resource-exhausted",
    class: "exhausted",
    kinds: ["ENOSPC", "ENOMEM", "EMFILE", "ENFILE", "EDQUOT"],
    statuses: [402, 507],
    patterns: [
      /out of memory/i,
      /\bOOM\b/i,
      /no space left/i,
      /disk (?:is )?full/i,
      /quota (?:exceeded|exhausted|reached)/i,
      /(?:budget|retry budget|credit|credits) (?:exceeded|exhausted|spent|reached)/i,
      /resource (?:exhausted|limit reached)/i,
      /too many (?:open files|processes)/i,
      /storage (?:full|exhausted)/i,
    ],
    confidence: 0.85,
  },
  {
    id: "not-found",
    class: "not-found",
    kinds: ["ENOENT", "ENOTDIR", "ENODEV", "ESRCH"],
    statuses: [404, 410],
    patterns: [
      /no such file or directory/i,
      /no such file/i,
      /does not exist/i,
      /not found/i,
      /could not (?:find|locate)/i,
      /cannot (?:find|locate)/i,
      /unknown (?:tool|command|path|file|agent|model)/i,
      /missing (?:file|path|target|tool|command)/i,
      /unrecognized (?:tool|command)/i,
    ],
    confidence: 0.85,
  },
  {
    id: "conflict",
    class: "conflict",
    kinds: ["EEXIST", "EBUSY", "ETXTBSY", "ENOTEMPTY"],
    statuses: [409, 412, 423],
    patterns: [
      /already exists/i,
      /merge conflict/i,
      /resolve (?:the )?conflict/i,
      /(?:file|resource|state) (?:has )?changed (?:on disk|since)/i,
      /concurrent(?:ly)? (?:modified|updated|write)/i,
      /stale (?:state|data|read|snapshot|lock)/i,
      /(?:lock|lockfile) (?:is )?(?:held|taken|busy)/i,
      /(?:index|worktree) is (?:dirty|locked)/i,
      /would overwrite/i,
      /racing (?:write|update)/i,
    ],
    confidence: 0.8,
  },
  {
    id: "invalid-input",
    class: "invalid-input",
    kinds: ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPROTO", "EILSEQ"],
    statuses: [400, 405, 406, 415, 422],
    patterns: [
      /\binvalid\b/i,
      /malformed/i,
      /schema (?:validation|error)/i,
      /validation (?:error|failed)/i,
      /unexpected token/i,
      /(?:failed to |cannot |could not )?parse\b/i,
      /bad request/i,
      /(?:unknown|unexpected|unsupported) (?:argument|option|parameter|value|field)/i,
      /missing (?:required|mandatory) (?:argument|parameter|field)/i,
      /(?:wrong|unexpected) (?:type|shape)/i,
      /must be (?:a|an|one of|provided)/i,
    ],
    confidence: 0.8,
  },
  {
    id: "rate-limited",
    class: "transient",
    statuses: [429],
    patterns: [
      /rate.?limit/i,
      /too many requests/i,
      /slow down/i,
      /throttl(?:e|ed|ing)/i,
      /try again (?:later|in)/i,
    ],
    confidence: 0.9,
  },
  {
    id: "unreachable",
    class: "transient",
    kinds: ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENETDOWN", "ENOTFOUND"],
    statuses: [502, 503, 504, 529],
    patterns: [
      /timed? ?out/i,
      /timeout/i,
      /socket hang up/i,
      /connection (?:reset|refused|closed|lost|dropped)/i,
      /network (?:error|unreachable|is down)/i,
      /temporarily unavailable/i,
      /service unavailable/i,
      /bad gateway/i,
      /gateway timeout/i,
      /internal server error/i,
      /server (?:error|overloaded)/i,
      /upstream (?:error|failure)/i,
      /(?:host|name) (?:not found|unreachable)/i,
      /please try again/i,
    ],
    confidence: 0.85,
  },
]

const FALLBACK: Rule = {
  id: "fallback",
  class: "unknown",
  confidence: 0.1,
}

function codes(failure: Failure) {
  const haystack = `${failure.kind ?? ""} ${failure.message}`
  const found = new Set<string>()
  for (const token of haystack.split(/[^A-Za-z0-9_]+/)) {
    if (!token) continue
    const upper = token.toUpperCase()
    if (/^E[A-Z0-9]{2,}$/.test(upper)) found.add(upper)
  }
  return found
}

function statuses(failure: Failure) {
  const haystack = `${failure.kind ?? ""} ${failure.message}`
  const found = new Set<number>()
  for (const match of haystack.matchAll(/\b([45]\d{2})\b/g)) {
    const value = Number(match[1])
    if (Number.isInteger(value)) found.add(value)
  }
  return found
}

function match(rule: Rule, failure: Failure) {
  const kindHit = rule.kinds?.some((kind) => codes(failure).has(kind.toUpperCase())) ?? false
  const statusHit = rule.statuses?.some((status) => statuses(failure).has(status)) ?? false
  const proseHit = rule.patterns?.some((pattern) => pattern.test(failure.message)) ?? false
  const exact = kindHit || statusHit
  if (!exact && !proseHit) return undefined
  return {
    confidence: exact && proseHit ? EXACT_CONFIDENCE : exact ? rule.confidence + 0.05 : MATCH_CONFIDENCE,
  }
}

/**
 * Classify a failure into one taxonomy family. Purely rule-driven: the same failure always yields
 * the same class, confidence, and rule id, with no model call and no randomness.
 */
export function classify(failure: Failure): Classification {
  const attempt = Number.isFinite(failure.attempt) ? Math.max(1, Math.trunc(failure.attempt)) : 1
  const base = {
    attempt,
    message: failure.message,
    ...(failure.toolName === undefined ? {} : { toolName: failure.toolName }),
  }
  for (const rule of RULES) {
    const hit = match(rule, failure)
    if (hit === undefined) continue
    return {
      ...base,
      class: rule.class,
      confidence: Math.min(1, Math.round(hit.confidence * 100) / 100),
      matched: rule.id,
    }
  }
  return { ...base, class: FALLBACK.class, confidence: FALLBACK.confidence, matched: FALLBACK.id }
}

export const rules = RULES