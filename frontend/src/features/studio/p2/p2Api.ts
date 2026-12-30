/* Matrix Studio P2 frontend API helper (Skills / MCP / Dock tools).
 * Self-contained: does not import the private request() in src/api.ts.
 * All paths are relative to the /api/v1 base. */

export type P2Locale = 'zh' | 'en'

const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1').replace(/\/+$/, '')
const TOKEN_KEY = 'relay.token'
const ENV_TOKEN = ((import.meta.env.VITE_RELAY_TOKEN as string | undefined) ?? '').trim()

function getToken(): string {
  if (ENV_TOKEN) return ENV_TOKEN
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function newIdempotencyKey(prefix = 'p2'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through to time/random key
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export class P2ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(
    status: number,
    failure: { code?: string; message?: string; messageEn?: string; details?: unknown },
  ) {
    super(failure.message ?? failure.code ?? `HTTP ${status}`)
    this.name = 'P2ApiError'
    this.status = status
    this.code = failure.code ?? 'UNKNOWN_ERROR'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: { code?: string; message?: string; messageEn?: string; details?: unknown }
}

function compact(value: unknown): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (!text) return ''
    return text.length > 360 ? `${text.slice(0, 360)}…` : text
  } catch {
    return ''
  }
}

/** Human-readable error including HTTP status, machine code and details. */
export function p2ErrorText(error: unknown, locale: P2Locale): string {
  if (error instanceof P2ApiError) {
    const human = locale === 'en' ? error.messageEn ?? error.message : error.message || error.messageEn || ''
    const head = `HTTP ${error.status} · ${error.code}`
    const details = error.details !== undefined ? compact(error.details) : ''
    return [head, human, details].filter((part) => part.length > 0).join(' · ')
  }
  if (error instanceof Error) return error.message || error.name
  return locale === 'en' ? 'Request failed.' : '请求失败。'
}

export function t(locale: P2Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken()
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  })
  const text = await response.text()
  let payload: Envelope<T>
  try {
    payload = JSON.parse(text) as Envelope<T>
  } catch {
    throw new P2ApiError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }
  if (!payload || payload.ok !== true) {
    throw new P2ApiError(response.status, payload?.error ?? { code: 'UNKNOWN_ERROR' })
  }
  return payload.data as T
}

function postRead<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: 'POST', body: JSON.stringify(body) })
}

