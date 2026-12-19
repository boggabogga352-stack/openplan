/**
 * A self-describing registry of autonomy capabilities. Each capability declares what it consumes, what it produces, how
 * expensive it is, and which other capabilities it needs. The rest of the system can discover them, resolve the newest
 * version by id, inspect a deterministic dependency order, and health-check them at runtime.
 *
 * Registration pipeline (every stage returns a typed error instead of throwing):
 *
 *     define ──▶ normalize ──▶ duplicate? ──▶ unknown dependency? ──▶ cycle? ──▶ stored
 *
 * A capability is identified by `id@version`. Dependencies are named by id only, so a dependency may be satisfied by
 * any registered version of that id. `registerAll` validates a batch atomically: one bad member rejects the whole batch
 * and leaves the registry untouched.
 *
 * Health state machine, driven by `probe` and read through `health`:
 *
 *     unknown ──ok────▶ ok
 *     unknown ──fail──▶ down
 *     ok ──────fail───▶ degraded
 *     degraded ─fail──▶ down        (DEFAULT_DOWN_AFTER consecutive failures, 2)
 *     degraded ─ok────▶ ok
 *     down ─────ok────▶ ok
 *
 * `ok` means the last probe passed. `degraded` means it failed while a success is still on record and the failure streak
 * is shorter than `downAfter`. `down` means it has never passed, or its current failure streak reached `downAfter`.
 * `unknown` means it has never been probed.
 *
 * Ordering is deterministic everywhere: `graph`, `health` and `describe` all walk one topological order (dependencies
 * before dependents, ties broken by id and then by ascending version).
 */
export const CostClasses = ["cheap", "moderate", "expensive"] as const

export type CostClass = (typeof CostClasses)[number]

export const HealthStatuses = ["ok", "degraded", "down", "unknown"] as const

export type HealthStatus = (typeof HealthStatuses)[number]

/** Consecutive failed probes that turn a previously healthy capability `down`. */
export const DEFAULT_DOWN_AFTER = 2

export interface CapabilityInput {
  readonly id: string
  readonly version: string
  readonly summary: string
  readonly inputs: readonly string[]
  readonly outputs: readonly string[]
  readonly costClass: CostClass
  readonly dependsOn?: readonly string[]
}

/** A validated, immutable capability. Build one with `define`. */
export interface Capability {
  readonly id: string
  readonly version: string
  readonly summary: string
  readonly inputs: readonly string[]
  readonly outputs: readonly string[]
  readonly costClass: CostClass
  readonly dependsOn: readonly string[]
}

export type RegistryErrorReason =
  | "invalid-capability"
  | "invalid-id"
  | "invalid-version"
  | "invalid-summary"
  | "invalid-ports"
  | "invalid-cost-class"
  | "invalid-dependency"
  | "invalid-probe"
  | "duplicate"
  | "unknown-dependency"
  | "cycle"
  | "unknown-capability"

/** A registry failure. It is always returned inside a result and is never thrown. */
export class RegistryError extends Error {
  readonly _tag = "RegistryError"
  readonly reason: RegistryErrorReason
  readonly id: string | undefined

  constructor(reason: RegistryErrorReason, message: string, id?: string) {
    super(message)
    this.name = "RegistryError"
    this.reason = reason
    this.id = id
  }
}

export interface RegistrySuccess<T> {
  readonly ok: true
  readonly value: T
}

export interface RegistryFailure {
  readonly ok: false
  readonly error: RegistryError
}

export type RegistryResult<T> = RegistrySuccess<T> | RegistryFailure

/** One recorded probe. `error` is present only when the probe failed. */
export interface ProbeOutcome {
  readonly id: string
  readonly version: string
  readonly ok: boolean
  readonly latencyMs: number
  readonly at: number
  readonly error: string | null
}

export interface CapabilityHealth {
  readonly id: string
  readonly version: string
  readonly status: HealthStatus
  readonly lastOkAt: number | null
  readonly lastError: string | null
  readonly lastProbeAt: number | null
  readonly lastLatencyMs: number | null
  readonly probes: number
}

