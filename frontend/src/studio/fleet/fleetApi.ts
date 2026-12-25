/* Operator API client for Fleet + Workspaces (SPEC §6.1–6.2). */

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
  buildFleetQuery,
  normalizeFleetResponse,
  type FleetFilters,
  type FleetResponse,
} from './fleetModel'

export interface WorkspaceRepo {
  projectId: string
  projectCode: string
  projectName: string
  path: string
  worktreeId: string | null
  worktreePath: string
  branch: string
  baseRef: string | null
  kind: string
  dirty?: boolean | null
}

export interface WorkspaceMember {
  projectId: string
  projectCode: string
  projectName: string
  treeMode?: string
  target?: unknown
  createdAt?: string
  updatedAt?: string
}

export interface WorkspaceWorktree {
  id: string
  spaceId: string
  projectId: string
  path: string
  branch: string
  baseCommit: string | null
  kind: string
  ownerSessionId: string | null
  parentWorktreeId: string | null
  displayName: string
  labels: string[]
  comment: string
  createdAt: string
  removedAt: string | null
}

export interface WorkspaceBrowser {
  browserId: string
  title: string
  url: string
  state: string
  runtime: string
  runtimeVersion: string | null
  profileId: string | null
  projectId: string | null
  ownerSessionId: string | null
  tabCount: number
  conversationId: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkspaceSessionSummary {
  id: string
  agentId: string
  title: string
  state: string
  mode: string
  model: string | null
  worktreePath: string | null
  updatedAt: string
}

export interface WorkspaceRunSummary {
  id: string
  title: string
  state: string
  updatedAt: string
}

export interface WorkspaceDetail {
  id: string
  name: string
  kind: string
  version: number
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  exchangeDir: string
  exchangeParentDir: string | null
  metadata: Record<string, unknown>
  repos: WorkspaceRepo[]
  members: WorkspaceMember[]
  worktrees: WorkspaceWorktree[]
  agentSessions: WorkspaceSessionSummary[]
  browsers: WorkspaceBrowser[]
  collabRuns: WorkspaceRunSummary[]
}

export interface WorkspaceSummary {
  id: string
  name: string
  kind: string
  version: number
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  exchangeDir: string
  memberCount: number
  worktreeCount: number
  activeSessionCount: number
  browserCount: number
  runCount: number
}

export interface WorkspaceRepoInput {
  projectId: string
  worktree: 'main' | 'new'
  baseRef?: string
  branchName?: string
}

export interface CreateWorkspaceInput {
  name: string
  repos: WorkspaceRepoInput[]
  exchangeParentDir?: string
}

export interface WorkspaceCleanupCandidate {
  worktreeId: string
  path: string
  branch: string
  kind: string
  ownerSessionId: string | null
  dirty: boolean | null
  reason: string
  removable: boolean
}

export interface WorkspaceCleanupResult {
  cleaned: Array<Record<string, unknown>>
  skipped: Array<Record<string, unknown>>
}

function normalizeWorktree(raw: unknown): WorkspaceWorktree {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.worktreeId),
    spaceId: str(rec.spaceId ?? rec.space_id),
    projectId: str(rec.projectId ?? rec.project_id),
    path: str(rec.path ?? rec.worktreePath),
    branch: str(rec.branch),
    baseCommit: nullableStr(rec.baseCommit ?? rec.base_commit),
    kind: str(rec.kind, 'member'),
    ownerSessionId: nullableStr(rec.ownerSessionId ?? rec.owner_session_id),
    parentWorktreeId: nullableStr(rec.parentWorktreeId ?? rec.parent_worktree_id),
    displayName: str(rec.displayName ?? rec.display_name ?? rec.branch),
    labels: asArray<unknown>(rec.labels).filter((item): item is string => typeof item === 'string'),
    comment: str(rec.comment),
    createdAt: str(rec.createdAt ?? rec.created_at),
    removedAt: nullableStr(rec.removedAt ?? rec.removed_at),
  }
}

function normalizeWorkspaceRepo(raw: unknown): WorkspaceRepo {
  const rec = asRecord(raw)
  return {
    projectId: str(rec.projectId ?? rec.project_id),
    projectCode: str(rec.projectCode ?? rec.code ?? rec.projectId),
    projectName: str(rec.projectName ?? rec.name ?? rec.projectCode),
    path: str(rec.path),
    worktreeId: nullableStr(rec.worktreeId ?? rec.worktree_id),
    worktreePath: str(rec.worktreePath ?? rec.worktree_path ?? rec.path),
    branch: str(rec.branch),
    baseRef: nullableStr(rec.baseRef ?? rec.base_ref),
    kind: str(rec.kind, 'member'),
    ...(typeof rec.dirty === 'boolean' ? { dirty: rec.dirty } : {}),
  }
}

