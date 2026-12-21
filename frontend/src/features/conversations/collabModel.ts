import type {
  AttachmentRecord,
  ContextRef,
  ConversationMember,
  ConversationProjection,
  ConversationRecipient,
  RunAttempt,
  WorkConversationItem,
  WorkConversationPlanStep,
} from '../../types'
import type { Locale } from '../../types'
import type { ComposerTimingChoice, RequestedActionChoice } from './model'

export type CollabSurface = 'conversation' | 'collaboration'
export type CollabLens = 'star' | 'swarm' | 'list'

export interface CollabUiState {
  surface: CollabSurface
  lens: CollabLens
  nodeId: string | null
}

export interface CollabDraft {
  body: string
  recipient: ConversationRecipient
  action: RequestedActionChoice
  timing: ComposerTimingChoice
  contextRefs: ContextRef[]
  attachmentIds: string[]
}

export type CollabDraftWarning =
  | 'recipient_reset'
  | 'invalid_context_refs_dropped'
  | 'stale_context_refs'
  | 'invalid_attachment_ids_dropped'
  | 'stale_attachment_ids'

export interface CollabDraftLoad {
  draft: CollabDraft
  warnings: CollabDraftWarning[]
}

export interface CollabStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface CollabStoredView {
  lens: CollabLens
  nodeId: string | null
}

export interface CollabRouteState {
  surface: CollabSurface
  lens: CollabLens
  nodeId: string | null
  nodeInvalid: boolean
  replayCursor: string | null
  legacyView: 'team' | 'delivery' | 'activity' | null
}

export type CollabNodeStatus =
  | 'idle'
  | 'pending'
  | 'running'
  | 'completed'
  | 'passed'
  | 'failed'
  | 'canceled'
  | 'blocked'
  | 'skipped'
  | 'unknown'

export type CollabStatusTone = 'idle' | 'running' | 'success' | 'warning' | 'danger' | 'muted'

export interface CollabEvidence {
  itemId: string
  seq: number
  kind: WorkConversationItem['kind']
  sourceType: string
  sourceId: string | null
  body: string
  createdAt: string
  attemptId: string | null
  stepId: string | null
  item: WorkConversationItem
}

export type CollabBlockerCode =
  | 'upstream_incomplete'
  | 'unknown_step'
  | 'self_reference'
  | 'cycle'
  | 'invalid_dependency'
  | 'invalid_blocked_by'
  | 'recorded_blocked'

export interface CollabBlocker {
  code: CollabBlockerCode
  sourceId: string | null
  sourceTitle: string | null
  sourceState: string | null
  cyclePath: string[]
  cycleTitles: string[]
  reason?: string | null
  resolveWhen?: string | null
  recorded?: boolean
}

export interface CollabDependency {
  stepId: string
  nodeId: string
  title: string
  projectCode: string
  state: string
  done: boolean
}

export interface CollabEdge {
  id: string
  fromStepId: string
  toStepId: string
  fromNodeId: string
  toNodeId: string
  fromTitle: string
  toTitle: string
  upstreamDone: boolean
  downstreamDone: boolean
  blocked: boolean
}

export interface CollabMemberNode {
  kind: 'member'
  id: string
  member: ConversationMember
  projectId: string
  projectCode: string
  projectName: string
  title: string
  subtitle: string
  status: CollabNodeStatus
  recordedState: string
  latestAttempt: RunAttempt | null
  attempts: RunAttempt[]
  steps: CollabStepNode[]
  currentStep: CollabStepNode | null
  blockedSteps: number
  evidence: CollabEvidence[]
  latestActivity: CollabEvidence | null
}

export interface CollabStepNode {
  kind: 'step'
  id: string
  step: WorkConversationPlanStep
  planIndex: number
  memberId: string | null
  projectId: string
  projectCode: string
  projectName: string
  title: string
  description: string
  status: CollabNodeStatus
  recordedState: string
  blocked: boolean
  blockers: CollabBlocker[]
  dependencyIssues: CollabBlocker[]
  dependenciesRecorded: boolean
  dependencyInvalid: boolean
  dependsOn: string[]
  dependencies: CollabDependency[]
  access: 'read' | 'write' | null
  accessRecorded: boolean
  acceptance: string[]
  acceptanceRecorded: boolean
  acceptanceState: string | null
  acceptanceStateRecorded: boolean
  blockedByRecorded: boolean
  attemptId: string | null
  attemptMissing: boolean
  attempts: RunAttempt[]
  latestAttempt: RunAttempt | null
  evidence: CollabEvidence[]
  latestActivity: CollabEvidence | null
}

export type CollabNode = CollabMemberNode | CollabStepNode

export interface CollabListGroup {
  id: string
  member: CollabMemberNode | null
  projectCode: string | null
  projectName: string | null
  nodes: CollabNode[]
}

export interface CollabCounts {
  members: number
  steps: number
  nodes: number
  blocked: number
  runningAttempts: number
  missingDependencies: number
  recordedDependencies: number
  unassignedSteps: number
  completedSteps: number
  failedSteps: number
  edges: number
}

export interface CollabModel {
  conversationId: string
  team: boolean
  members: ConversationMember[]
  plan: ConversationProjection['plan']
  coordinator: ConversationProjection['coordinator']
  items: WorkConversationItem[]
  latestChangeByProject: Record<string, { commit: string | null; baseCommit: string | null; patchHash: string | null }>
  planVersion: number | null
  planAuthorized: boolean
  planState: string | null
  nodes: CollabNode[]
  memberNodes: CollabMemberNode[]
  stepNodes: CollabStepNode[]
  nodeById: Record<string, CollabNode>
  edges: CollabEdge[]
  listGroups: CollabListGroup[]
  listNodeIds: string[]
  counts: CollabCounts
}

export interface AskMemberTarget {
  nodeId: string
  recipient: ConversationRecipient
  refs: ContextRef[]
}

export const COLLAB_LENSES: readonly CollabLens[] = ['star', 'swarm', 'list']

