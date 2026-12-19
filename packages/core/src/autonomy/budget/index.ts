/**
 * A hierarchical budget governor for multi-agent work. Every budget is a node in a tree: a label names the node, and
 * the node's share is carved out of what its parent has neither spent nor already granted. Spend rolls up to every
 * ancestor, so a leaf can never consume more than its own grant or the grant of any budget above it.
 *
 * Labels are `/`-separated paths. `""` is the root budget; `"planner"` is a child of the root, `"planner/scout"` a
 * child of `"planner"`, and so on. A path whose parent is not open cannot be opened.
 *
 * `remaining(label)` is the capacity of that label's whole subtree: its grant minus everything it and its descendants
 * spent. It therefore includes amounts already granted to open children. A label's own spend is limited to the part of
 * its grant its children have not reserved, and `close` returns the unused remainder so a parent can grant it again.
 */
export const Dimensions = ["tokens", "ms", "calls", "cost"] as const

export type Dimension = (typeof Dimensions)[number]

/** A limit or an amount for each dimension. An omitted dimension is unbounded. */
export interface Budget {
  readonly tokens?: number
  readonly ms?: number
  readonly calls?: number
  readonly cost?: number
}

/** The label of the root budget. It is never closed, and may only be opened implicitly. */
export const ROOT = ""

export type BudgetErrorReason =
  | "invalid-amount"
  | "invalid-label"
  | "invalid-share"
  | "unknown-label"
  | "closed"
  | "parent"
  | "root"

/** A budget was used incorrectly: an unknown or closed label, a missing parent, or a malformed amount. */
export class BudgetError extends Error {
  readonly _tag = "BudgetError"
  readonly reason: BudgetErrorReason
  readonly label: string

  constructor(reason: BudgetErrorReason, label: string, message: string) {
    super(message)
    this.name = "BudgetError"
    this.reason = reason
    this.label = label
  }
}

/**
 * A spend was refused because it would exceed a budget. `label` is the budget that would be exceeded (the tightest
 * one on the path to the root), and `available` is what it had left at that moment. Nothing was spent.
 */
export class BudgetExceeded extends Error {
  readonly _tag = "BudgetExceeded"
  readonly label: string
  readonly dimension: Dimension
  readonly requested: number
  readonly available: number

  constructor(label: string, dimension: Dimension, requested: number, available: number) {
    super(`Budget "${label}" cannot spend ${requested} ${dimension}: ${available} available`)
    this.name = "BudgetExceeded"
    this.label = label
    this.dimension = dimension
    this.requested = requested
    this.available = available
  }
}

/** One budget in a deterministic, label-sorted view of the governor. */
export interface BudgetSnapshot {
  readonly label: string
  readonly parent: string | null
  readonly open: boolean
  /** The grant carved out when the budget was opened. */
  readonly limit: Budget
  /** What this budget spent directly. */
  readonly spent: Budget
  /** What this budget and every descendant spent. */
  readonly consumed: Budget
  /** The unspent grants this budget's open children hold. */
  readonly reserved: Budget
  /** `limit - consumed`: the unspent capacity of this budget's subtree. */
  readonly remaining: Budget
}

export interface Governor {
  /**
   * Carves `share` (0..1) of the parent's unallocated remainder out for `label` and returns the grant. Reopening an
   * open label returns the existing grant without reserving anything again.
   */
  readonly open: (label: string, share: number) => Budget
  /** Spends `delta` on `label`, rolling it up to every ancestor, and returns what remains. Refused spends mutate nothing. */
  readonly spend: (label: string, delta: Budget) => Budget
  /** The unspent capacity of `label`'s subtree, including amounts already granted to its open children. */
  readonly remaining: (label: string) => Budget
  /** Closes `label` and its descendants and returns the unused grant released to its parent. Closing twice is a no-op. */
  readonly close: (label: string) => Budget
  /** Every budget ever opened, sorted by label, including closed ones. */
  readonly snapshot: () => readonly BudgetSnapshot[]
}

interface MutableBudget {
  tokens?: number
  ms?: number
  calls?: number
  cost?: number
}

interface Node {
  readonly label: string
  readonly parent: Node | null
  readonly limit: Record<Dimension, number | undefined>
  readonly spent: Record<Dimension, number>
  readonly consumed: Record<Dimension, number>
  readonly reserved: Record<Dimension, number>
  readonly children: Node[]
  open: boolean
}