export interface RegistryOptions {
  /** Epoch-millisecond clock used for probe timestamps and latency. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Consecutive failures that make a capability `down`. Defaults to `DEFAULT_DOWN_AFTER`. */
  readonly downAfter?: number
}

export interface Registry {
  /** Validates and stores one capability. */
  readonly register: (capability: Capability) => RegistryResult<Capability>
  /** Validates and stores a batch atomically: all of it, or none of it. */
  readonly registerAll: (capabilities: readonly Capability[]) => RegistryResult<readonly Capability[]>
  /** The newest registered version of `id`. */
  readonly resolve: (id: string) => RegistryResult<Capability>
  /** Every capability, dependencies first, in a deterministic order. */
  readonly graph: () => readonly Capability[]
  /** A compact, deterministic text catalogue for an agent to read. */
  readonly describe: () => string
  /** Runs a probe callback and records its outcome and latency. Never rejects. */
  readonly probe: (id: string, run: () => unknown) => Promise<RegistryResult<ProbeOutcome>>
  /** Health for every registered capability, in `graph` order. */
  readonly health: () => readonly CapabilityHealth[]
}

interface ParsedVersion {
  readonly numbers: readonly number[]
  readonly prerelease: readonly string[]
}

interface ProbeRecord {
  probes: number
  streak: number
  everOk: boolean
  lastPassed: boolean | null
  lastOkAt: number | null
  lastError: string | null
  lastProbeAt: number | null
  lastLatencyMs: number | null
}

const VERSION_PATTERN = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/
const ID_PATTERN = /^[^\s@]+$/

const ok = <T>(value: T): RegistryResult<T> => ({ ok: true, value })

const fail = (reason: RegistryErrorReason, message: string, id?: string): RegistryFailure => ({
  ok: false,
  error: new RegistryError(reason, message, id),
})

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

function parseVersion(version: string): ParsedVersion | undefined {
  const match = VERSION_PATTERN.exec(version)
  if (!match) return undefined
  const numbers = match[1].split(".").map((part) => Number(part))
  if (numbers.some((part) => !Number.isSafeInteger(part))) return undefined
  const prerelease = match[2] === undefined ? [] : match[2].split(".")
  return { numbers, prerelease }
}

