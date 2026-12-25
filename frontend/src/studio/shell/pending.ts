import type { ConversationProjection, WorkConversationListItem } from '../../types'
import type { StudioConversationView } from '../types'
import { deliveryGateBlockers } from '../views/viewUtils'
import { firstLine } from './utils'

export type PendingKind = 'decisions' | 'recovery' | 'delivery' | 'inputs' | 'hold'

export interface PendingItem {
  id: string
  kind: PendingKind
  conversationId: string
  conversationTitle: string
  title: string
  detail: string
  badge: string
  warn: boolean
  view?: StudioConversationView
  createdAt?: string
}

export interface PendingGroup {
  kind: PendingKind
  label: string
  items: PendingItem[]
}

const GROUP_ORDER: PendingKind[] = ['decisions', 'recovery', 'delivery', 'inputs', 'hold']

const GROUP_LABELS: Record<PendingKind, string> = {
  decisions: '待决策与授权',
  recovery: '恢复与失败',
  delivery: '交付阻塞',
  inputs: '等待送达',
  hold: '已暂缓',
}

const RESOLVED_DECISION_STATES = new Set(['resolved', 'rejected', 'decided', 'closed'])
const OPEN_CASE_STATES = new Set(['sent', 'answered', 'escalated'])

interface ReasonMeta {
  kind: PendingKind
  title: string
  detail: string
  badge: string
  view: StudioConversationView
}

const REASON_META: Record<string, ReasonMeta> = {
  authorize: {
    kind: 'decisions',
    title: '计划等待授权',
    detail: '有方案需要你确认后才会写入项目',
    badge: '待授权',
    view: 'plan',
  },
  decision: {
    kind: 'decisions',
    title: '有事项等待决定',
    detail: '打开会话查看待确认事项',
    badge: '待决策',
    view: 'review',
  },
  failure: {
    kind: 'recovery',
    title: '有失败任务需要处理',
    detail: '检查失败记录并重试或调整方案',
    badge: '失败',
    view: 'review',
  },
  recovery: {
    kind: 'recovery',
    title: '有执行需要恢复核对',
    detail: '上次运行中断，等待核对现场',
    badge: '待恢复',
    view: 'review',
  },
  delivery: {
    kind: 'delivery',
    title: '交付等待确认',
    detail: '交付修订尚未验收',
    badge: '待交付',
    view: 'review',
  },
}

/**
 * Aggregate every open projection into grouped, actionable pending rows.
 * Rows keep the conversation id + suggested conversation view so the panel
 * can jump straight to where the user needs to act.
 */