function normalizeWorkspaceMember(raw: unknown): WorkspaceMember {
  const rec = asRecord(raw)
  return {
    projectId: str(rec.projectId ?? rec.project_id),
    projectCode: str(rec.projectCode ?? rec.code ?? rec.projectId),
    projectName: str(rec.projectName ?? rec.name ?? rec.projectCode),
    treeMode: nullableStr(rec.treeMode ?? rec.tree_mode) ?? undefined,
    target: rec.target,
    createdAt: nullableStr(rec.createdAt ?? rec.created_at) ?? undefined,
    updatedAt: nullableStr(rec.updatedAt ?? rec.updated_at) ?? undefined,
  }
}

function normalizeWorkspaceBrowser(raw: unknown): WorkspaceBrowser {
  const rec = asRecord(raw)
  return {
    browserId: str(rec.browserId ?? rec.browser_id ?? rec.id),
    title: str(rec.title),
    url: str(rec.url),
    state: str(rec.state, 'open'),
    runtime: str(rec.runtime ?? rec.runtimeKind ?? rec.runtime_kind, 'system'),
    runtimeVersion: nullableStr(rec.runtimeVersion ?? rec.runtime_version),
    profileId: nullableStr(rec.profileId ?? rec.profile_id),
    projectId: nullableStr(rec.projectId ?? rec.project_id),
    ownerSessionId: nullableStr(rec.ownerSessionId ?? rec.owner_session_id),
    tabCount: numOrNull(rec.tabCount ?? rec.tab_count) ?? 0,
    conversationId: nullableStr(rec.conversationId ?? rec.conversation_id),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
  }
}

function normalizeSessionSummary(raw: unknown): WorkspaceSessionSummary {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.sessionId),
    agentId: str(rec.agentId ?? rec.agent_id),
    title: str(rec.title),
    state: str(rec.state, 'unknown'),
    mode: str(rec.mode, 'chat'),
    model: nullableStr(rec.model),
    worktreePath: nullableStr(rec.worktreePath ?? rec.worktree_path),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
  }
}

function normalizeRunSummary(raw: unknown): WorkspaceRunSummary {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.runId ?? rec.run_id),
    title: str(rec.title),
    state: str(rec.state, 'open'),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
  }
}

export function normalizeWorkspaceDetail(raw: unknown): WorkspaceDetail {
  const rec = asRecord(raw)
  const repos = asArray<unknown>(rec.repos).map(normalizeWorkspaceRepo)
  const members = asArray<unknown>(rec.members).map(normalizeWorkspaceMember)
  const worktrees = asArray<unknown>(rec.worktrees).map(normalizeWorktree)
  const agentSessions = asArray<unknown>(
    rec.agentSessions ?? rec.agents ?? rec.sessions,
  ).map(normalizeSessionSummary)
  const browsers = asArray<unknown>(rec.browsers).map(normalizeWorkspaceBrowser)
  const collabRuns = asArray<unknown>(rec.collabRuns ?? rec.runs).map(normalizeRunSummary)
  return {
    id: str(rec.id ?? rec.workspaceId),
    name: str(rec.name, '未命名工作区'),
    kind: str(rec.kind, 'workspace'),
    version: numOrNull(rec.version) ?? 1,
    archivedAt: nullableStr(rec.archivedAt ?? rec.archived_at),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    exchangeDir: str(rec.exchangeDir ?? rec.exchange_dir),
    exchangeParentDir: nullableStr(rec.exchangeParentDir ?? rec.exchange_parent_dir),
    metadata: asRecord(rec.metadata),
    repos,
    members,
    worktrees,
    agentSessions,
    browsers,
    collabRuns,
  }
}

