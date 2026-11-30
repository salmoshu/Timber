import type { ArchSpec } from '../shared/types'

type Node = NonNullable<ArchSpec['components']>[number]
type Edge = NonNullable<ArchSpec['connections']>[number]
type Boundary = NonNullable<ArchSpec['boundaries']>[number]
export type ArchitectureCell = { row: number; col: number }
type Box = { x: number; y: number; width: number; height: number }
type Region = { boundary: Boundary; ids: Set<string> }
type Part = { ids: string[]; cells: Map<string, ArchitectureCell> }

const relation = (from: string, to: string): string => JSON.stringify([from, to])
const subset = (a: Set<string>, b: Set<string>): boolean => a.size <= b.size && [...a].every((id) => b.has(id))
const shared = (a: Set<string>, b: Set<string>): boolean => [...a].some((id) => b.has(id))

function regionsFor(boundaries: Boundary[], ids: Set<string>): Region[] {
  return boundaries.flatMap((boundary) => {
    const members = new Set((boundary.wraps ?? []).filter((id) => ids.has(id)))
    return members.size ? [{ boundary, ids: members }] : []
  })
}

/** Infer one reading spine from emphasis, without turning return or safety links into steps. */
export function architecturePrimaryFlow(nodes: Node[], edges: Edge[]): string[] {
  const ids = new Set(nodes.map(({ id }) => id))
  const known = edges.filter(({ from, to }) => from !== to && ids.has(from) && ids.has(to))
  const marked = new Set(known.filter(({ variant }) => variant === 'emphasis').map(({ from, to }) => relation(from, to)))
  const next = new Map<string, Set<string>>()
  const hasIncoming = new Set<string>()
  for (const { from, to, variant } of known) {
    if (variant !== 'emphasis' || marked.has(relation(to, from))) continue
    if (!next.has(from)) next.set(from, new Set())
    next.get(from)!.add(to)
    hasIncoming.add(to)
  }
  const starts = [...ids].filter((id) => next.has(id)).sort((a, b) => Number(hasIncoming.has(a)) - Number(hasIncoming.has(b)))
  let best: string[] = []
  let budget = Math.max(128, Math.min(ids.size * 24, 2048))
  const visit = (path: string[]) => {
    if (path.length > best.length) best = path
    if (path.length >= 12 || budget-- <= 0) return
    for (const id of next.get(path.at(-1)!) ?? []) {
      if (budget <= 0) break
      if (!path.includes(id)) visit([...path, id])
    }
  }
  for (const start of starts) {
    if (budget <= 0) break
    visit([start])
  }
  // Extend short rails to an unambiguous terminal output. For a longer
  // central chain, make room for its output below the rail instead.
  if (best.length >= 2 && best.length < 5) {
    const last = best.at(-1)
    const endings = new Set(known.filter(({ from, to, variant }) =>
      from === last && !best.includes(to) && (!variant || variant === 'default')).map(({ to }) => to))
    const end = [...endings][0]
    if (endings.size === 1 && !known.some(({ from }) => from === end)) best = [...best, end]
  }
  return best.length >= 2 ? best : []
}