const EPSILON = 1e-9
const COST_SCALE = 1e6

function zeroes(): Record<Dimension, number> {
  return { tokens: 0, ms: 0, calls: 0, cost: 0 }
}

function amounts(): Record<Dimension, number | undefined> {
  return { tokens: undefined, ms: undefined, calls: undefined, cost: undefined }
}

function checkAmount(value: number, label: string, dimension: Dimension): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new BudgetError("invalid-amount", label, `Budget "${label}" has an invalid ${dimension}: ${value}`)
  }
  return value
}

/** Discrete dimensions are granted in whole units, so a child's grant never exceeds its share. */
function granule(dimension: Dimension, value: number): number {
  if (dimension === "tokens" || dimension === "calls") return Math.floor(value + EPSILON)
  return Math.floor(value * COST_SCALE) / COST_SCALE
}

function limits(budget: Budget, label: string): Record<Dimension, number | undefined> {
  const out = amounts()
  for (const dimension of Dimensions) {
    const value = budget[dimension]
    if (value === undefined) continue
    const checked = checkAmount(value, label, dimension)
    out[dimension] = dimension === "tokens" || dimension === "calls" ? Math.floor(checked) : checked
  }
  return out
}

function limitBudget(limit: Record<Dimension, number | undefined>): Budget {
  const out: MutableBudget = {}
  for (const dimension of Dimensions) {
    const value = limit[dimension]
    if (value !== undefined) out[dimension] = value
  }
  return out
}

function valueBudget(value: Record<Dimension, number>, limit: Record<Dimension, number | undefined>): Budget {
  const out: MutableBudget = {}
  for (const dimension of Dimensions) {
    const amount = value[dimension]
    if (amount !== 0 || limit[dimension] !== undefined) out[dimension] = amount
  }
  return out
}

function remainingBudget(node: Node): Budget {
  const out: MutableBudget = {}
  for (const dimension of Dimensions) {
    const limit = node.limit[dimension]
    if (limit === undefined) continue
    out[dimension] = Math.max(0, limit - node.consumed[dimension])
  }
  return out
}

function parentOf(label: string): string {
  const slash = label.lastIndexOf("/")
  return slash === -1 ? ROOT : label.slice(0, slash)
}

function checkLabel(label: string): string {
  if (label === ROOT) throw new BudgetError("root", label, "The root budget is built from the root budget, not opened")
  const segments = label.split("/")
  if (label.length === 0 || segments.some((segment) => segment.length === 0)) {
    throw new BudgetError("invalid-label", label, `Budget label "${label}" is not a valid path`)
  }
  return label
}

function checkShare(share: number, label: string): number {
  if (!Number.isFinite(share) || share < 0 || share > 1) {
    throw new BudgetError("invalid-share", label, `Budget "${label}" needs a share between 0 and 1, not ${share}`)
  }
  return share
}

/** How much this budget may still spend itself, after its own spend and its children's reservations. */
function ownHeadroom(node: Node, dimension: Dimension): number | undefined {
  const limit = node.limit[dimension]
  if (limit === undefined) return undefined
  return limit - node.consumed[dimension] - node.reserved[dimension]
}

/**
 * The tightest cap on a spend by `node` in `dimension`. An ancestor's cap adds back what the path below it reserved,
 * because that reservation is exactly what this spend is drawing from.
 */
function headroom(node: Node, dimension: Dimension): { label: string; available: number } | undefined {
  const own = ownHeadroom(node, dimension)
  if (own === undefined) return undefined
  let tightest = { label: node.label, available: own }
  let child = node
  let ancestor = node.parent
  while (ancestor) {
    const limit = ancestor.limit[dimension]
    if (limit === undefined) break
    const held = (child.limit[dimension] ?? 0) - child.consumed[dimension]
    const available = limit - ancestor.consumed[dimension] - ancestor.reserved[dimension] + held
    if (available < tightest.available) tightest = { label: ancestor.label, available }
    child = ancestor
    ancestor = ancestor.parent
  }
  return tightest
}

function applySpend(node: Node, dimension: Dimension, amount: number): void {
  node.spent[dimension] += amount
  let current: Node | null = node
  while (current) {
    current.consumed[dimension] += amount
    if (current !== node) current.reserved[dimension] = Math.max(0, current.reserved[dimension] - amount)
    current = current.parent
  }
}

