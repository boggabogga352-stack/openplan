/** Kinds of claim the extractor recognises. The kind encodes the value a checker needs. */
export const ClaimKinds = [
  "testsPass",
  "typecheckPass",
  "fileExists",
  "lineRef",
  "commandRan",
  "count",
  "url",
  "version",
] as const

export type ClaimKind = (typeof ClaimKinds)[number]

/** A sentence of the source, with its position so claims stay in document order. */
export interface Sentence {
  readonly text: string
  /** Zero-based position among the sentences of the source. */
  readonly index: number
  /** Character offset of the trimmed sentence in the source. */
  readonly start: number
}

interface ClaimBase {
  /** The trimmed sentence the claim was found in. */
  readonly sentence: string
  readonly sentenceIndex: number
  /** Character offset of the match in the source. */
  readonly start: number
  /** 0..1, fixed per pattern and context; never random. */
  readonly confidence: number
}

export interface TestsPassClaim extends ClaimBase {
  readonly kind: "testsPass"
}

export interface TypecheckPassClaim extends ClaimBase {
  readonly kind: "typecheckPass"
}

export interface FileExistsClaim extends ClaimBase {
  readonly kind: "fileExists"
  readonly path: string
}

export interface LineRefClaim extends ClaimBase {
  readonly kind: "lineRef"
  readonly path: string
  readonly line: number
}

export interface CommandRanClaim extends ClaimBase {
  readonly kind: "commandRan"
  readonly command: string
}

export interface CountClaim extends ClaimBase {
  readonly kind: "count"
  readonly count: number
  readonly unit: string
}

export interface UrlClaim extends ClaimBase {
  readonly kind: "url"
  readonly url: string
}

export interface VersionClaim extends ClaimBase {
  readonly kind: "version"
  readonly version: string
}

export type Claim =
  | TestsPassClaim
  | TypecheckPassClaim
  | FileExistsClaim
  | LineRefClaim
  | CommandRanClaim
  | CountClaim
  | UrlClaim
  | VersionClaim

/** Checkers a result can name as its evidence source. */
export const Checkers = ["testResult", "typecheckResult", "fileExists", "readFileLine", "commandRan"] as const

export type Checker = (typeof Checkers)[number]

export const CheckStatuses = ["verified", "unverified", "failed"] as const

/**
 * `failed` means the environment contradicted the claim (the test run failed, the line is missing, the command is not
 * in the log). `unverified` means no checker could decide it. There is no fourth state: absence of a checker never
 * becomes `verified`.
 */
export type CheckStatus = (typeof CheckStatuses)[number]

export interface CheckResult {
  readonly claim: Claim
  readonly status: CheckStatus
  /** Human-readable justification, quoting the checker output when there is any. */
  readonly evidence: string
  readonly checker: Checker | null
}

/** What a test or typecheck checker reports back. */
export interface Outcome {
  readonly passed: boolean
  /** Number of tests that ran, when the checker knows it. */
  readonly total?: number
  /** Number of failing tests, when the checker knows it. */
  readonly failed?: number
  readonly detail?: string
}

/**
 * Everything a checker may look at. Every callback is optional: a claim whose checker is missing stays `unverified`.
 * Callbacks may be sync or async, and a callback that throws only downgrades its claim to `unverified`.
 */
export interface VerifyEnv {
  readonly fileExists?: (path: string) => boolean | Promise<boolean>
  /** Returns the text of an existing line, `""` for a blank line, and `null`/`undefined` when the line is missing. */
  readonly readFileLine?: (path: string, line: number) => string | null | undefined | Promise<string | null | undefined>
  /** Whether the exact command appears in the run log. */
  readonly commandRan?: (command: string) => boolean | Promise<boolean>
  readonly testResult?: () => Outcome | Promise<Outcome>
  readonly typecheckResult?: () => Outcome | Promise<Outcome>
}

export interface AuditSummary {
  readonly verified: number
  readonly unverified: number
  /** Claims the environment contradicted. */
  readonly contradicted: number
  readonly total: number
  /** `verified / total`, rounded to four decimals; `0` when there are no claims. */
  readonly score: number
}

/** An absolute quantity word that no checker can bound because the sentence has no numeric count. */
export interface VagueFlag {
  readonly quantifier: string
  readonly sentence: string
  readonly sentenceIndex: number
}

export interface Audit {
  /** Every claim with its verdict, in document order. */
  readonly claims: readonly CheckResult[]
  readonly summary: AuditSummary
  /** Exact sentences whose claims have no evidence, de-duplicated, in document order. */
  readonly missingEvidence: readonly string[]
  /** Vague quantifiers (`all`, `every`, `100%`, ...) used without a count claim in the same sentence. */
  readonly flagged: readonly VagueFlag[]
}