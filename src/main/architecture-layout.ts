import type { ArchSpec } from '../shared/types'
import { architecturePrimaryFlow, semanticArchitectureCells } from './architecture-composition.ts'

type Point = [number, number]
type Cell = { row: number; col: number }
type Side = 'left' | 'right' | 'top' | 'bottom'
type Component = NonNullable<ArchSpec['components']>[number]
type Connection = NonNullable<ArchSpec['connections']>[number]
type Box = { x: number; y: number; width: number; height: number }

const routeFields = ['fromSide', 'toSide', 'via', 'route', 'channelX', 'channelY', 'labelAt', 'labelDx', 'labelDy', 'labelSegment'] as const

export function hasAuthoredArchitectureRoutes(spec: ArchSpec): boolean {
  return (spec.connections ?? []).some((edge) => routeFields.some((field) => edge[field] !== undefined))
}

/** Retry routing without throwing out a usable authored composition. */
export function withAutomaticArchitectureRoutes(spec: ArchSpec): ArchSpec {
  return {
    ...spec,
    meta: { ...spec.meta, quality_profile: 'showcase' },
    connections: (spec.connections ?? []).map((edge) => {
      const automatic = { ...edge }
      for (const field of routeFields) delete automatic[field]
      return automatic
    }),
  }
}

const ORIGIN = 44
const CARD_HEIGHT = 80
const ROW_GAP = 68
const TARGET_ASPECT = 16 / 9

function textUnits(value: unknown): number {
  return Array.from(String(value ?? '')).reduce((total, char) => total + (char.codePointAt(0)! <= 0x7f ? 1 : 2), 0)
}

function labelWidth(label: string): number {
  return Math.max(30, textUnits(label) * 4.8 + 10)
}

function layoutGap(links: Connection[]): number {
  return links.reduce((max, edge) => Math.max(max, edge.label ? Math.ceil(labelWidth(edge.label) + 24) : 0), 92)
}

/** The old repair overwrote positions but left the AI's row/col hints intact. */
export function isLegacySingleColumnRepair(spec: ArchSpec): boolean {
  const nodes = spec.components ?? []
  const width = nodes[0]?.size?.[0]
  return nodes.length > 1 && typeof width === 'number' && Number.isFinite(width) && !spec.layout &&
    spec.meta?.quality_profile === 'standard' && !spec.boundaries?.length &&
    nodes.every((node, i) => node.pos?.[0] === 40 && node.pos[1] === 40 + 112 * i &&
      node.size?.[0] === width && node.size?.[1] === 80) &&
    (spec.connections ?? []).every((edge, i) => edge.fromSide === 'right' &&
      edge.via?.[0]?.[0] === 88 + width + 20 * i)
}

/** Identify the previous rectangular repair without treating freehand saves as generated grids. */
export function isLegacyLandscapeRepair(spec: ArchSpec): boolean {
  const nodes = spec.components ?? []
  const links = spec.connections ?? []
  const width = nodes[0]?.size?.[0]
  if (nodes.length < 2 || typeof width !== 'number' || !Number.isFinite(width) || spec.layout ||
    spec.meta?.quality_profile !== 'standard' || !links.every((edge) => edge.via?.length)) return false
  const gap = layoutGap(links)
  return nodes.every((node) => Number.isInteger(node.row) && Number.isInteger(node.col) &&
    node.size?.[0] === width && node.size[1] === CARD_HEIGHT &&
    node.pos?.[0] === ORIGIN + node.col! * (width + gap) && node.pos[1] === ORIGIN + node.row! * (CARD_HEIGHT + ROW_GAP))
}

