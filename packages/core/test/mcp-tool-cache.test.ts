import { describe, expect } from "bun:test"
import { InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/client"
import { McpClient } from "@openplan/core/mcp/client"
import { McpToolCache } from "@openplan/core/mcp/tool-cache"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { hostEnvironmentLayer } from "./fixture/environment"
import { testEffect } from "./lib/effect"
import { make } from "./mcp/fixture/server"

const it = testEffect(hostEnvironmentLayer)

const tool = (name: string): McpClient.Tool => ({ name, inputSchema: { type: "object" } })

const counting = (tools: McpClient.Tool[] = [tool("echo")]) => {
  const state = { calls: 0 }
  const list = Effect.sync(() => {
    state.calls++
    return tools
  })
  return { state, list }
}

describe("MCP tool cache", () => {
  it.effect("serves a second read within the TTL without listing again", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      const { state, list } = counting()

      const first = yield* cache.get("fixture", list)
      const second = yield* cache.get("fixture", list)

      expect(second).toBe(first)
      expect(state.calls).toBe(1)
    }),
  )

  it.effect("lists again after invalidation", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      const { state, list } = counting()

      yield* cache.get("fixture", list)
      yield* cache.invalidate("fixture")
      yield* cache.get("fixture", list)

      expect(state.calls).toBe(2)
    }),
  )

  it.effect("lists again once the TTL expires on the test clock", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      const { state, list } = counting()

      yield* cache.get("fixture", list)
      yield* TestClock.adjust("999 millis")
      yield* cache.get("fixture", list)
      expect(state.calls).toBe(1)

      yield* TestClock.adjust("1 millis")
      yield* cache.get("fixture", list)
      expect(state.calls).toBe(2)
    }),
  )

  it.effect("reports an unreachable server instead of an empty list, and does not cache the failure", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      let attempts = 0
      const down = Effect.suspend(() => {
        attempts++
        return Effect.fail(new Error("connect ECONNREFUSED 127.0.0.1:9"))
      })

      const error = yield* cache.get("down", down).pipe(Effect.flip)
      expect(error).toBeInstanceOf(McpToolCache.UnreachableError)
      expect(error.message).toBe('MCP server "down" is unreachable: connect ECONNREFUSED 127.0.0.1:9')
      expect(yield* cache.size).toBe(0)

      yield* cache.get("down", down).pipe(Effect.flip)
      expect(attempts).toBe(2)
      expect(yield* cache.size).toBe(0)
    }),
  )

  it.effect("evicts the least recently used list when bounded", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 10_000, maxEntries: 2 })
      const counts = { a: 0, b: 0, c: 0 }
      const list = (name: "a" | "b" | "c") =>
        Effect.sync(() => {
          counts[name]++
          return [tool(name)]
        })

      yield* cache.get("a", list("a"))
      yield* cache.get("b", list("b"))
      expect(yield* cache.size).toBe(2)

      yield* cache.get("c", list("c"))
      expect(yield* cache.size).toBe(2)

      yield* cache.get("a", list("a"))
      expect(counts).toEqual({ a: 2, b: 1, c: 1 })
      expect(yield* cache.size).toBe(2)
    }),
  )

  it.effect("shares one listing between concurrent readers", () =>
    Effect.gen(function* () {
      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      const gate = yield* Deferred.make<void>()
      let calls = 0
      const list = Effect.suspend(() => {
        calls++
        return Deferred.await(gate).pipe(Effect.as([tool("echo")]))
      })

      const first = yield* cache.get("fixture", list).pipe(Effect.forkChild)
      const second = yield* cache.get("fixture", list).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)

      expect(yield* Fiber.join(first)).toEqual([tool("echo")])
      expect(yield* Fiber.join(second)).toEqual([tool("echo")])
      expect(calls).toBe(1)
    }),
  )

  it.effect("caches a live connection's tool list, so a second read does not reach the transport", () =>
    Effect.gen(function* () {
      const [client, server] = InMemoryTransport.createLinkedPair()
      let lists = 0
      const handle = server.onmessage
      server.onmessage = (message: JSONRPCMessage) => {
        if ("method" in message && message.method === "tools/list") lists++
        handle?.(message)
      }
      const fixture = make({}, { added: [] }, () => {})
      yield* Effect.promise(() => fixture.connect(server))

      const cache = yield* McpToolCache.make({ ttlMs: 1_000 })
      const connection = yield* McpClient.connect({
        server: "fixture",
        target: { type: "attached", transport: client },
        directory: import.meta.dir,
        toolCache: cache,
      })

      const first = yield* connection.tools()
      const second = yield* connection.tools()
      expect(lists).toBe(1)
      expect(second).toEqual(first)

      yield* cache.invalidate("fixture")
      yield* connection.tools()
      expect(lists).toBe(2)
    }),
  )
})