const REQUESTED_ACTIONS: readonly RequestedActionChoice[] = ['ask', 'investigate', 'plan', 'modify', 'message']
const REQUESTED_TIMINGS: readonly ComposerTimingChoice[] = ['auto', 'steer', 'after_turn']
const CONTEXT_KINDS = new Set(['project', 'file', 'diff-line', 'record', 'attachment', 'conversation'])
const DONE_STATE = new Set(['done', 'completed', 'passed'])
const PENDING_STATE = new Set(['', 'pending', 'queued', 'ready', 'authorized', 'planned', 'proposed'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function isTeamConversation(view: ConversationProjection | null | undefined): boolean {
  return !!view && (view.conversation.kind === 'team' || view.members.length > 1)
}

export function emptyCollabUi(): CollabUiState {
  return { surface: 'conversation', lens: 'star', nodeId: null }
}

export function emptyCollabDraft(): CollabDraft {
  return {
    body: '',
    recipient: { mode: 'auto' },
    action: 'ask',
    timing: 'auto',
    contextRefs: [],
    attachmentIds: [],
  }
}

export function withCollabNode(ui: CollabUiState, nodeId: string | null): CollabUiState {
  return { ...ui, nodeId }
}

export function withCollabLens(ui: CollabUiState, lens: CollabLens): CollabUiState {
  return { ...ui, lens }
}

export function withCollabSurface(ui: CollabUiState, surface: CollabSurface): CollabUiState {
  return { ...ui, surface }
}

export function parseStepDependencies(step: WorkConversationPlanStep): {
  recorded: boolean
  ids: string[]
  invalid: boolean
} {
  if (!Object.prototype.hasOwnProperty.call(step, 'dependsOn')) {
    return { recorded: false, ids: [], invalid: false }
  }
  const raw = (step as WorkConversationPlanStep & { dependsOn?: unknown }).dependsOn
  if (raw === undefined) return { recorded: false, ids: [], invalid: false }
  if (!Array.isArray(raw)) return { recorded: false, ids: [], invalid: true }
  const ids: string[] = []
  let invalid = false
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid = true
      continue
    }
    const id = entry.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  return { recorded: true, ids, invalid }
}

export function isStepDoneState(state: string): boolean {
  return DONE_STATE.has(state.trim().toLowerCase())
}

export function collabStatusTone(status: CollabNodeStatus): CollabStatusTone {
  if (status === 'running') return 'running'
  if (status === 'completed' || status === 'passed') return 'success'
  if (status === 'blocked' || status === 'pending') return 'warning'
  if (status === 'failed') return 'danger'
  if (status === 'canceled' || status === 'skipped') return 'muted'
  if (status === 'unknown') return 'danger'
  return 'idle'
}

export function collabStatusLabel(status: CollabNodeStatus, locale: Locale): string {
  const labels: Record<CollabNodeStatus, [string, string]> = {
    idle: ['尚无尝试', 'No attempt yet'],
    pending: ['待执行', 'Pending'],
    running: ['执行中', 'Running'],
    completed: ['已完成', 'Completed'],
    passed: ['已通过', 'Passed'],
    failed: ['未完成', 'Failed'],
    canceled: ['已停止', 'Canceled'],
    blocked: ['受阻', 'Blocked'],
    skipped: ['已跳过', 'Skipped'],
    unknown: ['状态未知', 'Unknown'],
  }
  return labels[status][locale === 'en' ? 1 : 0]
}

function attemptTimestamp(attempt: RunAttempt): number {
  const value = Date.parse(attempt.startedAt || attempt.createdAt || attempt.updatedAt)
  return Number.isFinite(value) ? value : 0
}

function sortAttempts(attempts: RunAttempt[]): RunAttempt[] {
  return attempts
    .map((attempt, index) => ({ attempt, index }))
    .toSorted((left, right) => {
      const byTime = attemptTimestamp(right.attempt) - attemptTimestamp(left.attempt)
      if (byTime) return byTime
      if (right.attempt.attemptNo !== left.attempt.attemptNo) {
        return right.attempt.attemptNo - left.attempt.attemptNo
      }
      return left.index - right.index
    })
    .map((entry) => entry.attempt)
}

function statusFromAttempt(attempt: RunAttempt | null): CollabNodeStatus {
  if (!attempt) return 'idle'
  if (attempt.outcome === 'pending') return 'running'
  if (attempt.outcome === 'completed') return 'completed'
  if (attempt.outcome === 'passed') return 'passed'
  if (attempt.outcome === 'failed') return 'failed'
  if (attempt.outcome === 'canceled') return 'canceled'
  return 'unknown'
}

function normalizeStepStatus(state: string, blockers: CollabBlocker[]): CollabNodeStatus {
  const normalized = state.trim().toLowerCase()
  if (DONE_STATE.has(normalized)) return normalized === 'passed' ? 'passed' : 'completed'
  if (normalized === 'running') return 'running'
  if (normalized === 'failed') return 'failed'
  if (normalized === 'canceled' || normalized === 'cancelled') return 'canceled'
  if (normalized === 'blocked') return 'blocked'
  if (normalized === 'skipped') return 'skipped'
  if (blockers.length > 0) return 'blocked'
  if (PENDING_STATE.has(normalized)) return 'pending'
  return 'unknown'
}

function attemptStepId(attempt: RunAttempt): string | null {
  return asNonEmptyString(attempt.configSnapshot?.stepId)
}

function attemptIdFromItem(item: WorkConversationItem): string | null {
  const fromPayload = asNonEmptyString(item.payload.attemptId)
  if (fromPayload) return fromPayload
  if (item.sourceType.startsWith('attempt_') && item.sourceId) return item.sourceId
  return null
}

function toEvidence(item: WorkConversationItem): CollabEvidence {
  return {
    itemId: item.id,
    seq: item.seq,
    kind: item.kind,
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    body: (item.body ?? '').trim(),
    createdAt: item.createdAt,
    attemptId: attemptIdFromItem(item),
    stepId: asNonEmptyString(item.payload.stepId),
    item,
  }
}

function latestActivityFrom(evidence: CollabEvidence[]): CollabEvidence | null {
  return evidence.find((entry) => ['activity', 'message', 'test', 'change', 'collaboration'].includes(entry.kind)) ?? null
}

export function evidenceHeadline(evidence: CollabEvidence, locale: Locale): string {
  const zh = locale !== 'en'
  const payload = evidence.item.payload
  if (evidence.kind === 'change') {
    const files = Array.isArray(payload.files)
      ? payload.files
          .map((entry) => (isRecord(entry) && typeof entry.path === 'string' ? entry.path : ''))
          .filter(Boolean)
      : []
    if (files.length) return zh ? `变更 · ${files[0]}${files.length > 1 ? ` 等 ${files.length} 个文件` : ''}` : `Change · ${files[0]}${files.length > 1 ? ` +${files.length - 1} more` : ''}`
    return zh ? '变更记录' : 'Change record'
  }
  if (evidence.kind === 'test') {
    const passed = typeof payload.passed === 'number' ? payload.passed : 0
    const failed = typeof payload.failed === 'number' ? payload.failed : 0
    return zh ? `测试 · ${passed} 通过 / ${failed} 失败` : `Tests · ${passed} passed / ${failed} failed`
  }
  if (evidence.kind === 'activity') return zh ? '公开活动' : 'Public activity'
  if (evidence.kind === 'message' && evidence.sourceType === 'attempt_reply') return zh ? '成员回复' : 'Member reply'
  if (evidence.kind === 'message') return zh ? '消息' : 'Message'
  if (evidence.kind === 'collaboration') return zh ? '协作记录' : 'Collaboration record'
  if (evidence.kind === 'recovery') return zh ? '恢复与核对' : 'Recovery & reconciliation'
  if (evidence.kind === 'plan') return zh ? '计划记录' : 'Plan record'
  if (evidence.kind === 'decision') return zh ? '决定与授权' : 'Decision & authorization'
  if (evidence.kind === 'delivery') return zh ? '交付记录' : 'Delivery record'
  if (evidence.kind === 'system') return zh ? '系统记录' : 'System record'
  return evidence.kind
}

export function evidenceSnippet(evidence: CollabEvidence, limit = 110): string {
  const stripped = evidence.body
    .replace(/```[^\n]*v5-plan[^\n]*\n[\s\S]*?```/gi, ' ')
    .replace(/V5_PLAN_JSON:\s*\{[\s\S]*$/i, ' ')
  const compact = stripped.replace(/\s+/g, ' ').trim() || evidence.body.replace(/\s+/g, ' ').trim()
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

export function blockerText(blocker: CollabBlocker, locale: Locale): string {
  const zh = locale !== 'en'
  if (blocker.code === 'recorded_blocked') {
    const reason = blocker.reason || (zh ? '投影标记为受阻，但未记录具体原因' : 'Projection marks this step blocked without a recorded reason')
    const source = blocker.sourceId
      ? zh
        ? `（来源：${blocker.sourceTitle ? `${blocker.sourceTitle} · ` : ''}${blocker.sourceState ? `${blocker.sourceState} · ` : ''}${blocker.sourceId}）`
        : ` (source: ${blocker.sourceTitle ? `${blocker.sourceTitle} · ` : ''}${blocker.sourceState ? `${blocker.sourceState} · ` : ''}${blocker.sourceId})`
      : ''
    const resolve = blocker.resolveWhen
      ? zh
        ? `；解除条件：${blocker.resolveWhen}`
        : `; resolve when: ${blocker.resolveWhen}`
      : ''
    return `${reason}${source}${resolve}`
  }
  if (blocker.code === 'invalid_blocked_by') {
    return zh ? '阻塞记录格式无效，未按无阻塞处理' : 'Blocked-by record is malformed and is not treated as empty'
  }
  if (blocker.code === 'upstream_incomplete') {
    const title = blocker.sourceTitle || blocker.sourceId || (zh ? '上游步骤' : 'upstream step')
    return zh ? `上游 ${title} 尚未完成（${blocker.sourceState || '状态未知'}）` : `Upstream ${title} is not complete (${blocker.sourceState || 'unknown'})`
  }
  if (blocker.code === 'unknown_step') {
    return zh ? `依赖步骤 ${blocker.sourceId || 'unknown'} 不在当前计划中` : `Dependency step ${blocker.sourceId || 'unknown'} is not in this plan`
  }
  if (blocker.code === 'self_reference') {
    return zh ? '步骤依赖自身' : 'Step depends on itself'
  }
  if (blocker.code === 'cycle') {
    const path = blocker.cycleTitles.length ? blocker.cycleTitles : blocker.cyclePath
    return zh ? `依赖存在循环：${path.join(' → ')}` : `Dependency cycle: ${path.join(' → ')}`
  }
  if (blocker.code === 'invalid_dependency') {
    return zh ? '依赖记录包含无效项，未按空依赖处理' : 'Dependency record contains invalid entries and is not treated as empty'
  }
  return zh ? '投影标记为受阻，但未记录具体原因' : 'Projection marks this step blocked without a recorded reason'
}

function blockerKey(blocker: CollabBlocker): string {
  return `${blocker.code}|${blocker.reason ?? ''}|${blocker.resolveWhen ?? ''}|${blocker.sourceId ?? ''}|${blocker.cyclePath.join(',')}`
}

function uniqueBlockers(blockers: CollabBlocker[]): CollabBlocker[] {
  const seen = new Set<string>()
  const result: CollabBlocker[] = []
  for (const blocker of blockers) {
    const key = blockerKey(blocker)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(blocker)
  }
  return result
}

function stepNodeId(stepId: string): string {
  return `step:${stepId}`
}

function memberNodeId(memberId: string): string {
  return `member:${memberId}`
}

interface StepSeed {
  step: WorkConversationPlanStep
  planIndex: number
  depends: ReturnType<typeof parseStepDependencies>
  member: ConversationMember | null
  projectedAttemptId: string | null
  attempts: RunAttempt[]
  latestAttempt: RunAttempt | null
}

function parseRecordedBlockers(
  seed: StepSeed,
  seedById: Map<string, StepSeed>,
): { recorded: boolean; blockers: CollabBlocker[] } {
  if (!Object.prototype.hasOwnProperty.call(seed.step, 'blockedBy')) {
    return { recorded: false, blockers: [] }
  }
  const raw = (seed.step as WorkConversationPlanStep & { blockedBy?: unknown }).blockedBy
  if (raw === undefined) return { recorded: false, blockers: [] }
  if (!Array.isArray(raw)) {
    return {
      recorded: true,
      blockers: [{
        code: 'invalid_blocked_by',
        sourceId: null,
        sourceTitle: null,
        sourceState: null,
        cyclePath: [],
        cycleTitles: [],
        recorded: true,
      }],
    }
  }
  const blockers: CollabBlocker[] = []
  let invalid = false
  for (const entry of raw) {
    if (!isRecord(entry)) {
      invalid = true
      continue
    }
    const reason = asNonEmptyString(entry.reason)
    const sourceId = asNonEmptyString(entry.sourceId)
    const resolveWhen = asNonEmptyString(entry.resolveWhen)
    if (!reason && !sourceId && !resolveWhen) {
      invalid = true
      continue
    }
    const source = sourceId ? seedById.get(sourceId) : undefined
    blockers.push({
      code: 'recorded_blocked',
      sourceId,
      sourceTitle: source?.step.title ?? null,
      sourceState: source?.step.state ?? null,
      cyclePath: [],
      cycleTitles: [],
      reason,
      resolveWhen,
      recorded: true,
    })
  }
  if (invalid) {
    blockers.push({
      code: 'invalid_blocked_by',
      sourceId: null,
      sourceTitle: null,
      sourceState: null,
      cyclePath: [],
      cycleTitles: [],
      recorded: true,
    })
  }
  return { recorded: true, blockers: uniqueBlockers(blockers) }
}

function findCyclePath(startId: string, adjacency: Map<string, string[]>, known: Set<string>): string[] {
  const visited = new Set([startId])
  const stack = [startId]
  const visit = (current: string): string[] | null => {
    for (const next of adjacency.get(current) ?? []) {
      if (!known.has(next)) continue
      if (next === startId) return [...stack, next]
      if (visited.has(next)) continue
      visited.add(next)
      stack.push(next)
      const found = visit(next)
      if (found) return found
      stack.pop()
    }
    return null
  }
  return visit(startId) ?? []
}

export function buildCollabModel(view: ConversationProjection): CollabModel {
  const team = isTeamConversation(view)
  const attempts = sortAttempts(view.attempts)
  const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]))
  const membersByProject = new Map<string, number>()
  for (const member of view.members) {
    membersByProject.set(member.projectId, (membersByProject.get(member.projectId) ?? 0) + 1)
  }
  const attemptsByMember = new Map<string, RunAttempt[]>()
  for (const member of view.members) {
    const matched = attempts.filter((attempt) =>
      attempt.memberId === member.id ||
      (!attempt.memberId && attempt.projectId === member.projectId && membersByProject.get(member.projectId) === 1),
    )
    attemptsByMember.set(member.id, matched)
  }

  const attemptsByStep = new Map<string, RunAttempt[]>()
  for (const attempt of attempts) {
    const stepId = attemptStepId(attempt)
    if (!stepId) continue
    const list = attemptsByStep.get(stepId) ?? []
    list.push(attempt)
    attemptsByStep.set(stepId, list)
  }
  for (const item of view.items) {
    const stepId = asNonEmptyString(item.payload.stepId)
    const attemptId = attemptIdFromItem(item)
    if (!stepId || !attemptId) continue
    const matchedAttempt = attempts.find((attempt) => attempt.id === attemptId)
    if (!matchedAttempt) continue
    const list = attemptsByStep.get(stepId) ?? []
    if (!list.some((attempt) => attempt.id === matchedAttempt.id)) list.push(matchedAttempt)
    attemptsByStep.set(stepId, list)
  }
  for (const [stepId, list] of attemptsByStep) {
    attemptsByStep.set(stepId, sortAttempts(list))
  }

  const planSteps = view.plan?.steps ?? []
  const memberByProject = new Map<string, ConversationMember>()
  const memberByCode = new Map<string, ConversationMember>()
  for (const member of view.members) {
    if (!memberByProject.has(member.projectId)) memberByProject.set(member.projectId, member)
    if (!memberByCode.has(member.projectCode)) memberByCode.set(member.projectCode, member)
  }
  const seeds: StepSeed[] = planSteps.map((step, index) => {
    const member = memberByProject.get(step.projectId) ?? memberByCode.get(step.projectCode) ?? null
    const projectedAttemptId = asNonEmptyString(step.attemptId)
    const projectedAttempt = projectedAttemptId ? attemptsById.get(projectedAttemptId) : undefined
    const stepAttempts = [...(attemptsByStep.get(step.id) ?? [])]
    if (projectedAttempt && !stepAttempts.some((attempt) => attempt.id === projectedAttempt.id)) {
      stepAttempts.push(projectedAttempt)
    }
    const sortedStepAttempts = sortAttempts(stepAttempts)
    return {
      step,
      planIndex: index + 1,
      depends: parseStepDependencies(step),
      member,
      projectedAttemptId,
      attempts: sortedStepAttempts,
      latestAttempt: projectedAttempt ?? sortedStepAttempts[0] ?? null,
    }
  })
  const seedById = new Map(seeds.map((seed) => [seed.step.id, seed]))
  const knownStepIds = new Set(seedById.keys())
  const adjacency = new Map<string, string[]>()
  for (const seed of seeds) {
    adjacency.set(
      seed.step.id,
      seed.depends.ids.filter((id) => id !== seed.step.id && knownStepIds.has(id)),
    )
  }
  const cyclePaths = new Map<string, string[]>()
  for (const seed of seeds) {
    const path = findCyclePath(seed.step.id, adjacency, knownStepIds)
    if (path.length) cyclePaths.set(seed.step.id, path)
  }

  const evidenceCache = new Map<string, CollabEvidence>()
  const sortedItems = view.items.toSorted((left, right) => right.seq - left.seq)
  const latestChangeByProject: CollabModel['latestChangeByProject'] = {}
  for (const item of sortedItems) {
    if (item.kind !== 'change') continue
    const projectId = asNonEmptyString(item.payload.projectId)
    if (!projectId || latestChangeByProject[projectId]) continue
    latestChangeByProject[projectId] = {
      commit: asNonEmptyString(item.payload.commit),
      baseCommit: asNonEmptyString(item.payload.baseCommit),
      patchHash: asNonEmptyString(item.payload.patchHash),
    }
  }
  const evidenceFor = (item: WorkConversationItem): CollabEvidence => {
    const cached = evidenceCache.get(item.id)
    if (cached) return cached
    const evidence = toEvidence(item)
    evidenceCache.set(item.id, evidence)
    return evidence
  }

  const stepNodes: CollabStepNode[] = seeds.map((seed) => {
    const dependencies: CollabDependency[] = []
    const issues: CollabBlocker[] = []
    if (seed.depends.invalid) {
      issues.push({
        code: 'invalid_dependency',
        sourceId: null,
        sourceTitle: null,
        sourceState: null,
        cyclePath: [],
        cycleTitles: [],
      })
    }
    for (const depId of seed.depends.ids) {
      if (depId === seed.step.id) {
        issues.push({
          code: 'self_reference',
          sourceId: depId,
          sourceTitle: seed.step.title,
          sourceState: seed.step.state,
          cyclePath: [depId, depId],
          cycleTitles: [seed.step.title, seed.step.title],
        })
        continue
      }
      const upstream = seedById.get(depId)
      if (!upstream) {
        issues.push({
          code: 'unknown_step',
          sourceId: depId,
          sourceTitle: null,
          sourceState: null,
          cyclePath: [],
          cycleTitles: [],
        })
        continue
      }
      const upstreamDone = isStepDoneState(upstream.step.state)
      dependencies.push({
        stepId: upstream.step.id,
        nodeId: stepNodeId(upstream.step.id),
        title: upstream.step.title,
        projectCode: upstream.step.projectCode,
        state: upstream.step.state,
        done: upstreamDone,
      })
      if (!upstreamDone) {
        issues.push({
          code: 'upstream_incomplete',
          sourceId: upstream.step.id,
          sourceTitle: upstream.step.title,
          sourceState: upstream.step.state,
          cyclePath: [],
          cycleTitles: [],
        })
      }
    }
    const cyclePath = cyclePaths.get(seed.step.id) ?? []
    if (cyclePath.length) {
      issues.push({
        code: 'cycle',
        sourceId: cyclePath[1] ?? null,
        sourceTitle: null,
        sourceState: null,
        cyclePath,
        cycleTitles: cyclePath.map((id) => seedById.get(id)?.step.title ?? id),
      })
    }
    const done = isStepDoneState(seed.step.state)
    const dependencyIssues = uniqueBlockers(issues)
    const projectedBlockers = parseRecordedBlockers(seed, seedById)
    let blockers: CollabBlocker[] = []
    if (!done) {
      if (projectedBlockers.recorded) {
        blockers = [...projectedBlockers.blockers]
      } else {
        blockers = [...dependencyIssues]
        if (blockers.length === 0 && seed.step.state.trim().toLowerCase() === 'blocked') {
          blockers.push({
            code: 'recorded_blocked',
            sourceId: null,
            sourceTitle: null,
            sourceState: seed.step.state,
            cyclePath: [],
            cycleTitles: [],
            reason: null,
            resolveWhen: null,
            recorded: false,
          })
        }
      }
    }
    const status = normalizeStepStatus(seed.step.state, blockers)
    const rawAccess = (seed.step as WorkConversationPlanStep & { access?: unknown }).access
    const access = rawAccess === 'read' || rawAccess === 'write' ? rawAccess : null
    const accessRecorded = Object.prototype.hasOwnProperty.call(seed.step, 'access') && rawAccess !== undefined
    const rawAcceptance = (seed.step as WorkConversationPlanStep & { acceptance?: unknown }).acceptance
    const acceptance = Array.isArray(rawAcceptance)
      ? rawAcceptance.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : []
    const acceptanceRecorded = Object.prototype.hasOwnProperty.call(seed.step, 'acceptance') && Array.isArray(rawAcceptance)
    const rawAcceptanceState = (seed.step as WorkConversationPlanStep & { acceptanceState?: unknown }).acceptanceState
    const acceptanceState = asNonEmptyString(rawAcceptanceState)
    const acceptanceStateRecorded = Object.prototype.hasOwnProperty.call(seed.step, 'acceptanceState') && rawAcceptanceState !== undefined
    const attemptId = seed.projectedAttemptId ?? seed.latestAttempt?.id ?? null
    const attemptIds = new Set(seed.attempts.map((attempt) => attempt.id))
    if (attemptId) attemptIds.add(attemptId)
    const stepEvidence = sortedItems
      .filter((item) => {
        if (asNonEmptyString(item.payload.stepId) === seed.step.id) return true
        const itemAttemptId = attemptIdFromItem(item)
        return !!itemAttemptId && attemptIds.has(itemAttemptId)
      })
      .map(evidenceFor)
    return {
      kind: 'step',
      id: stepNodeId(seed.step.id),
      step: seed.step,
      planIndex: seed.planIndex,
      memberId: seed.member?.id ?? null,
      projectId: seed.step.projectId,
      projectCode: seed.step.projectCode,
      projectName: seed.member?.projectName ?? seed.step.projectCode,
      title: seed.step.title,
      description: seed.step.description,
      status,
      recordedState: seed.step.state,
      blocked: blockers.length > 0 || status === 'blocked',
      blockers,
      dependencyIssues,
      dependenciesRecorded: seed.depends.recorded,
      dependencyInvalid: seed.depends.invalid,
      dependsOn: seed.depends.ids,
      dependencies,
      access,
      accessRecorded,
      acceptance,
      acceptanceRecorded,
      acceptanceState,
      acceptanceStateRecorded,
      blockedByRecorded: projectedBlockers.recorded,
      attemptId,
      attemptMissing: !!seed.projectedAttemptId && !attemptsById.has(seed.projectedAttemptId),
      attempts: seed.attempts,
      latestAttempt: seed.latestAttempt,
      evidence: stepEvidence,
      latestActivity: latestActivityFrom(stepEvidence),
    }
  })
  const stepNodeById = new Map(stepNodes.map((node) => [node.id, node]))

  const edges: CollabEdge[] = []
  for (const seed of seeds) {
    for (const depId of seed.depends.ids) {
      const upstream = seedById.get(depId)
      if (!upstream || depId === seed.step.id) continue
      const upstreamDone = isStepDoneState(upstream.step.state)
      const downstreamDone = isStepDoneState(seed.step.state)
      edges.push({
        id: `dep:${depId}->${seed.step.id}`,
        fromStepId: depId,
        toStepId: seed.step.id,
        fromNodeId: stepNodeId(depId),
        toNodeId: stepNodeId(seed.step.id),
        fromTitle: upstream.step.title,
        toTitle: seed.step.title,
        upstreamDone,
        downstreamDone,
        blocked: !upstreamDone && !downstreamDone,
      })
    }
  }

  const memberNodes: CollabMemberNode[] = view.members.map((member) => {
    const memberAttempts = attemptsByMember.get(member.id) ?? []
    const latestAttempt = memberAttempts[0] ?? null
    const steps = stepNodes.filter((step) => step.memberId === member.id)
    const runningStep = steps.find((step) => step.status === 'running') ?? null
    const mappedStep = latestAttempt ? stepNodeById.get(stepNodeId(attemptStepId(latestAttempt) ?? '')) ?? null : null
    const currentStep = runningStep ?? (latestAttempt?.outcome === 'pending' && mappedStep?.memberId === member.id ? mappedStep : null)
    const attemptIds = new Set(memberAttempts.map((attempt) => attempt.id))
    const evidence = sortedItems
      .filter((item) => {
        if (item.authorRef === `member:${member.id}`) return true
        if (asNonEmptyString(item.payload.memberId) === member.id) return true
        const attemptId = attemptIdFromItem(item)
        return !!attemptId && attemptIds.has(attemptId)
      })
      .map(evidenceFor)
    return {
      kind: 'member',
      id: memberNodeId(member.id),
      member,
      projectId: member.projectId,
      projectCode: member.projectCode,
      projectName: member.projectName,
      title: member.displayName,
      subtitle: `${member.projectCode} · ${member.roleLabel}`,
      status: statusFromAttempt(latestAttempt),
      recordedState: latestAttempt?.outcome ?? 'idle',
      latestAttempt,
      attempts: memberAttempts,
      steps,
      currentStep,
      blockedSteps: steps.filter((step) => step.blocked).length,
      evidence,
      latestActivity: latestActivityFrom(evidence),
    }
  })

  const membersWithSteps = new Set(memberNodes.map((node) => node.member.id))
  const orphanSteps = stepNodes.filter((step) => !step.memberId || !membersWithSteps.has(step.memberId))
  const listGroups: CollabListGroup[] = memberNodes.map((member) => ({
    id: `group:${member.member.id}`,
    member,
    projectCode: member.projectCode,
    projectName: member.projectName,
    nodes: [member, ...member.steps],
  }))
  if (orphanSteps.length) {
    listGroups.push({
      id: 'group:unassigned',
      member: null,
      projectCode: null,
      projectName: null,
      nodes: orphanSteps,
    })
  }

  const nodes: CollabNode[] = [...memberNodes, ...stepNodes]
  const nodeById: Record<string, CollabNode> = {}
  for (const node of nodes) nodeById[node.id] = node
  const listNodeIds = listGroups.flatMap((group) => group.nodes.map((node) => node.id))
  const counts: CollabCounts = {
    members: memberNodes.length,
    steps: stepNodes.length,
    nodes: nodes.length,
    blocked: stepNodes.filter((step) => step.blocked).length,
    runningAttempts: view.activeAttemptIds.length,
    missingDependencies: stepNodes.filter((step) => !step.dependenciesRecorded || step.dependencyInvalid).length,
    recordedDependencies: stepNodes.filter((step) => step.dependenciesRecorded && !step.dependencyInvalid).length,
    unassignedSteps: orphanSteps.length,
    completedSteps: stepNodes.filter((step) => step.status === 'completed' || step.status === 'passed').length,
    failedSteps: stepNodes.filter((step) => step.status === 'failed').length,
    edges: edges.length,
  }
  return {
    conversationId: view.conversation.id,
    team,
    members: view.members,
    plan: view.plan ?? null,
    coordinator: view.coordinator ?? null,
    items: view.items,
    latestChangeByProject,
    planVersion: view.plan?.version ?? null,
    planAuthorized: view.plan?.authorized === true,
    planState: view.plan?.state ?? null,
    nodes,
    memberNodes,
    stepNodes,
    nodeById,
    edges,
    listGroups,
    listNodeIds,
    counts,
  }
}

