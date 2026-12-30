import type { ConversationProjection } from '../../types'
import type { FlowNode } from './collaborationGraph'

type Step = NonNullable<ConversationProjection['plan']>['steps'][number]

export function planDependencies(steps: Step[]) {
  const previous = new Map<string, string>()
  const dependencies = new Set<string>()
  const entries = steps.toSorted((a, b) => a.orderIndex - b.orderIndex).map((step) => {
    // The original V5 plan format serialized steps per project and omitted dependsOn.
    // An explicit [] in newer plans is always an independent root.
    const last = previous.get(step.projectId)
    const upstream = step.dependsOn ?? (last ? [last] : [])
    previous.set(step.projectId, step.id)
    for (const id of upstream) dependencies.add(id)
    return {
      step,
      id: 'step:' + step.id,
      parents: upstream.length ? upstream.map((id) => 'step:' + id) : ['plan'],
    }
  })
  const leaves = entries.filter(({ step }) => !dependencies.has(step.id)).map(({ id }) => id)
  return { entries, leaves: leaves.length ? leaves : ['plan'] }
}

// Topological layers keep independent steps side by side even when the plan
// lists a consumer before its producer. Ignore dangling links in old snapshots.
function layers(nodes: FlowNode[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const placed = new Set<string>()
  const rows: FlowNode[][] = []
  let remaining = nodes
  while (remaining.length) {
    const ready = remaining.filter((node) => node.parents.every((id) => !byId.has(id) || placed.has(id)))
    if (!ready.length) {
      // A corrupt cyclic projection must neither hang the panel nor draw a cycle.
      rows.push(remaining)
      break
    }
    rows.push(ready)
    for (const node of ready) placed.add(node.id)
    remaining = remaining.filter((node) => !placed.has(node.id))
  }
  return rows
}

interface PlacedNode {
  node: FlowNode
  compact: boolean
  row: number
  x: number
  y: number
  width: number
  height: number
}

interface FlowEdge {
  from: FlowNode
  to: FlowNode
  path: string
}

export const maxVisibleScores = 3
const padding = 16
const gap = 10
const minCardWidth = 106

function nodeHeight(node: FlowNode, compact: boolean) {
  if (node.kind === 'dispatch' && !compact) return 30
  if (node.scores?.length) return 88 + 19 * Math.min(maxVisibleScores, node.scores.length)
  if (node.kind === 'worker' || node.kind === 'step') return node.executor ? 96 : 78
  return compact ? 80 : 60
}

// One rounded horizontal run with a vertical entry and exit.
function bend(x: number, end: number, y: number) {
  if (x === end) return `V ${y}`
  const radius = Math.min(8, Math.abs(end - x) / 2)
  const dx = Math.sign(end - x) * radius
  return `V ${y - radius} Q ${x} ${y} ${x + dx} ${y} H ${end - dx} Q ${end} ${y} ${end} ${y + radius}`
}

function connector(from: PlacedNode, to: PlacedNode, width: number) {
  const start = from.x + from.width / 2
  const end = to.x + to.width / 2
  const top = from.y + from.height
  const bottom = to.y - 5
  // Adjacent parallel ranks can have multiple unrelated forks. Draw these
  // individually so overlapping horizontal segments cannot imply a join.
  if (from.compact && to.compact && to.row === from.row + 1 && start !== end) {
    const middle = (top + bottom) / 2
    return `M ${start} ${top} C ${start} ${middle} ${end} ${middle} ${end} ${bottom}`
  }
  // A short branch may finish before its siblings. Bypass intermediate
  // rows in the outer gutter so that the link never crosses another card.
  const lane = start + end < width ? 6 : width - 6
  const run = to.row === from.row + 1
    ? bend(start, end, (top + bottom) / 2)
    : bend(start, lane, top + 14) + ' ' + bend(lane, end, bottom - 14)
  return `M ${start} ${top} ${run} V ${bottom}`
}

function parentCenter(node: FlowNode, boxes: Map<string, PlacedNode>, width: number) {
  const centers = node.parents.map((id) => {
    const parent = boxes.get(id)
    return parent ? parent.x + parent.width / 2 : width / 2
  })
  return centers.length ? centers.reduce((a, b) => a + b, 0) / centers.length : width / 2
}

export function layoutFlow(nodes: FlowNode[], viewport: number) {
  const rows = layers(nodes)
  const columns = Math.max(1, ...rows.map((row) => row.length))
  const width = Math.max(viewport, 2 * padding + columns * (minCardWidth + gap) - gap, 284)
  const boxes = new Map<string, PlacedNode>()
  const edges: FlowEdge[] = []
  let y = 18
  rows.forEach((row, index) => {
    const compact = row.length > 1
    const maxWidth = compact ? 184 : row[0].kind === 'dispatch' ? 212 : row[0].kind === 'decision' ? 298 : 258
    const cardWidth = Math.min(maxWidth, (width - 2 * padding - (row.length - 1) * gap) / row.length)
    const height = Math.max(...row.map((node) => nodeHeight(node, compact)))
    const offset = (width - row.length * cardWidth - (row.length - 1) * gap) / 2
    // Group siblings under their parents, preserving plan order for ties.
    const ordered = row.toSorted((a, b) => parentCenter(a, boxes, width) - parentCenter(b, boxes, width))
    ordered.forEach((node, column) => {
      const x = offset + column * (cardWidth + gap)
      const box = { node, row: index, x, y, width: cardWidth, height, compact }
      boxes.set(node.id, box)
      for (const id of node.parents) {
        const parent = boxes.get(id)
        if (!parent || parent.row === index) continue
        edges.push({ from: parent.node, to: node, path: connector(parent, box, width) })
      }
    })
    const branching = compact || (rows[index + 1]?.length ?? 0) > 1
    y += height + (branching ? 36 : 26)
  })
  return { width, height: y, boxes: Array.from(boxes.values()), edges }
}
