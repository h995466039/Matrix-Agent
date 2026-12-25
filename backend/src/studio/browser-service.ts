import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { ApiError } from '../errors.js'
import { isInside, makeId, nowIso } from '../util.js'
import type { StudioEventStore } from './events.js'
import {
  BROWSER_CONTROL_PLANE_PORT,
  BROWSER_MAX_PROFILE_BYTES,
  BrowserRuntime,
  BrowserRuntimeError,
  ensureStudioBrowserSchema,
  resolveBrowserNavigationUrl,
  type BrowserActionExecutionOptions,
  type BrowserActionInput,
  type BrowserActionResult,
  type BrowserAnnotationView,
  type BrowserDownloadEvent,
  type BrowserExecutable,
  type BrowserExecutableName,
  type BrowserProfileScope,
  type BrowserRecordsQuery,
  type BrowserRecordsResult,
  type BrowserRuntimeOptions,
  type BrowserSnapshotView,
  type BrowserTabView,
  type BrowserUrlPolicy,
  type BrowserView,
  BROWSER_PROFILE_SCOPES,
} from './browser-runtime.js'
import {
  browserRuntimeStatus,
  envFlag,
  resolveBrowserRuntime,
  type BrowserRuntimeStatus,
} from './chromium-runtime.js'

export interface StudioBrowserServiceDeps {
  db: RelayDatabase
  env: RuntimeEnvironment
  events: StudioEventStore
  /** Injectable Node environment/options for deterministic tests. */
  nodeEnv?: NodeJS.ProcessEnv
  profileRoot?: string
  allowLocalOrigins?: readonly string[]
  controlPlanePort?: number
}

export interface CreateWorkspaceBrowserInput {
  url?: string
  projectId?: string
  worktreePath?: string
  conversationId?: string
  ownerSessionId?: string
  profileMode?: 'ephemeral' | 'persistent'
  profileScope?: BrowserProfileScope
  profileId?: string
  keepProfileOnClose?: boolean
  allowLocalPreview?: boolean
  allowSystemFallback?: boolean
  viewport?: { width: number; height: number }
}

export interface CreateBrowserProfileInput {
  name: string
  scope: BrowserProfileScope
  scopeId?: string
  persistent?: boolean
}

export interface CloneBrowserProfileInput {
  name?: string
}

export interface CreateBrowserAnnotationInput {
  body: string
  url?: string
  selectedRef?: string
  createdBy?: string
}

export interface BrowserDownloadView {
  id: string
  browserId: string
  tabId: string | null
  url: string
  suggestedFilename: string | null
  targetPath: string | null
  state: 'pending' | 'approved' | 'completed' | 'canceled' | 'failed'
  bytes: number | null
  createdAt: string
  updatedAt: string
}

