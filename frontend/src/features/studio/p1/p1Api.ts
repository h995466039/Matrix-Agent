/* Matrix Studio P1 frontend API helper (Evidence/Plan, Spaces, Workflows/Automations).
 * Self-contained: does not import the private request() in src/api.ts.
 * All paths are relative to the /api/v1 base. */

export type P1Locale = 'zh' | 'en'

const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1').replace(/\/+$/, '')
const TOKEN_KEY = 'relay.token'

export function getP1AuthToken(): string {
  const fromEnv = ((import.meta.env.VITE_RELAY_TOKEN as string | undefined) ?? '').trim()
  if (fromEnv) return fromEnv
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function newIdempotencyKey(prefix = 'p1'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through to time/random key
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function normalizeIdempotencyKey(raw: string | undefined): string {
  const cleaned = (raw ?? '').replace(/[^\x21-\x7e]/g, '').slice(0, 128)
  return cleaned.length > 0 ? cleaned : newIdempotencyKey()
}

export class StudioP1ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(
    status: number,
    failure: { code?: string; message?: string; messageEn?: string; details?: unknown },
  ) {
    super(failure.message ?? failure.code ?? `HTTP ${status}`)
    this.name = 'StudioP1ApiError'
    this.status = status
    this.code = failure.code ?? 'REQUEST_FAILED'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

interface P1FailureShape {
  code?: string
  message?: string
  messageEn?: string
  details?: unknown
}

interface P1Envelope<T> {
  ok?: boolean
  data?: T
  error?: P1FailureShape
}

function invalidResponse(status: number): StudioP1ApiError {
  return new StudioP1ApiError(status, {
    code: 'INVALID_RESPONSE',
    message: `后端返回了非 JSON 响应（HTTP ${status}）。`,
    messageEn: `Backend returned a non-JSON response (HTTP ${status}).`,
  })
}

export function p1ErrorMessage(error: unknown, locale: P1Locale): string {
  if (error instanceof StudioP1ApiError) {
    const base = locale === 'en' ? error.messageEn ?? error.message : error.message
    const meta: string[] = []
    if (error.code) meta.push(error.code)
    if (error.status > 0) meta.push(`HTTP ${error.status}`)
    return meta.length > 0 ? `${base} [${meta.join(' · ')}]` : base
  }
  if (error instanceof Error) return error.message
  return locale === 'en' ? 'Request failed; please try again.' : '请求失败，请稍后重试。'
}

/** Local request helper: Bearer auth + JSON envelope unwrapping. */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getP1AuthToken()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value
    })
  }

  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, headers })
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : String(caught)
    throw new StudioP1ApiError(0, {
      code: 'NETWORK_ERROR',
      message: `网络请求失败：${detail}`,
      messageEn: `Network request failed: ${detail}`,
    })
  }

  const text = await response.text()
  let payload: P1Envelope<T>
  try {
    payload = JSON.parse(text) as P1Envelope<T>
  } catch {
    throw invalidResponse(response.status)
  }
  if (!payload || typeof payload !== 'object') throw invalidResponse(response.status)
  if (payload.ok !== true) {
    throw new StudioP1ApiError(
      response.status,
      payload.error ?? {
        code: 'REQUEST_FAILED',
        message: `请求失败（HTTP ${response.status}）。`,
        messageEn: `Request failed (HTTP ${response.status}).`,
      },
    )
  }
  if (!response.ok) {
    throw new StudioP1ApiError(response.status, {
      code: 'HTTP_ERROR',
      message: `请求失败（HTTP ${response.status}）。`,
      messageEn: `Request failed (HTTP ${response.status}).`,
    })
  }
  return payload.data as T
}

function withQuery(
  path: string,
  query: Record<string, string | number | undefined | null>,
): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value.trim() === '') continue
    params.set(key, String(value))
  }
  const suffix = params.toString()
  return suffix ? `${path}?${suffix}` : path
}

async function writeRequest<T>(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': normalizeIdempotencyKey(idempotencyKey) },
    body: JSON.stringify(body ?? {}),
  })
}

