import type {
  ConversationMember,
  ConversationProjection,
  ConversationRecipient,
  HarnessDescriptor,
  RequestedAction,
  RunAttempt,
  UserInput,
  WorkConversationItem,
} from '../../types'
import type { Locale } from '../../types'

export type ComposerTimingChoice = 'auto' | 'steer' | 'after_turn'
export type RequestedActionChoice = RequestedAction | 'plan'

export interface SteerCapability {
  supported: boolean
  reason: string
}

export function conversationHash(id?: string): string {
  return id ? `#/conversations/${encodeURIComponent(id)}` : '#/'
}

export function conversationBusy(view: ConversationProjection | null): boolean {
  return !!view && (view.activeAttemptIds.length > 0)
}

export function activeAttemptFor(view: ConversationProjection | null) {
  if (!view) return undefined
  return view.attempts.find((attempt) => attempt.outcome === 'pending')
}

function pendingAttemptsFor(view: ConversationProjection | null): RunAttempt[] {
  if (!view) return []
  return view.attempts.filter((attempt) => attempt.outcome === 'pending')
}

export function memberForRecipient(
  view: ConversationProjection | null,
  recipient: ConversationRecipient,
): ConversationMember | undefined {
  if (!view || recipient.mode !== 'member') return undefined
  return view.members.find((member) => member.id === recipient.memberId)
}

export function targetAttemptForRecipient(
  view: ConversationProjection | null,
  recipient: ConversationRecipient,
): RunAttempt | undefined {
  const active = pendingAttemptsFor(view)
  if (!view || active.length === 0) return undefined
  if (recipient.mode === 'member') {
    const member = memberForRecipient(view, recipient)
    return active.find((attempt) =>
      attempt.memberId === recipient.memberId ||
      (!attempt.memberId && !!member && attempt.projectId === member.projectId),
    )
  }
  if (recipient.mode === 'coordinator') {
    const coordinatorAttempts = active.filter((attempt) => !attempt.memberId)
    return coordinatorAttempts.length === 1 ? coordinatorAttempts[0] : undefined
  }
  if (view.members.length === 1) {
    return active.find((attempt) =>
      attempt.memberId === view.members[0]!.id ||
      (!attempt.memberId && attempt.projectId === view.members[0]!.projectId),
    )
  }
  return active.length === 1 ? active[0] : undefined
}

export function busyForRecipient(
  view: ConversationProjection | null,
  recipient: ConversationRecipient,
): boolean {
  if (!view) return false
  const active = pendingAttemptsFor(view)
  if (active.length === 0) return false
  if (recipient.mode === 'member') {
    return !!targetAttemptForRecipient(view, recipient)
  }
  return true
}

export function steerCapability(
  view: ConversationProjection | null,
  descriptors: HarnessDescriptor[],
  recipient?: ConversationRecipient,
  locale: Locale = 'zh',
): SteerCapability {
  const zh = locale !== 'en'
  const active = recipient ? targetAttemptForRecipient(view, recipient) : activeAttemptFor(view)
  if (!active) {
    if (recipient && pendingAttemptsFor(view).length > 0) {
      if (recipient.mode === 'auto' && pendingAttemptsFor(view).length > 1) {
        return { supported: false, reason: zh ? '多路并行时无法确定插话目标，请先选择具体成员。' : 'Multiple attempts are active; select a specific member before steering.' }
      }
      return { supported: false, reason: zh ? '目标成员当前没有正在执行的尝试；可直接发送。' : 'The target member has no active attempt; send immediately.' }
    }
    return { supported: false, reason: zh ? '当前没有正在执行的尝试；空闲时直接发送。' : 'No active attempt; send immediately.' }
  }
  const descriptor = descriptors.find((item) => item.harness === active.harness)
  if (!descriptor) {
    return { supported: false, reason: zh ? `${active.harness} 能力尚未探测，不能立即插话。` : `${active.harness} capability has not been probed; steering is unavailable.` }
  }
  if (descriptor.probe.state !== 'ok') {
    return { supported: false, reason: zh ? `${active.harness} 能力探测未通过：${descriptor.probe.reason ?? '需要重新探测'}。` : `${active.harness} probe failed: ${descriptor.probe.reason ?? 'probe again'}.` }
  }
  if (descriptor.capabilities.nativeSteer !== 'supported') {
    return { supported: false, reason: zh ? `${active.harness} 不支持原生立即插话，请选择“本轮结束后”。` : `${active.harness} does not support native steering; choose "After this turn".` }
  }
  if (active.protocol !== 'pi-rpc-jsonl') {
    return { supported: false, reason: zh ? `${active.harness} 当前协议不支持立即插话，请选择“本轮结束后”。` : `${active.harness} protocol does not support steering; choose "After this turn".` }
  }
  return {
    supported: true,
    reason: zh
      ? '引擎支持立即插话：在下一个安全边界前送入当前任务，不强行中断正在执行的工具。'
      : 'The engine supports steering before the next safe boundary without interrupting active tools.',
  }
}