function normalizeWorkspaceSummary(raw: unknown): WorkspaceSummary {
  const rec = asRecord(raw)
  const members = asArray<unknown>(rec.members)
  const worktrees = asArray<unknown>(rec.worktrees)
  const browsers = asArray<unknown>(rec.browsers)
  const runs = asArray<unknown>(rec.collabRuns ?? rec.runs)
  const agents = asArray<unknown>(rec.agentSessions ?? rec.agents ?? rec.activeSessions)
  const summary = asRecord(rec.summary)
  return {
    id: str(rec.id ?? rec.workspaceId),
    name: str(rec.name, '未命名工作区'),
    kind: str(rec.kind, 'workspace'),
    version: numOrNull(rec.version) ?? 1,
    archivedAt: nullableStr(rec.archivedAt ?? rec.archived_at),
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    exchangeDir: str(rec.exchangeDir ?? rec.exchange_dir),
    memberCount:
      numOrNull(rec.memberCount ?? summary.memberCount ?? summary.members) ?? members.length,
    worktreeCount:
      numOrNull(rec.worktreeCount ?? summary.worktreeCount ?? summary.worktrees) ??
      worktrees.length,
    activeSessionCount:
      numOrNull(
        rec.activeSessionCount ??
          rec.activeSessionsCount ??
          summary.activeSessionCount ??
          summary.activeSessions,
      ) ?? agents.length,
    browserCount:
      numOrNull(rec.browserCount ?? rec.browsersCount ?? summary.browserCount ?? summary.browsers) ??
      browsers.length,
    runCount:
      numOrNull(rec.runCount ?? rec.collabRunCount ?? summary.runCount ?? summary.collabRuns) ??
      runs.length,
  }
}

export function normalizeWorkspaceList(raw: unknown): WorkspaceSummary[] {
  return listFrom<unknown>(raw).map(normalizeWorkspaceSummary)
}

export async function getFleet(
  filters: Partial<FleetFilters> = {},
  limit?: number,
): Promise<FleetResponse> {
  const data = await apiRequest<unknown>(`/studio/fleet${buildFleetQuery(filters, limit)}`)
  return normalizeFleetResponse(data)
}

export async function listWorkspaces(includeArchived = false): Promise<WorkspaceSummary[]> {
  const data = await apiRequest<unknown>(
    `/studio/workspaces${qs({ includeArchived: includeArchived ? '1' : undefined })}`,
  )
  return normalizeWorkspaceList(data)
}

export async function createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceDetail> {
  const body: Record<string, unknown> = {
    name: input.name,
    repos: input.repos.map((repo) => ({
      projectId: repo.projectId,
      worktree: repo.worktree,
      ...(repo.baseRef?.trim() ? { baseRef: repo.baseRef.trim() } : {}),
      ...(repo.branchName?.trim() ? { branchName: repo.branchName.trim() } : {}),
    })),
  }
  if (input.exchangeParentDir?.trim()) body.exchangeParentDir = input.exchangeParentDir.trim()
  const data = await apiWrite<unknown>('POST', '/studio/workspaces', body)
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export async function getWorkspace(workspaceId: string): Promise<WorkspaceDetail> {
  const data = await apiRequest<unknown>(
    `/studio/workspaces/${encodeURIComponent(workspaceId)}`,
  )
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export async function updateWorkspace(
  workspaceId: string,
  body: { expectedVersion: number; name?: string; metadata?: Record<string, unknown> },
): Promise<WorkspaceDetail> {
  const data = await apiWrite<unknown>(
    'PATCH',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}`,
    body,
  )
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export async function addWorkspaceMember(
  workspaceId: string,
  input: WorkspaceRepoInput,
): Promise<WorkspaceDetail> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/members`,
    {
      projectId: input.projectId,
      worktree: input.worktree,
      ...(input.baseRef?.trim() ? { baseRef: input.baseRef.trim() } : {}),
      ...(input.branchName?.trim() ? { branchName: input.branchName.trim() } : {}),
    },
  )
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export async function removeWorkspaceMember(
  workspaceId: string,
  projectId: string,
  options: { worktreeAction?: 'keep' | 'remove'; force?: boolean; expectedVersion?: number } = {},
): Promise<WorkspaceDetail> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(projectId)}${qs({
      worktreeAction: options.worktreeAction,
      force: options.force ? '1' : undefined,
      expectedVersion: options.expectedVersion,
    })}`,
  )
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export async function archiveWorkspace(
  workspaceId: string,
  expectedVersion?: number,
): Promise<WorkspaceDetail> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/archive`,
    expectedVersion != null ? { expectedVersion } : {},
  )
  return normalizeWorkspaceDetail(unwrapEntity(data, 'workspace'))
}