/** Check composition independently of Archify's edge and label validation. */
export function architectureCompositionIssues(spec: ArchSpec): { overlap: boolean; fold: boolean } {
  const nodes = spec.components ?? []
  const boxes = new Map<string, Box>()
  for (const node of nodes) {
    const grid = spec.layout?.mode === 'grid' ? spec.layout : undefined
    let pos = node.pos
    if (!pos && grid && node.row !== undefined && node.col !== undefined) {
      const [x, y] = grid.origin ?? [40, 80]
      pos = [x + node.col * ((grid.cellW ?? 130) + (grid.gapX ?? 30)),
        y + node.row * ((grid.cellH ?? 64) + (grid.gapY ?? 40))]
    }
    if (!Array.isArray(pos) || pos.length !== 2 || !pos.every(Number.isFinite)) continue
    const [width, height] = Array.isArray(node.size) ? node.size : [120, 60]
    if (!(width > 0 && height > 0)) continue
    boxes.set(node.id, { x: pos[0], y: pos[1], width, height })
  }
  const axes = architecturePrimaryFlow(nodes, spec.connections ?? []).map((id) => {
    const node = boxes.get(id)
    return node ? node.x + node.width / 2 : NaN
  })
  const differences = axes.slice(1).map((x, i) => x - axes[i])
  const fold = differences.some((x) => x > 24) && differences.some((x) => x < -24)
  const frames = regionsFor(spec.boundaries ?? [], new Set(nodes.map(({ id }) => id))).flatMap(({ boundary, ids }) => {
    const members = [...ids].flatMap((id) => boxes.get(id) ?? [])
    if (members.length !== ids.size) return []
    // Match the vendor's frame footprint before it fits the title, with a
    // small allowance below for adjacent borders in authored compositions.
    const pad = typeof boundary.pad === 'number' && Number.isFinite(boundary.pad) ? Math.max(0, boundary.pad) : 30
    return [{
      ids,
      left: Math.min(...members.map(({ x }) => x)) - pad,
      right: Math.max(...members.map(({ x, width }) => x + width)) + pad,
      top: Math.min(...members.map(({ y }) => y)) - Math.max(pad, 22),
      bottom: Math.max(...members.map(({ y, height }) => y + height)) + 20
    }]
  })
  const overlap = frames.some((a, i) => frames.slice(i + 1).some((b) =>
    !shared(a.ids, b.ids) && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 12 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 12))
  return { overlap, fold }
}

