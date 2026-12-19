import { bullets, clipMiddle, oneLine, truncate, unique } from "./text.js"

export type Handoff = {
  goal: string
  role?: string
  constraints?: string[]
  acceptance?: string[]
  context?: { label: string; text: string }[]
  files?: string[]
  notes?: string
  avoid?: string[]
}

export type BriefOptions = {
  maxTokens?: number
  style?: "concise" | "detailed"
}

type Normalized = {
  goal: string
  role: string
  constraints: string[]
  acceptance: string[]
  context: { label: string; text: string }[]
  files: string[]
  notes: string
  avoid: string[]
}

type Layout = {
  contextChars: number
  listLimit: number
  notesChars: number
  includeConstraints: boolean
  includeFiles: boolean
  includeAvoid: boolean
  includeNotes: boolean
}

type Section = { heading: string; body: string }

const DEFAULT_MAX_TOKENS = 600
const DEFAULT_SUMMARY_TOKENS = 600
const DEFAULT_MERGE_TOKENS = 800
const REDUCED_LIST_LIMIT = 5
const MAX_FINDINGS = 12
const VERDICT = /\b(done|failed|failure|fail|changed|change|changes|tests?|risk|risks|todo)\b/i
const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/
const HEADING = /^\s*#{1,6}\s+(.*)$/
const STYLE = {
  concise: { contextChars: 160, listLimit: REDUCED_LIST_LIMIT },
  detailed: { contextChars: 600, listLimit: Number.POSITIVE_INFINITY },
}

const normalizeKey = (text: string) => oneLine(text).toLowerCase()

const cleanList = (items: ReadonlyArray<string> | undefined) =>
  unique(
    (items ?? []).map((item) => oneLine(item)).filter((item) => item.length > 0),
    normalizeKey,
  )

const normalizeHandoff = (handoff: Handoff): Normalized => ({
  goal: handoff.goal.trim(),
  role: handoff.role?.trim() ?? "",
  constraints: cleanList(handoff.constraints),
  acceptance: cleanList(handoff.acceptance),
  context: (handoff.context ?? [])
    .map((item) => ({ label: oneLine(item.label), text: item.text.trim() }))
    .filter((item) => item.label.length > 0 && item.text.length > 0),
  files: cleanList(handoff.files),
  notes: handoff.notes?.trim() ?? "",
  avoid: cleanList(handoff.avoid),
})

const isBlank = (handoff: Normalized) =>
  handoff.goal.length === 0 &&
  handoff.role.length === 0 &&
  handoff.constraints.length === 0 &&
  handoff.acceptance.length === 0 &&
  handoff.context.length === 0 &&
  handoff.files.length === 0 &&
  handoff.notes.length === 0 &&
  handoff.avoid.length === 0

const contextBody = (entries: ReadonlyArray<{ label: string; text: string }>, budget: number) => {
  const head = Math.max(1, Math.ceil(budget * 0.6))
  const tail = Math.max(0, Math.floor(budget * 0.4))
  return entries.map((entry) => `${entry.label}: ${clipMiddle(entry.text, head, tail)}`).join("\n\n")
}

const limitItems = (items: string[], layout: Layout) =>
  layout.listLimit >= items.length ? items : items.slice(0, Math.max(0, layout.listLimit))

const buildSections = (handoff: Normalized, layout: Layout) => {
  const sections: Section[] = [{ heading: "Goal", body: handoff.goal }]
  if (handoff.role.length > 0) sections.push({ heading: "Role", body: handoff.role })
  if (layout.includeConstraints && handoff.constraints.length > 0)
    sections.push({ heading: "Constraints", body: bullets(limitItems(handoff.constraints, layout)) })
  if (layout.includeFiles && handoff.files.length > 0)
    sections.push({ heading: "Files", body: bullets(limitItems(handoff.files, layout)) })
  if (layout.contextChars > 0 && handoff.context.length > 0)
    sections.push({ heading: "Context", body: contextBody(handoff.context, layout.contextChars) })
  if (handoff.acceptance.length > 0)
    sections.push({ heading: "Acceptance", body: bullets(limitItems(handoff.acceptance, layout)) })
  if (layout.includeAvoid && handoff.avoid.length > 0)
    sections.push({ heading: "Avoid", body: bullets(limitItems(handoff.avoid, layout)) })
  if (layout.includeNotes && layout.notesChars > 0 && handoff.notes.length > 0)
    sections.push({ heading: "Notes", body: truncate(handoff.notes, layout.notesChars) })
  return sections
}