export interface CreateWorktreeInput {
  projectId: string
  baseRef?: string
  branchName?: string
  kind?: 'agent' | 'member'
  ownerSessionId?: string
  displayName?: string
}

export async function createWorkspaceWorktree(
  workspaceId: string,
  input: CreateWorktreeInput,
): Promise<WorkspaceWorktree> {
  const body: Record<string, unknown> = {
    projectId: input.projectId,
    kind: input.kind ?? 'agent',
  }
  if (input.baseRef?.trim()) body.baseRef = input.baseRef.trim()
  if (input.branchName?.trim()) body.branchName = input.branchName.trim()
  if (input.ownerSessionId?.trim()) body.ownerSessionId = input.ownerSessionId.trim()
  if (input.displayName?.trim()) body.displayName = input.displayName.trim()
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
    body,
  )
  return normalizeWorktree(unwrapEntity(data, 'worktree'))
}

export async function deleteWorkspaceWorktree(
  workspaceId: string,
  worktreeId: string,
  options: { force?: boolean; expectedVersion?: number } = {},
): Promise<{ worktree: WorkspaceWorktree; removed: boolean }> {
  const data = await apiWrite<unknown>(
    'DELETE',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/worktrees/${encodeURIComponent(worktreeId)}${qs({
      force: options.force ? '1' : undefined,
      expectedVersion: options.expectedVersion,
    })}`,
  )
  const rec = asRecord(data)
  return {
    worktree: normalizeWorktree(unwrapEntity(data, 'worktree')),
    removed: rec.removed !== false,
  }
}

export async function previewWorkspaceCleanup(
  workspaceId: string,
): Promise<WorkspaceCleanupCandidate[]> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/cleanup/preview`,
    {},
  )
  return listFrom<unknown>(data).map((raw) => {
    const rec = asRecord(raw)
    return {
      worktreeId: str(rec.worktreeId ?? rec.id),
      path: str(rec.path),
      branch: str(rec.branch),
      kind: str(rec.kind, 'agent'),
      ownerSessionId: nullableStr(rec.ownerSessionId ?? rec.owner_session_id),
      dirty: typeof rec.dirty === 'boolean' ? rec.dirty : null,
      reason: str(rec.reason),
      removable: rec.removable === true,
    }
  })
}

export async function executeWorkspaceCleanup(
  workspaceId: string,
  body: { worktreeIds?: string[]; force?: boolean } = {},
): Promise<WorkspaceCleanupResult> {
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/cleanup`,
    body,
  )
  const rec = asRecord(data)
  return {
    cleaned: asArray<Record<string, unknown>>(rec.cleaned),
    skipped: asArray<Record<string, unknown>>(rec.skipped),
  }
}

export async function listWorkspaceBrowsers(workspaceId: string): Promise<WorkspaceBrowser[]> {
  const data = await apiRequest<unknown>(
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/browsers`,
  )
  return listFrom<unknown>(data).map(normalizeWorkspaceBrowser)
}

export interface CreateWorkspaceBrowserInput {
  url?: string
  allowLocalPreview?: boolean
  projectId?: string
  profileMode?: 'ephemeral' | 'persistent'
  profileScope?: 'workspace' | 'project' | 'conversation' | 'session'
  profileId?: string
  keepProfileOnClose?: boolean
}

export async function createWorkspaceBrowser(
  workspaceId: string,
  input: CreateWorkspaceBrowserInput,
): Promise<WorkspaceBrowser> {
  const body: Record<string, unknown> = {
    url: input.url?.trim() || 'about:blank',
  }
  if (input.allowLocalPreview) body.allowLocalPreview = true
  if (input.projectId) body.projectId = input.projectId
  if (input.profileMode) body.profileMode = input.profileMode
  if (input.profileScope) body.profileScope = input.profileScope
  if (input.profileId) body.profileId = input.profileId
  if (input.keepProfileOnClose !== undefined) body.keepProfileOnClose = input.keepProfileOnClose
  const data = await apiWrite<unknown>(
    'POST',
    `/studio/workspaces/${encodeURIComponent(workspaceId)}/browsers`,
    body,
  )
  return normalizeWorkspaceBrowser(unwrapEntity(data, 'browser'))
}

export async function closeBrowser(browserId: string): Promise<void> {
  await apiWrite<unknown>('DELETE', `/studio/browsers/${encodeURIComponent(browserId)}`)
}
