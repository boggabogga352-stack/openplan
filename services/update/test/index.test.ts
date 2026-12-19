import { Database } from "bun:sqlite"
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import worker, { allowedChannels, markArtifact, validGitHubClaims } from "../src/index"

type Env = Parameters<typeof worker.fetch>[1]

const migrations = path.join(import.meta.dir, "../migrations")

afterEach(() => setSystemTime())

// Runs the real schema and queries through bun:sqlite and records every statement sent to D1.
function database() {
  const sqlite = new Database(":memory:")
  readdirSync(migrations)
    .sort()
    .forEach((file) => sqlite.exec(readFileSync(path.join(migrations, file), "utf8")))
  const queries: string[] = []
  const DB = {
    prepare: (sql: string) => ({
      bind: (...values: unknown[]) => ({
        first: async () => {
          queries.push(sql)
          return sqlite.query(sql).get(...(values as never[])) ?? null
        },
        all: async () => {
          queries.push(sql)
          return { results: sqlite.query(sql).all(...(values as never[])) }
        },
      }),
    }),
  }
  const env = { DB, EVENTS: { send: () => Promise.resolve() } } as unknown as Env
  const insert = (input: { channel: string; version: string; time: number; active?: boolean; minimum?: boolean }) =>
    sqlite
      .query(
        "INSERT INTO artifact (channel, name, distribution, version, metadata, active, minimum, time_created, time_updated) VALUES (?, 'cli', 'openplan', ?, '{}', ?, ?, ?, ?)",
      )
      .run(input.channel, input.version, input.active ? 1 : 0, input.minimum ? 1 : 0, input.time, input.time)
  return { sqlite, env, queries, insert }
}

function lookup(env: Env, pathname: string, headers?: HeadersInit) {
  return worker.fetch(new Request(`https://openplan.ai/update/api/${pathname}`, { headers }), env, {
    waitUntil: () => {},
  })
}

async function version(response: Response) {
  expect(response.status).toBe(200)
  const body = (await response.json()) as { version: string }
  return body.version
}

test("returns a retryable 503 when D1 rejects a lookup", async () => {
  const overloaded = new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.")
  const env = {
    DB: { prepare: () => ({ bind: () => ({ first: () => Promise.reject(overloaded) }) }) },
    EVENTS: { send: () => Promise.resolve() },
  } as unknown as Env
  const response = await worker.fetch(
    new Request("https://openplan.ai/update/api/latest/desktop/openplan/openplan-desktop-win-x64.exe"),
    env,
    { waitUntil: () => {} },
  )
  expect(response.status).toBe(503)
  expect(response.headers.get("Retry-After")).toBe("60")
  expect(response.headers.get("Cache-Control")).toBe("no-store")
  expect(await response.json()).toEqual({ error: "Update service temporarily unavailable" })
})

test("reuses D1 reads across lookups for 1 minute", async () => {
  const db = database()
  db.insert({ channel: "reuse", version: "1.0.0", time: 1, active: true })
  setSystemTime(new Date("2026-10-13T00:00:00Z"))

  expect(await version(await lookup(db.env, "reuse/cli/openplan"))).toBe("1.0.0")
  expect(await version(await lookup(db.env, "reuse/cli/openplan"))).toBe("1.0.0")
  expect(db.queries).toHaveLength(2)

  db.sqlite.query("UPDATE artifact SET active = 0").run()
  db.insert({ channel: "reuse", version: "1.0.1", time: 2, active: true })
  setSystemTime(new Date("2026-10-13T00:00:59Z"))
  expect(await version(await lookup(db.env, "reuse/cli/openplan"))).toBe("1.0.0")
  expect(db.queries).toHaveLength(2)

  setSystemTime(new Date("2026-10-13T00:01:01Z"))
  expect(await version(await lookup(db.env, "reuse/cli/openplan"))).toBe("1.0.1")
  expect(db.queries).toHaveLength(4)
})

// Workers rejects a request that reads a D1 result stream another request started.
test("does not share in-flight D1 reads between concurrent lookups", async () => {
  const db = database()
  db.insert({ channel: "concurrent", version: "1.0.0", time: 1, active: true })
  setSystemTime(new Date("2026-10-13T02:00:00Z"))

  expect(
    await Promise.all([lookup(db.env, "concurrent/cli/openplan"), lookup(db.env, "concurrent/cli/openplan")]).then(
      (responses) => Promise.all(responses.map(version)),
    ),
  ).toEqual(["1.0.0", "1.0.0"])
  expect(db.queries).toHaveLength(4)
})

test("evicts stale and cold entries without clearing hot reads", async () => {
  const db = database()
  db.insert({ channel: "hot", version: "1.0.0", time: 1, active: true })
  setSystemTime(new Date("2026-10-13T01:00:00Z"))

  expect(await version(await lookup(db.env, "hot/cli/openplan"))).toBe("1.0.0")
  expect(db.queries).toHaveLength(2)

  for (let i = 0; i < 600; i++) {
    expect((await lookup(db.env, `cold-${i}/cli/openplan`)).status).toBe(404)
    expect(await version(await lookup(db.env, "hot/cli/openplan"))).toBe("1.0.0")
  }
  expect(db.queries).toHaveLength(1202)
})

