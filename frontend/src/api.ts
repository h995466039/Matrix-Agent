import type {
  ApiFailure,
  ApiSuccess,
  Approval,
  ArtifactItem,
  Brief,
  BriefContent,
  CockpitSnapshot,
  CollaborationSnapshot,
  ConversationPage,
  ConversationMember,
  MissionReplay,
  DeliveryReport,
  CustomAgent,
  DiffFile,
  EngineConfigInfo,
  Harness,
  HarnessConfig,
  InboxItem,
  ManagedCommand,
  ManagedSession,
  MessageType,
  Mission,
  MissionAction,
  MissionActionKind,
  MissionActionLogEntry,
  MissionDecision,
  MissionEdge,
  MissionIntent,
  MissionInterface,
  MissionMemoryEntry,
  MissionMemoryKind,
  MissionMemoryState,
  MissionMessage,
  MissionPlan,
  MissionRelation,
  MissionStep,
  MissionThread,
  PlatformConfig,
  Project,
  Proposal,
  ProposalInput,
  Run,
  RunEvent,
  Space,
  SpaceCommand,
  SpaceSession,
  JointTestStatus,
  ThreadHealth,
  SpaceExchangeFile,
  TickerEvent,
  TurnKind,
  WorkConversation,
  WorkConversationListItem,
  ConversationProjection,
  ConversationCollaborationView,
  ConversationRecipient,
  ContextRef,
  AttachmentRecord,
  HarnessDescriptor,
  RequestedAction,
  RequestedTiming,
  UserInput,
  WorkConversationItem,
  StudioCapabilities,
  StudioDefaultSessionPermissionState,
  StudioGeneration,
  StudioGroupRoomItem,
  StudioInput,
  StudioReasoningEffort,
  StudioReceipt,
  StudioSelectedTarget,
  StudioSessionPermissionMode,
  StudioSessionPermissionState,
  StudioTarget,
  StudioToolApprovalItem,
  StudioToolCallState,
  StudioUsage,
} from './types'

const API_BASE = (import.meta.env.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')
const TOKEN_KEY = 'relay.token'

export function getAuthToken(): string {
  const fromEnv = (import.meta.env.VITE_RELAY_TOKEN as string | undefined) ?? ''
  if (fromEnv) return fromEnv
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setAuthToken(token: string): void {
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token)
    else window.localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Storage may be unavailable; the token then only lives for this call.
  }
}

export class ApiClientError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(status: number, failure: ApiFailure['error']) {
    super(failure.message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = failure.code
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAuthToken()
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    })
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    throw new ApiClientError(0, {
      code: timedOut ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      message: timedOut
        ? '请求超时或已取消，请确认本机后端正在运行后重试。'
        : '无法连接本机后端服务，请确认后端已启动、网络连接正常后重试。',
      messageEn: timedOut
        ? 'The request timed out or was cancelled.'
        : 'Unable to reach the local backend service.',
    })
  }

  let text: string
  try {
    text = await response.text()
  } catch {
    throw new ApiClientError(response.status, {
      code: 'NETWORK_ERROR',
      message: '读取后端响应时网络中断，请确认本机后端仍在运行后重试。',
      messageEn: 'The connection was interrupted while reading the backend response.',
    })
  }
  let payload: ApiSuccess<T> | ApiFailure
  try {
    payload = JSON.parse(text) as ApiSuccess<T> | ApiFailure
  } catch {
    throw new ApiClientError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }

  if (!payload.ok) {
    throw new ApiClientError(response.status, payload.error)
  }
  return payload.data
}

export interface EngineCapacity { harness: Harness; running: number; queued: number }

export function getCockpit(spaceId?: string) {
  return request<CockpitSnapshot>(`/cockpit${spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : ''}`, { signal: AbortSignal.timeout(8_000) })
}

export interface BootstrapPayload {
  threadHealth?: ThreadHealth[]
  capacity?: EngineCapacity[]
  missions: Mission[]
  runs: Run[]
  approvals: Approval[]
  projects: Project[]
  config: PlatformConfig
  ticker: TickerEvent[]
  inbox?: InboxItem[]
  agents?: CustomAgent[]
  spaces?: Space[]
}

export interface CreateSpacePayload {
  coordinator?: Partial<Pick<Space['coordinator'], 'enabled' | 'harness' | 'model' | 'provider' | 'reasoningEffort' | 'instructions'>>
  exchangeParentDir?: string
  name: string
  nameEn?: string
  brief?: string
  briefEn?: string
  projectIds: string[]
}

export interface CreateSpaceTaskPayload {
  managed?: boolean
  name: string
  nameEn?: string
  owner?: string
  brief: string
  briefEn?: string
  intent?: MissionIntent
}

export interface CreateMissionPayload {
  name: string
  owner: string
  projectIds: string[]
  brief: string
}

export interface DispatchRunPayload {
  projectIds: string[]
  mode?: 'analysis' | 'work'
  task: string
  harness?: Harness
  prompt: string
  agentId?: string
}

export interface CreateRelationPayload {
  fromProjectCode: string
  toProjectCode: string
  type: import('./types').RelationType
  topic?: string
  detail?: string
}

export interface CreateAgentPayload {
  name: string
  nameEn?: string
  role: string
  roleEn?: string
  description?: string
  descriptionEn?: string
  systemPrompt: string
  harness: Harness
  provider?: string
  model?: string
  reasoningEffort?: string
  accent?: CustomAgent['accent']
  icon?: CustomAgent['icon']
  tags?: string[]
  enabled?: boolean
}

export type UpdateAgentPayload = Partial<CreateAgentPayload>

export interface RegisterProjectPayload {
  code: string
  name: string
  path: string
  allowedHarnesses: Harness[]
  worktreeRoot?: string
  autoCrossReview?: boolean
}

export interface DirectoryRoot {
  name: string
  path: string
}

export interface DirectoryEntry {
  name: string
  path: string
  hasGit: boolean
  hidden: boolean
}

export interface DirectoryListing {
  path: string
  parent?: string
  home: string
  roots: DirectoryRoot[]
  entries: DirectoryEntry[]
  isGitRepo: boolean
  truncated: boolean
}

export interface ProbePayload {
  harnesses: HarnessConfig[]
  probedAt: string
}

export interface SingleProbePayload {
  harness: HarnessConfig
  probedAt: string
}

export function jointTests(missionId: string, revision?: string) {
  const path = `/missions/${encodeURIComponent(missionId)}/joint-tests`
  return request<JointTestStatus>(path, revision
    ? { method: 'POST', body: JSON.stringify({ revision }) }
    : { method: 'GET' })
}

export function getBootstrap(): Promise<BootstrapPayload> {
  return request('/bootstrap', { signal: AbortSignal.timeout(15_000) })
}

export function getAgents(): Promise<{ items: CustomAgent[] }> {
  return request('/agents')
}

export type { DirectionPreview, MissionDirection } from '../../backend/src/collaboration/direction-types.js'
import type { DirectionPreview } from '../../backend/src/collaboration/direction-types.js'

export interface DirectionDraft {
  text: string
  messageId?: string
  projectCodes?: string[]
}

export function previewDirection(missionId: string, input: DirectionDraft) {
  return request<DirectionPreview>(`/missions/${encodeURIComponent(missionId)}/control/preview`, {
    method: 'POST', body: JSON.stringify(input),
  })
}

export type DispatchControl =
  | ({ action: 'direct'; mode?: 'notify' | 'revalidate'; revision?: string } & DirectionDraft)
  | { action: 'hold'; text?: string }
  | { action: 'resume'; holdId: string }

export function controlMission(missionId: string, input: DispatchControl) {
  return request<{ message: MissionMessage; decision: MissionDecision; memory?: MissionMemoryEntry }>(
    `/missions/${encodeURIComponent(missionId)}/control`, { method: 'POST', body: JSON.stringify(input) },
  )
}

function exchangePath(spaceId: string, missionId: string) {
  return `/spaces/${encodeURIComponent(spaceId)}/tasks/${encodeURIComponent(missionId)}/exchange`
}

export function getExchangeFiles(spaceId: string, missionId: string) {
  return request<{ items: SpaceExchangeFile[] }>(exchangePath(spaceId, missionId))
}

export function readExchangeFile(spaceId: string, file: SpaceExchangeFile) {
  const path = `${exchangePath(spaceId, file.missionId)}/${encodeURIComponent(file.projectId)}/${encodeURIComponent(file.name)}`
  return request<{ file: SpaceExchangeFile; content: string }>(path)
}

export function getSpaces(): Promise<{ items: Space[] }> {
  return request('/spaces')
}

