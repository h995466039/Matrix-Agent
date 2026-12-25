import type {
  ConversationProjection,
  StudioGeneration,
  StudioGenerationState,
  StudioToolApprovalItem,
  WorkConversationListItem,
} from '../../types'

export const ACTIVE_GENERATION_STATES: ReadonlySet<StudioGenerationState> = new Set([
  'queued',
  'streaming',
  'stopping',
])

const RESOLVED_DECISION_STATES = new Set(['resolved', 'rejected', 'decided', 'closed'])
const OPEN_CASE_STATES = new Set(['sent', 'answered', 'escalated'])

export const NOTIFICATIONS_ENABLED_KEY = 'relay.desktop.notifications'
const NOTIFICATIONS_SETTING_KEYS = [
  NOTIFICATIONS_ENABLED_KEY,
  'matrix.studio.notifications',
  'relay.studio.notifications',
]

export function desktopNotificationsEnabled(): boolean {
  if (typeof window === 'undefined') return true
  try {
    for (const key of NOTIFICATIONS_SETTING_KEYS) {
      const raw = window.localStorage.getItem(key)
      if (raw === '0' || raw === 'false') return false
    }
    return true
  } catch {
    return true
  }
}

/* ----------------------------------------------------------- active tasks */

export interface ActiveTaskItem {
  id: string
  conversationId: string | null
  title: string
  kind: 'generation' | 'attempt' | 'send'
  label: string
}

export interface ActiveTaskSummary {
  busy: boolean
  count: number
  items: ActiveTaskItem[]
}

export function isActiveGenerationState(
  state: StudioGenerationState | string | null | undefined,
): boolean {
  return state != null && ACTIVE_GENERATION_STATES.has(state as StudioGenerationState)
}

function currentGeneration(projection: ConversationProjection): StudioGeneration | null {
  const studio = projection.studio
  if (!studio) return null
  const { activeGeneration, latestGeneration } = studio
  if (activeGeneration && isActiveGenerationState(activeGeneration.state)) return activeGeneration
  if (latestGeneration) return latestGeneration
  return activeGeneration ?? null
}

function conversationTitleOf(
  conversationId: string,
  titled: string | null | undefined,
  conversations: WorkConversationListItem[],
): string {
  const direct = titled?.trim()
  if (direct) return direct
  const listed = conversations.find((item) => item.conversation.id === conversationId)
  const title = listed?.conversation.title?.trim()
  return title || '会话'
}

export function collectActiveTasks(input: {
  projections: Record<string, ConversationProjection>
  conversations?: WorkConversationListItem[]
  sending?: boolean
  activeTab?: string | null
}): ActiveTaskSummary {
  const conversations = input.conversations ?? []
  const items: ActiveTaskItem[] = []
  const seen = new Set<string>()
  const add = (item: ActiveTaskItem) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    items.push(item)
  }

  for (const [conversationId, projection] of Object.entries(input.projections)) {
    const title = conversationTitleOf(
      conversationId,
      projection.conversation?.title,
      conversations,
    )
    const studio = projection.studio
    const generation = currentGeneration(projection)
    if (studio && generation && isActiveGenerationState(generation.state)) {
      add({
        id: `generation:${conversationId}:${generation.id}`,
        conversationId,
        title,
        kind: 'generation',
        label: generation.state === 'stopping' ? '正在停止生成' : '正在生成回复',
      })
    }
    const activeIds = attemptIdsFor(projection)
    for (const attempt of projection.attempts ?? []) {
      if (attempt.outcome === 'pending') activeIds.add(attempt.id)
    }
    for (const attemptId of activeIds) {
      const attempt = (projection.attempts ?? []).find((entry) => entry.id === attemptId)
      add({
        id: `attempt:${conversationId}:${attemptId}`,
        conversationId,
        title,
        kind: 'attempt',
        label: attempt
          ? `正在执行工程任务 · 尝试 #${attempt.attemptNo}`
          : '正在执行工程任务',
      })
    }
  }

  // Conversation summaries cover background work whose full projection is
  // not loaded in the Studio store yet.
  for (const listed of conversations) {
    const conversationId = listed.conversation.id
    if (input.projections[conversationId]) continue
    const title = conversationTitleOf(conversationId, listed.conversation.title, conversations)
    const activeGenerationId = listed.studio?.activeGenerationId ?? null
    if (activeGenerationId) {
      add({
        id: `generation:${conversationId}:${activeGenerationId}`,
        conversationId,
        title,
        kind: 'generation',
        label: '正在生成回复',
      })
    }
    if ((listed.activeAttemptCount ?? 0) > 0) {
      add({
        id: `attempts:${conversationId}`,
        conversationId,
        title,
        kind: 'attempt',
        label: `正在执行 ${listed.activeAttemptCount} 个工程任务`,
      })
    }
  }

  if (input.sending) {
    const active = input.activeTab ? input.projections[input.activeTab] : null
    const title = active
      ? conversationTitleOf(input.activeTab ?? '', active.conversation?.title, conversations)
      : '当前会话'
    add({
      id: 'send:active',
      conversationId: input.activeTab ?? null,
      title,
      kind: 'send',
      label: '正在发送消息',
    })
  }

  return { busy: items.length > 0, count: items.length, items }
}