const assemble = (sections: ReadonlyArray<Section>) =>
  sections
    .filter((section) => section.body.trim().length > 0)
    .map((section) => `## ${section.heading}\n${section.body}`)
    .join("\n\n")

const render = (handoff: Normalized, layout: Layout) => assemble(buildSections(handoff, layout))

const cutChars = (text: string, limit: number) => {
  if (limit <= 0) return ""
  if (text.length <= limit) return text
  if (limit === 1) return "…"
  return `${text.slice(0, limit - 1).trimEnd()}…`
}

const fallbackText = (handoff: Normalized) =>
  [
    ...(handoff.goal.length > 0 ? [handoff.goal] : []),
    ...(handoff.role.length > 0 ? [handoff.role] : []),
    ...handoff.constraints,
    ...handoff.files,
    ...handoff.context.map((entry) => entry.text),
    ...handoff.acceptance,
    ...handoff.avoid,
    ...(handoff.notes.length > 0 ? [handoff.notes] : []),
  ].join(" ")

const minimalBrief = (handoff: Normalized, maxChars: number) => {
  const sections: Section[] = []
  if (handoff.goal.length > 0) sections.push({ heading: "Goal", body: handoff.goal })
  if (handoff.acceptance.length > 0)
    sections.push({
      heading: "Acceptance",
      body: bullets(handoff.acceptance.slice(0, REDUCED_LIST_LIMIT)),
    })
  if (sections.length === 0) return cutChars(fallbackText(handoff), maxChars)
  const overhead = sections.reduce(
    (total, section, index) => total + (index === 0 ? 0 : 2) + 3 + section.heading.length + 1,
    0,
  )
  if (overhead + sections.length > maxChars)
    return cutChars(
      sections.map((section) => `## ${section.heading}\n${section.body}`).join("\n\n"),
      maxChars,
    )
  const available = maxChars - overhead
  if (sections.length === 1)
    return `## ${sections[0]?.heading}\n${cutChars(sections[0]?.body ?? "", available)}`
  const goalBudget = Math.max(1, Math.floor(available * 0.4))
  const acceptanceBudget = Math.max(1, available - goalBudget)
  return `## ${sections[0]?.heading}\n${cutChars(sections[0]?.body ?? "", goalBudget)}\n\n## ${sections[1]?.heading}\n${cutChars(sections[1]?.body ?? "", acceptanceBudget)}`
}

const fitContext = (handoff: Normalized, base: Layout, maxChars: number) => {
  const attempt = (budget: number): string | undefined => {
    if (budget <= 0) return undefined
    const text = render(handoff, { ...base, contextChars: budget })
    if (text.length <= maxChars) return text
    return attempt(Math.floor(budget * 0.6))
  }
  return attempt(base.contextChars) ?? render(handoff, { ...base, contextChars: 0 })
}

const reduceBrief = (handoff: Normalized, base: Layout, maxChars: number) => {
  const limited: Layout = { ...base, contextChars: 0, listLimit: REDUCED_LIST_LIMIT }
  const steps: Layout[] = [limited]
  for (const notesChars of [1200, 600, 300, 150, 60, 0]) {
    steps.push({ ...limited, notesChars })
    steps.push({ ...limited, notesChars, includeAvoid: false })
    steps.push({ ...limited, notesChars, includeAvoid: false, includeFiles: false })
  }
  steps.push({
    ...limited,
    notesChars: 0,
    includeAvoid: false,
    includeFiles: false,
    includeConstraints: false,
  })
  return steps.map((layout) => render(handoff, layout)).find((text) => text.length <= maxChars)
}