export function findCollabNode(model: CollabModel | null | undefined, nodeId: string | null | undefined): CollabNode | undefined {
  if (!model || !nodeId) return undefined
  return Object.prototype.hasOwnProperty.call(model.nodeById, nodeId) ? model.nodeById[nodeId] : undefined
}

export function moveListSelection(
  model: CollabModel | null | undefined,
  currentId: string | null | undefined,
  direction: 'up' | 'down' | 'home' | 'end',
): string | null {
  if (!model || model.listNodeIds.length === 0) return null
  const ids = model.listNodeIds
  if (direction === 'home') return ids[0]
  if (direction === 'end') return ids[ids.length - 1]
  const currentIndex = currentId ? ids.indexOf(currentId) : -1
  if (currentIndex < 0) return direction === 'down' ? ids[0] : ids[ids.length - 1]
  const nextIndex = Math.max(0, Math.min(ids.length - 1, currentIndex + (direction === 'down' ? 1 : -1)))
  return ids[nextIndex]
}

export function contextRefIdentity(ref: ContextRef): string {
  if (ref.nodeId) return `node:${ref.nodeId}`
  if (ref.stepId) return `step:${ref.stepId}`
  if (ref.attemptId) return `attempt:${ref.attemptId}`
  if (ref.contractId) return `contract:${ref.contractId}:${ref.contractRevision ?? ''}`
  if (ref.kind === 'diff-line') {
    return `diff:${ref.projectId ?? ''}:${ref.path ?? ''}:${ref.commit ?? ''}:${ref.startLine ?? ''}:${ref.endLine ?? ''}:${ref.patchHash ?? ''}`
  }
  if (ref.kind === 'file') return `file:${ref.projectId ?? ''}:${ref.path ?? ''}:${ref.commit ?? ''}`
  if (ref.kind === 'attachment') return `attachment:${ref.attachmentId ?? ''}`
  if (ref.kind === 'conversation' && ref.seq !== undefined) return `conversation:${ref.conversationId ?? ''}:${ref.seq}`
  return JSON.stringify(ref)
}

