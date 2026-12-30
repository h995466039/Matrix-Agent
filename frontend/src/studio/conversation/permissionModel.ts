/**
 * Pure metadata and parsing helpers for per-conversation tool permissions and
 * AI tool-call timeline cards. No runtime imports so unit tests can load this
 * file directly with node:test.
 */
import type {
  StudioSessionPermissionMode,
  StudioSessionPermissionState,
  StudioToolCallCategory,
  StudioToolCallPayload,
  StudioToolCallState,
} from '../../types'

export type SessionPermissionTone = 'neutral' | 'info' | 'accent' | 'warn'

export interface SessionPermissionMeta {
  mode: StudioSessionPermissionMode
  label: string
  shortLabel: string
  description: string
  tone: SessionPermissionTone
  /** CSS hook appended to the composer chip / menu item. */
  className: string
  /** True only for full_access: UI must render a warning tone, never silently enable. */
  warning: boolean
}

export const SESSION_PERMISSION_ORDER: readonly StudioSessionPermissionMode[] = [
  'ask',
  'accept_edits',
  'approve_for_me',
  'full_access',
]

export const SESSION_PERMISSION_META: Record<StudioSessionPermissionMode, SessionPermissionMeta> = {
  ask: {
    mode: 'ask',
    label: '询问批准',
    shortLabel: '询问',
    description: '只读自动执行，修改、创建与执行前先询问你',
    tone: 'neutral',
    className: 'is-ask',
    warning: false,
  },
  accept_edits: {
    mode: 'accept_edits',
    label: '接受编辑',
    shortLabel: '编辑',
    description: '工作区文件编辑自动执行，创建、执行与删除前询问',
    tone: 'info',
    className: 'is-accept-edits',
    warning: false,
  },
  approve_for_me: {
    mode: 'approve_for_me',
    label: '替我批准',
    shortLabel: '代批',
    description: '常规创建、编辑与执行自动完成，破坏性操作仍需确认',
    tone: 'accent',
    className: 'is-approve-for-me',
    warning: false,
  },
  full_access: {
    mode: 'full_access',
    label: '完全访问',
    shortLabel: '完全',
    description: '所有会话工具自动执行，不再逐次确认',
    tone: 'warn',
    className: 'is-full',
    warning: true,
  },
}

export const SESSION_PERMISSION_MODES: readonly SessionPermissionMeta[] =
  SESSION_PERMISSION_ORDER.map((mode) => SESSION_PERMISSION_META[mode])

export function isSessionPermissionMode(value: unknown): value is StudioSessionPermissionMode {
  return (
    value === 'ask' ||
    value === 'accept_edits' ||
    value === 'approve_for_me' ||
    value === 'full_access'
  )
}

export function sessionPermissionMeta(value: unknown): SessionPermissionMeta {
  return isSessionPermissionMode(value) ? SESSION_PERMISSION_META[value] : SESSION_PERMISSION_META.ask
}

export function sessionPermissionLabel(value: unknown, short = false): string {
  const meta = sessionPermissionMeta(value)
  return short ? meta.shortLabel : meta.label
}

export function sessionPermissionClass(value: unknown): string {
  return sessionPermissionMeta(value).className
}

export function defaultSessionPermissionState(): StudioSessionPermissionState {
  return { mode: 'ask', updatedAt: null, activeMode: null, appliesToNextTurn: false }
}

export function normalizeSessionPermissionState(value: unknown): StudioSessionPermissionState {
  if (!isRecord(value)) return defaultSessionPermissionState()
  const mode = isSessionPermissionMode(value.mode) ? value.mode : 'ask'
  const activeMode = isSessionPermissionMode(value.activeMode) ? value.activeMode : null
  const updatedAt = typeof value.updatedAt === 'string' && value.updatedAt ? value.updatedAt : null
  const appliesToNextTurn =
    typeof value.appliesToNextTurn === 'boolean'
      ? value.appliesToNextTurn
      : Boolean(activeMode && activeMode !== mode)
  return { mode, updatedAt, activeMode, appliesToNextTurn }
}

/**
 * Notice shown inside the permission menu when a generation is still using a
 * frozen permission or when a change is queued for the next message.
 */