export function collectPending(
  projections: Record<string, ConversationProjection>,
  conversations: WorkConversationListItem[],
): PendingGroup[] {
  const buckets: Record<PendingKind, PendingItem[]> = {
    decisions: [],
    recovery: [],
    delivery: [],
    inputs: [],
    hold: [],
  }
  const seen = new Set<string>()

  const add = (item: PendingItem) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    buckets[item.kind].push(item)
  }

  for (const [cid, projection] of Object.entries(projections)) {
    const conversation = projection.conversation
    const conversationTitle = conversation.title || '新会话'
    const base = { conversationId: cid, conversationTitle }
    const seenCases = new Set<string>()

    let decisionSpecific = 0
    for (const decision of projection.decisions ?? []) {
      if (RESOLVED_DECISION_STATES.has(decision.state)) continue
      const target = decision.targetId || decision.id
      if (decision.kind === 'case') seenCases.add(target)
      decisionSpecific += 1
      add({
        id: `decision:${cid}:${target}`,
        kind: 'decisions',
        ...base,
        title: decision.title || '待确认事项',
        detail: [decision.projectCode, decision.body].filter(Boolean).join(' · ') || '等待你的决定',
        badge: decision.blocking ? '阻塞' : '待决定',
        warn: true,
        view: 'review',
        createdAt: decision.createdAt,
      })
    }

    for (const item of projection.cases ?? []) {
      if (!OPEN_CASE_STATES.has(item.state) || seenCases.has(item.id)) continue
      decisionSpecific += 1
      add({
        id: `case:${cid}:${item.id}`,
        kind: 'decisions',
        ...base,
        title: item.purpose || '协作事项待处理',
        detail: [item.reason, item.expectedResult].filter(Boolean).join(' · ') || item.state,
        badge: item.blocking ? '阻塞' : '待决策',
        warn: true,
        view: 'review',
        createdAt: item.updatedAt,
      })
    }

    let recoverySpecific = 0
    for (const entry of projection.recovery ?? []) {
      const attempt = entry.attempt
      const review = attempt.recoveryReviewState
      const stateLabel =
        review === 'cleanup_required'
          ? '需要清理'
          : review === 'unreviewed'
            ? '待核对'
            : attempt.recoveryState === 'interrupted'
              ? '已中断'
              : '待恢复'
      recoverySpecific += 1
      add({
        id: `recovery:${cid}:${attempt.id}`,
        kind: 'recovery',
        ...base,
        title: `尝试 #${attempt.attemptNo} · ${stateLabel}`,
        detail: [attempt.harness, attempt.worktree].filter(Boolean).join(' · ') || '核对工作树与恢复记录',
        badge: stateLabel,
        warn: true,
        view: 'review',
        createdAt: attempt.updatedAt,
      })
    }

    for (const job of projection.retryableJobs ?? []) {
      recoverySpecific += 1
      add({
        id: `job:${cid}:${job.id}`,
        kind: 'recovery',
        ...base,
        title: job.label || '后台任务失败',
        detail: [job.error, job.state].filter(Boolean).join(' · ') || job.kind,
        badge: '可重试',
        warn: true,
        view: 'review',
        createdAt: job.updatedAt,
      })
    }

    let deliverySpecific = 0
    for (const [index, blocker] of deliveryGateBlockers(projection.deliveryGate).entries()) {
      deliverySpecific += 1
      add({
        id: `delivery:${cid}:${index}`,
        kind: 'delivery',
        ...base,
        title: '交付检查未通过',
        detail: blocker,
        badge: '阻塞',
        warn: true,
        view: 'review',
      })
    }

    for (const reason of projection.studio?.pendingReasons ?? []) {
      const meta = REASON_META[reason]
      if (!meta) continue
      if (reason === 'decision' && decisionSpecific > 0) continue
      if ((reason === 'recovery' || reason === 'failure') && recoverySpecific > 0) continue
      if (reason === 'delivery' && deliverySpecific > 0) continue
      if (reason === 'authorize' && decisionSpecific > 0) continue
      add({
        id: `reason:${cid}:${reason}`,
        kind: meta.kind,
        ...base,
        title: meta.title,
        detail: meta.detail,
        badge: meta.badge,
        warn: true,
        view: meta.view,
      })
    }

    for (const input of projection.inputs) {
      if (input.state !== 'accepted' && input.state !== 'queued') continue
      const queue =
        typeof input.queuePosition === 'number' && input.queuePosition > 0 ? ` · 第 ${input.queuePosition} 位` : ''
      add({
        id: `input:${cid}:${input.id}`,
        kind: 'inputs',
        ...base,
        title: firstLine(input.body) || '等待送达的输入',
        detail: input.state === 'queued' ? `排队中${queue}` : '已接受，等待送达',
        badge: input.state === 'queued' ? '排队中' : '待送达',
        warn: false,
        view: 'chat',
        createdAt: input.createdAt,
      })
    }

    if (projection.activeHoldId) {
      add({
        id: `hold:${cid}:${projection.activeHoldId}`,
        kind: 'hold',
        ...base,
        title: '会话已暂缓',
        detail: projection.dispatchControl?.reason || '等待你恢复派发后继续',
        badge: '已暂缓',
        warn: true,
        view: 'chat',
        createdAt: projection.dispatchControl?.createdAt,
      })
    }
  }

  // Surface waiting conversations whose projection has not been loaded yet.
  for (const item of conversations) {
    const cid = item.conversation.id
    if (projections[cid]) continue
    const base = { conversationId: cid, conversationTitle: item.conversation.title || '新会话' }
    if (item.activeHoldId) {
      add({
        id: `hold:${cid}:list`,
        kind: 'hold',
        ...base,
        title: '会话已暂缓',
        detail: '等待恢复派发',
        badge: '已暂缓',
        warn: true,
        view: 'chat',
      })
    }
    if (item.pendingInputCount > 0) {
      add({
        id: `input:${cid}:list`,
        kind: 'inputs',
        ...base,
        title: `有 ${item.pendingInputCount} 条输入等待送达`,
        detail: '打开会话查看排队输入',
        badge: '待送达',
        warn: false,
        view: 'chat',
      })
    }
  }

  return GROUP_ORDER.map((kind) => ({ kind, label: GROUP_LABELS[kind], items: buckets[kind] })).filter(
    (group) => group.items.length > 0,
  )
}

export function pendingTotal(groups: PendingGroup[], toolApprovals = 0): number {
  const grouped = groups.reduce((total, group) => total + group.items.length, 0)
  return grouped + (Number.isFinite(toolApprovals) && toolApprovals > 0 ? toolApprovals : 0)
}
