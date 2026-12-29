import type {
  ConversationItemKind,
  ConversationMember,
  ConversationProjection,
  DeliveryDecision,
  DeliveryRevision,
  HarnessBinding,
  JointTestStatusView,
  PendingDecision,
  RunAttempt,
  V5DeliveryStepEvidence,
  WorkConversationItem,
  WorkConversationPlan,
  WorkConversationPlanStep,
} from '../../types'
import type { DiffFocusTarget } from '../reviewNotesApi'

export type Tone = 'idle' | 'active' | 'ok' | 'warn' | 'error' | 'info' | 'neutral'

export interface ProjectLookup {
  codeOf: (projectId: string | null | undefined) => string | null
  nameOf: (projectId: string | null | undefined) => string | null
}

export interface ProjectNode {
  key: string
  projectId: string
  projectCode: string
  projectName: string
  memberId: string | null
  displayName: string
  roleLabel: string
  state: string
}

// ------------------------------------------------------------------ formatting

export function shortId(value: string | null | undefined, length = 8): string {
  if (!value) return '—'
  const trimmed = String(value)
  if (trimmed.length <= length) return trimmed
  return trimmed.slice(0, length)
}

export const shortHash = shortId

export function formatBytes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatClock(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

export function attemptDurationMs(attempt: RunAttempt | null | undefined): number | null {
  if (!attempt?.startedAt) return null
  const started = new Date(attempt.startedAt).getTime()
  const ended = attempt.endedAt ? new Date(attempt.endedAt).getTime() : null
  if (!Number.isFinite(started)) return null
  if (ended != null && Number.isFinite(ended)) return Math.max(0, ended - started)
  return Math.max(0, Date.now() - started)
}

export function attemptDuration(attempt: RunAttempt | null | undefined): string {
  return formatDurationMs(attemptDurationMs(attempt))
}

// ---------------------------------------------------------------------- labels

export function planStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'draft':
      return '草稿'
    case 'proposed':
      return '待授权'
    case 'blocked':
      return '受阻'
    case 'returned':
      return '已退回'
    case 'authorized':
      return '已授权'
    case 'executing':
      return '执行中'
    case 'implemented':
      return '已实现'
    case 'completed':
    case 'done':
      return '已完成'
    case 'verify':
    case 'verifying':
      return '验证中'
    case 'superseded':
      return '已取代'
    case 'canceled':
      return '已取消'
    default:
      return state || '未知'
  }
}

export function planStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'authorized':
    case 'executing':
    case 'verify':
    case 'verifying':
      return 'active'
    case 'implemented':
    case 'completed':
    case 'done':
      return 'ok'
    case 'proposed':
    case 'blocked':
      return 'warn'
    case 'returned':
    case 'canceled':
      return 'error'
    default:
      return 'idle'
  }
}

export function stepStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'pending':
    case 'queued':
      return state === 'queued' ? '排队中' : '待执行'
    case 'running':
    case 'executing':
    case 'in_progress':
      return '执行中'
    case 'completed':
    case 'done':
      return '已完成'
    case 'passed':
      return '已通过'
    case 'accepted':
      return '已验收'
    case 'failed':
      return '失败'
    case 'blocked':
      return '受阻'
    case 'skipped':
      return '已跳过'
    case 'canceled':
      return '已取消'
    default:
      return state || '待执行'
  }
}

export function stepStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'running':
    case 'executing':
    case 'in_progress':
      return 'active'
    case 'completed':
    case 'done':
    case 'passed':
    case 'accepted':
      return 'ok'
    case 'failed':
    case 'blocked':
      return 'error'
    case 'canceled':
    case 'skipped':
      return 'idle'
    default:
      return 'neutral'
  }
}

export function acceptanceStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'accepted':
      return '已验收'
    case 'passed':
      return '已通过'
    case 'pending':
    case 'not_started':
      return '待验证'
    case 'failed':
      return '未通过'
    case 'rejected':
    case 'rework':
      return '需返工'
    case 'partial':
      return '部分通过'
    case 'waived':
      return '已豁免'
    case 'blocked':
      return '受阻'
    default:
      return state || '待验证'
  }
}

export function acceptanceStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'accepted':
    case 'passed':
      return 'ok'
    case 'failed':
    case 'rejected':
    case 'rework':
      return 'error'
    case 'partial':
    case 'blocked':
      return 'warn'
    default:
      return 'neutral'
  }
}

export function attemptOutcomeLabel(outcome: string | null | undefined): string {
  switch (outcome) {
    case 'pending':
      return '运行中'
    case 'completed':
      return '已完成'
    case 'passed':
      return '已通过'
    case 'failed':
      return '失败'
    case 'canceled':
      return '已取消'
    default:
      return outcome || '未知'
  }
}