export function recipientLabel(recipient: ConversationRecipient, members: ConversationMember[], locale: Locale): string {
  if (recipient.mode === 'auto') return locale === 'en' ? 'Auto' : '自动'
  if (recipient.mode === 'coordinator') return locale === 'en' ? 'Coordinator' : '协调员'
  const member = members.find((item) => item.id === recipient.memberId)
  return member?.projectCode || member?.displayName || recipient.memberId
}

export function recipientOptions(members: ConversationMember[]): ConversationRecipient[] {
  return [{ mode: 'auto' }, ...(members.length > 0 ? [{ mode: 'coordinator' as const }] : []), ...members.map((member) => ({
    mode: 'member' as const,
    memberId: member.id,
  }))]
}

export function recipientEquals(left: ConversationRecipient, right: ConversationRecipient): boolean {
  if (left.mode !== right.mode) return false
  return left.mode !== 'member' || left.memberId === (right as { memberId: string }).memberId
}

export function requestedActionLabel(action: RequestedActionChoice, locale: Locale): string {
  const map: Record<RequestedActionChoice, [string, string]> = {
    ask: ['提问（按自动路由）', 'Ask (auto route)'],
    investigate: ['只读调查', 'Read-only investigation'],
    plan: ['只做方案', 'Plan only'],
    modify: ['请求修改', 'Request modification'],
    message: ['普通留言', 'Message only'],
  }
  return map[action][locale === 'en' ? 1 : 0]
}

export function requestedActionPreview(action: RequestedActionChoice, locale: Locale): string {
  const map: Record<RequestedActionChoice, [string, string]> = {
    ask: ['提交后自动路由；需要读代码时进入真实只读调查', 'Auto-routed; enters a real read-only investigation when code is needed'],
    investigate: ['创建只读调查回合：读取仓库并给出文件与行号，不修改代码', 'Creates a read-only investigation: reads repository with file/line evidence'],
    plan: ['只做方案：先调查并产出计划草案，不自动替换当前计划、不授权写入、不派写回合', 'Plan only: investigate and draft a plan without replacing the current plan, authorizing writes, or dispatching write turns'],
    modify: ['请求修改：必须先有对齐方案与当前计划授权；未授权时不会写入', 'Modification requires an aligned plan and explicit authorization; no writes without it'],
    message: ['普通留言：仅记录给成员，不自动创建执行回合，也不显示成员已读', 'Message only: recorded without starting a turn or claiming it was read'],
  }
  return map[action][locale === 'en' ? 1 : 0]
}

export interface ComposerState {
  busy: boolean
  conversationState: ConversationProjection['conversation']['state']
  requestedRecipient: ConversationRecipient
  requestedAction: RequestedActionChoice
  requestedTiming: ComposerTimingChoice
  steer: SteerCapability
  body: string
  submitting: boolean
}