function authoredCells(nodes: Component[]): Cell[] | null {
  if (!nodes.every((node) => Number.isInteger(node.row) && node.row! >= 0 &&
    Number.isInteger(node.col) && node.col! >= 0)) return null
  const rows = [...new Set(nodes.map((node) => node.row!))].sort((a, b) => a - b)
  const cols = [...new Set(nodes.map((node) => node.col!))].sort((a, b) => a - b)
  const rowRanks = new Map(rows.map((row, i) => [row, i]))
  const colRanks = new Map(cols.map((col, i) => [col, i]))
  const cells = nodes.map((node) => ({ row: rowRanks.get(node.row!)!, col: colRanks.get(node.col!)! }))
  return new Set(cells.map(({ row, col }) => row + ':' + col)).size === cells.length ? cells : null
}

function chooseGrid(nodes: Component[], cardWidth: number, columnGap: number): { cells: Cell[]; cols: number; rows: number } {
  const count = nodes.length
  const aspect = (cols: number, rows: number): number => (
    (cols * cardWidth + (cols - 1) * columnGap + ORIGIN * 2) /
    (rows * CARD_HEIGHT + (rows - 1) * ROW_GAP + ORIGIN * 2 + 36)
  )
  const preferred = authoredCells(nodes)
  if (preferred && count > 1) {
    const cols = Math.max(...preferred.map((cell) => cell.col)) + 1
    const rows = Math.max(...preferred.map((cell) => cell.row)) + 1
    const ratio = aspect(cols, rows)
    if (cols > 1 && cols * rows <= count * 1.6 && ratio >= 1.3 && ratio <= 2.4) {
      return { cells: preferred, cols, rows }
    }
  }

  let bestCols = Math.min(2, Math.max(1, count))
  let bestRows = Math.max(1, Math.ceil(count / bestCols))
  let bestCost = Infinity
  for (let cols = bestCols; cols <= Math.min(12, count); cols++) {
    const rows = Math.ceil(count / cols)
    const cost = Math.abs(Math.log(aspect(cols, rows) / TARGET_ASPECT)) + (cols * rows - count) / (count * 4)
    if (cost < bestCost) {
      bestCost = cost
      bestCols = cols
      bestRows = rows
    }
  }
  // Keep authored reading order when reshaping a portrait grid.
  const ordered = nodes.map((_, i) => i)
  if (preferred) ordered.sort((a, b) => preferred[a].row - preferred[b].row || preferred[a].col - preferred[b].col)
  const cells: Cell[] = []
  ordered.forEach((i, position) => { cells[i] = { row: Math.floor(position / bestCols), col: position % bestCols } })
  return { cells, cols: bestCols, rows: bestRows }
}

/** Reuse tracks only when their spans do not meet, or choose the least busy track. */
function lanes(): (aisle: number, a: number, b: number) => number {
  const aisles = new Map<number, Point[][]>()
  const fractions = [0.5, 0.32, 0.68, 0.41, 0.59]
  return (aisle, a, b) => {
    const used = aisles.get(aisle) ?? fractions.map(() => [])
    aisles.set(aisle, used)
    const low = Math.min(a, b) - 4
    const high = Math.max(a, b) + 4
    const cost = (spans: Point[]): number =>
      spans.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(end, high) - Math.max(start, low)), 0)
    let best = 0
    let least = cost(used[0])
    for (let i = 1; i < used.length && least > 0; i++) {
      const overlap = cost(used[i])
      if (overlap < least) { best = i; least = overlap }
    }
    used[best].push([low, high])
    return fractions[best]
  }
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width + 2 && a.x + a.width + 2 > b.x &&
    a.y < b.y + b.height + 2 && a.y + a.height + 2 > b.y
}