export function attemptOutcomeTone(outcome: string | null | undefined): Tone {
  switch (outcome) {
    case 'pending':
      return 'active'
    case 'completed':
    case 'passed':
      return 'ok'
    case 'failed':
      return 'error'
    case 'canceled':
      return 'idle'
    default:
      return 'neutral'
  }
}

export function memberStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'idle':
      return '待命'
    case 'active':
      return '活跃'
    case 'working':
    case 'running':
    case 'busy':
      return '运行中'
    case 'waiting':
      return '等待'
    case 'blocked':
      return '受阻'
    case 'offline':
      return '离线'
    case 'ready':
      return '就绪'
    default:
      return state || '待命'
  }
}

export function accessLabel(access: string | null | undefined): string {
  return access === 'write' ? '可写' : access === 'read' ? '只读' : '—'
}

export function deliveryStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'draft':
      return '草稿'
    case 'pending':
      return '待签收'
    case 'accepted':
      return '已签收'
    case 'rework_requested':
      return '已请求返工'
    case 'superseded':
      return '已被取代'
    default:
      return state || '无交付'
  }
}

export function deliveryStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'pending':
      return 'warn'
    case 'accepted':
      return 'ok'
    case 'rework_requested':
      return 'error'
    default:
      return 'idle'
  }
}

export function jointStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'not_run':
      return '未运行'
    case 'queued':
      return '排队中'
    case 'running':
      return '运行中'
    case 'passed':
      return '已通过'
    case 'failed':
      return '未通过'
    case 'interrupted':
      return '已中断'
    case 'unknown':
      return '未知'
    case 'unconfigured':
      return '未配置'
    case 'not_ready':
      return '未就绪'
    case 'stale':
      return '已过期'
    default:
      return state || '未运行'
  }
}

export function jointStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'passed':
      return 'ok'
    case 'queued':
    case 'running':
      return 'active'
    case 'failed':
    case 'interrupted':
      return 'error'
    case 'unconfigured':
    case 'not_ready':
    case 'stale':
      return 'warn'
    default:
      return 'idle'
  }
}

export function decisionKindLabel(kind: string | null | undefined): string {
  switch (kind) {
    case 'case':
      return '协作请求'
    case 'message':
      return '待回复消息'
    case 'decision':
      return '待决定'
    case 'approval':
      return '待审批'
    default:
      return kind || '待决定'
  }
}

export function decisionActionLabel(action: string | null | undefined): string {
  switch (action) {
    case 'accepted':
      return '签收交付'
    case 'rework':
      return '请求返工'
    case 'continue_revision':
      return '继续修订'
    default:
      return action || '决定'
  }
}

export function findingLabel(finding: string | null | undefined): string {
  switch (finding) {
    case 'no_side_effect':
      return '无副作用'
    case 'changes_preserved':
      return '已保留改动'
    case 'cleanup_required':
      return '仍需清理'
    default:
      return finding || '未核对'
  }
}

export function recoveryReviewLabel(state: string | null | undefined): string {
  switch (state) {
    case 'unreviewed':
      return '待核对'
    case 'cleanup_required':
      return '需清理'
    case 'resolved':
      return '已核对'
    case 'none':
      return '无需核对'
    default:
      return state || '—'
  }
}

export function recoveryReviewTone(state: string | null | undefined): Tone {
  switch (state) {
    case 'resolved':
      return 'ok'
    case 'unreviewed':
      return 'warn'
    case 'cleanup_required':
      return 'error'
    default:
      return 'idle'
  }
}

export function itemKindLabel(kind: string | null | undefined): string {
  switch (kind) {
    case 'message':
      return '消息'
    case 'activity':
      return '活动'
    case 'plan':
      return '方案'
    case 'change':
      return '变更'
    case 'test':
      return '测试'
    case 'collaboration':
      return '协作'
    case 'decision':
      return '决定'
    case 'delivery':
      return '交付'
    case 'recovery':
      return '恢复'
    case 'system':
      return '系统'
    default:
      return kind || '记录'
  }
}

// ------------------------------------------------------------------- derivation

export function sortedSteps(plan: WorkConversationPlan | null | undefined): WorkConversationPlanStep[] {
  const steps = plan?.steps ?? []
  return [...steps].sort((left, right) => {
    const a = left.orderIndex ?? 0
    const b = right.orderIndex ?? 0
    return a - b
  })
}

export function isStepDone(step: WorkConversationPlanStep): boolean {
  return (
    ['completed', 'passed', 'accepted', 'done'].includes(step.state ?? '') ||
    ['accepted', 'passed', 'waived'].includes(step.acceptanceState ?? '')
  )
}