export async function createSpace(payload: CreateSpacePayload): Promise<Space> {
  const data = await request<{ space: Space }>('/spaces', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.space
}

export async function updateSpace(
  spaceId: string,
  payload: Partial<CreateSpacePayload>,
): Promise<Space> {
  const data = await request<{ space: Space }>(
    `/spaces/${encodeURIComponent(spaceId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  )
  return data.space
}

export async function createSpaceTask(
  spaceId: string,
  payload: CreateSpaceTaskPayload,
  key?: string,
): Promise<Mission> {
  const data = await request<{ mission: Mission }>(
    `/spaces/${encodeURIComponent(spaceId)}/tasks`,
    { method: 'POST', body: JSON.stringify(payload), ...(key ? { headers: { 'Idempotency-Key': key }, signal: AbortSignal.timeout(30_000) } : {}) },
  )
  return data.mission
}

export function startMissionAnalysis(
  missionId: string,
): Promise<{ analysis: Mission['analysis']; runs: Run[] }> {
  return request(`/missions/${encodeURIComponent(missionId)}/analysis`, {
    method: 'POST',
  })
}

export function startMissionImplementation(
  missionId: string,
  assignment?: Proposal,
): Promise<{ runs: Run[] }> {
  return request(`/missions/${encodeURIComponent(missionId)}/implement`, {
    method: 'POST',
    ...(assignment ? assignmentStart(assignment) : {}),
  })
}

export function resolveDecision(
  missionId: string,
  decisionId: string,
  note = '',
): Promise<{ decision: MissionDecision }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/decisions/${encodeURIComponent(decisionId)}/resolve`,
    { method: 'POST', body: JSON.stringify({ note }) },
  )
}

export function updateMissionInterface(
  missionId: string,
  interfaceId: string,
  payload: {
    topic?: string
    ownerProjectCode?: string
    contractRef?: string
    contractContent?: string
    state?: MissionInterface['state']
  },
): Promise<{ interface: MissionInterface }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/interfaces/${encodeURIComponent(interfaceId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  )
}

export function freezeMissionInterface(
  missionId: string,
  interfaceId: string,
): Promise<{ interface: MissionInterface }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/interfaces/${encodeURIComponent(interfaceId)}/freeze`,
    { method: 'POST' },
  )
}

export function retryMissionStep(
  missionId: string,
  stepId: string,
): Promise<{ step: MissionStep }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/steps/${encodeURIComponent(stepId)}/retry`,
    { method: 'POST' },
  )
}

export function skipMissionStep(
  missionId: string,
  stepId: string,
): Promise<{ step: MissionStep }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/steps/${encodeURIComponent(stepId)}/skip`,
    { method: 'POST' },
  )
}

export function acceptMissionStep(
  missionId: string,
  stepId: string,
  note?: string,
): Promise<{ step: MissionStep }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/steps/${encodeURIComponent(stepId)}/accept`,
    { method: 'POST', body: JSON.stringify({ note }) },
  )
}

export function reworkMissionStep(
  missionId: string,
  stepId: string,
  note?: string,
): Promise<{ step: MissionStep }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/steps/${encodeURIComponent(stepId)}/rework`,
    { method: 'POST', body: JSON.stringify({ note }) },
  )
}

export function cancelMission(
  missionId: string,
  reason?: string,
): Promise<{ mission: Mission }> {
  return request(`/missions/${encodeURIComponent(missionId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function approveMissionPlan(
  missionId: string,
): Promise<{ plan: MissionPlan }> {
  return request(`/missions/${encodeURIComponent(missionId)}/plan/approve`, {
    method: 'POST',
  })
}

export function dispatchProjects(
  missionId: string,
  payload: {
    projectIds: string[]
    mode?: 'analysis' | 'work'
    task: string
    prompt: string
    harness?: Harness
    agentId?: string
  },
): Promise<{ runs: Run[]; errors: Array<{ projectId: string; message: string }> }> {
  return request(`/missions/${encodeURIComponent(missionId)}/dispatch`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function createAgent(payload: CreateAgentPayload): Promise<CustomAgent> {
  const data = await request<{ agent: CustomAgent }>('/agents', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.agent
}

export async function updateAgent(
  agentId: string,
  patch: UpdateAgentPayload,
): Promise<CustomAgent> {
  const data = await request<{ agent: CustomAgent }>(
    `/agents/${encodeURIComponent(agentId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
  return data.agent
}

export function deleteAgent(agentId: string): Promise<{ removed: boolean }> {
  return request(`/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' })
}

export async function createMission(payload: CreateMissionPayload): Promise<Mission> {
  const data = await request<{ mission: Mission }>('/missions', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.mission
}

export async function updateMission(
  missionId: string,
  patch: Pick<Mission, 'dependencies' | 'gates'> & {
    intent?: MissionIntent
    brief?: string
    briefEn?: string
  },
): Promise<Mission> {
  const data = await request<{ mission: Mission }>(
    `/missions/${encodeURIComponent(missionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  )
  return data.mission
}

export async function dispatchRun(
  missionId: string,
  payload: DispatchRunPayload,
): Promise<{ run: Run; lockAcquired: boolean }> {
  return request(`/missions/${encodeURIComponent(missionId)}/runs`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function requestAdversarialReview(
  missionId: string,
  runId: string,
  reviewer?: Harness,
): Promise<{ run: Run; review: Run; reviewer: Harness }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/runs/${encodeURIComponent(runId)}/review`,
    {
      method: 'POST',
      body: JSON.stringify(reviewer ? { reviewer } : {}),
    },
  )
}

export function getInbox(
  state: 'pending' | 'resolved' | 'all' = 'pending',
): Promise<{ items: InboxItem[] }> {
  return request(`/inbox?state=${encodeURIComponent(state)}`)
}

export function getEarlierMessages(missionId: string, before: number, limit: number): Promise<{ items: MissionMessage[] }> {
  return request(`/missions/${encodeURIComponent(missionId)}/messages?before=${before}&limit=${limit}`)
}

export function getMissionConversation(missionId: string, cursor: { before: number } | { after: number } | undefined, signal: AbortSignal) {
  const query = new URLSearchParams({ limit: '60' })
  if (cursor && 'before' in cursor) query.set('before', String(cursor.before))
  if (cursor && 'after' in cursor) query.set('after', String(cursor.after))
  return request<ConversationPage>(`/missions/${encodeURIComponent(missionId)}/conversation?${query}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  })
}

export function getMissionReplay(missionId: string, at: number, signal: AbortSignal) {
  return request<MissionReplay>(`/missions/${encodeURIComponent(missionId)}/replay?at=${at}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), cache: 'no-store',
  })
}

export function getManagedSession(missionId: string, before: number | undefined, signal: AbortSignal) {
  const query = before === undefined ? '' : `?before=${before}`
  return request<ManagedSession>(`/missions/${encodeURIComponent(missionId)}/coordinator${query}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), cache: 'no-store',
  })
}

export function sendManagedCommand(missionId: string, command: ManagedCommand, key: string) {
  return request<ManagedSession>(`/conversations/${encodeURIComponent(missionId)}/commands`, {
    method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(command), signal: AbortSignal.timeout(30_000),
  })
}

export function getSpaceSession(spaceId: string, before: number | undefined, signal: AbortSignal) {
  const query = before === undefined ? '' : `?before=${before}`
  return request<SpaceSession>(`/spaces/${encodeURIComponent(spaceId)}/coordinator${query}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), cache: 'no-store',
  })
}

export function sendSpaceCommand(spaceId: string, command: SpaceCommand, key: string) {
  return request<SpaceSession>(`/spaces/${encodeURIComponent(spaceId)}/coordinator/commands`, {
    method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(command), signal: AbortSignal.timeout(30_000),
  })
}

export function getManagedDeliveryReport(missionId: string, signal: AbortSignal) {
  return request<DeliveryReport>(`/missions/${encodeURIComponent(missionId)}/delivery-report`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), cache: 'no-store',
  })
}

export function getCollaboration(missionId: string): Promise<CollaborationSnapshot> {
  return request(`/missions/${encodeURIComponent(missionId)}/collaboration`)
}

export function getCollaborationSummary(
  missionId: string,
): Promise<CollaborationSnapshot> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/collaboration?view=summary`,
  )
}

export function executeMissionAction(
  missionId: string,
  actionId: string,
  kind?: MissionActionKind,
  rework?: { stepId: string; reason: string },
  assignment?: Proposal,
): Promise<{
  action: MissionAction
  log: MissionActionLogEntry
  runs: Run[]
}> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/actions/${encodeURIComponent(actionId)}`,
    assignment && (kind === 'approve_plan' || kind === 'start_implementation')
      ? assignmentStart(assignment, kind)
      : { method: 'POST', body: JSON.stringify(kind ? { kind, ...rework } : {}) },
  )
}