function conversationPath(conversationId: string, suffix = ''): string {
  return `/studio/conversations/${encodeURIComponent(conversationId)}${suffix}`
}

// ---------------------------------------------------------------- projection

export interface P1ProjectionPlanStep {
  id: string
  projectId?: string
  projectCode?: string
  title?: string
  description?: string
  access?: string
  state?: string
  acceptanceState?: string
  acceptanceNote?: string
  acceptance?: string[]
  orderIndex?: number
  dependsOn?: string[]
  attemptId?: string | null
  blockedBy?: Array<{ reason?: string; sourceId?: string | null; resolveWhen?: string | null }>
}

export interface P1ProjectionPlan {
  id: string
  version: number
  state: string
  summary?: string
  digest: string
  authorized?: boolean
  authorizationId?: string
  authorizedAt?: string
  createdAt?: string
  steps?: P1ProjectionPlanStep[]
}

export interface P1ProjectionMember {
  id: string
  projectId: string
  projectCode: string
  projectName: string
  customAgentId?: string | null
  displayName?: string
  roleLabel?: string
  state?: string
}

export interface P1ProjectionAttempt {
  id: string
  runId: string
  attemptNo: number
  projectId: string
  outcome: string
  baseCommit: string
  headCommit: string | null
  harness?: string
  memberId?: string | null
  recoveryState?: string
  recoveryReviewState?: string
  recoveryRevision?: number
  startedAt?: string
  endedAt?: string | null
}

export interface P1DeliveryRevision {
  id: string
  conversationId?: string
  missionId?: string
  episode?: number
  revision: number
  planId?: string
  planVersion?: number
  state: string
  digest: string
  reportSeq?: number
  actionId?: string
  createdAt?: string
  updatedAt?: string
  acceptedAt?: string | null
  decidedAt?: string | null
  decidedBy?: string | null
  evidence?: Record<string, unknown>
}

export interface P1DeliveryDecision {
  id: string
  deliveryRevisionId?: string
  action?: string
  stepId?: string | null
  reason?: string
  actor?: string
  reportSeq?: number
  revisionDigest?: string
  createdAt?: string
}

export interface P1DeliveryGate {
  enabled?: boolean
  blockers?: string[]
  reportSeq?: number
  actionId?: string | null
}

export interface P1JointTestRunner {
  configured?: boolean
  valid?: boolean
  digest?: string | null
  reason?: string | null
}

export interface P1JointTestResultView {
  state?: string
  summary?: string
  checks?: Array<{ name?: string; passed?: boolean; detail?: string }>
  failureProjects?: string[]
  resultDigest?: string
}

export interface P1JointTestAttemptView {
  id: string
  state: string
  attempt?: number
  deliveryRevisionId?: string | null
  deliveryDigest?: string
  revision?: string
  error?: string
  failureProjects?: string[]
  result?: P1JointTestResultView | null
  startedAt?: string | null
  endedAt?: string | null
  createdAt?: string
}

export interface P1JointTestStatus {
  required: boolean
  requiredReason?: string
  runner?: P1JointTestRunner | null
  deliveryRevisionId?: string | null
  deliveryDigest?: string
  revision?: string
  projects?: Array<{ code?: string; runId?: string; attemptId?: string; commit?: string }>
  ready?: boolean
  blockers?: string[]
  state: string
  latest?: P1JointTestAttemptView | null
  history?: P1JointTestAttemptView[]
  canRun?: boolean
  canRerun?: boolean
  reason?: string | null
}

export interface P1PendingDecision {
  id?: string
  kind: 'case' | 'message' | 'decision' | 'approval' | (string & {})
  targetId: string
  title?: string
  body?: string
  state?: string
  blocking?: boolean
  projectCode?: string | null
  createdAt?: string
  actor?: string | null
  rejected?: boolean
  decision?: string
  resolution?: string
}

export interface P1RecoveryRecord {
  id?: string
  kind?: string
  note?: string
  actor?: string
  createdAt?: string
}

export interface P1RecoveryItem {
  attempt: P1ProjectionAttempt
  records?: P1RecoveryRecord[]
}