export function appendContextRefs(existing: ContextRef[], incoming: ContextRef[]): ContextRef[] {
  const result = [...existing]
  for (const ref of incoming) {
    const identity = contextRefIdentity(ref)
    const index = result.findIndex((entry) => contextRefIdentity(entry) === identity)
    if (index >= 0) result[index] = ref
    else result.push(ref)
  }
  return result.slice(-50)
}

export function removeContextRefAt(refs: ContextRef[], index: number): ContextRef[] {
  return refs.filter((_, current) => current !== index)
}

export function contextRefDisplayLabel(ref: ContextRef, locale: Locale): string {
  if (ref.label) return ref.label
  if (ref.nodeId) return ref.nodeId
  if (ref.stepId) return locale === 'en' ? `Step ${ref.stepId}` : `步骤 ${ref.stepId}`
  if (ref.path) return ref.startLine !== undefined ? `${ref.path}:${ref.startLine}` : ref.path
  if (ref.attachmentId) return locale === 'en' ? `Attachment ${ref.attachmentId}` : `附件 ${ref.attachmentId}`
  if (ref.seq !== undefined) return `#${ref.seq}`
  return ref.kind
}

function ownerMemberForStep(node: CollabStepNode, model: CollabModel): ConversationMember | null {
  return node.memberId ? model.memberNodes.find((entry) => entry.member.id === node.memberId)?.member ?? null : null
}