function assignmentStart(assignment: Proposal, kind?: MissionActionKind): RequestInit {
  return {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      kind,
      expectedPlanId: assignment.planId,
      expectedPlanVersion: assignment.planVersion,
      confirmationId: assignment.confirmation?.confirmationId,
    }),
  }
}

export type ProposalContent = Pick<ProposalInput, 'workPackages' | 'contracts' | 'rationale'>

function blueprintWrite<Result>(path: string, input: object, key: string) {
  return request<Result>(path, {
    method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(input),
    signal: AbortSignal.timeout(30_000),
  })
}

export function getSpaceBriefs(spaceId: string) {
  return request<{ items: Brief[] }>(`/spaces/${encodeURIComponent(spaceId)}/briefs`, { signal: AbortSignal.timeout(15_000) })
}

export function getBrief(id: string, revision?: number) {
  return request<{ brief: Brief }>(`/briefs/${encodeURIComponent(id)}${revision ? `?revision=${revision}` : ''}`, { signal: AbortSignal.timeout(15_000) })
}

export function saveBrief(spaceId: string, content: BriefContent, key: string, base?: Brief) {
  return base
    ? blueprintWrite<{ brief: Brief }>(`/briefs/${encodeURIComponent(base.briefId)}/revisions`, { ...content, expectedRevision: base.revision }, key)
    : blueprintWrite<{ brief: Brief }>(`/spaces/${encodeURIComponent(spaceId)}/briefs`, content, key)
}

export function getProposal(id: string, revision?: number) {
  return request<{ proposal: Proposal }>(`/proposals/${encodeURIComponent(id)}${revision ? `?revision=${revision}` : ''}`, { signal: AbortSignal.timeout(15_000) })
}

export function saveProposal(brief: Brief, content: ProposalContent, key: string) {
  return blueprintWrite<{ proposal: Proposal }>(`/briefs/${encodeURIComponent(brief.briefId)}/proposals`, {
    ...content, briefRevision: brief.revision, baseProposalId: brief.proposalId,
  }, key)
}

export function confirmProposal(proposal: Proposal, key: string) {
  const { briefRevision, revision: proposalRevision, assignmentDigest, planId, planVersion } = proposal
  return blueprintWrite<{ proposal: Proposal }>(`/proposals/${encodeURIComponent(proposal.proposalId)}/confirm`, {
    briefRevision, proposalRevision, assignmentDigest, planId, planVersion,
  }, key)
}

export function materializeProposal(proposal: Proposal, key: string) {
  return blueprintWrite<{ missionId: string; mission: Mission; proposal: Proposal }>(
    `/proposals/${encodeURIComponent(proposal.proposalId)}/materialize`,
    { confirmationId: proposal.confirmation?.confirmationId, expectedRevision: proposal.revision }, key,
  )
}

export function launchMission(missionId: string): Promise<{ runs: Run[] }> {
  return request(`/missions/${encodeURIComponent(missionId)}/launch`, { method: 'POST' })
}

export function createTurn(
  missionId: string,
  threadId: string,
  payload: {
    kind?: TurnKind
    task?: string
    taskEn?: string
    prompt?: string
    harness?: Harness
    triggerMessageId?: string
    agentId?: string
  },
): Promise<{ run: Run }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/threads/${encodeURIComponent(threadId)}/turns`,
    { method: 'POST', body: JSON.stringify(payload) },
  )
}

export function askRepoThread(
  missionId: string,
  threadId: string,
  question: string,
): Promise<{ run: Run }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/threads/${encodeURIComponent(threadId)}/ask`,
    { method: 'POST', body: JSON.stringify({ question }) },
  )
}

export function updateThread(
  missionId: string,
  threadId: string,
  payload: {
    role?: string
    harness?: Harness
    initialTask?: string
    currentGoal?: string
    agentId?: string | null
  },
): Promise<{ thread: MissionThread }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/threads/${encodeURIComponent(threadId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  )
}

export function completeThread(
  missionId: string,
  threadId: string,
): Promise<{ thread: MissionThread }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/threads/${encodeURIComponent(threadId)}/complete`,
    { method: 'POST' },
  )
}

export function reopenThread(
  missionId: string,
  threadId: string,
): Promise<{ thread: MissionThread }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/threads/${encodeURIComponent(threadId)}/reopen`,
    { method: 'POST' },
  )
}

export function createEdge(
  missionId: string,
  fromThreadId: string,
  toThreadId: string,
): Promise<{ edge: MissionEdge }> {
  return request(`/missions/${encodeURIComponent(missionId)}/edges`, {
    method: 'POST',
    body: JSON.stringify({ fromThreadId, toThreadId }),
  })
}

export function deleteEdge(missionId: string, edgeId: string): Promise<{ removed: boolean }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/edges/${encodeURIComponent(edgeId)}`,
    { method: 'DELETE' },
  )
}

export function createMissionRelation(
  missionId: string,
  payload: CreateRelationPayload,
): Promise<{ relation: MissionRelation }> {
  return request(`/missions/${encodeURIComponent(missionId)}/relations`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function deleteMissionRelation(
  missionId: string,
  relationId: string,
): Promise<{ removed: boolean }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/relations/${encodeURIComponent(relationId)}`,
    { method: 'DELETE' },
  )
}

export function listMissionMemory(missionId: string): Promise<{ items: MissionMemoryEntry[] }> {
  return request(`/missions/${encodeURIComponent(missionId)}/memory`)
}