export interface P1TakeoverTarget {
  projectId: string
  projectCode?: string
  projectName?: string
  memberId?: string
  displayName?: string
  currentImpactRevision?: string
  activeTakeoverId?: string | null
}

export interface P1DispatchControl {
  id: string
  action?: string
  targetHoldId?: string | null
  reason?: string
  actor?: string
  createdAt?: string
}

export interface P1ProjectionItem {
  seq: number
  kind: string
  body?: string | null
  payload?: Record<string, unknown> | null
}

export interface P1Projection {
  conversation: {
    id: string
    title?: string
    titleEn?: string
    revision: number
    spaceId?: string | null
    state?: string
    primaryProjectId?: string | null
    kind?: string
    activeMissionId?: string | null
  }
  members: P1ProjectionMember[]
  attempts: P1ProjectionAttempt[]
  plan?: P1ProjectionPlan | null
  items?: P1ProjectionItem[]
  itemHighWater?: number
  activeHoldId?: string | null
  activeAttemptIds?: string[]
  dispatchControl?: P1DispatchControl | null
  deliveries?: P1DeliveryRevision[]
  currentDelivery?: P1DeliveryRevision | null
  deliveryDecisions?: P1DeliveryDecision[]
  deliveryGate?: P1DeliveryGate
  jointTest?: P1JointTestStatus
  decisions?: P1PendingDecision[]
  recovery?: P1RecoveryItem[]
  takeoverTargets?: P1TakeoverTarget[]
}

export function getConversationProjectionP1(conversationId: string): Promise<P1Projection> {
  return request<P1Projection>(`/conversations/${encodeURIComponent(conversationId)}`)
}

export type P1ConversationActionBody = { action: string } & Record<string, unknown>

/** Existing V5 conversation action endpoint (POST /conversations/:id/actions). */
export function performConversationAction(
  conversationId: string,
  body: P1ConversationActionBody,
  idempotencyKey?: string,
): Promise<Record<string, unknown>> {
  return writeRequest<Record<string, unknown>>(
    'POST',
    `/conversations/${encodeURIComponent(conversationId)}/actions`,
    body,
    idempotencyKey,
  )
}

// ----------------------------------------------------------- scope / evidence

export interface P1EvidenceFileItem {
  path: string
  sizeBytes: number | null
  binary: boolean
  change: string | null
}

export interface P1EvidenceFiles {
  projectId: string
  commit: string
  items: P1EvidenceFileItem[]
  nextCursor: string | null
}

export interface P1EvidenceFile {
  projectId: string
  path: string
  commit: string
  lines: Array<{ number: number; text: string }>
  nextLine: number | null
  truncated: boolean
  checksumSha256: string
}

export interface P1DiffRow {
  oldLine: number | null
  newLine: number | null
  kind: 'context' | 'add' | 'delete'
  text: string
}

export interface P1AttemptDiff {
  attemptId: string
  projectId: string
  path: string
  baseCommit: string
  commit: string
  patchHash: string
  rows: P1DiffRow[]
  nextCursor: string | null
}

export interface P1AttemptRecord {
  seq: number
  at: string
  kind: 'tool' | 'log' | 'check'
  tool: string | null
  command: string | null
  stream: 'stdout' | 'stderr' | null
  text: string
  exitCode: number | null
  durationMs: number | null
}

export interface P1AttemptRecords {
  attemptId: string
  runId: string
  projectId: string
  records: P1AttemptRecord[]
  nextAfter: number
  hasMore: boolean
  complete: boolean
}

export function getEvidenceFiles(
  conversationId: string,
  query: { projectId: string; commit: string; attemptId?: string; prefix?: string; cursor?: string; limit?: number },
): Promise<P1EvidenceFiles> {
  return request<P1EvidenceFiles>(
    withQuery(conversationPath(conversationId, '/evidence/files'), {
      projectId: query.projectId,
      commit: query.commit,
      attemptId: query.attemptId,
      prefix: query.prefix,
      cursor: query.cursor,
      limit: query.limit,
    }),
  )
}

