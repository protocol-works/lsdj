/** Loom layout (plan §5 + Multi-Ply Timelines): left to right is musical time,
 * down is parallel timelines and branching alternatives. A node is as wide as
 * its trimmed body, a child starts where its parent's out-point is, a node
 * shares a row with its first child, and rows are handed out depth-first —
 * reserving extra vertical rows underneath any expanded node's Ply Stack / Chop
 * Grid drawer so expanded drawers never collide with lower lanes. */

import {
  effectivePlies,
  effectiveTimelines,
  kids,
  pathTo,
  type Loom,
  type LoomNode,
  type LoomTimeline,
} from './loomState'

/** The mockup's geometry: a 62 px node on an 84 px row (a 22 px gutter). */
export const LAYOUT = { gap: 18, row: 84, padX: 190, padY: 52, node: 62 }
export const PX_MIN = 6
export const PX_MAX = 48
export const PX_DEFAULT = 20
const FIT_RESERVED_PX = LAYOUT.padX + 236 + 40

/** Pixel height of one ply row inside an expanded node's Ply Stack drawer. */
export const PLY_ROW_PX = 34
/** Extra drawer chrome height (header + `+ Add layer` / chop bar). */
export const PLY_DRAWER_CHROME_PX = 44

export type NodeBox = { x: number; y: number; w: number; row: number }

export type TimelineLaneBox = {
  id: string
  name: string
  bpm: number
  y: number
  height: number
  explicit: boolean
  empty: boolean
}

export type LoomLayout = {
  boxes: Map<string, NodeBox>
  edges: { from: string; to: string }[]
  width: number
  height: number
}

export type LoomTimelineLayout = LoomLayout & {
  lanes: TimelineLaneBox[]
}

const bodyBars = (n: LoomNode) => n.out - n.in

/** Extra integer rows reserved below `row` when `node` has its Ply Stack or
 * Chop Grid open. */
export function extraRowsForNode(node: LoomNode, rowHeight = LAYOUT.row): number {
  if (!node.expanded && !node.slices) return 0
  let drawerPx = 0
  if (node.expanded) {
    // Group take-group siblings onto one row in the drawer so ply takes stay compact.
    const plies = effectivePlies(node)
    const groups = new Set<string>()
    let visibleRows = 0
    for (const ply of plies) {
      if (ply.takeGroup) {
        if (groups.has(ply.takeGroup)) continue
        groups.add(ply.takeGroup)
      }
      visibleRows += 1
    }
    drawerPx += PLY_DRAWER_CHROME_PX + Math.max(1, visibleRows) * PLY_ROW_PX
  }
  if (node.slices) {
    drawerPx += 42
  }
  return Math.max(1, Math.ceil((drawerPx + 12) / rowHeight))
}

export function layoutLoom(nodes: LoomNode[], pxPerBar: number, opts = LAYOUT): LoomLayout {
  const boxes = new Map<string, NodeBox>()
  const edges: { from: string; to: string }[] = []
  const rowExtra = new Map<number, number>()
  let rows = 0

  const bumpFloor = (afterRow: number) => {
    const extra = rowExtra.get(afterRow) ?? 0
    if (afterRow + 1 + extra > rows) {
      rows = afterRow + 1 + extra
    }
  }

  const place = (node: LoomNode, row: number, x: number) => {
    const span = bodyBars(node) * pxPerBar
    boxes.set(node.id, { x, y: opts.padY + row * opts.row, w: Math.max(24, span - opts.gap), row })
    const extra = extraRowsForNode(node, opts.row)
    if (extra > (rowExtra.get(row) ?? 0)) {
      rowExtra.set(row, extra)
    }
    bumpFloor(row)

    const children = kids(nodes, node.id)
    const rowOf = new Map<string, number>()
    children.forEach((child, i) => {
      if (!rowOf.has(child.id)) {
        const group = child.takeGroup
          ? children.filter((c) => c.takeGroup === child.takeGroup)
          : [child]
        group.forEach((c, j) => {
          if (i === 0 && j === 0) {
            rowOf.set(c.id, row)
          } else {
            bumpFloor(row)
            const assigned = rows++
            rowOf.set(c.id, assigned)
          }
        })
      }
      edges.push({ from: node.id, to: child.id })
      place(child, rowOf.get(child.id)!, x + span)
    })
  }

  nodes
    .filter((n) => n.parentId === null)
    .forEach((root, i) => {
      if (i) rows++ // a blank row between roots
      const startRow = rows++
      place(root, startRow, opts.padX)
    })

  let width = opts.padX
  for (const box of boxes.values()) width = Math.max(width, box.x + box.w)
  return { boxes, edges, width, height: opts.padY + rows * opts.row }
}

