/**
 * Task-decomposition and scheduling planner.
 *
 * Every entry point is pure and never throws: invalid graphs come back as an
 * `Outcome` with `PlanError` values. All ordering is derived from task ids so
 * the same graph produces the same schedule regardless of input order.
 */

export type Task = {
  readonly id: string
  readonly title: string
  readonly dependsOn: readonly string[]
  /** Weight used by `criticalPath`; defaults to 1. */
  readonly cost?: number
  readonly agent?: string
}

export type CycleDetected = {
  readonly _tag: "CycleDetected"
  /** Closed walk, first and last ids are the same node. */
  readonly path: readonly string[]
}

export type UnknownDependency = {
  readonly _tag: "UnknownDependency"
  readonly task: string
  readonly dependency: string
}

export type DuplicateId = {
  readonly _tag: "DuplicateId"
  readonly id: string
}

export type PlanError = CycleDetected | UnknownDependency | DuplicateId

export type Outcome<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly errors: readonly PlanError[] }

export type Plan = {
  /** Validated tasks sorted by id. */
  readonly tasks: readonly Task[]
  /** Parallel waves; each wave is sorted by id. */
  readonly waves: readonly (readonly Task[])[]
  /** Longest dependency chain, root first, ties broken lexicographically. */
  readonly criticalPath: readonly Task[]
}

/** Validate the graph and derive waves and the critical path in one pass. */
export const plan = (tasks: readonly Task[]): Outcome<Plan> => {
  const validated = validate(tasks)
  if (!validated.ok) return validated
  const schedule = levelOrder(validated.value)
  return {
    ok: true,
    value: {
      tasks: validated.value,
      waves: schedule.waves,
      criticalPath: longestPath(schedule.order),
    },
  }
}

/** Group tasks into topological levels so each wave can run concurrently. */
export const waves = (tasks: readonly Task[]): Outcome<readonly (readonly Task[])[]> => {
  const validated = validate(tasks)
  if (!validated.ok) return validated
  return { ok: true, value: levelOrder(validated.value).waves }
}

/** Longest dependency chain by summed `cost`, root first. */
export const criticalPath = (tasks: readonly Task[]): Outcome<readonly Task[]> => {
  const validated = validate(tasks)
  if (!validated.ok) return validated
  return { ok: true, value: longestPath(levelOrder(validated.value).order) }
}

/**
 * Tasks whose dependencies are all in `done`. Completed tasks themselves are
 * excluded, since they are no longer candidates to run.
 */
export const ready = (tasks: readonly Task[], done: ReadonlySet<string>): readonly Task[] =>
  [...tasks]
    .sort(byId)
    .filter((task) => !done.has(task.id) && task.dependsOn.every((dependency) => done.has(dependency)))

const byId = (left: Task, right: Task) => compareId(left.id, right.id)

const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const fail = (errors: readonly PlanError[]): Outcome<never> => ({ ok: false, errors })

/** Layers validation so duplicates and unknown edges are reported before cycles. */
const validate = (tasks: readonly Task[]): Outcome<readonly Task[]> => {
  const counts = new Map<string, number>()
  for (const task of tasks) counts.set(task.id, (counts.get(task.id) ?? 0) + 1)
  const duplicates = [...counts]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort()
  if (duplicates.length > 0) return fail(duplicates.map((id): DuplicateId => ({ _tag: "DuplicateId", id })))

  const ordered = [...tasks].sort(byId)
  const known = new Set(ordered.map((task) => task.id))
  const unknown = ordered.flatMap((task) =>
    [...task.dependsOn]
      .sort()
      .flatMap((dependency): UnknownDependency[] =>
        known.has(dependency) ? [] : [{ _tag: "UnknownDependency", task: task.id, dependency }],
      ),
  )
  if (unknown.length > 0) return fail(unknown)

  const cycle = findCycle(ordered)
  if (cycle) return fail([{ _tag: "CycleDetected", path: cycle }])

  return { ok: true, value: ordered }
}

const findCycle = (tasks: readonly Task[]): readonly string[] | undefined => {
  const dependencies = new Map<string, readonly string[]>(tasks.map((task) => [task.id, [...task.dependsOn].sort()]))
  const state = new Map<string, "visiting" | "visited">()
  const stack: { id: string; next: number }[] = []
  const path: string[] = []

  for (const task of tasks) {
    if (state.has(task.id)) continue
    state.set(task.id, "visiting")
    path.push(task.id)
    stack.push({ id: task.id, next: 0 })

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const children = dependencies.get(frame.id) ?? []
      if (frame.next >= children.length) {
        state.set(frame.id, "visited")
        stack.pop()
        path.pop()
        continue
      }
      const child = children[frame.next]
      frame.next++
      const seen = state.get(child)
      if (seen === "visiting") return [...path.slice(path.indexOf(child)), child]
      if (seen === "visited") continue
      state.set(child, "visiting")
      path.push(child)
      stack.push({ id: child, next: 0 })
    }
  }
  return undefined
}

const levelOrder = (tasks: readonly Task[]): { waves: Task[][]; order: Task[] } => {
  const dependents = new Map<string, Task[]>(tasks.map((task) => [task.id, []]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn) dependents.get(dependency)?.push(task)
  }

  const remaining = new Map<string, number>(tasks.map((task) => [task.id, task.dependsOn.length]))
  const waves: Task[][] = []
  let current = tasks.filter((task) => task.dependsOn.length === 0)

  while (current.length > 0) {
    waves.push(current)
    const next: Task[] = []
    for (const task of current) {
      for (const dependent of dependents.get(task.id) ?? []) {
        const count = remaining.get(dependent.id)! - 1
        remaining.set(dependent.id, count)
        if (count === 0) next.push(dependent)
      }
    }
    current = next.sort(byId)
  }

  return { waves, order: waves.flat() }
}

const longestPath = (order: readonly Task[]): readonly Task[] => {
  const best = new Map<string, { readonly cost: number; readonly path: readonly Task[] }>()
  let winner: { readonly cost: number; readonly path: readonly Task[] } | undefined

  for (const task of order) {
    let parent: { readonly cost: number; readonly path: readonly Task[] } | undefined
    for (const dependency of [...task.dependsOn].sort()) {
      const candidate = best.get(dependency)
      if (!candidate) continue
      if (!parent) parent = candidate
      else if (candidate.cost > parent.cost) parent = candidate
      else if (candidate.cost === parent.cost && comparePath(candidate.path, parent.path) < 0) parent = candidate
    }

    const entry = {
      cost: (parent?.cost ?? 0) + (task.cost ?? 1),
      path: [...(parent?.path ?? []), task],
    }
    best.set(task.id, entry)
    if (!winner) winner = entry
    else if (entry.cost > winner.cost) winner = entry
    else if (entry.cost === winner.cost && comparePath(entry.path, winner.path) < 0) winner = entry
  }

  return winner?.path ?? []
}

const comparePath = (left: readonly Task[], right: readonly Task[]): number => {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const order = compareId(left[index].id, right[index].id)
    if (order !== 0) return order
  }
  return left.length - right.length
}