/**
 * Compares two versions by numeric segments, then by prerelease precedence (`1.0.0-rc.1 < 1.0.0`). Unparseable values
 * fall back to a string comparison so the registry stays total and deterministic.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return compareStrings(left, right)
  const width = Math.max(a.numbers.length, b.numbers.length)
  for (let index = 0; index < width; index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0)
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index]
    const rightPart = b.prerelease[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    const leftNumeric = /^\d+$/.test(leftPart)
    const rightNumeric = /^\d+$/.test(rightPart)
    if (leftNumeric && rightNumeric) {
      const difference = Number(leftPart) - Number(rightPart)
      if (difference !== 0) return difference < 0 ? -1 : 1
      continue
    }
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    if (leftPart !== rightPart) return compareStrings(leftPart, rightPart)
  }
  return 0
}

const compareCapabilities = (left: Capability, right: Capability): number =>
  compareStrings(left.id, right.id) || compareVersions(left.version, right.version)

const capabilityKey = (capability: Capability): string => `${capability.id}@${capability.version}`

function checkId(value: unknown): RegistryResult<string> {
  if (typeof value !== "string") return fail("invalid-id", `A capability id must be a string, not ${typeof value}`)
  const id = value.trim()
  if (id.length === 0) return fail("invalid-id", "A capability id must not be empty")
  if (!ID_PATTERN.test(id)) return fail("invalid-id", `Capability id "${id}" must not contain whitespace or "@"`, id)
  return ok(id)
}

function checkVersion(value: unknown, id: string): RegistryResult<string> {
  if (typeof value !== "string") return fail("invalid-version", `Capability "${id}" needs a version string`, id)
  const version = value.trim()
  if (parseVersion(version) === undefined) {
    return fail("invalid-version", `Capability "${id}" has an invalid version "${version}"`, id)
  }
  return ok(version)
}

function checkSummary(value: unknown, id: string): RegistryResult<string> {
  if (typeof value !== "string") return fail("invalid-summary", `Capability "${id}" needs a summary string`, id)
  const summary = value.trim().replace(/\s+/g, " ")
  if (summary.length === 0) return fail("invalid-summary", `Capability "${id}" needs a non-empty summary`, id)
  return ok(summary)
}

function checkPorts(value: unknown, field: "inputs" | "outputs", id: string): RegistryResult<readonly string[]> {
  if (!Array.isArray(value)) {
    return fail("invalid-ports", `Capability "${id}" needs ${field} as an array of names`, id)
  }
  const seen = new Set<string>()
  const ports: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return fail("invalid-ports", `Capability "${id}" has a blank ${field} entry`, id)
    }
    const port = entry.trim()
    if (seen.has(port)) return fail("invalid-ports", `Capability "${id}" repeats the ${field} entry "${port}"`, id)
    seen.add(port)
    ports.push(port)
  }
  return ok(Object.freeze(ports))
}

function checkCostClass(value: unknown, id: string): RegistryResult<CostClass> {
  if (typeof value !== "string" || !(CostClasses as readonly string[]).includes(value)) {
    return fail(
      "invalid-cost-class",
      `Capability "${id}" needs a cost class of ${CostClasses.join(", ")}, not ${String(value)}`,
      id,
    )
  }
  return ok(value as CostClass)
}

function checkDependencies(value: unknown, id: string): RegistryResult<readonly string[]> {
  if (value === undefined) return ok(Object.freeze([]))
  if (!Array.isArray(value)) return fail("invalid-dependency", `Capability "${id}" needs dependsOn as an array`, id)
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string") {
      return fail("invalid-dependency", `Capability "${id}" has a non-string dependency`, id)
    }
    const dependency = entry.trim()
    if (dependency.length === 0 || !ID_PATTERN.test(dependency)) {
      return fail("invalid-dependency", `Capability "${id}" has an invalid dependency "${entry}"`, id)
    }
    seen.add(dependency)
  }
  return ok(Object.freeze([...seen].sort(compareStrings)))
}

function normalize(input: CapabilityInput): RegistryResult<Capability> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return fail("invalid-capability", "A capability must be an object")
  }
  const id = checkId(input.id)
  if (!id.ok) return id
  const version = checkVersion(input.version, id.value)
  if (!version.ok) return version
  const summary = checkSummary(input.summary, id.value)
  if (!summary.ok) return summary
  const inputs = checkPorts(input.inputs, "inputs", id.value)
  if (!inputs.ok) return inputs
  const outputs = checkPorts(input.outputs, "outputs", id.value)
  if (!outputs.ok) return outputs
  const costClass = checkCostClass(input.costClass, id.value)
  if (!costClass.ok) return costClass
  const dependsOn = checkDependencies(input.dependsOn, id.value)
  if (!dependsOn.ok) return dependsOn
  const capability: Capability = Object.freeze({
    id: id.value,
    version: version.value,
    summary: summary.value,
    inputs: inputs.value,
    outputs: outputs.value,
    costClass: costClass.value,
    dependsOn: dependsOn.value,
  })
  return ok(capability)
}

/** Validates a capability description and returns an immutable capability, or a typed error. */
export function define(input: CapabilityInput): RegistryResult<Capability> {
  return normalize(input)
}

function findCycle(
  dependencies: (id: string) => readonly string[],
  ids: readonly string[],
): readonly string[] | undefined {
  const marks = new Map<string, "visiting" | "done">()
  const stack: string[] = []
  const visit = (id: string): readonly string[] | undefined => {
    const mark = marks.get(id)
    if (mark === "done") return undefined
    if (mark === "visiting") {
      const start = stack.indexOf(id)
      return [...stack.slice(start), id]
    }
    marks.set(id, "visiting")
    stack.push(id)
    for (const dependency of dependencies(id)) {
      const cycle = visit(dependency)
      if (cycle) return cycle
    }
    stack.pop()
    marks.set(id, "done")
    return undefined
  }
  for (const id of ids) {
    const cycle = visit(id)
    if (cycle) return cycle
  }
  return undefined
}

