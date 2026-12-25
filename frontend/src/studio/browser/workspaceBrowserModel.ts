/* Pure read-model helpers for the v31 workspace-scoped browser workbench
 * (SPEC §7). No React / DOM / fetch / runtime imports so every helper can be
 * unit-tested directly with `node --test`. The backend is always authoritative
 * for URL policy, revision checks and profile ownership. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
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

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function intOr(value: unknown, fallback: number): number {
  const parsed = numOrNull(value)
  return parsed !== null && Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// ---------------------------------------------------------------------------
// Types (mirror backend BrowserView / snapshot / profile / runtime shapes)
// ---------------------------------------------------------------------------

export type WorkspaceBrowserState = 'open' | 'closed'
export type WorkspaceBrowserProfileMode = 'ephemeral' | 'persistent'
export type WorkspaceBrowserProfileScope = 'workspace' | 'project' | 'conversation' | 'session'

export interface WorkspaceBrowserViewport {
  width: number
  height: number
}

export interface WorkspaceBrowserTab {
  tabId: string
  title: string
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  active: boolean
  createdAt: string
  profileId: string | null
  annotationsCount: number
}

export interface WorkspaceBrowserProfileState {
  mode: WorkspaceBrowserProfileMode
  scope: WorkspaceBrowserProfileScope
  key: string | null
  persistent: boolean
  keepOnClose: boolean
  retained: boolean
}

export interface WorkspaceBrowserView {
  browserId: string
  pageRevision: number
  snapshotRevision: number
  title: string
  url: string
  loading: boolean
  state: WorkspaceBrowserState
  canGoBack: boolean
  canGoForward: boolean
  viewport: WorkspaceBrowserViewport
  error: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
  tabs: WorkspaceBrowserTab[]
  activeTabId: string | null
  profile: WorkspaceBrowserProfileState
  localPreviewOrigin: string | null
  workspaceId: string | null
  spaceId: string | null
  projectId: string | null
  worktreePath: string | null
  ownerSessionId: string | null
  runtime: 'managed' | 'system'
  runtimeKind: 'managed' | 'system'
  runtimeVersion: string | null
  profileId: string | null
  lastActor: string | null
  annotations: WorkspaceBrowserAnnotation[]
  annotationsCount: number
}

export interface WorkspaceBrowserAnnotation {
  id: string
  browserId: string
  tabId: string
  body: string
  url: string | null
  selectedRef: string | null
  createdBy: string
  createdAt: string
  resolvedAt: string | null
}

export interface WorkspaceBrowserSnapshotBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WorkspaceBrowserSnapshotNode {
  ref: string
  role: string
  name: string
  value: string | null
  description: string | null
  bounds: WorkspaceBrowserSnapshotBounds | null
  disabled: boolean
  checked: boolean | 'mixed' | null
  focused: boolean
  children: WorkspaceBrowserSnapshotNode[]
}

export interface WorkspaceBrowserSnapshot {
  tabId: string
  snapshotRevision: number
  nodes: WorkspaceBrowserSnapshotNode[]
  truncated: boolean
  nextDepth: number | null
  annotations: WorkspaceBrowserAnnotation[]
}

export interface WorkspaceBrowserProfile {
  id: string
  name: string
  scope: WorkspaceBrowserProfileScope
  scopeId: string | null
  profileDir: string
  persistent: boolean
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

export interface WorkspaceBrowserRuntimeStatus {
  available: boolean
  kind: string
  executablePath: string | null
  version: string | null
  source: string
  degraded: boolean
  reason: string | null
  remediation: string | null
  platform: string | null
  executableName: string | null
  managed: boolean
  managedFailure: string | null
  checkedAt: string
}

export interface WorkspaceBrowserConsoleRecord {
  seq: number
  kind: 'console'
  pageRevision: number
  tabId: string | null
  level: string
  text: string
  url: string | null
  lineNumber: number | null
  source: string
  timestamp: string
}

export interface WorkspaceBrowserNetworkRecord {
  seq: number
  kind: 'network'
  pageRevision: number
  tabId: string | null
  url: string
  method: string
  resourceType: string | null
  status: number | null
  statusText: string | null
  mimeType: string | null
  durationMs: number | null
  failed: boolean
  errorText: string | null
  redirected: boolean
  timestamp: string
}

export type WorkspaceBrowserRecord = WorkspaceBrowserConsoleRecord | WorkspaceBrowserNetworkRecord

export interface WorkspaceBrowserRecordsResult {
  records: WorkspaceBrowserRecord[]
  nextAfter: number
  latestSeq: number
  dropped: number
}

export interface WorkspaceBrowserActivityEvent {
  id: number
  type: string
  workspaceId: string | null
  sessionId: string | null
  browserId: string | null
  payload: Record<string, unknown>
  createdAt: string
}

export type WorkspaceBrowserDownloadState = 'pending' | 'approved' | 'completed' | 'canceled' | 'failed'

export interface WorkspaceBrowserDownload {
  id: string
  browserId: string
  tabId: string | null
  url: string
  suggestedFilename: string | null
  targetPath: string | null
  state: WorkspaceBrowserDownloadState
  bytes: number | null
  createdAt: string
  updatedAt: string
}

export interface WorkspaceBrowserDownloadSummary {
  total: number
  pending: number
  approved: number
  completed: number
  canceled: number
  failed: number
  active: number
  completedBytes: number
}

export interface WorkspaceBrowserActionPayload {
  action: string
  pageRevision?: number
  snapshotRevision?: number
  url?: string
  tabId?: string
  x?: number
  y?: number
  toX?: number
  toY?: number
  button?: 'left' | 'right' | 'middle'
  text?: string
  key?: string
  modifiers?: string[]
  deltaX?: number
  deltaY?: number
  elementRef?: string
  selector?: string
  value?: string
  what?: string
  attr?: string
  expression?: string
  awaitPromise?: boolean
  width?: number
  height?: number
  deviceScaleFactor?: number
  depth?: number
  maxNodes?: number
  format?: 'png' | 'jpeg'
  keepProfile?: boolean
  allowLocalPreview?: boolean
  [key: string]: unknown
}

export interface WorkspaceBrowserActionOutcome {
  browser: WorkspaceBrowserView
  result?: unknown
  snapshot?: WorkspaceBrowserSnapshot
}

// ---------------------------------------------------------------------------
// Normalizers (defensive; tolerate wrapped or snake_case responses)
// ---------------------------------------------------------------------------

function normalizeProfileScope(value: unknown, fallback: WorkspaceBrowserProfileScope): WorkspaceBrowserProfileScope {
  return value === 'workspace' || value === 'project' || value === 'conversation' || value === 'session'
    ? value
    : fallback
}

export function normalizeBrowserTab(raw: unknown): WorkspaceBrowserTab {
  const rec = asRecord(raw)
  return {
    tabId: str(rec.tabId ?? rec.tab_id ?? rec.id),
    title: str(rec.title),
    url: str(rec.url, 'about:blank'),
    loading: boolOr(rec.loading, false),
    canGoBack: boolOr(rec.canGoBack ?? rec.can_go_back, false),
    canGoForward: boolOr(rec.canGoForward ?? rec.can_go_forward, false),
    active: boolOr(rec.active, false),
    createdAt: str(rec.createdAt ?? rec.created_at),
    profileId: nullableStr(rec.profileId ?? rec.profile_id),
    annotationsCount: intOr(rec.annotationsCount ?? rec.annotations_count, 0),
  }
}

export function normalizeAnnotation(raw: unknown): WorkspaceBrowserAnnotation {
  const outer = asRecord(raw)
  const rec = isRecord(outer.annotation) ? outer.annotation : outer
  return {
    id: str(rec.id ?? rec.annotationId),
    browserId: str(rec.browserId ?? rec.browser_id),
    tabId: str(rec.tabId ?? rec.tab_id),
    body: str(rec.body),
    url: nullableStr(rec.url),
    selectedRef: nullableStr(rec.selectedRef ?? rec.selected_ref),
    createdBy: str(rec.createdBy ?? rec.created_by, 'operator'),
    createdAt: str(rec.createdAt ?? rec.created_at),
    resolvedAt: nullableStr(rec.resolvedAt ?? rec.resolved_at),
  }
}

export function normalizeAnnotationList(raw: unknown): WorkspaceBrowserAnnotation[] {
  const rec = asRecord(raw)
  const source = Array.isArray(raw) ? raw : Array.isArray(rec.items) ? rec.items : asArray(raw)
  return source.map(normalizeAnnotation).filter((item) => item.id.length > 0)
}

export function normalizeBrowserView(raw: unknown): WorkspaceBrowserView {
  const outer = asRecord(raw)
  const rec = isRecord(outer.browser) ? outer.browser : outer
  const tabs = asArray<unknown>(rec.tabs).map(normalizeBrowserTab)
  const explicitActive = nullableStr(rec.activeTabId ?? rec.active_tab_id)
  const activeTabId = explicitActive ?? tabs.find((tab) => tab.active)?.tabId ?? null
  const rawProfile = asRecord(rec.profile)
  const profileMode: WorkspaceBrowserProfileMode = rawProfile.mode === 'persistent' ? 'persistent' : 'ephemeral'
  const profileScope = normalizeProfileScope(rawProfile.scope, 'workspace')
  const runtimeRaw = rec.runtimeKind ?? rec.runtime_kind ?? rec.runtime
  const runtimeKind: 'managed' | 'system' = runtimeRaw === 'system' ? 'system' : 'managed'
  const viewportRaw = asRecord(rec.viewport)
  const annotationList = normalizeAnnotationList(rec.annotations)
  const width = numOrNull(viewportRaw.width)
  const height = numOrNull(viewportRaw.height)
  const viewport: WorkspaceBrowserViewport = {
    width: width !== null && width > 0 ? Math.trunc(width) : 1280,
    height: height !== null && height > 0 ? Math.trunc(height) : 800,
  }
  return {
    browserId: str(rec.browserId ?? rec.browser_id ?? rec.id),
    pageRevision: intOr(rec.pageRevision ?? rec.page_revision, 1),
    snapshotRevision: intOr(rec.snapshotRevision ?? rec.snapshot_revision, 1),
    title: str(rec.title),
    url: str(rec.url, 'about:blank'),
    loading: boolOr(rec.loading, false),
    state: rec.state === 'closed' ? 'closed' : 'open',
    canGoBack: boolOr(rec.canGoBack ?? rec.can_go_back, false),
    canGoForward: boolOr(rec.canGoForward ?? rec.can_go_forward, false),
    viewport,
    error: nullableStr(rec.error),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    closedAt: nullableStr(rec.closedAt ?? rec.closed_at),
    tabs,
    activeTabId,
    profile: {
      mode: profileMode,
      scope: profileScope,
      key: nullableStr(rawProfile.key),
      persistent: boolOr(rawProfile.persistent, profileMode === 'persistent'),
      keepOnClose: boolOr(rawProfile.keepOnClose, false),
      retained: boolOr(rawProfile.retained, false),
    },
    localPreviewOrigin: nullableStr(rec.localPreviewOrigin ?? rec.local_preview_origin),
    workspaceId: nullableStr(rec.workspaceId ?? rec.workspace_id ?? rec.spaceId ?? rec.space_id),
    spaceId: nullableStr(rec.spaceId ?? rec.space_id ?? rec.workspaceId ?? rec.workspace_id),
    projectId: nullableStr(rec.projectId ?? rec.project_id),
    worktreePath: nullableStr(rec.worktreePath ?? rec.worktree_path),
    ownerSessionId: nullableStr(rec.ownerSessionId ?? rec.owner_session_id),
    runtime: runtimeKind,
    runtimeKind,
    runtimeVersion: nullableStr(rec.runtimeVersion ?? rec.runtime_version),
    profileId: nullableStr(rec.profileId ?? rec.profile_id),
    lastActor: nullableStr(rec.lastActor ?? rec.last_actor),
    annotations: annotationList,
    annotationsCount: numOrNull(rec.annotationsCount ?? rec.annotations_count) ?? annotationList.length,
  }
}

function normalizeSnapshotBounds(raw: unknown): WorkspaceBrowserSnapshotBounds | null {
  const rec = asRecord(raw)
  const x = numOrNull(rec.x)
  const y = numOrNull(rec.y)
  const width = numOrNull(rec.width)
  const height = numOrNull(rec.height)
  if (x === null || y === null || width === null || height === null) return null
  return { x, y, width: Math.max(0, width), height: Math.max(0, height) }
}

export function normalizeSnapshotNode(raw: unknown): WorkspaceBrowserSnapshotNode {
  const rec = asRecord(raw)
  const checkedRaw = rec.checked
  const checked: boolean | 'mixed' | null =
    checkedRaw === true || checkedRaw === false || checkedRaw === 'mixed' ? checkedRaw : null
  return {
    ref: str(rec.ref),
    role: str(rec.role, 'generic'),
    name: str(rec.name),
    value: rec.value === null || rec.value === undefined ? null : String(rec.value),
    description: nullableStr(rec.description),
    bounds: normalizeSnapshotBounds(rec.bounds),
    disabled: boolOr(rec.disabled, false),
    checked,
    focused: boolOr(rec.focused, false),
    children: asArray<unknown>(rec.children).map(normalizeSnapshotNode),
  }
}

export function normalizeSnapshot(raw: unknown): WorkspaceBrowserSnapshot {
  const outer = asRecord(raw)
  const rec = isRecord(outer.snapshot) ? outer.snapshot : outer
  return {
    tabId: str(rec.tabId ?? rec.tab_id),
    snapshotRevision: intOr(rec.snapshotRevision ?? rec.snapshot_revision, 0),
    nodes: asArray<unknown>(rec.nodes).map(normalizeSnapshotNode),
    truncated: boolOr(rec.truncated, false),
    nextDepth: numOrNull(rec.nextDepth ?? rec.next_depth),
    annotations: normalizeAnnotationList(rec.annotations),
  }
}

export function normalizeProfile(raw: unknown): WorkspaceBrowserProfile {
  const outer = asRecord(raw)
  const rec = isRecord(outer.profile) ? outer.profile : outer
  return {
    id: str(rec.id ?? rec.profileId ?? rec.profile_id),
    name: str(rec.name),
    scope: normalizeProfileScope(rec.scope, 'workspace'),
    scopeId: nullableStr(rec.scopeId ?? rec.scope_id),
    profileDir: str(rec.profileDir ?? rec.profile_dir),
    persistent: boolOr(rec.persistent, true),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    lastUsedAt: nullableStr(rec.lastUsedAt ?? rec.last_used_at),
  }
}

export function normalizeProfileList(raw: unknown): WorkspaceBrowserProfile[] {
  const rec = asRecord(raw)
  const source = Array.isArray(raw) ? raw : Array.isArray(rec.items) ? rec.items : asArray(raw)
  return source.map(normalizeProfile).filter((item) => item.id.length > 0)
}

export function normalizeRuntimeStatus(raw: unknown): WorkspaceBrowserRuntimeStatus {
  const outer = asRecord(raw)
  const rec = isRecord(outer.runtime) ? outer.runtime : outer
  const kind = str(rec.kind, 'none')
  return {
    available: boolOr(rec.available, false),
    kind,
    executablePath: nullableStr(rec.executablePath ?? rec.executable_path),
    version: nullableStr(rec.version),
    source: str(rec.source, 'none'),
    degraded: boolOr(rec.degraded, false),
    reason: nullableStr(rec.reason),
    remediation: nullableStr(rec.remediation),
    platform: nullableStr(rec.platform),
    executableName: nullableStr(rec.executableName ?? rec.executable_name),
    managed: boolOr(rec.managed, kind === 'managed' || kind === 'download'),
    managedFailure: nullableStr(rec.managedFailure ?? rec.managed_failure),
    checkedAt: str(rec.checkedAt ?? rec.checked_at),
  }
}

export function normalizeConsoleRecord(raw: unknown): WorkspaceBrowserConsoleRecord {
  const rec = asRecord(raw)
  return {
    seq: intOr(rec.seq, 0),
    kind: 'console',
    pageRevision: intOr(rec.pageRevision ?? rec.page_revision, 1),
    tabId: nullableStr(rec.tabId ?? rec.tab_id),
    level: str(rec.level, 'log'),
    text: str(rec.text),
    url: nullableStr(rec.url),
    lineNumber: numOrNull(rec.lineNumber ?? rec.line_number),
    source: str(rec.source, 'console'),
    timestamp: str(rec.timestamp),
  }
}

export function normalizeNetworkRecord(raw: unknown): WorkspaceBrowserNetworkRecord {
  const rec = asRecord(raw)
  return {
    seq: intOr(rec.seq, 0),
    kind: 'network',
    pageRevision: intOr(rec.pageRevision ?? rec.page_revision, 1),
    tabId: nullableStr(rec.tabId ?? rec.tab_id),
    url: str(rec.url),
    method: str(rec.method, 'GET'),
    resourceType: nullableStr(rec.resourceType ?? rec.resource_type),
    status: numOrNull(rec.status),
    statusText: nullableStr(rec.statusText ?? rec.status_text),
    mimeType: nullableStr(rec.mimeType ?? rec.mime_type),
    durationMs: numOrNull(rec.durationMs ?? rec.duration_ms),
    failed: boolOr(rec.failed, false),
    errorText: nullableStr(rec.errorText ?? rec.error_text),
    redirected: boolOr(rec.redirected, false),
    timestamp: str(rec.timestamp),
  }
}

export function normalizeRecordsResult(raw: unknown): WorkspaceBrowserRecordsResult {
  const rec = asRecord(raw)
  const records = asArray<unknown>(rec.records).map((entry) => {
    const item = asRecord(entry)
    return item.kind === 'console' ? normalizeConsoleRecord(item) : normalizeNetworkRecord(item)
  })
  const maxSeq = records.reduce((max, record) => Math.max(max, record.seq), 0)
  return {
    records,
    nextAfter: intOr(rec.nextAfter ?? rec.next_after, maxSeq),
    latestSeq: intOr(rec.latestSeq ?? rec.latest_seq, maxSeq),
    dropped: intOr(rec.dropped, 0),
  }
}

export function normalizeActivityEvent(raw: unknown): WorkspaceBrowserActivityEvent {
  const rec = asRecord(raw)
  return {
    id: intOr(rec.id, 0),
    type: str(rec.type, 'studio.browser.session'),
    workspaceId: nullableStr(rec.workspaceId ?? rec.workspace_id),
    sessionId: nullableStr(rec.sessionId ?? rec.session_id),
    browserId: nullableStr(rec.browserId ?? rec.browser_id),
    payload: asRecord(rec.payload),
    createdAt: str(rec.createdAt ?? rec.created_at),
  }
}

export function normalizeActivityList(raw: unknown): WorkspaceBrowserActivityEvent[] {
  const rec = asRecord(raw)
  const source = Array.isArray(raw) ? raw : Array.isArray(rec.items) ? rec.items : asArray(raw)
  return source.map(normalizeActivityEvent)
}

const DOWNLOAD_STATES: readonly WorkspaceBrowserDownloadState[] = [
  'pending',
  'approved',
  'completed',
  'canceled',
  'failed',
]

export function normalizeDownloadState(raw: unknown): WorkspaceBrowserDownloadState {
  return typeof raw === 'string' && (DOWNLOAD_STATES as readonly string[]).includes(raw)
    ? (raw as WorkspaceBrowserDownloadState)
    : 'failed'
}

export function normalizeDownload(raw: unknown): WorkspaceBrowserDownload {
  const outer = asRecord(raw)
  const rec = isRecord(outer.download) ? outer.download : outer
  return {
    id: str(rec.id ?? rec.downloadId ?? rec.download_id),
    browserId: str(rec.browserId ?? rec.browser_id),
    tabId: nullableStr(rec.tabId ?? rec.tab_id),
    url: str(rec.url),
    suggestedFilename: nullableStr(rec.suggestedFilename ?? rec.suggested_filename),
    targetPath: nullableStr(rec.targetPath ?? rec.target_path),
    state: normalizeDownloadState(rec.state),
    bytes: numOrNull(rec.bytes),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at ?? rec.createdAt ?? rec.created_at),
  }
}

export function normalizeDownloadList(raw: unknown): WorkspaceBrowserDownload[] {
  const rec = asRecord(raw)
  const source = Array.isArray(raw) ? raw : Array.isArray(rec.items) ? rec.items : asArray(raw)
  return source.map(normalizeDownload).filter((item) => item.id.length > 0)
}

export function normalizeActionOutcome(raw: unknown): WorkspaceBrowserActionOutcome {
  const rec = asRecord(raw)
  const browserRaw = isRecord(rec.browser) ? rec.browser : isRecord(rec.view) ? rec.view : rec
  const browser = normalizeBrowserView(browserRaw)
  const outcome: WorkspaceBrowserActionOutcome = { browser }
  if (rec.result !== undefined) outcome.result = rec.result
  if (isRecord(rec.snapshot)) outcome.snapshot = normalizeSnapshot(rec.snapshot)
  return outcome
}

// ---------------------------------------------------------------------------
// Snapshot helpers
// ---------------------------------------------------------------------------

export interface FlatSnapshotNode {
  node: WorkspaceBrowserSnapshotNode
  depth: number
  parentRef: string | null
}

export function flattenSnapshotNodes(nodes: WorkspaceBrowserSnapshotNode[]): FlatSnapshotNode[] {
  const out: FlatSnapshotNode[] = []
  const walk = (list: WorkspaceBrowserSnapshotNode[], depth: number, parentRef: string | null): void => {
    for (const node of list) {
      out.push({ node, depth, parentRef })
      if (node.children.length > 0) walk(node.children, depth + 1, node.ref)
    }
  }
  walk(nodes, 0, null)
  return out
}

export function extractSnapshotRefs(nodes: WorkspaceBrowserSnapshotNode[]): string[] {
  return flattenSnapshotNodes(nodes)
    .map((entry) => entry.node.ref)
    .filter((ref) => ref.length > 0)
}

export function findSnapshotNode(
  nodes: WorkspaceBrowserSnapshotNode[],
  ref: string | null | undefined,
): WorkspaceBrowserSnapshotNode | null {
  if (!ref) return null
  for (const entry of flattenSnapshotNodes(nodes)) {
    if (entry.node.ref === ref) return entry.node
  }
  return null
}

export function filterSnapshotNodes(
  nodes: WorkspaceBrowserSnapshotNode[],
  query: string,
): FlatSnapshotNode[] {
  const flat = flattenSnapshotNodes(nodes)
  const needle = query.trim().toLowerCase()
  if (!needle) return flat
  return flat.filter(({ node }) => {
    const haystack = [node.ref, node.role, node.name, node.value ?? '', node.description ?? '']
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  })
}

export function isElementRef(value: unknown): value is string {
  return typeof value === 'string' && /^@e\d{1,7}$/.test(value.trim())
}

// ---------------------------------------------------------------------------
// Coordinates, action bodies, binary request helpers
// ---------------------------------------------------------------------------

export interface ViewportSize {
  width: number
  height: number
}

export interface DisplayRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Map a client-space point (e.g. a click or wheel event) on the displayed live
 * frame into the browser viewport coordinate space. The display rect is the
 * actual rendered image rect, so aspect ratio and scaling are handled by the
 * browser layout. Returns null when the rect or viewport is degenerate.
 */