export function getEvidenceFile(
  conversationId: string,
  query: { projectId: string; commit: string; path: string; startLine?: number; limit?: number },
): Promise<P1EvidenceFile> {
  return request<P1EvidenceFile>(
    withQuery(conversationPath(conversationId, '/evidence/file'), {
      projectId: query.projectId,
      commit: query.commit,
      path: query.path,
      startLine: query.startLine,
      limit: query.limit,
    }),
  )
}

export function getAttemptDiff(
  conversationId: string,
  attemptId: string,
  query: { path: string; patchHash: string; cursor?: string; limit?: number },
): Promise<P1AttemptDiff> {
  return request<P1AttemptDiff>(
    withQuery(
      conversationPath(conversationId, `/attempts/${encodeURIComponent(attemptId)}/diff`),
      { path: query.path, patchHash: query.patchHash, cursor: query.cursor, limit: query.limit },
    ),
  )
}

export function getAttemptRecords(
  conversationId: string,
  attemptId: string,
  query: { after?: number; limit?: number } = {},
): Promise<P1AttemptRecords> {
  return request<P1AttemptRecords>(
    withQuery(
      conversationPath(conversationId, `/attempts/${encodeURIComponent(attemptId)}/records`),
      { after: query.after, limit: query.limit },
    ),
  )
}

export interface P1PlanReturnBody {
  expectedConversationRevision: number
  planVersion: number
  digest: string
  reason: string
}

export interface P1PlanReturnResult {
  conversation: { id: string; revision: number; [key: string]: unknown }
  returnedPlanId: string
}

export function returnStudioPlan(
  conversationId: string,
  planId: string,
  body: P1PlanReturnBody,
  idempotencyKey?: string,
): Promise<P1PlanReturnResult> {
  return writeRequest<P1PlanReturnResult>(
    'POST',
    conversationPath(conversationId, `/plans/${encodeURIComponent(planId)}/return`),
    body,
    idempotencyKey,
  )
}

export interface P1AttemptRetryBody {
  expectedConversationRevision: number
  stepId: string
  planId: string
  planVersion: number
  digest: string
  reason: string
}

export interface P1AttemptRetryResult {
  retryId: string
  stepId: string
  previousAttemptId: string
  state: string
  conversationRevision: number
}

export function retryStudioAttempt(
  conversationId: string,
  attemptId: string,
  body: P1AttemptRetryBody,
  idempotencyKey?: string,
): Promise<P1AttemptRetryResult> {
  return writeRequest<P1AttemptRetryResult>(
    'POST',
    conversationPath(conversationId, `/attempts/${encodeURIComponent(attemptId)}/retry`),
    body,
    idempotencyKey,
  )
}

// -------------------------------------------------------------------- spaces

export type P1TargetKind = 'model' | 'engine' | 'agent' | 'bot' | 'team'

export interface P1TargetKey {
  kind: P1TargetKind
  id: string
  version: number
}

export type P1SpaceTreeMode = 'base' | 'space'

export interface P1SpaceMemberWorktree {
  worktreePath: string
  branch: string
  baseCommit: string
  exists: boolean
}

export interface P1SpaceMember {
  projectId: string
  target: P1TargetKey
  treeMode: P1SpaceTreeMode
  worktree?: P1SpaceMemberWorktree
}

export interface P1StudioSpace {
  id: string
  name: string
  version: number
  exchangeDir: string
  exchangeParentDir: string
  archivedAt: string | null
  members: P1SpaceMember[]
  /** Manually selected coordinator; null means built-in Matrix. */
  coordinator?: P1TargetKey | null
}

export interface P1CreateSpaceBody {
  name: string
  exchangeParentDir: string
  members: P1SpaceMember[]
  coordinator?: P1TargetKey | null
}

export interface P1ForkWorktree {
  projectId: string
  memberId: string
  worktreePath: string
  branch: string | null
  baseCommit: string | null
  headCommit: string | null
}

