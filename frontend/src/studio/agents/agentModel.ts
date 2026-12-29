/* Pure Agent catalog / session / timeline helpers (SPEC §5, §6.5, §8.2).
 * No runtime imports so `node --test` can import this module directly. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function listFrom<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (isRecord(raw)) {
    if (Array.isArray(raw.items)) return raw.items as T[]
    if (Array.isArray(raw.data)) return raw.data as T[]
  }
  return []
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

export interface AgentRuntimeCapabilities {
  chatModes: string[]
  terminal: boolean
  resume: boolean
  models: boolean
  streaming: boolean
  attachments: boolean
  supportedArgs: string[]
}

export interface AgentRuntimeModel {
  id: string
  label?: string
}

export interface AgentRuntime {
  agentId: string
  displayName: string
  source: string
  installed: boolean
  executablePath: string | null
  version: string | null
  authState: string
  capabilities: AgentRuntimeCapabilities
  models: AgentRuntimeModel[]
  defaultModel: string | null
  enabled: boolean
  error: string | null
  remediation: string | null
  detectedAt: string | null
  updatedAt: string | null
}

export interface AgentProfile {
  id: string
  agentId: string
  label: string
  homeMode: string
  homePath: string | null
  envRefs: string[]
  credentialRef: string | null
  isDefault: boolean
  createdAt?: string | null
  updatedAt?: string | null
}

export interface AgentSession {
  id: string
  spaceId: string | null
  projectId: string | null
  worktreePath: string | null
  worktreeId: string | null
  conversationId: string | null
  agentId: string
  profileId: string | null
  mode: string
  title: string
  state: string
  externalSessionId: string | null
  model: string | null
  effort: string | null
  pid: number | null
  launchArgv: string[]
  envKeys: string[]
  capabilities: Record<string, unknown>
  lastActivityAt: string | null
  lastReadSeq: number
  createdAt: string
  updatedAt: string
  endedAt: string | null
  exitCode: number | null
  error: string | null
  unread: boolean
  needsAttention: boolean
  runId: string | null
  role: string | null
  agentName: string | null
}

export interface AgentEvent {
  seq: number
  kind: string
  role: string
  payload: Record<string, unknown>
  createdAt: string
}

export interface AgentEventsResponse {
  items: AgentEvent[]
  nextAfter: number
  hasMore: boolean
}

export interface AgentMessage {
  id: string
  sessionId: string
  clientRequestId: string
  direction: 'in' | 'out' | string
  body: string
  attachments: unknown[]
  state: string
  error: string | null
  createdAt: string
  deliveredAt: string | null
  appliedAt: string | null
  source?: string
  raw?: boolean
}

export interface AgentTerminalChunk {
  seq: number
  data: string
}

export interface AgentTerminalSnapshot {
  output: string
  chunks: AgentTerminalChunk[]
  cursor: number
  nextCursor: number
  truncated: boolean
  reset: boolean
  state: string
  backend: string
  cols: number
  rows: number
  after?: number
}

export const AGENT_SESSION_STATES = [
  'starting',
  'running',
  'idle',
  'stopping',
  'stopped',
  'exited',
  'failed',
  'unknown',
] as const

export const ACTIVE_AGENT_STATES = new Set(['starting', 'running', 'idle', 'stopping'])
export const LIVE_TERMINAL_INPUT_STATES = new Set(['starting', 'running', 'idle'])
export const TERMINAL_AGENT_STATES = new Set(['exited', 'failed', 'stopped', 'unknown'])

function remediationText(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => remediationText(item))
      .filter((item): item is string => Boolean(item))
    return parts.length ? parts.join('；') : null
  }
  if (isRecord(raw)) {
    const keys = ['message', 'messageEn', 'hint', 'install', 'command', 'summary', 'description']
    const parts: string[] = []
    for (const key of keys) {
      const value = raw[key]
      if (typeof value === 'string' && value.trim()) parts.push(value.trim())
    }
    if (parts.length) return [...new Set(parts)].join(' · ')
  }
  return null
}

function errorTextOf(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (isRecord(raw)) {
    const message = str(raw.message).trim()
    const messageEn = str(raw.messageEn).trim()
    const code = str(raw.code).trim()
    if (message && messageEn && message !== messageEn) return `${message} (${messageEn})`
    return message || messageEn || code || null
  }
  return null
}

export function normalizeRuntimeModels(raw: unknown): AgentRuntimeModel[] {
  const result: AgentRuntimeModel[] = []
  const seen = new Set<string>()
  for (const item of asArray<unknown>(raw)) {
    let id = ''
    let label: string | undefined
    if (typeof item === 'string') id = item.trim()
    else if (isRecord(item)) {
      id = str(item.id ?? item.model ?? item.value).trim()
      label = nullableStr(item.label ?? item.name ?? item.displayName) ?? undefined
    }
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(label && label !== id ? { id, label } : { id })
  }
  return result
}

export function normalizeAgentRuntime(raw: unknown): AgentRuntime {
  const rec = asRecord(raw)
  const cap = asRecord(rec.capabilities ?? rec.capabilities_json)
  const chatModes = asArray<unknown>(cap.chatModes)
    .filter((item): item is string => typeof item === 'string')
  const supportedArgs = asArray<unknown>(cap.supportedArgs).filter(
    (item): item is string => typeof item === 'string',
  )
  const agentId = str(rec.agentId ?? rec.agent_id ?? rec.id)
  const installed = rec.installed === true
  const authState = str(rec.authState ?? rec.auth_state, 'unknown')
  const remediation =
    remediationText(rec.remediation) ??
    (installed
      ? authState === 'needs_login'
        ? 'CLI 已安装，请在终端中完成登录后重新探测。'
        : null
      : '未在本机发现该 CLI，请安装并确保在 PATH 中可用，然后重新探测。')
  return {
    agentId,
    displayName: str(rec.displayName ?? rec.display_name ?? rec.name, agentId || 'Agent'),
    source: str(rec.source, 'builtin'),
    installed,
    executablePath: nullableStr(rec.executablePath ?? rec.executable_path),
    version: nullableStr(rec.version),
    authState,
    capabilities: {
      chatModes,
      terminal: cap.terminal !== false,
      resume: cap.resume === true,
      models: cap.models === true,
      streaming: cap.streaming === true,
      attachments: cap.attachments === true,
      supportedArgs,
    },
    models: normalizeRuntimeModels(rec.models ?? rec.models_json),
    defaultModel: nullableStr(rec.defaultModel ?? rec.default_model),
    enabled: rec.enabled !== false,
    error: errorTextOf(rec.error ?? rec.error_json),
    remediation,
    detectedAt: nullableStr(rec.detectedAt ?? rec.detected_at),
    updatedAt: nullableStr(rec.updatedAt ?? rec.updated_at),
  }
}

export function normalizeAgentRuntimeList(raw: unknown): {
  items: AgentRuntime[]
  refreshedAt: string | null
} {
  const rec = asRecord(raw)
  const source = Array.isArray(raw) ? raw : rec.items ?? rec.runtimes ?? []
  return {
    items: asArray<unknown>(source).map(normalizeAgentRuntime),
    refreshedAt: nullableStr(rec.refreshedAt ?? rec.refreshed_at),
  }
}

export function normalizeAgentProfile(raw: unknown): AgentProfile {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.profileId),
    agentId: str(rec.agentId ?? rec.agent_id),
    label: str(rec.label, '默认配置'),
    homeMode: str(rec.homeMode ?? rec.home_mode, 'default'),
    homePath: nullableStr(rec.homePath ?? rec.home_path),
    envRefs: asArray<unknown>(rec.envRefs ?? rec.env_refs).filter(
      (item): item is string => typeof item === 'string',
    ),
    credentialRef: nullableStr(rec.credentialRef ?? rec.credential_ref),
    isDefault: rec.isDefault === true || rec.is_default === true,
    createdAt: nullableStr(rec.createdAt ?? rec.created_at),
    updatedAt: nullableStr(rec.updatedAt ?? rec.updated_at),
  }
}

export function normalizeAgentProfileList(raw: unknown): AgentProfile[] {
  return listFrom<unknown>(raw).map(normalizeAgentProfile)
}

export function normalizeAgentSession(raw: unknown): AgentSession {
  const rec = asRecord(raw)
  const cap = asRecord(rec.capabilities)
  const agentId = str(rec.agentId ?? rec.agent_id)
  const spaceId = nullableStr(rec.spaceId ?? rec.space_id)
  const projectId = nullableStr(rec.projectId ?? rec.project_id)
  return {
    id: str(rec.id ?? rec.sessionId ?? rec.session_id),
    spaceId,
    projectId,
    worktreePath: nullableStr(rec.worktreePath ?? rec.worktree_path),
    worktreeId: nullableStr(rec.worktreeId ?? rec.worktree_id),
    conversationId: nullableStr(rec.conversationId ?? rec.conversation_id),
    agentId,
    profileId: nullableStr(rec.profileId ?? rec.profile_id),
    mode: str(rec.mode, 'chat'),
    title: str(rec.title),
    state: str(rec.state, 'unknown'),
    externalSessionId: nullableStr(rec.externalSessionId ?? rec.external_session_id),
    model: nullableStr(rec.model),
    effort: nullableStr(rec.effort),
    pid: numOrNull(rec.pid),
    launchArgv: asArray<unknown>(rec.launchArgv ?? rec.launch_argv).filter(
      (item): item is string => typeof item === 'string',
    ),
    envKeys: asArray<unknown>(rec.envKeys ?? rec.env_keys).filter(
      (item): item is string => typeof item === 'string',
    ),
    capabilities: cap,
    lastActivityAt: nullableStr(rec.lastActivityAt ?? rec.last_activity_at),
    lastReadSeq: numOrNull(rec.lastReadSeq ?? rec.last_read_seq) ?? 0,
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    endedAt: nullableStr(rec.endedAt ?? rec.ended_at),
    exitCode: numOrNull(rec.exitCode ?? rec.exit_code),
    error: errorTextOf(rec.error ?? rec.error_json),
    unread: rec.unread === true,
    needsAttention: rec.needsAttention === true,
    runId: nullableStr(rec.runId ?? rec.run_id ?? cap.runId),
    role: nullableStr(rec.role ?? cap.role),
    agentName: nullableStr(rec.agentName ?? rec.agent_name),
  }
}

export function normalizeAgentSessionList(raw: unknown): {
  items: AgentSession[]
  nextCursor: string | null
} {
  const rec = asRecord(raw)
  const items = listFrom<unknown>(raw).map(normalizeAgentSession)
  return {
    items,
    nextCursor:
      typeof rec.nextCursor === 'string'
        ? rec.nextCursor
        : typeof rec.next_cursor === 'string'
          ? rec.next_cursor
          : null,
  }
}

export function normalizeAgentEvent(raw: unknown): AgentEvent {
  const rec = asRecord(raw)
  let payload: Record<string, unknown>
  if (isRecord(rec.payload)) payload = rec.payload
  else if (typeof rec.payload === 'string') {
    try {
      const parsed = JSON.parse(rec.payload) as unknown
      payload = isRecord(parsed) ? parsed : { text: rec.payload }
    } catch {
      payload = { text: rec.payload }
    }
  } else {
    const { seq: _seq, id: _id, kind: _kind, role: _role, createdAt: _createdAt, ...rest } = rec
    payload = rest
  }
  const seq = numOrNull(rec.seq ?? rec.id) ?? 0
  return {
    seq,
    kind: str(rec.kind, 'message'),
    role: str(rec.role, 'system'),
    payload,
    createdAt: str(rec.createdAt ?? rec.created_at),
  }
}

export function normalizeAgentEventsResponse(raw: unknown): AgentEventsResponse {
  const rec = asRecord(raw)
  const items = listFrom<unknown>(raw).map(normalizeAgentEvent)
  const maxSeq = items.reduce((max, item) => Math.max(max, item.seq), 0)
  return {
    items,
    nextAfter: numOrNull(rec.nextAfter ?? rec.next_after ?? rec.cursor) ?? maxSeq,
    hasMore: rec.hasMore === true || rec.has_more === true,
  }
}

export function normalizeAgentMessage(raw: unknown): AgentMessage {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.messageId),
    sessionId: str(rec.sessionId ?? rec.session_id),
    clientRequestId: str(rec.clientRequestId ?? rec.client_request_id),
    direction: str(rec.direction, 'in'),
    body: str(rec.body ?? rec.text),
    attachments: asArray<unknown>(rec.attachments),
    state: str(rec.state, 'delivered'),
    error: errorTextOf(rec.error),
    createdAt: str(rec.createdAt ?? rec.created_at),
    deliveredAt: nullableStr(rec.deliveredAt ?? rec.delivered_at),
    appliedAt: nullableStr(rec.appliedAt ?? rec.applied_at),
    ...(typeof rec.source === 'string' ? { source: rec.source } : {}),
    ...(rec.raw === true ? { raw: true } : {}),
  }
}

export function normalizeAgentTerminalSnapshot(raw: unknown): AgentTerminalSnapshot {
  const outer = asRecord(raw)
  const snapshot = isRecord(outer.snapshot)
    ? outer.snapshot
    : isRecord(outer.terminal)
      ? outer.terminal
      : outer
  const chunks = asArray<unknown>(snapshot.chunks)
    .map((chunk) => {
      const rec = asRecord(chunk)
      return { seq: numOrNull(rec.seq) ?? 0, data: str(rec.data) }
    })
    .filter((chunk) => chunk.seq > 0 || chunk.data !== '')
  const cursor = numOrNull(snapshot.cursor) ?? 0
  const nextCursor = numOrNull(snapshot.nextCursor ?? snapshot.next_cursor ?? snapshot.cursor) ?? cursor
  return {
    output: str(snapshot.output),
    chunks,
    cursor,
    nextCursor,
    truncated: snapshot.truncated === true,
    reset: snapshot.reset === true,
    state: str(snapshot.state, 'unknown'),
    backend: str(snapshot.backend, 'pty'),
    cols: numOrNull(snapshot.cols) ?? 120,
    rows: numOrNull(snapshot.rows) ?? 32,
    ...(numOrNull(snapshot.after) != null ? { after: numOrNull(snapshot.after) as number } : {}),
  }
}

/* ------------------------------- State helpers ------------------------------ */