/** Multi-timeline layout: groups roots into their horizontal `LoomTimeline`
 * lanes (including empty newly-created timelines so the user can drop songs or
 * weave straight inside a fresh lane) and computes left-margin lane headers. */
export function layoutLoomWithTimelines(
  loom: Pick<Loom, 'nodes' | 'timelines'>,
  pxPerBar: number,
  fallbackLaneName?: (index: number) => string,
  opts = LAYOUT,
): LoomTimelineLayout {
  const { nodes } = loom
  const timelines: LoomTimeline[] = effectiveTimelines(
    loom as Loom,
    fallbackLaneName,
  )
  if (timelines.length === 0) {
    return { ...layoutLoom(nodes, pxPerBar, opts), lanes: [] }
  }

  const explicitIds = new Set((loom.timelines ?? []).map((tl) => tl.id))
  const boxes = new Map<string, NodeBox>()
  const edges: { from: string; to: string }[] = []
  const lanes: TimelineLaneBox[] = []
  const rowExtra = new Map<number, number>()
  let rows = 0

  const bumpFloor = (afterRow: number) => {
    const extra = rowExtra.get(afterRow) ?? 0
    if (afterRow + 1 + extra > rows) {
      rows = afterRow + 1 + extra
    }
  }

  const place = (node: LoomNode, row: number, x: number) => {
    const span = bodyBars(node) * pxPerBar
    boxes.set(node.id, { x, y: opts.padY + row * opts.row, w: Math.max(24, span - opts.gap), row })
    const extra = extraRowsForNode(node, opts.row)
    if (extra > (rowExtra.get(row) ?? 0)) {
      rowExtra.set(row, extra)
    }
    bumpFloor(row)

    const children = kids(nodes, node.id)
    const rowOf = new Map<string, number>()
    children.forEach((child, i) => {
      if (!rowOf.has(child.id)) {
        const group = child.takeGroup
          ? children.filter((c) => c.takeGroup === child.takeGroup)
          : [child]
        group.forEach((c, j) => {
          if (i === 0 && j === 0) {
            rowOf.set(c.id, row)
          } else {
            bumpFloor(row)
            const assigned = rows++
            rowOf.set(c.id, assigned)
          }
        })
      }
      edges.push({ from: node.id, to: child.id })
      place(child, rowOf.get(child.id)!, x + span)
    })
  }

  const roots = nodes.filter((n) => n.parentId === null)
  timelines.forEach((tl, laneIdx) => {
    if (laneIdx > 0) rows++ // blank separator row between timelines
    const laneStartRow = rows
    const laneRoots = roots.filter((r) => (r.timelineId ?? `tl:${r.id}`) === tl.id)
    if (laneRoots.length === 0) {
      rows += 1
    } else {
      laneRoots.forEach((root, rIdx) => {
        if (rIdx > 0) rows++
        const startRow = rows++
        place(root, startRow, opts.padX)
      })
    }
    const laneEndRow = Math.max(laneStartRow + 1, rows)
    lanes.push({
      id: tl.id,
      name: tl.name,
      bpm: tl.bpm,
      y: opts.padY + laneStartRow * opts.row,
      height: Math.max(opts.node, (laneEndRow - laneStartRow) * opts.row - (opts.row - opts.node)),
      explicit: explicitIds.has(tl.id),
      empty: laneRoots.length === 0,
    })
  })

  let width = opts.padX
  for (const box of boxes.values()) width = Math.max(width, box.x + box.w)
  return { boxes, edges, lanes, width, height: opts.padY + rows * opts.row }
}

/** Whole pixels per bar inside the zoom range. */
export const clampPx = (px: number) =>
  Number.isFinite(px) ? Math.max(PX_MIN, Math.min(PX_MAX, Math.round(px))) : PX_DEFAULT

/** The zoom that fits the longest root-to-leaf run into the viewport. */
export function fitPxPerBar(nodes: LoomNode[], viewportWidth: number): number {
  let bars = 0
  for (const n of nodes) bars = Math.max(bars, pathTo(nodes, n.id).reduce((sum, p) => sum + bodyBars(p), 0))
  return bars > 0 ? clampPx((viewportWidth - FIT_RESERVED_PX) / bars) : PX_DEFAULT
}

/** Zoom by `factor` keeping `anchorBar` (the bar under the cursor, measured
 * from the left pad) still on screen: add `scrollDelta` to the scroll offset. */
export function zoomAnchored(px: number, factor: number, anchorBar: number) {
  const next = clampPx(px * factor)
  return { px: next, scrollDelta: anchorBar * (next - px) }
}