function describeError(value: unknown): string {
  if (value instanceof Error) return value.message || value.name
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function blankRecord(): ProbeRecord {
  return {
    probes: 0,
    streak: 0,
    everOk: false,
    lastPassed: null,
    lastOkAt: null,
    lastError: null,
    lastProbeAt: null,
    lastLatencyMs: null,
  }
}

/**
 * Creates an empty registry. Options only shape probing (`now`, `downAfter`); an invalid option falls back to its
 * default instead of throwing.
 */
export function makeRegistry(options: RegistryOptions = {}): Registry {
  const clock = typeof options.now === "function" ? options.now : Date.now
  const requestedDownAfter = options.downAfter
  const downAfter =
    requestedDownAfter !== undefined && Number.isInteger(requestedDownAfter) && requestedDownAfter >= 1
      ? requestedDownAfter
      : DEFAULT_DOWN_AFTER
  const stored = new Map<string, Capability>()
  const evidence = new Map<string, ProbeRecord>()

  const readClock = (): number => {
    try {
      const value = clock()
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  function registerAll(capabilities: readonly Capability[]): RegistryResult<readonly Capability[]> {
    if (!Array.isArray(capabilities)) return fail("invalid-capability", "registerAll needs an array of capabilities")
    const batch = new Map<string, Capability>()
    for (const candidate of capabilities) {
      const normalized = normalize(candidate as CapabilityInput)
      if (!normalized.ok) return normalized
      const key = capabilityKey(normalized.value)
      if (batch.has(key) || stored.has(key)) {
        return fail("duplicate", `Capability "${key}" is already registered`, normalized.value.id)
      }
      batch.set(key, normalized.value)
    }

    const known = new Set<string>()
    for (const capability of stored.values()) known.add(capability.id)
    for (const capability of batch.values()) known.add(capability.id)
    for (const capability of batch.values()) {
      for (const dependency of capability.dependsOn) {
        if (known.has(dependency)) continue
        return fail(
          "unknown-dependency",
          `Capability "${capability.id}@${capability.version}" depends on unknown "${dependency}"`,
          dependency,
        )
      }
    }

    const edges = new Map<string, Set<string>>()
    for (const capability of [...stored.values(), ...batch.values()]) {
      const dependencies = edges.get(capability.id) ?? new Set<string>()
      for (const dependency of capability.dependsOn) dependencies.add(dependency)
      edges.set(capability.id, dependencies)
    }
    const ids = [...edges.keys()].sort(compareStrings)
    const cycle = findCycle((id) => [...(edges.get(id) ?? [])].sort(compareStrings), ids)
    if (cycle) {
      return fail("cycle", `Capability dependency cycle: ${cycle.join(" -> ")}`, cycle[0])
    }

    for (const [key, capability] of batch) stored.set(key, capability)
    return ok(Object.freeze([...batch.values()].sort(compareCapabilities)))
  }

  function register(capability: Capability): RegistryResult<Capability> {
    const result = registerAll([capability])
    if (!result.ok) return result
    return ok(result.value[0])
  }

  function resolve(id: string): RegistryResult<Capability> {
    if (typeof id !== "string") return fail("invalid-id", `A capability id must be a string, not ${typeof id}`)
    const wanted = id.trim()
    if (wanted.length === 0) return fail("invalid-id", "A capability id must not be empty")
    let latest: Capability | undefined
    for (const capability of stored.values()) {
      if (capability.id !== wanted) continue
      if (latest === undefined || compareVersions(capability.version, latest.version) > 0) latest = capability
    }
    if (latest === undefined) {
      return fail("unknown-capability", `No capability is registered under "${wanted}"`, wanted)
    }
    return ok(latest)
  }

  function graph(): readonly Capability[] {
    const capabilities = [...stored.values()].sort(compareCapabilities)
    const byId = new Map<string, Capability[]>()
    const dependencies = new Map<string, Set<string>>()
    for (const capability of capabilities) {
      const versions = byId.get(capability.id) ?? []
      versions.push(capability)
      byId.set(capability.id, versions)
      const edges = dependencies.get(capability.id) ?? new Set<string>()
      for (const dependency of capability.dependsOn) edges.add(dependency)
      dependencies.set(capability.id, edges)
    }
    const ids = [...byId.keys()].sort(compareStrings)
    const placed = new Set<string>()
    const order: string[] = []
    while (order.length < ids.length) {
      const next = ids.find(
        (id) => !placed.has(id) && [...(dependencies.get(id) ?? [])].every((dependency) => placed.has(dependency)),
      )
      if (next === undefined) {
        for (const id of ids) {
          if (placed.has(id)) continue
          placed.add(id)
          order.push(id)
        }
        break
      }
      placed.add(next)
      order.push(next)
    }
    const ordered: Capability[] = []
    for (const id of order) ordered.push(...(byId.get(id) ?? []))
    return Object.freeze(ordered)
  }

  function statusOf(record: ProbeRecord | undefined): HealthStatus {
    if (record === undefined || record.probes === 0) return "unknown"
    if (record.lastPassed === true) return "ok"
    if (!record.everOk) return "down"
    return record.streak >= downAfter ? "down" : "degraded"
  }

  function health(): readonly CapabilityHealth[] {
    const entries = graph().map((capability) => {
      const record = evidence.get(capabilityKey(capability))
      const view: CapabilityHealth = Object.freeze({
        id: capability.id,
        version: capability.version,
        status: statusOf(record),
        lastOkAt: record?.lastOkAt ?? null,
        lastError: record?.lastError ?? null,
        lastProbeAt: record?.lastProbeAt ?? null,
        lastLatencyMs: record?.lastLatencyMs ?? null,
        probes: record?.probes ?? 0,
      })
      return view
    })
    return Object.freeze(entries)
  }

  function describe(): string {
    const ordered = graph()
    const ids = new Set(ordered.map((capability) => capability.id))
    const lines = [`capabilities: ${ordered.length} (${ids.size} ids)`]
    for (const capability of ordered) {
      const dependencies = capability.dependsOn.map((dependency) => {
        const resolved = resolve(dependency)
        return resolved.ok ? `${dependency}@${resolved.value.version}` : dependency
      })
      lines.push("")
      lines.push(`${capability.id}@${capability.version} [${capability.costClass}] — ${capability.summary}`)
      lines.push(`  in:  ${capability.inputs.length === 0 ? "none" : capability.inputs.join(", ")}`)
      lines.push(`  out: ${capability.outputs.length === 0 ? "none" : capability.outputs.join(", ")}`)
      lines.push(`  depends: ${dependencies.length === 0 ? "none" : dependencies.join(", ")}`)
    }
    return lines.join("\n")
  }

  async function probe(id: string, run: () => unknown): Promise<RegistryResult<ProbeOutcome>> {
    const target = resolve(id)
    if (!target.ok) return target
    const capability = target.value
    if (typeof run !== "function") {
      return fail("invalid-probe", `Probe for "${capability.id}" needs a callback`, capability.id)
    }
    const started = readClock()
    let passed = true
    let error: string | null = null
    try {
      await run()
    } catch (caught) {
      passed = false
      error = describeError(caught)
    }
    const at = readClock()
    const latencyMs = Math.max(0, at - started)
    const key = capabilityKey(capability)
    const record = evidence.get(key) ?? blankRecord()
    record.probes += 1
    record.lastProbeAt = at
    record.lastLatencyMs = latencyMs
    record.lastPassed = passed
    if (passed) {
      record.everOk = true
      record.streak = 0
      record.lastOkAt = at
      record.lastError = null
    } else {
      record.streak += 1
      record.lastError = error
    }
    evidence.set(key, record)
    const outcome: ProbeOutcome = Object.freeze({
      id: capability.id,
      version: capability.version,
      ok: passed,
      latencyMs,
      at,
      error,
    })
    return ok(outcome)
  }

  return { register, registerAll, resolve, graph, describe, probe, health }
}