export function createMissionMemory(
  missionId: string,
  payload: {
    kind?: MissionMemoryKind
    title: string
    body?: string
    state?: MissionMemoryState
    ownerProjectCode?: string
    confidence?: number
    pinned?: boolean
  },
): Promise<{ memory: MissionMemoryEntry }> {
  return request(`/missions/${encodeURIComponent(missionId)}/memory`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateMissionMemory(
  missionId: string,
  memoryId: string,
  patch: {
    kind?: MissionMemoryKind
    title?: string
    body?: string
    state?: MissionMemoryState
    ownerProjectCode?: string | null
    confidence?: number
    pinned?: boolean
  },
): Promise<{ memory: MissionMemoryEntry }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/memory/${encodeURIComponent(memoryId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
}

export function deleteMissionMemory(
  missionId: string,
  memoryId: string,
): Promise<{ removed: boolean }> {
  return request(
    `/missions/${encodeURIComponent(missionId)}/memory/${encodeURIComponent(memoryId)}`,
    { method: 'DELETE' },
  )
}

export function sendMessage(
  missionId: string,
  payload: { toThreadId?: string; type?: MessageType; body: string; topic?: string },
): Promise<{ message: MissionMessage }> {
  return request(`/missions/${encodeURIComponent(missionId)}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function replyToMessage(
  messageId: string,
  body: string,
): Promise<{ message: MissionMessage }> {
  return request(`/messages/${encodeURIComponent(messageId)}/reply`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  })
}

export function createEscalation(
  missionId: string,
  threadId: string,
  body: string,
): Promise<{ escalation: MissionMessage }> {
  return request(`/missions/${encodeURIComponent(missionId)}/escalations`, {
    method: 'POST',
    body: JSON.stringify({ threadId, body }),
  })
}

export function decideInbox(
  messageId: string,
  payload: { decision?: 'answer' | 'approve' | 'reject'; body: string },
): Promise<{ escalation: MissionMessage; messages: MissionMessage[] }> {
  return request(`/inbox/${encodeURIComponent(messageId)}/decide`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function getRun(runId: string): Promise<Run> {
  return request<{ run: Run }>(`/runs/${encodeURIComponent(runId)}`).then(
    (data) => data.run,
  )
}

export interface RunLogPage {
  lines: string[]
  nextOffset: number
}

export interface RunDiffPayload {
  filesTouched: number
  insertions: number
  deletions: number
  diffFiles: DiffFile[]
}

export function getRunLogs(
  runId: string,
  offset = 0,
  limit = 2000,
): Promise<RunLogPage> {
  const params = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
  })
  return request(
    `/runs/${encodeURIComponent(runId)}/logs?${params.toString()}`,
  )
}

export function getRunDiff(runId: string): Promise<RunDiffPayload> {
  return request(`/runs/${encodeURIComponent(runId)}/diff`)
}

export function guideRun(runId: string, message: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/guide`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  })
}

export function pauseRun(runId: string, reason?: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function resumeRun(runId: string): Promise<{ run: Run; event: RunEvent }> {
  return request(`/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export function cancelRun(runId: string, reason?: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function retryRun(runId: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/retry`, {
    method: 'POST',
    body: JSON.stringify({ preserveHistory: true }),
  })
}

export function retryRunFinalization(runId: string): Promise<{ run: Run }> {
  return request(`/runs/${encodeURIComponent(runId)}/retry-finalization`, {
    method: 'POST',
  })
}

export function reassignRun(
  runId: string,
  harness: Harness,
  generateCapsule = true,
): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/reassign`, {
    method: 'POST',
    body: JSON.stringify({ harness, generateCapsule }),
  })
}

export function acceptEvidence(runId: string, note?: string): Promise<unknown> {
  return request(`/runs/${encodeURIComponent(runId)}/accept-evidence`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  })
}

export function updateRunHandoff(
  runId: string,
  payload: { title?: string; summary?: string; content?: string },
): Promise<{ artifact: ArtifactItem }> {
  return request(`/runs/${encodeURIComponent(runId)}/handoff`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export type ArtifactDetail = ArtifactItem & { binary?: boolean; previewTruncated?: boolean }

export function getArtifact(artifactId: string): Promise<ArtifactDetail> {
  return request<{ artifact: ArtifactDetail }>(
    `/artifacts/${encodeURIComponent(artifactId)}`,
  ).then((data) => data.artifact)
}

export function createCapsule(runId: string): Promise<ArtifactItem> {
  return request<{ artifact: ArtifactItem }>(
    `/runs/${encodeURIComponent(runId)}/capsule`,
    { method: 'POST', body: JSON.stringify({}) },
  ).then((data) => data.artifact)
}

export async function decideApproval(
  approvalId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<{ approval: Approval; project?: Project; run?: Run; mission?: Mission }> {
  return request(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: 'POST',
    body: JSON.stringify({ decision, note }),
  })
}

export async function registerProject(payload: RegisterProjectPayload): Promise<Project> {
  const data = await request<{ project: Project }>('/projects', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return data.project
}

export async function listDirectories(path?: string): Promise<DirectoryListing> {
  const query = path ? `?path=${encodeURIComponent(path)}` : ''
  const data = await request<{ directory: DirectoryListing }>(`/directories${query}`)
  return data.directory
}

export async function updateProject(
  projectId: string,
  patch: Partial<
    Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'> & {
      agentId: string | null
    }
  >,
): Promise<Project> {
  const data = await request<{ project: Project }>(
    `/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  )
  return data.project
}

export interface UnlockProjectResult {
  project: Project
  approvalCreated?: Approval
}

export interface UnlockTarget {
  expectedHolderRunId: string
  expectedAttempt: number
  expectedApprovalRequired: boolean
}

export function unlockProject(
  projectId: string,
  options: { force?: boolean; reason?: string } & Partial<UnlockTarget> = {},
): Promise<UnlockProjectResult> {
  return request<UnlockProjectResult>(
    `/projects/${encodeURIComponent(projectId)}/unlock`,
    {
      method: 'POST',
      body: JSON.stringify(options),
    },
  )
}

export async function saveConfig(config: PlatformConfig): Promise<PlatformConfig> {
  const data = await request<{ config: PlatformConfig }>('/config', {
    method: 'PUT',
    body: JSON.stringify({ config }),
  })
  return data.config
}

export async function getEngineConfigs(): Promise<EngineConfigInfo[]> {
  const data = await request<{ engines: EngineConfigInfo[] }>('/engines/config')
  return data.engines
}

export async function saveEngineConfig(
  harness: Harness,
  payload: { provider: string; model: string; reasoningEffort: string },
): Promise<{ config: PlatformConfig; engine: EngineConfigInfo; notes: string[] }> {
  return request(`/engines/${encodeURIComponent(harness)}/config`, {
    method: 'PUT',
    body: JSON.stringify({ ...payload, syncNative: true }),
  })
}

export async function resetConfig(): Promise<PlatformConfig> {
  const data = await request<{ config: PlatformConfig }>('/config/reset', {
    method: 'POST',
    body: JSON.stringify({}),
  })
  return data.config
}

export function probeHarnesses(harness?: Harness): Promise<ProbePayload | SingleProbePayload> {
  const path = harness
    ? `/harnesses/${encodeURIComponent(harness)}/probe`
    : '/harnesses/probe'
  return request(path, { method: 'POST', body: JSON.stringify({}) })
}

export async function downloadArtifact(artifactId: string): Promise<Blob> {
  return (await downloadArtifactFile(artifactId)).blob
}

export async function downloadArtifactFile(artifactId: string) {
  const token = getAuthToken()
  const response = await fetch(
    `${API_BASE}/artifacts/${encodeURIComponent(artifactId)}/download`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  )
  if (!response.ok) {
    let failure: ApiFailure['error'] | undefined
    try {
      const body = (await response.json()) as ApiFailure
      failure = body.error
    } catch {
      // Fall through to a generic download error.
    }
    throw new ApiClientError(
      response.status,
      failure ?? {
        code: 'DOWNLOAD_FAILED',
        message: `产物下载失败（HTTP ${response.status}）。`,
        messageEn: `Artifact download failed (HTTP ${response.status}).`,
      },
    )
  }
  const name = response.headers.get('Content-Disposition')?.match(/filename="([^"\\/]+)"/i)?.[1]
  return { name, blob: await response.blob() }
}

export function artifactDownloadUrl(artifactId: string): string {
  const token = getAuthToken()
  const suffix = token ? `?token=${encodeURIComponent(token)}` : ''
  return `${API_BASE}/artifacts/${encodeURIComponent(artifactId)}/download${suffix}`
}

export interface EventSubscriptionHandlers {
  onEvent?: (type: string, data: unknown, seq?: number) => void
  onError?: (error: Event) => void
  onOpen?: () => void
}

const STREAM_EVENTS = [
  'coordinator.capacity',
  'space.coordinator.changed',
  'run.updated',
  'run.finalization.updated',
  'run.step.updated',
  'run.event.appended',
  'run.log.chunk',
  'run.diff.updated',
  'artifact.created',
  'approval.created',
  'approval.decided',
  'project.lock.changed',
  'project.created',
  'relation.updated',
  'memory.updated',
  'harness.probed',
  'ticker.emitted',
  'thread.updated',
  'edge.updated',
  'turn.updated',
  'collaboration.message',
  'conversation.updated',
  'collaboration.escalation',
  'collaboration.escalation.resolved',
  'collaboration.handoff.frozen',
  'collaboration.handoff.updated',
  'collaboration.protocol_warning',
  'analysis.updated',
  'space.updated',
  'plan.updated',
  'step.updated',
  'progress.updated',
  'verification.updated',
  'joint.updated',
  'decision.updated',
  'interface.updated',
  'mission.canceled',
  'agent.updated',
]

const V5_STREAM_EVENTS = [
  'item.updated',
  'input.updated',
  'attempt.updated',
  'activity.updated',
  'dispatch.updated',
  'recovery.updated',
  'attachment.updated',
  'authorization.updated',
  'case.updated',
  'joint.updated',
  'delivery.updated',
]

const STUDIO_STREAM_EVENTS = [
  'studio.catalog.updated',
  'studio.run.updated',
  'studio.automation.failed',
]

export function subscribeToEvents(
  handlers: EventSubscriptionHandlers,
  scope: { missionId?: string; runId?: string; conversationId?: string } = {},
): () => void {
  const params = new URLSearchParams()
  if (scope.missionId) params.set('missionId', scope.missionId)
  if (scope.runId) params.set('runId', scope.runId)
  if (scope.conversationId) params.set('conversationId', scope.conversationId)
  const token = getAuthToken()
  if (token) params.set('token', token)
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  const source = new EventSource(`${API_BASE}/events/stream${suffix}`)

  source.addEventListener('open', () => handlers.onOpen?.())
  source.addEventListener('error', (error) => handlers.onError?.(error))

  for (const type of [...STREAM_EVENTS, ...V5_STREAM_EVENTS, ...STUDIO_STREAM_EVENTS]) {
    source.addEventListener(type, (event) => {
      let payload: unknown = event
      try {
        payload = JSON.parse((event as MessageEvent<string>).data)
      } catch {
        payload = (event as MessageEvent<string>).data
      }
      const eventId = (event as MessageEvent<string>).lastEventId
      const seq = Number(eventId)
      handlers.onEvent?.(type, payload, Number.isSafeInteger(seq) && seq > 0 ? seq : undefined)
    })
  }

  return () => source.close()
}

// --------------------------------------------------------------------- V5

