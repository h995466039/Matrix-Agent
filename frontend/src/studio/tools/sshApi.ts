/* Matrix Studio SSH API helper (system OpenSSH vertical slice).
 * Self-contained: does not import p2Api or the private API client. */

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

export function newSshIdempotencyKey(prefix = 'ssh'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export class SshApiError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(
    status: number,
    failure: { code?: string; message?: string; messageEn?: string; details?: unknown },
  ) {
    super(failure.message ?? failure.code ?? `HTTP ${status}`)
    this.name = 'SshApiError'
    this.status = status
    this.code = failure.code ?? 'UNKNOWN_ERROR'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

export function sshErrorText(error: unknown): string {
  if (error instanceof SshApiError) {
    const head = error.status > 0 ? `HTTP ${error.status} · ${error.code}` : error.code
    return error.message ? `${head} · ${error.message}` : head
  }
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  return '请求失败。'
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: { code?: string; message?: string; messageEn?: string; details?: unknown }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken()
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
    throw new SshApiError(0, {
      code: 'NETWORK_ERROR',
      message: `无法连接后端服务：${error instanceof Error ? error.message : String(error)}`,
      messageEn: 'Unable to reach the backend service.',
    })
  }
  const text = await response.text()
  let payload: Envelope<T>
  try {
    payload = JSON.parse(text) as Envelope<T>
  } catch {
    throw new SshApiError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }
  if (!payload || payload.ok !== true) {
    throw new SshApiError(response.status, payload?.error ?? { code: 'UNKNOWN_ERROR' })
  }
  return payload.data as T
}

function write<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': newSshIdempotencyKey() },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

const enc = encodeURIComponent

export type SshAuthMode = 'agent' | 'key'

export interface SshHost {
  hostId?: string
  id: string
  name: string
  address: string
  port: number
  user: string
  auth: string
  credentialRef?: 'configured' | string | null
  credentialConfigured?: boolean
  dir?: string | null
  jump?: unknown
  version: number
  fingerprint?: string | null
  supported?: boolean
  authSupported?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface SshHostCreateInput {
  name: string
  address: string
  port: number
  user: string
  auth: SshAuthMode
  credentialRef?: string
  dir?: string
}

export interface SshHostPatchInput {
  expectedVersion: number
  name?: string
  address?: string
  port?: number
  user?: string
  auth?: SshAuthMode
  credentialRef?: string | null
  dir?: string | null
}

export interface SshTestResult {
  hostId?: string
  state: 'ok' | 'failed' | 'blocked'
  fingerprint: string | null
  expectedFingerprint?: string | null
  observedFingerprint?: string | null
  latencyMs: number
  reason: string | null
  checkedAt?: string
}

export interface SshExecResult {
  hostId: string
  state: 'completed' | 'exited' | 'timed_out'
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  truncated: boolean
}

export type SshSessionState = 'starting' | 'running' | 'exited' | 'canceled' | 'closed' | 'failed'

export interface SshSession {
  sessionId: string
  hostId: string
  hostName?: string
  projectId?: string | null
  state: SshSessionState
  pty: false
  limitation?: string
  pid?: number | null
  startedAt?: string
  endedAt?: string | null
  exitCode?: number | null
  signal?: string | null
  reason?: string | null
  seq: number
  next: number
  after?: number
  output: string
  truncated?: boolean
}

export interface SshSessionInputResult {
  sessionId: string
  state: string
  accepted: boolean
  bytes: number
  seq: number
  next: number
}

export type SshForwardMode = 'local' | 'remote'

export interface SshForwardInput {
  mode?: SshForwardMode
  localPort: number
  remotePort: number
  remoteHost?: string
  localHost?: string
}

export interface SshForward {
  forwardId: string
  hostId: string
  mode: SshForwardMode
  state: 'starting' | 'active' | 'stopped' | 'failed'
  localHost: string
  localPort: number
  remoteHost: string
  remotePort: number
  bindHost?: string
  pid?: number | null
  startedAt?: string
  endedAt?: string | null
  exitCode?: number | null
  reason?: string | null
}

export type SshGitState = 'completed' | 'failed' | 'timed_out'

export interface SshFsEntry {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink' | 'other'
  size: number | null
}

export interface SshFsListResult {
  hostId: string
  root: string
  path: string
  entries: SshFsEntry[]
  truncated: boolean
  durationMs?: number
}

export interface SshFsFileResult {
  hostId: string
  root: string
  path: string
  content: string
  sha256: string
  size: number
  encoding: 'utf8'
  durationMs?: number
}

export interface SshFsWriteResult {
  hostId: string
  root: string
  path: string
  sha256: string
  size: number
  encoding: 'utf8'
  durationMs?: number
}

export interface SshGitStatusResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  clean: boolean
  changes: Array<{ status: string; path: string }>
}

export interface SshGitBranchesResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  current: string | null
  branches: string[]
}

export interface SshGitWorktree {
  path: string
  head: string | null
  branch: string | null
  bare: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
}

export interface SshGitWorktreeListResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  items: SshGitWorktree[]
}

