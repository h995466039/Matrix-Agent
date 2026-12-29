import type {
  ConversationProjection,
  StudioTarget,
  StudioTargetKind,
} from '../../types'
import {
  isTargetReplyCapable,
  isTargetTaskCapable,
  makeDefaultDraft,
  targetKeyOf,
  type DraftState,
  type StudioConversationView,
  type StudioLens,
} from '../types'
import {
  EMPTY_MODEL_CATALOG,
  OPENCODE_GO_DISPLAY_NAME,
  OPENCODE_GO_PROVIDER_ID,
  OPENCODE_GO_REMOTE_MODEL,
  OPENCODE_GO_SOURCE_LABEL,
  OPENCODE_GO_TARGET_ID,
  contentDraftKeys,
  describeTargetSource,
  draftHasContent,
  findOpenCodeGoTarget,
  hasOtherRealModelTarget,
  hasRealModelTarget,
  isDemoModelId,
  isDirectOpenCodeGoTarget,
  isOpenCodeGoEntry,
  isOpenCodeGoModel,
  isOpenCodeGoProvider,
  isOpenCodeGoTarget,
  lastConversationTarget,
  openCodeGoDisplayName,
  pickPreferredTarget,
  projectionUsesOpenCodeGo,
  resolveTargetSelection,
  restoredConversationProjectIds,
  restoredConversationTurn,
  targetAvailabilityInfo,
  targetKeyFromConversationRef,
  targetRouteSummary,
  targetUsesOpenCodeGoSource,
} from './targetPolicy'
import type {
  LastConversationTarget,
  ModelCatalog,
  ModelCatalogEntry,
  OpenCodeGoEntryLike,
  RestoredConversationTurn,
  TargetAvailabilityInfo,
  TargetResolution,
  TargetResolutionInput,
  TargetSourceInfo,
} from './targetPolicy'

export {
  EMPTY_MODEL_CATALOG,
  OPENCODE_GO_DISPLAY_NAME,
  OPENCODE_GO_PROVIDER_ID,
  OPENCODE_GO_REMOTE_MODEL,
  OPENCODE_GO_SOURCE_LABEL,
  OPENCODE_GO_TARGET_ID,
  contentDraftKeys,
  describeTargetSource,
  draftHasContent,
  findOpenCodeGoTarget,
  hasOtherRealModelTarget,
  hasRealModelTarget,
  isDemoModelId,
  isDirectOpenCodeGoTarget,
  isOpenCodeGoEntry,
  isOpenCodeGoModel,
  isOpenCodeGoProvider,
  isOpenCodeGoTarget,
  lastConversationTarget,
  openCodeGoDisplayName,
  pickPreferredTarget,
  projectionUsesOpenCodeGo,
  resolveTargetSelection,
  restoredConversationProjectIds,
  restoredConversationTurn,
  targetAvailabilityInfo,
  targetKeyFromConversationRef,
  targetRouteSummary,
  targetUsesOpenCodeGoSource,
}
export type {
  LastConversationTarget,
  ModelCatalog,
  ModelCatalogEntry,
  OpenCodeGoEntryLike,
  RestoredConversationTurn,
  TargetAvailabilityInfo,
  TargetResolution,
  TargetResolutionInput,
  TargetSourceInfo,
}

export {
  OPENCODE_GO_LOGIN_GUIDE,
  OPENCODE_GO_TEMP_GUIDE,
  appendOpenCodeFailureGuide,
  classifyOpenCodeFailure,
  openCodeFailureGuide,
} from './opencodeFailure'
export type { OpenCodeFailureKind } from './opencodeFailure'

export const EMPTY_IDS: string[] = []
export const EMPTY_DRAFT: DraftState = makeDefaultDraft()

export const TARGET_KIND_ORDER: StudioTargetKind[] = ['model', 'engine', 'agent', 'bot', 'team']

export const TARGET_KIND_LABEL: Record<StudioTargetKind, string> = {
  model: '模型',
  engine: '引擎',
  agent: 'Agent',
  bot: 'Bot',
  team: '协作',
}

export const ROUTE_LABEL: Record<DraftState['route'], string> = {
  reply: '普通回复',
  task: '工程任务',
}

export const INTENT_LABEL: Record<string, string> = {
  auto: '按需审批',
  ask: '只读追问',
  inspect: '只读调查',
  plan: '仅做计划',
}

export const CONTEXT_LABEL: Record<string, string> = {
  thread: '接着聊',
  latest: '最新进展',
  fresh: '新话题',
  anchor: '锚定回复',
}

export const CONTEXT_HINT: Record<string, string> = {
  thread: '沿用当前话题最近的公开记录',
  latest: '带入最新进展、执行与交付摘要',
  fresh: '不带入历史，只带本条内容',
  anchor: '锚定指定回复',
}

export const REASONING_LABEL: Record<string, string> = {
  auto: '自动',
  off: '关闭',
  none: '不推理',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极限',
}