export function planProgress(plan: WorkConversationPlan | null | undefined): { done: number; total: number } {
  const steps = sortedSteps(plan)
  return { done: steps.filter(isStepDone).length, total: steps.length }
}

export function sortedAttempts(attempts: RunAttempt[] | null | undefined): RunAttempt[] {
  return [...(attempts ?? [])].sort((left, right) => {
    const lt = left.startedAt ? new Date(left.startedAt).getTime() : 0
    const rt = right.startedAt ? new Date(right.startedAt).getTime() : 0
    if (lt !== rt) return rt - lt
    if (left.attemptNo !== right.attemptNo) return right.attemptNo - left.attemptNo
    return left.id < right.id ? 1 : -1
  })
}

/** An explicit jump must never fall through to a different run's evidence. */
export function focusedAttempt(
  attempts: RunAttempt[],
  focus: DiffFocusTarget | null,
  preferred: (attempt: RunAttempt) => boolean,
): RunAttempt | null {
  if (!focus) return null
  const matching = attempts.filter((attempt) =>
    (!attempt.conversationId || attempt.conversationId === focus.conversationId) &&
    (!focus.projectId || attempt.projectId === focus.projectId),
  )
  if (focus.attemptId) return matching.find((attempt) => attempt.id === focus.attemptId) ?? null
  return matching.find(preferred) ?? matching[0] ?? null
}

export function activeAttempts(projection: ConversationProjection): RunAttempt[] {
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  return sortedAttempts(projection.attempts).filter(
    (attempt) => attempt.outcome === 'pending' || activeIds.has(attempt.id),
  )
}

export function conversationRevision(projection: ConversationProjection | null | undefined): number {
  return projection?.conversation.revision ?? 0
}

/** Disabled gates only carry a placeholder blocker; never surface it as a real block. */
export function deliveryGateBlockers(
  gate: ConversationProjection['deliveryGate'] | null | undefined,
): string[] {
  if (!gate || gate.enabled !== true) return []
  return (gate.blockers ?? []).filter(
    (blocker): blocker is string => typeof blocker === 'string' && blocker.trim().length > 0,
  )
}

export function attemptSnapshotMode(attempt: RunAttempt | null | undefined): string {
  const snapshot = attempt?.configSnapshot
  return snapshot && typeof snapshot.turnMode === 'string' ? snapshot.turnMode : ''
}

export function attemptIsReadOnly(attempt: RunAttempt | null | undefined): boolean {
  if (!attempt) return false
  const mode = attemptSnapshotMode(attempt)
  if (mode === 'execute' || mode === 'write') return false
  if (mode === 'investigate' || mode === 'plan' || mode === 'answer') return true
  return attempt.configSnapshot?.readOnly === true
}

export function attemptIsWrite(attempt: RunAttempt | null | undefined): boolean {
  if (!attempt) return false
  const mode = attemptSnapshotMode(attempt)
  if (mode === 'execute' || mode === 'write') return true
  if (mode === 'investigate' || mode === 'plan' || mode === 'answer') return false
  return attempt.configSnapshot?.readOnly === false
}

export function attemptKindLabel(attempt: RunAttempt | null | undefined): string {
  if (!attempt) return '执行尝试'
  switch (attemptSnapshotMode(attempt)) {
    case 'investigate':
      return '只读调查'
    case 'plan':
      return '方案起草'
    case 'answer':
      return '只读回答'
    case 'execute':
      return '执行'
    default:
      return attemptIsReadOnly(attempt) ? '只读尝试' : '执行尝试'
  }
}

export interface ProjectNodeStatus {
  tone: Tone
  label: string
  detail: string
  access: 'read' | 'write' | null
  activeAttempt: RunAttempt | null
  latestAttempt: RunAttempt | null
  steps: WorkConversationPlanStep[]
  doneSteps: number
}

