import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { ApiError, notFound } from '../errors.js'
import { sanitizeBranchToken } from '../git.js'
import { runCommandCapture } from '../process.js'
import {
  canonicalizeExisting,
  canonicalizePotentialPath,
  isInside,
  makeId,
  nowIso,
  parseJson,
} from '../util.js'
import type { StudioEventStore } from './events.js'
import type { AgentWorktreePort } from './contracts.js'
import {
  assertExchangeDirAllowed,
  createControlledWorktree,
  ensureDirectorySafe,
  removeControlledWorktree,
  validateExchangeParentDir,
  type ControlledWorktreeProject,
} from './spaces.js'

export interface WorkspaceFleetServiceDeps {
  db: RelayDatabase
  env: RuntimeEnvironment
  events: StudioEventStore
}

const WORKTREE_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

const ACTIVE_SESSION_STATES = new Set(['starting', 'running', 'idle', 'stopping'])
const ALL_SESSION_STATES = new Set([
  'starting',
  'running',
  'idle',
  'exited',
  'failed',
  'stopping',
  'stopped',
  'unknown',
])
const OPEN_RUN_STATES = new Set(['open', 'active', 'paused'])

interface SpaceRow {
  id: string
  name: string
  exchange_parent_dir: string
  exchange_dir: string
  version: number | bigint
  archived_at: string | null
  created_at: string
  updated_at: string
  kind?: string | null
  metadata_json?: string | null
}

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string | null
  worktree_root: string | null
  last_commit: string | null
}

interface MemberRow {
  space_id: string
  project_id: string
  target_json: string
  tree_mode: string
}

interface WorktreeRow {
  id: string
  space_id: string
  project_id: string
  path: string
  branch: string
  base_commit: string | null
  kind: 'member' | 'agent'
  owner_session_id: string | null
  parent_worktree_id: string | null
  display_name: string | null
  labels_json: string
  comment: string
  created_at: string
  removed_at: string | null
}

interface SessionRow {
  id: string
  space_id: string | null
  project_id: string | null
  worktree_path: string | null
  worktree_id: string | null
  conversation_id: string | null
  agent_id: string
  profile_id: string | null
  mode: string
  title: string
  state: string
  model: string | null
  effort: string | null
  last_activity_at: string | null
  last_read_seq: number | bigint
  created_at: string
  updated_at: string
}

interface BrowserRow {
  id: string
  state: string
  url: string
  title: string
  tabs_json: string | null
  runtime_kind?: string | null
  space_id?: string | null
  updated_at: string
}

interface RunRow {
  id: string
  space_id: string
  title: string
  state: string
  updated_at: string
}

interface RepoInput {
  projectId: string
  worktree: 'main' | 'new'
  baseRef?: string
  branchName?: string
}

interface PreparedRepoWorktree {
  project: ProjectRow
  path: string
  branch: string
  baseCommit: string | null
  kind: 'main' | 'new'
}

interface CleanupItem {
  worktreeId: string
  path: string
  branch: string
  kind: 'member' | 'agent'
  ownerSessionId: string | null
  dirty: boolean | null
  reason: string
  removable: boolean
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePathValue(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right)
}

function canonicalizeLenient(value: string): string {
  try {
    return fs.realpathSync.native(path.resolve(value))
  } catch {
    return path.resolve(value)
  }
}

function normalizeBool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function parseSinceMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'since 参数格式无效（示例：30m、12h、7d）。',
      'Invalid since parameter (examples: 30m, 12h, 7d).',
      { since: raw },
    )
  }
  const value = raw.trim().toLowerCase()
  if (!value) return null
  const match = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(value)
  if (match) {
    const amount = Number(match[1])
    const unit = match[2]
    const unitMs = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return Date.now() - amount * unitMs
  }
  const parsed = Date.parse(raw)
  if (Number.isFinite(parsed)) return parsed
  throw new ApiError(
    400,
    'VALIDATION_ERROR',
    'since 参数格式无效（示例：30m、12h、7d）。',
    'Invalid since parameter (examples: 30m, 12h, 7d).',
    { since: raw },
  )
}

function parseLimit(raw: unknown, fallback = 100, max = 500): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'limit 必须是正整数。',
      'limit must be a positive integer.',
      { limit: raw },
    )
  }
  return Math.max(1, Math.min(max, Math.trunc(parsed)))
}

function parseStateFilter(raw: unknown): Set<string> | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'state 过滤参数无效。', 'Invalid state filter.', {
      state: raw,
    })
  }
  const values = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (values.length === 0) return null
  for (const value of values) {
    if (!ALL_SESSION_STATES.has(value)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `未知的会话状态 ${value}。`, `Unknown session state ${value}.`, {
        state: value,
      })
    }
  }
  return new Set(values)
}

function parseLabels(raw: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(raw ?? '[]', [])
  return Array.isArray(parsed)
    ? parsed.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  const parsed = parseJson<unknown>(raw ?? '{}', {})
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, Math.max(25, timeoutMs))
    timer.unref?.()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = errorText(error)
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message)
}

function mapUniqueConflict(error: unknown, details: Record<string, unknown> = {}): unknown {
  if (isUniqueConstraintError(error)) {
    return new ApiError(
      409,
      'RESOURCE_IN_USE',
      '工作树路径已被其他活跃工作树占用。',
      'The worktree path is already occupied by another active worktree.',
      details,
    )
  }
  return error
}

const SECRET_KEY_VALUE_PATTERN =
  /\b(token|secret|password|passwd|api[_-]?key|apikey|credential|credentials|authorization|cookie|session[_-]?token|relay_auth_token|matrix_agent_token)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi

/**
 * Redact common credential shapes from Fleet message summaries. Fleet must
 * never echo raw tokens or secrets even if an agent printed one in chat.
 */
export function redactFleetText(input: string): string {
  let value = input
  value = value.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]')
  value = value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  value = value.replace(SECRET_KEY_VALUE_PATTERN, '$1$2[redacted]')
  value = value.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
  value = value.replace(
    /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|mst|xox[baprs]?|AKIA|ASIA)[A-Za-z0-9_-]{8,}\b/g,
    '[redacted]',
  )
  value = value.replace(
    /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g,
    '[redacted]',
  )
  return value
}

/** Normalize, redact and truncate a Fleet message summary to <= 200 chars. */
export function summarizeFleetMessage(input: unknown, maxChars = 200): string | null {
  if (typeof input !== 'string') return null
  const normalized = redactFleetText(input).replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 1) return normalized.slice(0, maxChars)
  return `${normalized.slice(0, maxChars - 1)}…`
}

function extractEventText(payload: unknown): string | null {
  if (typeof payload === 'string') return payload
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  for (const key of ['body', 'text', 'content', 'message', 'output', 'summary', 'result']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value
    if (value && typeof value === 'object') {
      const nested = extractEventText(value)
      if (nested) return nested
    }
  }
  return null
}

interface GitInspection {
  dirty: boolean | null
  ahead: number | null
  behind: number | null
  stale: boolean
}

const STALE_GIT: GitInspection = { dirty: null, ahead: null, behind: null, stale: true }

async function inspectWorktreeGit(
  worktreePath: string,
  baseRef: string,
  timeoutMs = 2_000,
): Promise<GitInspection> {
  if (!worktreePath || !path.isAbsolute(worktreePath)) return { ...STALE_GIT }
  try {
    const stat = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return { ...STALE_GIT }
    if (!fs.existsSync(path.join(worktreePath, '.git'))) return { ...STALE_GIT }
  } catch {
    return { ...STALE_GIT }
  }
  const work = async (): Promise<GitInspection> => {
    const [status, counts] = await Promise.all([
      runCommandCapture('git', ['-C', worktreePath, 'status', '--porcelain=v1', '-z'], {
        timeoutMs,
        maxOutputBytes: 256 * 1024,
        env: WORKTREE_GIT_ENV,
      }),
      runCommandCapture(
        'git',
        ['-C', worktreePath, 'rev-list', '--left-right', '--count', `${baseRef}...HEAD`],
        {
          timeoutMs,
          maxOutputBytes: 16 * 1024,
          env: WORKTREE_GIT_ENV,
        },
      ),
    ])
    let stale = false
    let dirty: boolean | null = null
    if (status.exitCode === 0 && !status.timedOut) dirty = status.stdout.length > 0
    else stale = true
    let ahead: number | null = null
    let behind: number | null = null
    if (counts.exitCode === 0 && !counts.timedOut) {
      const match = /^(\d+)\s+(\d+)/.exec(counts.stdout.trim())
      if (match) {
        behind = Number(match[1])
        ahead = Number(match[2])
      } else {
        stale = true
      }
    } else {
      stale = true
    }
    return { dirty, ahead, behind, stale }
  }
  return withTimeout(work(), timeoutMs + 750, { ...STALE_GIT })
}

/** Workspace 1:N worktree lifecycle and Fleet read model. */
export class WorkspaceFleetService implements AgentWorktreePort {
  constructor(readonly deps: WorkspaceFleetServiceDeps) {}

  private get db(): RelayDatabase {
    return this.deps.db
  }

  private get env(): RuntimeEnvironment {
    return this.deps.env
  }

  // ---------------------------------------------------------------------------
  // Workspace reads
  // ---------------------------------------------------------------------------

  listWorkspaces(query: { includeArchived?: unknown } = {}): { items: any[] } {
    const includeArchived = normalizeBool(query.includeArchived, false)
    this.reconcileWorktreeOwners()
    const rows = (
      includeArchived
        ? this.db
            .prepare('SELECT * FROM studio_spaces ORDER BY updated_at DESC, rowid DESC')
            .all()
        : this.db
            .prepare(
              `SELECT * FROM studio_spaces WHERE archived_at IS NULL
               ORDER BY updated_at DESC, rowid DESC`,
            )
            .all()
    ) as unknown as SpaceRow[]
    return { items: rows.map((row) => this.workspaceSummary(row)) }
  }

  getWorkspace(workspaceId: string): { workspace: any } {
    const row = this.requireWorkspaceRow(workspaceId)
    this.reconcileWorktreeOwners(workspaceId)
    return { workspace: this.buildWorkspaceDetail(row) }
  }

  // ---------------------------------------------------------------------------
  // Workspace lifecycle
  // ---------------------------------------------------------------------------

