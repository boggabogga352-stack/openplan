import { describe, expect, test } from "bun:test"
import { predict, score, warm } from "@openplan/core/autonomy/prefetch/index"

const paths = (tree: string[], prompt: string, budget: number) => predict({ prompt, tree, budget }).map((item) => item.path)

describe("Autonomy prefetch predictor", () => {
  test("ranks an explicitly mentioned path first and keeps its reason", () => {
    const tree = [
      "src/autonomy/pager/index.ts",
      "src/autonomy/pager/score.ts",
      "src/auth/auth-login.ts",
      "src/auth/auth-login.test.ts",
      "README.md",
    ]

    const ranked = predict({
      prompt: "fix the pagination bug in `src/autonomy/pager/index.ts` and the auth login flow",
      tree,
      budget: 4,
    })

    expect(ranked[0]?.path).toBe("src/autonomy/pager/index.ts")
    expect(ranked[0]?.signals).toContain("explicit")
    expect(ranked[0]?.reason).toContain("explicit")
    expect(ranked.map((item) => item.path)).toContain("src/auth/auth-login.ts")
    expect(ranked.map((item) => item.path)).toContain("src/auth/auth-login.test.ts")
  })

  test("matches identifiers across kebab, snake, camel and pascal spelling", () => {
    const tree = [
      "src/api/fetch-user-data.ts",
      "src/api/fetch_user_data.ts",
      "src/api/FetchUserData.ts",
      "src/api/user-data.ts",
      "src/api/unrelated.ts",
    ]

    const camel = predict({ prompt: "refactor the fetchUserData helper", tree, budget: 10 })
    const matched = camel.filter((item) => item.signals.includes("identifier")).map((item) => item.path)

    expect(matched).toEqual([
      "src/api/FetchUserData.ts",
      "src/api/fetch-user-data.ts",
      "src/api/fetch_user_data.ts",
    ])
    expect(camel.map((item) => item.path)).not.toContain("src/api/unrelated.ts")

    const snake = predict({ prompt: "wire fetch_user_data into the runner", tree, budget: 10 })
    expect(snake.filter((item) => item.signals.includes("identifier")).map((item) => item.path)).toEqual([
      "src/api/FetchUserData.ts",
      "src/api/fetch-user-data.ts",
      "src/api/fetch_user_data.ts",
    ])

    const spaced = predict({ prompt: "audit the fetch user data path", tree, budget: 10 })
    expect(spaced[0]?.path).toBe("src/api/FetchUserData.ts")
    expect(spaced[0]?.signals).toContain("identifier")
  })

  test("adds a test file for a mentioned source, and the source for a mentioned test", () => {
    const tree = [
      "src/auth/session.ts",
      "src/auth/session.test.ts",
      "test/session.test.ts",
      "src/auth/session-store.ts",
      "README.md",
    ]

    const forward = predict({ prompt: "make src/auth/session.ts retry on timeout", tree, budget: 5 })
    const byPath = new Map(forward.map((item) => [item.path, item]))

    expect(forward[0]?.path).toBe("src/auth/session.ts")
    expect(byPath.get("src/auth/session.test.ts")?.signals).toContain("pair")
    expect(byPath.get("test/session.test.ts")?.signals).toContain("pair")
    expect(byPath.get("src/auth/session.test.ts")?.reason).toContain("pair")

    const reverse = predict({ prompt: "stop src/auth/session.test.ts from flaking", tree, budget: 5 })
    expect(reverse[0]?.path).toBe("src/auth/session.test.ts")
    expect(reverse.map((item) => item.path)).toContain("src/auth/session.ts")
    expect(reverse.find((item) => item.path === "src/auth/session.ts")?.signals).toContain("pair")
  })

  test("honours the budget exactly", () => {
    const tree = [
      "src/alpha-beta.ts",
      "src/gamma-delta.ts",
      "src/epsilon-zeta.ts",
      "src/eta-theta.ts",
      "src/iota-kappa.ts",
      "src/lambda-mu.ts",
    ]
    const prompt = "update alpha beta, gamma delta, epsilon zeta, eta theta, iota kappa and lambda mu"

    expect(predict({ prompt, tree, budget: 0 })).toEqual([])
    for (const budget of [1, 2, 3, 4, 6]) {
      expect(predict({ prompt, tree, budget })).toHaveLength(budget)
    }
    expect(predict({ prompt, tree, budget: 10 })).toHaveLength(tree.length)
    expect(predict({ prompt, tree, budget: 2.9 })).toHaveLength(2)
    expect(predict({ prompt, tree, budget: Number.NaN })).toEqual([])
  })

  test("ranks the same way whatever order the tree arrives in", () => {
    const tree = [
      "src/autonomy/pager/index.ts",
      "src/autonomy/pager/score.ts",
      "src/autonomy/pager/text.ts",
      "src/auth/auth-login.ts",
      "src/auth/auth-login.test.ts",
      "docs/auth-login.md",
      "README.md",
    ]
    const prompt = "fix the auth login flow and the pager score in src/autonomy/pager/score.ts"

    const forward = predict({ prompt, tree, budget: 5 })
    const reversed = predict({ prompt, tree: [...tree].reverse(), budget: 5 })
    const shuffled = predict({
      prompt,
      tree: [tree[4]!, tree[0]!, tree[6]!, tree[2]!, tree[5]!, tree[1]!, tree[3]!],
      budget: 5,
    })
    const duplicated = predict({ prompt, tree: [...tree, ...tree], budget: 5 })

    expect(forward.length).toBe(5)
    expect(reversed).toEqual(forward)
    expect(shuffled).toEqual(forward)
    expect(duplicated).toEqual(forward)
    expect(paths(tree, prompt, 3)).toEqual(forward.slice(0, 3).map((item) => item.path))
  })
})

