/* Operator API client for Agent runtimes, profiles and sessions (SPEC §5.2). */

import {
  apiRequest,
  apiWrite,
  asArray,
  asRecord,
  listFrom,
  nullableStr,
  numOrNull,
  qs,
  str,
  unwrapEntity,
} from '../apiCore'
import {
  buildAgentSessionsQuery,
  normalizeAgentEventsResponse,
  normalizeAgentMessage,
  normalizeAgentProfile,
  normalizeAgentProfileList,
  normalizeAgentRuntimeList,
  normalizeAgentSession,
  normalizeAgentSessionList,
  normalizeAgentTerminalSnapshot,
  normalizeRuntimeModels,
  type AgentEventsResponse,
  type AgentMessage,
  type AgentProfile,
  type AgentRuntime,
  type AgentRuntimeModel,
  type AgentSession,
  type AgentSessionFilters,
  type AgentTerminalSnapshot,
} from './agentModel'

export interface AgentRuntimeListResponse {
  items: AgentRuntime[]
  refreshedAt: string | null
}

export interface AgentProfileInput {
  agentId: string
  label: string
  homeMode?: 'default' | 'isolated'
  homePath?: string
  envRefs?: string[]
  credentialRef?: string
  isDefault?: boolean
}

export interface AgentProfilePatch {
  label?: string
  homeMode?: 'default' | 'isolated'
  homePath?: string
  envRefs?: string[]
  credentialRef?: string
  isDefault?: boolean
}

export type AgentTiming = 'auto' | 'after_turn' | 'steer'

export interface CreateAgentSessionInput {
  spaceId?: string
  projectId?: string
  worktreePath?: string
  worktreeMode?: 'reuse' | 'new'
  branch?: string
  baseRef?: string
  conversationId?: string
  agentId: string
  profileId?: string
  mode: 'chat' | 'terminal'
  model?: string
  effort?: 'low' | 'medium' | 'high' | ''
  title?: string
  prompt?: string
  cols?: number
  rows?: number
  runId?: string
  role?: 'coordinator' | 'worker' | 'observer'
  dedicatedWorktree?: boolean
  taskId?: string
  dispatchId?: string
}

export type AgentSessionActionName =
  | 'interrupt'
  | 'stop'
  | 'resize'
  | 'restart'
  | 'close'
  | 'input'

export interface AgentSessionActionInput {
  action: AgentSessionActionName
  cols?: number
  rows?: number
  data?: string
}

export interface AgentSendResult {
  message: AgentMessage
  state: string
  sessionState: string
  idempotentReplay: boolean
}

export interface AgentActionResult {
  session: AgentSession | null
  action: string
  applied: boolean
}

export interface AgentCloseResult {
  session: AgentSession | null
  closed: boolean
}

export async function listAgentRuntimes(
  options: { refresh?: boolean; includeDisabled?: boolean } = {},
): Promise<AgentRuntimeListResponse> {
  const data = await apiRequest<unknown>(
    `/studio/agent-runtimes${qs({
      refresh: options.refresh ? '1' : undefined,
      includeDisabled: options.includeDisabled ? '1' : undefined,
    })}`,
  )
  return normalizeAgentRuntimeList(data)
}

export async function probeAgentRuntimes(agentId?: string): Promise<AgentRuntimeListResponse> {
  const data = await apiWrite<unknown>(
    'POST',
    '/studio/agent-runtimes/probe',
    agentId?.trim() ? { agentId: agentId.trim() } : {},
  )
  return normalizeAgentRuntimeList(data)
}

export async function listAgentModels(agentId: string): Promise<{
  agentId: string
  models: AgentRuntimeModel[]
  defaultModel: string | null
}> {
  const data = await apiRequest<unknown>(
    `/studio/agent-runtimes/${encodeURIComponent(agentId)}/models`,
  )
  const rec = asRecord(data)
  return {
    agentId: str(rec.agentId, agentId),
    models: normalizeRuntimeModels(rec.models),
    defaultModel: nullableStr(rec.defaultModel ?? rec.default_model),
  }
}

