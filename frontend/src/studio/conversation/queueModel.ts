/**
 * Pure persisted follow-up queue model for ordinary Studio replies.
 * Engineering task queues live on the backend and are intentionally untouched.
 * No runtime imports so unit tests can load this file directly.
 */

export interface QueuedFollowUp {
  id: string
  body: string
  createdAt: number
  targetKey?: string | null
  modelId?: string | null
  reasoningEffort?: string
  intent?: 'auto' | 'ask' | 'inspect' | 'plan'
  projectIds?: string[]
  contextMode?: 'thread' | 'latest' | 'fresh' | 'anchor'
  attachments?: unknown[]
  skillBindings?: Array<{
    id: string
    key: string
    version: number
    insertedText: string
  }>
  error?: string
}

export interface FollowUpQueueState {
  items: QueuedFollowUp[]
  paused: boolean
  pauseReason: string
  waitGenId: string | null
  pendingSend: boolean
  editing?: { id: string; body: string }
}

export type GenerationTerminalState =
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'interrupted'
  | 'unknown'

export function emptyFollowUpQueue(): FollowUpQueueState {
  return { items: [], paused: false, pauseReason: '', waitGenId: null, pendingSend: false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

function normalizeQueuedReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim().toLowerCase()
  if (!token || token.length > 32 || !REASONING_EFFORT_PATTERN.test(token)) return undefined
  return token
}

function normalizeSkillBindings(value: unknown): QueuedFollowUp['skillBindings'] {
  if (!Array.isArray(value)) return undefined
  const result: Array<{ id: string; key: string; version: number; insertedText: string }> = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.key !== 'string' ||
      !item.key ||
      typeof item.version !== 'number' ||
      !Number.isFinite(item.version) ||
      typeof item.insertedText !== 'string' ||
      !item.insertedText
    ) {
      continue
    }
    result.push({
      id: item.id,
      key: item.key,
      version: item.version,
      insertedText: item.insertedText,
    })
  }
  return result.length ? result : undefined
}

function normalizeItem(value: unknown): QueuedFollowUp | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || !value.id) return null
  const body = typeof value.body === 'string' ? value.body : ''
  const attachments = Array.isArray(value.attachments) ? value.attachments : undefined
  if (!body.trim() && !(attachments && attachments.length > 0)) return null
  const item: QueuedFollowUp = {
    id: value.id,
    body,
    createdAt:
      typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
        ? value.createdAt
        : 0,
  }
  if (typeof value.targetKey === 'string' || value.targetKey === null) {
    item.targetKey = value.targetKey
  }
  if (typeof value.modelId === 'string' || value.modelId === null) {
    item.modelId = value.modelId
  }
  const reasoningEffort = normalizeQueuedReasoningEffort(value.reasoningEffort)
  if (reasoningEffort) {
    item.reasoningEffort = reasoningEffort
  }
  if (
    value.intent === 'auto' ||
    value.intent === 'ask' ||
    value.intent === 'inspect' ||
    value.intent === 'plan'
  ) {
    item.intent = value.intent
  }
  if (Array.isArray(value.projectIds)) {
    item.projectIds = value.projectIds.filter(
      (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
    )
  }
  if (
    value.contextMode === 'thread' ||
    value.contextMode === 'latest' ||
    value.contextMode === 'fresh' ||
    value.contextMode === 'anchor'
  ) {
    item.contextMode = value.contextMode
  }
  if (attachments) item.attachments = attachments
  const skillBindings = normalizeSkillBindings(value.skillBindings)
  if (skillBindings) item.skillBindings = skillBindings
  if (typeof value.error === 'string' && value.error) item.error = value.error
  return item
}

export function normalizeFollowUpQueue(value: unknown): FollowUpQueueState {
  if (!isRecord(value)) return emptyFollowUpQueue()
  const items = Array.isArray(value.items)
    ? value.items.map(normalizeItem).filter((item): item is QueuedFollowUp => Boolean(item))
    : []
  const paused = value.paused === true
  const pauseReason = typeof value.pauseReason === 'string' ? value.pauseReason : ''
  const waitGenId =
    typeof value.waitGenId === 'string' && value.waitGenId ? value.waitGenId : null
  const pendingSend = value.pendingSend === true
  const queue: FollowUpQueueState = { items, paused, pauseReason, waitGenId, pendingSend }
  const editing = value.editing
  if (
    isRecord(editing) &&
    typeof editing.id === 'string' &&
    typeof editing.body === 'string' &&
    items.some((item) => item.id === editing.id)
  ) {
    queue.editing = { id: editing.id, body: editing.body }
  }
  return queue
}

export function parseFollowUpQueues(raw: string | null | undefined): Record<string, FollowUpQueueState> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return {}
    const result: Record<string, FollowUpQueueState> = {}
    for (const [key, value] of Object.entries(parsed)) {
      const queue = normalizeFollowUpQueue(value)
      if (!isEmptyFollowUpQueue(queue)) result[key] = queue
    }
    return result
  } catch {
    return {}
  }
}

export function serializeFollowUpQueues(queues: Record<string, FollowUpQueueState>): string {
  const cleaned: Record<string, FollowUpQueueState> = {}
  for (const [key, queue] of Object.entries(queues)) {
    if (!isEmptyFollowUpQueue(queue)) cleaned[key] = queue
  }
  return JSON.stringify(cleaned)
}

