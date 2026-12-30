/* Operator API client for Collab runs / tasks / messages / dispatches / gates
 * (SPEC §6.3). All mutating calls send an Idempotency-Key via apiWrite. */

import type { CollabAssistance } from '../../../../backend/src/types/collab-assistance'
import {
  apiRequest,
  apiWrite,
  asRecord,
  listFrom,
  nullableStr,
  numOrNull,
  qs,
  str,
  unwrapEntity,
} from '../apiCore'
import { normalizeAgentSession, type AgentSession } from '../agents/agentModel'
import {
  normalizeCollabDispatch,
  normalizeCollabGate,
  normalizeCollabMessage,
  normalizeCollabMessageList,
  normalizeCollabParticipant,
  normalizeCollabRun,
  normalizeCollabRunList,
  normalizeCollabTask,
  normalizeCollabWorker,
  normalizeRunDetail,
  type CollabDispatch,
  type CollabGate,
  type CollabMessage,
  type CollabMessageList,
  type CollabParticipant,
  type CollabRun,
  type CollabRunDetail,
  type CollabRunList,
  type CollabTask,
  type CollabWorker,
} from './collabModel'

export interface CollabCoordinatorInput {
  agentId: string
  mode?: 'chat' | 'terminal'
  model?: string
  effort?: 'low' | 'medium' | 'high' | ''
  worktreeMode?: 'new' | 'reuse' | 'dedicated'
  profileId?: string
  title?: string
  prompt?: string
}

export interface CreateCollabRunInput {
  spaceId: string
  title: string
  goal?: string
  policy?: Record<string, unknown>
  coordinatorSessionId?: string
  coordinator?: CollabCoordinatorInput
  startCoordinator?: boolean
}

export interface CollabRunCreateResult {
  run: CollabRun
  coordinatorSession: AgentSession | null
}

export interface CollabTaskInput {
  title: string
  description?: string
  parentTaskId?: string
  priority?: number
  labels?: string[]
  assigneeSessionId?: string
}

export interface CollabTaskPatch {
  expectedVersion?: number
  title?: string
  description?: string
  state?: string
  priority?: number
  labels?: string[]
  assigneeSessionId?: string | null
}

export interface CollabMessageTarget {
  kind: 'session' | 'coordinator' | 'broadcast'
  sessionId?: string
}

export interface SendCollabMessageInput {
  kind: string
  to: CollabMessageTarget
  body: string
  taskId?: string
  replyTo?: string
  refs?: unknown[]
  clientId?: string
  deliver?: boolean
}

export interface CollabSendResult {
  message: CollabMessage
  delivery: Record<string, unknown> | null
}

export interface CollabSpawnInput {
  agentId: string
  mode?: 'chat' | 'terminal'
  model?: string
  effort?: 'low' | 'medium' | 'high' | ''
  profileId?: string
  projectId?: string
  worktreeMode?: 'dedicated' | 'new' | 'reuse'
  title?: string
}

export interface CreateCollabDispatchInput {
  taskId?: string
  mode: 'session' | 'spawn'
  recipientSessionId?: string
  recommendationId?: string
  spawn?: CollabSpawnInput
  prompt?: string
  autoSettle?: boolean
}

export type CollabDispatchAction = 'stop' | 'abandon' | 'release' | 'keep_open' | 'retry'

export interface CollabDispatchActionResult {
  dispatch: CollabDispatch | null
  session: AgentSession | null
  released: boolean
}

export interface CollabWorkerReadItem {
  seq: number
  kind: string
  role: string
  summary: string
  createdAt: string
}

export interface CollabWorkerReadResult {
  sessionId: string
  items: CollabWorkerReadItem[]
  nextAfter: number
  hasMore: boolean
}

export interface CollabGateInput {
  title: string
  description?: string
  taskId?: string
  options?: unknown[]
}

