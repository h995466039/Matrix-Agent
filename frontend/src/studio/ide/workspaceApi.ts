/* Matrix Studio workspace editor API helper.
 * Talks only to the membership-scoped /studio/conversations/:id/workspace routes. */
import { newIdempotencyKey, P2ApiError, request } from '../../features/studio/p2/p2Api'

export interface WorkspaceInfo {
  projectId: string
  projectCode: string
  projectName: string
  branch: string
  rootLabel: string
  rootKind: 'project_root' | 'space' | 'fork' | 'linked'
  worktreeId: string
  locationId: string
}

export interface WorkspaceEntry {
  name: string
  path: string
  kind: 'directory' | 'file'
  size?: number
  supported?: boolean
}

export interface WorkspaceTree {
  workspace: WorkspaceInfo
  path: string
  entries: WorkspaceEntry[]
  truncated: boolean
}

export interface WorkspaceFile {
  workspace: WorkspaceInfo
  path: string
  content: string
  encoding: 'utf8'
  eol: 'lf' | 'crlf'
  sha256: string
  size: number
  bytes: number
  modifiedAt: string
}

export interface WorkspaceSaveResult {
  workspace: WorkspaceInfo
  path: string
  encoding: 'utf8'
  sha256: string
  size: number
  bytes: number
  modifiedAt: string
  savedAt: string
}

export interface WorkspaceEntryCreateResult {
  workspace: WorkspaceInfo
  path: string
  kind: 'file' | 'directory'
  size: number
  sha256: string | null
  createdAt: string
}

export interface WorkspaceEntryRenameResult {
  workspace: WorkspaceInfo
  path: string
  previousPath: string
  kind: 'file' | 'directory'
  size: number
  sha256: string | null
  renamedAt: string
}

export interface WorkspaceEntryDeleteResult {
  workspace: WorkspaceInfo
  path: string
  kind: 'file' | 'directory'
  deleted: true
  deletedFiles: number
  deletedDirectories: number
  sha256: string | null
  deletedAt: string
}

export interface WorkspaceSearchItem {
  path: string
  name: string
  size: number
}

export interface WorkspaceSearchResult {
  workspace: WorkspaceInfo
  query: string
  items: WorkspaceSearchItem[]
  truncated: boolean
  scanned: number
}

export interface WorkspaceErrorInfo {
  title: string
  message: string
  diagnostic: string
  conflict: boolean
  code: string | null
  status: number | null
  reason: string | null
}

export type WorkspaceLspLanguage = 'python' | 'java' | 'go' | 'rust' | 'typescript' | 'javascript'

export interface WorkspaceLspSessionInfo {
  language: string
  serverLanguage: string
  projectId: string
  pid: number | null
  server: string
  version: string | null
  documents: number
  startedAt: string
  lastUsedAt: string
  idleTtlMs: number
}

export interface WorkspaceLspLanguageStatus {
  language: WorkspaceLspLanguage
  serverLanguage: string
  available: boolean
  reason: 'not_installed' | 'invalid_override' | null
  command: string | null
  args: string[]
  override: boolean
  serverName: string | null
  version: string | null
  session: WorkspaceLspSessionInfo | null
}

export interface WorkspaceLspStatus {
  conversationId: string
  projectId: string
  workspace: WorkspaceInfo
  languages: Record<WorkspaceLspLanguage, WorkspaceLspLanguageStatus>
  sessions: {
    active: number
    total: number
    max: number
    idleTtlMs: number
    items: WorkspaceLspSessionInfo[]
  }
}

export interface WorkspaceLspDiagnostic {
  line: number
  column: number
  endLine: number
  endColumn: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source: string | null
  code: string | number | null
}

export interface WorkspaceLspDiagnosticsResult {
  language: WorkspaceLspLanguage
  server: string
  diagnostics: WorkspaceLspDiagnostic[]
  timedOut: boolean
  documentVersion: number
  count: number
}

export interface WorkspaceLspPosition {
  /** Zero-based line, LSP document position. */
  line: number
  /** Zero-based UTF-16 character offset, LSP document position. */
  character: number
}

export interface WorkspaceLspCompletionItem {
  label: string
  kind: string | null
  kindNumber: number | null
  detail: string | null
  documentation: string | null
  insertText: string | null
}

export interface WorkspaceLspCompletionResult {
  language: WorkspaceLspLanguage
  server: string
  method: 'completion'
  items: WorkspaceLspCompletionItem[]
  isIncomplete: boolean
  truncated: boolean
}

export interface WorkspaceLspHoverResult {
  language: WorkspaceLspLanguage
  server: string
  method: 'hover'
  hover: {
    contents: string
    range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
  } | null
}

export interface WorkspaceLspDefinitionLocation {
  uri: string
  path: string | null
  line: number
  column: number
  endLine: number
  endColumn: number
}

export interface WorkspaceLspDefinitionResult {
  language: WorkspaceLspLanguage
  server: string
  method: 'definition'
  locations: WorkspaceLspDefinitionLocation[]
  truncated: boolean
}