export function projectNodeStatus(
  node: ProjectNode,
  projection: ConversationProjection,
  activeIds: Set<string>,
): ProjectNodeStatus {
  const steps = stepsForProject(projection.plan, node.projectId)
  const attempts = sortedAttempts(attemptsForNode(node, projection.attempts, steps))
  const activeAttempt =
    attempts.find((attempt) => attempt.outcome === 'pending' || activeIds.has(attempt.id)) ?? null
  const latestAttempt = attempts[0] ?? null
  const selection =
    (projection.coordinator?.selected ?? []).find((entry) => entry.projectId === node.projectId) ?? null
  const access: 'read' | 'write' | null =
    steps.some((step) => step.access === 'write') || attempts.some((attempt) => attemptIsWrite(attempt))
      ? 'write'
      : steps.length > 0 ||
          attempts.some((attempt) => attemptIsReadOnly(attempt)) ||
          Boolean(selection)
        ? 'read'
        : null
  const doneSteps = steps.filter(isStepDone).length
  const base = { access, activeAttempt, latestAttempt, steps, doneSteps }

  if (activeAttempt) {
    const step = attemptStep(activeAttempt, projection.plan)
    const kind = attemptKindLabel(activeAttempt)
    return {
      ...base,
      tone: 'active',
      label: `运行中 · #${activeAttempt.attemptNo}`,
      detail: step?.title || `${activeAttempt.harness || 'agent'} ${kind}中`,
    }
  }
  if (latestAttempt?.outcome === 'failed') {
    const step = attemptStep(latestAttempt, projection.plan)
    return {
      ...base,
      tone: 'warn',
      label: `失败待处理 · #${latestAttempt.attemptNo}`,
      detail: step?.title || '执行失败，等待重试或返工',
    }
  }
  const failingStep = steps.find(
    (step) =>
      ['failed', 'blocked'].includes(step.state ?? '') ||
      ['failed', 'rejected', 'rework'].includes(step.acceptanceState ?? ''),
  )
  if (failingStep) {
    return {
      ...base,
      tone: 'warn',
      label: stepStateLabel(failingStep.state),
      detail: failingStep.title,
    }
  }
  const runningStep = steps.find((step) => ['running', 'executing', 'in_progress'].includes(step.state ?? ''))
  if (runningStep) {
    return { ...base, tone: 'active', label: '执行中', detail: runningStep.title }
  }
  if (steps.length > 0 && doneSteps === steps.length) {
    return { ...base, tone: 'ok', label: '已完成', detail: `${steps.length} 步已验收` }
  }
  // Planless V5 runs (for example coordinator-driven read-only investigations)
  // have real attempts but no mission plan steps to drive the node status.
  if (steps.length === 0 && latestAttempt) {
    const harness = latestAttempt.harness || '引擎'
    const kind = attemptKindLabel(latestAttempt)
    if (['completed', 'passed', 'done'].includes(latestAttempt.outcome ?? '')) {
      return {
        ...base,
        tone: 'ok',
        label: attemptIsReadOnly(latestAttempt) ? '只读完成' : '已完成',
        detail: `${harness} · ${kind}完成`,
      }
    }
    if (latestAttempt.outcome === 'canceled') {
      return {
        ...base,
        tone: 'idle',
        label: '已取消',
        detail: `${harness} · ${kind}已取消`,
      }
    }
  }
  if (steps.length === 0 && selection) {
    const status = (selection.status || '').toLowerCase()
    const job = (projection.coordinator?.jobs ?? []).find(
      (entry) => entry.kind === 'investigate' && entry.projectCode === node.projectCode,
    )
    if (['completed', 'done', 'passed', 'succeeded'].includes(status)) {
      return { ...base, tone: 'ok', label: '只读完成', detail: '只读调查完成' }
    }
    if (['failed', 'error', 'blocked'].includes(status)) {
      return {
        ...base,
        tone: 'warn',
        label: '调查失败',
        detail: job?.error || selection.reason || '只读调查失败',
      }
    }
    if (['running', 'active', 'in_progress'].includes(status)) {
      return {
        ...base,
        tone: 'active',
        label: '只读调查',
        detail: selection.focus || job?.focus || '只读调查中',
      }
    }
    if (['pending', 'queued', 'waiting'].includes(status)) {
      return {
        ...base,
        tone: 'active',
        label: '等待只读调查',
        detail: selection.focus || '等待任务派发',
      }
    }
  }
  const pendingStep = steps.find((step) => !isStepDone(step))
  const idleLabel = memberStateLabel(node.state)
  return {
    ...base,
    tone: 'idle',
    label: steps.length > 0 ? (idleLabel === '待命' ? '等待执行' : idleLabel) : idleLabel,
    detail: pendingStep?.title || (node.memberId ? '等待任务派发' : '尚未分配执行成员'),
  }
}

export function projectNodes(projection: ConversationProjection, lookup?: Partial<ProjectLookup>): ProjectNode[] {
  const members = projection.members ?? []
  const nodes: ProjectNode[] = members.map((member, index) => ({
    key: `member:${member.id}`,
    projectId: member.projectId,
    projectCode: member.projectCode || lookup?.codeOf?.(member.projectId) || `P${index + 1}`,
    projectName: member.projectName || lookup?.nameOf?.(member.projectId) || member.projectCode || '项目',
    memberId: member.id,
    displayName: member.displayName || '未命名成员',
    roleLabel: member.roleLabel || '成员',
    state: member.state || 'idle',
  }))
  const covered = new Set(nodes.map((node) => node.projectId))
  const add = (projectId: string, fallbackCode?: string | null) => {
    if (!projectId || covered.has(projectId)) return
    covered.add(projectId)
    const code = fallbackCode || lookup?.codeOf?.(projectId) || shortId(projectId, 6)
    nodes.push({
      key: `project:${projectId}`,
      projectId,
      projectCode: code,
      projectName: lookup?.nameOf?.(projectId) || code,
      memberId: null,
      displayName: '未分配成员',
      roleLabel: '待分配',
      state: 'idle',
    })
  }
  for (const step of sortedSteps(projection.plan)) add(step.projectId, step.projectCode)
  for (const attempt of projection.attempts ?? []) add(attempt.projectId)
  for (const binding of projection.bindings ?? []) add(binding.projectId)
  return nodes
}

