import { tokenize, unique } from "./text.js"

export type TaskKind =
  | "planning"
  | "research"
  | "implementation"
  | "debugging"
  | "review"
  | "testing"
  | "documentation"
  | "operations"

export type TaskProfile = {
  kind: TaskKind
  complexity: 1 | 2 | 3 | 4 | 5
  parallelizable: boolean
  risk: "low" | "medium" | "high"
  signals: string[]
}

export type AgentProfile = {
  id: string
  tags: string[]
  strengths: TaskKind[]
  cost: number
  latency: number
  quality: number
  maxComplexity?: number
}

export type AgentScore = {
  agent: AgentProfile
  score: number
  reasons: string[]
}

const KIND_KEYWORDS: Record<TaskKind, ReadonlyArray<string>> = {
  implementation: ["implement", "add", "create", "fix", "build", "write", "refactor", "update", "rename"],
  debugging: ["bug", "error", "fail", "broken", "stack", "crash", "regression", "debug", "reproduce"],
  review: ["review", "audit", "critique", "inspect", "assess", "evaluate", "feedback"],
  research: ["research", "find", "compare", "explore", "investigate", "search", "lookup", "discover", "survey"],
  testing: ["test", "coverage", "spec", "assert", "assertion", "unit", "integration"],
  documentation: ["docs", "doc", "document", "documentation", "readme", "comment", "docstring", "guide", "changelog"],
  operations: ["deploy", "migrate", "migration", "config", "configuration", "ci", "cd", "infra", "pipeline", "release"],
  planning: ["plan", "roadmap", "design", "strategy", "propose", "outline", "prioritize", "milestone", "architecture"],
}

const KIND_PRIORITY: ReadonlyArray<TaskKind> = [
  "debugging",
  "review",
  "testing",
  "documentation",
  "operations",
  "research",
  "implementation",
  "planning",
]

const HIGH_RISK_WORDS = [
  "delete",
  "deleting",
  "drop",
  "destroy",
  "production",
  "prod",
  "secrets",
  "secret",
  "migrate",
  "migration",
  "credentials",
  "password",
]

const HIGH_RISK_PHRASES = ["force-push", "force push", "rm -rf", "reset --hard", "drop table"]

const MEDIUM_RISK_WORDS = [
  "deploy",
  "deployment",
  "config",
  "configuration",
  "ci",
  "cd",
  "release",
  "auth",
  "security",
  "permission",
  "schema",
  "database",
  "publish",
  "overwrite",
]

const AMBIGUITY_MARKERS = [
  "maybe",
  "perhaps",
  "probably",
  "not sure",
  "unsure",
  "unclear",
  "somehow",
  "figure out",
  "tbd",
  "whatever",
  "kind of",
  "sort of",
  "a few",
  "some",
]

const SEARCH_MARKERS = [
  "search",
  "find",
  "explore",
  "compare",
  "investigate",
  "scan",
  "grep",
  "audit",
  "research",
  "survey",
  "lookup",
  "browse",
  "discover",
]

const MULTI_MARKERS =
  /\b(?:files|modules|packages|services|components|directories|repos|repositories|codebase|across|pull request|pr|prs)\b/

const SERIAL_MARKERS =
  /\b(?:single|one|this|same)\s+(?:file|commit|artifact|document|report|patch|change)\b|\bstep by step\b|\bsequentially\b|\bin order\b|\bone at a time\b|\batomic\b/

const FILE_EXTENSION =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|yml|yaml|toml|sql|css|scss|sass|html|vue|svelte|xml|txt)$/

