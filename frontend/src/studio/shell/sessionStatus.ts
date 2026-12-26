/**
 * Pure session-status derivation for the title-bar tabs and sidebar rows.
 * No runtime imports so unit tests can load this file directly with node:test.
 */
import type { ConversationProjection } from '../../types'

export type SessionStatus = 'idle' | 'running' | 'approval' | 'failed' | 'paused'
export type SessionStatusTone = 'neutral' | 'info' | 'warn' | 'danger' | 'muted'

export interface SessionStatusMeta {
  status: SessionStatus
  label: string
  tone: SessionStatusTone
  /** Relative attention priority; higher values win when combining signals. */
  priority: number
  /** Whether compact chrome (tabs / rows) should render a visible indicator. */
  visible: boolean
}

export const SESSION_STATUSES: readonly SessionStatus[] = [
  'idle',
  'running',
  'approval',
  'failed',
  'paused',
]

export const SESSION_STATUS_META: Record<SessionStatus, SessionStatusMeta> = {
  idle: {
    status: 'idle',
    label: '空闲',
    tone: 'neutral',
    priority: 0,
    visible: false,
  },
  paused: {
    status: 'paused',
    label: '已暂停',
    tone: 'muted',
    priority: 1,
    visible: true,
  },
  failed: {
    status: 'failed',
    label: '失败',
    tone: 'danger',
    priority: 2,
    visible: true,
  },
  running: {
    status: 'running',
    label: '运行中',
    tone: 'info',
    priority: 3,
    visible: true,
  },
  approval: {
    status: 'approval',
    label: '待审批',
    tone: 'warn',
    priority: 4,
    visible: true,
  },
}

const ACTIVE_GENERATION_STATES: ReadonlySet<string> = new Set([
  'queued',
  'streaming',
  'stopping',
])

const FAILED_GENERATION_STATES: ReadonlySet<string> = new Set([
  'failed',
  'interrupted',
  'unknown',
])

interface GenerationLike {
  state?: string | null
}

interface ProjectionLike {
  conversation?: { state?: string | null } | null
  studio?: {
    activeGeneration?: GenerationLike | null
    latestGeneration?: GenerationLike | null
  } | null
  activeHoldId?: string | null
  dispatchControl?: { action?: string | null } | null
}

function isActiveGeneration(generation: GenerationLike | null | undefined): boolean {
  return Boolean(generation && generation.state && ACTIVE_GENERATION_STATES.has(generation.state))
}

/** True when the projection has an active (queued/streaming/stopping) generation. */
export function hasActiveGeneration(
  projection: ConversationProjection | ProjectionLike | null | undefined,
): boolean {
  const studio = projection?.studio
  if (!studio) return false
  return isActiveGeneration(studio.activeGeneration) || isActiveGeneration(studio.latestGeneration)
}

/**
 * Derive the single visible session status from a loaded projection plus the
 * number of pending tool approvals targeting that conversation.
 *
 * Priority (highest attention first):
 * 1. pending tool approval -> approval
 * 2. active/latest generation queued/streaming/stopping -> running
 * 3. latest generation failed/interrupted/unknown -> failed
 * 4. paused conversation, dispatch hold or active hold -> paused
 * 5. otherwise idle (also null/draft-like projections)
 */
export function deriveSessionStatus(
  projection: ConversationProjection | ProjectionLike | null | undefined,
  pendingToolApprovals = 0,
): SessionStatus {
  if (
    typeof pendingToolApprovals === 'number' &&
    Number.isFinite(pendingToolApprovals) &&
    pendingToolApprovals > 0
  ) {
    return 'approval'
  }
  if (!projection) return 'idle'

  const studio = projection.studio
  const activeGeneration = studio?.activeGeneration ?? null
  const latestGeneration = studio?.latestGeneration ?? null

  if (isActiveGeneration(activeGeneration) || isActiveGeneration(latestGeneration)) {
    return 'running'
  }

  // A failed/finished latest generation wins over paused/idle, but never over
  // a currently running generation above. Fall back to an orphaned active
  // generation only when no latest generation was recorded.
  const terminalGeneration = latestGeneration ?? activeGeneration
  if (
    terminalGeneration &&
    typeof terminalGeneration.state === 'string' &&
    FAILED_GENERATION_STATES.has(terminalGeneration.state)
  ) {
    return 'failed'
  }

  if (
    projection.conversation?.state === 'paused' ||
    Boolean(projection.activeHoldId) ||
    projection.dispatchControl?.action === 'hold'
  ) {
    return 'paused'
  }

  return 'idle'
}

/** Resolve metadata for an explicit status value. */
export function sessionStatusMeta(status: SessionStatus): SessionStatusMeta {
  return SESSION_STATUS_META[status] ?? SESSION_STATUS_META.idle
}

/** Convenience: derive status and return its label/tone metadata together. */
export function sessionStatusInfo(
  projection: ConversationProjection | ProjectionLike | null | undefined,
  pendingToolApprovals = 0,
): SessionStatusMeta {
  return SESSION_STATUS_META[deriveSessionStatus(projection, pendingToolApprovals)]
}

/** Count pending tool approvals per conversation id for tab/sidebar lookups. */
export function pendingApprovalCountsById(
  items: ReadonlyArray<{ conversationId?: string | null }> | null | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {}
  if (!items) return counts
  for (const item of items) {
    const id = typeof item?.conversationId === 'string' ? item.conversationId.trim() : ''
    if (!id) continue
    counts[id] = (counts[id] ?? 0) + 1
  }
  return counts
}