export function askTargetForNode(node: CollabNode, conversationId: string, model: CollabModel, locale: Locale): AskMemberTarget | null {
  const member = node.kind === 'member' ? node.member : ownerMemberForStep(node, model)
  const recipient: ConversationRecipient = member
    ? { mode: 'member', memberId: member.id }
    : { mode: 'coordinator' }
  const title = node.kind === 'member' ? `${node.projectCode} · ${node.member.displayName}` : node.title
  const seq = node.evidence[0]?.seq
  const attemptId = node.kind === 'step' ? (node.attemptId ?? node.latestAttempt?.id) : node.latestAttempt?.id
  const ref: ContextRef = {
    kind: 'record',
    projectId: node.projectId,
    conversationId,
    nodeId: node.id,
    ...(node.kind === 'step' ? { stepId: node.step.id } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    label: locale === 'en' ? `About: ${title}` : `关于：${title}`,
  }
  return { nodeId: node.id, recipient, refs: [ref] }
}

function recipientMatches(left: ConversationRecipient, right: ConversationRecipient): boolean {
  if (left.mode !== right.mode) return false
  return left.mode !== 'member' || left.memberId === (right as { memberId: string }).memberId
}

export function needsRecipientConfirm(draft: CollabDraft, target: AskMemberTarget): boolean {
  return draft.body.trim().length > 0 && !recipientMatches(draft.recipient, target.recipient)
}

export function applyMemberQuestion(draft: CollabDraft, target: AskMemberTarget): CollabDraft {
  return {
    ...draft,
    recipient: target.recipient,
    action: 'ask',
    contextRefs: appendContextRefs(draft.contextRefs, target.refs),
  }
}

export function askTargetLabel(target: AskMemberTarget, members: ConversationMember[], locale: Locale): string {
  if (target.recipient.mode === 'member') {
    const member = members.find((entry) => entry.id === (target.recipient as { memberId: string }).memberId)
    return member?.projectCode || member?.displayName || (target.recipient as { memberId: string }).memberId
  }
  return locale === 'en' ? 'Coordinator' : '协调员'
}

export function sanitizeContextRef(value: unknown): ContextRef | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !CONTEXT_KINDS.has(value.kind)) return null
  const ref: ContextRef = { kind: value.kind as ContextRef['kind'] }
  const target = ref as unknown as Record<string, unknown>
  const stringKeys = [
    'projectId',
    'path',
    'commit',
    'baseCommit',
    'patchHash',
    'attachmentId',
    'conversationId',
    'label',
    'nodeId',
    'stepId',
    'attemptId',
    'contractId',
  ] as const
  for (const key of stringKeys) {
    if (typeof value[key] === 'string' && value[key].trim()) {
      target[key] = value[key].trim()
    }
  }
  for (const key of ['startLine', 'endLine', 'seq', 'contractRevision'] as const) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) {
      target[key] = value[key]
    }
  }
  if (typeof value.stale === 'boolean') ref.stale = value.stale
  return ref
}