export interface SshGitWorktreeActionResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  removed?: boolean
}

export interface SshRemoteProjectStatus {
  ok: boolean
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  clean: boolean
  changes: Array<{ status: string; path: string }>
}

export interface SshRemoteProject {
  projectId: string
  id: string
  hostId: string
  name: string
  code: string
  remotePath: string
  defaultBranch: string | null
  enabled: boolean
  status: SshRemoteProjectStatus | null
  version: number
  createdAt?: string
  updatedAt?: string
}

export interface SshRemoteProjectCreateInput {
  name: string
  code: string
  remotePath: string
  enabled?: boolean
}

export interface SshRemoteProjectPatchInput {
  expectedVersion?: number
  name?: string
  code?: string
  remotePath?: string
  enabled?: boolean
}

export interface SshGitWorktreeAddInput {
  root?: string
  path: string
  projectId?: string
  mode?: 'existing' | 'new' | 'detached'
  branch?: string | null
  startPoint?: string | null
}

export type SshTaskEngine = 'pi' | 'dsh' | 'opencode' | 'git' | 'shell'

export type SshTaskState =
  | 'starting'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'closed'
  | 'lost'

export interface SshTask {
  taskId: string
  hostId: string
  hostName: string
  projectId: string
  projectName: string
  worktreeId: string | null
  remotePath: string
  engine: SshTaskEngine
  args: string[]
  state: SshTaskState
  startedBy: string
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  signal?: string | null
  reason: string | null
  timedOut: boolean
  timeoutMs: number
  durationMs: number | null
  seq: number
  next: number
  after?: number
  output: string
  truncated: boolean
}

export interface SshTaskCreateInput {
  worktreeId?: string | null
  remotePath?: string | null
  engine: SshTaskEngine
  prompt?: string
  args?: string[]
  timeoutMs?: number
}

export function sshHostId(host: Pick<SshHost, 'id' | 'hostId'>): string {
  return host.hostId ?? host.id
}

export function sshProjectId(project: Pick<SshRemoteProject, 'id' | 'projectId'>): string {
  return project.projectId ?? project.id
}

interface WorkspaceQueryParams {
  root?: string | null
  path?: string | null
  projectId?: string | null
}

function workspaceQuery(params: WorkspaceQueryParams): string {
  const search = new URLSearchParams()
  if (params.root) search.set('root', params.root)
  if (params.path) search.set('path', params.path)
  if (params.projectId) search.set('projectId', params.projectId)
  const query = search.toString()
  return query ? `?${query}` : ''
}

