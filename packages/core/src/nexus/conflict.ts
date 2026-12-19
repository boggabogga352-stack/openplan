/**
 * Claim-conflict engine for parallel subagent orchestration.
 *
 * Before a wave of subagents is launched the orchestrator declares which files each
 * task will read and write. This module turns those claims into a deterministic
 * conflict report plus a serialized wave plan, so two tasks that write the same file
 * never run at the same time. Everything here is pure and synchronous.
 */

export type ClaimMode = "read" | "write"

export type Claim = { task: string; path: string; mode: ClaimMode }

export type Conflict = {
  path: string
  tasks: string[]
  kind: "write-write" | "write-read"
  severity: "blocking" | "advisory"
}

export type ConflictPlan = { conflicts: Conflict[]; waves: string[][]; unsafe: string[]; summary: string }

/** Normalizes a repo-relative path: posix separators, no `./`, no `//`, no trailing slash. */
export const normalizePath = (path: string) => {
  const slashed = path.trim().replaceAll("\\", "/").replaceAll(/\/{2,}/g, "/")
  const stripped = slashed.replace(/^(\.\/)+/, "").replace(/\/+$/, "")
  return stripped === "." ? "" : stripped
}

type PathClaims = {
  path: string
  order: number
  writers: string[]
  readers: string[]
  tasks: string[]
}

const collect = (claims: ReadonlyArray<Claim>) => {
  const paths = new Map<string, PathClaims>()
  const tasks: string[] = []
  const unsafe: string[] = []
  for (const claim of claims) {
    const task = claim.task
    if (!tasks.includes(task)) tasks.push(task)
    const path = normalizePath(claim.path)
    if (path === "") {
      if (!unsafe.includes(task)) unsafe.push(task)
      continue
    }
    let entry = paths.get(path)
    if (entry === undefined) {
      entry = { path, order: paths.size, writers: [], readers: [], tasks: [] }
      paths.set(path, entry)
    }
    if (!entry.tasks.includes(task)) entry.tasks.push(task)
    const bucket = claim.mode === "write" ? entry.writers : entry.readers
    if (!bucket.includes(task)) bucket.push(task)
  }
  return { paths, tasks, unsafe }
}

const conflictsFrom = (paths: ReadonlyMap<string, PathClaims>) => {
  const ordered = [...paths.values()].sort((left, right) => left.order - right.order)
  const conflicts: Conflict[] = []
  for (const entry of ordered) {
    const writers = entry.writers
    if (writers.length >= 2) {
      const taskSet = new Set(writers)
      conflicts.push({
        path: entry.path,
        tasks: entry.tasks.filter((task) => taskSet.has(task)),
        kind: "write-write",
        severity: "blocking",
      })
      continue
    }
    const only = writers[0]
    if (only === undefined) continue
    const readers = entry.readers.filter((task) => task !== only)
    if (readers.length === 0) continue
    const involved = new Set([only, ...readers])
    conflicts.push({
      path: entry.path,
      tasks: entry.tasks.filter((task) => involved.has(task)),
      kind: "write-read",
      severity: "advisory",
    })
  }
  return conflicts
}

/** Reports every path touched by conflicting claims. Write/write beats write/read. */
export const detectConflicts = (claims: ReadonlyArray<Claim>): Conflict[] => conflictsFrom(collect(claims).paths)

const blockingPairs = (claims: ReadonlyArray<Claim>) => {
  const { paths } = collect(claims)
  const pairs = new Map<string, Set<string>>()
  const link = (left: string, right: string) => {
    const peer = pairs.get(left) ?? new Set<string>()
    peer.add(right)
    pairs.set(left, peer)
  }
  for (const entry of paths.values()) {
    const writers = entry.writers
    for (let index = 0; index < writers.length; index++) {
      for (let other = index + 1; other < writers.length; other++) {
        link(writers[index]!, writers[other]!)
        link(writers[other]!, writers[index]!)
      }
    }
  }
  return pairs
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/** Packs tasks into the fewest sequential waves with no blocking conflict inside a wave. */
export const planWaves = (claims: ReadonlyArray<Claim>): ConflictPlan => {
  const { tasks, unsafe } = collect(claims)
  const conflicts = detectConflicts(claims)
  const pairs = blockingPairs(claims)
  const waves: string[][] = []
  for (const task of tasks) {
    const peers = pairs.get(task) ?? new Set<string>()
    let placed = false
    for (const wave of waves) {
      if (!wave.some((member) => peers.has(member))) {
        wave.push(task)
        placed = true
        break
      }
    }
    if (!placed) waves.push([task])
  }
  const blocking = conflicts.filter((conflict) => conflict.severity === "blocking").length
  const advisory = conflicts.length - blocking
  const summary = `${plural(tasks.length, "task")} in ${plural(waves.length, "wave")} with ${plural(
    conflicts.length,
    "conflict",
  )} (${blocking} blocking, ${advisory} advisory${unsafe.length > 0 ? `, ${unsafe.length} unsafe` : ""})`
  return { conflicts, waves, unsafe, summary }
}

const CLAIM_LINE = /^\*\*\*\s+(?:Update|Add|Delete) File:\s*(.+?)\s*$/

/** Reads the `*** Update File:` / `*** Add File:` / `*** Delete File:` headers of a patch. */
export const claimsFromPatch = (task: string, patch: string): Claim[] => {
  const claims: Claim[] = []
  for (const line of patch.split("\n")) {
    const match = CLAIM_LINE.exec(line)
    if (match === null) continue
    const path = normalizePath(match[1]!)
    if (path === "") continue
    if (claims.some((claim) => claim.path === path && claim.mode === "write")) continue
    claims.push({ task, path, mode: "write" })
  }
  return claims
}