export function permissionChangeNotice(
  state: StudioSessionPermissionState | null | undefined,
): string | null {
  if (!state) return null
  if (state.activeMode && state.activeMode !== state.mode) {
    return `当前运行中的回复继续使用「${sessionPermissionMeta(state.activeMode).label}」，新权限将在下一条消息生效`
  }
  if (state.appliesToNextTurn) return '更改将在下一条消息生效'
  return null
}

export interface ToolCallCategoryMeta {
  category: StudioToolCallCategory | 'unknown'
  label: string
  description: string
  /** CSS hook for timeline badges and icons. */
  className: string
  danger: boolean
}

export const TOOL_CALL_CATEGORY_ORDER: readonly StudioToolCallCategory[] = [
  'read',
  'edit',
  'create',
  'execute',
  'destructive',
]

export const TOOL_CALL_CATEGORY_META: Record<StudioToolCallCategory, ToolCallCategoryMeta> = {
  read: {
    category: 'read',
    label: '只读',
    description: '读取文件、目录或上下文信息',
    className: 'is-read',
    danger: false,
  },
  edit: {
    category: 'edit',
    label: '编辑',
    description: '修改工作区现有文件',
    className: 'is-edit',
    danger: false,
  },
  create: {
    category: 'create',
    label: '创建',
    description: '新建文件或工作区产物',
    className: 'is-create',
    danger: false,
  },
  execute: {
    category: 'execute',
    label: '执行',
    description: '运行命令、测试或脚本',
    className: 'is-execute',
    danger: false,
  },
  destructive: {
    category: 'destructive',
    label: '破坏性',
    description: '删除、覆盖或不可逆操作',
    className: 'is-destructive',
    danger: true,
  },
}

const UNKNOWN_TOOL_CALL_CATEGORY_META: ToolCallCategoryMeta = {
  category: 'unknown',
  label: '未知类别',
  description: '',
  className: 'is-unknown',
  danger: false,
}

export function isStudioToolCallCategory(value: unknown): value is StudioToolCallCategory {
  return (
    value === 'read' ||
    value === 'edit' ||
    value === 'create' ||
    value === 'execute' ||
    value === 'destructive'
  )
}

export function toolCallCategoryMeta(value: unknown): ToolCallCategoryMeta {
  return isStudioToolCallCategory(value)
    ? TOOL_CALL_CATEGORY_META[value]
    : UNKNOWN_TOOL_CALL_CATEGORY_META
}

export type ToolCallStateTone = 'warn' | 'info' | 'ok' | 'danger' | 'muted'

export interface ToolCallStateMeta {
  state: StudioToolCallState | 'unknown'
  label: string
  className: string
  tone: ToolCallStateTone
  terminal: boolean
}

export const TOOL_CALL_STATE_ORDER: readonly StudioToolCallState[] = [
  'awaiting_approval',
  'running',
  'completed',
  'failed',
  'denied',
  'canceled',
]

export const TOOL_CALL_STATE_META: Record<StudioToolCallState, ToolCallStateMeta> = {
  awaiting_approval: {
    state: 'awaiting_approval',
    label: '等待批准',
    className: 'is-awaiting',
    tone: 'warn',
    terminal: false,
  },
  running: {
    state: 'running',
    label: '运行中',
    className: 'is-running',
    tone: 'info',
    terminal: false,
  },
  completed: {
    state: 'completed',
    label: '已完成',
    className: 'is-completed',
    tone: 'ok',
    terminal: true,
  },
  failed: {
    state: 'failed',
    label: '失败',
    className: 'is-failed',
    tone: 'danger',
    terminal: true,
  },
  denied: {
    state: 'denied',
    label: '已拒绝',
    className: 'is-denied',
    tone: 'warn',
    terminal: true,
  },
  canceled: {
    state: 'canceled',
    label: '已取消',
    className: 'is-canceled',
    tone: 'muted',
    terminal: true,
  },
}

const UNKNOWN_TOOL_CALL_STATE_META: ToolCallStateMeta = {
  state: 'unknown',
  label: '状态未知',
  className: 'is-unknown',
  tone: 'muted',
  terminal: false,
}