export type WorkspaceLspRequestResult =
  | WorkspaceLspCompletionResult
  | WorkspaceLspHoverResult
  | WorkspaceLspDefinitionResult

export type WorkspaceLspRequestMethod = 'completion' | 'hover' | 'definition'

export interface WorkspaceLspDocumentInput {
  projectId: string
  path: string
  content: string
  language?: WorkspaceLspLanguage
  expectedLocationId?: string
}

/** Keep in sync with backend WORKSPACE_LIMITS.maxFileBytes for hints only. */
export const WORKSPACE_SOFT_FILE_LIMIT = 512 * 1024

function conversationBase(conversationId: string): string {
  return `/studio/conversations/${encodeURIComponent(conversationId)}/workspace`
}

export function listWorkspaceTree(
  conversationId: string,
  projectId: string,
  path = '',
  expectedLocationId?: string,
): Promise<WorkspaceTree> {
  const search = new URLSearchParams({ projectId })
  if (expectedLocationId) search.set('expectedLocationId', expectedLocationId)
  if (path) search.set('path', path)
  return request<WorkspaceTree>(`${conversationBase(conversationId)}/tree?${search.toString()}`)
}

export function readWorkspaceFile(
  conversationId: string,
  projectId: string,
  path: string,
  expectedLocationId?: string,
): Promise<WorkspaceFile> {
  const search = new URLSearchParams({ projectId, path })
  if (expectedLocationId) search.set('expectedLocationId', expectedLocationId)
  return request<WorkspaceFile>(`${conversationBase(conversationId)}/file?${search.toString()}`)
}

export function saveWorkspaceFile(
  conversationId: string,
  projectId: string,
  path: string,
  content: string,
  expectedSha256: string,
  expectedLocationId?: string,
): Promise<WorkspaceSaveResult> {
  return request<WorkspaceSaveResult>(`${conversationBase(conversationId)}/file`, {
    method: 'PUT',
    headers: { 'Idempotency-Key': newIdempotencyKey('editor') },
    body: JSON.stringify({
      projectId,
      path,
      content,
      expectedSha256,
      ...(expectedLocationId ? { expectedLocationId } : {}),
    }),
  })
}

export function createWorkspaceEntry(
  conversationId: string,
  projectId: string,
  path: string,
  kind: 'file' | 'directory',
  content = '',
  expectedLocationId?: string,
): Promise<WorkspaceEntryCreateResult> {
  return request<WorkspaceEntryCreateResult>(`${conversationBase(conversationId)}/entries`, {
    method: 'POST',
    headers: { 'Idempotency-Key': newIdempotencyKey('editor-create') },
    body: JSON.stringify({
      projectId,
      path,
      kind,
      ...(kind === 'file' ? { content } : {}),
      ...(expectedLocationId ? { expectedLocationId } : {}),
    }),
  })
}

export function renameWorkspaceEntry(
  conversationId: string,
  projectId: string,
  path: string,
  newPath: string,
  expectedSha256?: string,
  expectedLocationId?: string,
): Promise<WorkspaceEntryRenameResult> {
  return request<WorkspaceEntryRenameResult>(`${conversationBase(conversationId)}/entries`, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': newIdempotencyKey('editor-rename') },
    body: JSON.stringify({
      projectId,
      path,
      newPath,
      ...(expectedSha256 ? { expectedSha256 } : {}),
      ...(expectedLocationId ? { expectedLocationId } : {}),
    }),
  })
}

export function deleteWorkspaceEntry(
  conversationId: string,
  projectId: string,
  path: string,
  options: { expectedSha256?: string; recursive?: boolean; expectedLocationId?: string } = {},
): Promise<WorkspaceEntryDeleteResult> {
  return request<WorkspaceEntryDeleteResult>(`${conversationBase(conversationId)}/entries`, {
    method: 'DELETE',
    headers: { 'Idempotency-Key': newIdempotencyKey('editor-delete') },
    body: JSON.stringify({
      projectId,
      path,
      ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}),
      ...(options.recursive ? { recursive: true } : {}),
      ...(options.expectedLocationId ? { expectedLocationId: options.expectedLocationId } : {}),
    }),
  })
}

export function searchWorkspaceFiles(
  conversationId: string,
  projectId: string,
  query: string,
  limit = 40,
  expectedLocationId?: string,
): Promise<WorkspaceSearchResult> {
  const search = new URLSearchParams({ projectId, q: query, limit: String(limit) })
  if (expectedLocationId) search.set('expectedLocationId', expectedLocationId)
  return request<WorkspaceSearchResult>(
    `${conversationBase(conversationId)}/search?${search.toString()}`,
  )
}

export function getWorkspaceLspStatus(
  conversationId: string,
  projectId: string,
): Promise<WorkspaceLspStatus> {
  const search = new URLSearchParams({ projectId })
  return request<WorkspaceLspStatus>(
    `${conversationBase(conversationId)}/lsp/status?${search.toString()}`,
  )
}