export function isDefaultCollabDraft(draft: CollabDraft): boolean {
  return !draft.body &&
    draft.recipient.mode === 'auto' &&
    draft.action === 'ask' &&
    draft.timing === 'auto' &&
    draft.contextRefs.length === 0 &&
    draft.attachmentIds.length === 0
}

export function parseCollabDraft(raw: string | null | undefined, members: ConversationMember[]): CollabDraftLoad {
  const fresh = emptyCollabDraft()
  if (!raw) return { draft: fresh, warnings: [] }
  let parsed: unknown
  if (raw.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { draft: { ...fresh, body: raw }, warnings: [] }
    }
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    return { draft: { ...fresh, body: raw }, warnings: [] }
  }
  const warnings: CollabDraftWarning[] = []
  const draft: CollabDraft = {
    ...fresh,
    body: typeof parsed.body === 'string' ? parsed.body : '',
    action: typeof parsed.action === 'string' && REQUESTED_ACTIONS.includes(parsed.action as RequestedActionChoice)
      ? parsed.action as RequestedActionChoice
      : 'ask',
    timing: typeof parsed.timing === 'string' && REQUESTED_TIMINGS.includes(parsed.timing as ComposerTimingChoice)
      ? parsed.timing as ComposerTimingChoice
      : 'auto',
  }
  if (isRecord(parsed.recipient)) {
    const mode = parsed.recipient.mode
    if (mode === 'auto' || mode === 'coordinator') {
      draft.recipient = { mode }
    } else if (mode === 'member' && typeof parsed.recipient.memberId === 'string' && parsed.recipient.memberId) {
      const memberId = parsed.recipient.memberId
      if (members.length === 0 || members.some((member) => member.id === memberId)) {
        draft.recipient = { mode: 'member', memberId }
      } else {
        warnings.push('recipient_reset')
      }
    } else if (parsed.recipient.mode !== undefined) {
      warnings.push('recipient_reset')
    }
  } else if (parsed.recipient !== undefined) {
    warnings.push('recipient_reset')
  }
  if (Array.isArray(parsed.contextRefs)) {
    const refs: ContextRef[] = []
    let dropped = false
    for (const entry of parsed.contextRefs) {
      const clean = sanitizeContextRef(entry)
      if (clean) refs.push(clean)
      else dropped = true
    }
    draft.contextRefs = refs.slice(0, 50)
    if (dropped) warnings.push('invalid_context_refs_dropped')
  } else if (parsed.contextRefs !== undefined) {
    warnings.push('invalid_context_refs_dropped')
  }
  if (Array.isArray(parsed.attachmentIds)) {
    const ids: string[] = []
    let dropped = false
    for (const entry of parsed.attachmentIds) {
      if (typeof entry !== 'string') {
        dropped = true
        continue
      }
      const id = entry.trim()
      if (!id || id.length > 128 || ids.includes(id)) {
        if (!id || id.length > 128) dropped = true
        continue
      }
      if (ids.length >= 50) {
        dropped = true
        continue
      }
      ids.push(id)
    }
    draft.attachmentIds = ids
    if (dropped) warnings.push('invalid_attachment_ids_dropped')
  } else if (parsed.attachmentIds !== undefined) {
    warnings.push('invalid_attachment_ids_dropped')
  }
  return { draft, warnings }
}