export interface P1ForkResult {
  conversation: { id: string; title?: string; titleEn?: string; revision: number; [key: string]: unknown }
  members?: P1ProjectionMember[]
  parentId: string
  throughSeq: number
  worktrees: P1ForkWorktree[]
}

export function listStudioSpacesP1(): Promise<{ items: P1StudioSpace[]; nextCursor?: string | null }> {
  return request<{ items: P1StudioSpace[]; nextCursor?: string | null }>('/studio/spaces')
}

export function createStudioSpaceP1(
  body: P1CreateSpaceBody,
  idempotencyKey?: string,
): Promise<{ item: P1StudioSpace }> {
  return writeRequest<{ item: P1StudioSpace }>('POST', '/studio/spaces', body, idempotencyKey)
}

export function bindStudioConversationSpace(
  conversationId: string,
  body: { expectedConversationRevision: number; space: { id: string; version: number } | null },
  idempotencyKey?: string,
): Promise<{
  conversation: { id: string; revision: number; [key: string]: unknown }
  members: P1ProjectionMember[]
  space: P1StudioSpace | null
}> {
  return writeRequest('PUT', conversationPath(conversationId, '/space'), body, idempotencyKey)
}

export function forkStudioConversation(
  conversationId: string,
  body: { expectedConversationRevision: number; throughSeq: number; title?: string },
  idempotencyKey?: string,
): Promise<P1ForkResult> {
  return writeRequest<P1ForkResult>('POST', conversationPath(conversationId, '/forks'), body, idempotencyKey)
}

// ----------------------------------------------------------------- workflows

export interface P1WorkflowScope {
  mode: 'auto' | 'conversation' | 'all' | 'selected'
  projectIds?: string[]
}

export interface P1WorkflowPlanBody {
  /** null for a draft-only preview, omitted for automatic conversation creation. */
  conversationId?: string | null
  goal: string
  spaceId?: string
  spaceVersion?: number
  scope: P1WorkflowScope
  workers: { mode: 'auto' | 'agent' | 'bot' | 'target'; target?: P1TargetKey }
  approval: 'auto' | 'before_summary' | 'none'
  execute: boolean
}

export interface P1WorkflowPlanResult {
  runId: string
  revision: number
  state: string
}

export interface P1WorkflowStepDef {
  id: string
  title: string
  owner: P1TargetKey
  projectId: string
  output: string
  dependsOn?: string[]
  gate?: boolean | string
}

export interface P1WorkflowDefinition {
  id: string
  name: string
  owner: P1TargetKey | null
  spaceId: string | null
  projectIds: string[]
  goal: string | null
  steps: P1WorkflowStepDef[]
  version: number
  state: string
  createdAt?: string
  updatedAt?: string
}

export interface P1CreateWorkflowBody {
  name: string
  owner: P1TargetKey
  spaceId?: string | null
  projectIds?: string[]
  goal?: string | null
  steps: P1WorkflowStepDef[]
}

export interface P1WorkflowRunAttempt {
  attemptId: string
  state: string
  inputs?: unknown[]
  messages?: Array<{ role?: string; text?: string; time?: string }>
  tools?: unknown[]
  output?: unknown
  error?: string | null
}

export interface P1WorkflowRunStep {
  stepId: string
  title?: string
  workerId?: string
  owner?: P1TargetKey
  projectId?: string
  dependsOn?: string[]
  gate?: boolean | string
  state: string
  attempts: P1WorkflowRunAttempt[]
  output?: unknown
  error?: string | null
}

export interface P1WorkflowRun {
  runId: string
  workflowId?: string | null
  definitionVersion?: number | null
  conversationId?: string | null
  preview?: boolean
  previewReason?: string | null
  goal?: string
  spaceId?: string | null
  spaceVersion?: number | null
  approval?: string
  execute?: boolean
  state: string
  revision: number
  steps: P1WorkflowRunStep[]
  dispatchCount?: number
  summary?: string | null
  error?: string | null
  createdAt?: string
  updatedAt?: string
  startedAt?: string | null
  endedAt?: string | null
}