export function mapClientPointToViewport(
  clientX: number,
  clientY: number,
  rect: DisplayRect,
  viewport: ViewportSize,
): { x: number; y: number } | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null
  }
  const normalizedX = clamp((clientX - rect.left) / rect.width, 0, 1)
  const normalizedY = clamp((clientY - rect.top) / rect.height, 0, 1)
  const maxX = Math.max(0, viewport.width - 1)
  const maxY = Math.max(0, viewport.height - 1)
  return {
    x: round2(clamp(normalizedX * viewport.width, 0, maxX)),
    y: round2(clamp(normalizedY * viewport.height, 0, maxY)),
  }
}

export function buildBrowserActionBody(
  payload: WorkspaceBrowserActionPayload,
  context: { pageRevision?: number; snapshotRevision?: number | null } = {},
): WorkspaceBrowserActionPayload {
  const body: WorkspaceBrowserActionPayload = { ...payload }
  if (context.pageRevision !== undefined && body.pageRevision === undefined) {
    body.pageRevision = context.pageRevision
  }
  if (
    body.elementRef &&
    context.snapshotRevision !== undefined &&
    context.snapshotRevision !== null &&
    body.snapshotRevision === undefined
  ) {
    body.snapshotRevision = context.snapshotRevision
  }
  return body
}