test("retries D1 on the next lookup after a failed read", async () => {
  const db = database()
  db.insert({ channel: "retry", version: "1.0.0", time: 1, active: true })
  const prepare = db.env.DB.prepare
  let fail = true
  db.env.DB.prepare = ((sql: string) =>
    fail
      ? { bind: () => ({ first: () => Promise.reject(new Error("overloaded")) }) }
      : prepare.call(db.env.DB, sql)) as typeof prepare

  expect((await lookup(db.env, "retry/cli/openplan")).status).toBe(503)
  fail = false
  expect(await version(await lookup(db.env, "retry/cli/openplan"))).toBe("1.0.0")
})

test("selects the minimum and active artifacts from the partial indexes", async () => {
  const db = database()
  db.insert({ channel: "latest", version: "1.0.0", time: 1, minimum: true })
  db.insert({ channel: "latest", version: "1.5.0", time: 2 })
  db.insert({ channel: "latest", version: "2.0.0", time: 3, active: true })

  expect(await version(await lookup(db.env, "latest/cli/openplan?current=0.9.0"))).toBe("1.0.0")
  expect(await version(await lookup(db.env, "latest/cli/openplan?current=1.0.0"))).toBe("2.0.0")
  expect(await version(await lookup(db.env, "latest/cli/openplan"))).toBe("2.0.0")

  // A release that is both active and minimum is listed once.
  db.insert({ channel: "both", version: "3.0.0", time: 1, active: true, minimum: true })
  const response = await lookup(db.env, "both")
  expect(response.status).toBe(200)
  const body = (await response.json()) as { artifacts: { version: string }[] }
  expect(body.artifacts.map((artifact) => artifact.version)).toEqual(["3.0.0"])
})

// Dev build numbers reset, so a stray dev minimum kept sending clients to a build they had already passed.
test("ignores minimum artifacts outside the latest channel", async () => {
  const db = database()
  db.insert({ channel: "dev", version: "0.0.0-dev-20000", time: 1, minimum: true })
  db.insert({ channel: "dev", version: "0.0.0-dev-18952", time: 2, active: true })

  expect(
    await version(await lookup(db.env, "dev/cli/openplan", { "User-Agent": "openplan/dev/0.0.0-dev-18952/cli" })),
  ).toBe("0.0.0-dev-18952")
  expect(await version(await lookup(db.env, "dev/cli/openplan?current=garbage"))).toBe("0.0.0-dev-18952")
})

test("rejects setting a minimum outside the latest channel", async () => {
  const db = database()
  const response = await markArtifact(
    new Request("https://openplan.ai/update/admin/minimum", {
      method: "POST",
      body: new URLSearchParams({ channel: "dev", name: "cli", distribution: "openplan", version: "0.0.0-dev-18952" }),
    }),
    db.env,
    "minimum",
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: "Minimum is only supported on the latest channel" })
})

function request(url: string, init?: RequestInit) {
  return worker.fetch(new Request(url, init), database().env, { waitUntil: () => {} })
}

test.each([
  ["GET", "https://openplan.ai/update/admin", {}],
  ["POST", "https://openplan.ai/update/admin/activate", {}],
  ["POST", "https://openplan.ai/update/admin/minimum", { "Cf-Access-Jwt-Assertion": "invalid" }],
  ["POST", "https://openplan.ai./update/admin/rollout", { Cookie: "CF_Authorization=invalid" }],
  ["GET", "https://OPENPLAN.AI./update/admin/", {}],
] as const)("rejects %s %s without a valid Access identity", async (method, url, headers) => {
  const response = await request(url, { method, headers })
  expect(response.status).toBe(403)
})

test.each([
  "https://update.openplan.ai/admin",
  "https://update.openplan.ai./update/admin",
  "https://update.openplan.ai/api/latest/cli/npm",
  "https://example.com/update/admin",
  "https://openplan.ai/admin",
])("does not serve %s", async (url) => {
  expect((await request(url)).status).toBe(404)
})

test("serves the public API without an Access identity", async () => {
  const db = database()
  db.insert({ channel: "public", version: "1.0.0", time: 1, active: true })
  expect(await version(await lookup(db.env, "public/cli/openplan"))).toBe("1.0.0")
  const trailing = await worker.fetch(new Request("https://openplan.ai./update/api/public/cli/openplan"), db.env, {
    waitUntil: () => {},
  })
  expect(await version(trailing)).toBe("1.0.0")
})