export function agentStateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'idle':
      return '空闲'
    case 'exiting':
      return '正在退出'
    case 'exited':
      return '已退出'
    case 'failed':
      return '失败'
    case 'stopping':
      return '停止中'
    case 'stopped':
      return '已停止'
    case 'unknown':
      return '未知'
    default:
      return state || '未知'
  }
}

export type AgentStateTone = 'ok' | 'warn' | 'info' | 'muted' | 'danger'

export function agentStateTone(state: string): AgentStateTone {
  switch (state) {
    case 'running':
      return 'ok'
    case 'starting':
    case 'stopping':
      return 'info'
    case 'idle':
      return 'warn'
    case 'failed':
      return 'danger'
    case 'unknown':
      return 'warn'
    default:
      return 'muted'
  }
}

export function isAgentActive(state: string): boolean {
  return ACTIVE_AGENT_STATES.has(state)
}

export function isAgentTerminal(state: string): boolean {
  return TERMINAL_AGENT_STATES.has(state)
}

export function canSendAgentMessage(stateOrSession: string | Pick<AgentSession, 'state'>): boolean {
  const state = typeof stateOrSession === 'string' ? stateOrSession : stateOrSession.state
  return !TERMINAL_AGENT_STATES.has(state)
}

export function canStopAgentSession(state: string): boolean {
  return state === 'starting' || state === 'running' || state === 'idle'
}