/* -------------------------------------------------------------- notifications */

export type DesktopNoticeKind =
  | 'generation-completed'
  | 'generation-failed'
  | 'attempt-completed'
  | 'attempt-failed'
  | 'approval'
  | 'decision'
  | 'tool-approval'

export interface DesktopNotice {
  id: string
  conversationId: string
  kind: DesktopNoticeKind
  title: string
  body: string
}

interface GenerationSnapshot {
  id: string
  state: StudioGenerationState
  errorMessage: string | null
}

interface ConversationMemory {
  generation: GenerationSnapshot | null
  activeAttempts: Set<string>
  pendingKeys: Set<string>
  title: string
}

interface PendingDescriptor {
  kind: 'approval' | 'decision'
  detail: string
}

function generationSnapshot(projection: ConversationProjection): GenerationSnapshot | null {
  const studio = projection.studio
  if (!studio) return null
  const { activeGeneration, latestGeneration } = studio
  let generation: StudioGeneration | null = null
  if (activeGeneration && isActiveGenerationState(activeGeneration.state)) {
    generation = activeGeneration
  } else if (latestGeneration) {
    generation = latestGeneration
  } else if (activeGeneration) {
    generation = activeGeneration
  }
  if (!generation) return null
  return {
    id: generation.id,
    state: generation.state,
    errorMessage: generation.error?.message?.trim() || null,
  }
}

function attemptIdsFor(projection: ConversationProjection): Set<string> {
  const attempts = projection.attempts ?? []
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]))
  const ids = new Set<string>()
  for (const id of projection.activeAttemptIds ?? []) {
    const attempt = byId.get(id)
    if (!attempt || attempt.outcome === 'pending') ids.add(id)
  }
  for (const attempt of attempts) {
    if (attempt.outcome === 'pending') ids.add(attempt.id)
  }
  return ids
}

function pendingDescriptors(projection: ConversationProjection): Map<string, PendingDescriptor> {
  const map = new Map<string, PendingDescriptor>()
  let decisionSpecific = 0
  for (const decision of projection.decisions ?? []) {
    if (RESOLVED_DECISION_STATES.has(decision.state)) continue
    const target = decision.targetId || decision.id
    decisionSpecific += 1
    map.set(`decision:${target}`, {
      kind: 'decision',
      detail: decision.title || decision.body || '有事项等待你决定。',
    })
  }
  for (const item of projection.cases ?? []) {
    if (!OPEN_CASE_STATES.has(item.state)) continue
    if (map.has(`decision:${item.id}`)) continue
    decisionSpecific += 1
    map.set(`case:${item.id}`, {
      kind: 'decision',
      detail: item.purpose || '有协作事项等待确认。',
    })
  }
  const reasons = projection.studio?.pendingReasons ?? []
  if (reasons.includes('authorize')) {
    map.set('reason:authorize', {
      kind: 'approval',
      detail: '有方案等待你授权确认后才会继续执行。',
    })
  }
  if (reasons.includes('decision') && decisionSpecific === 0) {
    map.set('reason:decision', {
      kind: 'decision',
      detail: '有事项等待你决定，打开会话查看详情。',
    })
  }
  return map
}