export function syncWorkspaceLspDiagnostics(
  conversationId: string,
  input: WorkspaceLspDocumentInput,
): Promise<WorkspaceLspDiagnosticsResult> {
  return request<WorkspaceLspDiagnosticsResult>(
    `${conversationBase(conversationId)}/lsp/diagnostics`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  )
}

export function requestWorkspaceLsp(
  conversationId: string,
  input: WorkspaceLspDocumentInput & {
    method: WorkspaceLspRequestMethod
    position: WorkspaceLspPosition
  },
): Promise<WorkspaceLspRequestResult> {
  return request<WorkspaceLspRequestResult>(
    `${conversationBase(conversationId)}/lsp/request`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  )
}

const REASON_TITLES: Record<string, string> = {
  extension_not_allowed: '不支持的文件类型',
  binary_file: '无法作为文本打开',
  file_too_large: '文件过大',
  sha256_mismatch: '保存冲突',
  target_changed: '保存冲突',
  target_exists: '目标已存在',
  directory_not_empty: '目录非空',
  path_traversal: '路径越界',
  path_escape: '路径越界',
  protected_path: '受保护路径',
  symlink: '不允许的链接路径',
  outside_workspace: '路径越界',
  unreadable_path: '无法访问路径',
  unreadable_directory: '无法读取目录',
  not_a_directory: '目录无效',
  unresolvable_path: '路径无效',
  unresolvable_root: '工作树无效',
  not_a_file: '不是普通文件',
  not_installed: '语言服务器未安装',
  invalid_override: '语言服务器配置无效',
  content_too_large: '内容过大',
  workspace_changed: '工作树已切换',
}

const CODE_TITLES: Record<string, string> = {
  VERSION_CONFLICT: '保存冲突',
  WRITER_LOCK_CONFLICT: '项目正在写入',
  CONVERSATION_READ_ONLY: '会话只读',
  TARGET_SCOPE_MISMATCH: '项目不在会话范围内',
  RESOURCE_NOT_FOUND: '资源不存在',
  REQUEST_TOO_LARGE: '请求或文件过大',
  PATH_NOT_ALLOWED: '路径不被允许',
  IDEMPOTENCY_KEY_REUSED: '请求重复冲突',
  LSP_UNAVAILABLE: '语言服务器不可用',
  LSP_UNSUPPORTED_LANGUAGE: '不支持该语言的 LSP',
  LSP_TIMEOUT: '语言服务器超时',
  LSP_REQUEST_FAILED: '语言服务器请求失败',
  LSP_START_FAILED: '语言服务器启动失败',
  SERVICE_SHUTTING_DOWN: '服务正在关闭',
  NETWORK_ERROR: '无法连接本机服务',
  REQUEST_TIMEOUT: '请求超时',
}

function serverMessage(error: P2ApiError): string {
  const zh = typeof error.message === 'string' ? error.message : ''
  if (zh && /[\u3400-\u9fff]/.test(zh)) return zh
  if (error.messageEn) return error.messageEn
  return zh || error.code
}

export function workspaceErrorInfo(error: unknown): WorkspaceErrorInfo {
  if (error instanceof P2ApiError) {
    const details =
      error.details && typeof error.details === 'object'
        ? (error.details as Record<string, unknown>)
        : null
    const reason = typeof details?.reason === 'string' ? details.reason : null
    const conflict = error.code === 'VERSION_CONFLICT'
    const title =
      (reason && REASON_TITLES[reason]) ||
      CODE_TITLES[error.code] ||
      (error.status === 0 ? '网络错误' : '操作失败')
    let message = serverMessage(error)
    if (reason === 'file_too_large' && typeof details?.maxBytes === 'number') {
      message = `${REASON_TITLES.file_too_large}：文件超过编辑器上限 ${details.maxBytes.toLocaleString('en-US')} 字节。`
    } else if (reason === 'sha256_mismatch') {
      message = '文件已在别处被修改，本次保存已取消；你的草稿仍保留，请重新加载后再保存。'
    } else if (error.code === 'WRITER_LOCK_CONFLICT') {
      message = message || '项目正在被其他会话或任务写入，请稍后重试。'
    }
    const diagnosticParts = [
      `HTTP ${error.status}`,
      error.code,
      reason,
      typeof details?.path === 'string' ? details.path : null,
    ].filter((part): part is string => Boolean(part))
    return {
      title,
      message,
      diagnostic: diagnosticParts.join(' · '),
      conflict,
      code: error.code,
      status: error.status,
      reason,
    }
  }
  if (error instanceof Error) {
    return {
      title: '请求失败',
      message: error.message || error.name,
      diagnostic: error.name,
      conflict: false,
      code: null,
      status: null,
      reason: null,
    }
  }
  return {
    title: '请求失败',
    message: typeof error === 'string' && error ? error : '未知错误。',
    diagnostic: '',
    conflict: false,
    code: null,
    status: null,
    reason: null,
  }
}

export function workspaceErrorText(error: unknown): string {
  const info = workspaceErrorInfo(error)
  return info.diagnostic ? `${info.title}：${info.message}（${info.diagnostic}）` : `${info.title}：${info.message}`
}