/** Studio persisted write: always carries a visible-ASCII Idempotency-Key. */
export function write<T>(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': newIdempotencyKey() },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

const enc = encodeURIComponent

type QueryValue = string | number | boolean | undefined | null

function qs(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

/* -------------------------------------------------------------------------- */
/* Shared types                                                               */
/* -------------------------------------------------------------------------- */

export interface P2Scope {
  conversationId: string
  projectId?: string
}

export interface TargetKey {
  kind: 'model' | 'engine' | 'agent' | 'bot' | 'team'
  id: string
  version: number
}

export interface ConversationMemberLite {
  id?: string
  projectId: string
  projectCode?: string
  projectName?: string
  displayName?: string
  roleLabel?: string
}

export function makeScope(conversationId: string, projectId?: string): P2Scope {
  const trimmed = projectId?.trim()
  return trimmed ? { conversationId, projectId: trimmed } : { conversationId }
}

/* -------------------------------------------------------------------------- */
/* Skills                                                                     */
/* -------------------------------------------------------------------------- */

export interface SkillItem {
  id: string
  version: number
  key: string
  name: string
  description: string
  origin: 'builtin' | 'local' | 'import' | string
  enabled: boolean
  projectId?: string | null
  target?: unknown
  updatedAt?: string
  available?: boolean
  reason?: string | null
  body?: string
  metadata?: Record<string, unknown>
}

export interface SkillCandidate {
  candidateId: string
  key: string
  name: string
  description: string
  digest: string
}

export interface SkillValidateResult {
  valid: boolean
  parsed: { key?: string; name?: string; description?: string; body?: string } & Record<string, unknown>
  preview: string
  metadata?: Record<string, unknown>
}

export interface SkillFormInput {
  key: string
  name: string
  description: string
  body: string
  enabled?: boolean
}

/* -------------------------------------------------------------------------- */
/* MCP                                                                        */
/* -------------------------------------------------------------------------- */

export interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  allowed?: boolean
}

export interface McpServerItem {
  id: string
  version: number
  name: string
  origin?: string
  transport: 'stdio' | 'http' | string
  command?: string | null
  args?: string[]
  url?: string | null
  credentialState?: string
  enabled: boolean
  connectionRevision: number
  toolsRevision: number
  tools: McpTool[]
  allowed?: boolean
  projectId?: string | null
  target?: unknown
  available?: boolean
  reason?: string | null
  updatedAt?: string
  disabledAt?: string | null
}

export interface McpRefreshResult {
  state: string
  checkedAt?: string
  reason?: string | null
  connectionRevision: number
  toolsRevision: number
  tools: McpTool[]
}

export interface McpCallRequest {
  serverId: string
  expectedVersion: number
  toolsRevision: number
  tool: string
  arguments: Record<string, unknown>
  target: TargetKey
  projectIds: string[]
}

export interface McpCallResult {
  callId: string
  state: string
  revision?: number
  preview?: string | null
  error?: { code?: string; message?: string; [key: string]: unknown } | null
}

export interface ExcerptResult {
  excerptId: string
  revision: number
  preview: string
}

export interface McpServerInput {
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  credentialRef?: string
  enabled?: boolean
}

export interface McpServerPatch {
  expectedVersion: number
  toolsRevision?: number
  allowed?: string[]
  enabled?: boolean
}

/* -------------------------------------------------------------------------- */
/* Project actions & dock tools                                               */
/* -------------------------------------------------------------------------- */

export type ProjectActionKind = 'changes' | 'read' | 'test' | 'preview' | 'edit' | 'undo'

export interface ProjectActionChange {
  key: string
  value?: string | number | boolean
}

export interface ProjectActionRequest {
  scope: { conversationId: string; projectId: string }
  actor: TargetKey
  action: ProjectActionKind
  expectedHead: string
  path?: string
  change?: ProjectActionChange
}

export interface ProjectActionDiff {
  path?: string
  before?: unknown
  after?: unknown
  rows?: Array<{ kind?: string; text?: string }>
}

export interface ProjectActionReceipt {
  actionId: string
  state: string
  revision: number
  patchHash?: string
  indexDigest?: string
  scope?: unknown
  actor?: unknown
  branch?: string | null
  summary?: string | null
  toolId?: string | null
  result?: unknown
  diff?: ProjectActionDiff | null
  path?: string | null
  change?: unknown
  authorizationId?: string | null
  createdAt?: string
  updatedAt?: string
  confirmedAt?: string | null
  error?: unknown
}

export interface ProjectActionConfirmRequest {
  revision: number
  patchHash: string
  indexDigest: string
  authorizationId: string
}

export interface TerminalState {
  terminalId: string
  state: string
  seq: number
  output?: string
}

export type TerminalActionName = 'input' | 'resize' | 'close'

export interface TerminalActionRequest {
  seq: number
  action: TerminalActionName
  data?: string
  cols?: number
  rows?: number
}

export interface SshHost {
  hostId?: string
  id: string
  name: string
  address: string
  port: number
  user: string
  auth: string
  credentialRef?: string | null
  credentialConfigured?: boolean
  dir?: string | null
  version: number
  fingerprint?: string | null
  createdAt?: string
  updatedAt?: string
}

export interface SshHostInput {
  name: string
  address: string
  port: number
  user: string
  auth: 'agent' | 'key' | 'password'
}

export interface SshTestResult {
  state: string
  fingerprint: string
  latencyMs?: number
  reason?: string | null
}

export interface SshConnectionRequest {
  scope: { conversationId: string; projectId: string }
  hostId: string
  expectedVersion: number
  fingerprint: string
}

export interface SshConnectionResult {
  connectionId: string
  state: string
}

export interface SshForwardResult {
  forwardId: string
  state: string
  localHost?: string
}

export type GitActionName = 'create_branch' | 'stage' | 'unstage' | 'commit' | 'switch_tree' | 'switch_branch'

export interface GitFile {
  path: string
  status: string
  additions?: number
  deletions?: number
}

export interface GitCommit {
  hash: string
  author: string
  time: string
  subject: string
}

export interface GitStatusResult {
  branch: string
  head: string
  indexDigest: string
  locationId: string
  worktreeId: string
  rootKind: 'project_root' | 'space' | 'fork' | 'linked'
  clean?: boolean
  dirty?: boolean
  files: GitFile[]
}

export interface GitDiffResult {
  branch: string
  head: string
  indexDigest: string
  locationId: string
  worktreeId: string
  rootKind: 'project_root' | 'space' | 'fork' | 'linked'
  diff: string
  files: GitFile[]
}

export interface GitHistoryResult {
  branch: string
  head: string
  indexDigest: string
  commits: GitCommit[]
}

export type GitRemoteProvider = 'github' | 'gitlab' | 'gitea' | 'other'
export type GitRemoteScheme = 'https' | 'http' | 'ssh' | 'scp' | 'git' | 'local' | 'other'

export interface GitRemoteEntry {
  name: string
  url: string | null
  host: string | null
  path: string | null
  port: number | null
  provider: GitRemoteProvider
  scheme: GitRemoteScheme
}

export interface GitRemoteResult {
  branch: string
  localBranch: string | null
  detached: boolean
  head: string
  remote: GitRemoteEntry | null
  remotes: GitRemoteEntry[]
  hasRemote: boolean
  upstream: string | null
  hasUpstream: boolean
  ahead: number | null
  behind: number | null
}

export interface GitActionRequest {
  scope: { conversationId: string; projectId: string }
  action: GitActionName
  expectedHead: string
  indexDigest: string
  paths?: string[]
  branch?: string
  message?: string
  expectedLocationId?: string
}

export interface GitActionResult {
  branch: string
  head: string
  indexDigest: string
  summary?: string
  commit?: string
  createdBranch?: string
  paths?: string[]
}

export interface GitCompareResult {
  baseCommit: string
  headCommit: string
  commits: GitCommit[]
  files: Array<{ path: string; status: string; oldPath?: string }>
}

export interface BrowserView {
  browserId: string
  pageRevision: number
  title: string
  url: string
  state?: string
  selection?: { selector?: string | null; comment?: string; pageRevision?: number }
}

export type BrowserActionName = 'navigate' | 'back' | 'forward' | 'refresh' | 'select' | 'comment' | 'close'

export interface BrowserActionRequest {
  pageRevision: number
  action: BrowserActionName
  url?: string
  selector?: string
  comment?: string
}

export interface BrowserRecord {
  seq: number
  kind: string
  pageRevision?: number
  url?: string
  level?: string
  text?: string
  method?: string
  status?: number
  durationMs?: number
  selector?: string | null
  comment?: string
}

export interface BrowserRecordsResult {
  records: BrowserRecord[]
  nextAfter: number
}

export interface ToolExcerptSelection {
  kind?: string
  startLine?: number
  endLine?: number
  text?: string
  path?: string
  line?: number
  comment?: string
  selector?: string
  side?: 'old' | 'new'
  patchHash?: string
  hunkId?: string
}

export interface ToolExcerptRequest {
  scope: P2Scope
  toolId: string
  revision: number
  selection: ToolExcerptSelection
}

/* -------------------------------------------------------------------------- */
/* Endpoint functions                                                         */
/* -------------------------------------------------------------------------- */

export const p2Api = {
  /* conversations */
  getConversationMembers(conversationId: string): Promise<ConversationMemberLite[]> {
    // Backend exposes members on the conversation projection; there is no /members sub-route.
    return request<{ members?: ConversationMemberLite[] }>(
      `/conversations/${enc(conversationId)}`,
    ).then((projection) => (Array.isArray(projection.members) ? projection.members : []))
  },

  /* skills */
  listSkills(conversationId: string, opts: { q?: string; filter?: string } = {}) {
    return request<{ items: SkillItem[]; nextCursor?: string | null }>(
      `/studio/skills${qs({ conversationId, q: opts.q?.trim(), filter: opts.filter })}`,
    )
  },
  discoverSkills() {
    return request<{ items: SkillCandidate[] }>('/studio/skills/discover')
  },
  validateSkill(source: string, fileName?: string) {
    return postRead<SkillValidateResult>('/studio/skills/validate', {
      source,
      ...(fileName?.trim() ? { fileName: fileName.trim() } : {}),
    })
  },
  installSkill(candidateId: string, digest: string) {
    return write<{ item: SkillItem }>('POST', '/studio/skills/install', { candidateId, digest })
  },
  createSkill(input: SkillFormInput) {
    return write<{ item: SkillItem }>('POST', '/studio/skills', input)
  },
  patchSkill(skillId: string, body: { expectedVersion: number; enabled: boolean }) {
    return write<{ item: SkillItem }>('PATCH', `/studio/skills/${enc(skillId)}`, body)
  },
  deleteSkill(skillId: string, expectedVersion: number) {
    return write<{ removed: boolean }>(
      'DELETE',
      `/studio/skills/${enc(skillId)}${qs({ expectedVersion })}`,
    )
  },

  /* MCP servers & calls */
  listMcpServers(conversationId: string) {
    return request<{ items: McpServerItem[]; nextCursor?: string | null }>(
      `/studio/mcp-servers${qs({ conversationId })}`,
    )
  },
  createMcpServer(input: McpServerInput) {
    return write<{ item: McpServerItem }>('POST', '/studio/mcp-servers', input)
  },
  patchMcpServer(serverId: string, body: McpServerPatch) {
    return write<{ item: McpServerItem }>('PATCH', `/studio/mcp-servers/${enc(serverId)}`, body)
  },
  probeMcpServer(serverId: string, expectedVersion: number) {
    return write<McpRefreshResult>('POST', `/studio/mcp-servers/${enc(serverId)}/probe`, {
      expectedVersion,
    })
  },
  syncMcpServer(serverId: string, expectedVersion: number) {
    return write<McpRefreshResult>('POST', `/studio/mcp-servers/${enc(serverId)}/sync`, {
      expectedVersion,
    })
  },
  createMcpCall(conversationId: string, body: McpCallRequest) {
    return write<{ callId: string; state: string }>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/mcp-calls`,
      body,
    )
  },
  getMcpCall(conversationId: string, callId: string) {
    return request<McpCallResult>(
      `/studio/conversations/${enc(conversationId)}/mcp-calls/${enc(callId)}`,
    )
  },
  createMcpExcerpt(conversationId: string, callId: string, revision: number, text: string) {
    return write<ExcerptResult>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/mcp-calls/${enc(callId)}/excerpts`,
      { revision, selection: { text } },
    )
  },

  /* project actions */
  createProjectAction(conversationId: string, body: ProjectActionRequest) {
    return write<ProjectActionReceipt>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/project-actions`,
      body,
    )
  },
  confirmProjectAction(
    conversationId: string,
    actionId: string,
    body: ProjectActionConfirmRequest,
  ) {
    return write<ProjectActionReceipt>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/project-actions/${enc(actionId)}/confirm`,
      body,
    )
  },

  /* terminals */
  createTerminal(conversationId: string, scope: P2Scope, shell = 'powershell') {
    return write<TerminalState>('POST', `/studio/conversations/${enc(conversationId)}/terminals`, {
      scope,
      shell,
    })
  },
  getTerminal(conversationId: string, terminalId: string, after = 0) {
    return request<TerminalState>(
      `/studio/conversations/${enc(conversationId)}/terminals/${enc(terminalId)}${qs({ after })}`,
    )
  },
  terminalAction(conversationId: string, terminalId: string, body: TerminalActionRequest) {
    return write<TerminalState>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/terminals/${enc(terminalId)}/actions`,
      body,
    )
  },

  /* SSH hosts, connections & forwards */
  listSshHosts() {
    return request<{ items: SshHost[] }>('/studio/ssh-hosts')
  },
  createSshHost(body: SshHostInput) {
    return write<SshHost>('POST', '/studio/ssh-hosts', body)
  },
  testSshHost(hostId: string, expectedVersion: number) {
    return write<SshTestResult>('POST', `/studio/ssh-hosts/${enc(hostId)}/test`, { expectedVersion })
  },
  createSshConnection(conversationId: string, body: SshConnectionRequest) {
    return write<SshConnectionResult>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/ssh-connections`,
      body,
    )
  },
  deleteSshConnection(conversationId: string, connectionId: string) {
    return write<{ removed: boolean }>(
      'DELETE',
      `/studio/conversations/${enc(conversationId)}/ssh-connections/${enc(connectionId)}`,
    )
  },
  createSshForward(conversationId: string, connectionId: string, localPort: number, remotePort: number) {
    return write<SshForwardResult>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/ssh-connections/${enc(connectionId)}/forwards`,
      { localPort, remotePort },
    )
  },
  deleteSshForward(conversationId: string, connectionId: string, forwardId: string) {
    return write<{ removed: boolean; state?: string }>(
      'DELETE',
      `/studio/conversations/${enc(conversationId)}/ssh-connections/${enc(connectionId)}/forwards/${enc(forwardId)}`,
    )
  },

  /* Git */
  gitStatus(conversationId: string, projectId: string) {
    const scope = JSON.stringify({ conversationId, projectId })
    return request<GitStatusResult>(`/studio/conversations/${enc(conversationId)}/git/status${qs({ scope })}`)
  },
  gitDiff(conversationId: string, projectId: string, path?: string) {
    const scope = JSON.stringify({ conversationId, projectId })
    return request<GitDiffResult>(
      `/studio/conversations/${enc(conversationId)}/git/diff${qs({ scope, path: path?.trim() })}`,
    )
  },
  gitHistory(conversationId: string, projectId: string, limit = 20) {
    const scope = JSON.stringify({ conversationId, projectId })
    return request<GitHistoryResult>(
      `/studio/conversations/${enc(conversationId)}/git/history${qs({ scope, limit })}`,
    )
  },
  gitRemote(conversationId: string, projectId: string) {
    const scope = JSON.stringify({ conversationId, projectId })
    return request<GitRemoteResult>(
      `/studio/conversations/${enc(conversationId)}/git/remote${qs({ scope })}`,
    )
  },
  gitAction(conversationId: string, body: GitActionRequest) {
    return write<GitActionResult>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/git/actions`,
      body,
    )
  },
  gitCompare(conversationId: string, projectId: string, base: string, head: string) {
    const scope = JSON.stringify({ conversationId, projectId })
    return request<GitCompareResult>(
      `/studio/conversations/${enc(conversationId)}/git/compare${qs({ scope, base, head })}`,
    )
  },

  /* Browsers */
  createBrowser(conversationId: string, scope: P2Scope, url: string) {
    return write<BrowserView>('POST', `/studio/conversations/${enc(conversationId)}/browsers`, {
      scope,
      url,
    })
  },
  getBrowser(conversationId: string, browserId: string) {
    return request<BrowserView>(
      `/studio/conversations/${enc(conversationId)}/browsers/${enc(browserId)}`,
    )
  },
  browserAction(conversationId: string, browserId: string, body: BrowserActionRequest) {
    return write<BrowserView>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/browsers/${enc(browserId)}/actions`,
      body,
    )
  },
  browserRecords(
    conversationId: string,
    browserId: string,
    query: { pageRevision?: number; kind?: string; after?: number },
  ) {
    return request<BrowserRecordsResult>(
      `/studio/conversations/${enc(conversationId)}/browsers/${enc(browserId)}/records${qs({
        pageRevision: query.pageRevision,
        kind: query.kind,
        after: query.after,
      })}`,
    )
  },

  /* Tool excerpts */
  createToolExcerpt(conversationId: string, body: ToolExcerptRequest) {
    return write<ExcerptResult>(
      'POST',
      `/studio/conversations/${enc(conversationId)}/tool-excerpts`,
      body,
    )
  },
}
