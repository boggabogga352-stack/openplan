/**
 * Token and cost budget guard for the Nexus orchestrator.
 *
 * A single budget tracks three numbers against optional ceilings: spend that has
 * already happened, spend reserved for in-flight subagents, and per-role spend.
 * Admission is strict, so a reservation is only granted when spent, reserved and
 * the request all fit under every ceiling. Reserved work can still settle above
 * its estimate; the overshoot is recorded so the budget reports exhaustion
 * instead of quietly hiding it.
 *
 * Everything is synchronous and dependency free.
 */

export type Amount = { tokens?: number; cost?: number }
export type BudgetPolicy = { tokens?: number; cost?: number; warnAt?: number }
export type Reservation = { id: string; tokens: number; cost: number }
export type BudgetStatus = "ok" | "warn" | "exhausted"

type Totals = { tokens: number; cost: number }
type Dimension = "tokens" | "cost"

const DIMENSIONS: readonly Dimension[] = ["tokens", "cost"]
const EPSILON = 1e-9
const DEFAULT_WARN_AT = 0.8
const DEFAULT_ROLE = "unassigned"

const zero = (): Totals => ({ tokens: 0, cost: 0 })

const amountOf = (amount: Amount): Totals => ({
  tokens: Math.max(amount.tokens ?? 0, 0),
  cost: Math.max(amount.cost ?? 0, 0),
})

const add = (left: Totals, right: Totals): Totals => ({
  tokens: left.tokens + right.tokens,
  cost: left.cost + right.cost,
})

const ceilingOf = (value: number | undefined) => {
  if (value === undefined) return undefined
  if (!Number.isFinite(value)) return undefined
  return Math.max(value, 0)
}

const ratioOf = (usage: number, ceiling: number | undefined) => {
  if (ceiling === undefined) return 0
  if (ceiling <= 0) return usage > 0 ? Number.POSITIVE_INFINITY : 0
  return usage / ceiling
}

export class Budget {
  private readonly limits: Record<Dimension, number | undefined>
  private readonly warnAt: number
  private readonly policy: BudgetPolicy
  private readonly live = new Map<string, Reservation>()
  private settled = new WeakSet<Reservation>()
  private readonly roles = new Map<string, Totals>()
  private usage: Totals = zero()
  private sequence = 0

  constructor(policy: BudgetPolicy) {
    this.policy = { ...policy }
    this.limits = { tokens: ceilingOf(this.policy.tokens), cost: ceilingOf(this.policy.cost) }
    this.warnAt = this.policy.warnAt ?? DEFAULT_WARN_AT
  }

  /** Total tokens and cost held by spend and live reservations. */
  private committed = (): Totals => {
    const held = [...this.live.values()].reduce((total, reservation) => add(total, reservation), zero())
    return add(this.usage, held)
  }

  private admit = (amount: Totals): boolean => {
    const committed = this.committed()
    return DIMENSIONS.every((dimension) => {
      const ceiling = this.limits[dimension]
      if (ceiling === undefined) return true
      return committed[dimension] + amount[dimension] <= ceiling + EPSILON
    })
  }

  /** Reserve tokens and cost for an in-flight task, or refuse when it would not fit or the id is live. */
  reserve(amount: Amount, id?: string): Reservation | undefined {
    const request = amountOf(amount)
    if (id !== undefined && this.live.has(id)) return undefined
    if (!this.admit(request)) return undefined
    const reservation: Reservation = {
      id: id ?? `reservation-${++this.sequence}`,
      tokens: request.tokens,
      cost: request.cost,
    }
    while (this.live.has(reservation.id)) reservation.id = `reservation-${++this.sequence}`
    this.live.set(reservation.id, { ...reservation })
    return reservation
  }

  /** Replace a live reservation with what the task actually consumed. */
  settle(reservation: Reservation, actual: Amount): void {
    if (this.settled.has(reservation)) return
    this.live.delete(reservation.id)
    this.settled.add(reservation)
    this.usage = add(this.usage, amountOf(actual))
  }

  /** Give a live reservation back without recording any spend. */
  release(reservation: Reservation): void {
    this.live.delete(reservation.id)
  }

  /** Record unreserved spend, attributed to a role when one is given. */
  spend(amount: Amount, role?: string): boolean {
    const request = amountOf(amount)
    if (!this.admit(request)) return false
    this.usage = add(this.usage, request)
    const key = role ?? DEFAULT_ROLE
    this.roles.set(key, add(this.roles.get(key) ?? zero(), request))
    return true
  }

  remaining(): Amount {
    const committed = this.committed()
    const result: Amount = {}
    for (const dimension of DIMENSIONS) {
      const ceiling = this.limits[dimension]
      if (ceiling === undefined) continue
      result[dimension] = Math.max(ceiling - committed[dimension], 0)
    }
    return result
  }

  spent(): Amount {
    return { tokens: this.usage.tokens, cost: this.usage.cost }
  }

  reserved(): Amount {
    return [...this.live.values()].reduce((total, reservation) => add(total, reservation), zero())
  }

  /** Usage against the tightest ceiling, 0 when nothing is capped. */
  ratio(): number {
    const committed = this.committed()
    return DIMENSIONS.reduce(
      (worst, dimension) => Math.max(worst, ratioOf(committed[dimension], this.limits[dimension])),
      0,
    )
  }

  status(): BudgetStatus {
    const ratio = this.ratio()
    if (ratio >= 1 - EPSILON) return "exhausted"
    if (ratio >= this.warnAt) return "warn"
    return "ok"
  }

  affordable(amount: Amount): boolean {
    return this.admit(amountOf(amount))
  }

  project(perTask: Amount, tasks: number): { tokens: number; cost: number; fits: boolean } {
    const count = Math.max(tasks, 0)
    const unit = amountOf(perTask)
    const projected = { tokens: unit.tokens * count, cost: unit.cost * count }
    return { ...projected, fits: this.affordable(projected) }
  }

  byRole(): { role: string; tokens: number; cost: number }[] {
    return [...this.roles.entries()]
      .map(([role, totals]) => ({ role, tokens: totals.tokens, cost: totals.cost }))
      .sort((left, right) => (left.role < right.role ? -1 : left.role > right.role ? 1 : 0))
  }

  snapshot(): {
    policy: BudgetPolicy
    spent: Amount
    reserved: Amount
    ratio: number
    status: BudgetStatus
  } {
    return {
      policy: { ...this.policy, warnAt: this.warnAt },
      spent: this.spent(),
      reserved: this.reserved(),
      ratio: this.ratio(),
      status: this.status(),
    }
  }

  reset(): void {
    this.usage = zero()
    this.live.clear()
    this.settled = new WeakSet()
    this.roles.clear()
    this.sequence = 0
  }
}