export function canRestartAgentSession(state: string): boolean {
  return state !== 'starting' && state !== 'stopping'
}

export function agentModeLabel(mode: string): string {
  return mode === 'terminal' ? '终端' : 'Chat'
}

export function agentEffortLabel(effort: string | null | undefined): string {
  switch (effort) {
    case 'low':
      return '低'
    case 'medium':
      return '中'
    case 'high':
      return '高'
    default:
      return effort || '默认'
  }
}

export function authStateLabel(state: string): string {
  switch (state) {
    case 'ready':
      return '已就绪'
    case 'needs_login':
      return '需要登录'
    case 'error':
      return '认证异常'
    default:
      return '未知'
  }
}

export function runtimeStatus(runtime: AgentRuntime): {
  available: boolean
  label: string
  detail: string
} {
  if (!runtime.installed) {
    return {
      available: false,
      label: '未安装',
      detail: runtime.remediation || '未在本机发现该 CLI。',
    }
  }
  if (!runtime.enabled) {
    return { available: false, label: '已停用', detail: '该运行时已在配置中停用。' }
  }
  if (runtime.authState === 'needs_login') {
    return {
      available: true,
      label: '需要登录',
      detail: 'CLI 已安装，但可能需要在终端中完成登录后才能正常使用。',
    }
  }
  if (runtime.error) {
    return { available: true, label: '探测异常', detail: runtime.error }
  }
  return {
    available: true,
    label: '可用',
    detail: runtime.version ? `版本 ${runtime.version}` : '已探测到可执行文件',
  }
}