export function serializeCollabDraft(draft: CollabDraft): string | null {
  if (isDefaultCollabDraft(draft)) return null
  return JSON.stringify({
    version: 1,
    body: draft.body,
    recipient: draft.recipient,
    action: draft.action,
    timing: draft.timing,
    contextRefs: draft.contextRefs,
    attachmentIds: draft.attachmentIds,
  })
}

export function draftStorageKey(conversationId?: string): string {
  return `relay.v5.draft.${conversationId ?? 'home'}`
}

export function readCollabDraft(storage: CollabStorage, conversationId: string, members: ConversationMember[]): CollabDraftLoad {
  try {
    return parseCollabDraft(storage.getItem(draftStorageKey(conversationId)), members)
  } catch {
    return { draft: emptyCollabDraft(), warnings: [] }
  }
}

export function writeCollabDraft(storage: CollabStorage, conversationId: string, draft: CollabDraft): void {
  try {
    const serialized = serializeCollabDraft(draft)
    if (serialized === null) storage.removeItem(draftStorageKey(conversationId))
    else storage.setItem(draftStorageKey(conversationId), serialized)
  } catch {
    // Draft persistence is best-effort; the composer still keeps state.
  }
}

export function revalidateDraftRefs(draft: CollabDraft, model: CollabModel): CollabDraftLoad {
  const projectIds = new Set([
    ...model.members.map((member) => member.projectId),
    ...model.stepNodes.map((step) => step.projectId),
  ])
  let newlyStale = false
  const contextRefs = draft.contextRefs.map((ref) => {
    let stale = ref.stale === true
    if (ref.projectId && !projectIds.has(ref.projectId)) stale = true
    if (ref.nodeId && !findCollabNode(model, ref.nodeId)) stale = true
    if (ref.stepId && !findCollabNode(model, stepNodeId(ref.stepId))) stale = true
    if (ref.kind === 'diff-line') {
      const latestChange = ref.projectId ? model.latestChangeByProject[ref.projectId] : undefined
      const current = !!latestChange &&
        latestChange.commit === ref.commit &&
        (!ref.patchHash || latestChange.patchHash === ref.patchHash)
      if (!current) stale = true
    }
    if (stale && !ref.stale) newlyStale = true
    return stale === ref.stale ? ref : { ...ref, stale }
  })
  return {
    draft: { ...draft, contextRefs },
    warnings: newlyStale ? ['stale_context_refs'] : [],
  }
}

export function revalidateDraftAttachments(
  draft: CollabDraft,
  attachments: AttachmentRecord[],
): CollabDraftLoad {
  if (!draft.attachmentIds.length) return { draft, warnings: [] }
  const available = new Map(attachments.map((attachment) => [attachment.id, attachment]))
  const attachmentIds = draft.attachmentIds.filter((id) => {
    const attachment = available.get(id)
    return !!attachment && attachment.state !== 'deleted' && attachment.state !== 'failed'
  })
  const dropped = attachmentIds.length !== draft.attachmentIds.length
  return {
    draft: dropped ? { ...draft, attachmentIds } : draft,
    warnings: dropped ? ['stale_attachment_ids'] : [],
  }
}

export type DiffLineKind = 'file' | 'hunk' | 'context' | 'add' | 'del' | 'meta'

export interface ParsedDiffLine {
  kind: DiffLineKind
  text: string
  path: string | null
  oldLine: number | null
  newLine: number | null
  lineNumber: number | null
}

function stripDiffPath(raw: string): string | null {
  const value = raw.trim().replace(/\t.*$/, '')
  if (!value || value === '/dev/null') return null
  if (value.startsWith('a/') || value.startsWith('b/')) return value.slice(2)
  return value
}

export function parseUnifiedDiff(patch: string): ParsedDiffLine[] {
  const source = patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawLines = source.split('\n')
  if (rawLines.at(-1) === '') rawLines.pop()
  const result: ParsedDiffLine[] = []
  let currentPath: string | null = null
  let emittedPath: string | null = null
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  const emitFile = (path: string | null) => {
    if (!path || emittedPath === path) return
    currentPath = path
    emittedPath = path
    result.push({ kind: 'file', text: path, path, oldLine: null, newLine: null, lineNumber: null })
  }
  for (const raw of rawLines) {
    if (raw.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw)
      const path = match ? match[2]! : null
      inHunk = false
      emittedPath = null
      emitFile(path)
      continue
    }
    if (raw.startsWith('--- ')) {
      const path = stripDiffPath(raw.slice(4))
      if (path) currentPath = path
      inHunk = false
      continue
    }
    if (raw.startsWith('+++ ')) {
      const path = stripDiffPath(raw.slice(4))
      if (path) {
        currentPath = path
        emitFile(path)
      }
      inHunk = false
      continue
    }
    if (raw.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      if (!match) {
        result.push({ kind: 'meta', text: raw, path: currentPath, oldLine: null, newLine: null, lineNumber: null })
        continue
      }
      oldLine = Number(match[1])
      newLine = Number(match[2])
      inHunk = true
      result.push({
        kind: 'hunk',
        text: raw,
        path: currentPath,
        oldLine,
        newLine,
        lineNumber: newLine > 0 ? newLine : oldLine > 0 ? oldLine : null,
      })
      continue
    }
    if (!inHunk) {
      if (raw && !raw.startsWith('index ') && !raw.startsWith('new file mode ') && !raw.startsWith('deleted file mode ') &&
        !raw.startsWith('similarity index ') && !raw.startsWith('rename from ') && !raw.startsWith('rename to ') &&
        !raw.startsWith('old mode ') && !raw.startsWith('new mode ')) {
        result.push({ kind: 'meta', text: raw, path: currentPath, oldLine: null, newLine: null, lineNumber: null })
      }
      continue
    }
    if (raw.startsWith('\\')) {
      result.push({ kind: 'meta', text: raw, path: currentPath, oldLine: null, newLine: null, lineNumber: null })
      continue
    }
    const prefix = raw[0]
    const text = raw.slice(1)
    if (prefix === '+') {
      result.push({
        kind: 'add',
        text,
        path: currentPath,
        oldLine: null,
        newLine,
        lineNumber: newLine > 0 ? newLine : null,
      })
      newLine += 1
    } else if (prefix === '-') {
      result.push({
        kind: 'del',
        text,
        path: currentPath,
        oldLine,
        newLine: null,
        lineNumber: oldLine > 0 ? oldLine : null,
      })
      oldLine += 1
    } else if (prefix === ' ' || raw === '') {
      result.push({
        kind: 'context',
        text,
        path: currentPath,
        oldLine,
        newLine,
        lineNumber: newLine > 0 ? newLine : oldLine > 0 ? oldLine : null,
      })
      oldLine += 1
      newLine += 1
    } else {
      result.push({
        kind: 'meta',
        text: raw,
        path: currentPath,
        oldLine: null,
        newLine: null,
        lineNumber: null,
      })
    }
  }
  return result
}

