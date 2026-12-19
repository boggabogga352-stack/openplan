/**
 * Dependency-aware work graph for the Nexus orchestrator.
 *
 * Nodes are declared with their dependencies and move through a small, explicit
 * state machine (`pending -> running -> completed | failed`, with `blocked` for
 * work stranded behind a failure). The graph is the scheduling substrate: `ready`
 * exposes the work that can start now, `waves` projects the remaining work into
 * parallel batches, and `criticalPath` names the chain that sets the lower bound
 * on wall-clock time.
 *
 * A node may only depend on nodes that are already present, so insertion can
 * never introduce a cycle; only a self-reference is rejected here. Snapshots
 * loaded with `fromJSON` are trusted verbatim, which is why the traversals still
 * defend against cycles.
 *
 * Everything is synchronous and dependency free.
 */

export type NodeState = "pending" | "running" | "completed" | "failed" | "blocked"

export type GraphNode = {
  id: string
  title: string
  role?: string
  deps: string[]
  state: NodeState
  attempts: number
  result?: string
  error?: string
}

export type NodeInput = { id: string; title: string; role?: string; deps?: readonly string[] }

const MARKERS: Record<NodeState, string> = {
  pending: "[ ]",
  running: "[>]",
  completed: "[x]",
  failed: "[!]",
  blocked: "[-]",
}

const clone = (node: GraphNode): GraphNode => ({ ...node, deps: [...node.deps] })

const cloneAll = (nodes: Iterable<GraphNode>): GraphNode[] => [...nodes].map(clone)

const dedupe = (deps: ReadonlyArray<string>): string[] => [...new Set(deps)]

const positionsOf = (ids: Iterable<string>): Map<string, number> =>
  new Map([...ids].map((id, index) => [id, index] as const))

/**
 * Orders two dependency chains by strength: longer wins, and equal-length chains
 * are compared element by element against declaration order so ties resolve the
 * same way on every run.
 */