export function runtimeModelIds(runtime: AgentRuntime | null | undefined): string[] {
  return runtime ? runtime.models.map((model) => model.id) : []
}

export function agentDisplayName(
  session: Pick<AgentSession, 'agentId' | 'agentName'> | null | undefined,
  runtimes: AgentRuntime[] = [],
): string {
  if (!session) return 'Agent'
  if (session.agentName) return session.agentName
  const runtime = runtimes.find((item) => item.agentId === session.agentId)
  return runtime?.displayName || session.agentId || 'Agent'
}

export function agentSessionTitle(
  session: Pick<AgentSession, 'title' | 'agentId' | 'id'> | null | undefined,
): string {
  if (!session) return 'Agent 会话'
  if (session.title.trim()) return session.title.trim()
  return `${session.agentId || 'Agent'} · ${session.id.slice(-8)}`
}

export function sessionNeedsAttention(session: AgentSession): boolean {
  if (session.needsAttention) return true
  if (session.state === 'failed' || session.state === 'unknown') return true
  if (session.unread) return true
  return false
}

export function runRoleLabel(role: string | null | undefined): string {
  switch (role) {
    case 'coordinator':
      return '协调者'
    case 'worker':
      return 'Worker'
    case 'observer':
      return '观察者'
    default:
      return role || '独立会话'
  }
}

/* --------------------------- Session list helpers -------------------------- */

export interface AgentSessionFilters {
  q: string
  agentId: string
  state: string
  spaceId: string
  projectId: string
  runId: string
}

export const DEFAULT_AGENT_SESSION_FILTERS: AgentSessionFilters = {
  q: '',
  agentId: '',
  state: '',
  spaceId: '',
  projectId: '',
  runId: '',
}

export function buildAgentSessionsQuery(
  filters: Partial<AgentSessionFilters>,
  limit = 60,
  cursor?: string | null,
): string {
  const merged = { ...DEFAULT_AGENT_SESSION_FILTERS, ...filters }
  const search = new URLSearchParams()
  if (merged.q.trim()) search.set('q', merged.q.trim())
  if (merged.agentId) search.set('agentId', merged.agentId)
  if (merged.state) search.set('state', merged.state)
  if (merged.spaceId) search.set('spaceId', merged.spaceId)
  if (merged.projectId) search.set('projectId', merged.projectId)
  if (merged.runId) search.set('runId', merged.runId)
  if (cursor?.trim()) search.set('cursor', cursor.trim())
  if (limit > 0) search.set('limit', String(limit))
  const text = search.toString()
  return text ? `?${text}` : ''
}

