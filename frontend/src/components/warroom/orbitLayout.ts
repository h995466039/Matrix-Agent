// Orbit layout maths for the war-room canvas: node placement, edge geometry,
// label collision avoidance and tone mapping. Pure functions, no React.
import type { CustomAgent, MissionThread, Project, Run } from '../../types'

export interface PositionedNode {
  code: string
  name: string
  project?: Project
  thread?: MissionThread
  run?: Run
  agent?: CustomAgent
  xPct: number
  yPct: number
  tone: 'live' | 'warn' | 'danger' | 'done' | 'idle'
  statusLabel: string
  activity: string
  alertCount: number
  progressPct: number
  diffSummary: string
  arriving: boolean
}

export const PHASES = [
  { key: 'analyzing', zh: '分析', en: 'Analyze' },
  { key: 'aligning', zh: '对齐', en: 'Align' },
  { key: 'implementing', zh: '执行', en: 'Execute' },
  { key: 'verifying', zh: '验证', en: 'Verify' },
  { key: 'completed', zh: '交付', en: 'Deliver' },
] as const

export const ACTIVE_RUN_STATES = new Set(['running', 'queued', 'waiting', 'paused', 'blocked'])

export const REPLAY_DURATION_MS = 26_000

export const VIEW_MODE_KEY = 'relay.viewMode'

export const CINEMATIC_KEY = 'relay.cinematic'

export type CanvasViewMode = 'orbit' | 'nexus'

export function readViewMode(): CanvasViewMode {
  try {
    return window.localStorage.getItem(VIEW_MODE_KEY) === 'orbit' ? 'orbit' : 'nexus'
  } catch {
    return 'nexus'
  }
}

export function readCinematic(): boolean {
  try {
    return window.localStorage.getItem(CINEMATIC_KEY) === 'on'
  } catch {
    return false
  }
}

export function phaseIndex(phase: string | undefined): number {
  if (phase === 'aligning') return 1
  if (phase === 'planned' || phase === 'implementing' || phase === 'reworking') return 2
  if (phase === 'verifying') return 3
  if (phase === 'completed' || phase === 'canceled') return 4
  return 0
}

export function toMillis(value: string | undefined): number {
  if (!value) return Number.NaN
  return Date.parse(value)
}

export function computeOrbitPosition(index: number, total: number): { xPct: number; yPct: number } {
  if (total === 1) return { xPct: 50, yPct: 22 }
  if (total === 2) return index === 0 ? { xPct: 21, yPct: 50 } : { xPct: 79, yPct: 50 }
  if (total === 3) {
    return [
      { xPct: 22, yPct: 26 },
      { xPct: 78, yPct: 26 },
      { xPct: 50, yPct: 82 },
    ][index]!
  }
  if (total === 4) {
    return [
      { xPct: 20, yPct: 26 },
      { xPct: 80, yPct: 26 },
      { xPct: 20, yPct: 76 },
      { xPct: 80, yPct: 76 },
    ][index]!
  }
  const angle = -Math.PI / 2 + (index / total) * Math.PI * 2
  const rx = total >= 7 ? 41 : 36
  const ry = total >= 7 ? 38 : 34
  return {
    xPct: 50 + Math.cos(angle) * rx,
    yPct: 50 + Math.sin(angle) * ry,
  }
}

export function computeBezierGeometry(
  x1Pct: number,
  y1Pct: number,
  x2Pct: number,
  y2Pct: number,
  avoidCenter: boolean,
) {
  const mx = (x1Pct + x2Pct) / 2
  const my = (y1Pct + y2Pct) / 2
  const dx = x2Pct - x1Pct
  const dy = y2Pct - y1Pct

  let cx = mx - dy * 0.14
  let cy = my + dx * 0.14

  if (avoidCenter) {
    const distToCenter = Math.hypot(mx - 50, my - 50)
    if (distToCenter < 15) {
      const len = Math.hypot(dx, dy) || 1
      const nx = -dy / len
      const ny = dx / len
      const push = 30
      cx = mx + nx * push
      cy = my + ny * push
    }
  }

  return { cx, cy }
}