export function stepsForProject(
  plan: WorkConversationPlan | null | undefined,
  projectId: string,
): WorkConversationPlanStep[] {
  return sortedSteps(plan).filter((step) => step.projectId === projectId)
}

export function attemptsForNode(
  node: ProjectNode,
  attempts: RunAttempt[] | null | undefined,
  steps: WorkConversationPlanStep[],
): RunAttempt[] {
  const stepAttemptIds = new Set(steps.map((step) => step.attemptId).filter((value): value is string => !!value))
  return (attempts ?? []).filter((attempt) => {
    if (attempt.projectId && attempt.projectId !== node.projectId) return false
    if (node.memberId && attempt.memberId) return attempt.memberId === node.memberId
    if (node.memberId && stepAttemptIds.has(attempt.id)) return true
    return attempt.projectId === node.projectId
  })
}

export function memberById(
  members: ConversationMember[] | null | undefined,
  id: string | null | undefined,
): ConversationMember | null {
  if (!id) return null
  return (members ?? []).find((member) => member.id === id) ?? null
}

export function memberForAttempt(
  attempt: RunAttempt | null | undefined,
  members: ConversationMember[] | null | undefined,
): ConversationMember | null {
  if (!attempt) return null
  const membersList = members ?? []
  return (
    (attempt.memberId ? membersList.find((member) => member.id === attempt.memberId) : null) ??
    membersList.find((member) => member.projectId === attempt.projectId) ??
    null
  )
}

export function projectCodeForAttempt(
  attempt: RunAttempt,
  members: ConversationMember[] | null | undefined,
  lookup?: Partial<ProjectLookup>,
): string {
  const member = memberForAttempt(attempt, members)
  if (member?.projectCode) return member.projectCode
  return lookup?.codeOf?.(attempt.projectId) ?? shortId(attempt.projectId, 6)
}

export function attemptStep(
  attempt: RunAttempt,
  plan: WorkConversationPlan | null | undefined,
): WorkConversationPlanStep | null {
  const steps = sortedSteps(plan)
  return (
    steps.find((step) => step.attemptId === attempt.id) ??
    steps.find(
      (step) =>
        step.projectId === attempt.projectId &&
        ['running', 'failed', 'completed', 'passed'].includes(step.state ?? ''),
    ) ??
    steps.find((step) => step.projectId === attempt.projectId) ??
    null
  )
}

export function attemptTitle(attempt: RunAttempt, projection: ConversationProjection): string {
  const step = attemptStep(attempt, projection.plan)
  if (step?.attemptId === attempt.id && step.title) return step.title
  const evidence = deliverySteps(projection).find(
    (entry) => entry.projectId === attempt.projectId && entry.attemptId === attempt.id,
  )
  return evidence?.title || (!step?.attemptId ? step?.title : '') || attemptKindLabel(attempt)
}

export function authorLabel(
  authorRef: string | null | undefined,
  members: ConversationMember[] | null | undefined,
): string {
  const ref = (authorRef ?? '').trim()
  if (!ref) return '系统'
  if (ref === 'user' || ref === 'human') return '你'
  if (ref === 'system' || ref === 'coordinator' || ref === 'matrix') return '协调员 Matrix'
  const member = ref.startsWith('member:')
    ? memberById(members, ref.slice('member:'.length))
    : memberById(members, ref)
  if (member) return `${member.displayName} · ${member.projectCode}`
  return ref
}

export function itemAttemptId(item: WorkConversationItem): string | null {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : null
  const fromPayload = payload && typeof payload.attemptId === 'string' ? payload.attemptId : null
  if (fromPayload) return fromPayload
  if (item.sourceType?.startsWith('attempt') && item.sourceId) return item.sourceId
  return null
}

export function itemProjectCode(
  item: WorkConversationItem,
  projection: ConversationProjection,
  lookup?: Partial<ProjectLookup>,
): string | null {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : null
  const projectId = payload && typeof payload.projectId === 'string' ? payload.projectId : null
  if (!projectId) return null
  const member = (projection.members ?? []).find((entry) => entry.projectId === projectId)
  return member?.projectCode ?? lookup?.codeOf?.(projectId) ?? shortId(projectId, 6)
}