export function filterAgentSessions(
  sessions: AgentSession[],
  filters: Partial<AgentSessionFilters>,
): AgentSession[] {
  const merged = { ...DEFAULT_AGENT_SESSION_FILTERS, ...filters }
  const q = merged.q.trim().toLowerCase()
  return sessions
    .filter((session) => {
      if (merged.agentId && session.agentId !== merged.agentId) return false
      if (merged.state && session.state !== merged.state) return false
      if (merged.spaceId && session.spaceId !== merged.spaceId) return false
      if (merged.projectId && session.projectId !== merged.projectId) return false
      if (merged.runId && session.runId !== merged.runId) return false
      if (q) {
        const haystack = `${session.title} ${session.agentId} ${session.id} ${session.model ?? ''} ${session.worktreePath ?? ''}`.toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
    .toSorted((left, right) => {
      const leftAttention = sessionNeedsAttention(left) ? 0 : 1
      const rightAttention = sessionNeedsAttention(right) ? 0 : 1
      if (leftAttention !== rightAttention) return leftAttention - rightAttention
      const leftTime = Date.parse(left.lastActivityAt ?? left.updatedAt) || 0
      const rightTime = Date.parse(right.lastActivityAt ?? right.updatedAt) || 0
      return rightTime - leftTime
    })
}

/* ------------------------------ Timeline merge ----------------------------- */

export type TimelineRole = 'user' | 'assistant' | 'coordinator' | 'system' | 'tool'
export type TimelineSource = 'structured' | 'pty' | 'message' | 'event' | 'system' | 'unknown'

export interface AgentTimelineEntry {
  key: string
  kind: string
  role: TimelineRole
  authorLabel: string
  text: string
  source: TimelineSource
  sourceLabel: string
  unstructured: boolean
  createdAt: string
  seq: number | null
  messageId: string | null
  messageState: string | null
  rawKind: string
}

export interface AgentTimelineInput {
  events: AgentEvent[]
  messages: AgentMessage[]
  agentName?: string
}

export function timelineSourceLabel(source: TimelineSource): string {
  switch (source) {
    case 'structured':
      return '结构化输出'
    case 'pty':
      return 'PTY · 未结构化'
    case 'message':
      return '会话消息'
    case 'event':
      return '事件'
    case 'system':
      return '系统'
    default:
      return '来源未标注'
  }
}

function classifySource(rawSource: unknown, raw?: Record<string, unknown>): TimelineSource {
  const value =
    typeof rawSource === 'string'
      ? rawSource.trim().toLowerCase()
      : rawSource && typeof rawSource === 'object' && isRecord(rawSource)
        ? str(rawSource.kind ?? rawSource.type).trim().toLowerCase()
        : ''
  if (value === 'structured' || value === 'json' || value === 'ndjson' || value === 'hook') {
    return 'structured'
  }
  if (
    value === 'pty' ||
    value === 'terminal' ||
    value === 'raw' ||
    value === 'unstructured'
  ) {
    return 'pty'
  }
  if (value === 'event') return 'event'
  if (value === 'system') return 'system'
  if (value === 'message' && !raw) return 'message'
  if (raw?.raw === true || raw?.unstructured === true) return 'pty'
  if (raw?.structured === true) return 'structured'
  return 'unknown'
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value
    if (isRecord(value)) {
      const nested = firstString(
        value.body,
        value.text,
        value.content,
        value.message,
        value.summary,
        value.output,
      )
      if (nested) return nested
    }
  }
  return ''
}

function roleFromEventRole(role: string): TimelineRole {
  const normalized = role.toLowerCase()
  if (normalized === 'user' || normalized === 'human' || normalized === 'operator') return 'user'
  if (normalized === 'assistant' || normalized === 'agent') return 'assistant'
  if (normalized === 'coordinator') return 'coordinator'
  if (normalized === 'tool') return 'tool'
  return 'system'
}

function authorLabelFor(role: TimelineRole, agentName?: string): string {
  switch (role) {
    case 'user':
      return '用户'
    case 'assistant':
      return agentName || 'Agent'
    case 'coordinator':
      return agentName || '协调者'
    case 'tool':
      return '工具'
    default:
      return '系统'
  }
}

function makeEventEntry(
  event: AgentEvent,
  agentName?: string,
): AgentTimelineEntry | null {
  const payload = event.payload
  const nestedMessage = isRecord(payload.message) ? payload.message : null
  const createdAt = event.createdAt
  const base = {
    createdAt,
    seq: event.seq,
    messageId: null as string | null,
    messageState: null as string | null,
  }
  const rawKind = event.kind
  switch (event.kind) {
    case 'message': {
      const role = roleFromEventRole(
        event.role ||
          str(nestedMessage?.role ?? payload.role ?? (payload.direction === 'in' ? 'user' : 'assistant')),
      )
      const text = firstString(
        nestedMessage?.body,
        nestedMessage?.text,
        nestedMessage?.content,
        payload.body,
        payload.text,
        payload.content,
        payload.summary,
      )
      if (!text) return null
      const messageId =
        nullableStr(nestedMessage?.id) ??
        nullableStr(payload.messageId ?? payload.message_id ?? payload.id)
      const sourceRecord: Record<string, unknown> = nestedMessage
        ? { ...payload, ...nestedMessage }
        : payload
      const source = classifySource(
        nestedMessage?.source ?? payload.source ?? payload.format,
        sourceRecord,
      )
      const timelineRole: TimelineRole =
        role === 'system' && payload.fromKind === 'operator' ? 'user' : role
      return {
        ...base,
        key: event.seq > 0 ? `evt:${event.seq}` : `evt:${createdAt}:${text.slice(0, 16)}`,
        kind: 'message',
        role: timelineRole,
        authorLabel: authorLabelFor(
          timelineRole,
          timelineRole === 'coordinator' ? agentName || '协调者' : agentName,
        ),
        text,
        source,
        sourceLabel: timelineSourceLabel(source),
        unstructured: source === 'pty',
        messageId,
        messageState: nullableStr(payload.state ?? nestedMessage?.state),
        rawKind,
      }
    }
    case 'state': {
      const state = str(payload.state ?? payload.to)
      if (!state) return null
      const previous = nullableStr(payload.previousState ?? payload.previous_state ?? payload.from)
      const reason = nullableStr(payload.reason ?? payload.note)
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'state',
        role: 'system',
        authorLabel: '系统',
        text: `状态：${previous ? `${agentStateLabel(previous)} → ` : ''}${agentStateLabel(state)}${reason ? `（${reason}）` : ''}`,
        source: 'system',
        sourceLabel: timelineSourceLabel('system'),
        unstructured: false,
        rawKind,
      }
    }
    case 'status': {
      const status = str(payload.status ?? payload.state ?? payload.note ?? payload.text)
      if (!status) return null
      const note = nullableStr(payload.note)
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'status',
        role: 'system',
        authorLabel: '系统',
        text: `Agent 状态：${status}${note && note !== status ? ` · ${note}` : ''}`,
        source: 'system',
        sourceLabel: timelineSourceLabel('system'),
        unstructured: false,
        rawKind,
      }
    }
    case 'error': {
      const text =
        errorTextOf(payload.error) ||
        firstString(payload.message, payload.text, payload.error) ||
        '会话发生错误'
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'error',
        role: 'system',
        authorLabel: '系统',
        text: `错误：${text}`,
        source: 'system',
        sourceLabel: timelineSourceLabel('system'),
        unstructured: false,
        rawKind,
      }
    }
    case 'tool': {
      const name = str(payload.name ?? payload.tool ?? payload.toolName, '工具调用')
      const summary = firstString(payload.summary, payload.text, payload.input, payload.args)
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'tool',
        role: 'tool',
        authorLabel: '工具',
        text: summary ? `${name} · ${summary}` : name,
        source: 'structured',
        sourceLabel: timelineSourceLabel('structured'),
        unstructured: false,
        rawKind,
      }
    }
    case 'output': {
      const text = firstString(payload.text, payload.data, payload.output, payload.content)
      if (!text) return null
      const source = classifySource(payload.source ?? 'pty', payload)
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'output',
        role: 'assistant',
        authorLabel: authorLabelFor('assistant', agentName),
        text,
        source: source === 'structured' ? 'structured' : 'pty',
        sourceLabel: timelineSourceLabel(source === 'structured' ? 'structured' : 'pty'),
        unstructured: source !== 'structured',
        rawKind,
      }
    }
    case 'usage': {
      const input = numOrNull(payload.inputTokens ?? payload.input_tokens)
      const output = numOrNull(payload.outputTokens ?? payload.output_tokens)
      if (input == null && output == null) return null
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'usage',
        role: 'system',
        authorLabel: '系统',
        text: `用量：输入 ${input ?? '—'} tokens · 输出 ${output ?? '—'} tokens`,
        source: 'system',
        sourceLabel: timelineSourceLabel('system'),
        unstructured: false,
        rawKind,
      }
    }
    case 'hook': {
      const text = firstString(payload.summary, payload.text, payload.name, payload.event) || 'hook 事件'
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: 'hook',
        role: 'system',
        authorLabel: '系统',
        text,
        source: 'event',
        sourceLabel: timelineSourceLabel('event'),
        unstructured: false,
        rawKind,
      }
    }
    default: {
      const text = firstString(payload.text, payload.body, payload.message, payload.summary)
      if (!text) return null
      return {
        ...base,
        key: `evt:${event.seq}`,
        kind: event.kind || 'event',
        role: roleFromEventRole(event.role),
        authorLabel: authorLabelFor(roleFromEventRole(event.role), agentName),
        text,
        source: 'event',
        sourceLabel: timelineSourceLabel('event'),
        unstructured: false,
        rawKind,
      }
    }
  }
}