export async function listAgentProfiles(agentId?: string): Promise<AgentProfile[]> {
  const data = await apiRequest<unknown>(
    `/studio/agent-profiles${qs({ agentId: agentId?.trim() ? agentId.trim() : undefined })}`,
  )
  return normalizeAgentProfileList(data)
}

export async function createAgentProfile(input: AgentProfileInput): Promise<AgentProfile> {
  const body: Record<string, unknown> = {
    agentId: input.agentId,
    label: input.label,
  }
  if (input.homeMode) body.homeMode = input.homeMode
  if (input.homePath?.trim()) body.homePath = input.homePath.trim()
  if (input.envRefs?.length) body.envRefs = input.envRefs
  if (input.credentialRef?.trim()) body.credentialRef = input.credentialRef.trim()
  if (input.isDefault !== undefined) body.isDefault = input.isDefault
  const data = await apiWrite<unknown>('POST', '/studio/agent-profiles', body)
  return normalizeAgentProfile(unwrapEntity(data, 'profile'))
}

export async function updateAgentProfile(
  profileId: string,
  patch: AgentProfilePatch,
): Promise<AgentProfile> {
  const body: Record<string, unknown> = {}
  if (patch.label !== undefined) body.label = patch.label
  if (patch.homeMode !== undefined) body.homeMode = patch.homeMode
  if (patch.homePath !== undefined) body.homePath = patch.homePath
  if (patch.envRefs !== undefined) body.envRefs = patch.envRefs
  if (patch.credentialRef !== undefined) body.credentialRef = patch.credentialRef
  if (patch.isDefault !== undefined) body.isDefault = patch.isDefault
  const data = await apiWrite<unknown>(
    'PATCH',
    `/studio/agent-profiles/${encodeURIComponent(profileId)}`,
    body,
  )
  return normalizeAgentProfile(unwrapEntity(data, 'profile'))
}

export async function deleteAgentProfile(profileId: string): Promise<{ deleted: boolean; id: string }> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/agent-profiles/${encodeURIComponent(profileId)}`,
  )
  const rec = asRecord(data)
  return { deleted: rec.deleted !== false, id: str(rec.id, profileId) }
}

export async function listAgentSessions(
  filters: Partial<AgentSessionFilters> = {},
  limit = 60,
  cursor: string | null = null,
): Promise<{ items: AgentSession[]; nextCursor: string | null }> {
  const data = await apiRequest<unknown>(
    `/studio/agent-sessions${buildAgentSessionsQuery(filters, limit, cursor)}`,
  )
  return normalizeAgentSessionList(data)
}

function buildCreateSessionBody(input: CreateAgentSessionInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    agentId: input.agentId,
    mode: input.mode,
  }
  const optionalStrings: Array<[keyof CreateAgentSessionInput, string]> = [
    ['spaceId', 'spaceId'],
    ['projectId', 'projectId'],
    ['worktreePath', 'worktreePath'],
    ['worktreeMode', 'worktreeMode'],
    ['branch', 'branch'],
    ['baseRef', 'baseRef'],
    ['conversationId', 'conversationId'],
    ['profileId', 'profileId'],
    ['model', 'model'],
    ['effort', 'effort'],
    ['title', 'title'],
    ['prompt', 'prompt'],
    ['runId', 'runId'],
    ['role', 'role'],
    ['taskId', 'taskId'],
    ['dispatchId', 'dispatchId'],
  ]
  for (const [key, outKey] of optionalStrings) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) body[outKey] = value.trim()
  }
  if (typeof input.cols === 'number') body.cols = input.cols
  if (typeof input.rows === 'number') body.rows = input.rows
  if (typeof input.dedicatedWorktree === 'boolean') {
    body.dedicatedWorktree = input.dedicatedWorktree
  }
  return body
}

export async function createAgentSession(
  input: CreateAgentSessionInput,
): Promise<{ session: AgentSession; worktreeCreated: boolean }> {
  const data = await apiWrite<unknown>('POST', '/studio/agent-sessions', buildCreateSessionBody(input))
  const rec = asRecord(data)
  const sessionRaw = rec.session ?? (rec.id || rec.agentId ? rec : undefined)
  return {
    session: normalizeAgentSession(sessionRaw),
    worktreeCreated: rec.worktreeCreated === true || rec.worktree_created === true,
  }
}

export async function getAgentSession(sessionId: string): Promise<AgentSession> {
  const data = await apiRequest<unknown>(
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}`,
  )
  const rec = asRecord(data)
  return normalizeAgentSession(rec.session ?? data)
}