describe("Autonomy prefetch warmer", () => {
  test("isolates failures and never throws", async () => {
    const result = await warm(
      ["src/a.ts", "src/bad.ts", "src/a.ts", "", { path: "src/slow.ts" }, "src/b.ts"],
      (path) => {
        if (path === "src/bad.ts") throw new Error("sync failure")
        if (path === "src/slow.ts") return Promise.reject(new Error("async failure"))
        return Promise.resolve(path)
      },
      { concurrency: 2 },
    )

    expect(result.loaded).toEqual(["src/a.ts", "src/b.ts"])
    expect(result.failed.map((item) => item.path)).toEqual(["src/bad.ts", "src/slow.ts"])
    expect(result.failed.every((item) => item.error instanceof Error)).toBe(true)
    expect(result.skipped).toEqual(["src/a.ts", ""])
    expect(result.loaded.length + result.failed.length + result.skipped.length).toBe(6)
  })

  test("keeps at most the requested number of loads in flight", async () => {
    let active = 0
    let peak = 0
    const order: string[] = []

    const result = await warm(
      ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
      async (path) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 2))
        order.push(path)
        active -= 1
      },
      { concurrency: 2 },
    )

    expect(peak).toBe(2)
    expect(result.loaded).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"])
    expect(order).toHaveLength(5)
  })

  test("reports unusable input as failed or skipped instead of rejecting", async () => {
    const noLoader = await warm(["src/a.ts", "src/b.ts"], undefined as unknown as (path: string) => void)
    expect(noLoader.loaded).toEqual([])
    expect(noLoader.failed.map((item) => item.path)).toEqual(["src/a.ts", "src/b.ts"])

    const nothing = await warm([], () => Promise.resolve())
    expect(nothing).toEqual({ loaded: [], failed: [], skipped: [] })

    const emptyTargets = await warm([""], () => Promise.resolve())
    expect(emptyTargets).toEqual({ loaded: [], failed: [], skipped: [""] })
  })
})

describe("Autonomy prefetch score", () => {
  test("reports precision and utility from hit and miss counts", () => {
    expect(score(3, 1)).toEqual({ hits: 3, misses: 1, total: 4, precision: 0.75, utility: 0.5 })
    expect(score(0, 4)).toEqual({ hits: 0, misses: 4, total: 4, precision: 0, utility: -1 })
    expect(score(1, 3)).toEqual({ hits: 1, misses: 3, total: 4, precision: 0.25, utility: -0.5 })
    expect(score(0, 0)).toEqual({ hits: 0, misses: 0, total: 0, precision: 0, utility: 0 })
  })

  test("clamps malformed counters", () => {
    expect(score(-2, Number.NaN)).toEqual({ hits: 0, misses: 0, total: 0, precision: 0, utility: 0 })
    expect(score(2.8, 1.2)).toEqual({ hits: 2, misses: 1, total: 3, precision: 2 / 3, utility: 1 / 3 })
  })
})