function makeMessageEntry(
  message: AgentMessage,
  agentName?: string,
): AgentTimelineEntry | null {
  if (!message.body) return null
  const incoming = message.direction === 'in'
  const role: TimelineRole = incoming ? 'user' : 'assistant'
  const rawSource = message.source ?? (message.raw ? 'pty' : undefined)
  const source = incoming
    ? rawSource
      ? classifySource(rawSource, { raw: message.raw === true })
      : 'message'
    : classifySource(rawSource, { raw: message.raw === true })
  return {
    key: `msg:${message.id}`,
    kind: 'message',
    role,
    authorLabel: authorLabelFor(role, agentName),
    text: message.body,
    source,
    sourceLabel: timelineSourceLabel(source),
    unstructured: !incoming && source === 'pty',
    createdAt: message.createdAt,
    seq: null,
    messageId: message.id,
    messageState: message.state || null,
    rawKind: 'message',
  }
}

/**
 * Merge structured/normalized session events with known message rows:
 * - Messages whose id is also present in a message event are shown once.
 * - Message events without an id are deduped against matching rows by
 *   direction/body/createdAt so PTY chat turns are not double displayed.
 * - Every entry keeps an honest source label (`structured`, `pty`, `unknown`).
 */
export function mergeAgentTimeline(input: AgentTimelineInput): AgentTimelineEntry[] {
  const { events, messages, agentName } = input
  const messageIds = new Set(messages.map((message) => message.id).filter(Boolean))
  const messageRequestIds = new Set(
    messages.map((message) => message.clientRequestId).filter(Boolean),
  )
  const messageSignatures = new Set(
    messages.map((message) => `${message.direction}|${message.body}|${message.createdAt}`),
  )
  const ordered: Array<{ entry: AgentTimelineEntry; order: number }> = []
  let order = 0
  const seenKeys = new Set<string>()

  for (const event of events) {
    const entry = makeEventEntry(event, agentName)
    if (!entry) continue
    if (entry.kind === 'message') {
      if (entry.messageId && messageIds.has(entry.messageId)) continue
      const payload = event.payload
      const nested = isRecord(payload.message) ? payload.message : null
      const requestId = nullableStr(
        nested?.clientRequestId ??
          nested?.client_request_id ??
          nested?.clientId ??
          nested?.client_id ??
          payload.clientRequestId ??
          payload.client_request_id ??
          payload.clientId ??
          payload.client_id,
      )
      if (requestId && messageRequestIds.has(requestId)) continue
      if (!entry.messageId) {
        const direction = entry.role === 'user' ? 'in' : 'out'
        const signature = `${direction}|${entry.text}|${entry.createdAt}`
        if (messageSignatures.has(signature)) continue
      }
    }
    if (seenKeys.has(entry.key)) continue
    seenKeys.add(entry.key)
    ordered.push({ entry, order: order++ })
  }

  for (const message of messages) {
    const entry = makeMessageEntry(message, agentName)
    if (!entry) continue
    if (seenKeys.has(entry.key)) continue
    seenKeys.add(entry.key)
    ordered.push({ entry, order: order++ })
  }

  const sorted = ordered.toSorted((left, right) => {
    const leftTime = Date.parse(left.entry.createdAt)
    const rightTime = Date.parse(right.entry.createdAt)
    const lt = Number.isFinite(leftTime) ? leftTime : 0
    const rt = Number.isFinite(rightTime) ? rightTime : 0
    if (lt !== rt) return lt - rt
    const ls = left.entry.seq
    const rs = right.entry.seq
    if (ls != null && rs != null && ls !== rs) return ls - rs
    return left.order - right.order
  })
  return sorted.map((item) => item.entry)
}