export interface P1WorkflowRunEvent {
  seq: number
  runId: string
  revision: number
  kind: string
  stepId?: string
  attemptId?: string
  time: string
  text: string
}

export interface P1WorkflowRunActionBody {
  revision: number
  action: 'message' | 'retry' | 'pause' | 'resume' | 'stop' | 'approve' | 'reject'
  stepId?: string
  attemptId?: string
  message?: string
  reason?: string
}

export interface P1WorkflowRunActionResult {
  runId: string
  revision: number
  state: string
}

export interface P1LegacySpace {
  id: string
  name?: string
  projectIds?: string[]
}

export function listLegacySpaces(): Promise<{ items: P1LegacySpace[] }> {
  return request<{ items: P1LegacySpace[] }>('/spaces')
}

export function createStudioWorkflowPlan(
  body: P1WorkflowPlanBody,
  idempotencyKey?: string,
): Promise<P1WorkflowPlanResult> {
  return writeRequest<P1WorkflowPlanResult>('POST', '/studio/workflow-plans', body, idempotencyKey)
}

export function listStudioWorkflows(): Promise<{ items: P1WorkflowDefinition[]; nextCursor?: string | null }> {
  return request<{ items: P1WorkflowDefinition[]; nextCursor?: string | null }>('/studio/workflows')
}

export function createStudioWorkflow(
  body: P1CreateWorkflowBody,
  idempotencyKey?: string,
): Promise<{ item: P1WorkflowDefinition }> {
  return writeRequest<{ item: P1WorkflowDefinition }>('POST', '/studio/workflows', body, idempotencyKey)
}

export function createStudioWorkflowRun(
  workflowId: string,
  body: { expectedVersion: number; conversationId: string },
  idempotencyKey?: string,
): Promise<{ runId: string; revision: number; state: string; steps?: P1WorkflowRunStep[] }> {
  return writeRequest(
    'POST',
    `/studio/workflows/${encodeURIComponent(workflowId)}/runs`,
    body,
    idempotencyKey,
  )
}

export function getStudioWorkflowRun(runId: string): Promise<P1WorkflowRun> {
  return request<P1WorkflowRun>(`/studio/workflow-runs/${encodeURIComponent(runId)}`)
}

export function listStudioWorkflowRunEvents(
  runId: string,
  after = 0,
): Promise<{ items: P1WorkflowRunEvent[]; nextAfter: number }> {
  return request<{ items: P1WorkflowRunEvent[]; nextAfter: number }>(
    withQuery(`/studio/workflow-runs/${encodeURIComponent(runId)}/events`, { after }),
  )
}

export function applyStudioWorkflowRunAction(
  runId: string,
  body: P1WorkflowRunActionBody,
  idempotencyKey?: string,
): Promise<P1WorkflowRunActionResult> {
  return writeRequest<P1WorkflowRunActionResult>(
    'POST',
    `/studio/workflow-runs/${encodeURIComponent(runId)}/actions`,
    body,
    idempotencyKey,
  )
}

// --------------------------------------------------------------- automations

export type P1AutomationSchedule = 'weekdays' | 'daily' | 'weekly' | 'hourly' | 'manual' | 'custom'

export type P1SessionPermissionMode =
  | 'ask'
  | 'accept_edits'
  | 'approve_for_me'
  | 'full_access'

export interface P1AutomationPrecheck {
  command?: string
  timeout?: number
}

export type P1AutomationSshEngine = 'shell' | 'opencode' | 'pi' | 'dsh'

export interface P1AutomationSshConfig {
  projectId: string
  engine: P1AutomationSshEngine
  worktreeId?: string | null
  remotePath?: string | null
  approval?: boolean
  maxConcurrent?: number
}

export interface P1AutomationSshTask {
  taskId: string
  state: string
  exitCode?: number | null
  signal?: string | null
  reason?: string | null
  timedOut?: boolean
  output?: string
  truncated?: boolean
  seq?: number
  next?: number
}