export function makeGovernor(root: Budget): Governor {
  const nodes = new Map<string, Node>()
  const rootNode: Node = {
    label: ROOT,
    parent: null,
    limit: limits(root, ROOT),
    spent: zeroes(),
    consumed: zeroes(),
    reserved: zeroes(),
    children: [],
    open: true,
  }
  nodes.set(ROOT, rootNode)

  function node(label: string): Node {
    const found = nodes.get(label)
    if (!found) throw new BudgetError("unknown-label", label, `There is no budget labelled "${label}"`)
    return found
  }

  function open(label: string, share: number): Budget {
    checkLabel(label)
    const existing = nodes.get(label)
    if (existing) {
      if (!existing.open) throw new BudgetError("closed", label, `Budget "${label}" is closed and cannot be reopened`)
      return limitBudget(existing.limit)
    }
    const parent = nodes.get(parentOf(label))
    if (!parent) {
      throw new BudgetError("parent", label, `Budget "${label}" needs its parent "${parentOf(label)}" to be open`)
    }
    if (!parent.open) {
      throw new BudgetError("parent", label, `Budget "${label}" needs its open parent "${parent.label}"`)
    }
    const granted = checkShare(share, label)
    const limit = amounts()
    for (const dimension of Dimensions) {
      const parentLimit = parent.limit[dimension]
      if (parentLimit === undefined) continue
      const allocatable = Math.max(0, parentLimit - parent.consumed[dimension] - parent.reserved[dimension])
      limit[dimension] = granule(dimension, allocatable * granted)
    }
    const child: Node = {
      label,
      parent,
      limit,
      spent: zeroes(),
      consumed: zeroes(),
      reserved: zeroes(),
      children: [],
      open: true,
    }
    nodes.set(label, child)
    parent.children.push(child)
    for (const dimension of Dimensions) {
      const value = limit[dimension]
      if (value !== undefined) parent.reserved[dimension] += value
    }
    return limitBudget(limit)
  }

  function remaining(label: string): Budget {
    return remainingBudget(node(label))
  }

  function spend(label: string, delta: Budget): Budget {
    const target = node(label)
    if (!target.open) throw new BudgetError("closed", label, `Budget "${label}" is closed and cannot spend`)
    const requested: Record<Dimension, number> = zeroes()
    for (const dimension of Dimensions) {
      const value = delta[dimension]
      if (value === undefined) continue
      requested[dimension] = checkAmount(value, label, dimension)
    }
    for (const dimension of Dimensions) {
      const value = delta[dimension]
      if (value === undefined) continue
      const cap = headroom(target, dimension)
      if (!cap) continue
      if (requested[dimension] - cap.available > EPSILON) {
        throw new BudgetExceeded(cap.label, dimension, requested[dimension], Math.max(0, cap.available))
      }
    }
    for (const dimension of Dimensions) {
      const value = delta[dimension]
      if (value === undefined) continue
      applySpend(target, dimension, value)
    }
    return remainingBudget(target)
  }

  function closeNode(target: Node): void {
    for (const child of [...target.children]) closeNode(child)
    if (!target.open) return
    target.open = false
    if (!target.parent) return
    for (const dimension of Dimensions) {
      const limit = target.limit[dimension]
      if (limit === undefined) continue
      const released = Math.max(0, limit - target.consumed[dimension])
      target.parent.reserved[dimension] = Math.max(0, target.parent.reserved[dimension] - released)
    }
  }

  function close(label: string): Budget {
    const target = nodes.get(label)
    if (!target) return {}
    if (label === ROOT) throw new BudgetError("root", label, "The root budget cannot be closed")
    if (!target.open) return {}
    const released: MutableBudget = {}
    for (const dimension of Dimensions) {
      const limit = target.limit[dimension]
      if (limit === undefined) continue
      released[dimension] = Math.max(0, limit - target.consumed[dimension])
    }
    closeNode(target)
    return released
  }

  function snapshot(): readonly BudgetSnapshot[] {
    return [...nodes.values()]
      .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0))
      .map((current) => ({
        label: current.label,
        parent: current.parent ? current.parent.label : null,
        open: current.open,
        limit: limitBudget(current.limit),
        spent: valueBudget(current.spent, current.limit),
        consumed: valueBudget(current.consumed, current.limit),
        reserved: valueBudget(current.reserved, current.limit),
        remaining: remainingBudget(current),
      }))
  }

  return { open, spend, remaining, close, snapshot }
}