const compareChains = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
  positions: ReadonlyMap<string, number>,
): number => {
  if (left.length !== right.length) return left.length - right.length
  for (let index = 0; index < left.length; index++) {
    const delta = (positions.get(right[index]) ?? 0) - (positions.get(left[index]) ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

const requireState = (node: GraphNode, expected: NodeState, action: string): void => {
  if (node.state !== expected) throw new Error(`cannot ${action} ${node.id}: expected ${expected}, got ${node.state}`)
}

const renderNode = (node: GraphNode): string => {
  const parts = [`${MARKERS[node.state]} ${node.id}`, node.title]
  if (node.role !== undefined) parts.push(`@${node.role}`)
  if (node.deps.length > 0) parts.push(`deps: ${node.deps.join(", ")}`)
  if (node.attempts > 1) parts.push(`attempt ${node.attempts}`)
  if (node.state === "failed" && node.error !== undefined) parts.push(`error: ${node.error}`)
  if (node.state === "completed" && node.result !== undefined) parts.push(`result: ${node.result}`)
  return parts.join(" · ")
}

const hydrate = Symbol("WorkGraph.hydrate")

export class WorkGraph {
  private readonly index = new Map<string, GraphNode>()

  constructor(nodes: ReadonlyArray<NodeInput> = []) {
    for (const node of nodes) this.add(node)
  }

  /** Adds a node whose dependencies must already exist. Copies the input so later mutation cannot leak in. */
  add(node: NodeInput): this {
    if (node.id.trim().length === 0) throw new Error("node id must not be empty")
    if (this.index.has(node.id)) throw new Error(`duplicate node id: ${node.id}`)
    const deps = dedupe(node.deps ?? [])
    if (deps.includes(node.id)) throw new Error(`cycle detected: ${node.id} depends on itself`)
    const missing = deps.find((dep) => !this.index.has(dep))
    if (missing !== undefined) throw new Error(`unknown dependency: ${missing} (node ${node.id})`)
    this.index.set(node.id, { id: node.id, title: node.title, role: node.role, deps, state: "pending", attempts: 0 })
    return this
  }

  get(id: string): GraphNode | undefined {
    const node = this.index.get(id)
    return node === undefined ? undefined : clone(node)
  }

  nodes(): GraphNode[] {
    return cloneAll(this.index.values())
  }

  /** Pending nodes whose dependencies have all completed, in declaration order. */
  ready(): GraphNode[] {
    return cloneAll(
      [...this.index.values()].filter(
        (node) => node.state === "pending" && node.deps.every((dep) => this.index.get(dep)?.state === "completed"),
      ),
    )
  }

  start(id: string): void {
    const node = this.mustGet(id)
    requireState(node, "pending", "start")
    node.state = "running"
    node.attempts += 1
  }

  complete(id: string, result?: string): void {
    const node = this.mustGet(id)
    requireState(node, "running", "complete")
    node.state = "completed"
    if (result !== undefined) node.result = result
  }

  fail(id: string, error: string): void {
    const node = this.mustGet(id)
    requireState(node, "running", "fail")
    node.state = "failed"
    node.error = error
  }

  /** Returns a failed node to the queue without resetting the attempt counter. */
  retry(id: string): void {
    const node = this.mustGet(id)
    requireState(node, "failed", "retry")
    node.state = "pending"
    delete node.error
  }

  /**
   * Blocks every pending node stranded behind a failed or blocked dependency, and
   * cascades until nothing changes. Running and completed nodes are left alone
   * because their work has already been committed.
   */
  propagateBlocked(): string[] {
    const blocked: string[] = []
    for (;;) {
      const stranded = [...this.index.values()].filter(
        (node) =>
          node.state === "pending" &&
          node.deps.some((dep) => {
            const state = this.index.get(dep)?.state
            return state === "failed" || state === "blocked"
          }),
      )
      if (stranded.length === 0) return blocked
      for (const node of stranded) {
        node.state = "blocked"
        blocked.push(node.id)
      }
    }
  }

  /**
   * Layers the still-pending work into batches that can run in parallel. A node is
   * only placed after every dependency that is itself pending has been placed, and
   * nodes stranded behind a failure are omitted entirely.
   */
  waves(): string[][] {
    const pending = [...this.index.values()].filter((node) => node.state === "pending")
    const scheduled = new Set<string>()
    const waves: string[][] = []
    for (;;) {
      const wave = pending.filter(
        (node) =>
          !scheduled.has(node.id) &&
          node.deps.every((dep) => this.index.get(dep)?.state === "completed" || scheduled.has(dep)),
      )
      if (wave.length === 0) return waves
      const ids = wave.map((node) => node.id)
      for (const id of ids) scheduled.add(id)
      waves.push(ids)
    }
  }

  /** Longest dependency chain over all nodes, ties broken by declaration order. Throws when the graph is cyclic. */
  criticalPath(): string[] {
    const chains = this.chains()
    const positions = positionsOf(this.index.keys())
    return [...this.index.keys()].reduce<string[]>((best, id) => {
      const candidate = chains.get(id) ?? []
      return compareChains(candidate, best, positions) > 0 ? candidate : best
    }, [])
  }

  /** Distance from the nearest root, so roots are `0`. */
  depth(id: string): number {
    const depth = this.depths().get(id)
    if (depth === undefined) throw new Error(`unknown node: ${id}`)
    return depth
  }

  /** Completion ratio in `[0, 1]`; failed and blocked nodes count as finished work. */
  stats(): {
    total: number
    pending: number
    running: number
    completed: number
    failed: number
    blocked: number
    progress: number
  } {
    const counts = { total: 0, pending: 0, running: 0, completed: 0, failed: 0, blocked: 0 }
    for (const node of this.index.values()) {
      counts.total += 1
      counts[node.state] += 1
    }
    const finished = counts.completed + counts.failed + counts.blocked
    const progress = counts.total === 0 ? 0 : Math.round((finished / counts.total) * 10_000) / 10_000
    return { ...counts, progress }
  }

  render(): string {
    const stats = this.stats()
    const header = `WorkGraph ${stats.completed}/${stats.total} completed · ${Math.round(stats.progress * 100)}%`
    return [header, ...[...this.index.values()].map(renderNode)].join("\n")
  }

  toJSON(): GraphNode[] {
    return this.nodes()
  }

  /** Loads a persisted node verbatim; only `fromJSON` calls this. */
  [hydrate](node: GraphNode): void {
    this.index.set(node.id, clone(node))
  }

  private mustGet = (id: string): GraphNode => {
    const node = this.index.get(id)
    if (node === undefined) throw new Error(`unknown node: ${id}`)
    return node
  }

  private measureDepth = (id: string, memo: Map<string, number>, visiting: Set<string>): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) throw new Error(`cycle detected at ${id}`)
    visiting.add(id)
    const value = this.mustGet(id).deps.reduce(
      (deepest, dep) => Math.max(deepest, this.measureDepth(dep, memo, visiting) + 1),
      0,
    )
    visiting.delete(id)
    memo.set(id, value)
    return value
  }

  private depths = (): Map<string, number> => {
    const memo = new Map<string, number>()
    for (const id of this.index.keys()) this.measureDepth(id, memo, new Set())
    return memo
  }

  /** Topological order over dependencies, children first. Throws when the graph is cyclic. */
  private order = (): string[] => {
    const visiting = new Set<string>()
    const done = new Set<string>()
    const ordered: string[] = []
    const visit = (id: string): void => {
      if (done.has(id)) return
      if (visiting.has(id)) throw new Error(`cycle detected at ${id}`)
      visiting.add(id)
      for (const dep of this.mustGet(id).deps) visit(dep)
      visiting.delete(id)
      done.add(id)
      ordered.push(id)
    }
    for (const id of this.index.keys()) visit(id)
    return ordered
  }

  /** Longest chain ending at each node, keyed by node id. */
  private chains = (): Map<string, string[]> => {
    const positions = positionsOf(this.index.keys())
    const chains = new Map<string, string[]>()
    for (const id of this.order()) {
      const best = this.mustGet(id).deps.reduce<string[]>((longest, dep) => {
        const candidate = chains.get(dep) ?? []
        return compareChains(candidate, longest, positions) > 0 ? candidate : longest
      }, [])
      chains.set(id, [...best, id])
    }
    return chains
  }
}

/**
 * Rebuilds a graph from a snapshot, preserving states, attempt counts and results.
 * Snapshots may describe a cycle: validation here only covers identity and
 * dependency integrity, and the traversals reject cycles when they meet one.
 * Inputs are read-only; the graph owns mutable copies of their dependencies.
 */
export const fromJSON = (nodes: ReadonlyArray<Omit<GraphNode, "deps"> & { deps: readonly string[] }>): WorkGraph => {
  const graph = new WorkGraph()
  const ids = new Set(nodes.map((node) => node.id))
  if (ids.size !== nodes.length) throw new Error("duplicate node id in graph snapshot")
  for (const node of nodes) {
    const missing = node.deps.find((dep) => !ids.has(dep))
    if (missing !== undefined) throw new Error(`unknown dependency: ${missing} (node ${node.id})`)
    graph[hydrate]({ ...node, deps: [...node.deps] })
  }
  return graph
}