export function isEmptyFollowUpQueue(queue: FollowUpQueueState): boolean {
  return queue.items.length === 0 && !queue.paused && !queue.pendingSend && !queue.waitGenId
}

/**
 * On reload, a claimed item that never committed may have been accepted or
 * lost. Pause instead of re-sending so refresh/close can never duplicate it.
 */
export function recoverFollowUpQueue(queue: FollowUpQueueState): FollowUpQueueState {
  if (!queue.pendingSend) return queue
  return {
    ...queue,
    pendingSend: false,
    paused: queue.items.length > 0,
    pauseReason: queue.items.length > 0 ? 'pending_send' : '',
  }
}

export function enqueueFollowUp(
  queue: FollowUpQueueState,
  item: QueuedFollowUp,
  waitGenerationId?: string | null,
): FollowUpQueueState {
  return {
    ...queue,
    items: [...queue.items, item],
    waitGenId: queue.waitGenId ?? (waitGenerationId || null),
  }
}

export function removeFollowUp(queue: FollowUpQueueState, id: string): FollowUpQueueState {
  const items = queue.items.filter((item) => item.id !== id)
  if (!items.length && !queue.pendingSend) {
    return emptyFollowUpQueue()
  }
  return { ...queue, items }
}

export function updateFollowUpBody(
  queue: FollowUpQueueState,
  id: string,
  body: string,
): FollowUpQueueState {
  return {
    ...queue,
    items: queue.items.map((item) => {
      if (item.id !== id) return item
      const skillBindings = item.skillBindings?.filter(
        (binding) => body.includes(binding.insertedText),
      )
      return {
        ...item,
        body,
        error: undefined,
        ...(item.skillBindings ? { skillBindings: skillBindings?.length ? skillBindings : undefined } : {}),
      }
    }),
  }
}

export function moveFollowUp(
  queue: FollowUpQueueState,
  id: string,
  direction: 'up' | 'down',
): FollowUpQueueState {
  const index = queue.items.findIndex((item) => item.id === id)
  if (index < 0) return queue
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= queue.items.length) return queue
  const items = [...queue.items]
  const [item] = items.splice(index, 1)
  if (!item) return queue
  items.splice(target, 0, item)
  return { ...queue, items }
}

export function pauseFollowUpQueue(queue: FollowUpQueueState, reason: string): FollowUpQueueState {
  if (!queue.items.length) return queue
  return { ...queue, paused: true, pauseReason: reason }
}

export function resumeFollowUpQueue(queue: FollowUpQueueState): FollowUpQueueState {
  return { ...queue, paused: false, pauseReason: '' }
}

export function markWaitingGeneration(
  queue: FollowUpQueueState,
  generationId: string,
): FollowUpQueueState {
  if (queue.paused || queue.pendingSend || queue.waitGenId || !queue.items.length) return queue
  return { ...queue, waitGenId: generationId }
}

export function claimNextForSend(
  queue: FollowUpQueueState,
): { queue: FollowUpQueueState; item: QueuedFollowUp } | null {
  if (queue.paused || queue.editing || queue.pendingSend || queue.items.length === 0) return null
  const [item, ...rest] = queue.items
  if (!item) return null
  return {
    item,
    queue: { ...queue, items: rest, pendingSend: true, waitGenId: null },
  }
}

export function commitFollowUpSend(
  queue: FollowUpQueueState,
  generationId: string | null,
): FollowUpQueueState {
  if (queue.items.length === 0) return emptyFollowUpQueue()
  if (!generationId) {
    return {
      ...queue,
      pendingSend: false,
      paused: true,
      pauseReason: 'unknown',
      waitGenId: null,
    }
  }
  return {
    ...queue,
    pendingSend: false,
    // A user may have cancelled an edit on a remaining item during this send.
    waitGenId: generationId,
  }
}

export function rollbackFollowUpSend(
  queue: FollowUpQueueState,
  item: QueuedFollowUp,
  reason: string,
): FollowUpQueueState {
  return {
    ...queue,
    pendingSend: false,
    waitGenId: null,
    paused: true,
    pauseReason: 'send_failed',
    items: [{ ...item, error: reason || '发送失败' }, ...queue.items],
  }
}

export function handleGenerationTerminal(
  queue: FollowUpQueueState,
  generationId: string,
  state: GenerationTerminalState,
): { queue: FollowUpQueueState; action: 'none' | 'send_next' | 'paused' } {
  if (queue.pendingSend || queue.editing) return { queue, action: 'none' }
  if (queue.waitGenId && queue.waitGenId !== generationId) {
    return { queue, action: 'none' }
  }
  if (queue.items.length === 0) {
    if (queue.waitGenId === generationId) {
      return {
        queue: { ...queue, waitGenId: null, paused: false, pauseReason: '' },
        action: 'none',
      }
    }
    return { queue, action: 'none' }
  }
  if (state === 'completed') {
    const next = { ...queue, waitGenId: null }
    if (queue.paused) return { queue: next, action: 'none' }
    return { queue: next, action: 'send_next' }
  }
  if (
    state === 'failed' ||
    state === 'stopped' ||
    state === 'interrupted' ||
    state === 'unknown'
  ) {
    if (queue.paused) return { queue: { ...queue, waitGenId: null }, action: 'none' }
    return {
      queue: { ...queue, waitGenId: null, paused: true, pauseReason: state },
      action: 'paused',
    }
  }
  return { queue, action: 'none' }
}