/** Extract message-shaped rows from events (used when no message list endpoint exists). */
export function messagesFromEvents(events: AgentEvent[], sessionId = ''): AgentMessage[] {
  const result: AgentMessage[] = []
  for (const event of events) {
    if (event.kind !== 'message') continue
    const payload = event.payload
    const nested = isRecord(payload.message) ? payload.message : null
    const text = firstString(
      nested?.body,
      nested?.text,
      nested?.content,
      payload.body,
      payload.text,
      payload.content,
      payload.summary,
    )
    if (!text) continue
    const direction =
      payload.direction === 'out' || event.role === 'assistant' || event.role === 'agent'
        ? 'out'
        : 'in'
    const sourceRaw = nested?.source ?? payload.source ?? payload.format
    const sourceRecord: Record<string, unknown> = nested ? { ...payload, ...nested } : payload
    const classified = classifySource(sourceRaw, sourceRecord)
    const source =
      classified === 'pty' || classified === 'structured' ? classified : undefined
    result.push({
      id:
        nullableStr(nested?.id) ??
        nullableStr(payload.messageId ?? payload.message_id ?? payload.id) ??
        `evt-${event.seq}`,
      sessionId,
      clientRequestId: str(
        nested?.clientRequestId ??
          nested?.client_request_id ??
          nested?.clientId ??
          nested?.client_id ??
          payload.clientRequestId ??
          payload.client_request_id ??
          payload.clientId ??
          payload.client_id,
      ),
      direction,
      body: text,
      attachments: asArray<unknown>(nested?.attachments ?? payload.attachments),
      state: str(payload.state ?? nested?.state, 'delivered'),
      error: null,
      createdAt: event.createdAt,
      deliveredAt: null,
      appliedAt: null,
      ...(source ? { source } : {}),
      ...(payload.raw === true || nested?.raw === true ? { raw: true } : {}),
    })
  }
  return result
}