function placeLabel(label: string, points: Point[], boxes: Box[], placed: Box[], safe: Point): Point {
  const width = labelWidth(label)
  const rect = ([x, y]: Point): Box => ({ x: x - width / 2, y: y - 10, width, height: 14 })
  const segments = points.slice(1).map((end, i) => ({ start: points[i], end }))
    .sort((a, b) => (
      Math.hypot(b.end[0] - b.start[0], b.end[1] - b.start[1]) -
      Math.hypot(a.end[0] - a.start[0], a.end[1] - a.start[1])
    ))
  const candidates: Point[] = []
  for (const { start, end } of segments) {
    for (const t of [0.5, 0.33, 0.67, 0.2, 0.8]) {
      const x = start[0] + (end[0] - start[0]) * t
      const y = start[1] + (end[1] - start[1]) * t
      if (start[1] === end[1]) candidates.push([x, y - 8], [x, y + 17], [x, y + 3])
      else candidates.push([x, y + 3], [x + width / 2 + 8, y + 3], [x - width / 2 - 8, y + 3])
    }
  }
  candidates.push(safe)
  const result = candidates.find((point) => {
    const bounds = rect(point)
    return bounds.x >= 4 && bounds.y >= 4 &&
      !boxes.some((box) => overlaps(bounds, box)) && !placed.some((box) => overlaps(bounds, box))
  }) ?? safe
  placed.push(rect(result))
  return result
}