export interface BrowserProfileView {
  id: string
  name: string
  scope: BrowserProfileScope
  scopeId: string | null
  profileDir: string
  persistent: boolean
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

export interface ListBrowserProfilesQuery {
  workspaceId?: string
  projectId?: string
  scope?: BrowserProfileScope
  scopeId?: string
}

interface WorkspaceRow {
  id: string
  name: string
  kind?: string | null
  archived_at?: string | null
  metadata_json?: string | null
  exchange_dir?: string | null
}

interface BrowserSessionRecordRow {
  id: string
  cid: string
  state: string
  url: string
  title: string | null
  page_revision: number | string
  error: string | null
  created_at: string
  updated_at: string
  closed_at: string | null
  tabs_json: string | null
  active_tab_id: string | null
  profile_mode: string | null
  profile_scope: string | null
  profile_key: string | null
  keep_profile: number | string | null
  space_id: string | null
  project_id: string | null
  worktree_path: string | null
  owner_session_id: string | null
  runtime_kind: string | null
  runtime_version: string | null
  profile_id: string | null
  last_actor: string | null
}

interface ProfileRow {
  id: string
  name: string
  scope: string
  scope_id: string | null
  profile_dir: string
  persistent: number | string
  created_at: string
  updated_at: string
  last_used_at: string | null
}

interface AnnotationRow {
  id: string
  browser_id: string
  tab_id: string
  body: string
  url: string | null
  selected_ref: string | null
  created_by: string
  created_at: string
  resolved_at: string | null
}

interface DownloadRow {
  id: string
  browser_id: string
  tab_id: string | null
  url: string
  suggested_filename: string | null
  target_path: string | null
  state: string
  bytes: number | string | null
  created_at: string
  updated_at: string
}

function sanitizeDownloadUrl(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`.slice(0, MAX_ANNOTATION_URL)
    }
  } catch {
    // fall through to redacted cap
  }
  return trimmed.replace(/[\r\n\u0000-\u001f\u007f]/g, '').slice(0, MAX_ANNOTATION_URL)
}

function safeDownloadFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const base = path.basename(raw.replace(/\\/g, '/')).replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim()
  if (!base || base === '.' || base === '..') return null
  return base.length > 255 ? base.slice(0, 255) : base
}

function mapDownloadRow(row: DownloadRow): BrowserDownloadView {
  const state =
    row.state === 'pending' ||
    row.state === 'approved' ||
    row.state === 'completed' ||
    row.state === 'canceled' ||
    row.state === 'failed'
      ? row.state
      : 'failed'
  return {
    id: row.id,
    browserId: row.browser_id,
    tabId: row.tab_id ?? null,
    url: row.url,
    suggestedFilename: row.suggested_filename ?? null,
    targetPath: row.target_path ?? null,
    state,
    bytes: row.bytes === null || row.bytes === undefined ? null : Number(row.bytes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const MAX_PROFILE_NAME = 120
const MAX_SCOPE_ID = 128
const MAX_ANNOTATION_BODY = 4_000
const MAX_ANNOTATION_URL = 2_048
const MAX_PREFETCH_RECORD = 500

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * Workspace policy gate for agent browser use. `browser.use` defaults to true;
 * metadata may store `{browser:{use:false}}`, `{browserUse:false}` or
 * `{browser_use:false}`.
 */
export function workspaceBrowserUseEnabled(metadataRaw: unknown): boolean {
  const metadata = parseMetadata(metadataRaw)
  const browser = metadata.browser
  if (browser && typeof browser === 'object' && (browser as Record<string, unknown>).use === false) return false
  if (metadata.browserUse === false) return false
  if (metadata.browser_use === false) return false
  return true
}

function normalizeProfileScope(value: unknown, fallback: BrowserProfileScope): BrowserProfileScope {
  return value === 'workspace' || value === 'project' || value === 'conversation' || value === 'session'
    ? value
    : fallback
}

function inferExecutableName(filePath: string): BrowserExecutableName {
  const lower = path.basename(filePath).toLowerCase()
  if (lower.includes('msedge') || lower.includes('edge')) return 'edge'
  if (lower.includes('chrome')) return 'chrome'
  if (lower.includes('chromium')) return 'chromium'
  return 'browser'
}

function actorSessionId(actor: string): string | null {
  return actor.startsWith('agent:') ? actor.slice('agent:'.length) : null
}

function summarizeAnnotationBody(body: string): string {
  const compact = body.replace(/\s+/g, ' ').trim()
  return compact.length > 160 ? `${compact.slice(0, 160)}…` : compact
}

function mapAnnotationRow(row: AnnotationRow): BrowserAnnotationView {
  return {
    id: row.id,
    browserId: row.browser_id,
    tabId: row.tab_id,
    body: row.body,
    url: row.url,
    selectedRef: row.selected_ref,
    createdBy: row.created_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
  }
}

function mapProfileRow(row: ProfileRow): BrowserProfileView {
  return {
    id: row.id,
    name: row.name,
    scope: normalizeProfileScope(row.scope, 'workspace'),
    scopeId: row.scope_id ?? null,
    profileDir: row.profile_dir,
    persistent: Boolean(Number(row.persistent ?? 1)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at ?? null,
  }
}

function mapBrowserRowToViewFallback(row: BrowserSessionRecordRow, tabs: BrowserTabView[]): BrowserView {
  const runtimeKind: 'managed' | 'system' = row.runtime_kind === 'managed' ? 'managed' : 'system'
  const profileMode = row.profile_mode === 'persistent' ? 'persistent' : 'ephemeral'
  const profileScope = normalizeProfileScope(row.profile_scope, 'conversation')
  return {
    browserId: row.id,
    pageRevision: Number(row.page_revision) || 1,
    snapshotRevision: 1,
    title: row.title ?? '',
    url: row.url,
    loading: false,
    state: row.state === 'open' ? 'open' : 'closed',
    canGoBack: false,
    canGoForward: false,
    viewport: { width: 1280, height: 800 },
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
    tabs,
    activeTabId: row.active_tab_id ?? null,
    profile: {
      mode: profileMode,
      scope: profileScope,
      key: row.profile_key ?? null,
      persistent: profileMode === 'persistent',
      keepOnClose: Boolean(Number(row.keep_profile ?? 0)) && profileMode === 'persistent',
      retained: false,
    },
    selectedElement: null,
    localPreviewOrigin: null,
    workspaceId: row.space_id ?? null,
    spaceId: row.space_id ?? null,
    projectId: row.project_id ?? null,
    worktreePath: row.worktree_path ?? null,
    ownerSessionId: row.owner_session_id ?? null,
    runtime: runtimeKind,
    runtimeKind,
    runtimeVersion: row.runtime_version ?? null,
    profileId: row.profile_id ?? null,
    lastActor: row.last_actor ?? null,
    annotations: [],
    annotationsCount: 0,
  }
}

function parseStoredTabsForFallback(raw: string | null | undefined): BrowserTabView[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
      .map((entry) => ({
        tabId: String(entry.tabId ?? ''),
        title: typeof entry.title === 'string' ? entry.title : '',
        url: typeof entry.url === 'string' ? entry.url : 'about:blank',
        loading: Boolean(entry.loading),
        canGoBack: Boolean(entry.canGoBack),
        canGoForward: Boolean(entry.canGoForward),
        active: Boolean(entry.active),
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : nowIso(),
        profileId: null,
        annotationsCount: 0,
      }))
      .filter((tab) => tab.tabId.length > 0)
  } catch {
    return []
  }
}

/**
 * Workspace-scoped embedded Chromium browser sessions, persistent profiles,
 * snapshots/elementRefs, annotations and shared legacy conversation runtime.
 */
export class StudioBrowserService {
  private runtime: BrowserRuntime | null = null
  private runtimeStatusCache: BrowserRuntimeStatus | null = null
  private readonly downloadIds = new Map<string, string>()
  readonly profileRoot: string
  readonly downloadRoot: string
  private readonly controlPlanePort: number

  constructor(readonly deps: StudioBrowserServiceDeps) {
    this.profileRoot = deps.profileRoot ?? path.join(deps.env.dataDir, 'browser-profiles')
    this.downloadRoot = path.join(deps.env.dataDir, 'browser-downloads')
    this.controlPlanePort =
      typeof deps.controlPlanePort === 'number' && Number.isInteger(deps.controlPlanePort) && deps.controlPlanePort > 0
        ? deps.controlPlanePort
        : deps.env.port > 0
          ? deps.env.port
          : BROWSER_CONTROL_PLANE_PORT
    try {
      ensureStudioBrowserSchema(deps.db)
    } catch {
      // schema migration is best-effort here; the runtime will retry on first launch.
    }
  }

  private get nodeEnv(): NodeJS.ProcessEnv {
    return this.deps.nodeEnv ?? process.env
  }

  /** Shared BrowserRuntime used by both legacy conversation routes and new workspace routes. */
  getOrCreateRuntime(options: Partial<BrowserRuntimeOptions> = {}): BrowserRuntime {
    if (this.runtime) return this.runtime
    let executableOption = options.executable
    if (executableOption === undefined) {
      try {
        const resolution = resolveBrowserRuntime({
          env: this.nodeEnv,
          dataDir: this.deps.env.dataDir,
          allowSystemFallback: false,
        })
        if (resolution.available && resolution.executablePath) executableOption = resolution.executablePath
      } catch {
        // Legacy runtime falls back to system discovery below when unresolved.
      }
    }
    const runtimeEnv: BrowserRuntimeOptions = {
      db: this.deps.db,
      env: this.nodeEnv,
      profileRoot: options.profileRoot ?? this.profileRoot,
      controlPlanePort: options.controlPlanePort ?? this.controlPlanePort,
      downloadRoot: options.downloadRoot ?? this.downloadRoot,
      onDownload: options.onDownload ?? ((event) => this.handleDownloadEvent(event)),
      ...(this.deps.allowLocalOrigins !== undefined || options.allowLocalOrigins !== undefined
        ? {allowLocalOrigins: options.allowLocalOrigins ?? this.deps.allowLocalOrigins}
        : {}),
      ...(options.maxSessions !== undefined ? {maxSessions: options.maxSessions} : {}),
      ...(options.maxProfileBytes !== undefined ? {maxProfileBytes: options.maxProfileBytes} : {}),
      ...(executableOption !== undefined && executableOption !== null ? {executable: executableOption} : {}),
    }
    this.runtime = new BrowserRuntime(runtimeEnv)
    return this.runtime
  }

  async close(): Promise<void> {
    const runtime = this.runtime
    this.runtime = null
    this.runtimeStatusCache = null
    this.downloadIds.clear()
    if (runtime) await runtime.close()
  }

  // ----- runtime status ---------------------------------------------------

  getRuntimeStatus(probe = false): BrowserRuntimeStatus {
    if (!probe && this.runtimeStatusCache) return this.runtimeStatusCache
    const resolution = resolveBrowserRuntime({
      env: this.nodeEnv,
      dataDir: this.deps.env.dataDir,
      allowSystemFallback: envFlag(this.nodeEnv.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK),
    })
    this.runtimeStatusCache = browserRuntimeStatus(resolution)
    return this.runtimeStatusCache
  }

  // ----- policy / rows ----------------------------------------------------

  private urlPolicy(): BrowserUrlPolicy {
    const envOrigins = (this.nodeEnv.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    return {
      allowLocalOrigins: [...(this.deps.allowLocalOrigins ?? []), ...envOrigins],
      controlPlanePort: this.controlPlanePort,
    }
  }

  private requireWorkspace(workspaceId: string, flags: { writable?: boolean } = {}): WorkspaceRow {
    const row = this.deps.db
      .prepare('SELECT id, name, kind, archived_at, metadata_json, exchange_dir FROM studio_spaces WHERE id = ?')
      .get(workspaceId) as WorkspaceRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `工作区 ${workspaceId} 不存在。`, `Workspace ${workspaceId} was not found.`, {
        id: workspaceId,
      })
    }
    if (flags.writable && row.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `工作区 ${workspaceId} 已归档，不能执行该操作。`,
        `Workspace ${workspaceId} is archived and cannot be modified.`,
        { id: workspaceId, archivedAt: row.archived_at },
      )
    }
    return row
  }

  requireBrowserRow(browserId: string): BrowserSessionRecordRow {
    const row = this.deps.db
      .prepare('SELECT * FROM studio_browser_sessions WHERE id = ?')
      .get(browserId) as BrowserSessionRecordRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `浏览器 ${browserId} 不存在。`, `Browser ${browserId} was not found.`, {
        id: browserId,
      })
    }
    return row
  }

  getWorkspaceRow(workspaceId: string): WorkspaceRow | null {
    const row = this.deps.db
      .prepare('SELECT id, name, kind, archived_at, metadata_json, exchange_dir FROM studio_spaces WHERE id = ?')
      .get(workspaceId) as WorkspaceRow | undefined
    return row ?? null
  }

  getBrowserRowRaw(browserId: string): BrowserSessionRecordRow | null {
    const row = this.deps.db
      .prepare('SELECT * FROM studio_browser_sessions WHERE id = ?')
      .get(browserId) as BrowserSessionRecordRow | undefined
    return row ?? null
  }

  private annotationRows(browserId: string, tabId?: string): AnnotationRow[] {
    if (tabId !== undefined) {
      return this.deps.db
        .prepare('SELECT * FROM studio_browser_annotations WHERE browser_id = ? AND tab_id = ? ORDER BY created_at ASC, id ASC')
        .all(browserId, tabId) as unknown as AnnotationRow[]
    }
    return this.deps.db
      .prepare('SELECT * FROM studio_browser_annotations WHERE browser_id = ? ORDER BY created_at ASC, id ASC')
      .all(browserId) as unknown as AnnotationRow[]
  }

  private annotationsForTab(row: BrowserSessionRecordRow, tabId: string | null | undefined): BrowserAnnotationView[] {
    if (!tabId) return []
    return this.annotationRows(row.id, tabId).map(mapAnnotationRow)
  }

  private decorateView(view: BrowserView, row: BrowserSessionRecordRow): BrowserView {
    const annotationRows = this.deps.db
      .prepare('SELECT tab_id, COUNT(*) AS count FROM studio_browser_annotations WHERE browser_id = ? GROUP BY tab_id')
      .all(row.id) as Array<{ tab_id: string; count: number | bigint }>
    const counts = new Map<string, number>()
    let totalAnnotations = 0
    for (const entry of annotationRows) {
      const count = Number(entry.count) || 0
      counts.set(entry.tab_id, count)
      totalAnnotations += count
    }
    const tabs: BrowserTabView[] = view.tabs.map((tab) => ({
      ...tab,
      profileId: row.profile_id ?? tab.profileId ?? null,
      annotationsCount: counts.get(tab.tabId) ?? 0,
    }))
    const runtimeKind: 'managed' | 'system' = row.runtime_kind === 'system' ? 'system' : 'managed'
    const activeTabId = view.activeTabId ?? tabs.find((tab) => tab.active)?.tabId ?? null
    return {
      ...view,
      tabs,
      activeTabId,
      workspaceId: row.space_id ?? null,
      spaceId: row.space_id ?? null,
      projectId: row.project_id ?? null,
      worktreePath: row.worktree_path ?? null,
      ownerSessionId: row.owner_session_id ?? null,
      runtime: runtimeKind,
      runtimeKind,
      runtimeVersion: row.runtime_version ?? null,
      profileId: row.profile_id ?? null,
      lastActor: row.last_actor ?? null,
      annotations: this.annotationsForTab(row, activeTabId),
      annotationsCount: totalAnnotations,
    }
  }

  private emitBrowserEvent(
    type: string,
    row: Pick<BrowserSessionRecordRow, 'id' | 'space_id'>,
    payload: Record<string, unknown>,
    actor?: string | null,
  ): void {
    const sessionId = actor ? actorSessionId(actor) : null
    try {
      this.deps.events.emit(type, payload, {
        workspaceId: row.space_id ?? null,
        browserId: row.id,
        ...(sessionId ? { sessionId } : {}),
      })
    } catch {
      // Event logging must never fail the browser operation.
    }
  }

  // ----- workspace browser sessions --------------------------------------

  private async decorateLiveView(row: BrowserSessionRecordRow): Promise<BrowserView> {
    const runtime = this.getOrCreateRuntime()
    let view: BrowserView
    try {
      view = await runtime.get(row.cid, row.id)
    } catch (error) {
      if (error instanceof BrowserRuntimeError && error.code === 'RESOURCE_NOT_FOUND') {
        view = mapBrowserRowToViewFallback(row, parseStoredTabsForFallback(row.tabs_json))
      } else {
        throw error
      }
    }
    return this.decorateView(view, row)
  }

  async listBrowsers(workspaceId: string, query: { includeClosed?: boolean } = {}): Promise<BrowserView[]> {
    this.requireWorkspace(workspaceId)
    this.getOrCreateRuntime()
    const rows = this.deps.db
      .prepare('SELECT * FROM studio_browser_sessions WHERE space_id = ? ORDER BY created_at DESC, id DESC')
      .all(workspaceId) as unknown as BrowserSessionRecordRow[]
    const items: BrowserView[] = []
    for (const row of rows) {
      if (!query.includeClosed && row.state !== 'open') continue
      items.push(await this.decorateLiveView(row))
    }
    return items
  }

  async getBrowser(browserId: string): Promise<BrowserView> {
    const row = this.requireBrowserRow(browserId)
    this.getOrCreateRuntime()
    return this.decorateLiveView(row)
  }

  async createBrowser(workspaceId: string, input: CreateWorkspaceBrowserInput): Promise<BrowserView> {
    const workspace = this.requireWorkspace(workspaceId, { writable: true })
    const rawUrl = input.url ?? 'about:blank'

    // Owner session must exist in the same workspace.
    if (input.ownerSessionId) {
      const sessionRow = this.deps.db
        .prepare('SELECT id, space_id, state FROM studio_agent_sessions WHERE id = ?')
        .get(input.ownerSessionId) as { id: string; space_id: string | null; state: string } | undefined
      if (!sessionRow) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', `会话 ${input.ownerSessionId} 不存在。`, `Agent session ${input.ownerSessionId} was not found.`, {
          sessionId: input.ownerSessionId,
        })
      }
      if (sessionRow.space_id !== workspaceId) {
        throw new ApiError(
          409,
          'TARGET_SCOPE_MISMATCH',
          `会话 ${input.ownerSessionId} 不属于工作区 ${workspaceId}。`,
          `Agent session ${input.ownerSessionId} does not belong to workspace ${workspaceId}.`,
          { sessionId: input.ownerSessionId, sessionSpaceId: sessionRow.space_id ?? null, workspaceId },
        )
      }
    }

    if (input.conversationId) {
      const conversation = this.deps.db
        .prepare(
          `SELECT w.id, w.state FROM work_conversations w
           JOIN studio_conversations s ON s.cid = w.id
           WHERE w.id = ?`,
        )
        .get(input.conversationId) as { id: string; state: string } | undefined
      if (!conversation) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', `会话 ${input.conversationId} 不存在。`, `Conversation ${input.conversationId} was not found.`, {
          conversationId: input.conversationId,
        })
      }
      if (conversation.state !== 'active' && conversation.state !== 'paused') {
        throw new ApiError(
          409,
          'CONVERSATION_READ_ONLY',
          `会话 ${input.conversationId} 当前状态为 ${conversation.state}，只读时不能创建浏览器。`,
          `Conversation ${input.conversationId} is ${conversation.state} and cannot create a browser.`,
          { conversationId: input.conversationId, state: conversation.state },
        )
      }
    }

    let worktreePath: string | null = null
    if (input.worktreePath !== undefined) {
      const raw = input.worktreePath.trim()
      if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'worktreePath 不合法。', 'worktreePath is invalid.', {
          field: 'worktreePath',
        })
      }
      if (!path.isAbsolute(raw)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'worktreePath 必须是绝对路径。', 'worktreePath must be an absolute path.', {
          field: 'worktreePath',
        })
      }
      worktreePath = path.resolve(raw)
    }

    if (input.profileMode === 'ephemeral' && input.profileId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'profileId 需要 persistent profileMode，不能与 ephemeral 同时使用。',
        'profileId requires persistent profileMode and cannot be combined with ephemeral.',
        { field: 'profileId' },
      )
    }
    const profileRow = input.profileId ? this.requireProfileRow(input.profileId) : null
    const profileMode = profileRow || input.profileMode === 'persistent' ? 'persistent' : 'ephemeral'
    const requestedScope = normalizeProfileScope(input.profileScope ?? profileRow?.scope ?? 'workspace', 'workspace')
    let profileScope: BrowserProfileScope = profileRow ? normalizeProfileScope(profileRow.scope, 'workspace') : requestedScope
    let profileKey: string
    let persistentProfileDir: string | null = null
    let keepProfileOnClose = input.keepProfileOnClose ?? profileMode === 'persistent'
    if (profileRow) {
      this.assertProfileUsable(profileRow, workspaceId, input)
      persistentProfileDir = profileRow.profile_dir
      profileKey = profileRow.scope_id ?? profileRow.id
      keepProfileOnClose = input.keepProfileOnClose ?? true
    } else if (profileMode === 'persistent') {
      if (profileScope === 'workspace') profileKey = workspaceId
      else if (profileScope === 'project') {
        if (!input.projectId) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'project profile scope 需要 projectId。', 'project profile scope requires projectId.', {
            field: 'projectId',
          })
        }
        profileKey = input.projectId
      } else if (profileScope === 'conversation') {
        if (!input.conversationId) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'conversation profile scope 需要 conversationId。', 'conversation profile scope requires conversationId.', {
            field: 'conversationId',
          })
        }
        profileKey = input.conversationId
      } else {
        if (!input.ownerSessionId) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'session profile scope 需要 ownerSessionId。', 'session profile scope requires ownerSessionId.', {
            field: 'ownerSessionId',
          })
        }
        profileKey = input.ownerSessionId
      }
    } else {
      profileKey =
        profileScope === 'conversation'
          ? input.conversationId ?? `workspace:${workspaceId}`
          : profileScope === 'project'
            ? input.projectId ?? workspaceId
            : profileScope === 'session'
              ? input.ownerSessionId ?? workspaceId
              : workspaceId
    }

    // Validate initial URL against the URL/SSRF policy before runtime resolution.
    resolveBrowserNavigationUrl(rawUrl, this.urlPolicy(), input.allowLocalPreview === true, null)

    const allowFallback = input.allowSystemFallback === true || envFlag(this.nodeEnv.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK)
    const resolution = resolveBrowserRuntime({
      env: this.nodeEnv,
      dataDir: this.deps.env.dataDir,
      allowSystemFallback: allowFallback,
    })
    if (!resolution.available || !resolution.executablePath) {
      throw new ApiError(
        422,
        'BROWSER_RUNTIME_UNAVAILABLE',
        `托管 Chromium 运行时不可用。${resolution.remediation ?? '请安装托管 Chromium 运行时。'}`,
        `Managed Chromium runtime is unavailable. ${resolution.remediation ?? 'Install the managed Chromium runtime.'}`,
        { runtime: resolution, remediation: resolution.remediation, reason: resolution.reason },
      )
    }
    const runtimeKind: 'managed' | 'system' = resolution.kind === 'system' ? 'system' : 'managed'
    const executablePath = resolution.executablePath
    const executable: BrowserExecutable = {
      path: executablePath,
      name: inferExecutableName(executablePath),
      explicit: true,
    }
    const runtime = this.getOrCreateRuntime()
    const cid = input.conversationId ?? `workspace:${workspaceId}`
    let view: BrowserView
    try {
      view = await runtime.create(cid, rawUrl, {
        profileMode,
        profileScope,
        profileKey,
        ...(persistentProfileDir ? {persistentProfileDir} : {}),
        keepProfileOnClose,
        ...(input.allowLocalPreview !== undefined ? {allowLocalPreview: input.allowLocalPreview } : {}),
        executable,
        allowDownloads: true,
        ...(input.viewport ? {viewport: input.viewport} : {}),
      })
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error
      throw error
    }
    const browserId = view.browserId
    try {
      const now = nowIso()
      this.deps.db
        .prepare(
          `UPDATE studio_browser_sessions
           SET space_id = ?, project_id = ?, worktree_path = ?, owner_session_id = ?,
               runtime_kind = ?, runtime_version = ?, profile_id = ?, last_actor = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          workspaceId,
          input.projectId ?? null,
          worktreePath,
          input.ownerSessionId ?? null,
          runtimeKind,
          resolution.version ?? null,
          profileRow?.id ?? null,
          'operator',
          now,
          browserId,
        )
      if (profileRow) {
        this.deps.db
          .prepare('UPDATE studio_browser_profiles SET last_used_at = ?, updated_at = ? WHERE id = ?')
          .run(now, now, profileRow.id)
      }
    } catch (error) {
      try {
        await runtime.closeSession(cid, browserId, { keepProfile: false })
      } catch {
        // ignore cleanup failure
      }
      throw error
    }
    const row = this.requireBrowserRow(browserId)
    const decorated = this.decorateView(view, row)
    this.emitBrowserEvent(
      'studio.browser.session',
      row,
      {
        action: 'created',
        browserId,
        workspaceId,
        url: decorated.url.length > 300 ? `${decorated.url.slice(0, 300)}…` : decorated.url,
        title: decorated.title.length > 200 ? `${decorated.title.slice(0, 200)}…` : decorated.title,
        runtimeKind,
        runtimeVersion: resolution.version ?? null,
        profileId: profileRow?.id ?? null,
        projectId: input.projectId ?? null,
        ownerSessionId: input.ownerSessionId ?? null,
        actor: 'operator',
      },
    )
    void workspace
    return decorated
  }

  /** Controlled roots that workspace browsers may upload local files from. */
  private allowedUploadRootsForBrowser(row: BrowserSessionRecordRow): string[] {
    const roots = new Set<string>()
    const add = (candidate: unknown): void => {
      if (typeof candidate !== 'string' || !candidate.trim()) return
      if (!path.isAbsolute(candidate.trim())) return
      roots.add(path.resolve(candidate.trim()))
    }
    if (row.space_id) {
      const workspace = this.deps.db
        .prepare('SELECT exchange_parent_dir, exchange_dir FROM studio_spaces WHERE id = ?')
        .get(row.space_id) as { exchange_parent_dir?: string | null; exchange_dir?: string | null } | undefined
      if (workspace) {
        add(workspace.exchange_dir)
      }
      try {
        const projects = this.deps.db
          .prepare(
            `SELECT p.path AS path, p.worktree_root AS worktree_root
             FROM studio_space_members m
             JOIN projects p ON p.id = m.project_id
             WHERE m.space_id = ?`,
          )
          .all(row.space_id) as Array<{ path?: string | null; worktree_root?: string | null }>
        for (const project of projects) {
          add(project.path)
          add(project.worktree_root)
        }
      } catch {
        // Legacy databases may lack workspace member rows; skip.
      }
      try {
        const worktrees = this.deps.db
          .prepare('SELECT path FROM studio_workspace_worktrees WHERE space_id = ? AND removed_at IS NULL')
          .all(row.space_id) as Array<{ path?: string | null }>
        for (const worktree of worktrees) add(worktree.path)
      } catch {
        // ignore missing workspace worktree table
      }
      try {
        const legacyWorktrees = this.deps.db
          .prepare('SELECT worktree_path FROM studio_space_worktrees WHERE space_id = ?')
          .all(row.space_id) as Array<{ worktree_path?: string | null }>
        for (const worktree of legacyWorktrees) add(worktree.worktree_path)
      } catch {
        // ignore missing legacy worktree table
      }
    }
    add(this.deps.env.artifactsDir)
    add(path.join(this.deps.env.dataDir, 'attachments'))
    return [...roots]
  }

  async act(
    browserId: string,
    input: BrowserActionInput,
    actor = 'operator',
  ): Promise<BrowserActionResult> {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    const executionOptions: BrowserActionExecutionOptions =
      input.action === 'upload' ? { allowedUploadRoots: this.allowedUploadRootsForBrowser(row) } : {}
    const outcome = await runtime.actDetailed(row.cid, browserId, input, executionOptions)
    const now = nowIso()
    this.deps.db
      .prepare('UPDATE studio_browser_sessions SET last_actor = ?, updated_at = ? WHERE id = ?')
      .run(actor, now, browserId)
    const latestRow = this.requireBrowserRow(browserId)
    const view = this.decorateView(outcome.view, latestRow)
    const sessionId = actorSessionId(actor)
    this.emitBrowserEvent(
      'studio.browser.session',
      latestRow,
      {
        action: 'action',
        browserAction: input.action,
        actor,
        actorKind: sessionId ? 'agent' : 'operator',
        pageRevision: view.pageRevision,
        snapshotRevision: view.snapshotRevision,
        activeTabId: view.activeTabId,
        tabCount: view.tabs.length,
      },
      actor,
    )
    if (input.action === 'newTab' || input.action === 'closeTab' || input.action === 'switchTab') {
      this.emitBrowserEvent(
        'studio.browser.tab',
        latestRow,
        {
          action: input.action,
          browserId,
          workspaceId: latestRow.space_id ?? null,
          tabId: input.action === 'switchTab' ? input.tabId : view.activeTabId,
          activeTabId: view.activeTabId,
          tabCount: view.tabs.length,
          actor,
        },
        actor,
      )
    }
    let snapshot: BrowserSnapshotView | undefined
    if (outcome.snapshot) {
      snapshot = {
        ...outcome.snapshot,
        annotations: this.annotationsForTab(latestRow, outcome.snapshot.tabId),
      }
    }
    return {
      view,
      ...(Object.prototype.hasOwnProperty.call(outcome, 'result') && outcome.result !== undefined
        ? { result: outcome.result }
        : {}),
      ...(snapshot ? { snapshot } : {}),
    }
  }

  async closeBrowser(browserId: string, options: { keepProfile?: boolean } = {}): Promise<BrowserView> {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    const wasOpen = row.state !== 'closed' || row.closed_at === null
    const view = await runtime.closeSession(row.cid, browserId, options)
    const latestRow = this.requireBrowserRow(browserId)
    const decorated = this.decorateView(view, latestRow)
    if (wasOpen) {
      this.emitBrowserEvent(
        'studio.browser.session',
        latestRow,
        {
          action: 'closed',
          browserId,
          workspaceId: latestRow.space_id ?? null,
          keepProfile: options.keepProfile === true,
          profileRetained: decorated.profile.retained,
          actor: 'operator',
        },
        'operator',
      )
    }
    return decorated
  }

  async clearBrowserProfile(browserId: string): Promise<BrowserView> {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    const view = await runtime.clearProfileData(row.cid, browserId)
    if (row.profile_id) {
      // Named profiles live under <profileRoot>/profiles/<pid> rather than the
      // legacy scope hashed path; clear that controlled directory as well.
      const profile = this.deps.db
        .prepare('SELECT profile_dir FROM studio_browser_profiles WHERE id = ?')
        .get(row.profile_id) as { profile_dir: string } | undefined
      if (profile?.profile_dir) {
        const root = this.profilesDir()
        const target = path.resolve(profile.profile_dir)
        if (isInside(root, target) && target !== path.resolve(root)) {
          try {
            const stat = fs.lstatSync(target)
            if (stat.isSymbolicLink()) fs.unlinkSync(target)
            else if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          } catch {
            // missing/already removed is fine
          }
        }
      }
    }
    const latestRow = this.requireBrowserRow(browserId)
    const decorated = this.decorateView(view, latestRow)
    this.emitBrowserEvent(
      'studio.browser.session',
      latestRow,
      { action: 'profile-cleared', browserId, workspaceId: latestRow.space_id ?? null, actor: 'operator' },
      'operator',
    )
    return decorated
  }

  async snapshotBrowser(
    browserId: string,
    query: { tabId?: string; depth?: number; maxNodes?: number } = {},
  ): Promise<BrowserSnapshotView & { browserId: string }> {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    const snapshot = await runtime.snapshotDetail(row.cid, browserId, query)
    const latestRow = this.requireBrowserRow(browserId)
    return {
      ...snapshot,
      browserId,
      annotations: this.annotationsForTab(latestRow, snapshot.tabId),
    }
  }

  async screenshot(browserId: string): Promise<{ data: Buffer; revision: number }> {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    return runtime.screenshot(row.cid, browserId)
  }

  liveFrame(browserId: string) {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    return runtime.liveFrame(row.cid, browserId)
  }

  records(browserId: string, query: BrowserRecordsQuery = {}): BrowserRecordsResult {
    const runtime = this.getOrCreateRuntime()
    const row = this.requireBrowserRow(browserId)
    const safeQuery: BrowserRecordsQuery = {
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.limit === undefined ? {} : { limit: Math.min(MAX_PREFETCH_RECORD, query.limit) }),
    }
    return runtime.records(row.cid, browserId, safeQuery)
  }

  // ----- downloads --------------------------------------------------------

  private downloadIdFor(event: BrowserDownloadEvent): string | null {
    return this.downloadIds.get(`${event.browserId}:${event.guid}`) ?? null
  }

  handleDownloadEvent(event: BrowserDownloadEvent): void {
    const row = this.getBrowserRowRaw(event.browserId)
    if (!row) return
    const key = `${event.browserId}:${event.guid}`
    const now = nowIso()
    if (event.phase === 'begin') {
      const id = makeId('DLD')
      this.downloadIds.set(key, id)
      if (this.downloadIds.size > 200) {
        const oldest = this.downloadIds.keys().next().value as string | undefined
        if (oldest) this.downloadIds.delete(oldest)
      }
      const safeUrl = sanitizeDownloadUrl(event.url)
      const filename = safeDownloadFilename(event.suggestedFilename)
      try {
        this.deps.db
          .prepare(
            `INSERT INTO studio_browser_downloads(
               id, browser_id, tab_id, url, suggested_filename, target_path, state, bytes, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, ?)`,
          )
          .run(id, event.browserId, event.tabId ?? null, safeUrl, filename, now, now)
      } catch {
        this.downloadIds.delete(key)
        return
      }
      this.emitBrowserEvent(
        'studio.browser.download',
        row,
        {
          action: 'started',
          downloadId: id,
          browserId: event.browserId,
          workspaceId: row.space_id ?? null,
          suggestedFilename: filename,
          url: safeUrl,
          state: 'pending',
        },
        null,
      )
      return
    }
    let id = this.downloadIdFor(event)
    if (!id) return
    if (event.phase === 'progress') {
      const bytes = event.receivedBytes ?? event.bytes ?? null
      try {
        this.deps.db
          .prepare(
            `UPDATE studio_browser_downloads
             SET bytes = COALESCE(?, bytes), state = 'pending', updated_at = ?
             WHERE id = ? AND state = 'pending'`,
          )
          .run(bytes, now, id)
      } catch {
        // ignore progress update failures
      }
      return
    }
    this.downloadIds.delete(key)
    let state: 'completed' | 'canceled' | 'failed' = 'failed'
    if (event.phase === 'completed') state = 'completed'
    else if (event.phase === 'canceled') state = 'canceled'
    const bytes = event.receivedBytes ?? event.bytes ?? event.totalBytes ?? null
    let targetPath: string | null = null
    if (state === 'completed') {
      const browserRoot = path.resolve(this.downloadRoot, event.browserId)
      if (event.filePath) {
        const resolved = path.resolve(event.filePath)
        if (resolved !== browserRoot && isInside(browserRoot, resolved)) targetPath = resolved
      }
      if (!targetPath) {
        const filename = safeDownloadFilename(event.suggestedFilename)
        if (filename) {
          const candidate = path.resolve(browserRoot, filename)
          if (isInside(browserRoot, candidate) && fs.existsSync(candidate)) targetPath = candidate
        }
      }
    }
    try {
      this.deps.db
        .prepare(
          `UPDATE studio_browser_downloads
           SET state = ?, bytes = COALESCE(?, bytes), target_path = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(state, bytes, targetPath, now, id)
    } catch {
      return
    }
    const stored = this.deps.db
      .prepare('SELECT suggested_filename, url FROM studio_browser_downloads WHERE id = ?')
      .get(id) as { suggested_filename?: string | null; url?: string } | undefined
    this.emitBrowserEvent(
      'studio.browser.download',
      row,
      {
        action: state,
        downloadId: id,
        browserId: event.browserId,
        workspaceId: row.space_id ?? null,
        suggestedFilename: stored?.suggested_filename ?? null,
        url: stored?.url ?? sanitizeDownloadUrl(event.url),
        state,
        bytes,
      },
      null,
    )
  }

  listDownloads(browserId: string): BrowserDownloadView[] {
    this.requireBrowserRow(browserId)
    const rows = this.deps.db
      .prepare('SELECT * FROM studio_browser_downloads WHERE browser_id = ? ORDER BY created_at ASC, id ASC')
      .all(browserId) as unknown as DownloadRow[]
    return rows.map(mapDownloadRow)
  }

  // ----- annotations ------------------------------------------------------

  listAnnotations(browserId: string, tabId?: string): BrowserAnnotationView[] {
    this.requireBrowserRow(browserId)
    return this.annotationRows(browserId, tabId).map(mapAnnotationRow)
  }

  async createAnnotation(
    browserId: string,
    tabId: string,
    input: CreateBrowserAnnotationInput,
    actor = 'operator',
  ): Promise<BrowserAnnotationView> {
    const row = this.requireBrowserRow(browserId)
    const view = await this.getBrowser(browserId)
    const tab = view.tabs.find((entry) => entry.tabId === tabId)
    if (!tab) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `标签页 ${tabId} 不存在。`, `Tab ${tabId} was not found.`, {
        browserId,
        tabId,
      })
    }
    const body = typeof input.body === 'string' ? input.body.trim() : ''
    if (!body) {
      throw new ApiError(400, 'VALIDATION_ERROR', '标注内容不能为空。', 'Annotation body must not be empty.', {
        field: 'body',
      })
    }
    if (body.length > MAX_ANNOTATION_BODY) {
      throw new ApiError(413, 'REQUEST_TOO_LARGE', `标注内容最多 ${MAX_ANNOTATION_BODY} 个字符。`, `Annotation body is limited to ${MAX_ANNOTATION_BODY} characters.`, {
        field: 'body',
        maxLength: MAX_ANNOTATION_BODY,
      })
    }
    const url = input.url !== undefined ? input.url : tab.url
    if (url !== undefined && url !== null && (typeof url !== 'string' || url.length > MAX_ANNOTATION_URL || /[\u0000-\u001f\u007f]/.test(url))) {
      throw new ApiError(400, 'VALIDATION_ERROR', '标注 URL 不合法。', 'Annotation URL is invalid.', { field: 'url' })
    }
    const selectedRef = input.selectedRef?.trim() || null
    if (selectedRef && selectedRef.length > 64) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'selectedRef 过长。', 'selectedRef is too long.', { field: 'selectedRef' })
    }
    const createdBy =
      actor === 'operator' && typeof input.createdBy === 'string' && input.createdBy.trim()
        ? input.createdBy.trim().slice(0, 128)
        : actor
    const id = makeId('ANN')
    const createdAt = nowIso()
    this.deps.db
      .prepare(
        `INSERT INTO studio_browser_annotations(id, browser_id, tab_id, body, url, selected_ref, created_by, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, browserId, tabId, body, url ?? null, selectedRef, createdBy, createdAt)
    const annotation: BrowserAnnotationView = {
      id,
      browserId,
      tabId,
      body,
      url: url ?? null,
      selectedRef,
      createdBy,
      createdAt,
      resolvedAt: null,
    }
    this.emitBrowserEvent(
      'studio.browser.annotation',
      row,
      {
        action: 'created',
        annotationId: id,
        browserId,
        tabId,
        createdBy,
        selectedRef,
        bodyPreview: summarizeAnnotationBody(body),
      },
      actor === 'operator' ? null : actor,
    )
    return annotation
  }

  deleteAnnotation(browserId: string, annotationId: string, actor = 'operator'): { deleted: true; id: string } {
    const row = this.requireBrowserRow(browserId)
    const existing = this.deps.db
      .prepare('SELECT * FROM studio_browser_annotations WHERE id = ? AND browser_id = ?')
      .get(annotationId, browserId) as AnnotationRow | undefined
    if (!existing) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `标注 ${annotationId} 不存在。`, `Annotation ${annotationId} was not found.`, {
        id: annotationId,
        browserId,
      })
    }
    this.deps.db.prepare('DELETE FROM studio_browser_annotations WHERE id = ? AND browser_id = ?').run(annotationId, browserId)
    this.emitBrowserEvent(
      'studio.browser.annotation',
      row,
      { action: 'deleted', annotationId, browserId, tabId: existing.tab_id, actor },
      actor === 'operator' ? null : actor,
    )
    return { deleted: true, id: annotationId }
  }

  // ----- persistent profiles ---------------------------------------------

  private profilesDir(): string {
    return path.join(this.profileRoot, 'profiles')
  }

  private ensureControlledProfileDir(profileId: string): string {
    const root = this.profilesDir()
    const target = path.resolve(root, profileId)
    if (!isInside(root, target) || target === path.resolve(root)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'profile 路径不在受控目录内。', 'Profile path escapes the controlled root.', {
        profileId,
      })
    }
    fs.mkdirSync(target, { recursive: true })
    const rootReal = fs.realpathSync.native(root)
    const targetReal = fs.realpathSync.native(target)
    if (!isInside(rootReal, targetReal) || targetReal === rootReal) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'profile 路径越过受控目录。', 'Profile path escapes the controlled root.', {
        profileId,
      })
    }
    const stat = fs.lstatSync(targetReal)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'profile 目录不合法。', 'Profile directory is invalid.', { profileId })
    }
    return targetReal
  }

  private requireProfileRow(profileId: string): ProfileRow {
    const row = this.deps.db
      .prepare('SELECT * FROM studio_browser_profiles WHERE id = ?')
      .get(profileId) as ProfileRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `浏览器 profile ${profileId} 不存在。`, `Browser profile ${profileId} was not found.`, {
        id: profileId,
      })
    }
    return row
  }

  private assertProfileUsable(
    profile: ProfileRow,
    workspaceId: string,
    input: CreateWorkspaceBrowserInput,
  ): void {
    if (profile.scope === 'workspace' && profile.scope_id && profile.scope_id !== workspaceId) {
      throw new ApiError(
        409,
        'TARGET_SCOPE_MISMATCH',
        `profile ${profile.id} 不属于工作区 ${workspaceId}。`,
        `Profile ${profile.id} does not belong to workspace ${workspaceId}.`,
        { profileId: profile.id, profileScope: profile.scope, profileScopeId: profile.scope_id, workspaceId },
      )
    }
    if (profile.scope === 'project' && profile.scope_id && input.projectId && profile.scope_id !== input.projectId) {
      throw new ApiError(
        409,
        'TARGET_SCOPE_MISMATCH',
        `profile ${profile.id} 不属于项目 ${input.projectId}。`,
        `Profile ${profile.id} does not belong to project ${input.projectId}.`,
        { profileId: profile.id, profileScope: profile.scope, profileScopeId: profile.scope_id, projectId: input.projectId },
      )
    }
    if (profile.scope === 'conversation' && profile.scope_id && input.conversationId && profile.scope_id !== input.conversationId) {
      throw new ApiError(
        409,
        'TARGET_SCOPE_MISMATCH',
        `profile ${profile.id} 不属于会话 ${input.conversationId}。`,
        `Profile ${profile.id} does not belong to conversation ${input.conversationId}.`,
        { profileId: profile.id, profileScope: profile.scope, profileScopeId: profile.scope_id, conversationId: input.conversationId },
      )
    }
    if (profile.scope === 'session' && profile.scope_id && input.ownerSessionId && profile.scope_id !== input.ownerSessionId) {
      throw new ApiError(
        409,
        'TARGET_SCOPE_MISMATCH',
        `profile ${profile.id} 不属于会话 ${input.ownerSessionId}。`,
        `Profile ${profile.id} does not belong to agent session ${input.ownerSessionId}.`,
        { profileId: profile.id, profileScope: profile.scope, profileScopeId: profile.scope_id, ownerSessionId: input.ownerSessionId },
      )
    }
  }

  private profileInUse(profileId: string): boolean {
    const row = this.deps.db
      .prepare("SELECT COUNT(*) AS count FROM studio_browser_sessions WHERE profile_id = ? AND state != 'closed'")
      .get(profileId) as { count: number | bigint }
    return Number(row.count) > 0
  }

  listProfiles(query: ListBrowserProfilesQuery = {}): BrowserProfileView[] {
    const clauses: string[] = []
    const params: Array<string> = []
    if (query.scope) {
      clauses.push('scope = ?')
      params.push(query.scope)
    }
    if (query.scopeId) {
      clauses.push('scope_id = ?')
      params.push(query.scopeId)
    }
    if (query.workspaceId && query.projectId) {
      clauses.push(
        "((scope = 'workspace' AND (scope_id = ? OR scope_id IS NULL)) OR (scope = 'project' AND (scope_id = ? OR scope_id IS NULL)))",
      )
      params.push(query.workspaceId, query.projectId)
    } else if (query.workspaceId) {
      clauses.push("scope = 'workspace' AND (scope_id = ? OR scope_id IS NULL)")
      params.push(query.workspaceId)
    } else if (query.projectId) {
      clauses.push("scope = 'project' AND (scope_id = ? OR scope_id IS NULL)")
      params.push(query.projectId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.deps.db
      .prepare(`SELECT * FROM studio_browser_profiles ${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as unknown as ProfileRow[]
    return rows.map(mapProfileRow)
  }

  getProfile(profileId: string): BrowserProfileView {
    return mapProfileRow(this.requireProfileRow(profileId))
  }

  createProfile(input: CreateBrowserProfileInput): BrowserProfileView {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > MAX_PROFILE_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `profile 名称必须为 1–${MAX_PROFILE_NAME} 个字符。`, `Profile name must be 1–${MAX_PROFILE_NAME} characters.`, {
        field: 'name',
      })
    }
    const scope = input.scope
    if (!BROWSER_PROFILE_SCOPES.includes(scope)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '不支持的 profile scope。', 'Unsupported profile scope.', {
        field: 'scope',
      })
    }
    const scopeId = typeof input.scopeId === 'string' && input.scopeId.trim() ? input.scopeId.trim() : null
    if (scopeId && scopeId.length > MAX_SCOPE_ID) {
      throw new ApiError(400, 'VALIDATION_ERROR', `scopeId 最多 ${MAX_SCOPE_ID} 个字符。`, `scopeId is limited to ${MAX_SCOPE_ID} characters.`, {
        field: 'scopeId',
      })
    }
    const id = makeId('BPF')
    fs.mkdirSync(this.profilesDir(), { recursive: true })
    const profileDir = this.ensureControlledProfileDir(id)
    const now = nowIso()
    const persistent = input.persistent === false ? 0 : 1
    try {
      this.deps.db
        .prepare(
          `INSERT INTO studio_browser_profiles(id, name, scope, scope_id, profile_dir, persistent, created_at, updated_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(id, name, scope, scopeId, profileDir, persistent, now, now)
    } catch (error) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup
      }
      throw error
    }
    const row = this.requireProfileRow(id)
    return mapProfileRow(row)
  }

  deleteProfile(profileId: string): { deleted: true; id: string } {
    const row = this.requireProfileRow(profileId)
    if (this.profileInUse(profileId)) {
      throw new ApiError(
        409,
        'BROWSER_PROFILE_IN_USE',
        `profile ${profileId} 正在被活跃浏览器会话使用，请先关闭占用它的会话。`,
        `Profile ${profileId} is in use by an active browser session; close that session first.`,
        { id: profileId },
      )
    }
    const root = this.profilesDir()
    const target = path.resolve(row.profile_dir)
    if (isInside(root, target) && target !== path.resolve(root)) {
      try {
        const stat = fs.lstatSync(target)
        if (stat.isSymbolicLink()) {
          fs.unlinkSync(target)
        } else if (stat.isDirectory()) {
          fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
      } catch {
        // Missing directory is fine; profile row is still removed.
      }
    }
    this.deps.db.prepare('DELETE FROM studio_browser_profiles WHERE id = ?').run(profileId)
    return { deleted: true, id: profileId }
  }

  private copyProfileDirectory(source: string, target: string, budget = { remaining: BROWSER_MAX_PROFILE_BYTES }): void {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(source, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const from = path.join(source, entry.name)
      const to = path.join(target, entry.name)
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true })
        this.copyProfileDirectory(from, to, budget)
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(from)
        budget.remaining -= stat.size
        if (budget.remaining < 0) {
          throw new ApiError(413, 'REQUEST_TOO_LARGE', `profile 数据超过 ${BROWSER_MAX_PROFILE_BYTES} 字节上限。`, `Profile data exceeds the ${BROWSER_MAX_PROFILE_BYTES}-byte limit.`, {
            maxBytes: BROWSER_MAX_PROFILE_BYTES,
          })
        }
        fs.copyFileSync(from, to)
      }
    }
  }

  cloneProfile(profileId: string, input: CloneBrowserProfileInput = {}): BrowserProfileView {
    const source = this.requireProfileRow(profileId)
    if (this.profileInUse(profileId)) {
      throw new ApiError(
        409,
        'BROWSER_PROFILE_IN_USE',
        `profile ${profileId} 正在被活跃浏览器会话使用，不能克隆。`,
        `Profile ${profileId} is in use by an active browser session and cannot be cloned.`,
        { id: profileId },
      )
    }
    let name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : `${source.name} (clone)`
    if (name.length > MAX_PROFILE_NAME) name = name.slice(0, MAX_PROFILE_NAME)
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'profile 名称不合法。', 'Profile name is invalid.', { field: 'name' })
    }
    const id = makeId('BPF')
    fs.mkdirSync(this.profilesDir(), { recursive: true })
    const targetDir = this.ensureControlledProfileDir(id)
    try {
      const sourceDir = path.resolve(source.profile_dir)
      if (isInside(this.profilesDir(), sourceDir) && fs.existsSync(sourceDir)) {
        this.copyProfileDirectory(sourceDir, targetDir)
      }
      const now = nowIso()
      this.deps.db
        .prepare(
          `INSERT INTO studio_browser_profiles(id, name, scope, scope_id, profile_dir, persistent, created_at, updated_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(id, name, source.scope, source.scope_id ?? null, targetDir, Number(source.persistent ?? 1), now, now)
    } catch (error) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup
      }
      try {
        this.deps.db.prepare('DELETE FROM studio_browser_profiles WHERE id = ?').run(id)
      } catch {
        // ignore cleanup
      }
      throw error
    }
    return mapProfileRow(this.requireProfileRow(id))
  }
}

/** Legacy registration helper: resolve the shared runtime for existing routes. */
export function ensureLegacyStudioRuntime(
  services: { db: RelayDatabase; env: RuntimeEnvironment; studioBrowser?: StudioBrowserService },
  runtimeFactory: () => BrowserRuntime,
): BrowserRuntime {
  if (services.studioBrowser) return services.studioBrowser.getOrCreateRuntime()
  return runtimeFactory()
}

// Keep the Fastify type imported for declaration-compatibility with older stubs.
export type StudioBrowserRouteApp = FastifyInstance