export function isStudioToolCallState(value: unknown): value is StudioToolCallState {
  return (
    value === 'awaiting_approval' ||
    value === 'running' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'denied' ||
    value === 'canceled'
  )
}

export function toolCallStateMeta(value: unknown): ToolCallStateMeta {
  return isStudioToolCallState(value) ? TOOL_CALL_STATE_META[value] : UNKNOWN_TOOL_CALL_STATE_META
}

export function toolDecisionLabel(decision: unknown): string {
  if (decision === 'auto') return '自动执行'
  if (decision === 'approved') return '已批准'
  if (decision === 'denied') return '已拒绝'
  return ''
}

/** Human-readable remaining lifetime for a pending tool approval, or '' when unknown. */
export function toolApprovalExpiryLabel(
  expiresAt: string | null | undefined,
  now = Date.now(),
): string {
  if (!expiresAt) return ''
  const timestamp = Date.parse(expiresAt)
  if (!Number.isFinite(timestamp)) return ''
  const diff = timestamp - now
  if (diff <= 0) return '已超时'
  const minutes = Math.ceil(diff / 60_000)
  if (minutes < 60) return `${minutes} 分钟后超时`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时后超时`
  return `${Math.floor(hours / 24)} 天后超时`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse an activity item payload into a StudioToolCallPayload. Missing or
 * malformed payloads return null so Timeline can fall back to the generic tool
 * step row.
 */
export function parseStudioToolCallPayload(value: unknown): StudioToolCallPayload | null {
  if (!isRecord(value)) return null
  const callId = typeof value.callId === 'string' ? value.callId.trim() : ''
  if (!callId) return null
  if (!isStudioToolCallState(value.state)) return null
  if (!isStudioToolCallCategory(value.category)) return null

  const state = value.state
  const category = value.category
  const nameRaw = typeof value.name === 'string' ? value.name.trim() : ''
  const toolRaw = typeof value.tool === 'string' ? value.tool.trim() : ''
  const titleRaw = typeof value.title === 'string' ? value.title.trim() : ''
  const fallbackTitle = nameRaw || toolRaw || '工具调用'
  const title = titleRaw || fallbackTitle
  const name = nameRaw || toolRaw || title
  const tool = toolRaw || nameRaw || title
  const summaryRaw = typeof value.summary === 'string' ? value.summary.trim() : ''
  const summary = summaryRaw || title
  const argsPreview = typeof value.argsPreview === 'string' ? value.argsPreview : ''
  const resultPreview =
    typeof value.resultPreview === 'string' && value.resultPreview.length > 0
      ? value.resultPreview
      : undefined
  const permissionMode = isSessionPermissionMode(value.permissionMode) ? value.permissionMode : 'ask'
  const approvalRequired =
    typeof value.approvalRequired === 'boolean'
      ? value.approvalRequired
      : state === 'awaiting_approval'
  const decision =
    value.decision === 'approved' || value.decision === 'denied' || value.decision === 'auto'
      ? value.decision
      : null
  const errorRecord = isRecord(value.error) ? value.error : null
  const errorCode = errorRecord && typeof errorRecord.code === 'string' ? errorRecord.code.trim() : ''
  const errorMessage =
    errorRecord && typeof errorRecord.message === 'string' ? errorRecord.message.trim() : ''
  const error =
    errorCode || errorMessage
      ? { code: errorCode || 'TOOL_CALL_FAILED', message: errorMessage || errorCode }
      : undefined
  const durationMs =
    typeof value.durationMs === 'number' &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0
      ? value.durationMs
      : undefined
  const decidedAt = typeof value.decidedAt === 'string' && value.decidedAt ? value.decidedAt : null
  const finishedAt =
    typeof value.finishedAt === 'string' && value.finishedAt ? value.finishedAt : null

  return {
    callId,
    ...(typeof value.generationId === 'string' ? { generationId: value.generationId } : {}),
    name,
    tool,
    title,
    category,
    state,
    permissionMode,
    approvalRequired,
    decision,
    summary,
    ...(typeof value.checkoutLabel === 'string' ? { checkoutLabel: value.checkoutLabel } : {}),
    argsPreview,
    ...(resultPreview !== undefined ? { resultPreview } : {}),
    ...(error ? { error } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    decidedAt,
    finishedAt,
  }
}
