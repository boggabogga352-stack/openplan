export * as Agent from "./agent.js"

import { makeLocationNode } from "@openplan/util/effect/app-node"
import { Array, Context, Effect, Layer, Types } from "effect"
import { Agent } from "@openplan/schema/agent"
import { Bus } from "./bus.js"
import { State } from "./state.js"

export const ID = Agent.ID
export type ID = typeof ID.Type
export const Name = Agent.Name
export type Name = Agent.Name
export const defaultID = ID.make("build")

export const Color = Agent.Color

export const Info = Agent.Info
export type Info = Agent.Info

export { Event } from "@openplan/schema/agent"

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  default?: ID
}

/** One registry revision and the agents it produced. */
export interface Snapshot {
  readonly revision: number
  readonly agents: ReadonlyMap<ID, Info>
  readonly default?: ID
}

/** Everything a resolution needs from one registry revision. */
export interface Index {
  readonly revision: number
  /** The selected default first, then every agent ordered by id. */
  readonly agents: readonly Info[]
  readonly byID: ReadonlyMap<ID, Info>
  readonly selectable: Info | undefined
}

export interface Stats {
  /** Revision of the memoized index, or -1 before the first scan. */
  readonly revision: number
  /** Number of index builds; together with `hits`, the number of lookups. */
  readonly scans: number
  /** Number of lookups served without rebuilding the index. */
  readonly hits: number
  readonly cached: boolean
}

export interface Registry {
  /**
   * The index for this snapshot. While `revision` is unchanged the memoized index
   * is returned as-is, so repeated resolution during a session never re-scans.
   */
  readonly index: (snapshot: Snapshot) => Index
  readonly stats: () => Stats
  /** Drops the memoized index; the next lookup scans again. */
  readonly clear: () => void
}

/** What a failed resolution can tell the caller. */
export interface Unknown {
  readonly id: string
  /** The registered name closest to `id`, when one is close enough to be a typo. */
  readonly suggestion: string | undefined
  /** Every registered name, in listing order. */
  readonly available: readonly string[]
  readonly message: string
}

export type Editor = {
  list: () => readonly Types.DeepMutable<Info>[]
  get: (id: ID) => Types.DeepMutable<Info> | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
  remove: (id: ID) => void
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID) => Effect.Effect<Selection>
  readonly list: () => Effect.Effect<Info[]>
  /** Explains a failed resolution: the closest registered name and the full listing. */
  readonly unknown: (id: ID | string) => Effect.Effect<Unknown>
  /** Memoization counters for the resolution index. */
  readonly stats: () => Effect.Effect<Stats>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/Agent") {}

const selectable = (agent: Info | undefined) =>
  agent && agent.mode !== "subagent" && !agent.hidden ? agent : undefined

const order = (left: Info, right: Info) => {
  const a = String(left.id)
  const b = String(right.id)
  return a < b ? -1 : a > b ? 1 : 0
}

const row = (length: number) => {
  const values: number[] = []
  for (let index = 0; index <= length; index++) values.push(index)
  return values
}

/** Edit distance between two lowercase strings, one row at a time. */
const distance = (left: string, right: string) => {
  if (left === right) return 0
  if (left.length === 0) return right.length
  if (right.length === 0) return left.length
  let previous = row(right.length)
  let current = row(right.length)
  for (let i = 1; i <= left.length; i++) {
    current[0] = i
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost)
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous[right.length]
}

const closest = (id: string, names: readonly string[]) => {
  const target = id.trim().toLowerCase()
  if (target === "") return undefined
  const limit = Math.max(2, Math.floor(target.length / 3))
  let best: { readonly name: string; readonly distance: number } | undefined
  for (const name of names) {
    const candidate = name.toLowerCase()
    if (candidate === target) return name
    const found = distance(target, candidate)
    if (found > limit) continue
    if (best === undefined || found < best.distance || (found === best.distance && name < best.name))
      best = { name, distance: found }
  }
  return best?.name
}

/**
 * The message a failed resolution reports: the name it was given, the closest
 * registered name when it looks like a typo, and every name that was available.
 */
export function describeUnknown(id: string, available: readonly string[]): Unknown {
  const suggestion = closest(id, available)
  const parts = [`Unknown agent: ${id}.`]
  if (suggestion !== undefined) parts.push(`Did you mean "${suggestion}"?`)
  parts.push(available.length === 0 ? "No agents are available." : `Available agents: ${available.join(", ")}.`)
  return { id, suggestion, available, message: parts.join(" ") }
}

export function makeRegistry(): Registry {
  let cached: Index | undefined
  const counters = { scans: 0, hits: 0 }
  return {
    index: (snapshot) => {
      if (cached !== undefined && cached.revision === snapshot.revision) {
        counters.hits++
        return cached
      }
      counters.scans++
      const byID = new Map<ID, Info>()
      for (const agent of snapshot.agents.values()) byID.set(agent.id, agent)
      const ordered = Array.fromIterable(byID.values()).toSorted(order)
      const selected =
        (snapshot.default === undefined ? undefined : selectable(byID.get(snapshot.default))) ??
        selectable(byID.get(defaultID)) ??
        ordered.find((agent) => selectable(agent) !== undefined)
      const agents = selected === undefined ? ordered : [selected, ...ordered.filter((agent) => agent.id !== selected.id)]
      cached = { revision: snapshot.revision, agents, byID, selectable: selected }
      return cached
    },
    stats: () => ({ revision: cached?.revision ?? -1, ...counters, cached: cached !== undefined }),
    clear: () => {
      cached = undefined
    },
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const registry = makeRegistry()
    const current = (): Index => {
      const data = state.get()
      return registry.index({ revision: state.revision(), agents: data.agents, default: data.default })
    }
    const state: State.Interface<Data, Editor> = State.create<Data, Editor>({
      name: "agent",
      initial: () => ({ agents: new Map() }),
      editor: (editor) => ({
        list: () => Array.fromIterable(editor.agents.values()).toSorted(order),
        get: (id) => editor.agents.get(id),
        default: (id) => {
          editor.default = id
        },
        update: (id, fn) => {
          const current = editor.agents.get(id) ?? (Info.default(id) as Types.DeepMutable<Info>)
          if (!editor.agents.has(id)) editor.agents.set(id, current)
          fn(current)
          current.id = id
        },
        remove: (id) => {
          editor.agents.delete(id)
        },
      }),
      notify: State.changes(
        (data: Data): readonly Info[] =>
          registry.index({ revision: state.revision(), agents: data.agents, default: data.default }).agents,
        () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid),
      ),
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("Agent.get")(function* (id) {
        return current().byID.get(id)
      }),
      resolve: Effect.fnUntraced(function* (id) {
        const index = current()
        if (id !== undefined) return index.byID.get(ID.make(id))
        return index.selectable
      }),
      select: Effect.fn("Agent.select")(function* (id) {
        const index = current()
        if (id !== undefined) return { id, info: index.byID.get(id) }
        return { id: index.selectable?.id ?? defaultID, info: index.selectable }
      }),
      list: Effect.fn("Agent.list")(function* () {
        return Array.fromIterable(current().agents)
      }),
      unknown: Effect.fn("Agent.unknown")(function* (id) {
        return describeUnknown(String(id), current().agents.map((agent) => String(agent.id)))
      }),
      stats: Effect.fn("Agent.stats")(function* () {
        return registry.stats()
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node] })