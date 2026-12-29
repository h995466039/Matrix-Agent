/**
 * Pure presentation helpers for the conversation timeline: long-message
 * collapsing, day separators, user-turn navigation, search matching and
 * per-turn target descriptors. No runtime imports so unit tests can load this
 * file directly.
 */

export const MESSAGE_COLLAPSE_VISUAL_LINES = 14
export const MESSAGE_COLLAPSE_CHARS = 1400
const VISUAL_LINE_CHARS = 120

export interface PresentationItemLike {
  id: string
  kind: string
  sourceType?: string | null
  authorRef?: string | null
  body?: string | null
  payload?: Record<string, unknown> | null
  createdAt?: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function estimateVisualLines(body: string): number {
  const normalized = body.replace(/\r\n?/g, '\n')
  if (!normalized) return 0
  let lines = 0
  for (const line of normalized.split('\n')) {
    lines += Math.max(1, Math.ceil(line.length / VISUAL_LINE_CHARS))
  }
  return lines
}

export function shouldCollapseMessageBody(body: string): boolean {
  if (!body) return false
  if (body.length > MESSAGE_COLLAPSE_CHARS) return true
  return estimateVisualLines(body) > MESSAGE_COLLAPSE_VISUAL_LINES
}

export function isUserMessageItem(item: PresentationItemLike): boolean {
  if (item.kind !== 'message') return false
  if (item.sourceType === 'studio_user' || item.sourceType === 'user_input') return true
  return item.authorRef === 'user'
}

export function messageSender(author?: string | null): string {
  const name = author?.trim()
  return !name || name === '你' || name === 'user' ? '我' : name
}

export function userMessageIds(items: ReadonlyArray<PresentationItemLike>): string[] {
  const ids: string[] = []
  for (const item of items) {
    if (isUserMessageItem(item) && item.id) ids.push(item.id)
  }
  return ids
}

export function neighborIndex(
  current: number,
  direction: 'prev' | 'next',
  total: number,
): number {
  if (total <= 0) return -1
  if (current < 0 || current >= total) return direction === 'prev' ? total - 1 : 0
  const delta = direction === 'prev' ? -1 : 1
  return (current + delta + total) % total
}

export function searchableItemText(item: PresentationItemLike): string {
  const payload = asRecord(item.payload)
  const pieces: string[] = []
  if (item.body) pieces.push(item.body)
  for (const key of ['summary', 'title', 'name', 'tool', 'reason', 'message', 'argsPreview', 'resultPreview']) {
    const value = payload[key]
    if (typeof value === 'string' && value) pieces.push(value)
  }
  if (!pieces.length && item.payload) {
    try {
      pieces.push(JSON.stringify(item.payload))
    } catch {
      // ignore circular or non-serializable payloads
    }
  }
  return pieces.join('\n')
}

export function searchItemIds(
  items: ReadonlyArray<PresentationItemLike>,
  rawQuery: string,
): string[] {
  const query = rawQuery.trim().toLocaleLowerCase()
  if (!query) return []
  const ids: string[] = []
  for (const item of items) {
    if (!item.id) continue
    if (searchableItemText(item).toLocaleLowerCase().includes(query)) ids.push(item.id)
  }
  return ids
}

export interface TurnTargetInfo {
  key: string
  name: string
  modelId: string
  label: string
}

export function turnTargetOfItem(item: PresentationItemLike): TurnTargetInfo | null {
  if (!isUserMessageItem(item)) return null
  const payload = asRecord(item.payload)
  const name =
    asString(payload.targetName) ||
    asString(payload.authorName) ||
    (() => {
      const target = asRecord(payload.target)
      const kind = asString(target.kind)
      const id = asString(target.id)
      return kind && id ? id : kind
    })()
  const modelId = asString(payload.modelId)
  if (!name && !modelId) return null
  const safeName = name || '未命名对象'
  const label = modelId && modelId !== safeName ? `${safeName} · ${modelId}` : safeName
  return { key: `${safeName}|${modelId}`, name: safeName, modelId, label }
}

export function conversationTurnTargets(
  items: ReadonlyArray<PresentationItemLike>,
): TurnTargetInfo[] {
  const seen = new Set<string>()
  const targets: TurnTargetInfo[] = []
  for (const item of items) {
    const target = turnTargetOfItem(item)
    if (!target || seen.has(target.key)) continue
    seen.add(target.key)
    targets.push(target)
  }
  return targets
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function dayKeyOf(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function formatDaySeparator(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const dateDay = startOfLocalDay(date)
  const today = startOfLocalDay(now)
  const dayDiff = Math.round((today - dateDay) / 86_400_000)
  const month = date.getMonth() + 1
  const day = date.getDate()
  const weekday = WEEKDAYS[date.getDay()]
  if (dayDiff === 0) return `今天 · ${weekday}`
  if (dayDiff === 1) return `昨天 · ${weekday}`
  if (date.getFullYear() === now.getFullYear()) return `${month}月${day}日 · ${weekday}`
  return `${date.getFullYear()}年${month}月${day}日 · ${weekday}`
}