export interface ComposerView {
  effectiveTiming: 'immediate' | 'after_turn' | 'steer'
  timingLabel: string
  sendLabel: string
  preview: string
  canSubmit: boolean
  blockedReason: string
  steeringBlockedReason: string
}

export function composerView(input: ComposerState, locale: Locale): ComposerView {
  const zh = locale === 'zh'
  const readOnly = input.conversationState === 'canceled' || input.conversationState === 'archived'
  const wantsSteer = input.requestedTiming === 'steer'
  const effectiveTiming: ComposerView['effectiveTiming'] = wantsSteer
    ? 'steer'
    : input.busy
      ? 'after_turn'
      : 'immediate'
  const timingLabel = effectiveTiming === 'steer'
    ? zh ? '立即插话' : 'Steer now'
    : effectiveTiming === 'after_turn'
      ? zh ? '本轮结束后' : 'After this turn'
      : zh ? '空闲时直接发送' : 'Send now (idle)'
  let sendLabel = zh ? '发送' : 'Send'
  if (input.requestedAction === 'message') sendLabel = zh ? '记录留言' : 'Record message'
  else if (input.requestedAction === 'plan') sendLabel = zh ? '生成方案草案' : 'Draft plan'
  else if (input.requestedAction === 'modify') sendLabel = zh ? '请求修改' : 'Request change'
  else if (effectiveTiming === 'steer') sendLabel = zh ? '立即插话' : 'Steer now'
  else if (effectiveTiming === 'after_turn') sendLabel = zh ? '本轮结束后发送' : 'Queue after turn'
  else if (input.requestedAction === 'investigate') sendLabel = zh ? '开始只读调查' : 'Start read-only investigation'
  let steeringBlockedReason = ''
  if (wantsSteer && !input.steer.supported) {
    steeringBlockedReason = zh
      ? `${input.steer.reason} 请改用“本轮结束后”。`
      : `${input.steer.reason} Use "After this turn" instead.`
  }
  let blockedReason = ''
  if (readOnly) blockedReason = zh ? '会话已取消或归档，仅可查看历史。' : 'This conversation is read-only.'
  else if (!input.body.trim()) blockedReason = zh ? '输入目标或消息后才能发送。' : 'Type a goal or message first.'
  else if (input.submitting) blockedReason = zh ? '正在提交…' : 'Submitting…'
  else if (wantsSteer && !input.steer.supported) blockedReason = steeringBlockedReason
  return {
    effectiveTiming,
    timingLabel,
    sendLabel,
    preview: requestedActionPreview(input.requestedAction, locale),
    canSubmit: !blockedReason,
    blockedReason,
    steeringBlockedReason,
  }
}

export function inputStateLabel(state: UserInput['state'], locale: Locale): string {
  const map: Record<UserInput['state'], [string, string]> = {
    accepted: ['已受理', 'Accepted'],
    queued: ['已排队', 'Queued'],
    delivered: ['已送入当前任务', 'Delivered to engine'],
    applied: ['已进入工作', 'Applied'],
    rejected: ['未采用', 'Rejected'],
    canceled: ['已撤回/取消', 'Canceled'],
    unknown: ['结果未知', 'Unknown'],
  }
  return map[state][locale === 'en' ? 1 : 0]
}

export function inputTimingLabel(input: Pick<UserInput, 'effectiveTiming' | 'deliveryMethod'>, locale: Locale): string {
  if (input.deliveryMethod === 'native_steer' || input.effectiveTiming === 'steer') {
    return locale === 'en' ? 'Steer now' : '立即插话'
  }
  if (input.effectiveTiming === 'after_turn') return locale === 'en' ? 'After this turn' : '本轮结束后'
  return locale === 'en' ? 'Immediate' : '空闲立即'
}