export async function listCollabRuns(
  query: { spaceId?: string; state?: string; cursor?: string; limit?: number } = {},
): Promise<CollabRunList> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs${qs({
      spaceId: query.spaceId,
      state: query.state,
      cursor: query.cursor,
      limit: query.limit,
    })}`,
  )
  return normalizeCollabRunList(data)
}

export async function createCollabRun(
  input: CreateCollabRunInput,
): Promise<CollabRunCreateResult> {
  const body: Record<string, unknown> = {
    spaceId: input.spaceId,
    title: input.title,
  }
  if (input.goal?.trim()) body.goal = input.goal.trim()
  if (input.policy && Object.keys(input.policy).length > 0) body.policy = input.policy
  if (input.coordinatorSessionId?.trim()) {
    body.coordinatorSessionId = input.coordinatorSessionId.trim()
  }
  if (input.startCoordinator) body.startCoordinator = true
  if (input.coordinator) {
    const coordinator: Record<string, unknown> = { agentId: input.coordinator.agentId }
    if (input.coordinator.mode) coordinator.mode = input.coordinator.mode
    if (input.coordinator.model?.trim()) coordinator.model = input.coordinator.model.trim()
    if (input.coordinator.effort) coordinator.effort = input.coordinator.effort
    if (input.coordinator.worktreeMode) coordinator.worktreeMode = input.coordinator.worktreeMode
    if (input.coordinator.profileId?.trim()) coordinator.profileId = input.coordinator.profileId.trim()
    if (input.coordinator.title?.trim()) coordinator.title = input.coordinator.title.trim()
    if (input.coordinator.prompt?.trim()) coordinator.prompt = input.coordinator.prompt.trim()
    body.coordinator = coordinator
  }
  const data = await apiWrite<unknown>('POST', '/studio/collab/runs', body)
  const rec = asRecord(data)
  const run = normalizeCollabRun(rec.run ?? data)
  const coordRaw = rec.coordinatorSession ?? rec.coordinator_session
  return {
    run,
    coordinatorSession: coordRaw ? normalizeAgentSession(coordRaw) : null,
  }
}

export async function getCollabRun(runId: string): Promise<CollabRunDetail> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs/${encodeURIComponent(runId)}`,
  )
  return normalizeRunDetail(unwrapEntity(data, 'detail'))
}

export function getCollabAssistance(runId: string, signal: AbortSignal) {
  return apiRequest<CollabAssistance>(
    `/studio/collab/runs/${encodeURIComponent(runId)}/system-one`,
    { signal },
  )
}

export function requestCollabAssessment(runId: string, taskId: string, action: 'match' | 'review') {
  return apiWrite<CollabAssistance>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/system-one/${action}`,
    { taskId },
  )
}

export interface UpdateCollabRunPatch {
  expectedVersion?: number
  title?: string
  goal?: string
  state?: string
  policy?: Record<string, unknown>
}

export async function updateCollabRun(
  runId: string,
  patch: UpdateCollabRunPatch,
): Promise<CollabRun> {
  const body: Record<string, unknown> = {}
  if (patch.expectedVersion != null) body.expectedVersion = patch.expectedVersion
  if (patch.title !== undefined) body.title = patch.title
  if (patch.goal !== undefined) body.goal = patch.goal
  if (patch.state !== undefined) body.state = patch.state
  if (patch.policy !== undefined) body.policy = patch.policy
  const data = await apiWrite<unknown>(
    'PATCH',
    `/studio/collab/runs/${encodeURIComponent(runId)}`,
    body,
  )
  return normalizeCollabRun(unwrapEntity(data, 'run'))
}

export async function resetCollabRun(runId: string): Promise<{
  run: CollabRun | null
  canceledTasks: number
  canceledDispatches: number
}> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/reset`,
    { confirm: true },
  )
  const rec = asRecord(data)
  return {
    run: rec.run ? normalizeCollabRun(rec.run) : null,
    canceledTasks: numOrNull(rec.canceledTasks ?? rec.canceled_tasks) ?? 0,
    canceledDispatches: numOrNull(rec.canceledDispatches ?? rec.canceled_dispatches) ?? 0,
  }
}

export async function listCollabParticipants(runId: string): Promise<CollabParticipant[]> {
  const detail = await getCollabRun(runId)
  return detail.participants
}

export async function addCollabParticipant(
  runId: string,
  input: { sessionId: string; role: 'coordinator' | 'worker' | 'observer' },
): Promise<{ participant: CollabParticipant | null; run: CollabRun | null }> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/participants`,
    { sessionId: input.sessionId, role: input.role },
  )
  const rec = asRecord(data)
  return {
    participant: rec.participant ? normalizeCollabParticipant(rec.participant) : null,
    run: rec.run ? normalizeCollabRun(rec.run) : null,
  }
}

export async function removeCollabParticipant(
  runId: string,
  sessionId: string,
): Promise<{ removed: boolean; sessionId: string }> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/collab/runs/${encodeURIComponent(runId)}/participants/${encodeURIComponent(sessionId)}`,
  )
  const rec = asRecord(data)
  return { removed: rec.removed !== false, sessionId: str(rec.sessionId, sessionId) }
}

