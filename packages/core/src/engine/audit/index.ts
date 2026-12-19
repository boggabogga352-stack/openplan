/**
 * Append-only, hash-chained audit log for privileged actions.
 *
 * The module answers "what privileged thing happened, in what order, and has the record been changed since?" Every
 * entry carries a monotonic `seq`, the previous entry's hash, and its own FNV-1a 64-bit hash over a canonical line.
 * Editing a field, reordering detail keys, or splicing out a middle entry breaks the chain at a recomputable index.
 *
 * Invariants: the chain is linear (`head()` is always the hash the next entry extends), `redact` runs before hashing
 * so a secret never enters the chain or the retained entries, and at most `capacity` entries are kept while
 * `dropped()` counts what left the window. Hashing is dependency-free and deterministic; time comes from `now`,
 * never from the clock, so replaying the same appends reproduces the same hex digests.
 *
 *     const log = createAuditLog({ capacity: 100, now: () => 1_700_000_000_000 })
 *     log.append({ actor: "agent", action: "shell.exec", subject: "rm -rf build", outcome: "allow" })
 *     log.verify() // { ok: true, length: 1 }
 */
export interface AuditEntry {
  seq: number
  at: number
  actor: string
  action: string
  subject: string
  outcome: "allow" | "deny" | "error"
  detail?: Readonly<Record<string, string | number | boolean>>
}

export interface RecordedEntry extends AuditEntry {
  prev: string
  hash: string
}

export interface AuditOptions {
  /** Retained entries. Default 500; must be a positive integer. */
  capacity?: number
  /** Time source for `at` when an append omits it. Default `() => 0`. */
  now?: () => number
  /** Rewrites an entry before it is hashed and stored, so secrets never enter the chain. */
  redact?: (entry: AuditEntry) => AuditEntry
  /** Mixed into the genesis `prev`, separating logs that share a chain shape. */
  seed?: string
}

export type VerifyResult =
  | { ok: true; length: number }
  | { ok: false; brokenAt: number; expected: string; actual: string }

export interface AuditLog {
  append(entry: Omit<AuditEntry, "seq" | "at"> & { at?: number }): RecordedEntry
  entries(): readonly RecordedEntry[]
  verify(): VerifyResult
  head(): string
  size(): number
  dropped(): number
  export(): readonly RecordedEntry[]
}

const DEFAULT_CAPACITY = 500
const GENESIS = "0".repeat(16)
const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const MASK = 0xffffffffffffffffn
const encoder = new TextEncoder()

/** Create an empty log. See the module comment for behaviour and defaults. */
export function createAuditLog(options: AuditOptions = {}): AuditLog {
  const capacity = options.capacity ?? DEFAULT_CAPACITY
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new TypeError(`capacity must be a positive integer, got ${String(capacity)}`)
  }
  const now = options.now ?? (() => 0)
  const redact = options.redact
  const genesis = options.seed === undefined ? GENESIS : fnv1a64(`${GENESIS}|${options.seed}`)

  const retained: RecordedEntry[] = []
  let nextSeq = 1
  let head = genesis
  let dropped = 0

  function append(input: Omit<AuditEntry, "seq" | "at"> & { at?: number }): RecordedEntry {
    const at = input.at ?? now()
    const submitted: AuditEntry = {
      seq: nextSeq,
      at,
      actor: input.actor,
      action: input.action,
      subject: input.subject,
      outcome: input.outcome,
      ...(input.detail ? { detail: { ...input.detail } } : {}),
    }
    const entry = redact ? redact(submitted) : submitted
    const hash = hashEntry(head, entry)
    const recorded: RecordedEntry = {
      ...entry,
      detail: entry.detail ? { ...entry.detail } : undefined,
      prev: head,
      hash,
    }
    if (recorded.detail === undefined) delete recorded.detail
    retained.push(recorded)
    if (retained.length > capacity) {
      retained.shift()
      dropped += 1
    }
    nextSeq = Math.max(nextSeq, entry.seq) + 1
    head = hash
    return cloneEntry(recorded)
  }

  return {
    append,
    entries: () => retained.map(cloneEntry),
    verify: () => verifyChain(retained, dropped === 0 ? genesis : undefined),
    head: () => head,
    size: () => retained.length,
    dropped: () => dropped,
    export: () => retained.map(cloneEntry),
  }
}

/**
 * Recompute a chain over entries that were produced elsewhere, for example a log read back from storage. The first
 * entry is trusted to anchor the chain through its own `prev` unless an `anchor` is supplied, matching how a log that
 * has already dropped its oldest entries still verifies.
 */
export function verifyChain(entries: readonly RecordedEntry[], anchor?: string): VerifyResult {
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    const recomputed = hashEntry(entry.prev, entry)
    if (recomputed !== entry.hash) return { ok: false, brokenAt: index, expected: recomputed, actual: entry.hash }
    if (index === 0) {
      if (anchor !== undefined && entry.prev !== anchor) {
        return { ok: false, brokenAt: 0, expected: anchor, actual: entry.prev }
      }
      continue
    }
    const previous = entries[index - 1]!
    if (entry.prev !== previous.hash) return { ok: false, brokenAt: index, expected: previous.hash, actual: entry.prev }
    if (entry.seq !== previous.seq + 1) {
      return { ok: false, brokenAt: index, expected: String(previous.seq + 1), actual: String(entry.seq) }
    }
  }
  return { ok: true, length: entries.length }
}

/** FNV-1a over the canonical line for `entry`, as 16 lowercase hex characters. */
function hashEntry(prev: string, entry: AuditEntry): string {
  const line = `${prev}|${entry.seq}|${entry.at}|${entry.actor}|${entry.action}|${entry.subject}|${entry.outcome}|` +
    canonicalDetail(entry.detail)
  return fnv1a64(line)
}

function canonicalDetail(detail: AuditEntry["detail"]): string {
  if (!detail) return ""
  const pairs = Object.keys(detail)
    .sort(compareStrings)
    .map((key) => [key, detail[key]] as const)
  return JSON.stringify(pairs)
}

function fnv1a64(input: string): string {
  let hash = FNV_OFFSET
  for (const byte of encoder.encode(input)) {
    hash ^= BigInt(byte)
    hash = (hash * FNV_PRIME) & MASK
  }
  return hash.toString(16).padStart(16, "0")
}

function cloneEntry(entry: RecordedEntry): RecordedEntry {
  const copy: RecordedEntry = { ...entry, prev: entry.prev, hash: entry.hash }
  copy.detail = entry.detail ? { ...entry.detail } : undefined
  if (copy.detail === undefined) delete copy.detail
  return copy
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}