function sameAgentMessage(left: AgentMessage, right: AgentMessage): boolean {
  if (left.id && right.id && left.id === right.id) return true
  return Boolean(
    left.clientRequestId &&
      right.clientRequestId &&
      left.clientRequestId === right.clientRequestId &&
      (!left.sessionId || !right.sessionId || left.sessionId === right.sessionId) &&
      (!left.direction || !right.direction || left.direction === right.direction),
  )
}

function agentMessageStateRank(state: string): number {
  switch (state) {
    case 'queued':
      return 0
    case 'delivered':
      return 1
    case 'applied':
      return 2
    case 'failed':
      return 3
    default:
      return -1
  }
}

export function reconcileAgentMessageState(previous: string, incoming: string): string {
  return agentMessageStateRank(incoming) >= agentMessageStateRank(previous)
    ? incoming
    : previous
}

function earliestTimestamp(left: string | null, right: string | null): string | null {
  return [left, right].filter((value): value is string => Boolean(value)).toSorted()[0] ?? null
}

function mergeAgentAttachments(previous: unknown[], incoming: unknown[]): unknown[] {
  const seen = new Set<string>()
  return [...previous, ...incoming].filter((attachment) => {
    let key: string
    try {
      key = JSON.stringify(attachment) ?? String(attachment)
    } catch {
      key = String(attachment)
    }
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function mergeAgentMessage(previous: AgentMessage, incoming: AgentMessage): AgentMessage {
  const previousIsSynthetic = !previous.id || previous.id.startsWith('evt-')
  const incomingIsSynthetic = !incoming.id || incoming.id.startsWith('evt-')
  const id =
    previousIsSynthetic && !incomingIsSynthetic ? incoming.id : previous.id || incoming.id
  const createdAt =
    [previous.createdAt, incoming.createdAt].filter(Boolean).toSorted()[0] ?? incoming.createdAt
  const state = reconcileAgentMessageState(previous.state, incoming.state)
  const preferredState = state === incoming.state ? incoming : previous
  return {
    ...previous,
    ...incoming,
    id,
    sessionId: incoming.sessionId || previous.sessionId,
    clientRequestId: incoming.clientRequestId || previous.clientRequestId,
    direction: incoming.direction || previous.direction,
    body: incoming.body || previous.body,
    attachments: mergeAgentAttachments(previous.attachments, incoming.attachments),
    state: state || incoming.state || previous.state,
    createdAt,
    deliveredAt: earliestTimestamp(previous.deliveredAt, incoming.deliveredAt),
    appliedAt: earliestTimestamp(previous.appliedAt, incoming.appliedAt),
    error: preferredState.error ?? incoming.error ?? previous.error,
    source: previous.source ?? incoming.source,
  }
}

export function mergeMessageLists(
  existing: AgentMessage[],
  incoming: AgentMessage[],
): AgentMessage[] {
  const merged: AgentMessage[] = []
  for (const message of [...existing, ...incoming]) {
    if (!message.id && !message.clientRequestId) continue
    const index = merged.findIndex((previous) => sameAgentMessage(previous, message))
    if (index < 0) {
      merged.push({ ...message })
    } else {
      merged[index] = mergeAgentMessage(merged[index], message)
    }
  }
  return merged.toSorted((left, right) => {
    const lt = Date.parse(left.createdAt)
    const rt = Date.parse(right.createdAt)
    return (Number.isFinite(lt) ? lt : 0) - (Number.isFinite(rt) ? rt : 0)
  })
}

export function queuedOutgoingMessages(messages: AgentMessage[]): AgentMessage[] {
  return messages.filter((message) => message.direction === 'in' && message.state === 'queued')
}

export function agentCapabilitySummary(runtime: AgentRuntime): string[] {
  const items: string[] = []
  const modes = runtime.capabilities.chatModes
  if (modes.includes('structured')) items.push('结构化 Chat')
  if (modes.includes('pty') || modes.length === 0) items.push('PTY Chat')
  if (runtime.capabilities.terminal) items.push('终端')
  if (runtime.capabilities.resume) items.push('可恢复')
  if (runtime.capabilities.attachments) items.push('附件')
  return items
}

export function runtimeSupportsChatMode(runtime: AgentRuntime, mode: 'chat' | 'terminal'): boolean {
  if (mode === 'terminal') return runtime.capabilities.terminal !== false
  return true
}