export const VIEW_META: Record<StudioConversationView, { label: string; hint: string }> = {
  chat: { label: '对话', hint: '对话 · 时间线' },
  plan: { label: '计划', hint: '计划 · 步骤与授权' },
  team: { label: '星图', hint: '星图 · 协作关系' },
  swarm: { label: '蜂群', hint: '蜂群 · 并行泳道' },
  review: { label: '评审', hint: '评审 · 交付与签收' },
}

export const STATE_LABEL: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  canceled: '已取消',
  archived: '已归档',
}

export const GEN_STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  streaming: '正在生成',
  stopping: '正在停止',
  completed: '已完成',
  stopped: '已停止',
  failed: '生成失败',
  interrupted: '已中断',
  unknown: '状态未知',
}

export const INPUT_STATE_LABEL: Record<string, string> = {
  accepted: '已受理',
  queued: '排队中',
  delivered: '已送达',
  applied: '已应用',
  rejected: '已拒绝',
  canceled: '已撤回',
  unknown: '待核对',
}

export const ACTION_LABEL: Record<string, string> = {
  ask: '问答',
  investigate: '调查',
  plan: '计划',
  modify: '修改',
  message: '消息',
  hold: '暂缓',
  resume: '恢复',
  accepted: '已签收',
  rework: '已返工',
  continue_revision: '继续修订',
  input_reconcile: '输入核对',
  attempt_recovery: '尝试恢复',
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function firstLine(text: string | null | undefined, max = 96): string {
  if (!text) return ''
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean)
  if (!line) return ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function formatDateTime(value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatBytes(size?: number | null): string {
  if (size == null || !Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${Math.round(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size >= 10240 ? 0 : 1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}k`
  return `${Math.round(value)}`
}

export function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

export function patchForTargetSelection(
  target: StudioTarget,
  current: Pick<DraftState, 'route' | 'intent'>,
): Partial<DraftState> {
  const taskCapable = isTargetTaskCapable(target)
  const replyCapable = isTargetReplyCapable(target)
  const route: DraftState['route'] =
    current.route === 'task' && taskCapable
      ? 'task'
      : replyCapable
        ? 'reply'
        : taskCapable
          ? 'task'
          : 'reply'
  const intent: DraftState['intent'] =
    route === 'reply'
      ? current.intent === 'plan'
        ? 'plan'
        : 'ask'
      : ['auto', 'inspect', 'plan'].includes(current.intent)
        ? current.intent
        : 'auto'
  return {
    targetKey: targetKeyOf(target),
    modelId: target.defaultModelId ?? null,
    reasoningEffort: 'auto',
    route,
    intent,
  }
}

export function effectiveRouteFor(
  target: StudioTarget | null,
  route: DraftState['route'],
): DraftState['route'] {
  if (!target) return route
  const taskCapable = isTargetTaskCapable(target)
  const replyCapable = isTargetReplyCapable(target)
  if (route === 'task' && taskCapable) return 'task'
  if (!replyCapable && taskCapable) return 'task'
  return 'reply'
}

export function isReplayProjection(projection: ConversationProjection | null): boolean {
  return projection?.replay?.mode === 'replay'
}

export function isReadOnlyProjection(projection: ConversationProjection | null): boolean {
  if (!projection) return false
  if (isReplayProjection(projection)) return true
  const state = projection.conversation.state
  if (state === 'canceled' || state === 'archived') return true
  const caps = projection.capabilities
  if (!caps) return false
  return caps.canSend === false || caps.canEdit === false
}

export function readOnlyReasonFor(projection: ConversationProjection | null): string {
  if (!projection) return ''
  if (isReplayProjection(projection)) {
    const replay = projection.replay
    return `历史回放 · 只读${replay?.asOf ? `（${formatDateTime(replay.asOf)}）` : ''}`
  }
  const state = projection.conversation.state
  if (state === 'canceled') return projection.capabilities?.reason ?? '会话已取消，只读。'
  if (state === 'archived') return projection.capabilities?.reason ?? '会话已归档，只读。'
  return projection.capabilities?.reason ?? ''
}

export function parseTargetAuthorRef(ref: string | null | undefined): { kind: string; id: string } | null {
  if (!ref || !ref.startsWith('target:')) return null
  const rest = ref.slice('target:'.length)
  const index = rest.indexOf(':')
  if (index <= 0) return null
  return { kind: rest.slice(0, index), id: rest.slice(index + 1) }
}

export function targetKindClass(kind: string | null | undefined): string {
  switch (kind) {
    case 'model':
    case 'engine':
    case 'agent':
    case 'bot':
    case 'team':
      return kind
    default:
      return 'assistant'
  }
}

export function viewLensMatch(
  view: StudioConversationView,
  lens: StudioLens,
): { chat: boolean; plan: boolean; team: boolean; swarm: boolean; review: boolean } {
  const collaboration = view === 'team' || view === 'swarm'
  const activeLens = lens || (view === 'swarm' ? 'swarm' : 'star')
  return {
    chat: view === 'chat',
    plan: view === 'plan',
    team: collaboration && (activeLens === 'star' || activeLens === 'map'),
    swarm: collaboration && activeLens === 'swarm',
    review: view === 'review',
  }
}