export async function getAgentSessionEvents(
  sessionId: string,
  options: { after?: number; limit?: number } = {},
): Promise<AgentEventsResponse> {
  const data = await apiRequest<unknown>(
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}/events${qs({
      after: options.after,
      limit: options.limit,
    })}`,
  )
  return normalizeAgentEventsResponse(data)
}

export async function getAgentSessionTerminal(
  sessionId: string,
  options: { after?: number; cursor?: number } = {},
): Promise<AgentTerminalSnapshot> {
  const after = options.after ?? options.cursor
  const data = await apiRequest<unknown>(
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}/terminal${qs({
      after,
      cursor: options.cursor ?? after,
    })}`,
  )
  return normalizeAgentTerminalSnapshot(data)
}

export async function sendAgentMessage(
  sessionId: string,
  input: { clientId: string; body: string; attachments?: unknown[]; timing?: AgentTiming },
): Promise<AgentSendResult> {
  const body: Record<string, unknown> = {
    clientId: input.clientId,
    body: input.body,
  }
  if (input.attachments?.length) body.attachments = input.attachments
  if (input.timing) body.timing = input.timing
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}/messages`,
    body,
  )
  const rec = asRecord(data)
  const message = normalizeAgentMessage(rec.message ?? data)
  return {
    message,
    state: str(rec.state ?? message.state, message.state || 'delivered'),
    sessionState: str(rec.sessionState ?? rec.session_state ?? rec.state, ''),
    idempotentReplay: rec.idempotentReplay === true || rec.idempotent_replay === true,
  }
}

export async function agentSessionAction(
  sessionId: string,
  input: AgentSessionActionInput,
): Promise<AgentActionResult> {
  const body: Record<string, unknown> = { action: input.action }
  if (typeof input.cols === 'number') body.cols = input.cols
  if (typeof input.rows === 'number') body.rows = input.rows
  if (typeof input.data === 'string') body.data = input.data
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}/actions`,
    body,
  )
  const rec = asRecord(data)
  const sessionRaw = rec.session ?? (rec.id || rec.state ? rec : undefined)
  return {
    session: sessionRaw ? normalizeAgentSession(sessionRaw) : null,
    action: str(rec.action, input.action),
    applied: rec.applied !== false,
  }
}

export async function closeAgentSession(sessionId: string): Promise<AgentCloseResult> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/agent-sessions/${encodeURIComponent(sessionId)}`,
  )
  const rec = asRecord(data)
  const sessionRaw = rec.session ?? (rec.id || rec.state ? rec : undefined)
  return {
    session: sessionRaw ? normalizeAgentSession(sessionRaw) : null,
    closed: rec.closed !== false,
  }
}

export async function searchAgentSessions(q: string): Promise<AgentSession[]> {
  const data = await apiRequest<unknown>(`/studio/agent-sessions/search${qs({ q })}`)
  return listFrom<unknown>(data).map(normalizeAgentSession)
}

export function agentRuntimeIds(runtimes: AgentRuntime[]): string[] {
  return runtimes.map((runtime) => runtime.agentId)
}

export function normalizeAgentActionSession(data: unknown): AgentSession | null {
  const rec = asRecord(data)
  if (rec.session) return normalizeAgentSession(rec.session)
  return rec.id ? normalizeAgentSession(rec) : null
}

export function parseAgentEventsPayload(data: unknown): AgentEventsResponse {
  return normalizeAgentEventsResponse(data)
}

export function agentMessageIdOf(value: unknown): string {
  const rec = asRecord(value)
  return str(rec.id ?? rec.messageId)
}

export function agentProfilesFromResponse(data: unknown): AgentProfile[] {
  return asArray<unknown>(data).map(normalizeAgentProfile)
}

export function agentNumericOrNull(value: unknown): number | null {
  return numOrNull(value)
}