export async function listCollabMessages(
  runId: string,
  query: { after?: string | number; to?: string; kind?: string; limit?: number } = {},
): Promise<CollabMessageList> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs/${encodeURIComponent(runId)}/messages${qs({
      after: query.after,
      to: query.to,
      kind: query.kind,
      limit: query.limit,
    })}`,
  )
  return normalizeCollabMessageList(data)
}

export async function sendCollabMessage(
  runId: string,
  input: SendCollabMessageInput,
): Promise<CollabSendResult> {
  const target: Record<string, unknown> = { kind: input.to.kind }
  if (input.to.kind === 'session' && input.to.sessionId) {
    target.sessionId = input.to.sessionId
  }
  const body: Record<string, unknown> = {
    kind: input.kind,
    to: target,
    body: input.body,
  }
  if (input.taskId) body.taskId = input.taskId
  if (input.replyTo) body.replyTo = input.replyTo
  if (input.refs && input.refs.length > 0) body.refs = input.refs
  if (input.clientId) body.clientId = input.clientId
  if (typeof input.deliver === 'boolean') body.deliver = input.deliver
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/messages`,
    body,
  )
  const rec = asRecord(data)
  return {
    message: normalizeCollabMessage(rec.message ?? data),
    delivery: asRecord(rec.delivery) as Record<string, unknown> | null,
  }
}

export async function listCollabTasks(
  runId: string,
  query: { state?: string; assignee?: string } = {},
): Promise<CollabTask[]> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs/${encodeURIComponent(runId)}/tasks${qs({
      state: query.state,
      assignee: query.assignee,
    })}`,
  )
  return listFrom<unknown>(data).map(normalizeCollabTask)
}

export async function createCollabTask(
  runId: string,
  input: CollabTaskInput,
): Promise<CollabTask> {
  const body: Record<string, unknown> = {
    runId,
    title: input.title,
  }
  if (input.description?.trim()) body.description = input.description.trim()
  if (input.parentTaskId) body.parentTaskId = input.parentTaskId
  if (typeof input.priority === 'number') body.priority = input.priority
  if (input.labels && input.labels.length > 0) body.labels = input.labels
  if (input.assigneeSessionId) body.assigneeSessionId = input.assigneeSessionId
  const data = await apiWrite<unknown>('POST', '/studio/collab/tasks', body)
  return normalizeCollabTask(unwrapEntity(data, 'task'))
}

export async function updateCollabTask(
  taskId: string,
  patch: CollabTaskPatch,
): Promise<CollabTask> {
  const body: Record<string, unknown> = {}
  if (patch.expectedVersion != null) body.expectedVersion = patch.expectedVersion
  if (patch.title !== undefined) body.title = patch.title
  if (patch.description !== undefined) body.description = patch.description
  if (patch.state !== undefined) body.state = patch.state
  if (patch.priority !== undefined) body.priority = patch.priority
  if (patch.labels !== undefined) body.labels = patch.labels
  if (patch.assigneeSessionId !== undefined) {
    body.assigneeSessionId = patch.assigneeSessionId
  }
  const data = await apiWrite<unknown>(
    'PATCH',
    `/studio/collab/tasks/${encodeURIComponent(taskId)}`,
    body,
  )
  return normalizeCollabTask(unwrapEntity(data, 'task'))
}

export async function deleteCollabTask(
  taskId: string,
  options: { force?: boolean; expectedVersion?: number } = {},
): Promise<{ deleted: boolean; taskId: string }> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/collab/tasks/${encodeURIComponent(taskId)}${qs({
      force: options.force ? '1' : undefined,
      expectedVersion: options.expectedVersion,
    })}`,
  )
  const rec = asRecord(data)
  return { deleted: rec.deleted !== false, taskId: str(rec.taskId, taskId) }
}