export const buildBrief = (handoff: Handoff, options: BriefOptions = {}) => {
  const maxTokens = Math.max(1, Math.floor(options.maxTokens ?? DEFAULT_MAX_TOKENS))
  const style = options.style ?? "concise"
  const maxChars = maxTokens * 4
  const normalized = normalizeHandoff(handoff)
  if (isBlank(normalized)) return ""
  const preset = STYLE[style]
  const base: Layout = {
    contextChars: preset.contextChars,
    listLimit: preset.listLimit,
    notesChars: Number.POSITIVE_INFINITY,
    includeConstraints: true,
    includeFiles: true,
    includeAvoid: true,
    includeNotes: true,
  }
  const fixed = render(normalized, { ...base, contextChars: 0 })
  if (fixed.length > maxChars) return reduceBrief(normalized, base, maxChars) ?? minimalBrief(normalized, maxChars)
  if (normalized.context.length === 0) return fixed
  return fitContext(normalized, base, maxChars)
}

const fitCounts = (lines: ReadonlyArray<string>, counts: string, maxChars: number): string => {
  if (lines.length === 0) return cutChars(counts, maxChars)
  const text = `${lines.join("\n")}\n${counts}`
  if (text.length <= maxChars) return text
  return fitCounts(lines.slice(0, -1), counts, maxChars)
}

export const summarizeReport = (report: string, maxTokens: number = DEFAULT_SUMMARY_TOKENS) => {
  const maxChars = Math.max(1, Math.floor(maxTokens)) * 4
  const entries = report
    .split("\n")
    .map((line, index) => ({ line: line.trim(), index }))
    .filter((entry) => entry.line.length > 0)
  if (entries.length === 0) return ""
  const verdicts = entries.filter((entry) => VERDICT.test(entry.line))
  const picked = unique(
    [...entries.slice(0, 3), ...verdicts].sort((a, b) => a.index - b.index),
    (entry) => normalizeKey(entry.line),
  )
  const counts = `(${entries.length} lines, ${picked.length} kept, ${verdicts.length} verdicts)`
  return fitCounts(
    picked.map((entry) => entry.line),
    counts,
    maxChars,
  )
}

export const extractFindings = (report: string) => {
  const findings: string[] = []
  const seen = new Set<string>()
  let fenced = false
  for (const raw of report.split("\n")) {
    const line = raw.trim()
    if (line.startsWith("```")) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const bullet = line.match(BULLET)
    const heading = line.match(HEADING)
    const text = bullet
      ? bullet[1] ?? ""
      : heading
        ? (heading[1] ?? "").replace(/\s+#+\s*$/, "")
        : ""
    const finding = oneLine(text)
    if (finding.length === 0) continue
    const key = normalizeKey(finding)
    if (seen.has(key)) continue
    seen.add(key)
    findings.push(finding)
    if (findings.length >= MAX_FINDINGS) break
  }
  return findings
}

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? ""

export const mergeReports = (
  reports: ReadonlyArray<{ author: string; text: string }>,
  maxTokens: number = DEFAULT_MERGE_TOKENS,
) => {
  const maxChars = Math.max(1, Math.floor(maxTokens)) * 4
  const seen = new Set<string>()
  const blocks = reports.map((report) => {
    const author = oneLine(report.author) || "unknown"
    const findings = extractFindings(report.text)
    const candidates = findings.length > 0 ? findings : [firstLine(report.text)]
    const fresh = candidates.filter((finding) => {
      const key = normalizeKey(finding)
      if (finding.length === 0 || seen.has(key)) return false
      seen.add(key)
      return true
    })
    return `## ${author}\n${fresh.length > 0 ? bullets(fresh) : "- (no new findings)"}`
  })
  return cutChars(blocks.join("\n\n"), maxChars)
}