export function collabViewStorageKey(conversationId: string): string {
  return `relay.v5.collab.${conversationId}`
}

export function readStoredCollabView(storage: CollabStorage, conversationId: string): CollabStoredView | null {
  try {
    const raw = storage.getItem(collabViewStorageKey(conversationId))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    const lens = typeof parsed.lens === 'string' && COLLAB_LENSES.includes(parsed.lens as CollabLens)
      ? parsed.lens as CollabLens
      : 'star'
    const nodeId = typeof parsed.nodeId === 'string' && parsed.nodeId.trim() && parsed.nodeId.length <= 128
      ? parsed.nodeId.trim()
      : null
    return { lens, nodeId }
  } catch {
    return null
  }
}

export function writeStoredCollabView(storage: CollabStorage, conversationId: string, view: CollabStoredView): void {
  try {
    storage.setItem(collabViewStorageKey(conversationId), JSON.stringify({
      lens: COLLAB_LENSES.includes(view.lens) ? view.lens : 'star',
      ...(view.nodeId ? { nodeId: view.nodeId } : {}),
    }))
  } catch {
    // View persistence is best-effort; the route still carries the active lens.
  }
}

function conversationIdFromHash(hash: string): string | null {
  if (!hash.startsWith('#/conversations/')) return null
  const rawPath = hash.slice(2).split('?')[0] ?? ''
  const encoded = rawPath.slice('conversations/'.length)
  if (!encoded || encoded.includes('/')) return null
  try {
    const decoded = decodeURIComponent(encoded)
    return decoded && decoded.length <= 128 ? decoded : null
  } catch {
    return null
  }
}

function singleQueryValue(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key)
  return values.length === 1 ? values[0] ?? null : null
}

export function defaultCollabRoute(): CollabRouteState {
  return {
    surface: 'conversation',
    lens: 'star',
    nodeId: null,
    nodeInvalid: false,
    replayCursor: null,
    legacyView: null,
  }
}

export function parseCollabRoute(
  hash: string,
  expectedConversationId?: string,
  stored: CollabStoredView | null = null,
): CollabRouteState {
  if (!hash.startsWith('#/conversations/')) return defaultCollabRoute()
  const hashConversationId = conversationIdFromHash(hash)
  if (!hashConversationId) return defaultCollabRoute()
  if (expectedConversationId && hashConversationId !== expectedConversationId) return defaultCollabRoute()
  const queryIndex = hash.indexOf('?')
  const params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : '')
  const legacyRaw = singleQueryValue(params, 'view')
  const legacyView = legacyRaw === 'team' || legacyRaw === 'delivery' || legacyRaw === 'activity' ? legacyRaw : null
  const surfaceRaw = singleQueryValue(params, 'surface')
  const surface: CollabSurface = surfaceRaw === 'collaboration' || surfaceRaw === 'conversation'
    ? surfaceRaw
    : legacyView
      ? 'collaboration'
      : 'conversation'
  const explicitLensRaw = singleQueryValue(params, 'lens')
  const explicitLens = explicitLensRaw && COLLAB_LENSES.includes(explicitLensRaw as CollabLens)
    ? explicitLensRaw as CollabLens
    : null
  const legacyLens: CollabLens | null = legacyView === 'delivery'
    ? 'list'
    : legacyView === 'activity'
      ? 'swarm'
      : legacyView === 'team'
        ? 'star'
        : null
  const lens = explicitLens ?? legacyLens ?? stored?.lens ?? 'star'
  let nodeId = stored?.nodeId ?? null
  let nodeInvalid = false
  if (params.has('node')) {
    const rawNode = singleQueryValue(params, 'node')?.trim() ?? ''
    if (rawNode && rawNode.length <= 128) nodeId = rawNode
    else {
      nodeId = null
      nodeInvalid = true
    }
  }
  const rawAt = singleQueryValue(params, 'at')?.trim() ?? ''
  const replayCursor = rawAt && rawAt.length <= 128 ? rawAt : null
  return {
    surface,
    lens,
    nodeId,
    nodeInvalid,
    replayCursor,
    legacyView,
  }
}

export function collabHash(
  conversationId: string,
  state: Pick<CollabUiState, 'surface' | 'lens' | 'nodeId'> & { replayCursor?: string | null },
): string {
  const base = `#/conversations/${encodeURIComponent(conversationId)}`
  if (state.surface !== 'collaboration') {
    return state.replayCursor ? `${base}?at=${encodeURIComponent(state.replayCursor)}` : base
  }
  const params = new URLSearchParams()
  params.set('surface', 'collaboration')
  params.set('lens', COLLAB_LENSES.includes(state.lens) ? state.lens : 'star')
  if (state.nodeId && state.nodeId.length <= 128) params.set('node', state.nodeId)
  if (state.replayCursor) params.set('at', state.replayCursor)
  return `${base}?${params.toString()}`
}

export function collaborationActivitySummary(
  model: CollabModel,
  view: ConversationProjection,
  locale: Locale,
): string {
  const active = view.activeAttemptIds.length
  if (active > 0) {
    return locale === 'en'
      ? `${active} running · ${model.counts.blocked} blocked · ${model.counts.steps} steps`
      : `${active} 路执行中 · ${model.counts.blocked} 个阻塞 · ${model.counts.steps} 步`
  }
  if (model.counts.steps === 0) {
    if (model.coordinator) {
      const phase =
        locale === 'en' ? model.coordinator.phaseLabelEn : model.coordinator.phaseLabel
      const selected = model.coordinator.selected.length
      return locale === 'en'
        ? `${phase} · ${selected} repositories selected · no plan steps yet`
        : `${phase} · 已选 ${selected} 个仓库 · 尚无计划步骤`
    }
    return locale === 'en' ? 'No plan steps yet' : '尚无计划步骤'
  }
  return locale === 'en'
    ? `No active attempt · ${model.counts.blocked} blocked · ${model.counts.steps} steps`
    : `当前无在途尝试 · ${model.counts.blocked} 个阻塞 · ${model.counts.steps} 步`
}