test("answers HEAD lookups like GET", async () => {
  const db = database()
  db.sqlite
    .query(
      "INSERT INTO artifact (channel, name, distribution, version, metadata, active, minimum, time_created, time_updated) VALUES ('head', 'desktop', 'openplan', '1.0.0', ?, 1, 0, 1, 1)",
    )
    .run(
      JSON.stringify({
        files: { "openplan-desktop-win-x64.exe": { url: "https://example.com/openplan-desktop-win-x64.exe" } },
        manifests: { "desktop.yml": { path: "openplan-desktop-win-x64.exe" } },
      }),
    )
  const send = (method: string, pathname: string) =>
    worker.fetch(new Request(`https://openplan.ai/update/api/head/desktop/openplan${pathname}`, { method }), db.env, {
      waitUntil: () => {},
    })

  for (const pathname of ["/openplan-desktop-win-x64.exe", "/latest.yml", "", "/missing.dmg"]) {
    const [get, head] = await Promise.all([send("GET", pathname), send("HEAD", pathname)])
    expect(head.status).toBe(get.status)
    expect(head.headers.get("Location")).toBe(get.headers.get("Location"))
    expect(head.headers.get("Content-Type")).toBe(get.headers.get("Content-Type"))
  }
  const file = await send("HEAD", "/openplan-desktop-win-x64.exe")
  expect(file.status).toBe(302)
  expect(file.headers.get("Location")).toBe("https://example.com/openplan-desktop-win-x64.exe")
})

test.each([
  ["HEAD", "https://openplan.ai/update/admin", 403],
  ["HEAD", "https://openplan.ai/update/admin/activate", 403],
  ["PUT", "https://openplan.ai/update/api/latest/cli/openplan", 405],
  ["DELETE", "https://openplan.ai/update/api/latest/cli/openplan", 405],
] as const)("keeps %s %s answering %p", async (method, url, status) => {
  expect((await request(url, { method })).status).toBe(status)
})

test("logs the data lake send error", async () => {
  const db = database()
  const error = new Error("pipeline unavailable")
  let pending: Promise<unknown> | undefined
  const logged: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => logged.push(args)
  try {
    await worker.fetch(
      new Request("https://openplan.ai/update/"),
      { ...db.env, EVENTS: { send: () => Promise.reject(error) } } as unknown as Env,
      { waitUntil: (promise) => (pending = promise) },
    )
    await pending
  } finally {
    console.error = original
  }
  expect(logged).toEqual([["Failed to send update request event to the data lake", error]])
})

test("caches rollout fallback reads across caller IPs and overlapping releases", async () => {
  const db = database()
  const base = Date.parse("2026-10-13T00:00:00Z")
  db.sqlite.query("INSERT INTO channel_rollout (channel, duration_hours) VALUES ('rollout', 6)").run()
  db.insert({ channel: "rollout", version: "1.0.0", time: base })
  db.insert({ channel: "rollout", version: "1.1.0", time: base + 5 * 3_600_000 })
  db.insert({ channel: "rollout", version: "1.2.0", time: base + 7 * 3_600_000, active: true })
  setSystemTime(new Date(base + 7 * 3_600_000 + 1_000))

  // Missing IP waits for full 6h rollout -> cutoff is base + 1h + 1s, selects 1.0.0.
  expect(await version(await lookup(db.env, "rollout/cli/openplan"))).toBe("1.0.0")
  expect(db.queries).toHaveLength(3)

  // Different caller IPs evaluate different cutoffs against the cached rollout history without extra D1 reads.
  const versions = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      lookup(db.env, "rollout/cli/openplan", { "CF-Connecting-IP": `203.0.113.${i + 1}` }).then(version),
    ),
  )
  expect(new Set(versions)).toEqual(new Set(["1.0.0", "1.1.0"]))
  expect(db.queries).toHaveLength(3)
})

function publishClaims(ref: string, event_name = "push", environment = "release") {
  return {
    repository: "anomalyco/openplan",
    repository_id: "975734319",
    repository_owner_id: "66570915",
    workflow_ref: `anomalyco/openplan/.github/workflows/release.yml@${ref}`,
    ref,
    event_name,
    environment,
    sha: "0".repeat(40),
    run_id: "1",
    run_attempt: "1",
    actor: "openplan",
  }
}

// Pushes to dev ship 0.0.0-dev-N to "dev". Only a dispatch with a bump or version may ship a release to "latest".
test.each([
  ["refs/heads/dev", "push", ["dev"]],
  ["refs/heads/dev", "workflow_dispatch", ["dev", "latest"]],
  ["refs/heads/beta", "push", ["beta"]],
  ["refs/heads/beta", "workflow_dispatch", ["beta"]],
  // These branches no longer publish (v2 was merged into dev).
  ["refs/heads/v1", "push", []],
  ["refs/heads/v2", "push", []],
  ["refs/heads/ci", "push", []],
  ["refs/heads/snapshot-otui", "workflow_dispatch", []],
] as const)("allows %s on %s to publish to %p", (ref, event, channels) => {
  expect(allowedChannels({ ref, event_name: event })).toEqual([...channels])
})

// Build jobs run repository code and hold no environment, so their tokens must never publish.
test.each([
  ["release", true],
  ["", false],
  ["production", false],
])("accepts publish tokens from environment %p: %p", (environment, valid) => {
  expect(validGitHubClaims(publishClaims("refs/heads/dev", "push", environment))).toBe(valid)
})