const STUDIO_BROWSER_PATH = '/studio/browsers'

export function browserLivePath(browserId: string, options: { since?: number } = {}): string {
  const since = options.since !== undefined && options.since > 0 ? `?since=${Math.trunc(options.since)}` : ''
  return `${STUDIO_BROWSER_PATH}/${encodeURIComponent(browserId)}/live${since}`
}

export function browserScreenshotPath(browserId: string): string {
  return `${STUDIO_BROWSER_PATH}/${encodeURIComponent(browserId)}/screenshot`
}

export function liveRequestHeaders(options: { etag?: string | null; token?: string | null } = {}): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'image/jpeg, image/png, */*' }
  if (options.etag) headers['If-None-Match'] = options.etag
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  return headers
}

export function screenshotRequestHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'image/png' }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

// ---------------------------------------------------------------------------
// Address / runtime / activity presentation helpers
// ---------------------------------------------------------------------------

export function normalizeBrowserAddress(raw: string): string {
  const value = raw.trim()
  if (!value) return 'about:blank'
  if (/^about:blank$/i.test(value)) return 'about:blank'
  if (value.startsWith('//')) return `https:${value}`
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) return value
  if (/^(about|javascript|data|file|ftp|chrome|chrome-extension|view-source|blob|filesystem|mailto|tel):/i.test(value)) {
    return value
  }
  if (/^(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:\/|$)/i.test(value)) {
    return `http://${value}`
  }
  return `https://${value}`
}

