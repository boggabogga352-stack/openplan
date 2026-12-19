import { describe, expect, test } from "bun:test"
import {
  compareVersions,
  define,
  makeRegistry,
  RegistryError,
  type Capability,
  type CapabilityHealth,
  type Registry,
  type RegistryResult,
} from "@openplan/core/autonomy/registry/index"

function build(id: string, version: string, extra: Partial<Capability> = {}): Capability {
  const result = define({
    id,
    version,
    summary: `${id} ${version}`,
    inputs: [],
    outputs: [],
    costClass: "cheap",
    ...extra,
  })
  if (!result.ok) throw new Error(`define failed: ${result.error.message}`)
  return result.value
}

function accepted<T>(result: RegistryResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, got ${result.error.reason}: ${result.error.message}`)
  return result.value
}

function refused<T>(result: RegistryResult<T>): RegistryError {
  if (result.ok) throw new Error("Expected a RegistryError")
  return result.error
}

function healthOf(registry: Registry, id: string, version: string): CapabilityHealth {
  const entry = registry.health().find((item) => item.id === id && item.version === version)
  if (!entry) throw new Error(`No health entry for ${id}@${version}`)
  return entry
}

describe("Autonomy capability registry", () => {
  test("registers a defined capability and reports it in describe", () => {
    const registry = makeRegistry()
    const capability = build("planner", "1.0.0", {
      summary: "Turns a goal into an ordered plan",
      inputs: ["goal", "budget"],
      outputs: ["plan"],
      costClass: "moderate",
    })

    expect(accepted(registry.register(capability))).toEqual(capability)
    expect(registry.graph()).toEqual([capability])

    const catalogue = registry.describe()
    expect(catalogue).toContain("planner@1.0.0")
    expect(catalogue).toContain("moderate")
    expect(catalogue).toContain("goal, budget")
    expect(catalogue).toContain("Turns a goal into an ordered plan")
  })

  test("rejects a duplicate id and version without changing the registry", () => {
    const registry = makeRegistry()
    accepted(registry.register(build("planner", "1.0.0")))

    const error = refused(registry.register(build("planner", "1.0.0", { summary: "another one" })))
    expect(error).toBeInstanceOf(RegistryError)
    expect(error.reason).toBe("duplicate")
    expect(registry.graph()).toHaveLength(1)
    expect(registry.graph()[0]?.summary).toBe("planner 1.0.0")
  })

  test("rejects an unknown dependency and leaves the registry empty", () => {
    const registry = makeRegistry()
    const error = refused(registry.register(build("planner", "1.0.0", { dependsOn: ["ghost"] })))

    expect(error.reason).toBe("unknown-dependency")
    expect(error.id).toBe("ghost")
    expect(registry.graph()).toEqual([])
  })

  test("rejects a self dependency as a cycle", () => {
    const registry = makeRegistry()
    const error = refused(registry.register(build("loop", "1.0.0", { dependsOn: ["loop"] })))

    expect(error.reason).toBe("cycle")
    expect(registry.graph()).toEqual([])
  })

  test("rejects a cycle inside an atomic batch and keeps nothing from it", () => {
    const registry = makeRegistry()
    const result = registry.registerAll([
      build("alpha", "1.0.0", { dependsOn: ["beta"] }),
      build("beta", "1.0.0", { dependsOn: ["alpha"] }),
    ])

    expect(refused(result).reason).toBe("cycle")
    expect(registry.graph()).toEqual([])
  })

  test("resolves the latest version by numeric precedence", () => {
    const registry = makeRegistry()
    accepted(registry.register(build("planner", "1.9.0")))
    accepted(registry.register(build("planner", "1.10.0")))
    accepted(registry.register(build("planner", "2.0.0-rc.1")))
    accepted(registry.register(build("planner", "2.0.0")))

    expect(accepted(registry.resolve("planner")).version).toBe("2.0.0")
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1)
    expect(compareVersions("2.0.0-rc.1", "2.0.0")).toBe(-1)
    expect(refused(registry.resolve("ghost")).reason).toBe("unknown-capability")
  })

  test("orders the graph topologically and deterministically", () => {
    const registry = makeRegistry()
    accepted(registry.register(build("budget", "2.0.0")))
    accepted(registry.register(build("planner", "1.0.0", { dependsOn: ["budget"] })))
    accepted(registry.register(build("budget", "1.0.0")))
    accepted(registry.register(build("runner", "1.0.0", { dependsOn: ["planner", "budget"] })))
    accepted(registry.register(build("planner", "2.0.0", { dependsOn: ["budget"] })))

    const keys = registry.graph().map((capability) => `${capability.id}@${capability.version}`)
    expect(keys).toEqual(["budget@1.0.0", "budget@2.0.0", "planner@1.0.0", "planner@2.0.0", "runner@1.0.0"])

    const index = (key: string) => keys.indexOf(key)
    expect(index("budget@2.0.0")).toBeLessThan(index("planner@2.0.0"))
    expect(index("planner@2.0.0")).toBeLessThan(index("runner@1.0.0"))

    expect(registry.graph().map((capability) => `${capability.id}@${capability.version}`)).toEqual(keys)
  })

  test("produces identical graph, health and describe regardless of registration order", () => {
    const first = build("budget", "1.0.0")
    const second = build("budget", "2.0.0")
    const planner = build("planner", "1.0.0", { dependsOn: ["budget"] })
    const runner = build("runner", "1.0.0", { dependsOn: ["planner"] })
    const forward = makeRegistry()
    const reverse = makeRegistry()
    for (const capability of [first, second, planner, runner]) accepted(forward.register(capability))
    for (const capability of [second, planner, first, runner]) accepted(reverse.register(capability))

    const view = (registry: Registry) =>
      `${registry
        .graph()
        .map((capability) => `${capability.id}@${capability.version}`)
        .join(",")}\n` + `${JSON.stringify(registry.health())}\n${registry.describe()}`

    expect(view(forward)).toBe(view(reverse))
    expect(forward.describe()).toContain("planner@1.0.0")
    expect(forward.describe()).toContain("budget@1.0.0")
    expect(forward.describe()).toContain("depends: budget@2.0.0")
  })

  test("walks health through unknown, ok, degraded, down and back to ok", async () => {
    let now = 1_000
    const registry = makeRegistry({ now: () => now })
    accepted(registry.register(build("scan", "1.0.0")))

    expect(healthOf(registry, "scan", "1.0.0").status).toBe("unknown")

    now = 1_010
    const healthy = accepted(await registry.probe("scan", () => {}))
    expect(healthy.ok).toBe(true)
    expect(healthOf(registry, "scan", "1.0.0")).toMatchObject({ status: "ok", lastOkAt: 1_010, lastError: null })

    now = 1_020
    const degraded = accepted(
      await registry.probe("scan", () => {
        now += 5
        throw new Error("timeout")
      }),
    )
    expect(degraded.ok).toBe(false)
    expect(degraded.error).toBe("timeout")
    expect(degraded.latencyMs).toBe(5)
    expect(healthOf(registry, "scan", "1.0.0")).toMatchObject({
      status: "degraded",
      lastOkAt: 1_010,
      lastError: "timeout",
      lastProbeAt: 1_025,
    })

    now = 1_030
    accepted(await registry.probe("scan", () => Promise.reject(new Error("still down"))))
    expect(healthOf(registry, "scan", "1.0.0")).toMatchObject({ status: "down", lastError: "still down" })

    now = 1_040
    accepted(await registry.probe("scan", () => {}))
    expect(healthOf(registry, "scan", "1.0.0")).toMatchObject({
      status: "ok",
      lastOkAt: 1_040,
      lastError: null,
      probes: 4,
    })
  })

  test("reports a capability that has never succeeded as down", async () => {
    const registry = makeRegistry()
    accepted(registry.register(build("scan", "1.0.0")))
    accepted(
      await registry.probe("scan", () => {
        throw new Error("never")
      }),
    )

    expect(healthOf(registry, "scan", "1.0.0").status).toBe("down")
  })

  test("keeps health per capability and per version", async () => {
    const registry = makeRegistry()
    accepted(registry.register(build("scan", "1.0.0")))
    accepted(registry.register(build("scan", "2.0.0")))
    accepted(registry.register(build("plan", "1.0.0")))

    accepted(await registry.probe("scan", () => {}))

    const health = registry.health()
    expect(health.map((entry) => `${entry.id}@${entry.version}:${entry.status}`)).toEqual([
      "plan@1.0.0:unknown",
      "scan@1.0.0:unknown",
      "scan@2.0.0:ok",
    ])
    expect(healthOf(registry, "plan", "1.0.0").lastOkAt).toBeNull()
  })

  test("returns typed errors instead of throwing for invalid definitions", () => {
    expect(
      refused(define({ id: "", version: "1.0.0", summary: "x", inputs: [], outputs: [], costClass: "cheap" })).reason,
    ).toBe("invalid-id")
    expect(
      refused(define({ id: "ok", version: "one", summary: "x", inputs: [], outputs: [], costClass: "cheap" })).reason,
    ).toBe("invalid-version")
    expect(
      accepted(define({ id: "ok", version: "1.0.0", summary: "x", inputs: ["a"], outputs: [], costClass: "cheap" }))
        .inputs,
    ).toEqual(["a"])

    const registry = makeRegistry()
    const valid = build("ok", "1.0.0")
    expect(refused(registry.register({ ...valid, costClass: "free" as never })).reason).toBe("invalid-cost-class")
    expect(refused(registry.register({ ...valid, inputs: ["a", "a"] })).reason).toBe("invalid-ports")
    expect(registry.graph()).toEqual([])
  })

  test("probe on an unknown capability is an error and records nothing", async () => {
    const registry = makeRegistry()
    const error = refused(await registry.probe("ghost", () => {}))
    expect(error.reason).toBe("unknown-capability")
    expect(registry.health()).toEqual([])
  })
})