  async createWorkspace(input: {
    name: string
    repos: RepoInput[]
    exchangeParentDir?: string
  }): Promise<{ workspace: any }> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 120) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '工作区名称不能为空且不能超过 120 个字符。',
        'Workspace name must be non-empty and at most 120 characters.',
      )
    }
    const repos = Array.isArray(input.repos) ? input.repos : []
    if (repos.length === 0 || repos.length > 20) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '工作区至少需要一个仓库成员（最多 20 个）。',
        'A workspace requires between 1 and 20 repository members.',
      )
    }
    const seen = new Set<string>()
    for (const repo of repos) {
      if (!repo || typeof repo.projectId !== 'string' || !repo.projectId.trim()) {
        throw new ApiError(400, 'VALIDATION_ERROR', '仓库成员缺少 projectId。', 'Repository member is missing projectId.')
      }
      if (repo.worktree !== 'main' && repo.worktree !== 'new') {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          'repos[].worktree 必须是 main 或 new。',
          'repos[].worktree must be main or new.',
          { projectId: repo.projectId },
        )
      }
      if (seen.has(repo.projectId)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `项目 ${repo.projectId} 在仓库列表中重复。`,
          `Project ${repo.projectId} appears more than once.`,
          { projectId: repo.projectId },
        )
      }
      seen.add(repo.projectId)
    }

    const id = makeId('SPC')
    const exchangeParentRaw =
      typeof input.exchangeParentDir === 'string' && input.exchangeParentDir.trim()
        ? input.exchangeParentDir.trim()
        : path.join(this.env.dataDir, 'workspaces-exchange')
    const exchangeParentDir = validateExchangeParentDir(exchangeParentRaw)
    const exchangeDir = path.join(exchangeParentDir, id, 'exchange')
    if (
      !isInside(exchangeParentDir, exchangeDir) ||
      samePathValue(exchangeParentDir, exchangeDir)
    ) {
      throw new ApiError(
        400,
        'PATH_NOT_ALLOWED',
        '交换目录必须位于 exchangeParentDir 内。',
        'The exchange directory must be inside exchangeParentDir.',
      )
    }
    assertExchangeDirAllowed(this.db, exchangeDir)

    const created: Array<{ projectPath: string; worktreePath: string; branch: string }> = []
    let prepared: PreparedRepoWorktree[] = []
    try {
      const preparedList: PreparedRepoWorktree[] = []
      for (const repo of repos) {
        const project = this.requireProject(repo.projectId)
        if (repo.worktree === 'main') {
          const main = await this.resolveProjectMainWorktree(project)
          preparedList.push({
            project,
            path: main.path,
            branch: main.branch,
            baseCommit: main.commit,
            kind: 'main',
          })
          continue
        }
        const branch = this.resolveRequestedBranch(
          repo.branchName,
          `matrix/workspace/${sanitizeBranchToken(id, 'workspace', 40).toLowerCase()}/${sanitizeBranchToken(project.code, 'project', 32).toLowerCase()}`,
        )
        const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
        const runSegment = sanitizeBranchToken(
          `ws-${sanitizeBranchToken(id, 'space', 32)}-${sanitizeBranchToken(project.code, 'project', 24)}-${nonce}`,
          'ws',
          64,
        )
        const worktree = await createControlledWorktree({
          project: this.controlledProject(project),
          env: this.env,
          branch,
          runSegment,
          baseRef: repo.baseRef?.trim() || undefined,
        })
        created.push({
          projectPath: canonicalizeLenient(project.path),
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
        })
        preparedList.push({
          project,
          path: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          kind: 'new',
        })
      }
      prepared = preparedList
      const now = nowIso()
      const createdRow = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO studio_spaces(
               id, name, exchange_parent_dir, exchange_dir, version, archived_at,
               created_at, updated_at, kind, metadata_json
             ) VALUES (?, ?, ?, ?, 1, NULL, ?, ?, 'workspace', '{}')`,
          )
          .run(id, name, exchangeParentDir, exchangeDir, now, now)
        ensureDirectorySafe(exchangeDir)
        const targetJson = JSON.stringify({ kind: 'agent', id: 'workspace', version: 1 })
        for (const entry of prepared) {
          this.db
            .prepare(
              `INSERT INTO studio_space_members(space_id, project_id, target_json, tree_mode)
               VALUES (?, ?, ?, ?)`,
            )
            .run(id, entry.project.id, targetJson, entry.kind === 'new' ? 'space' : 'base')
          this.insertWorktreeRow({
            id: makeId('WT'),
            spaceId: id,
            projectId: entry.project.id,
            path: entry.path,
            branch: entry.branch,
            baseCommit: entry.baseCommit,
            kind: 'member',
            ownerSessionId: null,
            parentWorktreeId: null,
            displayName: null,
            labelsJson: '[]',
            comment: '',
            createdAt: now,
          })
        }
        return this.requireWorkspaceRow(id)
      })
      this.emitWorkspaceUpdated(id, 'created', { name })
      return { workspace: this.buildWorkspaceDetail(createdRow) }
    } catch (error) {
      await this.cleanupCreatedWorktrees(created)
      throw mapUniqueConflict(error, { workspaceId: id })
    }
  }

  async updateWorkspace(
    workspaceId: string,
    input: {
      expectedVersion: number
      name?: string
      metadata?: Record<string, unknown>
      kind?: string
    },
  ): Promise<{ workspace: any }> {
    const initial = this.requireWorkspaceRow(workspaceId)
    const currentKind = initial.kind || 'space'
    if (initial.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `工作区 ${workspaceId} 已归档，只读。`,
        `Workspace ${workspaceId} is archived and read-only.`,
        { workspaceId, archivedAt: initial.archived_at },
      )
    }
    if (
      input.expectedVersion === undefined ||
      !Number.isFinite(input.expectedVersion) ||
      Number(input.expectedVersion) <= 0
    ) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '更新工作区需要有效的 expectedVersion。',
        'Updating a workspace requires a valid expectedVersion.',
      )
    }
    this.requireVersion(initial, Number(input.expectedVersion))
    if (input.kind !== undefined && input.kind !== 'workspace') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '工作区 kind 只能保持或升级为 workspace。',
        'Workspace kind can only stay or upgrade to workspace.',
        { kind: input.kind },
      )
    }
    const upgrading = currentKind !== 'workspace' && input.kind === 'workspace'
    if (currentKind !== 'workspace' && !upgrading) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '旧空间需先通过 PATCH kind:"workspace" 升级为工作区后再管理。',
        'Legacy spaces must be upgraded with PATCH kind:"workspace" before workspace management.',
        { workspaceId, kind: currentKind },
      )
    }
    if (input.name === undefined && input.metadata === undefined && !upgrading) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '更新工作区至少需要提供 name、metadata 或 kind。',
        'Updating a workspace requires name, metadata or kind.',
      )
    }
    let name = initial.name
    if (input.name !== undefined) {
      const trimmed = typeof input.name === 'string' ? input.name.trim() : ''
      if (!trimmed || trimmed.length > 120) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '工作区名称不能为空且不能超过 120 个字符。',
          'Workspace name must be non-empty and at most 120 characters.',
        )
      }
      name = trimmed
    }
    let metadata = parseMetadata(initial.metadata_json)
    if (input.metadata !== undefined) {
      if (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'metadata 必须是对象。', 'metadata must be an object.')
      }
      metadata = { ...metadata, ...input.metadata }
    }
    const now = nowIso()
    const updated = this.db.transaction(() => {
      const current = this.requireWorkspaceRow(workspaceId)
      this.requireVersion(current, Number(input.expectedVersion))
      if (upgrading) {
        this.ensureLegacyUpgradeMembers(workspaceId, now)
      }
      this.db
        .prepare(
          `UPDATE studio_spaces
           SET name = ?, metadata_json = ?, kind = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(name, JSON.stringify(metadata), 'workspace', now, workspaceId)
      return this.requireWorkspaceRow(workspaceId)
    })
    this.emitWorkspaceUpdated(workspaceId, upgrading ? 'upgraded' : 'updated', { name })
    return { workspace: this.buildWorkspaceDetail(updated) }
  }

  async addMember(
    workspaceId: string,
    input: {
      projectId: string
      worktree: 'main' | 'new'
      baseRef?: string
      branchName?: string
    },
  ): Promise<{ workspace: any }> {
    const space = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(space)
    const project = this.requireProject(input.projectId)
    const existing = this.db
      .prepare('SELECT 1 AS ok FROM studio_space_members WHERE space_id = ? AND project_id = ?')
      .get(workspaceId, project.id) as { ok: number } | undefined
    if (existing) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `项目 ${project.code} 已是工作区成员。`,
        `Project ${project.code} is already a member of this workspace.`,
        { workspaceId, projectId: project.id },
      )
    }
    let entry: PreparedRepoWorktree
    const created: Array<{ projectPath: string; worktreePath: string; branch: string }> = []
    try {
      if (input.worktree === 'main') {
        const main = await this.resolveProjectMainWorktree(project)
        entry = {
          project,
          path: main.path,
          branch: main.branch,
          baseCommit: main.commit,
          kind: 'main',
        }
      } else {
        const branch = this.resolveRequestedBranch(
          input.branchName,
          `matrix/member/${sanitizeBranchToken(workspaceId, 'workspace', 40).toLowerCase()}/${sanitizeBranchToken(project.code, 'project', 32).toLowerCase()}`,
        )
        const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
        const runSegment = sanitizeBranchToken(
          `member-${sanitizeBranchToken(workspaceId, 'ws', 24)}-${sanitizeBranchToken(project.code, 'project', 24)}-${nonce}`,
          'member',
          64,
        )
        const worktree = await createControlledWorktree({
          project: this.controlledProject(project),
          env: this.env,
          branch,
          runSegment,
          baseRef: input.baseRef?.trim() || undefined,
        })
        created.push({
          projectPath: canonicalizeLenient(project.path),
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
        })
        entry = {
          project,
          path: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          kind: 'new',
        }
      }
      const now = nowIso()
      const updated = this.db.transaction(() => {
        const current = this.requireWorkspaceRow(workspaceId)
        this.requireManageableWorkspace(current)
        const duplicate = this.db
          .prepare('SELECT 1 AS ok FROM studio_space_members WHERE space_id = ? AND project_id = ?')
          .get(workspaceId, project.id)
        if (duplicate) {
          throw new ApiError(
            409,
            'RESOURCE_IN_USE',
            `项目 ${project.code} 已是工作区成员。`,
            `Project ${project.code} is already a member of this workspace.`,
            { workspaceId, projectId: project.id },
          )
        }
        this.db
          .prepare(
            `INSERT INTO studio_space_members(space_id, project_id, target_json, tree_mode)
             VALUES (?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            project.id,
            JSON.stringify({ kind: 'agent', id: 'workspace', version: 1 }),
            entry.kind === 'new' ? 'space' : 'base',
          )
        this.insertWorktreeRow({
          id: makeId('WT'),
          spaceId: workspaceId,
          projectId: project.id,
          path: entry.path,
          branch: entry.branch,
          baseCommit: entry.baseCommit,
          kind: 'member',
          ownerSessionId: null,
          parentWorktreeId: null,
          displayName: null,
          labelsJson: '[]',
          comment: '',
          createdAt: now,
        })
        this.bumpWorkspace(workspaceId, now)
        return this.requireWorkspaceRow(workspaceId)
      })
      this.emitWorkspaceUpdated(workspaceId, 'member.added', { projectId: project.id })
      return { workspace: this.buildWorkspaceDetail(updated) }
    } catch (error) {
      await this.cleanupCreatedWorktrees(created)
      throw mapUniqueConflict(error, { workspaceId, projectId: project.id })
    }
  }

  async removeMember(
    workspaceId: string,
    projectId: string,
    input: { worktreeAction?: 'keep' | 'remove'; force?: boolean; expectedVersion?: number } = {},
  ): Promise<{ workspace: any }> {
    const space = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(space)
    if (input.expectedVersion !== undefined) this.requireVersion(space, input.expectedVersion)
    const member = this.db
      .prepare('SELECT * FROM studio_space_members WHERE space_id = ? AND project_id = ?')
      .get(workspaceId, projectId) as MemberRow | undefined
    if (!member) throw notFound('工作区成员', projectId)
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
      .get(projectId) as ProjectRow | undefined
    const activeWorktrees = this.activeWorktrees(workspaceId).filter(
      (row) => row.project_id === projectId,
    )
    const activeSessions = this.activeSessions(workspaceId).filter(
      (session) =>
        session.project_id === projectId ||
        activeWorktrees.some((wt) => samePathValue(session.worktree_path ?? '', wt.path)),
    )
    const force = input.force === true
    if (activeSessions.length > 0 && !force) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '该项目仍有活动中的 Agent 会话，不能移除成员。',
        'The project still has active agent sessions; remove the member after they stop.',
        { workspaceId, projectId, sessionIds: activeSessions.map((session) => session.id) },
      )
    }
    const worktreeAction = input.worktreeAction ?? 'keep'
    if (worktreeAction === 'remove') {
      const toRemove: WorktreeRow[] = []
      for (const wt of activeWorktrees) {
        if (wt.kind !== 'member') continue
        if (!project) continue
        if (samePathValue(wt.path, project.path)) continue
        if (!force) {
          const dirty = await this.isPathDirty(wt.path)
          if (dirty === null) {
            throw new ApiError(
              409,
              'INVALID_STATE_TRANSITION',
              '无法读取工作树状态，拒绝删除。',
              'Unable to read worktree status; refusing to remove.',
              { worktreeId: wt.id, path: wt.path },
            )
          }
          if (dirty) {
            throw new ApiError(
              409,
              'RESOURCE_IN_USE',
              '工作树包含未提交的更改，拒绝删除。',
              'The worktree has uncommitted changes; refusing to remove.',
              { worktreeId: wt.id, path: wt.path, dirty: true },
            )
          }
        }
        toRemove.push(wt)
      }
      for (const wt of toRemove) {
        if (!project) continue
        const result = await removeControlledWorktree({
          projectPath: project.path,
          worktreePath: wt.path,
          branch: wt.branch,
          force,
          deleteBranch: !force && wt.branch !== (project.branch ?? 'main'),
        })
        if (!result.removed) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            '无法移除 Git 工作树。',
            'Unable to remove the Git worktree.',
            { worktreeId: wt.id, path: wt.path },
          )
        }
      }
    }
    const now = nowIso()
    const updated = this.db.transaction(() => {
      const current = this.requireWorkspaceRow(workspaceId)
      this.requireManageableWorkspace(current)
      if (input.expectedVersion !== undefined) this.requireVersion(current, input.expectedVersion)
      this.db
        .prepare(
          `UPDATE studio_workspace_worktrees
           SET removed_at = ?
           WHERE space_id = ? AND project_id = ? AND removed_at IS NULL`,
        )
        .run(now, workspaceId, projectId)
      this.db
        .prepare('DELETE FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?')
        .run(workspaceId, projectId)
      this.db
        .prepare('DELETE FROM studio_space_members WHERE space_id = ? AND project_id = ?')
        .run(workspaceId, projectId)
      this.bumpWorkspace(workspaceId, now)
      return this.requireWorkspaceRow(workspaceId)
    })
    this.emitWorkspaceUpdated(workspaceId, 'member.removed', { projectId, worktreeAction })
    return { workspace: this.buildWorkspaceDetail(updated) }
  }

  async archiveWorkspace(
    workspaceId: string,
    input: { expectedVersion?: number } = {},
  ): Promise<{ workspace: any }> {
    const initial = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(initial)
    if (input.expectedVersion !== undefined) this.requireVersion(initial, input.expectedVersion)
    const now = nowIso()
    const updated = this.db.transaction(() => {
      const current = this.requireWorkspaceRow(workspaceId)
      this.requireManageableWorkspace(current)
      if (input.expectedVersion !== undefined) this.requireVersion(current, input.expectedVersion)
      this.db
        .prepare(
          `UPDATE studio_spaces
           SET archived_at = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, workspaceId)
      return this.requireWorkspaceRow(workspaceId)
    })
    this.emitWorkspaceUpdated(workspaceId, 'archived', {})
    return { workspace: this.buildWorkspaceDetail(updated) }
  }

  // ---------------------------------------------------------------------------
  // Worktrees
  // ---------------------------------------------------------------------------

  async createWorktree(
    workspaceId: string,
    input: {
      projectId: string
      baseRef?: string
      branchName?: string
      kind?: 'agent' | 'member'
      ownerSessionId?: string
      displayName?: string
    },
  ): Promise<{ worktree: any }> {
    const result = await this.createWorktreeInternal(workspaceId, input, {
      allowMissingOwnerSession: false,
      requireWorkspaceKind: true,
    })
    return { worktree: this.mapWorktree(result.row, result.project) }
  }

  private async createWorktreeInternal(
    workspaceId: string,
    input: {
      projectId: string
      baseRef?: string
      branchName?: string
      kind?: 'agent' | 'member'
      ownerSessionId?: string
      displayName?: string
    },
    options: { allowMissingOwnerSession?: boolean; requireWorkspaceKind?: boolean } = {},
  ): Promise<{ row: WorktreeRow; project: ProjectRow }> {
    const space = this.requireWorkspaceRow(workspaceId)
    if (options.requireWorkspaceKind !== false) this.requireManageableWorkspace(space)
    else if (space.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `工作区 ${workspaceId} 已归档，不能创建工作树。`,
        `Workspace ${workspaceId} is archived and cannot create worktrees.`,
        { workspaceId, archivedAt: space.archived_at },
      )
    }
    const project = this.requireProject(input.projectId)
    const member = this.db
      .prepare('SELECT 1 AS ok FROM studio_space_members WHERE space_id = ? AND project_id = ?')
      .get(workspaceId, project.id) as { ok: number } | undefined
    if (!member) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `项目 ${project.code} 不是工作区 ${workspaceId} 的成员。`,
        `Project ${project.code} is not a member of workspace ${workspaceId}.`,
        { workspaceId, projectId: project.id, reason: 'PROJECT_NOT_MEMBER' },
      )
    }
    const kind: 'agent' | 'member' = input.kind ?? 'agent'
    let ownerSessionId: string | null = input.ownerSessionId?.trim() || null
    if (ownerSessionId) {
      const session = this.db
        .prepare('SELECT id, space_id, project_id FROM studio_agent_sessions WHERE id = ?')
        .get(ownerSessionId) as
        | { id: string; space_id: string | null; project_id: string | null }
        | undefined
      if (!session) {
        if (options.allowMissingOwnerSession) {
          // Agent session runtime may call prepareSessionWorktree before the
          // session row exists. Leave owner null; fleet/detail reads reconcile
          // ownership from studio_agent_sessions.worktree_id later.
          ownerSessionId = null
        } else {
          throw new ApiError(
            404,
            'RESOURCE_NOT_FOUND',
            `会话 ${ownerSessionId} 不存在，无法作为工作树所有者。`,
            `Session ${ownerSessionId} does not exist and cannot own a worktree.`,
            { ownerSessionId, reason: 'OWNER_SESSION_NOT_FOUND' },
          )
        }
      } else {
        if (session.space_id && session.space_id !== workspaceId) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            '工作树所有者会话不属于该工作区。',
            'The worktree owner session belongs to a different workspace.',
            { ownerSessionId, sessionSpaceId: session.space_id, workspaceId },
          )
        }
        if (session.project_id && session.project_id !== project.id) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            '工作树所有者会话不属于该项目。',
            'The worktree owner session belongs to a different project.',
            { ownerSessionId, sessionProjectId: session.project_id, projectId: project.id },
          )
        }
      }
    }
    const branch = this.resolveRequestedBranch(
      input.branchName,
      kind === 'agent'
        ? `matrix/agent/${sanitizeBranchToken(ownerSessionId ?? makeId('A'), 'agent', 40).toLowerCase()}/${sanitizeBranchToken(project.code, 'project', 32).toLowerCase()}`
        : `matrix/member/${sanitizeBranchToken(workspaceId, 'workspace', 40).toLowerCase()}/${sanitizeBranchToken(project.code, 'project', 32).toLowerCase()}`,
    )
    const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
    const runSegment = sanitizeBranchToken(
      `${kind}-${sanitizeBranchToken(workspaceId, 'ws', 24)}-${sanitizeBranchToken(project.code, 'project', 24)}-${nonce}`,
      'wt',
      64,
    )
    let created: { projectPath: string; worktreePath: string; branch: string } | null = null
    try {
      const worktree = await createControlledWorktree({
        project: this.controlledProject(project),
        env: this.env,
        branch,
        runSegment,
        baseRef: input.baseRef?.trim() || undefined,
      })
      created = {
        projectPath: canonicalizeLenient(project.path),
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
      }
      const now = nowIso()
      const row = this.db.transaction(() => {
        const current = this.requireWorkspaceRow(workspaceId)
        if (options.requireWorkspaceKind !== false) this.requireManageableWorkspace(current)
        const rowId = makeId('WT')
        this.insertWorktreeRow({
          id: rowId,
          spaceId: workspaceId,
          projectId: project.id,
          path: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          kind,
          ownerSessionId,
          parentWorktreeId: null,
          displayName: input.displayName?.trim() || null,
          labelsJson: '[]',
          comment: '',
          createdAt: now,
        })
        this.bumpWorkspace(workspaceId, now)
        return this.requireWorktreeRow(rowId)
      })
      this.emitWorkspaceUpdated(workspaceId, 'worktree.created', {
        worktreeId: row.id,
        projectId: project.id,
        kind,
      })
      return { row, project }
    } catch (error) {
      if (created) {
        await removeControlledWorktree({
          projectPath: created.projectPath,
          worktreePath: created.worktreePath,
          branch: created.branch,
          force: true,
          deleteBranch: true,
        }).catch(() => undefined)
      }
      throw mapUniqueConflict(error, { workspaceId, projectId: project.id })
    }
  }

  async deleteWorktree(
    workspaceId: string,
    worktreeId: string,
    input: { force?: boolean; expectedVersion?: number } = {},
  ): Promise<{ worktree: any; removed: true }> {
    const space = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(space)
    if (input.expectedVersion !== undefined) this.requireVersion(space, input.expectedVersion)
    const wt = this.requireWorktreeRow(worktreeId)
    if (wt.space_id !== workspaceId || wt.removed_at) {
      throw notFound('工作树', worktreeId)
    }
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
      .get(wt.project_id) as ProjectRow | undefined
    if (project && samePathValue(wt.path, project.path)) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '不能删除项目主仓库工作树。',
        'The project main worktree cannot be removed.',
        { workspaceId, worktreeId, path: wt.path, reason: 'MAIN_WORKTREE' },
      )
    }
    const force = input.force === true
    const activeSessions = this.activeSessions(workspaceId).filter(
      (session) =>
        session.worktree_id === wt.id || samePathValue(session.worktree_path ?? '', wt.path),
    )
    if (activeSessions.length > 0 && !force) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '工作树仍被活动中的 Agent 会话引用，不能删除。',
        'The worktree is still referenced by active agent sessions; refusing to remove.',
        { workspaceId, worktreeId, sessionIds: activeSessions.map((session) => session.id) },
      )
    }
    if (!force) {
      const dirty = await this.isPathDirty(wt.path)
      if (dirty === null) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '无法读取工作树状态，拒绝删除。',
          'Unable to read worktree status; refusing to remove.',
          { workspaceId, worktreeId, path: wt.path },
        )
      }
      if (dirty) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '工作树包含未提交的更改，拒绝删除。',
          'The worktree has uncommitted changes; refusing to remove.',
          { workspaceId, worktreeId, path: wt.path, dirty: true },
        )
      }
    }
    if (project) {
      const result = await removeControlledWorktree({
        projectPath: project.path,
        worktreePath: wt.path,
        branch: wt.branch,
        force,
        deleteBranch: !force && wt.branch !== (project.branch ?? 'main'),
      })
      if (!result.removed) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '无法移除 Git 工作树。',
          'Unable to remove the Git worktree.',
          { workspaceId, worktreeId, path: wt.path },
        )
      }
    }
    const now = nowIso()
    const updated = this.db.transaction(() => {
      const current = this.requireWorkspaceRow(workspaceId)
      this.requireManageableWorkspace(current)
      if (input.expectedVersion !== undefined) this.requireVersion(current, input.expectedVersion)
      this.db
        .prepare(
          `UPDATE studio_workspace_worktrees
           SET removed_at = ?
           WHERE id = ? AND space_id = ? AND removed_at IS NULL`,
        )
        .run(now, worktreeId, workspaceId)
      this.db
        .prepare(
          `DELETE FROM studio_space_worktrees
           WHERE space_id = ? AND project_id = ? AND worktree_path = ?`,
        )
        .run(workspaceId, wt.project_id, wt.path)
      this.bumpWorkspace(workspaceId, now)
      return this.requireWorktreeRow(worktreeId)
    })
    this.emitWorkspaceUpdated(workspaceId, 'worktree.removed', {
      worktreeId,
      projectId: wt.project_id,
      kind: wt.kind,
    })
    return { worktree: this.mapWorktree(updated, project), removed: true }
  }

  cleanupPreview(workspaceId: string): { items: CleanupItem[] } {
    const space = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(space)
    this.reconcileWorktreeOwners(workspaceId)
    const worktrees = this.activeWorktrees(workspaceId)
    const activeSessions = this.activeSessions(workspaceId)
    const sessionById = new Map<string, SessionRow>()
    for (const row of this.db
      .prepare('SELECT * FROM studio_agent_sessions WHERE space_id = ?')
      .all(workspaceId) as unknown as SessionRow[]) {
      sessionById.set(row.id, row)
    }
    const items: CleanupItem[] = worktrees.map((wt) => {
      const dirty = this.isPathDirtySync(wt.path)
      const referenced = activeSessions.filter(
        (session) =>
          session.worktree_id === wt.id || samePathValue(session.worktree_path ?? '', wt.path),
      )
      let ownerSessionId = wt.owner_session_id
      if (!ownerSessionId) {
        const linked = [...sessionById.values()].find((session) => session.worktree_id === wt.id)
        ownerSessionId = linked?.id ?? null
      }
      const owner = ownerSessionId ? sessionById.get(ownerSessionId) ?? null : null
      let reason = 'clean_agent_worktree'
      let removable = true
      if (wt.kind === 'member') {
        reason = 'member_worktree'
        removable = false
      } else if (referenced.length > 0) {
        reason = 'active_session'
        removable = false
      } else if (dirty === null) {
        reason = 'status_unavailable'
        removable = false
      } else if (dirty === true) {
        reason = 'dirty'
        removable = false
      } else if (!ownerSessionId) {
        reason = 'no_owner_session'
      } else if (!owner) {
        reason = 'session_missing'
      } else if (ACTIVE_SESSION_STATES.has(owner.state)) {
        reason = 'active_session'
        removable = false
      } else {
        reason = 'session_ended'
      }
      return {
        worktreeId: wt.id,
        path: wt.path,
        branch: wt.branch,
        kind: wt.kind,
        ownerSessionId,
        dirty,
        reason,
        removable,
      }
    })
    return { items }
  }

  async cleanup(
    workspaceId: string,
    input: { worktreeIds?: string[]; force?: boolean } = {},
  ): Promise<{ cleaned: any[]; skipped: any[] }> {
    const space = this.requireWorkspaceRow(workspaceId)
    this.requireManageableWorkspace(space)
    const preview = this.cleanupPreview(workspaceId)
    const previewById = new Map(preview.items.map((item) => [item.worktreeId, item]))
    const force = input.force === true
    const requested =
      Array.isArray(input.worktreeIds) && input.worktreeIds.length > 0
        ? [...new Set(input.worktreeIds)]
        : preview.items
            .filter(
              (item) =>
                item.kind === 'agent' &&
                item.reason !== 'active_session' &&
                (force ? true : item.removable),
            )
            .map((item) => item.worktreeId)
    const cleaned: any[] = []
    const skipped: any[] = []
    for (const worktreeId of requested) {
      const item = previewById.get(worktreeId)
      if (!item) {
        skipped.push({ worktreeId, reason: 'not_found' })
        continue
      }
      if (item.kind === 'member') {
        skipped.push({ worktreeId, reason: 'member_worktree' })
        continue
      }
      if (item.reason === 'active_session') {
        skipped.push({ worktreeId, reason: 'active_session' })
        continue
      }
      if (!force && (item.dirty === true || item.dirty === null)) {
        skipped.push({ worktreeId, reason: item.dirty === true ? 'dirty' : 'status_unavailable' })
        continue
      }
      if (!item.removable && !force) {
        skipped.push({ worktreeId, reason: item.reason })
        continue
      }
      try {
        const result = await this.deleteWorktree(workspaceId, worktreeId, { force })
        cleaned.push({
          worktreeId,
          path: item.path,
          branch: item.branch,
          worktree: result.worktree,
        })
      } catch (error) {
        skipped.push({
          worktreeId,
          reason: error instanceof ApiError ? error.code : 'ERROR',
          message: errorText(error),
        })
      }
    }
    return { cleaned, skipped }
  }

  // ---------------------------------------------------------------------------
  // AgentWorktreePort
  // ---------------------------------------------------------------------------

  async prepareSessionWorktree(input: {
    spaceId?: string | null
    projectId?: string | null
    sessionId: string
    worktreePath?: string | null
    worktreeMode?: string
    branch?: string
    baseRef?: string
    dedicatedWorktree?: boolean
    title?: string
  }): Promise<{
    worktreePath: string | null
    worktreeId: string | null
    branch: string | null
    projectId: string | null
    created: boolean
  }> {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    if (!sessionId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'sessionId 不能为空。', 'sessionId is required.')
    }
    const spaceId = typeof input.spaceId === 'string' && input.spaceId.trim() ? input.spaceId.trim() : null
    let projectId =
      typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null
    const wantsNew =
      input.dedicatedWorktree === true ||
      input.worktreeMode === 'new' ||
      input.worktreeMode === 'dedicated'
    let space: SpaceRow | null = null
    if (spaceId) {
      space = this.requireWorkspaceRow(spaceId)
      if (space.archived_at) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `工作区 ${spaceId} 已归档，不能准备会话工作树。`,
          `Workspace ${spaceId} is archived and cannot prepare session worktrees.`,
          { spaceId, archivedAt: space.archived_at },
        )
      }
    }
    if (!spaceId && !projectId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'projectId 与 spaceId 至少提供一个。',
        'At least one of projectId or spaceId is required.',
      )
    }
    if (wantsNew) {
      if (!spaceId) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '创建独立工作树需要提供 spaceId。',
          'Creating a dedicated worktree requires spaceId.',
        )
      }
      if (!projectId && input.worktreePath) {
        const match = await this.findActiveWorktreeByPath(spaceId, input.worktreePath)
        projectId = match?.project_id ?? null
      }
      if (!projectId) {
        const first = this.db
          .prepare(
            'SELECT project_id FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC LIMIT 1',
          )
          .get(spaceId) as { project_id: string } | undefined
        projectId = first?.project_id ?? null
      }
      if (!projectId) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '工作区没有可用的项目成员，无法创建独立工作树。',
          'The workspace has no member project to create a dedicated worktree for.',
          { spaceId },
        )
      }
      const result = await this.createWorktreeInternal(
        spaceId,
        {
          projectId,
          baseRef: input.baseRef,
          branchName: input.branch,
          kind: 'agent',
          ownerSessionId: sessionId,
          displayName: input.title,
        },
        { allowMissingOwnerSession: true, requireWorkspaceKind: false },
      )
      return {
        worktreePath: result.row.path,
        worktreeId: result.row.id,
        branch: result.row.branch,
        projectId: result.row.project_id,
        created: true,
      }
    }
    if (input.worktreePath) {
      return this.resolveSessionWorktreePath({
        spaceId,
        projectId,
        worktreePath: input.worktreePath,
      })
    }
    if (spaceId) {
      if (!projectId) {
        const first = this.db
          .prepare(
            'SELECT project_id FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC LIMIT 1',
          )
          .get(spaceId) as { project_id: string } | undefined
        projectId = first?.project_id ?? null
      }
      if (!projectId) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '工作区没有可用的项目成员。',
          'The workspace has no member project.',
          { spaceId },
        )
      }
      const member = this.db
        .prepare('SELECT 1 AS ok FROM studio_space_members WHERE space_id = ? AND project_id = ?')
        .get(spaceId, projectId) as { ok: number } | undefined
      if (!member) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `项目 ${projectId} 不是工作区 ${spaceId} 的成员。`,
          `Project ${projectId} is not a member of workspace ${spaceId}.`,
          { spaceId, projectId },
        )
      }
      const project = this.requireProject(projectId)
      const memberWorktree = this.db
        .prepare(
          `SELECT * FROM studio_workspace_worktrees
           WHERE space_id = ? AND project_id = ? AND kind = 'member' AND removed_at IS NULL
           ORDER BY rowid ASC LIMIT 1`,
        )
        .get(spaceId, projectId) as WorktreeRow | undefined
      if (memberWorktree && fs.existsSync(path.join(memberWorktree.path, '.git'))) {
        return {
          worktreePath: canonicalizeLenient(memberWorktree.path),
          worktreeId: memberWorktree.id,
          branch: memberWorktree.branch,
          projectId,
          created: false,
        }
      }
      const projectPath = this.resolveExistingProjectPath(project)
      return {
        worktreePath: projectPath,
        worktreeId: memberWorktree?.id ?? null,
        branch: memberWorktree?.branch ?? (project.branch || (await this.readGitBranch(projectPath)) || 'main'),
        projectId,
        created: false,
      }
    }
    const project = this.requireProject(projectId as string)
    const projectPath = this.resolveExistingProjectPath(project)
    return {
      worktreePath: projectPath,
      worktreeId: null,
      branch: project.branch || (await this.readGitBranch(projectPath)) || 'main',
      projectId: project.id,
      created: false,
    }
  }

  private async resolveSessionWorktreePath(input: {
    spaceId: string | null
    projectId: string | null
    worktreePath: string
  }): Promise<{
    worktreePath: string
    worktreeId: string | null
    branch: string | null
    projectId: string
    created: false
  }> {
    const raw = input.worktreePath.trim()
    if (!raw || !path.isAbsolute(raw)) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '工作树路径必须是受控的本地绝对路径。',
        'The worktree path must be an absolute controlled local path.',
        { worktreePath: input.worktreePath },
      )
    }
    const canonical = canonicalizePotentialPath(raw)
    const match = input.spaceId
      ? await this.findActiveWorktreeByPath(input.spaceId, canonical)
      : await this.findActiveWorktreeByPath(null, canonical)
    let projectId = input.projectId
    if (!projectId) {
      if (match) projectId = match.project_id
      else if (input.spaceId) {
        const members = this.db
          .prepare(
            `SELECT p.id, p.code, p.name, p.path, p.branch, p.worktree_root, p.last_commit
             FROM studio_space_members m JOIN projects p ON p.id = m.project_id
             WHERE m.space_id = ? ORDER BY m.rowid ASC`,
          )
          .all(input.spaceId) as unknown as ProjectRow[]
        const containing = members.find((project) => {
          const root = canonicalizeLenient(project.path)
          const wtRoot = project.worktree_root ? canonicalizePotentialPath(project.worktree_root) : null
          return isInside(root, canonical) || (wtRoot ? isInside(wtRoot, canonical) : false)
        })
        const chosen = containing ?? members[0]
        projectId = chosen?.id ?? null
      }
    }
    if (!projectId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '无法根据路径确定项目，请提供 projectId。',
        'Unable to infer the project from the path; provide projectId.',
        { worktreePath: raw },
      )
    }
    const project = this.requireProject(projectId)
    if (input.spaceId) {
      const member = this.db
        .prepare('SELECT 1 AS ok FROM studio_space_members WHERE space_id = ? AND project_id = ?')
        .get(input.spaceId, project.id) as { ok: number } | undefined
      if (!member) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `项目 ${project.code} 不是工作区 ${input.spaceId} 的成员。`,
          `Project ${project.code} is not a member of workspace ${input.spaceId}.`,
          { spaceId: input.spaceId, projectId: project.id },
        )
      }
    }
    if (match && match.project_id !== project.id) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '工作树路径属于其他项目，拒绝访问。',
        'The worktree path belongs to another project; access denied.',
        { worktreePath: canonical, projectId: project.id, matchedProjectId: match.project_id },
      )
    }
    const projectRoot = canonicalizeLenient(project.path)
    const worktreeRoot = project.worktree_root
      ? canonicalizePotentialPath(project.worktree_root)
      : null
    const insideProject = isInside(projectRoot, canonical)
    const insideRoot = worktreeRoot ? isInside(worktreeRoot, canonical) : false
    const insideActiveWorktree = Boolean(match)
    if (!insideProject && !insideRoot && !insideActiveWorktree) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '工作目录必须位于项目根、受控 worktree_root 或工作区活跃工作树内。',
        'The working directory must be inside the project root, its worktree_root, or an active workspace worktree.',
        { worktreePath: canonical, projectPath: projectRoot, worktreeRoot },
      )
    }
    let stat: fs.Stats | null = null
    try {
      stat = fs.lstatSync(canonical)
    } catch {
      stat = null
    }
    if (!stat) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '工作树路径不存在。',
        'The worktree path does not exist.',
        { worktreePath: canonical },
      )
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '工作树路径必须是非符号链接目录。',
        'The worktree path must be a non-symlink directory.',
        { worktreePath: canonical },
      )
    }
    const branch =
      match?.branch ?? (await this.readGitBranch(canonical)) ?? project.branch ?? null
    return {
      worktreePath: canonical,
      worktreeId: match?.id ?? null,
      branch,
      projectId: project.id,
      created: false,
    }
  }

  // ---------------------------------------------------------------------------
  // Fleet read model
  // ---------------------------------------------------------------------------

  async fleet(query: Record<string, unknown> = {}): Promise<any> {
    const sinceMs = parseSinceMs(query.since)
    const projectFilter =
      typeof query.projectId === 'string' && query.projectId.trim() ? query.projectId.trim() : null
    const agentFilter =
      typeof query.agentId === 'string' && query.agentId.trim() ? query.agentId.trim() : null
    const stateFilter = parseStateFilter(query.state)
    const includeArchived = normalizeBool(query.includeArchived, false)
    const attentionOnly = normalizeBool(query.needsAttention, false)
    const limit = parseLimit(query.limit, 100, 500)
    this.reconcileWorktreeOwners()

    const spaceRows = (
      includeArchived
        ? this.db
            .prepare('SELECT * FROM studio_spaces ORDER BY updated_at DESC, rowid DESC')
            .all()
        : this.db
            .prepare(
              `SELECT * FROM studio_spaces WHERE archived_at IS NULL
               ORDER BY updated_at DESC, rowid DESC`,
            )
            .all()
    ) as unknown as SpaceRow[]
    const runtimeNames = new Map<string, string>()
    for (const row of this.db
      .prepare("SELECT agent_id, display_name FROM studio_agent_runtimes WHERE host_id = 'local'")
      .all() as Array<{ agent_id: string; display_name: string }>) {
      runtimeNames.set(row.agent_id, row.display_name)
    }

    const built: Array<{
      workspace: any
      filterRepoCount: number
      filterAgentCount: number
    }> = []
    for (const space of spaceRows) {
      const result = await this.buildFleetWorkspace(space, {
        sinceMs,
        projectFilter,
        agentFilter,
        stateFilter,
        attentionOnly,
        runtimeNames,
      })
      if (!result) continue
      built.push(result)
    }
    const sliced = built.slice(0, limit)
    const workspaces = sliced.map((entry) => entry.workspace)
    const allAgents = workspaces.flatMap((workspace) => workspace.agents as any[])
    const activeAgents = allAgents.filter((agent) => ACTIVE_SESSION_STATES.has(agent.state)).length
    const runningAgents = allAgents.filter((agent) => agent.state === 'running').length
    const openRuns = workspaces.reduce(
      (total, workspace) =>
        total +
        (workspace.collabRuns as any[]).filter((run) => OPEN_RUN_STATES.has(run.state)).length,
      0,
    )
    return {
      generatedAt: nowIso(),
      workspaces,
      totals: {
        workspaces: workspaces.length,
        activeAgents,
        runningAgents,
        openRuns,
      },
    }
  }

  private async buildFleetWorkspace(
    space: SpaceRow,
    filters: {
      sinceMs: number | null
      projectFilter: string | null
      agentFilter: string | null
      stateFilter: Set<string> | null
      attentionOnly: boolean
      runtimeNames: Map<string, string>
    },
  ): Promise<{ workspace: any; filterRepoCount: number; filterAgentCount: number } | null> {
    const workspaceId = space.id
    const memberProjects = this.db
      .prepare(
        `SELECT m.project_id AS member_project_id, m.tree_mode AS member_tree_mode,
                p.id AS p_id, p.code AS p_code, p.name AS p_name, p.path AS p_path,
                p.branch AS p_branch, p.worktree_root AS p_worktree_root,
                p.last_commit AS p_last_commit
         FROM studio_space_members m
         LEFT JOIN projects p ON p.id = m.project_id
         WHERE m.space_id = ?
         ORDER BY m.rowid ASC`,
      )
      .all(workspaceId) as Array<{
      member_project_id: string
      member_tree_mode: string
      p_id: string | null
      p_code: string | null
      p_name: string | null
      p_path: string | null
      p_branch: string | null
      p_worktree_root: string | null
      p_last_commit: string | null
    }>
    const activeWorktreeRows = this.activeWorktrees(workspaceId)
    const worktreeProjectMap = new Map<string, ProjectRow>()
    for (const wt of activeWorktreeRows) {
      if (!worktreeProjectMap.has(wt.project_id)) {
        const project = this.db
          .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
          .get(wt.project_id) as ProjectRow | undefined
        if (project) worktreeProjectMap.set(wt.project_id, project)
      }
    }
    const rawSessions = this.db
      .prepare(
        `SELECT * FROM studio_agent_sessions
         WHERE space_id = ?
            OR worktree_id IN (
              SELECT id FROM studio_workspace_worktrees
              WHERE space_id = ? AND removed_at IS NULL
            )
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(workspaceId, workspaceId) as unknown as SessionRow[]
    const browserRows = this.db
      .prepare(
        `SELECT id, state, url, title, tabs_json, runtime_kind, space_id, updated_at
         FROM studio_browser_sessions
         WHERE space_id = ? AND state = 'open'
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(workspaceId) as unknown as BrowserRow[]
    const runRows = this.db
      .prepare(
        'SELECT id, space_id, title, state, updated_at FROM studio_collab_runs WHERE space_id = ? ORDER BY updated_at DESC, rowid DESC',
      )
      .all(workspaceId) as unknown as RunRow[]
    const collabRuns = runRows.map((run) => this.mapFleetCollabRun(run))
    const browsers = browserRows.map((row) => this.mapFleetBrowser(row))

    const latestActivity = Math.max(
      Date.parse(space.updated_at) || 0,
      ...rawSessions.map((session) => Date.parse(session.last_activity_at || session.updated_at) || 0),
      ...browserRows.map((row) => Date.parse(row.updated_at) || 0),
      ...runRows.map((row) => Date.parse(row.updated_at) || 0),
    )
    if (filters.sinceMs !== null && latestActivity < filters.sinceMs) return null

    const activeDispatchBySession = new Map<string, string[]>()
    for (const dispatch of this.db
      .prepare(
        `SELECT d.worker_session_id, d.state
         FROM studio_collab_dispatches d
         JOIN studio_collab_runs r ON r.id = d.run_id
         WHERE r.space_id = ? AND d.worker_session_id IS NOT NULL`,
      )
      .all(workspaceId) as Array<{ worker_session_id: string; state: string }>) {
      if (!['queued', 'starting', 'running'].includes(dispatch.state)) continue
      const list = activeDispatchBySession.get(dispatch.worker_session_id) ?? []
      list.push(dispatch.state)
      activeDispatchBySession.set(dispatch.worker_session_id, list)
    }

    const sessionProjectId = (session: SessionRow): string | null => {
      if (session.project_id) return session.project_id
      if (session.worktree_id) {
        const wt = activeWorktreeRows.find((row) => row.id === session.worktree_id)
        if (wt) return wt.project_id
      }
      if (session.worktree_path) {
        const wt = activeWorktreeRows.find((row) =>
          samePathValue(row.path, session.worktree_path ?? ''),
        )
        if (wt) return wt.project_id
      }
      if (session.space_id === workspaceId) {
        const first = memberProjects[0]
        if (first) return first.member_project_id
      }
      return null
    }

    const agents: any[] = []
    for (const session of rawSessions) {
      const updatedAt = session.last_activity_at || session.updated_at
      if (filters.sinceMs !== null && (Date.parse(updatedAt) || 0) < filters.sinceMs) continue
      const sessionProject = sessionProjectId(session)
      if (filters.projectFilter && sessionProject !== filters.projectFilter) continue
      if (filters.agentFilter && session.agent_id !== filters.agentFilter) continue
      if (filters.stateFilter && !filters.stateFilter.has(session.state)) continue
      const agent = this.buildFleetAgent(session, {
        workspaceId,
        agentName: filters.runtimeNames.get(session.agent_id) ?? session.agent_id,
        updatedAt,
        activeDispatches: activeDispatchBySession.get(session.id) ?? [],
      })
      if (filters.attentionOnly && !agent.needsAttention) continue
      agents.push(agent)
    }

    const repos = await this.buildFleetRepos(workspaceId, memberProjects, activeWorktreeRows, rawSessions, filters.projectFilter)
    if (filters.projectFilter && repos.length === 0) return null
    if (
      (filters.agentFilter || filters.stateFilter || filters.attentionOnly) &&
      agents.length === 0
    ) {
      return null
    }
    return {
      workspace: {
        id: space.id,
        name: space.name,
        kind: space.kind || 'space',
        updatedAt: space.updated_at,
        repos,
        agents,
        browsers,
        collabRuns,
      },
      filterRepoCount: repos.length,
      filterAgentCount: agents.length,
    }
  }

  private buildFleetAgent(
    session: SessionRow,
    context: {
      workspaceId: string
      agentName: string
      updatedAt: string
      activeDispatches: string[]
    },
  ): any {
    const lastUser = this.db
      .prepare(
        `SELECT body FROM studio_agent_messages
         WHERE session_id = ? AND direction = 'in'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(session.id) as { body: string } | undefined
    let assistantRaw: string | null = null
    const lastAssistant = this.db
      .prepare(
        `SELECT body FROM studio_agent_messages
         WHERE session_id = ? AND direction = 'out'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(session.id) as { body: string } | undefined
    if (lastAssistant?.body) {
      assistantRaw = lastAssistant.body
    } else {
      const events = this.db
        .prepare(
          `SELECT payload_json FROM studio_agent_session_events
           WHERE session_id = ? AND kind = 'message' AND role IN ('assistant', 'agent')
           ORDER BY id DESC LIMIT 5`,
        )
        .all(session.id) as Array<{ payload_json: string }>
      for (const event of events) {
        const text = extractEventText(parseJson<unknown>(event.payload_json, null))
        if (text) {
          assistantRaw = text
          break
        }
      }
    }
    const unreadAssistantEvent = Boolean(
      this.db
        .prepare(
          `SELECT 1 AS ok FROM studio_agent_session_events
           WHERE session_id = ? AND kind = 'message' AND role IN ('assistant', 'agent')
             AND id > ? LIMIT 1`,
        )
        .get(session.id, Number(session.last_read_seq ?? 0)),
    )
    const collabUnread = this.db
      .prepare(
        `SELECT m.kind
         FROM studio_collab_messages m
         JOIN studio_collab_runs r ON r.id = m.run_id
         WHERE r.space_id = ?
           AND m.state IN ('delivered', 'queued')
           AND m.read_at IS NULL
           AND (m.from_session_id IS NULL OR m.from_session_id <> ?)
           AND (
             m.to_session_id = ?
             OR (m.to_kind = 'coordinator' AND r.coordinator_session_id = ?)
             OR (
               m.to_kind = 'broadcast' AND EXISTS (
                 SELECT 1 FROM studio_collab_participants p
                 WHERE p.run_id = m.run_id AND p.session_id = ? AND p.left_at IS NULL
               )
             )
           )`,
      )
      .all(context.workspaceId, session.id, session.id, session.id, session.id) as Array<{
      kind: string
    }>
    const unreadCard = collabUnread.some((message) => message.kind === 'ask' || message.kind === 'escalate')
    const unread = unreadAssistantEvent || collabUnread.length > 0
    const idleWithoutDispatch = session.state === 'idle' && context.activeDispatches.length === 0
    const needsAttention =
      session.state === 'failed' ||
      session.state === 'unknown' ||
      unreadCard ||
      idleWithoutDispatch
    return {
      sessionId: session.id,
      title: session.title || '',
      agentId: session.agent_id,
      agentName: context.agentName,
      mode: session.mode,
      state: session.state,
      model: session.model ?? null,
      worktreePath: session.worktree_path ?? null,
      lastUserMessage: summarizeFleetMessage(lastUser?.body ?? null),
      lastAssistantMessage: summarizeFleetMessage(assistantRaw),
      unread,
      needsAttention,
      updatedAt: context.updatedAt,
    }
  }

  private async buildFleetRepos(
    workspaceId: string,
    members: Array<{
      member_project_id: string
      member_tree_mode: string
      p_id: string | null
      p_code: string | null
      p_name: string | null
      p_path: string | null
      p_branch: string | null
      p_worktree_root: string | null
      p_last_commit: string | null
    }>,
    activeWorktreeRows: WorktreeRow[],
    rawSessions: SessionRow[],
    projectFilter: string | null,
  ): Promise<any[]> {
    interface RepoBase {
      projectId: string
      code: string
      worktreeId: string | null
      path: string
      worktreePath: string
      branch: string
      baseRef: string
      activeSessionIds: string[]
      worktreeRow: WorktreeRow | null
    }
    const entries: RepoBase[] = []
    for (const member of members) {
      if (projectFilter && member.member_project_id !== projectFilter) continue
      if (!member.p_id || !member.p_path) continue
      const projectId = member.p_id
      const projectPath = member.p_path
      const projectBranch = member.p_branch || 'main'
      const worktrees = activeWorktreeRows.filter((row) => row.project_id === projectId)
      const rows: Array<WorktreeRow | null> = worktrees.length > 0 ? worktrees : [null]
      for (const wt of rows) {
        const worktreePath = wt?.path ?? projectPath
        const branch = wt?.branch ?? projectBranch
        const activeSessionIds = rawSessions
          .filter((session) => ACTIVE_SESSION_STATES.has(session.state))
          .filter((session) => {
            if (wt) {
              if (session.worktree_id && session.worktree_id === wt.id) return true
              if (session.worktree_path && samePathValue(session.worktree_path, wt.path)) return true
              return false
            }
            return (
              (session.project_id === projectId || session.space_id === workspaceId) &&
              !!session.worktree_path &&
              samePathValue(session.worktree_path, projectPath)
            )
          })
          .map((session) => session.id)
        entries.push({
          projectId,
          code: member.p_code ?? projectId,
          worktreeId: wt?.id ?? null,
          path: projectPath,
          worktreePath,
          branch,
          baseRef: projectBranch,
          activeSessionIds,
          worktreeRow: wt,
        })
      }
    }
    return Promise.all(
      entries.map(async (entry) => {
        const inspection = await inspectWorktreeGit(entry.worktreePath, entry.baseRef)
        const base: Record<string, unknown> = {
          projectId: entry.projectId,
          code: entry.code,
          worktreeId: entry.worktreeId,
          path: entry.path,
          worktreePath: entry.worktreePath,
          branch: entry.branch,
          baseRef: entry.baseRef,
          dirty: inspection.dirty,
          ahead: inspection.ahead,
          behind: inspection.behind,
          ports: [] as number[],
          activeSessionIds: entry.activeSessionIds,
        }
        if (inspection.stale) base.stale = true
        return base
      }),
    )
  }

  private mapFleetBrowser(row: BrowserRow): any {
    const tabs = parseJson<unknown>(row.tabs_json ?? '[]', [])
    return {
      browserId: row.id,
      title: row.title || '',
      url: row.url || '',
      state: row.state,
      tabCount: Array.isArray(tabs) ? tabs.length : 0,
      runtime: row.runtime_kind || 'system',
    }
  }

  private mapFleetCollabRun(row: RunRow): any {
    const openTasks = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_collab_tasks
         WHERE run_id = ? AND state IN ('todo', 'in_progress', 'blocked', 'review')`,
      )
      .get(row.id) as { count: number | bigint }
    const activeWorkers = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_collab_dispatches
         WHERE run_id = ? AND state IN ('starting', 'running')`,
      )
      .get(row.id) as { count: number | bigint }
    return {
      runId: row.id,
      title: row.title,
      state: row.state,
      openTasks: Number(openTasks.count),
      activeWorkers: Number(activeWorkers.count),
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace hydrators and row helpers
  // ---------------------------------------------------------------------------

  private buildWorkspaceDetail(row: SpaceRow): any {
    const workspaceId = row.id
    const memberRows = this.db
      .prepare(
        `SELECT m.space_id, m.project_id, m.target_json, m.tree_mode,
                p.id AS p_id, p.code AS p_code, p.name AS p_name, p.path AS p_path,
                p.branch AS p_branch, p.worktree_root AS p_worktree_root,
                p.last_commit AS p_last_commit
         FROM studio_space_members m
         LEFT JOIN projects p ON p.id = m.project_id
         WHERE m.space_id = ?
         ORDER BY m.rowid ASC`,
      )
      .all(workspaceId) as Array<{
      space_id: string
      project_id: string
      target_json: string
      tree_mode: string
      p_id: string | null
      p_code: string | null
      p_name: string | null
      p_path: string | null
      p_branch: string | null
      p_worktree_root: string | null
      p_last_commit: string | null
    }>
    const projectIds = new Set(memberRows.map((member) => member.project_id))
    const projects = new Map<string, ProjectRow>()
    for (const projectId of projectIds) {
      const project = this.db
        .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
        .get(projectId) as ProjectRow | undefined
      if (project) projects.set(projectId, project)
    }
    const worktreeRows = this.activeWorktrees(workspaceId)
    for (const wt of worktreeRows) {
      if (!projects.has(wt.project_id)) {
        const project = this.db
          .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
          .get(wt.project_id) as ProjectRow | undefined
        if (project) projects.set(wt.project_id, project)
      }
    }
    const worktrees = worktreeRows.map((wt) =>
      this.mapWorktree(wt, projects.get(wt.project_id) ?? null),
    )
    const repos = memberRows.map((member) => {
      const project = projects.get(member.project_id)
      const memberWorktree =
        worktreeRows.find(
          (wt) => wt.project_id === member.project_id && wt.kind === 'member',
        ) ?? null
      const branch =
        memberWorktree?.branch ??
        project?.branch ??
        (member.p_branch || 'main')
      return {
        projectId: member.project_id,
        projectCode: project?.code ?? member.p_code ?? '',
        projectName: project?.name ?? member.p_name ?? '',
        path: project?.path ?? member.p_path ?? '',
        worktreeId: memberWorktree?.id ?? null,
        worktreePath: memberWorktree?.path ?? project?.path ?? member.p_path ?? '',
        branch,
        baseRef: project?.branch ?? member.p_branch ?? 'main',
        kind: memberWorktree?.kind ?? 'member',
      }
    })
    const members = memberRows.map((member) => ({
      projectId: member.project_id,
      projectCode: projects.get(member.project_id)?.code ?? member.p_code ?? '',
      projectName: projects.get(member.project_id)?.name ?? member.p_name ?? '',
      treeMode: member.tree_mode === 'space' ? 'space' : 'base',
      target: parseJson<Record<string, unknown>>(member.target_json, {
        kind: 'agent',
        id: 'workspace',
        version: 1,
      }),
    }))
    const runtimeNames = new Map<string, string>()
    for (const runtime of this.db
      .prepare("SELECT agent_id, display_name FROM studio_agent_runtimes WHERE host_id = 'local'")
      .all() as Array<{ agent_id: string; display_name: string }>) {
      runtimeNames.set(runtime.agent_id, runtime.display_name)
    }
    const sessionRows = this.db
      .prepare(
        `SELECT * FROM studio_agent_sessions
         WHERE space_id = ?
            OR worktree_id IN (
              SELECT id FROM studio_workspace_worktrees
              WHERE space_id = ? AND removed_at IS NULL
            )
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(workspaceId, workspaceId) as unknown as SessionRow[]
    const agentSessions = sessionRows.map((session) => ({
      id: session.id,
      sessionId: session.id,
      spaceId: session.space_id ?? workspaceId,
      projectId: session.project_id ?? null,
      worktreeId: session.worktree_id ?? null,
      worktreePath: session.worktree_path ?? null,
      agentId: session.agent_id,
      agentName: runtimeNames.get(session.agent_id) ?? session.agent_id,
      mode: session.mode,
      title: session.title || '',
      state: session.state,
      model: session.model ?? null,
      effort: session.effort ?? null,
      lastActivityAt: session.last_activity_at ?? null,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
    }))
    const browsers = (
      this.db
        .prepare(
          `SELECT id, state, url, title, tabs_json, runtime_kind, space_id, updated_at
           FROM studio_browser_sessions
           WHERE space_id = ? AND state = 'open'
           ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(workspaceId) as unknown as BrowserRow[]
    ).map((browser) => this.mapFleetBrowser(browser))
    const collabRuns = (
      this.db
        .prepare(
          'SELECT id, space_id, title, state, updated_at FROM studio_collab_runs WHERE space_id = ? ORDER BY updated_at DESC, rowid DESC',
        )
        .all(workspaceId) as unknown as RunRow[]
    ).map((run) => this.mapFleetCollabRun(run))
    return {
      id: row.id,
      name: row.name,
      kind: row.kind || 'space',
      version: Number(row.version),
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      exchangeDir: row.exchange_dir,
      exchangeParentDir: row.exchange_parent_dir,
      metadata: parseMetadata(row.metadata_json),
      repos,
      members,
      worktrees,
      agentSessions,
      browsers,
      collabRuns,
    }
  }

  private workspaceSummary(row: SpaceRow): any {
    const workspaceId = row.id
    const memberCount = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_space_members WHERE space_id = ?')
      .get(workspaceId) as { count: number | bigint }
    const worktreeCount = this.db
      .prepare(
        'SELECT COUNT(*) AS count FROM studio_workspace_worktrees WHERE space_id = ? AND removed_at IS NULL',
      )
      .get(workspaceId) as { count: number | bigint }
    const activeSessionCount = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_agent_sessions
         WHERE space_id = ? AND state IN ('starting', 'running', 'idle', 'stopping')`,
      )
      .get(workspaceId) as { count: number | bigint }
    const browserCount = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_browser_sessions
         WHERE space_id = ? AND state = 'open'`,
      )
      .get(workspaceId) as { count: number | bigint }
    const collabRunCount = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_collab_runs WHERE space_id = ?')
      .get(workspaceId) as { count: number | bigint }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind || 'space',
      version: Number(row.version),
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      exchangeDir: row.exchange_dir,
      metadata: parseMetadata(row.metadata_json),
      memberCount: Number(memberCount.count),
      worktreeCount: Number(worktreeCount.count),
      activeSessionCount: Number(activeSessionCount.count),
      browserCount: Number(browserCount.count),
      collabRunCount: Number(collabRunCount.count),
      counts: {
        members: Number(memberCount.count),
        worktrees: Number(worktreeCount.count),
        activeSessions: Number(activeSessionCount.count),
        browsers: Number(browserCount.count),
        collabRuns: Number(collabRunCount.count),
      },
    }
  }

  private mapWorktree(row: WorktreeRow, project?: ProjectRow | null): any {
    return {
      id: row.id,
      spaceId: row.space_id,
      projectId: row.project_id,
      projectCode: project?.code ?? null,
      projectName: project?.name ?? null,
      path: row.path,
      worktreePath: row.path,
      branch: row.branch,
      baseCommit: row.base_commit ?? null,
      baseRef: project?.branch ?? null,
      kind: row.kind,
      ownerSessionId: row.owner_session_id ?? null,
      parentWorktreeId: row.parent_worktree_id ?? null,
      displayName: row.display_name ?? null,
      labels: parseLabels(row.labels_json),
      comment: row.comment ?? '',
      createdAt: row.created_at,
      removedAt: row.removed_at ?? null,
    }
  }

  private requireWorkspaceRow(workspaceId: string): SpaceRow {
    const row = this.db
      .prepare('SELECT * FROM studio_spaces WHERE id = ?')
      .get(workspaceId) as SpaceRow | undefined
    if (!row) throw notFound('工作区', workspaceId)
    return row
  }

  private requireManageableWorkspace(row: SpaceRow): void {
    if (row.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `工作区 ${row.id} 已归档，只读。`,
        `Workspace ${row.id} is archived and read-only.`,
        { workspaceId: row.id, archivedAt: row.archived_at },
      )
    }
    if ((row.kind || 'space') !== 'workspace') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '旧空间需先通过 PATCH kind:"workspace" 升级为工作区后再管理。',
        'Legacy spaces must be upgraded with PATCH kind:"workspace" before workspace management.',
        { workspaceId: row.id, kind: row.kind || 'space' },
      )
    }
  }

  private requireVersion(row: SpaceRow, expectedVersion: number): void {
    const current = Number(row.version)
    if (current !== Number(expectedVersion)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `工作区版本已变化（当前 ${current}）。`,
        'The workspace version is stale.',
        { workspaceId: row.id, expectedVersion, currentVersion: current },
      )
    }
  }

  private bumpWorkspace(workspaceId: string, now: string): void {
    this.db
      .prepare(
        'UPDATE studio_spaces SET version = version + 1, updated_at = ? WHERE id = ?',
      )
      .run(now, workspaceId)
  }

  private requireProject(projectId: string): ProjectRow {
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
      .get(projectId) as ProjectRow | undefined
    if (!project) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `项目 ${projectId} 不存在。`,
        `Project ${projectId} was not found.`,
        { projectId },
      )
    }
    return project
  }

  private controlledProject(project: ProjectRow): ControlledWorktreeProject {
    return {
      id: project.id,
      code: project.code,
      path: project.path,
      worktree_root: project.worktree_root,
      last_commit: project.last_commit,
    }
  }

  private resolveExistingProjectPath(project: ProjectRow): string {
    try {
      const resolved = canonicalizeExisting(path.resolve(project.path))
      if (!fs.statSync(resolved).isDirectory()) throw new Error('not a directory')
      return resolved
    } catch {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `项目 ${project.code} 的仓库路径不存在或不可用。`,
        `The repository path for project ${project.code} is missing or unavailable.`,
        { projectId: project.id, path: project.path },
      )
    }
  }

  private async resolveProjectMainWorktree(
    project: ProjectRow,
  ): Promise<{ path: string; branch: string; commit: string }> {
    const projectPath = this.resolveExistingProjectPath(project)
    let branch = (project.branch ?? '').trim()
    let commit = (project.last_commit ?? '').trim()
    if (!branch || !commit) {
      const [branchResult, commitResult] = await Promise.all([
        runCommandCapture('git', ['-C', projectPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
          timeoutMs: 5_000,
          maxOutputBytes: 4 * 1024,
          env: WORKTREE_GIT_ENV,
        }),
        runCommandCapture('git', ['-C', projectPath, 'rev-parse', 'HEAD'], {
          timeoutMs: 5_000,
          maxOutputBytes: 4 * 1024,
          env: WORKTREE_GIT_ENV,
        }),
      ])
      if (!branch && branchResult.exitCode === 0 && branchResult.stdout.trim()) {
        branch = branchResult.stdout.trim()
      }
      if (!commit && commitResult.exitCode === 0 && commitResult.stdout.trim()) {
        commit = commitResult.stdout.trim()
      }
    }
    return {
      path: projectPath,
      branch: branch || 'main',
      commit,
    }
  }

  private resolveRequestedBranch(requested: string | undefined, prefix: string): string {
    const value = typeof requested === 'string' ? requested.trim() : ''
    if (value) return value
    const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
    return `${prefix}/${nonce}`
  }

  private activeWorktrees(spaceId: string): WorktreeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM studio_workspace_worktrees
         WHERE space_id = ? AND removed_at IS NULL
         ORDER BY rowid ASC`,
      )
      .all(spaceId) as unknown as WorktreeRow[]
  }

  private requireWorktreeRow(worktreeId: string): WorktreeRow {
    const row = this.db
      .prepare('SELECT * FROM studio_workspace_worktrees WHERE id = ?')
      .get(worktreeId) as WorktreeRow | undefined
    if (!row) throw notFound('工作树', worktreeId)
    return row
  }

  private activeSessions(spaceId: string): SessionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM studio_agent_sessions
         WHERE (space_id = ? OR worktree_id IN (
           SELECT id FROM studio_workspace_worktrees
           WHERE space_id = ? AND removed_at IS NULL
         ))
           AND state IN ('starting', 'running', 'idle', 'stopping')`,
      )
      .all(spaceId, spaceId) as unknown as SessionRow[]
  }

  private async findActiveWorktreeByPath(
    spaceId: string | null,
    candidate: string,
  ): Promise<WorktreeRow | null> {
    const canonical = canonicalizeLenient(candidate)
    const rows = (
      spaceId
        ? (this.db
            .prepare(
              'SELECT * FROM studio_workspace_worktrees WHERE space_id = ? AND removed_at IS NULL',
            )
            .all(spaceId) as unknown as WorktreeRow[])
        : (this.db
            .prepare('SELECT * FROM studio_workspace_worktrees WHERE removed_at IS NULL')
            .all() as unknown as WorktreeRow[])
    )
    let best: WorktreeRow | null = null
    let bestLength = -1
    for (const row of rows) {
      const rowPath = canonicalizeLenient(row.path)
      if (!isInside(rowPath, canonical)) continue
      if (rowPath.length > bestLength) {
        best = row
        bestLength = rowPath.length
      }
    }
    return best
  }

  private async readGitBranch(cwd: string): Promise<string | null> {
    try {
      const result = await runCommandCapture(
        'git',
        ['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
        { timeoutMs: 2_000, maxOutputBytes: 4 * 1024, env: WORKTREE_GIT_ENV },
      )
      if (result.exitCode === 0 && result.stdout.trim()) return result.stdout.trim()
      return null
    } catch {
      return null
    }
  }

  private insertWorktreeRow(input: {
    id: string
    spaceId: string
    projectId: string
    path: string
    branch: string
    baseCommit: string | null
    kind: 'member' | 'agent'
    ownerSessionId: string | null
    parentWorktreeId: string | null
    displayName: string | null
    labelsJson: string
    comment: string
    createdAt: string
  }): void {
    const existing = this.db
      .prepare('SELECT id FROM studio_workspace_worktrees WHERE path = ? AND removed_at IS NULL')
      .all(input.path) as Array<{ id: string }>
    if (existing.length > 0) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '工作树路径已被其他活跃工作树占用。',
        'The worktree path is already occupied by another active worktree.',
        { path: input.path },
      )
    }
    try {
      this.db
        .prepare(
          `INSERT INTO studio_workspace_worktrees(
             id, space_id, project_id, path, branch, base_commit, kind,
             owner_session_id, parent_worktree_id, display_name, labels_json,
             comment, created_at, removed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          input.id,
          input.spaceId,
          input.projectId,
          input.path,
          input.branch,
          input.baseCommit,
          input.kind,
          input.ownerSessionId,
          input.parentWorktreeId,
          input.displayName,
          input.labelsJson,
          input.comment,
          input.createdAt,
        )
    } catch (error) {
      throw mapUniqueConflict(error, { path: input.path, workspaceId: input.spaceId })
    }
  }

  private async cleanupCreatedWorktrees(
    created: Array<{ projectPath: string; worktreePath: string; branch: string }>,
  ): Promise<void> {
    for (const entry of created) {
      await removeControlledWorktree({
        projectPath: entry.projectPath,
        worktreePath: entry.worktreePath,
        branch: entry.branch,
        force: true,
        deleteBranch: true,
      }).catch(() => undefined)
    }
  }

  private ensureLegacyUpgradeMembers(workspaceId: string, now: string): void {
    const members = this.db
      .prepare('SELECT project_id FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC')
      .all(workspaceId) as Array<{ project_id: string }>
    const existing = this.db
      .prepare(
        `SELECT * FROM studio_workspace_worktrees
         WHERE space_id = ? AND kind = 'member' AND removed_at IS NULL`,
      )
      .all(workspaceId) as unknown as WorktreeRow[]
    for (const member of members) {
      if (existing.some((wt) => wt.project_id === member.project_id)) continue
      const legacy = this.db
        .prepare(
          'SELECT * FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?',
        )
        .get(workspaceId, member.project_id) as
        | {
            worktree_path: string
            branch: string
            base_commit: string
            created_at: string
          }
        | undefined
      if (legacy) {
        const legacyId = `legacy:${workspaceId}:${member.project_id}`
        const existingLegacy = this.db
          .prepare('SELECT id FROM studio_workspace_worktrees WHERE id = ?')
          .get(legacyId) as { id: string } | undefined
        if (existingLegacy) {
          this.db
            .prepare(
              'UPDATE studio_workspace_worktrees SET removed_at = NULL WHERE id = ?',
            )
            .run(legacyId)
        } else {
          this.insertWorktreeRow({
            id: legacyId,
            spaceId: workspaceId,
            projectId: member.project_id,
            path: legacy.worktree_path,
            branch: legacy.branch,
            baseCommit: legacy.base_commit,
            kind: 'member',
            ownerSessionId: null,
            parentWorktreeId: null,
            displayName: null,
            labelsJson: '[]',
            comment: '',
            createdAt: legacy.created_at || now,
          })
        }
        continue
      }
      const project = this.db
        .prepare('SELECT id, code, name, path, branch, worktree_root, last_commit FROM projects WHERE id = ?')
        .get(member.project_id) as ProjectRow | undefined
      if (!project) continue
      this.insertWorktreeRow({
        id: makeId('WT'),
        spaceId: workspaceId,
        projectId: project.id,
        path: canonicalizeLenient(project.path),
        branch: project.branch || 'main',
        baseCommit: project.last_commit ?? null,
        kind: 'member',
        ownerSessionId: null,
        parentWorktreeId: null,
        displayName: null,
        labelsJson: '[]',
        comment: '',
        createdAt: now,
      })
    }
  }

  private reconcileWorktreeOwners(spaceId?: string): void {
    try {
      const spaceClause = spaceId ? 'AND w.space_id = ?' : ''
      const params = spaceId ? [spaceId] : []
      this.db
        .prepare(
          `UPDATE studio_workspace_worktrees AS w
           SET owner_session_id = (
             SELECT s.id FROM studio_agent_sessions s
             WHERE s.worktree_id = w.id
             ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 1
           )
           WHERE w.kind = 'agent'
             AND w.removed_at IS NULL
             AND w.owner_session_id IS NULL
             ${spaceClause}
             AND EXISTS (
               SELECT 1 FROM studio_agent_sessions s WHERE s.worktree_id = w.id
             )`,
        )
        .run(...params)
    } catch {
      // Ownership reconciliation is best-effort; the FK still protects integrity.
    }
  }

  private async isPathDirty(worktreePath: string): Promise<boolean | null> {
    const stat = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
    if (!stat) return false
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null
    try {
      const result = await runCommandCapture(
        'git',
        ['-C', worktreePath, 'status', '--porcelain=v1', '-z'],
        {
          timeoutMs: 5_000,
          maxOutputBytes: 256 * 1024,
          env: WORKTREE_GIT_ENV,
        },
      )
      if (result.timedOut || result.exitCode !== 0) return null
      return result.stdout.length > 0
    } catch {
      return null
    }
  }

  private isPathDirtySync(worktreePath: string): boolean | null {
    try {
      const stat = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
      if (!stat) return false
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null
      if (!fs.existsSync(path.join(worktreePath, '.git'))) return null
      const result = spawnSync('git', ['-C', worktreePath, 'status', '--porcelain=v1', '-z'], {
        timeout: 2_000,
        windowsHide: true,
        encoding: 'utf8',
        env: WORKTREE_GIT_ENV,
      })
      if (result.error || result.status !== 0) return null
      return (result.stdout ?? '').length > 0
    } catch {
      return null
    }
  }

  private emitWorkspaceUpdated(
    workspaceId: string,
    action: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.deps.events.emit(
      'studio.workspace.updated',
      { workspaceId, action, ...extra },
      { workspaceId },
    )
  }
}
