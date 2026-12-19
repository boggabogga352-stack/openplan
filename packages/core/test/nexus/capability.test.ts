import { describe, expect, test } from "bun:test"
import {
  chooseTeam,
  classify,
  explain,
  rankAgents,
  type AgentProfile,
  type TaskKind,
  type TaskProfile,
} from "../../src/nexus/capability"

const profile = (extra: Partial<TaskProfile> = {}): TaskProfile => ({
  kind: "implementation",
  complexity: 3,
  parallelizable: false,
  risk: "low",
  signals: [],
  ...extra,
})

const agent = (id: string, strengths: TaskKind[], extra: Partial<AgentProfile> = {}): AgentProfile => ({
  id,
  tags: [],
  strengths,
  cost: 1,
  latency: 1,
  quality: 0.8,
  ...extra,
})

const ids = (scores: ReadonlyArray<{ agent: AgentProfile }>) => scores.map((score) => score.agent.id)

describe("classify kinds", () => {
  test("recognizes implementation work", () => {
    const task = classify("Implement the authentication endpoint")
    expect(task.kind).toBe("implementation")
    expect(task.signals).toContain("implement")
  })

  test("recognizes debugging work", () => {
    const task = classify("The build fails with a broken stack trace")
    expect(task.kind).toBe("debugging")
    expect(task.signals).toEqual(expect.arrayContaining(["fail", "broken", "stack"]))
  })

  test("recognizes review work", () => {
    expect(classify("Review and audit the parser changes").kind).toBe("review")
  })

  test("recognizes research work", () => {
    expect(classify("Research and compare database options").kind).toBe("research")
  })

  test("recognizes testing work", () => {
    expect(classify("Add tests to improve coverage").kind).toBe("testing")
  })

  test("recognizes documentation work", () => {
    expect(classify("Update the README and document the API").kind).toBe("documentation")
  })

  test("recognizes operations work", () => {
    expect(classify("Deploy and migrate the configuration to CI").kind).toBe("operations")
  })

  test("recognizes planning work", () => {
    expect(classify("Plan the roadmap and milestones").kind).toBe("planning")
  })

  test("defaults to planning when no family matches", () => {
    const task = classify("Think about the problem")
    expect(task.kind).toBe("planning")
    expect(task.signals).toContain("default:planning")
  })
})

describe("classify complexity", () => {
  test("grows with length, conjunctions, paths, risk and ambiguity", () => {
    const short = classify("Fix the bug")
    const long = classify(
      "Fix the bug in src/app.ts and src/lib/util.ts, then migrate production secrets, maybe also delete stale config, and update docs for modules and services across the repository",
    )
    expect(short.complexity).toBe(1)
    expect(long.complexity).toBeGreaterThan(short.complexity)
    expect(long.complexity).toBe(5)
  })

  test("stays inside the 1..5 range", () => {
    const task = classify("Implement " + "a, b, c, d, e, f ".repeat(40))
    expect(task.complexity).toBeGreaterThanOrEqual(1)
    expect(task.complexity).toBeLessThanOrEqual(5)
  })
})

describe("classify risk", () => {
  test("flags destructive production work as high risk", () => {
    const task = classify("Delete production secrets")
    expect(task.risk).toBe("high")
    expect(task.signals).toContain("destructive")
  })

  test("distinguishes medium and low risk work", () => {
    expect(classify("Deploy the service config").risk).toBe("medium")
    expect(classify("Read the notes").risk).toBe("low")
  })
})

describe("classify parallelization", () => {
  test("keeps destructive and single-artifact work serial", () => {
    expect(classify("Delete production secrets").parallelizable).toBe(false)
    expect(classify("Update this file").parallelizable).toBe(false)
  })

  test("allows multi-file and search-heavy work", () => {
    expect(classify("Refactor src/a.ts and src/b.ts across modules").parallelizable).toBe(true)
    expect(classify("Research and compare competitors").parallelizable).toBe(true)
  })
})

describe("rankAgents", () => {
  test("prefers an agent whose strength matches the kind", () => {
    const ranked = rankAgents(profile(), [
      agent("docs", ["documentation"], { quality: 0.9 }),
      agent("impl", ["implementation"], { quality: 0.6 }),
    ])
    expect(ids(ranked)).toEqual(["impl", "docs"])
    expect(ranked[0]?.reasons).toContain("primary strength:implementation")
  })

  test("breaks ties on cost", () => {
    const ranked = rankAgents(profile(), [
      agent("pricey", ["implementation"], { cost: 5 }),
      agent("cheap", ["implementation"], { cost: 1 }),
    ])
    expect(ids(ranked)).toEqual(["cheap", "pricey"])
  })

  test("breaks ties on latency", () => {
    const ranked = rankAgents(profile(), [
      agent("slow", ["implementation"], { cost: 2, latency: 6 }),
      agent("fast", ["implementation"], { cost: 2, latency: 1 }),
    ])
    expect(ids(ranked)).toEqual(["fast", "slow"])
  })

  test("penalizes agents whose maxComplexity is below the task complexity", () => {
    const ranked = rankAgents(profile({ complexity: 4 }), [
      agent("limited", ["implementation"], { quality: 0.9, maxComplexity: 2 }),
      agent("deep", ["implementation"], { quality: 0.8, maxComplexity: 5 }),
    ])
    expect(ids(ranked)).toEqual(["deep", "limited"])
    expect(ranked[1]?.reasons).toContain("complexity 4 exceeds max 2")
  })

  test("orders deterministically for identical agents and inputs", () => {
    const agents = [agent("b", ["implementation"]), agent("a", ["implementation"])]
    expect(ids(rankAgents(profile(), agents))).toEqual(["a", "b"])
    expect(ids(rankAgents(profile(), [...agents].reverse()))).toEqual(["a", "b"])
  })

  test("returns nothing for an empty agent list", () => {
    expect(rankAgents(profile(), [])).toEqual([])
  })
})

describe("chooseTeam", () => {
  const agents = [
    agent("impl", ["implementation"], { quality: 0.9 }),
    agent("review", ["review"], { quality: 0.9 }),
    agent("test", ["testing"], { quality: 0.9 }),
    agent("docs", ["documentation"], { quality: 0.9 }),
  ]

  test("takes one agent for a size-one team", () => {
    expect(ids(chooseTeam(profile(), agents, 1))).toEqual(["impl"])
  })

  test("adds review and testing roles as the team grows", () => {
    expect(ids(chooseTeam(profile(), agents, 2))).toEqual(["impl", "review"])
    expect(ids(chooseTeam(profile(), agents, 3))).toEqual(["impl", "review", "test"])
  })

  test("returns distinct agents and never exceeds the roster", () => {
    const team = chooseTeam(profile(), agents, 10)
    expect(team).toHaveLength(agents.length)
    expect(new Set(ids(team)).size).toBe(team.length)
  })

  test("returns nothing for an empty roster", () => {
    expect(chooseTeam(profile(), [], 3)).toEqual([])
  })
})

describe("explain", () => {
  test("names the kind and the complexity", () => {
    const text = explain(classify("Implement the parser and add tests"))
    expect(text).toContain("implementation")
    expect(text).toContain("complexity 1/5")
  })

  test("handles a profile with no signals", () => {
    const text = explain(profile({ signals: [] }))
    expect(text).toContain("signals: none")
  })
})