function compactNoticeText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  let flattened = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    flattened += code < 32 || code === 127 ? ' ' : char
  }
  const clean = flattened.replace(/\s+/g, ' ').trim()
  if (clean.length <= limit) return clean
  return `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

/** Build the one-line desktop notification for a newly waiting AI tool call. */
export function toolApprovalNotice(item: StudioToolApprovalItem): DesktopNotice {
  const conversationId = typeof item.conversationId === 'string' ? item.conversationId : ''
  const conversationTitle = compactNoticeText(item.conversationTitle, 80) || '会话'
  const callTitle =
    compactNoticeText(item.title, 80) ||
    compactNoticeText(item.tool, 80) ||
    compactNoticeText(item.name, 80) ||
    'AI 工具调用'
  const summary = compactNoticeText(item.summary, 140)
  const body = summary ? `${callTitle}：${summary}` : callTitle
  return {
    id: `tool-approval:${conversationId}:${item.callId}`,
    conversationId,
    kind: 'tool-approval',
    title: `AI 工具等待批准 · ${conversationTitle}`,
    body: compactNoticeText(body, 180),
  }
}

/**
 * Stateful diff tracker for background notifications.
 *
 * The first observation of any conversation only records a baseline so a
 * fresh launch or an already-finished history never produces notifications.
 * Every later transition is emitted at most once per completed generation,
 * attempt or newly opened approval/decision item.
 */
export class DesktopNotificationTracker {
  private memories = new Map<string, ConversationMemory>()
  private toolBaselineReady = false
  private knownToolCallIds = new Set<string>()

  reset(): void {
    this.memories.clear()
    this.toolBaselineReady = false
    this.knownToolCallIds.clear()
  }

  sync(input: {
    projections: Record<string, ConversationProjection>
    conversations?: WorkConversationListItem[]
    pendingToolCalls?: StudioToolApprovalItem[]
  }): DesktopNotice[] {
    const conversations = input.conversations ?? []
    const notices: DesktopNotice[] = []
    for (const [conversationId, projection] of Object.entries(input.projections)) {
      const title = conversationTitleOf(
        conversationId,
        projection.conversation?.title,
        conversations,
      )
      const generation = generationSnapshot(projection)
      const activeAttempts = attemptIdsFor(projection)
      const pending = pendingDescriptors(projection)
      const memory = this.memories.get(conversationId)

      if (!memory) {
        this.memories.set(conversationId, {
          generation,
          activeAttempts,
          pendingKeys: new Set(pending.keys()),
          title,
        })
        continue
      }

      memory.title = title

      if (
        memory.generation &&
        generation &&
        memory.generation.id === generation.id &&
        isActiveGenerationState(memory.generation.state)
      ) {
        if (generation.state === 'completed') {
          notices.push({
            id: `generation-completed:${conversationId}:${generation.id}`,
            conversationId,
            kind: 'generation-completed',
            title: `生成完成 · ${title}`,
            body: '回复已生成，点击查看会话。',
          })
        } else if (generation.state === 'failed') {
          notices.push({
            id: `generation-failed:${conversationId}:${generation.id}`,
            conversationId,
            kind: 'generation-failed',
            title: `生成失败 · ${title}`,
            body: generation.errorMessage || '生成过程中出现错误，点击查看详情。',
          })
        }
      }
      memory.generation = generation

      for (const attemptId of memory.activeAttempts) {
        const attempt = (projection.attempts ?? []).find((entry) => entry.id === attemptId)
        if (!attempt) continue
        if (attempt.outcome !== 'completed' && attempt.outcome !== 'passed' && attempt.outcome !== 'failed') {
          continue
        }
        const label = `尝试 #${attempt.attemptNo}${attempt.harness ? ` · ${attempt.harness}` : ''}`
        if (attempt.outcome === 'failed') {
          notices.push({
            id: `attempt-failed:${conversationId}:${attemptId}`,
            conversationId,
            kind: 'attempt-failed',
            title: `工程任务失败 · ${title}`,
            body: `${label} 执行失败，点击查看详情。`,
          })
        } else {
          notices.push({
            id: `attempt-completed:${conversationId}:${attemptId}`,
            conversationId,
            kind: 'attempt-completed',
            title: `工程任务完成 · ${title}`,
            body: `${label} 已执行完成。`,
          })
        }
      }
      memory.activeAttempts = activeAttempts

      for (const [key, descriptor] of pending) {
        if (memory.pendingKeys.has(key)) continue
        if (descriptor.kind === 'approval') {
          notices.push({
            id: `approval:${conversationId}:${key}`,
            conversationId,
            kind: 'approval',
            title: `方案待授权 · ${title}`,
            body: descriptor.detail,
          })
        } else {
          notices.push({
            id: `decision:${conversationId}:${key}`,
            conversationId,
            kind: 'decision',
            title: `需要你的决定 · ${title}`,
            body: descriptor.detail,
          })
        }
      }
      memory.pendingKeys = new Set(pending.keys())
    }

    // Drop conversations that are no longer present so a later reload starts
    // from a fresh baseline instead of comparing against stale history.
    for (const conversationId of this.memories.keys()) {
      if (!Object.prototype.hasOwnProperty.call(input.projections, conversationId)) {
        this.memories.delete(conversationId)
      }
    }

    // Global AI tool approvals are tracked independently from conversations so
    // approvals in unopened chats still notify. The first snapshot with this
    // field only establishes a baseline (older pending calls never notify).
    if (input.pendingToolCalls) {
      const currentIds = new Set<string>()
      for (const item of input.pendingToolCalls) {
        if (!item || typeof item.callId !== 'string' || !item.callId) continue
        currentIds.add(item.callId)
      }
      if (!this.toolBaselineReady) {
        this.toolBaselineReady = true
        this.knownToolCallIds = currentIds
      } else {
        const announced = new Set<string>()
        for (const item of input.pendingToolCalls) {
          if (!item || typeof item.callId !== 'string' || !item.callId) continue
          if (this.knownToolCallIds.has(item.callId) || announced.has(item.callId)) continue
          announced.add(item.callId)
          notices.push(toolApprovalNotice(item))
        }
        this.knownToolCallIds = currentIds
      }
    }

    return notices
  }
}

export function createDesktopNotificationTracker(): DesktopNotificationTracker {
  return new DesktopNotificationTracker()
}