export interface P1AutomationItem {
  id: string
  name: string
  owner: P1TargetKey
  spaceId: string | null
  projectIds: string[]
  instruction: string
  schedule: P1AutomationSchedule
  at: string
  weekday: number | null
  rrule?: string | null
  dtstart?: string | null
  timeZone: string
  enabled: boolean
  precheck: P1AutomationPrecheck | null
  timeout: number
  reuse: boolean
  sessionPermission?: P1SessionPermissionMode | null
  ssh?: P1AutomationSshConfig | null
  version: number
  nextRunAt: string | null
  nextRunTimes?: string[]
  lastRunAt: string | null
  createdAt?: string
  updatedAt?: string
}

export interface P1CreateAutomationBody {
  name: string
  owner: P1TargetKey
  spaceId?: string | null
  projectIds?: string[]
  instruction: string
  schedule: P1AutomationSchedule
  at?: string
  weekday?: number | null
  rrule?: string | null
  dtstart?: string | null
  timeZone: string
  enabled?: boolean
  precheck?: P1AutomationPrecheck | null
  timeout?: number
  reuse?: boolean
  sessionPermission?: P1SessionPermissionMode | null
  ssh?: P1AutomationSshConfig | null
}

export interface P1AutomationRun {
  runId: string
  automationId?: string
  definitionVersion?: number
  trigger?: string
  state: string
  preview?: boolean
  retryAttempt?: number
  retryOfRunId?: string | null
  scheduledAt?: string
  precheckResult?: { exitCode?: number | null; timedOut?: boolean; durationMs?: number } | null
  conversationId?: string | null
  turnId?: string | null
  reused?: boolean
  error?: string | null
  sshTaskId?: string | null
  sshTask?: P1AutomationSshTask | null
  cancelRequestedAt?: string | null
  approvalRequired?: boolean
  approvalDecidedAt?: string | null
  approvalReason?: string | null
  startedAt?: string | null
  endedAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export function listStudioAutomations(): Promise<{ items: P1AutomationItem[]; nextCursor?: string | null }> {
  return request<{ items: P1AutomationItem[]; nextCursor?: string | null }>('/studio/automations')
}

export function createStudioAutomation(
  body: P1CreateAutomationBody,
  idempotencyKey?: string,
): Promise<{ item: P1AutomationItem }> {
  return writeRequest<{ item: P1AutomationItem }>('POST', '/studio/automations', body, idempotencyKey)
}

export function runStudioAutomation(
  automationId: string,
  body: { expectedVersion: number; dryRun: boolean },
  idempotencyKey?: string,
): Promise<P1AutomationRun> {
  return writeRequest<P1AutomationRun>(
    'POST',
    `/studio/automations/${encodeURIComponent(automationId)}/runs`,
    body,
    idempotencyKey,
  )
}

export function listStudioAutomationRuns(
  automationId: string,
): Promise<{ items: P1AutomationRun[]; nextCursor?: string | null }> {
  return request<{ items: P1AutomationRun[]; nextCursor?: string | null }>(
    `/studio/automations/${encodeURIComponent(automationId)}/runs`,
  )
}

export function cancelStudioAutomationRetry(
  automationId: string,
  runId: string,
  idempotencyKey?: string,
): Promise<{ run: P1AutomationRun }> {
  return writeRequest<{ run: P1AutomationRun }>(
    'POST',
    `/studio/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(runId)}/cancel-retry`,
    {},
    idempotencyKey,
  )
}

export function cancelStudioAutomationRun(
  automationId: string,
  runId: string,
  body: { reason?: string } = {},
  idempotencyKey?: string,
): Promise<{ run: P1AutomationRun }> {
  return writeRequest<{ run: P1AutomationRun }>(
    'POST',
    `/studio/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(runId)}/cancel`,
    body,
    idempotencyKey,
  )
}

export function decideStudioAutomationRunApproval(
  automationId: string,
  runId: string,
  body: { action: 'approve' | 'reject'; reason?: string },
  idempotencyKey?: string,
): Promise<{ run: P1AutomationRun }> {
  return writeRequest<{ run: P1AutomationRun }>(
    'POST',
    `/studio/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(runId)}/approval`,
    body,
    idempotencyKey,
  )
}