export function newClientKey(prefix = 'v5'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // ignore
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface ConversationInputPayload {
  clientId: string
  body: string
  recipient?: ConversationRecipient
  requestedAction?: RequestedAction
  timing?: RequestedTiming
  targetAttemptId?: string
  contextRefs?: ContextRef[]
  attachmentIds?: string[]
  expectedRevision?: Record<string, unknown>
}

export function listConversations(params: {
  projectId?: string
  state?: string
  q?: string
  cursor?: string
  limit?: number
} = {}) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  const suffix = query.size ? `?${query.toString()}` : ''
  return request<{ items: WorkConversationListItem[]; nextCursor: string | null }>(`/conversations${suffix}`)
}

export function createConversation(
  payload: {
    projectId?: string
    projectIds?: string[]
    title?: string
    input?: ConversationInputPayload
  },
  idempotencyKey: string,
) {
  return request<{
    conversation: WorkConversation
    members: ConversationProjection['members']
    input: UserInput | null
    receipt: {
      recipient: ConversationRecipient
      requestedAction: RequestedAction
      requestedTiming: RequestedTiming
      effectiveTiming: string
      state: string
      effectiveAt: string
    } | null
  }>('/conversations', {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(payload),
  })
}

export function renameConversation(conversationId: string, payload: { title: string; revision: number }) {
  return request<{ conversation: WorkConversation }>(`/conversations/${conversationId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function getConversationProjection(conversationId: string, signal?: AbortSignal) {
  return request<ConversationProjection>(`/conversations/${conversationId}`, { signal })
}

export function getConversationCollaboration(conversationId: string, at?: number) {
  const suffix = at === undefined ? '' : `?at=${encodeURIComponent(String(at))}`
  return request<ConversationCollaborationView>(`/conversations/${conversationId}/collaboration${suffix}`)
}

export function getConversationItems(
  conversationId: string,
  query: { before?: number; after?: number; limit?: number } = {},
) {
  const params = new URLSearchParams()
  if (query.before !== undefined) params.set('before', String(query.before))
  if (query.after !== undefined) params.set('after', String(query.after))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const suffix = params.size ? `?${params.toString()}` : ''
  return request<{
    conversationId: string
    items: WorkConversationItem[]
    highWater: number
    hasMore: boolean
  }>(`/conversations/${conversationId}/items${suffix}`)
}

export function submitConversationInput(
  conversationId: string,
  payload: ConversationInputPayload,
  idempotencyKey?: string,
) {
  return request<{
    conversation: WorkConversation
    input: UserInput
    receipt: {
      recipient: ConversationRecipient
      requestedAction: RequestedAction
      requestedTiming: RequestedTiming
      effectiveTiming: string
      state: string
      effectiveAt: string
      idempotentReplay: boolean
    }
  }>(`/conversations/${conversationId}/inputs`, {
    method: 'POST',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    body: JSON.stringify(payload),
  })
}

export function patchConversationInput(
  inputId: string,
  payload: {
    revision: number
    body?: string
    recipient?: ConversationRecipient
    requestedAction?: RequestedAction
    timing?: RequestedTiming
    targetAttemptId?: string
    contextRefs?: ContextRef[]
    attachmentIds?: string[]
  },
) {
  return request<{ input: UserInput }>(`/inputs/${inputId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function deleteConversationInput(inputId: string, revision: number) {
  return request<{ input: UserInput }>(`/inputs/${inputId}`, {
    method: 'DELETE',
    body: JSON.stringify({ revision }),
  })
}

export function reconcileConversationInput(
  inputId: string,
  payload: {
    revision: number
    outcome: 'applied' | 'rejected' | 'canceled'
    note?: string
    evidenceRefs?: string[]
  },
) {
  return request<{ input: UserInput; record: unknown; conversation: WorkConversation }>(
    `/inputs/${inputId}/reconcile`,
    { method: 'POST', body: JSON.stringify(payload) },
  )
}

export function conversationAction(
  conversationId: string,
  payload: Record<string, unknown> & { action: string },
  idempotencyKey?: string,
) {
  return request<Record<string, unknown>>(`/conversations/${conversationId}/actions`, {
    method: 'POST',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    body: JSON.stringify(payload),
  })
}

export async function uploadAttachment(
  conversationId: string,
  file: File,
  idempotencyKey: string,
): Promise<AttachmentRecord> {
  const token = getAuthToken()
  const form = new FormData()
  form.set('conversationId', conversationId)
  form.set('file', file, file.name)
  const response = await fetch(`${API_BASE}/attachments`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Idempotency-Key': idempotencyKey,
    },
    body: form,
  })
  const text = await response.text()
  let payload: ApiSuccess<{ attachment: AttachmentRecord }> | ApiFailure
  try {
    payload = JSON.parse(text) as ApiSuccess<{ attachment: AttachmentRecord }> | ApiFailure
  } catch {
    throw new ApiClientError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }
  if (!response.ok || !payload.ok) {
    const failure = payload.ok
      ? { code: 'UPLOAD_FAILED', message: `上传失败（HTTP ${response.status}）。`, messageEn: `Upload failed (HTTP ${response.status}).` }
      : payload.error
    throw new ApiClientError(response.status, failure)
  }
  return payload.data.attachment
}

export function deleteAttachment(attachmentId: string, idempotencyKey?: string) {
  return request<{ attachment: AttachmentRecord }>(`/attachments/${encodeURIComponent(attachmentId)}`, {
    method: 'DELETE',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
  })
}

export async function fetchAttachmentContent(
  attachmentId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const token = getAuthToken()
  const response = await fetch(`${API_BASE}/attachments/${encodeURIComponent(attachmentId)}/content`, {
    headers: {
      Accept: '*/*',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) {
    let failure: ApiFailure['error'] = {
      code: 'ATTACHMENT_READ_FAILED',
      message: `附件读取失败（HTTP ${response.status}）。`,
      messageEn: `Attachment read failed (HTTP ${response.status}).`,
    }
    try {
      const payload = JSON.parse(await response.text()) as ApiFailure
      if (!payload.ok && payload.error) failure = payload.error
    } catch {
      // Keep the HTTP fallback message when the error body is not JSON.
    }
    throw new ApiClientError(response.status, failure)
  }
  return response.blob()
}

// --------------------------------------------------------------------- Studio

function studioWriteKey(idempotencyKey?: string): string {
  return idempotencyKey ?? newClientKey('studio')
}

export function getStudioCapabilities(): Promise<StudioCapabilities> {
  return request<StudioCapabilities>('/studio/capabilities')
}

export function listStudioTargets(
  query: {
    conversationId?: string
    kind?: string
    q?: string
    limit?: number
    cursor?: string
  } = {},
): Promise<{ catalogRevision: number; items: StudioTarget[]; nextCursor: string | null }> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  const suffix = params.size ? `?${params.toString()}` : ''
  return request(`/studio/targets${suffix}`)
}

export interface StudioSkillBindingPayload {
  id: string
  key: string
  version: number
}

export type StudioInputPayload = Omit<StudioInput, 'skillBindings'> & {
  skillBindings?: StudioSkillBindingPayload[]
}

export function createStudioConversation(
  payload: {
    title?: string
    initialPermission?: StudioSessionPermissionMode
    projectIds?: string[]
    space?: { id: string; version: number }
    input?: StudioInputPayload
  },
  idempotencyKey?: string,
): Promise<{
  conversation: WorkConversation
  members: ConversationMember[]
  receipt: StudioReceipt | null
}> {
  return request('/studio/conversations', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function branchStudioConversation(
  conversationId: string,
  payload: { itemId?: string; title?: string },
  idempotencyKey?: string,
): Promise<{
  conversation: WorkConversation
  members: ConversationMember[]
  parentId: string
  throughSeq: number
  throughItemId: string | null
  receipt: StudioReceipt | null
  branch: {
    parentId: string
    throughSeq: number
    throughItemId: string | null
    sourceItemId: string | null
  }
}> {
  return request(`/studio/conversations/${encodeURIComponent(conversationId)}/branch`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function submitStudioInput(
  conversationId: string,
  payload: { expectedConversationRevision: number; input: StudioInputPayload },
  idempotencyKey?: string,
): Promise<{ receipt: StudioReceipt }> {
  return request(`/studio/conversations/${encodeURIComponent(conversationId)}/inputs`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function attachStudioProjects(
  conversationId: string,
  payload: { expectedConversationRevision: number; projectIds: string[]; purpose: string },
  idempotencyKey?: string,
): Promise<{ conversation: WorkConversation; members: ConversationMember[]; addedProjectIds: string[] }> {
  return request(`/studio/conversations/${encodeURIComponent(conversationId)}/projects`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function getStudioContextEstimate(
  conversationId: string,
  input: Partial<StudioInputPayload> & { target?: StudioSelectedTarget },
): Promise<{
  usage: StudioUsage
  reservedOutputTokens: number
  remainingTokens: number | null
  includedItemIds: string[]
  omittedCount: number
  warnings: string[]
}> {
  return request(`/studio/conversations/${encodeURIComponent(conversationId)}/context/estimate`, {
    method: 'POST',
    body: JSON.stringify({ input }),
  })
}

export function getStudioReceipt(
  conversationId: string,
  clientId: string,
): Promise<{ receipt: StudioReceipt | null; generation: StudioGeneration | null; input: UserInput | null }> {
  const params = new URLSearchParams({ clientId })
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/receipts?${params.toString()}`,
  )
}

export function getStudioItem(
  conversationId: string,
  itemId: string,
): Promise<{ item: WorkConversationItem }> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/items/${encodeURIComponent(itemId)}`,
  )
}

export function stopStudioGeneration(
  conversationId: string,
  generationId: string,
  reason?: string,
  idempotencyKey?: string,
): Promise<{ generation: StudioGeneration; alreadyTerminal: boolean }> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/generations/${encodeURIComponent(generationId)}/stop`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify({ reason }),
    },
  )
}

export function regenerateStudioGeneration(
  conversationId: string,
  generationId: string,
  payload: { expectedConversationRevision: number; generationRevision: number },
  idempotencyKey?: string,
): Promise<{ generation: StudioGeneration; conversationRevision: number }> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/generations/${encodeURIComponent(generationId)}/regenerate`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify(payload),
    },
  )
}

export function reconcileStudioGeneration(
  conversationId: string,
  generationId: string,
  payload: { generationRevision: number; note: string },
  idempotencyKey?: string,
): Promise<{ generation: StudioGeneration }> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/generations/${encodeURIComponent(generationId)}/reconcile`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify(payload),
    },
  )
}

export function updateStudioSessionPermission(
  conversationId: string,
  payload: { mode: StudioSessionPermissionMode },
  idempotencyKey?: string,
): Promise<{ sessionPermission: StudioSessionPermissionState }> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/session-permission`,
    {
      method: 'PATCH',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify(payload),
    },
  )
}

export function getDefaultStudioSessionPermission(): Promise<{
  defaultSessionPermission: StudioDefaultSessionPermissionState
}> {
  return request('/studio/settings/session-permission')
}

export function updateDefaultStudioSessionPermission(
  payload: { mode: StudioSessionPermissionMode },
  idempotencyKey?: string,
): Promise<{ defaultSessionPermission: StudioDefaultSessionPermissionState }> {
  return request('/studio/settings/session-permission', {
    method: 'PATCH',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function listStudioToolApprovals(): Promise<{
  items: StudioToolApprovalItem[]
  total: number
}> {
  return request('/studio/tool-approvals')
}

export function decideStudioToolApproval(
  callId: string,
  payload: { decision: 'approve' | 'deny'; reason?: string },
  idempotencyKey?: string,
): Promise<{
  toolCall: { id: string; state: StudioToolCallState; decision: 'approved' | 'denied' | null }
}> {
  return request(`/studio/tool-approvals/${encodeURIComponent(callId)}/decision`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function decideStudioToolCall(
  conversationId: string,
  callId: string,
  payload: { decision: 'approve' | 'deny'; reason?: string },
  idempotencyKey?: string,
): Promise<{
  toolCall: { id: string; state: StudioToolCallState; decision: 'approved' | 'denied' | null }
}> {
  return request(
    `/studio/conversations/${encodeURIComponent(conversationId)}/tool-calls/${encodeURIComponent(callId)}/decision`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify(payload),
    },
  )
}

// -------------------------------------------------- Studio catalog settings

export type StudioProviderProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
export type StudioCredentialState = 'ready' | 'missing' | 'unneeded'
export type StudioProbeState = 'ok' | 'failed' | 'stale'
export type StudioProfileKind = 'agent' | 'bot'
/** OPENCODE is available for engineering Agents only after the OpenCode v2 read-only probe passes. */
export type StudioProfileHarness = 'PI' | 'DSH' | 'OPENCODE'
export type StudioEngineeringHarness = 'PI' | 'DSH' | 'OPENCODE'
export type StudioBotTemplate =
  | 'blank'
  | 'review'
  | 'release'
  | 'daily'
  | 'pr_review'
  | 'bug_investigate'
  | 'dependency_update'
  | 'security_review'
  | 'workspace_cleanup'
  | 'release_ready'
  | 'release_notes'
  | 'project_brief'
  | 'docs_maintenance'
  | 'daily_standup'
  | 'meeting_prep'
export type StudioBotTool = 'files' | 'images' | 'checks' | 'preview' | 'write'
export type StudioAgentPermission = 'read' | 'ask' | 'workspace'

export interface StudioProviderItem {
  id: string
  name: string
  protocol: StudioProviderProtocol | (string & {})
  /** Backend base URL. May be redacted; never write a redacted value back as a real address. */
  endpoint: string
  /** Optional masked endpoint intended for display only, when the backend separates it from endpoint. */
  endpointRedacted?: string | null
  /** Optional credential reference identifier (for example env:MATRIX_STUDIO_KEY_OPENAI); never a plaintext key. */
  credentialRef?: string | null
  credentialState: StudioCredentialState | string
  /** Actionable explanation when credentialState is missing (for example which env var is absent). */
  credentialReason?: string | null
  /** True when the provider only returns demonstration/fixture data. */
  demo?: boolean
  source?: string
  supported?: boolean
  enabled: boolean
  version: number
  createdAt?: string
  updatedAt?: string
}

export interface StudioProviderInput {
  name: string
  protocol: StudioProviderProtocol
  endpoint: string
  credentialRef?: string | null
  enabled?: boolean
}

export interface StudioProviderUpdateInput extends Partial<StudioProviderInput> {
  expectedVersion: number
}

export interface StudioProviderTestResult {
  state: string
  checkedAt?: string
  reason?: string | null
  source?: string
  demo?: boolean
  latencyMs?: number
  hint?: string | null
}

export interface StudioProviderProbeItem {
  code: string
  name: string
  imported: boolean
  demo?: boolean
  source?: string
  capabilities?: {
    vision?: boolean
    reasoning?: boolean
    contextWindow?: number
  }
}

export interface StudioProviderProbeResult {
  state?: string
  checkedAt?: string
  reason?: string | null
  source?: string
  demo?: boolean
  hint?: string | null
  probeId: string
  expiresAt: string
  items: StudioProviderProbeItem[]
}

export interface StudioModelProbe {
  state: StudioProbeState | string
  checkedAt?: string | null
  reason?: string | null
  source?: string
}

export interface StudioCatalogModelItem {
  id: string
  name: string
  version: number
  provider: string
  providerId: string
  code: string
  enabled: boolean
  credentialState: StudioCredentialState | string
  credentialReason?: string | null
  probe?: StudioModelProbe | null
  contextWindow: number
  vision: boolean
  reasoning: boolean
  reasoningOptions?: StudioReasoningEffort[]
  reasoningEffort?: StudioReasoningEffort | null
  /** True when the model comes from a demonstration/fixture source rather than a real provider. */
  demo?: boolean
  source?: string
}

export interface StudioCatalogModelInput {
  providerId: string
  code: string
  name: string
  contextWindow: number
  vision: boolean
  reasoning: boolean
  reasoningOptions?: StudioReasoningEffort[] | null
  reasoningEffort?: StudioReasoningEffort | null
  enabled?: boolean
}

export interface StudioCatalogModelUpdateInput {
  expectedVersion: number
  name?: string
  enabled?: boolean
  contextWindow?: number
  vision?: boolean
  reasoning?: boolean
  reasoningOptions?: StudioReasoningEffort[] | null
  reasoningEffort?: StudioReasoningEffort | null
}

export interface OrcaImportProfileSource {
  path: string
  profileId: string
  readable: boolean
  projectCount: number
  sshTargetCount?: number
  botCount?: number
  automationCount?: number
  error?: string | null
}

export interface OrcaImportConfigSource {
  path: string
  readable: boolean
  providerCount: number
  mcpServerCount?: number
  error?: string | null
}

export interface OrcaImportSkillSource {
  path: string
  readable: boolean
  skillCount: number
  error?: string | null
}

export interface OrcaImportProjectCandidate {
  id: string
  name: string
  path: string
  kind: string
  exists: boolean
  gitRepo: boolean
  branch?: string | null
  eligible: boolean
  reason?: string | null
  suggestedCode: string
  existingProjectId?: string | null
  existingCode?: string | null
}

export interface OrcaImportCredentialCandidate {
  kind: 'inline' | 'env' | 'none'
  sourceEnvVar?: string | null
  suggestedCredentialRef?: string | null
  keyEnvName?: string | null
  urlEnvName?: string | null
  requiresEnvSetup: boolean
  envReady: boolean
  credentialState: string
}

export interface OrcaImportProviderCandidate {
  id: string
  sourceKey: string
  name: string
  protocol: string
  endpoint?: string | null
  supported: boolean
  eligible: boolean
  reason?: string | null
  credential: OrcaImportCredentialCandidate
  suggestedModels: string[]
  existingProviderId?: string | null
  existingProviderName?: string | null
}

export interface OrcaImportMcpServerCandidate {
  id: string
  sourceKey: string
  name: string
  transport: 'stdio' | 'http' | 'unsupported'
  supported: boolean
  command?: string | null
  args: string[]
  url?: string | null
  credentialRef?: string | null
  sourceEnvVar?: string | null
  keyEnvName?: string | null
  envReady: boolean
  requiresEnvSetup: boolean
  hasRedactedSecrets: boolean
  enabledOnImport: false
  eligible: boolean
  reason?: string | null
  existingServerId?: string | null
  existingServerName?: string | null
}

export interface OrcaImportSshHostCandidate {
  id: string
  sourceId?: string | null
  name: string
  address: string
  port: number
  user: string
  auth: 'key' | 'agent'
  identityFile?: string | null
  credentialRef?: string | null
  eligible: boolean
  reason?: string | null
  existingHostId?: string | null
  existingHostName?: string | null
}

export interface OrcaImportSkillCandidate {
  id: string
  sourcePath: string
  sourceKind: 'bot' | 'global'
  botId?: string | null
  key?: string | null
  name: string
  description?: string | null
  eligible: boolean
  reason?: string | null
  existingSkillId?: string | null
  existingSkillName?: string | null
}

export interface OrcaImportBotCandidate {
  id: string
  sourceId?: string | null
  name: string
  agent?: string | null
  folder?: string | null
  paused?: boolean | null
  bio: string
  eligible: boolean
  reason?: string | null
  existingBotId?: string | null
  existingBotName?: string | null
}

export type OrcaImportAutomationSchedule = 'daily' | 'weekdays' | 'weekly' | 'hourly' | 'custom'

export interface OrcaImportAutomationCandidate {
  id: string
  sourceId?: string | null
  name: string
  agentId?: string | null
  instruction?: string | null
  schedule?: OrcaImportAutomationSchedule | null
  at?: string | null
  weekday?: number | null
  dtstart?: string | null
  timeZone?: string | null
  precheckCommand?: string | null
  rrule?: string | null
  sourceEnabled?: boolean | null
  orcaProjectId?: string | null
  projectPath?: string | null
  projectId?: string | null
  projectName?: string | null
  ownerId?: string | null
  ownerVersion?: number | null
  ownerName?: string | null
  eligible: boolean
  reason?: string | null
  existingAutomationId?: string | null
  existingAutomationName?: string | null
}

export interface OrcaImportPluginContribution {
  kind: string
  name: string
  detail?: string
}

export interface OrcaImportPluginMcpServer {
  name: string
  transport: 'stdio' | 'http'
  command?: string | null
  args: string[]
  url?: string | null
  envKeys: string[]
}

export interface OrcaImportPluginCandidate {
  id: string
  pluginKey: string
  orcaPluginKey: string
  name: string
  version: string
  publisher?: string | null
  description?: string | null
  execution?: string | null
  hasCode: boolean
  sourcePath: string
  contributions: OrcaImportPluginContribution[]
  mcpServers: OrcaImportPluginMcpServer[]
  eligible: boolean
  reason?: string | null
  existingPluginId?: string | null
  existingPluginName?: string | null
}

export interface OrcaImportSessionCandidate {
  id: string
  sourceKey: string
  sourcePath: string
  sessionId: string
  title: string
  provider?: string | null
  workspacePath?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  messageCount: number
  importableMessageCount: number
  eligible: boolean
  reason?: string | null
  existingConversationId?: string | null
}

export interface OrcaImportDetection {
  detected: boolean
  sources: {
    orcaProfiles: OrcaImportProfileSource[]
    opencodeConfigs: OrcaImportConfigSource[]
  }
  skillSources?: OrcaImportSkillSource[]
  warnings: string[]
  projects: OrcaImportProjectCandidate[]
  providers: OrcaImportProviderCandidate[]
  mcpServers?: OrcaImportMcpServerCandidate[]
  sshHosts?: OrcaImportSshHostCandidate[]
  skills?: OrcaImportSkillCandidate[]
  bots?: OrcaImportBotCandidate[]
  automations?: OrcaImportAutomationCandidate[]
  plugins?: OrcaImportPluginCandidate[]
  sessions?: OrcaImportSessionCandidate[]
}

export type OrcaImportResultKind =
  | 'project'
  | 'provider'
  | 'mcp_server'
  | 'ssh_host'
  | 'skill'
  | 'bot'
  | 'automation'
  | 'plugin'
  | 'session'

export interface OrcaImportResultItem {
  kind: OrcaImportResultKind
  id: string
  name: string
  status: 'imported' | 'skipped' | 'failed'
  code?: string | null
  message?: string | null
  projectId?: string | null
  providerId?: string | null
  credentialState?: string | null
  credentialReason?: string | null
  keyEnvName?: string | null
  urlEnvName?: string | null
  suggestedModels?: string[]
  mcpServerId?: string | null
  sshHostId?: string | null
  skillId?: string | null
  botId?: string | null
  automationId?: string | null
  pluginId?: string | null
  conversationId?: string | null
}

export interface OrcaImportSelection {
  projects?: Array<{ id: string; code?: string; name?: string }>
  providers?: Array<{ id: string; name?: string; credentialRef?: string | null }>
  mcpServers?: Array<{ id: string; name?: string }>
  sshHosts?: Array<{ id: string; name?: string }>
  skills?: Array<{ id: string; name?: string }>
  bots?: Array<{ id: string; name?: string }>
  automations?: Array<{ id: string; name?: string }>
  plugins?: Array<{ id: string; name?: string }>
  sessions?: Array<{ id: string; name?: string }>
}

export interface OrcaImportResponse {
  results: OrcaImportResultItem[]
}

export interface StudioProfileItem {
  id: string
  version: number
  kind: StudioProfileKind
  name: string
  bio: string
  instructions?: string | null
  glyph?: string | null
  harness?: StudioProfileHarness | null
  modelId?: string | null
  reasoningEffort?: StudioReasoningEffort | null
  template?: StudioBotTemplate | null
  enabled: boolean
  tools?: StudioBotTool[]
  projectIds?: string[]
  command?: string | null
  args?: string[]
  cwd?: string | null
  permission?: StudioAgentPermission | null
  /** False: command/args/cwd are display-only and never executed by V5. */
  launchConfigApplied?: boolean
  displayOnlyFields?: string[]
  createdAt?: string
  updatedAt?: string
}

export interface StudioProfileInput {
  kind: StudioProfileKind
  name: string
  bio: string
  instructions?: string | null
  glyph?: string | null
  harness?: StudioProfileHarness | null
  modelId?: string | null
  reasoningEffort?: StudioReasoningEffort | null
  template?: StudioBotTemplate | null
  enabled?: boolean
  command?: string | null
  args?: string[]
  cwd?: string | null
  permission?: StudioAgentPermission | null
  tools?: StudioBotTool[]
  projectIds?: string[]
}

export interface StudioProfileUpdateInput extends Partial<StudioProfileInput> {
  expectedVersion: number
}

export interface StudioProfileRequestItem {
  id: string
  version: number
  projectId: string | null
  path: string
  question: string
  options: string[]
  state: string
  conversationId: string | null
}

export interface StudioProfileAnswerResult {
  conversationId: string
  turnId: string
  state: string
}

export function listStudioProviders(): Promise<{ items: StudioProviderItem[] }> {
  return request('/studio/providers')
}

export function createStudioProvider(
  payload: StudioProviderInput,
  idempotencyKey?: string,
): Promise<{ item: StudioProviderItem; catalogRevision?: number }> {
  return request('/studio/providers', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function updateStudioProvider(
  providerId: string,
  payload: StudioProviderUpdateInput,
  idempotencyKey?: string,
): Promise<{ item: StudioProviderItem; catalogRevision?: number }> {
  return request(`/studio/providers/${encodeURIComponent(providerId)}`, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function deleteStudioProvider(
  providerId: string,
  expectedVersion: number,
  idempotencyKey?: string,
): Promise<{ removed?: boolean; catalogRevision?: number }> {
  return request(`/studio/providers/${encodeURIComponent(providerId)}`, {
    method: 'DELETE',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify({ expectedVersion }),
  })
}

export function testStudioProvider(
  providerId: string,
  idempotencyKey?: string,
): Promise<StudioProviderTestResult> {
  return request(`/studio/providers/${encodeURIComponent(providerId)}/test`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify({}),
  })
}

export function probeStudioProvider(
  providerId: string,
  payload: { expectedVersion?: number } = {},
  idempotencyKey?: string,
): Promise<StudioProviderProbeResult> {
  return request(`/studio/providers/${encodeURIComponent(providerId)}/probe`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function importStudioProviderModels(
  providerId: string,
  payload: { expectedVersion: number; probeId: string; codes: string[] },
  idempotencyKey?: string,
): Promise<{ items: StudioCatalogModelItem[]; skipped: number; catalogRevision?: number }> {
  return request(`/studio/providers/${encodeURIComponent(providerId)}/import`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function detectOrcaImport(): Promise<OrcaImportDetection> {
  return request('/studio/import/orca')
}

export function importFromOrca(
  payload: OrcaImportSelection,
  idempotencyKey?: string,
): Promise<OrcaImportResponse> {
  return request('/studio/import/orca', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function listStudioModels(): Promise<{
  items: StudioCatalogModelItem[]
  catalogRevision?: number
  nextCursor?: string | null
}> {
  return request('/studio/models')
}

export function createStudioModel(
  payload: StudioCatalogModelInput,
  idempotencyKey?: string,
): Promise<{ item: StudioCatalogModelItem; catalogRevision?: number }> {
  return request('/studio/models', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function updateStudioModel(
  modelId: string,
  payload: StudioCatalogModelUpdateInput,
  idempotencyKey?: string,
): Promise<{ item: StudioCatalogModelItem; catalogRevision?: number }> {
  return request(`/studio/models/${encodeURIComponent(modelId)}`, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function probeStudioModel(
  modelId: string,
  payload: { version: number },
  idempotencyKey?: string,
): Promise<{ model: StudioCatalogModelItem; catalogRevision?: number }> {
  return request(`/studio/models/${encodeURIComponent(modelId)}/probe`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function listStudioProfiles(query: { kind?: StudioProfileKind; q?: string } = {}): Promise<{
  items: StudioProfileItem[]
  nextCursor?: string | null
}> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  const suffix = params.size ? `?${params.toString()}` : ''
  return request(`/studio/profiles${suffix}`)
}

export function getStudioProfile(profileId: string): Promise<{ item: StudioProfileItem }> {
  return request(`/studio/profiles/${encodeURIComponent(profileId)}`)
}

export function createStudioProfile(
  payload: StudioProfileInput,
  idempotencyKey?: string,
): Promise<{ item: StudioProfileItem; catalogRevision?: number }> {
  return request('/studio/profiles', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function updateStudioProfile(
  profileId: string,
  payload: StudioProfileUpdateInput,
  idempotencyKey?: string,
): Promise<{ item: StudioProfileItem; catalogRevision?: number }> {
  return request(`/studio/profiles/${encodeURIComponent(profileId)}`, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function deleteStudioProfile(
  profileId: string,
  expectedVersion: number,
  idempotencyKey?: string,
): Promise<{ removed?: boolean; catalogRevision?: number }> {
  return request(`/studio/profiles/${encodeURIComponent(profileId)}`, {
    method: 'DELETE',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify({ expectedVersion }),
  })
}

export function listStudioProfileRequests(profileId: string): Promise<{
  items: StudioProfileRequestItem[]
  nextCursor?: string | null
}> {
  return request(`/studio/profiles/${encodeURIComponent(profileId)}/requests`)
}

export function answerStudioProfileRequest(
  profileId: string,
  requestId: string,
  payload: { expectedVersion: number; optionId: string | number },
  idempotencyKey?: string,
): Promise<StudioProfileAnswerResult> {
  return request(
    `/studio/profiles/${encodeURIComponent(profileId)}/requests/${encodeURIComponent(requestId)}/answer`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
      body: JSON.stringify(payload),
    },
  )
}

export function listStudioGroups(): Promise<{ items: StudioGroupRoomItem[] }> {
  return request('/studio/groups')
}

export function getStudioGroup(conversationId: string): Promise<{ item: StudioGroupRoomItem }> {
  return request(`/studio/groups/${encodeURIComponent(conversationId)}`)
}

export function createStudioGroup(
  payload: { name?: string; memberIds: string[] },
  idempotencyKey?: string,
): Promise<{ item: StudioGroupRoomItem }> {
  return request('/studio/groups', {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function updateStudioGroup(
  conversationId: string,
  payload: { expectedVersion: number; name?: string; memberIds?: string[] },
  idempotencyKey?: string,
): Promise<{ item: StudioGroupRoomItem }> {
  return request(`/studio/groups/${encodeURIComponent(conversationId)}`, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify(payload),
  })
}

export function deleteStudioGroup(
  conversationId: string,
  expectedVersion: number,
  idempotencyKey?: string,
): Promise<{ removed: boolean; conversationId: string }> {
  return request(`/studio/groups/${encodeURIComponent(conversationId)}`, {
    method: 'DELETE',
    headers: { 'Idempotency-Key': studioWriteKey(idempotencyKey) },
    body: JSON.stringify({ expectedVersion }),
  })
}

export function getHarnessDescriptors(force = false) {
  return request<{ items: HarnessDescriptor[] }>(`/harnesses${force ? '?force=1' : ''}`)
}

// ---------------------------------------------------- Studio MCP resources & prompts
// Operator-only POST endpoints on the MCP server detail. They reuse the pooled
// MCP session, require expectedVersion, and never execute a tool.

export interface StudioMcpResourceItem {
  uri: string
  name: string
  description: string
  mimeType?: string
}

export interface StudioMcpResourceList {
  protocolVersion: string
  truncated: boolean
  resources: StudioMcpResourceItem[]
}

export interface StudioMcpResourceContentItem {
  uri: string
  kind: 'text' | 'blob'
  mimeType?: string
  text?: string
  blobPreview?: string
  blobBytes?: number
  truncated: boolean
}

export interface StudioMcpResourceRead {
  protocolVersion: string
  truncated: boolean
  contents: StudioMcpResourceContentItem[]
}

export interface StudioMcpPromptArgument {
  name: string
  description: string
  required: boolean
}

export interface StudioMcpPromptItem {
  name: string
  description: string
  arguments: StudioMcpPromptArgument[]
}

export interface StudioMcpPromptList {
  protocolVersion: string
  truncated: boolean
  prompts: StudioMcpPromptItem[]
}

export interface StudioMcpPromptContentPart {
  type: string
  truncated: boolean
  omitted?: boolean
  uri?: string
  mimeType?: string
  text?: string
}

export interface StudioMcpPromptMessage {
  role: string
  truncated: boolean
  content: StudioMcpPromptContentPart[]
}

export interface StudioMcpPromptGet {
  protocolVersion: string
  description: string
  truncated: boolean
  messages: StudioMcpPromptMessage[]
}

function studioMcpRead<T>(
  serverId: string,
  action: string,
  body: Record<string, unknown>,
): Promise<T> {
  return request<T>(`/studio/mcp-servers/${encodeURIComponent(serverId)}/${action}`, {
    method: 'POST',
    headers: { 'Idempotency-Key': studioWriteKey() },
    body: JSON.stringify(body),
  })
}

export function listStudioMcpResources(
  serverId: string,
  expectedVersion: number,
): Promise<StudioMcpResourceList> {
  return studioMcpRead(serverId, 'resources/list', { expectedVersion })
}

export function readStudioMcpResource(
  serverId: string,
  expectedVersion: number,
  uri: string,
): Promise<StudioMcpResourceRead> {
  return studioMcpRead(serverId, 'resources/read', { expectedVersion, uri })
}

export function listStudioMcpPrompts(
  serverId: string,
  expectedVersion: number,
): Promise<StudioMcpPromptList> {
  return studioMcpRead(serverId, 'prompts/list', { expectedVersion })
}

export function getStudioMcpPrompt(
  serverId: string,
  expectedVersion: number,
  name: string,
  promptArguments: Record<string, string> = {},
): Promise<StudioMcpPromptGet> {
  return studioMcpRead(serverId, 'prompts/get', {
    expectedVersion,
    name,
    arguments: promptArguments,
  })
}

export function apiErrorMessage(error: unknown, locale: 'zh' | 'en'): string {
  if (error instanceof ApiClientError) {
    return locale === 'en' ? error.messageEn ?? error.message : error.message
  }
  if (error instanceof Error) return error.message
  return locale === 'en' ? 'Unexpected request failure.' : '请求失败，请稍后重试。'
}