export async function listCollabDispatches(runId: string): Promise<CollabDispatch[]> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs/${encodeURIComponent(runId)}/dispatches`,
  )
  return listFrom<unknown>(data).map(normalizeCollabDispatch)
}

export async function createCollabDispatch(
  runId: string,
  input: CreateCollabDispatchInput,
): Promise<{ dispatch: CollabDispatch; session: AgentSession | null }> {
  const body: Record<string, unknown> = { mode: input.mode }
  if (input.taskId) body.taskId = input.taskId
  if (input.mode === 'session' && input.recipientSessionId) {
    body.recipientSessionId = input.recipientSessionId
    if (input.taskId && input.recommendationId) body.recommendationId = input.recommendationId
  }
  if (input.mode === 'spawn' && input.spawn) {
    const spawn: Record<string, unknown> = { agentId: input.spawn.agentId }
    if (input.spawn.mode) spawn.mode = input.spawn.mode
    if (input.spawn.model?.trim()) spawn.model = input.spawn.model.trim()
    if (input.spawn.effort) spawn.effort = input.spawn.effort
    if (input.spawn.profileId?.trim()) spawn.profileId = input.spawn.profileId.trim()
    if (input.spawn.projectId?.trim()) spawn.projectId = input.spawn.projectId.trim()
    if (input.spawn.worktreeMode) spawn.worktreeMode = input.spawn.worktreeMode
    if (input.spawn.title?.trim()) spawn.title = input.spawn.title.trim()
    body.spawn = spawn
  }
  if (input.prompt?.trim()) body.prompt = input.prompt.trim()
  if (typeof input.autoSettle === 'boolean') body.autoSettle = input.autoSettle
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/dispatches`,
    body,
  )
  const rec = asRecord(data)
  const sessionRaw = rec.session ?? rec.workerSession
  return {
    dispatch: normalizeCollabDispatch(rec.dispatch ?? data),
    session: sessionRaw ? normalizeAgentSession(sessionRaw) : null,
  }
}

export async function collabDispatchAction(
  dispatchId: string,
  input: { action: CollabDispatchAction; fenceEpoch?: number },
): Promise<CollabDispatchActionResult> {
  const body: Record<string, unknown> = { action: input.action }
  if (input.fenceEpoch != null) body.fenceEpoch = input.fenceEpoch
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/dispatches/${encodeURIComponent(dispatchId)}/actions`,
    body,
  )
  const rec = asRecord(data)
  const sessionRaw = rec.session
  return {
    dispatch: rec.dispatch ? normalizeCollabDispatch(rec.dispatch) : null,
    session: sessionRaw ? normalizeAgentSession(sessionRaw) : null,
    released: rec.released === true || rec.released === 1,
  }
}

export async function listCollabWorkers(runId?: string): Promise<CollabWorker[]> {
  const data = await apiRequest<unknown>(`/studio/collab/workers${qs({ runId })}`)
  return listFrom<unknown>(data).map(normalizeCollabWorker)
}

export async function readCollabWorker(
  sessionId: string,
  query: { after?: number; limit?: number } = {},
): Promise<CollabWorkerReadResult> {
  const data = await apiRequest<unknown>(
    `/studio/collab/workers/${encodeURIComponent(sessionId)}/read${qs({
      after: query.after,
      limit: query.limit,
    })}`,
  )
  const rec = asRecord(data)
  const items = listFrom<unknown>(data).map((raw) => {
    const item = asRecord(raw)
    return {
      seq: numOrNull(item.seq ?? item.id) ?? 0,
      kind: str(item.kind, 'event'),
      role: str(item.role, 'system'),
      summary: str(item.summary ?? item.text ?? item.body ?? item.message),
      createdAt: str(item.createdAt ?? item.created_at),
    }
  })
  const maxSeq = items.reduce((max, item) => Math.max(max, item.seq), 0)
  return {
    sessionId: str(rec.sessionId ?? rec.session_id, sessionId),
    items,
    nextAfter: numOrNull(rec.nextAfter ?? rec.next_after) ?? maxSeq,
    hasMore: rec.hasMore === true || rec.has_more === true,
  }
}

export async function listCollabGates(
  runId: string,
  query: { state?: string } = {},
): Promise<CollabGate[]> {
  const data = await apiRequest<unknown>(
    `/studio/collab/runs/${encodeURIComponent(runId)}/gates${qs({ state: query.state })}`,
  )
  return listFrom<unknown>(data).map(normalizeCollabGate)
}

export async function createCollabGate(
  runId: string,
  input: CollabGateInput,
): Promise<CollabGate> {
  const body: Record<string, unknown> = { title: input.title }
  if (input.description?.trim()) body.description = input.description.trim()
  if (input.taskId) body.taskId = input.taskId
  if (input.options && input.options.length > 0) body.options = input.options
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/runs/${encodeURIComponent(runId)}/gates`,
    body,
  )
  return normalizeCollabGate(unwrapEntity(data, 'gate'))
}

export async function resolveCollabGate(
  gateId: string,
  input: { resolution: string; note?: string; expectedVersion?: number },
): Promise<CollabGate> {
  const body: Record<string, unknown> = { resolution: input.resolution }
  if (input.note?.trim()) body.note = input.note.trim()
  if (input.expectedVersion != null) body.expectedVersion = input.expectedVersion
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/collab/gates/${encodeURIComponent(gateId)}/resolve`,
    body,
  )
  return normalizeCollabGate(unwrapEntity(data, 'gate'))
}

export function nullableString(value: unknown): string | null {
  return nullableStr(value)
}