export function bezierPoint(
  t: number,
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
): { x: number; y: number } {
  const it = 1 - t
  return {
    x: it * it * x1 + 2 * it * t * cx + t * t * x2,
    y: it * it * y1 + 2 * it * t * cy + t * t * y2,
  }
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export function overlap(a: Rect, b: Rect, pad: number): boolean {
  return !(
    a.x + a.w + pad < b.x ||
    b.x + b.w + pad < a.x ||
    a.y + a.h + pad < b.y ||
    b.y + b.h + pad < a.y
  )
}

export function clampPct(val: number, min: number, max: number) {
  return Math.max(min, Math.min(max, val))
}

export function pickLatestRun(runs: Run[]): Run | undefined {
  const active = runs.find((run) => ACTIVE_RUN_STATES.has(run.state))
  return active ?? runs[runs.length - 1]
}

export function nodeToneFromState(state: string): PositionedNode['tone'] {
  if (state === 'running' || state === 'active' || state === 'queued') return 'live'
  if (
    state === 'waiting' ||
    state === 'review' ||
    state === 'blocked' ||
    state === 'escalated' ||
    state === 'waiting_reply'
  ) {
    return 'warn'
  }
  if (state === 'failed') return 'danger'
  if (state === 'passed' || state === 'completed') return 'done'
  return 'idle'
}

export function nodeWidthPx(count: number): number {
  return count >= 7 ? 176 : count >= 5 ? 206 : 252
}

export function nodeHeightPx(count: number): number {
  return count >= 7 ? 108 : count >= 5 ? 118 : 128
}

export function placeLabel(
  from: { x: number; y: number },
  to: { x: number; y: number },
  control: { x: number; y: number },
  labelChars: number,
  map: { width: number; height: number },
  obstacles: Rect[],
  occupied: Rect[],
  range: [number, number],
): { xPct: number; yPct: number; rect: Rect } {
  const width = Math.min(200, Math.max(84, labelChars * 6.6 + 34))
  const height = 24
  const candidates = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74].map((t) =>
    clampPct(t, range[0], range[1]),
  )

  let best: { xPct: number; yPct: number; rect: Rect; clearance: number } | null = null
  const isClear = (rect: Rect) =>
    !obstacles.some((item) => overlap(rect, item, 8)) &&
    !occupied.some((item) => overlap(rect, item, 6))

  for (const t of candidates) {
    const p = bezierPoint(t, from.x, from.y, control.x, control.y, to.x, to.y)
    const rect: Rect = {
      x: (p.x / 100) * map.width - width / 2,
      y: (p.y / 100) * map.height - height / 2,
      w: width,
      h: height,
    }
    const clearance = [...obstacles, ...occupied].reduce((min, item) => {
      const dx = Math.max(item.x - (rect.x + rect.w), rect.x - (item.x + item.w), 0)
      const dy = Math.max(item.y - (rect.y + rect.h), rect.y - (item.y + item.h), 0)
      return Math.min(min, Math.hypot(dx, dy))
    }, Number.POSITIVE_INFINITY)
    const candidate = { xPct: p.x, yPct: p.y, rect, clearance }
    if (isClear(rect)) return candidate
    if (!best || candidate.clearance > best.clearance) best = candidate
  }

  // Every point on the curve is crowded: walk outward from the best candidate
  // until the pill finds clear air around the core and the repo cards.
  if (best) {
    for (let radius = 16; radius <= 160; radius += 16) {
      for (let step = 0; step < 16; step += 1) {
        const angle = (step / 16) * Math.PI * 2
        const xPct = best.xPct + ((Math.cos(angle) * radius) / map.width) * 100
        const yPct = best.yPct + ((Math.sin(angle) * radius) / map.height) * 100
        if (xPct < 12 || xPct > 88 || yPct < 14 || yPct > 86) continue
        const rect: Rect = {
          x: (xPct / 100) * map.width - width / 2,
          y: (yPct / 100) * map.height - height / 2,
          w: width,
          h: height,
        }
        if (isClear(rect)) return { xPct, yPct, rect }
      }
    }
    return best
  }
  return { xPct: from.x, yPct: from.y, rect: { x: 0, y: 0, w: 0, h: 0 } }
}