export function queueInputs(view: ConversationProjection | null): UserInput[] {
  if (!view) return []
  return view.inputs
    .filter((item) => ['accepted', 'queued', 'delivered', 'unknown'].includes(item.state))
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function unknownInputs(view: ConversationProjection | null): UserInput[] {
  if (!view) return []
  return view.inputs.filter((item) => item.state === 'unknown')
}

export function recoveryAttempts(view: ConversationProjection | null) {
  if (!view) return []
  return view.recovery.filter((entry) =>
    entry.attempt.recoveryReviewState === 'unreviewed' || entry.attempt.recoveryReviewState === 'cleanup_required',
  )
}

export function inputCanEdit(view: ConversationProjection | null, input: UserInput): boolean {
  return !!view && (view.conversation.state === 'active' || view.conversation.state === 'paused')
    && (input.state === 'accepted' || input.state === 'queued')
    && input.deliveryStage === 'idle'
}

export function canSteerWithShortcut(
  view: ConversationProjection | null,
  descriptors: HarnessDescriptor[],
  requestedTiming: ComposerTimingChoice,
  recipient?: ConversationRecipient,
): { allowed: boolean; preserveBody: boolean; reason: string } {
  if (requestedTiming !== 'steer') return { allowed: true, preserveBody: false, reason: '' }
  const capability = steerCapability(view, descriptors, recipient)
  if (capability.supported) return { allowed: true, preserveBody: false, reason: '' }
  return { allowed: false, preserveBody: true, reason: capability.reason }
}

export function conversationStateLabel(state: ConversationProjection['conversation']['state'], locale: Locale): string {
  const map: Record<ConversationProjection['conversation']['state'], [string, string]> = {
    active: ['进行中', 'Active'],
    paused: ['已暂缓', 'Paused'],
    archived: ['已归档', 'Archived'],
    canceled: ['已取消', 'Canceled'],
  }
  return map[state][locale === 'en' ? 1 : 0]
}

export function attemptStateLabel(outcome: string, locale: Locale): string {
  const map: Record<string, [string, string]> = {
    pending: ['执行中', 'Running'],
    completed: ['已完成', 'Completed'],
    passed: ['已通过', 'Passed'],
    failed: ['未完成', 'Failed'],
    canceled: ['已停止', 'Canceled'],
  }
  return (map[outcome] ?? [outcome, outcome])[locale === 'en' ? 1 : 0]
}

export function recoveryStateLabel(state: string, locale: Locale): string {
  const map: Record<string, [string, string]> = {
    none: ['无', 'None'],
    interrupted: ['执行中断', 'Interrupted'],
    unknown: ['结果未知', 'Unknown'],
  }
  return (map[state] ?? [state, state])[locale === 'en' ? 1 : 0]
}

export function itemAuthorLabel(item: WorkConversationItem, members: ConversationMember[], locale: Locale): string {
  if (item.authorRef === 'user') return locale === 'en' ? 'You' : '你'
  if (item.authorRef === 'system') return locale === 'en' ? 'Matrix' : 'Matrix'
  if (item.authorRef?.startsWith('member:')) {
    const id = item.authorRef.slice('member:'.length)
    const member = members.find((entry) => entry.id === id)
    const payloadName = typeof item.payload.authorName === 'string' ? item.payload.authorName : undefined
    return payloadName || member?.projectCode || member?.displayName || id
  }
  return item.authorRef || (locale === 'en' ? 'Member' : '成员')
}

export function inputPreviewText(input: UserInput, limit = 90): string {
  const compact = input.body.replace(/\s+/g, ' ').trim()
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

export function replyContextNotice(item: WorkConversationItem, locale: Locale): string | null {
  if (item.sourceType !== 'attempt_reply') return null
  if (item.payload.contextMode === 'rebuilt' || item.payload.contextNotice) {
    return locale === 'en' ? 'Context rebuilt by Matrix' : '上下文由 Matrix 重建'
  }
  if (item.payload.contextMode === 'native') {
    return locale === 'en' ? 'Native session continued' : '原生会话续接'
  }
  return null
}