const PATH_SHAPE = /^(?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+$/

const TEAM_ROLES: Record<TaskKind, ReadonlyArray<TaskKind>> = {
  planning: ["planning", "research", "review"],
  research: ["research", "review", "documentation"],
  implementation: ["implementation", "review", "testing"],
  debugging: ["debugging", "testing", "implementation"],
  review: ["review", "testing", "implementation"],
  testing: ["testing", "implementation", "review"],
  documentation: ["documentation", "review", "testing"],
  operations: ["operations", "review", "testing"],
}

const matchesKeyword = (token: string, keyword: string) => {
  if (token === keyword) return true
  if (keyword.length <= 3)
    return (
      token === `${keyword}s` ||
      token === `${keyword}es` ||
      token === `${keyword}ed` ||
      token === `${keyword}ing`
    )
  return token.startsWith(keyword)
}

const matchedKeywords = (tokens: ReadonlyArray<string>, keywords: ReadonlyArray<string>) =>
  keywords.filter((keyword) => tokens.some((token) => matchesKeyword(token, keyword)))

const kindMatches = (tokens: ReadonlyArray<string>) => {
  const found = new Map<TaskKind, string[]>()
  for (const kind of KIND_PRIORITY) found.set(kind, matchedKeywords(tokens, KIND_KEYWORDS[kind]))
  return found
}

const pickKind = (tokens: ReadonlyArray<string>) => {
  const found = kindMatches(tokens)
  let best = 0
  for (const kind of KIND_PRIORITY) best = Math.max(best, found.get(kind)?.length ?? 0)
  if (best === 0) return { kind: "planning" as TaskKind, matches: [] as string[], fallback: true }
  const kind = KIND_PRIORITY.find((candidate) => (found.get(candidate)?.length ?? 0) === best) ?? "planning"
  return { kind, matches: found.get(kind) ?? [], fallback: false }
}

const pathMentions = (text: string) => {
  const found = new Set<string>()
  for (const raw of text.toLowerCase().split(/[\s,;:()'"\[\]{}<>]+/)) {
    const token = raw.replace(/[.!?]+$/, "").replaceAll("\\", "/")
    if (token.length === 0) continue
    const slashes = token.split("/").length - 1
    const looksLikePath = PATH_SHAPE.test(token) || FILE_EXTENSION.test(token)
    if (!looksLikePath) continue
    if (!token.includes(".") && slashes < 2) continue
    found.add(token)
  }
  return [...found]
}

const conjunctionCount = (text: string) =>
  (text.match(/,/g)?.length ?? 0) + (text.match(/\band\b/gi)?.length ?? 0)

const hasMarker = (lower: string, marker: string) =>
  marker.includes(" ") ? lower.includes(marker) : new RegExp(`\\b${marker}\\b`).test(lower)

const ambiguityCount = (lower: string) =>
  AMBIGUITY_MARKERS.filter((marker) => hasMarker(lower, marker)).length + (lower.includes("?") ? 1 : 0)

const riskMatches = (tokens: ReadonlyArray<string>, lower: string) => ({
  high: unique([
    ...matchedKeywords(tokens, HIGH_RISK_WORDS),
    ...HIGH_RISK_PHRASES.filter((phrase) => lower.includes(phrase)),
  ]),
  medium: unique(matchedKeywords(tokens, MEDIUM_RISK_WORDS)),
})

const complexityOf = (
  text: string,
  paths: ReadonlyArray<string>,
  conjunctions: number,
  ambiguity: number,
  highRisk: boolean,
): 1 | 2 | 3 | 4 | 5 => {
  const lengthPoints = text.length >= 700 ? 2 : text.length >= 260 ? 1 : 0
  const conjunctionPoints = conjunctions >= 5 ? 2 : conjunctions >= 2 ? 1 : 0
  const pathPoints = paths.length >= 3 ? 2 : paths.length >= 1 ? 1 : 0
  const ambiguityPoints = ambiguity >= 2 ? 2 : ambiguity === 1 ? 1 : 0
  const riskPoints = highRisk ? 1 : 0
  const raw = 1 + lengthPoints + conjunctionPoints + pathPoints + ambiguityPoints + riskPoints
  if (raw > 5) return 5
  if (raw < 1) return 1
  return raw as 1 | 2 | 3 | 4 | 5
}

export const classify = (text: string): TaskProfile => {
  const tokens = tokenize(text)
  const lower = text.toLowerCase()
  const kind = pickKind(tokens)
  const paths = pathMentions(text)
  const conjunctions = conjunctionCount(text)
  const ambiguity = ambiguityCount(lower)
  const risks = riskMatches(tokens, lower)
  const complexity = complexityOf(text, paths, conjunctions, ambiguity, risks.high.length > 0)
  const risk = risks.high.length > 0 ? "high" : risks.medium.length > 0 || complexity >= 4 ? "medium" : "low"
  const searchHeavy = kind.kind === "research" || matchedKeywords(tokens, SEARCH_MARKERS).length > 0
  const multiFile = paths.length >= 2 || MULTI_MARKERS.test(lower)
  const serial = SERIAL_MARKERS.test(lower)
  const parallelizable = risks.high.length === 0 && !serial && (multiFile || searchHeavy)
  const markers = [
    ...(paths.length > 0 ? [`files:${paths.length}`] : []),
    ...(conjunctions >= 2 ? ["multi-clause"] : []),
    ...(ambiguity > 0 ? ["ambiguous"] : []),
    ...(risks.high.length > 0 ? ["destructive"] : []),
    ...(parallelizable ? ["parallel"] : ["serial"]),
    ...(kind.fallback ? ["default:planning"] : []),
  ]
  const signals = unique([...kind.matches, ...risks.high, ...risks.medium, ...markers])
  return { kind: kind.kind, complexity, parallelizable, risk, signals }
}

const clamp01 = (value: number) => {
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

const normalize = (value: number, min: number, max: number) => (max <= min ? 0 : (value - min) / (max - min))

const strengthOf = (agent: AgentProfile, kind: TaskKind) => {
  const index = agent.strengths.indexOf(kind)
  if (index === 0) return { value: 1, reason: `primary strength:${kind}` }
  if (index > 0) return { value: Math.max(0.6, 1 - index * 0.15), reason: `secondary strength:${kind}` }
  if (agent.tags.some((tag) => tag.toLowerCase() === kind)) return { value: 0.45, reason: `tag:${kind}` }
  return { value: 0, reason: `no ${kind} strength` }
}

const bounds = (values: ReadonlyArray<number>) => {
  let min = values[0] ?? 0
  let max = values[0] ?? 0
  for (const value of values) {
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return { min, max }
}

const compareScores = (left: AgentScore, right: AgentScore) => {
  if (right.score !== left.score) return right.score - left.score
  if (right.agent.quality !== left.agent.quality) return right.agent.quality - left.agent.quality
  if (left.agent.cost !== right.agent.cost) return left.agent.cost - right.agent.cost
  if (left.agent.latency !== right.agent.latency) return left.agent.latency - right.agent.latency
  if (left.agent.id < right.agent.id) return -1
  if (left.agent.id > right.agent.id) return 1
  return 0
}

const round = (value: number, digits: number) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export const rankAgents = (profile: TaskProfile, agents: ReadonlyArray<AgentProfile>): AgentScore[] => {
  if (agents.length === 0) return []
  const costs = bounds(agents.map((agent) => agent.cost))
  const latencies = bounds(agents.map((agent) => agent.latency))
  const scored = agents.map((agent) => {
    const strength = strengthOf(agent, profile.kind)
    const quality = clamp01(agent.quality)
    const costNorm = normalize(agent.cost, costs.min, costs.max)
    const latencyNorm = normalize(agent.latency, latencies.min, latencies.max)
    const penalty =
      agent.maxComplexity !== undefined && agent.maxComplexity < profile.complexity
        ? 0.2 * (profile.complexity - agent.maxComplexity)
        : 0
    const score =
      0.5 * strength.value + 0.25 * quality + 0.15 * (1 - costNorm) + 0.1 * (1 - latencyNorm) - penalty
    const reasons = [
      strength.reason,
      `quality:${quality.toFixed(2)}`,
      `cost:${agent.cost} normalized:${costNorm.toFixed(2)}`,
      `latency:${agent.latency} normalized:${latencyNorm.toFixed(2)}`,
      ...(penalty > 0 ? [`complexity ${profile.complexity} exceeds max ${agent.maxComplexity}`] : []),
    ]
    return { agent, score: round(score, 6), reasons }
  })
  return scored.sort(compareScores)
}

const pickForRole = (
  role: TaskKind,
  profile: TaskProfile,
  agents: ReadonlyArray<AgentProfile>,
  used: ReadonlySet<string>,
) => {
  const ranked = rankAgents({ ...profile, kind: role }, agents)
  const specialist = ranked.find((item) => !used.has(item.agent.id) && item.agent.strengths.includes(role))
  if (specialist) return { agent: specialist, role, via: "strength" as const }
  const tagged = ranked.find(
    (item) => !used.has(item.agent.id) && item.agent.tags.some((tag) => tag.toLowerCase() === role),
  )
  if (tagged) return { agent: tagged, role, via: "tag" as const }
  return undefined
}

export const chooseTeam = (
  profile: TaskProfile,
  agents: ReadonlyArray<AgentProfile>,
  size = 3,
): AgentScore[] => {
  if (agents.length === 0) return []
  const limit = Math.min(Math.max(0, Math.trunc(size)), agents.length)
  if (limit === 0) return []
  const used = new Set<string>()
  const team: AgentScore[] = []
  for (const role of TEAM_ROLES[profile.kind]) {
    if (team.length >= limit) break
    const pick = pickForRole(role, profile, agents, used)
    if (!pick) continue
    used.add(pick.agent.agent.id)
    team.push({ ...pick.agent, reasons: [`role:${role} (${pick.via})`, ...pick.agent.reasons] })
  }
  for (const item of rankAgents(profile, agents)) {
    if (team.length >= limit) break
    if (used.has(item.agent.id)) continue
    used.add(item.agent.id)
    team.push({ ...item, reasons: ["role:generalist", ...item.reasons] })
  }
  return team
}

export const explain = (profile: TaskProfile) => {
  const mode = profile.parallelizable ? "parallelizable" : "serial"
  const signals = profile.signals.length > 0 ? profile.signals.join(", ") : "none"
  return `${profile.kind} task · complexity ${profile.complexity}/5 · ${profile.risk} risk · ${mode} · signals: ${signals}`
}