export const sshApi = {
  listSshHosts(): Promise<{ items: SshHost[] }> {
    return request<{ items: SshHost[] }>('/studio/ssh-hosts')
  },

  getSshHost(hostId: string): Promise<SshHost> {
    return request<SshHost>(`/studio/ssh-hosts/${enc(hostId)}`)
  },

  createSshHost(body: SshHostCreateInput): Promise<SshHost> {
    return write<SshHost>('POST', '/studio/ssh-hosts', body)
  },

  updateSshHost(hostId: string, body: SshHostPatchInput): Promise<SshHost> {
    return write<SshHost>('PATCH', `/studio/ssh-hosts/${enc(hostId)}`, body)
  },

  deleteSshHost(hostId: string, expectedVersion: number): Promise<{ removed: boolean }> {
    return write<{ removed: boolean }>('DELETE', `/studio/ssh-hosts/${enc(hostId)}`, { expectedVersion })
  },

  testSshHost(hostId: string, expectedVersion: number): Promise<SshTestResult> {
    return write<SshTestResult>('POST', `/studio/ssh-hosts/${enc(hostId)}/test`, { expectedVersion })
  },

  listRemoteProjects(hostId: string): Promise<{ items: SshRemoteProject[] }> {
    return request<{ items: SshRemoteProject[] }>(`/studio/ssh-hosts/${enc(hostId)}/projects`)
  },

  createRemoteProject(hostId: string, body: SshRemoteProjectCreateInput): Promise<SshRemoteProject> {
    return write<SshRemoteProject>('POST', `/studio/ssh-hosts/${enc(hostId)}/projects`, body)
  },

  updateRemoteProject(
    projectId: string,
    body: SshRemoteProjectPatchInput,
  ): Promise<SshRemoteProject> {
    return write<SshRemoteProject>('PATCH', `/studio/ssh-projects/${enc(projectId)}`, body)
  },

  deleteRemoteProject(
    projectId: string,
    expectedVersion?: number,
  ): Promise<{ removed: boolean; projectId?: string }> {
    return write<{ removed: boolean; projectId?: string }>(
      'DELETE',
      `/studio/ssh-projects/${enc(projectId)}`,
      expectedVersion === undefined ? {} : { expectedVersion },
    )
  },

  execRemote(
    hostId: string,
    body: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<SshExecResult> {
    return write<SshExecResult>('POST', `/studio/ssh-hosts/${enc(hostId)}/exec`, body)
  },

  createShell(hostId: string, projectId?: string | null): Promise<SshSession> {
    return write<SshSession>(
      'POST',
      `/studio/ssh-hosts/${enc(hostId)}/shell`,
      projectId ? { projectId } : {},
    )
  },

  listShells(hostId: string): Promise<{ items: SshSession[] }> {
    return request<{ items: SshSession[] }>(`/studio/ssh-hosts/${enc(hostId)}/shells`)
  },

  getSession(sessionId: string, after = 0): Promise<SshSession> {
    return request<SshSession>(`/studio/ssh-sessions/${enc(sessionId)}?after=${Math.max(0, Math.floor(after))}`)
  },

  inputSession(sessionId: string, data: string): Promise<SshSessionInputResult> {
    return write<SshSessionInputResult>('POST', `/studio/ssh-sessions/${enc(sessionId)}/input`, { data })
  },

  cancelSession(sessionId: string): Promise<SshSession> {
    return write<SshSession>('POST', `/studio/ssh-sessions/${enc(sessionId)}/cancel`, {})
  },

  closeSession(sessionId: string): Promise<SshSession> {
    return write<SshSession>('POST', `/studio/ssh-sessions/${enc(sessionId)}/close`, {})
  },

  createForward(hostId: string, body: SshForwardInput): Promise<SshForward> {
    return write<SshForward>('POST', `/studio/ssh-hosts/${enc(hostId)}/forward`, body)
  },

  listForwards(hostId: string): Promise<{ items: SshForward[] }> {
    return request<{ items: SshForward[] }>(`/studio/ssh-hosts/${enc(hostId)}/forwards`)
  },

  deleteForward(forwardId: string): Promise<SshForward & { removed: boolean }> {
    return write<SshForward & { removed: boolean }>('DELETE', `/studio/ssh-forwards/${enc(forwardId)}`)
  },

  listRemoteFiles(hostId: string, params: WorkspaceQueryParams = {}): Promise<SshFsListResult> {
    return request<SshFsListResult>(`/studio/ssh-hosts/${enc(hostId)}/fs/list${workspaceQuery(params)}`)
  },

  readRemoteFile(hostId: string, params: { root?: string; path: string; projectId?: string }): Promise<SshFsFileResult> {
    return request<SshFsFileResult>(`/studio/ssh-hosts/${enc(hostId)}/fs/read${workspaceQuery(params)}`)
  },

  writeRemoteFile(
    hostId: string,
    body: {
      root?: string
      path: string
      content: string
      expectedSha256?: string | null
      projectId?: string
    },
  ): Promise<SshFsWriteResult> {
    return write<SshFsWriteResult>('POST', `/studio/ssh-hosts/${enc(hostId)}/fs/write`, body)
  },

  getGitStatus(hostId: string, params: WorkspaceQueryParams = {}): Promise<SshGitStatusResult> {
    return request<SshGitStatusResult>(`/studio/ssh-hosts/${enc(hostId)}/git/status${workspaceQuery(params)}`)
  },

  getGitBranches(hostId: string, params: WorkspaceQueryParams = {}): Promise<SshGitBranchesResult> {
    return request<SshGitBranchesResult>(`/studio/ssh-hosts/${enc(hostId)}/git/branches${workspaceQuery(params)}`)
  },

  listGitWorktrees(hostId: string, params: WorkspaceQueryParams = {}): Promise<SshGitWorktreeListResult> {
    return request<SshGitWorktreeListResult>(`/studio/ssh-hosts/${enc(hostId)}/git/worktrees${workspaceQuery(params)}`)
  },

  addGitWorktree(hostId: string, body: SshGitWorktreeAddInput): Promise<SshGitWorktreeActionResult> {
    return write<SshGitWorktreeActionResult>('POST', `/studio/ssh-hosts/${enc(hostId)}/git/worktrees`, body)
  },

  removeGitWorktree(
    hostId: string,
    body: { root?: string; path: string; confirm: boolean; projectId?: string },
  ): Promise<SshGitWorktreeActionResult> {
    return write<SshGitWorktreeActionResult>('DELETE', `/studio/ssh-hosts/${enc(hostId)}/git/worktrees`, body)
  },

  listRemoteTasks(projectId: string): Promise<{ items: SshTask[] }> {
    return request<{ items: SshTask[] }>(`/studio/ssh-projects/${enc(projectId)}/tasks`)
  },

  createRemoteTask(projectId: string, body: SshTaskCreateInput): Promise<SshTask> {
    return write<SshTask>('POST', `/studio/ssh-projects/${enc(projectId)}/tasks`, body)
  },

  getRemoteTask(taskId: string, after = 0): Promise<SshTask> {
    return request<SshTask>(`/studio/ssh-tasks/${enc(taskId)}?after=${Math.max(0, Math.floor(after))}`)
  },

  cancelRemoteTask(taskId: string): Promise<SshTask> {
    return write<SshTask>('POST', `/studio/ssh-tasks/${enc(taskId)}/cancel`, {})
  },

  closeRemoteTask(taskId: string): Promise<SshTask> {
    return write<SshTask>('POST', `/studio/ssh-tasks/${enc(taskId)}/close`, {})
  },
}
