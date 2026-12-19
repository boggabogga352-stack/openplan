/** Graph traversals: shortest-path BFS for dependency closure and an iterative Tarjan for import cycles. */
import type { ImpactNode } from "./types.js"

export const comparePaths = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export const breadthFirst = (
  starts: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
  maxDepth: number,
): Map<string, number> => {
  const depth = new Map<string, number>()
  const queue: string[] = []
  for (const start of starts) {
    if (depth.has(start)) continue
    depth.set(start, 0)
    queue.push(start)
  }
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head]
    const current = depth.get(node) ?? 0
    if (current >= maxDepth) continue
    for (const next of edges.get(node) ?? []) {
      if (depth.has(next)) continue
      depth.set(next, current + 1)
      queue.push(next)
    }
  }
  return depth
}

export const rank = (
  depth: ReadonlyMap<string, number>,
  excluded: ReadonlySet<string>,
  limit: number,
): readonly ImpactNode[] => {
  const nodes: ImpactNode[] = []
  for (const [path, distance] of depth) {
    if (excluded.has(path)) continue
    nodes.push({ path, distance })
  }
  nodes.sort((left, right) => left.distance - right.distance || comparePaths(left.path, right.path))
  return nodes.slice(0, Math.max(0, limit))
}

interface Frame {
  readonly node: string
  index: number
}

/**
 * Tarjan's algorithm with an explicit frame stack, so a long import chain cannot overflow the call stack. Components are
 * sorted internally and then by their first member, which makes the output stable across runs and input order.
 */
export const stronglyConnected = (
  nodes: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
): readonly (readonly string[])[] => {
  const indices = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const components: string[][] = []
  let counter = 0

  for (const root of nodes) {
    if (indices.has(root)) continue
    const work: Frame[] = [{ node: root, index: 0 }]
    indices.set(root, counter)
    low.set(root, counter)
    counter += 1
    stack.push(root)
    onStack.add(root)

    while (work.length > 0) {
      const frame = work[work.length - 1]
      const neighbours = edges.get(frame.node) ?? []
      if (frame.index < neighbours.length) {
        const next = neighbours[frame.index]
        frame.index += 1
        if (!indices.has(next)) {
          indices.set(next, counter)
          low.set(next, counter)
          counter += 1
          stack.push(next)
          onStack.add(next)
          work.push({ node: next, index: 0 })
        } else if (onStack.has(next)) {
          const current = low.get(frame.node) ?? 0
          low.set(frame.node, Math.min(current, indices.get(next) ?? current))
        }
        continue
      }

      work.pop()
      const parent = work[work.length - 1]
      if (parent) {
        const current = low.get(parent.node) ?? 0
        low.set(parent.node, Math.min(current, low.get(frame.node) ?? current))
      }
      if (low.get(frame.node) === indices.get(frame.node)) {
        const component: string[] = []
        while (stack.length > 0) {
          const popped = stack.pop() as string
          onStack.delete(popped)
          component.push(popped)
          if (popped === frame.node) break
        }
        components.push(component.sort(comparePaths))
      }
    }
  }

  return components.filter((component) => component.length > 1).sort((left, right) => comparePaths(left[0], right[0]))
}