/** Fit whole region blocks before routing. Only logical membership determines nesting. */
export function semanticArchitectureCells(nodes: Node[], boundaries: Boundary[], edges: Edge[], spine: string[]): ArchitectureCell[] | undefined {
  const ids = nodes.map(({ id }) => id)
  const all = new Set(ids)
  const regions = regionsFor(boundaries, all)
  if (!spine.length && !regions.some((region) => region.ids.size < ids.length)) return undefined
  const incoming = new Map<string, Set<string>>()
  const outgoing = new Map<string, Set<string>>()
  const supporting = new Map<string, Set<string>>()
  for (const { from, to, variant } of edges) {
    if (!outgoing.has(from)) outgoing.set(from, new Set())
    if (!incoming.has(to)) incoming.set(to, new Set())
    outgoing.get(from)!.add(to)
    incoming.get(to)!.add(from)
    // Feedback and guard links should not pull an upstream input to the
    // far end of the rail just because they happen to be a shorter path.
    if (variant === 'dashed' || variant === 'security') continue
    if (!supporting.has(from)) supporting.set(from, new Set())
    if (!supporting.has(to)) supporting.set(to, new Set())
    supporting.get(from)!.add(to)
    supporting.get(to)!.add(from)
  }

  function leaf(members: string[], preferStack = false): Part {
    const cells = new Map<string, ArchitectureCell>()
    const set = new Set(members)
    const main = spine.filter((id) => set.has(id))
    if (!main.length) {
      const cols = preferStack ? Math.max(1, Math.ceil(members.length / 4))
        : Math.max(1, Math.min(5, Math.ceil(Math.sqrt(members.length * 1.25))))
      const center = Math.floor((Math.ceil(members.length / cols) - 1) / 2)
      members.forEach((id, i) => cells.set(id, { row: Math.floor(i / cols) - center, col: i % cols }))
      return { ids: members, cells }
    }
    const cols = Math.max(main.length, Math.min(3, Math.ceil(Math.sqrt(members.length))))
    const first = Math.floor((cols - main.length) / 2)
    const anchors = new Map<string, { col: number; depth: number }>()
    const queue = [...main]
    const busy = new Set<string>()
    main.forEach((id, i) => {
      const col = first + i
      cells.set(id, { row: 0, col })
      anchors.set(id, { col, depth: 0 })
      busy.add('0:' + col)
    })
    const spread = (neighbors: (id: string) => Iterable<string>) => {
      for (const id of queue) {
        const { col, depth } = anchors.get(id)!
        for (const peer of neighbors(id)) {
          if (!set.has(peer) || anchors.has(peer)) continue
          anchors.set(peer, { col, depth: depth + 1 })
          queue.push(peer)
        }
      }
    }
    spread((id) => supporting.get(id) ?? [])
    spread((id) => [...(incoming.get(id) ?? []), ...(outgoing.get(id) ?? [])])
    for (const id of members.filter((id) => !cells.has(id)).sort((a, b) =>
      (anchors.get(a)?.depth ?? Infinity) - (anchors.get(b)?.depth ?? Infinity))) {
      const { col: anchor, depth } = anchors.get(id) ?? { col: first, depth: Infinity }
      const input = [...(outgoing.get(id) ?? [])].some((to) => (anchors.get(to)?.depth ?? Infinity) < depth)
      const side = input ? -1 : 1
      let chosen: ArchitectureCell | undefined
      let best = Infinity
      for (let offset = 1; offset <= members.length && 2.5 * offset <= best; offset++) {
        for (const sign of [side, -side]) {
          for (let col = 0; col < cols; col++) {
            const row = offset * sign
            const score = 2.5 * offset + Math.abs(col - anchor) * 1.4 + (sign === side ? 0 : 1.8)
            if (score >= best || busy.has(row + ':' + col)) continue
            best = score
            chosen = { row, col }
          }
        }
      }
      if (chosen) {
        cells.set(id, chosen)
        busy.add(chosen.row + ':' + chosen.col)
      }
    }
    return { ids: members, cells }
  }

  function planScope(members: string[]): Part {
    const owner = new Set(members)
    const candidates = regions.filter(({ ids }) => ids.size < owner.size && subset(ids, owner))
    const maximal = candidates.filter(({ ids }, i) => !candidates.some((other, j) =>
      (j < i || other.ids.size > ids.size) && subset(ids, other.ids)))
    if (!maximal.length) return leaf(members)
    const clusters: { ids: Set<string>; count: number }[] = []
    for (const region of maximal) {
      // A model can supply partly overlapping semantic groups. Keep them in
      // the same block rather than duplicating nodes or rewriting membership.
      const joined = clusters.filter((cluster) => shared(cluster.ids, region.ids))
      const united = new Set([...region.ids, ...joined.flatMap(({ ids }) => [...ids])])
      for (const cluster of joined) clusters.splice(clusters.indexOf(cluster), 1)
      clusters.push({ ids: united, count: 1 + joined.reduce((sum, { count }) => sum + count, 0) })
    }
    const parts = clusters.map((cluster) => {
      const ordered = members.filter((id) => cluster.ids.has(id))
      return cluster.count > 1 ? leaf(ordered) : planScope(ordered)
    })
    const placed = new Set(parts.flatMap(({ ids }) => ids))
    const loose = members.filter((id) => !placed.has(id))
    const inputs: string[] = []
    const outputs: string[] = []
    function inputSide(members: string[]): boolean {
      const self = new Set(members)
      const outside = (peers?: Set<string>) => [...(peers ?? [])].filter((id) => owner.has(id) && !self.has(id)).length
      return members.reduce((sum, id) => sum + outside(outgoing.get(id)) - outside(incoming.get(id)), 0) >= 0
    }
    for (const id of loose) {
      if (spine.includes(id)) parts.push(leaf([id]))
      else (inputSide([id]) ? inputs : outputs).push(id)
    }
    if (inputs.length) parts.unshift(leaf(inputs, true))
    if (outputs.length) parts.push(leaf(outputs, true))
    const primary = spine.filter((id) => owner.has(id))
    if (primary.length) {
      const order = (part: Part) => {
        const first = primary.findIndex((id) => part.cells.has(id))
        return first !== -1 ? first : inputSide(part.ids) ? -1 : primary.length
      }
      parts.sort((a, b) => order(a) - order(b))
    } else {
      parts.sort((a, b) => members.indexOf(a.ids[0]) - members.indexOf(b.ids[0]))
    }
    const cells = new Map<string, ArchitectureCell>()
    let next = 0
    for (const part of parts) {
      let width = 0
      for (const [id, cell] of part.cells) {
        cells.set(id, { row: cell.row, col: cell.col + next })
        width = Math.max(width, cell.col + 1)
      }
      next += width
    }
    return { ids: members, cells }
  }

  const { cells } = planScope(ids)
  if (cells.size !== ids.length) return undefined
  const top = Math.min(...[...cells.values()].map(({ row }) => row))
  return ids.map((id) => ({ row: cells.get(id)!.row - top, col: cells.get(id)!.col }))
}