/** Allocate a reading rail and whole region blocks before drawing any routes. */
export function createSafeArchitectureSpec(source: ArchSpec): ArchSpec {
  const nodes = source.components ?? []
  const ids = new Set(nodes.map((node) => node.id))
  const links = (source.connections ?? []).filter((edge) => ids.has(edge.from) && ids.has(edge.to))
  const boundaries = (source.boundaries ?? []).map((boundary) => ({
    ...boundary, wraps: boundary.wraps?.filter((id) => ids.has(id)) ?? []
  })).filter((boundary) => boundary.wraps.length)
  const spine = architecturePrimaryFlow(nodes, links)
  const semantic = semanticArchitectureCells(nodes, boundaries, links, spine)
  const main = new Set(spine)
  const measure = (node: Component) => Math.ceil(Math.max(
    textUnits(node.label) * 6.6 - 8, textUnits(node.sublabel) * 3.6 + 8, textUnits(node.tag) * 3.6 + 8
  ) + 16)
  const uniform = nodes.reduce((max, node) => Math.max(max, measure(node)), 160)
  const pad = boundaries.reduce((max, boundary) => Math.max(max, boundary.pad ?? 30), 0)
  const gap = Math.max(layoutGap(links), semantic && pad ? 2 * pad + 32 : 0)
  const origin = semantic ? Math.max(ORIGIN, pad + 40) : ORIGIN
  const { cells, cols, rows } = semantic ? {
    cells: semantic,
    cols: Math.max(...semantic.map(({ col }) => col)) + 1,
    rows: Math.max(...semantic.map(({ row }) => row)) + 1,
  } : chooseGrid(nodes, uniform, gap)
  const sizes: Point[] = nodes.map((node) => semantic ? [Math.max(main.has(node.id) ? 174 : 144, measure(node)),
    main.has(node.id) ? CARD_HEIGHT : 68] : [uniform, CARD_HEIGHT])
  const widths = Array<number>(cols).fill(0)
  const heights = Array<number>(rows).fill(0)
  cells.forEach(({ row, col }, i) => {
    widths[col] = Math.max(widths[col], sizes[i][0])
    heights[row] = Math.max(heights[row], sizes[i][1])
  })
  const offsets = (tracks: number[], gutter: number) => tracks.reduce((positions, size) => {
    positions.push(positions[positions.length - 1] + size + gutter)
    return positions
  }, [origin])
  const x = offsets(widths, gap)
  const y = offsets(heights, ROW_GAP)
  const columnStart = (aisle: number) => x[aisle] - gap
  const rowStart = (aisle: number) => y[aisle] - ROW_GAP
  const components = nodes.map((node, i) => {
    const { row, col } = cells[i]
    const [width, height] = sizes[i]
    const pos: Point = [x[col] + (widths[col] - width) / 2, y[row] + (heights[row] - height) / 2]
    return { ...node, row, col, pos, size: sizes[i] }
  })
  const byId = new Map(components.map((node) => [node.id, node]))
  const boxes = components.map(({ pos: [x, y], size: [width, height] }) => ({ x, y, width, height }))
  const usedLabels: Box[] = []
  const verticalLane = lanes()
  const horizontalLane = lanes()
  const directed = new Set(links.map((edge) => JSON.stringify([edge.from, edge.to])))
  const anchor = (node: typeof components[number], side: Side): Point => {
    const [x, y] = node.pos
    const [width, height] = node.size
    if (side === 'top' || side === 'bottom') return [x + width / 2, y + (side === 'bottom' ? height : 0)]
    return [x + (side === 'right' ? width : 0), y + height / 2]
  }
  const connections = links.map((edge): Connection => {
    const from = byId.get(edge.from)!
    const to = byId.get(edge.to)!
    const dx = to.col - from.col
    const dy = to.row - from.row
    const self = from === to
    const backwardPair = directed.has(JSON.stringify([edge.to, edge.from])) && (dx < 0 || (!dx && dy < 0))
    const directVertical = !dx && Math.abs(dy) === 1 && !backwardPair
    const right = dx ? dx > 0 : cols === 1 || (from.col < cols - 1 && (dy >= 0 || from.col === 0))
    const fromSide: Side = directVertical ? (dy > 0 ? 'bottom' : 'top') : right ? 'right' : 'left'
    const toSide: Side = self ? 'bottom' : directVertical ? (dy > 0 ? 'top' : 'bottom') :
      dx ? (right ? 'left' : 'right') : fromSide
    const start = anchor(from, fromSide)
    const end = anchor(to, toSide)
    const startAisle = from.col + (right ? 1 : 0)
    const endAisle = to.col + (toSide === 'right' ? 1 : 0)
    const safe: Point = [columnStart(startAisle) + gap / 2, start[1] - 9]
    let via: Point[]
    if (directVertical) {
      via = [[start[0], (start[1] + end[1]) / 2]]
      safe[1] = (start[1] + end[1]) / 2
    } else if (self) {
      const bottom = rowStart(from.row + 1)
      const y = bottom + ROW_GAP * horizontalLane(from.row + 1, start[0], end[0])
      const x = columnStart(startAisle) + gap * verticalLane(startAisle, start[1], y)
      via = [[x, start[1]], [x, y], [end[0], y]]
    } else if (startAisle === endAisle && !backwardPair) {
      const x = columnStart(startAisle) + gap * verticalLane(startAisle, start[1], end[1])
      via = start[1] === end[1] ? [[x, start[1]]] : [[x, start[1]], [x, end[1]]]
    } else if (startAisle === endAisle && !dy) {
      // The reciprocal of a direct side-to-side edge takes a short separate track.
      const x = columnStart(startAisle)
      const y = start[1] + 24
      via = [[x + gap * 0.68, start[1]], [x + gap * 0.68, y], [x + gap * 0.32, y], [x + gap * 0.32, end[1]]]
    } else {
      const aisle = dy ? Math.ceil((from.row + to.row) / 2) :
        from.row === rows - 1 && from.row > 0 ? from.row : from.row + 1
      const y = rowStart(aisle) + ROW_GAP * horizontalLane(aisle, start[0], end[0])
      const startX = columnStart(startAisle) + gap * verticalLane(startAisle, start[1], y)
      const endX = columnStart(endAisle) + gap * verticalLane(endAisle, end[1], y)
      via = [[startX, start[1]], [startX, y], [endX, y], [endX, end[1]]]
    }
    const next = { ...edge }
    for (const field of routeFields) delete next[field]
    Object.assign(next, { fromSide, toSide, via })
    if (edge.label) next.labelAt = placeLabel(edge.label, [start, ...via, end], boxes, usedLabels, safe)
    return next
  })
  const meta = { ...source.meta, title: source.meta?.title || '项目架构', output: 'architecture.html', quality_profile: 'standard' }
  delete meta.viewBox
  return { ...source, meta, components, boundaries, connections, layout: undefined }
}