const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Mirrors the backend local-preview rule for UI gating only; backend remains authoritative. */
export function localPreviewOriginOf(raw: string): string | null {
  const value = raw.trim()
  if (!value || /^about:blank$/i.test(value)) return null
  let parsed: URL
  try {
    parsed = new URL(normalizeBrowserAddress(value))
  } catch {
    return null
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (!LOCAL_PREVIEW_HOSTS.has(parsed.hostname.toLowerCase())) return null
  const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  if (port === 4080) return null
  return parsed.origin
}

export type RuntimeBadgeKind = 'managed' | 'override' | 'system' | 'unavailable' | 'unknown'
export type RuntimeBadgeTone = 'ok' | 'info' | 'warn' | 'danger' | 'muted'

export interface RuntimeBadge {
  kind: RuntimeBadgeKind
  tone: RuntimeBadgeTone
  label: string
  detail: string
}

export function describeRuntimeBadge(
  runtime: WorkspaceBrowserRuntimeStatus | null | undefined,
  browser?: { runtimeKind?: string | null; runtimeVersion?: string | null } | null,
): RuntimeBadge {
  const browserKind = browser?.runtimeKind === 'system' ? 'system' : browser?.runtimeKind === 'managed' ? 'managed' : null
  if (runtime && !runtime.available) {
    return {
      kind: 'unavailable',
      tone: 'danger',
      label: '运行时不可用',
      detail: runtime.remediation ?? runtime.reason ?? '托管 Chromium 运行时不可用',
    }
  }
  const version = runtime?.version ?? browser?.runtimeVersion ?? null
  if (runtime?.kind === 'system' || runtime?.source === 'system' || browserKind === 'system') {
    return {
      kind: 'system',
      tone: 'warn',
      label: version ? `系统浏览器降级 · ${version}` : '系统浏览器降级',
      detail: '外部浏览器降级模式（runtimeKind=system），未使用托管 Chromium。',
    }
  }
  if (runtime?.source === 'env') {
    return {
      kind: 'override',
      tone: 'info',
      label: version ? `显式覆盖 · Chromium ${version}` : '显式覆盖 Chromium',
      detail: runtime.executablePath ? `MATRIX_BROWSER_EXECUTABLE：${runtime.executablePath}` : '通过环境变量显式指定浏览器可执行文件。',
    }
  }
  if (runtime && (runtime.kind === 'managed' || runtime.kind === 'download' || runtime.managed)) {
    const suffix = runtime.source === 'cache' ? '（下载缓存）' : runtime.source === 'bundled' ? '（应用内置）' : ''
    return {
      kind: 'managed',
      tone: 'ok',
      label: version ? `托管 Chromium ${version}${suffix}` : `托管 Chromium${suffix}`,
      detail: runtime.executablePath ?? '使用应用管理的 Chromium 运行时。',
    }
  }
  if (browserKind === 'managed') {
    return {
      kind: 'managed',
      tone: 'ok',
      label: version ? `托管 Chromium ${version}` : '托管 Chromium',
      detail: '浏览器会话以托管 Chromium 启动。',
    }
  }
  return {
    kind: 'unknown',
    tone: 'muted',
    label: '运行时状态未知',
    detail: '尚未获取浏览器运行时状态。',
  }
}

export function formatActor(actor: string | null | undefined): string {
  if (!actor) return '—'
  if (actor === 'operator') return '操作员'
  if (actor.startsWith('agent:')) {
    const id = actor.slice('agent:'.length)
    return id ? `Agent ${id}` : 'Agent'
  }
  return actor
}

const BROWSER_ACTION_LABELS: Record<string, string> = {
  navigate: '导航',
  back: '后退',
  forward: '前进',
  reload: '刷新',
  refresh: '刷新',
  click: '点击',
  dblclick: '双击',
  hover: '悬停',
  drag: '拖拽',
  type: '输入文本',
  fill: '填充',
  clear: '清空',
  select: '选择',
  check: '勾选',
  uncheck: '取消勾选',
  focus: '聚焦',
  key: '按键',
  shortcut: '快捷键',
  scroll: '滚动',
  scrollIntoView: '滚动到元素',
  inspect: '检查元素',
  newTab: '新建标签',
  switchTab: '切换标签',
  closeTab: '关闭标签',
  snapshot: '获取快照',
  get: '读取值',
  is: '状态查询',
  eval: '执行脚本',
  setViewport: '设置视口',
  screenshot: '截图',
}

export function browserActionLabel(action: string): string {
  return BROWSER_ACTION_LABELS[action] ?? action
}

export function downloadStateLabel(state: WorkspaceBrowserDownloadState): string {
  switch (state) {
    case 'pending':
      return '进行中'
    case 'approved':
      return '已批准'
    case 'completed':
      return '已完成'
    case 'canceled':
      return '已取消'
    case 'failed':
      return '失败'
    default:
      return state
  }
}

export function downloadStateTone(
  state: WorkspaceBrowserDownloadState,
): 'ok' | 'warn' | 'info' | 'muted' | 'danger' {
  switch (state) {
    case 'completed':
      return 'ok'
    case 'approved':
      return 'info'
    case 'pending':
      return 'info'
    case 'canceled':
      return 'muted'
    case 'failed':
      return 'danger'
    default:
      return 'muted'
  }
}

/** Display name only; backend already sanitizes suggestedFilename (basename). */
export function downloadDisplayName(download: WorkspaceBrowserDownload): string {
  const suggested = download.suggestedFilename?.trim()
  if (suggested) return suggested
  if (download.url) {
    try {
      const parsed = new URL(download.url)
      const segment = parsed.pathname.split('/').filter(Boolean).pop()
      if (segment) {
        try {
          return decodeURIComponent(segment)
        } catch {
          return segment
        }
      }
    } catch {
      // fall through to id
    }
  }
  return download.id || '下载文件'
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${units[index]}`
}

export function summarizeDownloads(downloads: WorkspaceBrowserDownload[]): WorkspaceBrowserDownloadSummary {
  const summary: WorkspaceBrowserDownloadSummary = {
    total: downloads.length,
    pending: 0,
    approved: 0,
    completed: 0,
    canceled: 0,
    failed: 0,
    active: 0,
    completedBytes: 0,
  }
  for (const download of downloads) {
    switch (download.state) {
      case 'pending':
        summary.pending += 1
        break
      case 'approved':
        summary.approved += 1
        break
      case 'completed':
        summary.completed += 1
        if (download.bytes !== null && Number.isFinite(download.bytes) && download.bytes > 0) {
          summary.completedBytes += download.bytes
        }
        break
      case 'canceled':
        summary.canceled += 1
        break
      case 'failed':
        summary.failed += 1
        break
      default:
        break
    }
  }
  summary.active = summary.pending + summary.approved
  return summary
}

export function describeActivityEvent(event: WorkspaceBrowserActivityEvent): {
  title: string
  detail: string
  actor: string | null
} {
  const payload = event.payload
  const actorRaw = str(payload.actor) || str(payload.createdBy) || null
  if (event.type === 'studio.browser.annotation') {
    const action = str(payload.action, 'created')
    const ref = nullableStr(payload.selectedRef)
    const body = str(payload.bodyPreview)
    if (action === 'deleted') {
      return {
        title: '删除标注',
        detail: [nullableStr(payload.annotationId), ref].filter(Boolean).join(' · '),
        actor: actorRaw,
      }
    }
    return {
      title: '添加标注',
      detail: [ref, body].filter(Boolean).join(' · '),
      actor: actorRaw,
    }
  }
  if (event.type === 'studio.browser.tab') {
    const action = str(payload.action)
    return {
      title: action === 'newTab' ? '新建标签' : action === 'switchTab' ? '切换标签' : action === 'closeTab' ? '关闭标签' : '标签变化',
      detail: [nullableStr(payload.tabId), payload.tabCount !== undefined ? `${String(payload.tabCount)} 个标签` : null]
        .filter(Boolean)
        .join(' · '),
      actor: actorRaw,
    }
  }
  if (event.type === 'studio.browser.download') {
    const action = str(payload.action, 'started')
    const title =
      action === 'started'
        ? '下载开始'
        : action === 'approved'
          ? '下载已批准'
          : action === 'completed'
            ? '下载完成'
            : action === 'canceled'
              ? '下载已取消'
              : action === 'failed'
                ? '下载失败'
                : '下载状态更新'
    const filename = nullableStr(payload.suggestedFilename)
    const bytes = numOrNull(payload.bytes)
    return {
      title,
      detail: [
        filename,
        bytes !== null ? formatBytes(bytes) : null,
        str(payload.state) ? `状态 ${str(payload.state)}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      actor: actorRaw,
    }
  }
  if (event.type === 'studio.browser.session') {
    const action = str(payload.action)
    if (action === 'created') {
      return {
        title: '浏览器会话已创建',
        detail: [str(payload.title), str(payload.url)].filter(Boolean).join(' · '),
        actor: actorRaw,
      }
    }
    if (action === 'closed') {
      return {
        title: '浏览器会话已关闭',
        detail: payload.keepProfile === true ? '已保留 Profile 数据' : '',
        actor: actorRaw,
      }
    }
    if (action === 'profile-cleared') {
      return { title: '已清除 Profile 数据', detail: '', actor: actorRaw }
    }
    if (action === 'action') {
      const browserAction = str(payload.browserAction)
      return {
        title: `动作：${browserActionLabel(browserAction)}`,
        detail: [
          payload.pageRevision !== undefined && payload.pageRevision !== null
            ? `pageRevision ${String(payload.pageRevision)}`
            : '',
          payload.snapshotRevision !== undefined && payload.snapshotRevision !== null
            ? `snapshotRevision ${String(payload.snapshotRevision)}`
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
        actor: actorRaw,
      }
    }
  }
  return { title: event.type, detail: '', actor: actorRaw }
}

export function formatActionOutcome(action: string, result: unknown): string {
  if (result === undefined) return '（无返回值）'
  if (result === null) return 'null'
  if (isRecord(result)) {
    if ('what' in result && 'value' in result) {
      return `${str(result.what, action)}: ${formatResultValue(result.value)}`
    }
    if (action === 'eval' && 'value' in result) {
      const type = str(result.type)
      const unserializable = nullableStr(result.unserializableValue)
      const body = unserializable ?? formatResultValue(result.value)
      return type ? `[${type}] ${body}` : body
    }
  }
  return formatResultValue(result)
}

function formatResultValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}