// -------------------------------------------------------- diff / change evidence

export interface ChangeFileInfo {
  path: string
  additions: number
  deletions: number
  status: string
  binary?: boolean
  sizeBytes?: number | null
}

export interface ChangeEvidence {
  attemptId: string
  projectId: string
  commit: string
  baseCommit: string
  patchHash: string
  patch: string | null
  files: ChangeFileInfo[]
  source: 'item' | 'delivery'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function toNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

function parseFiles(value: unknown): ChangeFileInfo[] {
  if (!Array.isArray(value)) return []
  const result: ChangeFileInfo[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (!record || typeof record.path !== 'string' || !record.path) continue
    result.push({
      path: record.path,
      additions: toNumber(record.additions),
      deletions: toNumber(record.deletions),
      status: typeof record.status === 'string' ? record.status : 'modified',
      binary: record.binary === true,
      sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : null,
    })
  }
  return result
}

export function filesFromPatch(patch: string | null | undefined): ChangeFileInfo[] {
  if (!patch) return []
  const files: ChangeFileInfo[] = []
  const seen = new Set<string>()
  const add = (path: string) => {
    const cleaned = path.replace(/^[ab]\//, '').trim()
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    files.push({ path: cleaned, additions: 0, deletions: 0, status: 'modified' })
  }
  for (const line of patch.split(/\r?\n/)) {
    const diffMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (diffMatch) {
      add(diffMatch[2] ?? diffMatch[1] ?? '')
      continue
    }
    const plusMatch = /^\+\+\+ b\/(.+)$/.exec(line)
    if (plusMatch) add(plusMatch[1] ?? '')
  }
  return files
}

function changeEvidenceFromItem(item: WorkConversationItem): ChangeEvidence | null {
  if (item.kind !== 'change') return null
  const payload = asRecord(item.payload)
  if (!payload) return null
  const attemptId =
    (typeof payload.attemptId === 'string' && payload.attemptId) ||
    (item.sourceType === 'attempt_change' ? item.sourceId : null)
  if (!attemptId) return null
  const patch = typeof payload.patch === 'string' ? payload.patch : null
  const files = parseFiles(payload.files)
  const commit = typeof payload.commit === 'string' ? payload.commit : ''
  const baseCommit = typeof payload.baseCommit === 'string' ? payload.baseCommit : ''
  const projectId = typeof payload.projectId === 'string' ? payload.projectId : ''
  if (!files.length && !patch && !commit) return null
  return {
    attemptId,
    projectId,
    commit,
    baseCommit,
    patchHash: typeof payload.patchHash === 'string' ? payload.patchHash : '',
    patch,
    files: files.length ? files : filesFromPatch(patch),
    source: 'item',
  }
}

function deliverySteps(projection: ConversationProjection): V5DeliveryStepEvidence[] {
  const seen = new Set<string>()
  const steps: V5DeliveryStepEvidence[] = []
  const deliveries: DeliveryRevision[] = []
  if (projection.currentDelivery) deliveries.push(projection.currentDelivery)
  for (const delivery of projection.deliveries ?? []) {
    if (!deliveries.some((item) => item.id === delivery.id)) deliveries.push(delivery)
  }
  deliveries.sort((left, right) => right.revision - left.revision)
  for (const delivery of deliveries) {
    for (const step of delivery.evidence?.steps ?? []) {
      if (seen.has(step.stepId)) continue
      seen.add(step.stepId)
      steps.push(step)
    }
  }
  return steps
}

export function changeEvidences(projection: ConversationProjection | null | undefined): ChangeEvidence[] {
  if (!projection) return []
  const result: ChangeEvidence[] = []
  const covered = new Set<string>()
  const items = [...(projection.items ?? [])].reverse()
  for (const item of items) {
    const evidence = changeEvidenceFromItem(item)
    if (!evidence || covered.has(evidence.attemptId)) continue
    covered.add(evidence.attemptId)
    result.push(evidence)
  }
  for (const step of deliverySteps(projection)) {
    if (!step.attemptId || covered.has(step.attemptId)) continue
    const attempt = (projection.attempts ?? []).find((entry) => entry.id === step.attemptId)
    const patchHash = step.patchHash ?? ''
    if (!patchHash && !(step.files?.length ?? 0)) continue
    covered.add(step.attemptId)
    result.push({
      attemptId: step.attemptId,
      projectId: step.projectId,
      commit: step.commit ?? '',
      baseCommit: step.baseCommit ?? attempt?.baseCommit ?? '',
      patchHash,
      patch: null,
      files: (step.files ?? []).map((file) => ({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        status: file.status,
      })),
      source: 'delivery',
    })
  }
  return result
}

export function changeEvidenceForAttempt(
  projection: ConversationProjection | null | undefined,
  attemptId: string | null | undefined,
): ChangeEvidence | null {
  if (!projection || !attemptId) return null
  return changeEvidences(projection).find((entry) => entry.attemptId === attemptId) ?? null
}

export function attemptDisplayName(
  attempt: RunAttempt,
  projection: ConversationProjection,
  lookup?: Partial<ProjectLookup>,
): string {
  return `${projectCodeForAttempt(attempt, projection.members, lookup)} #${attempt.attemptNo}`
}

export interface EvidenceTarget {
  key: string
  projectId: string
  projectCode: string
  commit: string
  attemptId: string | null
  label: string
  source: 'attempt' | 'change' | 'delivery'
}

export function evidenceTargets(
  projection: ConversationProjection | null | undefined,
  lookup?: Partial<ProjectLookup>,
): EvidenceTarget[] {
  if (!projection) return []
  const targets: EvidenceTarget[] = []
  const keys = new Set<string>()
  const add = (target: EvidenceTarget) => {
    const key = `${target.projectId}|${target.commit}|${target.attemptId ?? ''}`
    if (!target.projectId || !target.commit || keys.has(key)) return
    keys.add(key)
    targets.push({ ...target, key })
  }
  for (const attempt of sortedAttempts(projection.attempts)) {
    if (!attempt.headCommit) continue
    const code = projectCodeForAttempt(attempt, projection.members, lookup)
    add({
      key: '',
      projectId: attempt.projectId,
      projectCode: code,
      commit: attempt.headCommit,
      attemptId: attempt.id,
      label: `${code} #${attempt.attemptNo} · ${shortHash(attempt.headCommit)}`,
      source: 'attempt',
    })
  }
  for (const evidence of changeEvidences(projection)) {
    if (!evidence.commit) continue
    const attempt = (projection.attempts ?? []).find((entry) => entry.id === evidence.attemptId)
    const code = attempt
      ? projectCodeForAttempt(attempt, projection.members, lookup)
      : projection.members.find((member) => member.projectId === evidence.projectId)?.projectCode ??
        lookup?.codeOf?.(evidence.projectId) ??
        shortHash(evidence.projectId, 6)
    add({
      key: '',
      projectId: evidence.projectId,
      projectCode: code,
      commit: evidence.commit,
      attemptId: evidence.attemptId,
      label: `${code} ${attempt ? `#${attempt.attemptNo} ` : ''}· ${shortHash(evidence.commit)}`,
      source: 'change',
    })
  }
  for (const step of deliverySteps(projection)) {
    if (!step.commit) continue
    add({
      key: '',
      projectId: step.projectId,
      projectCode: step.projectCode,
      commit: step.commit,
      attemptId: step.attemptId,
      label: `${step.projectCode} 交付 · ${shortHash(step.commit)}`,
      source: 'delivery',
    })
  }
  return targets
}

export interface DeliveryFileRef {
  key: string
  projectId: string
  projectCode: string
  commit: string | null
  attemptId: string | null
  stepId: string
  stepTitle: string
  patchHash: string | null
  path: string
  additions: number
  deletions: number
  status: string
}

export function deliveryFileRefs(projection: ConversationProjection | null | undefined): DeliveryFileRef[] {
  if (!projection) return []
  const result: DeliveryFileRef[] = []
  const seen = new Set<string>()
  for (const step of deliverySteps(projection)) {
    for (const file of step.files ?? []) {
      const key = `${step.projectId}|${step.commit ?? ''}|${file.path}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        key,
        projectId: step.projectId,
        projectCode: step.projectCode,
        commit: step.commit ?? null,
        attemptId: step.attemptId ?? null,
        stepId: step.stepId,
        stepTitle: step.title,
        patchHash: step.patchHash ?? null,
        path: file.path,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
        status: file.status ?? 'modified',
      })
    }
  }
  return result
}

export interface PatchRow {
  oldLine: number | null
  newLine: number | null
  kind: 'context' | 'add' | 'delete'
  text: string
}

function normalizePatchPath(value: string): string {
  return value.replace(/^[ab]\//, '').trim()
}

/** Local unified-diff parser, mirroring the server's per-file selection. */
export function parsePatchRows(patch: string | null | undefined, requestedPath: string): PatchRow[] | null {
  if (!patch) return null
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const starts: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.startsWith('diff --git ')) starts.push(index)
  }
  const sections: Array<{ lines: string[]; diffLine: string | null }> = []
  if (starts.length > 0) {
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index]!
      const end = index + 1 < starts.length ? starts[index + 1]! : lines.length
      sections.push({ lines: lines.slice(start, end), diffLine: lines[start] ?? null })
    }
  } else {
    sections.push({ lines, diffLine: null })
  }
  const target = normalizePatchPath(requestedPath)
  let fallback: PatchRow[] | null = null
  for (const section of sections) {
    let oldPath: string | null = null
    let newPath: string | null = null
    let headerPath: string | null = null
    if (section.diffLine) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(section.diffLine)
      if (match) headerPath = normalizePatchPath(match[2] ?? match[1] ?? '')
    }
    let firstHunk = -1
    for (let index = 0; index < section.lines.length; index += 1) {
      const line = section.lines[index]!
      if (line.startsWith('@@ ')) {
        firstHunk = index
        break
      }
      if (line.startsWith('--- ')) oldPath = normalizePatchPath(line.slice(4))
      else if (line.startsWith('+++ ')) newPath = normalizePatchPath(line.slice(4))
    }
    if (firstHunk < 0) continue
    const rows: PatchRow[] = []
    let oldLine = 0
    let newLine = 0
    for (let index = firstHunk; index < section.lines.length; index += 1) {
      const line = section.lines[index]!
      if (line.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
        if (match) {
          oldLine = Number(match[1])
          newLine = Number(match[3])
        }
        continue
      }
      if (line.startsWith('\\')) continue
      if (line.startsWith('+')) {
        rows.push({ oldLine: null, newLine, kind: 'add', text: line.slice(1) })
        newLine += 1
      } else if (line.startsWith('-')) {
        rows.push({ oldLine, newLine: null, kind: 'delete', text: line.slice(1) })
        oldLine += 1
      } else if (line.startsWith(' ')) {
        rows.push({ oldLine, newLine, kind: 'context', text: line.slice(1) })
        oldLine += 1
        newLine += 1
      }
    }
    if (oldPath === target || newPath === target || headerPath === target) return rows
    if (!fallback) fallback = rows
  }
  return sections.length === 1 ? fallback : null
}

// --------------------------------------------------------------- misc helpers

export function isReadOnlyConversation(projection: ConversationProjection | null | undefined): boolean {
  if (projection?.replay?.mode === 'replay') return true
  const state = projection?.conversation.state
  return state === 'canceled' || state === 'archived'
}

export function isPausedConversation(projection: ConversationProjection | null | undefined): boolean {
  if (!projection) return false
  return Boolean(projection.activeHoldId) || projection.conversation.state === 'paused'
}

export function holdIdFor(projection: ConversationProjection | null | undefined): string | null {
  if (!projection) return null
  if (projection.activeHoldId) return projection.activeHoldId
  if (projection.conversation.state === 'paused' && projection.dispatchControl?.action === 'hold') {
    return projection.dispatchControl.id
  }
  return null
}

export function pendingDecisionTarget(decision: PendingDecision): string {
  return `${decision.kind}:${decision.targetId}`
}

export function activeDelivery(projection: ConversationProjection | null | undefined): DeliveryRevision | null {
  if (!projection) return null
  return projection.currentDelivery ?? null
}

export function sortedDeliveries(projection: ConversationProjection | null | undefined): DeliveryRevision[] {
  if (!projection) return []
  const list = [...(projection.deliveries ?? [])]
  if (projection.currentDelivery && !list.some((item) => item.id === projection.currentDelivery?.id)) {
    list.push(projection.currentDelivery)
  }
  return list.sort((left, right) => right.revision - left.revision)
}

export function sortedDeliveryDecisions(
  projection: ConversationProjection | null | undefined,
): DeliveryDecision[] {
  return [...(projection?.deliveryDecisions ?? [])].sort((left, right) => {
    const lt = left.createdAt ? new Date(left.createdAt).getTime() : 0
    const rt = right.createdAt ? new Date(right.createdAt).getTime() : 0
    return rt - lt
  })
}

export function bindingForProject(
  bindings: HarnessBinding[] | null | undefined,
  projectId: string,
): HarnessBinding | null {
  return (
    (bindings ?? []).find((binding) => binding.projectId === projectId && binding.state === 'active') ??
    (bindings ?? []).find((binding) => binding.projectId === projectId) ??
    null
  )
}

export function jointRequiredButNotPassed(joint: JointTestStatusView | null | undefined): boolean {
  if (!joint) return false
  return Boolean(joint.required) && joint.state !== 'passed'
}

export function itemKindTone(kind: ConversationItemKind | string): Tone {
  switch (kind) {
    case 'plan':
      return 'info'
    case 'delivery':
      return 'ok'
    case 'test':
      return 'ok'
    case 'decision':
      return 'warn'
    case 'recovery':
      return 'warn'
    case 'change':
      return 'active'
    case 'collaboration':
      return 'info'
    default:
      return 'neutral'
  }
}
