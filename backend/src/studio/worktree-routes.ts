/**
 * Studio local Git worktree management API.
 *
 * Routes are intentionally human/UI-scoped under a project:
 *   GET    /studio/projects/:projectId/worktrees
 *   POST   /studio/projects/:projectId/worktrees        (+ Idempotency-Key, operator)
 *   POST   /studio/projects/:projectId/worktrees/:id/conversations (+ Idempotency-Key, operator)
 *   DELETE /studio/projects/:projectId/worktrees/:id    (+ Idempotency-Key, operator)
 *
 * All Git invocations use argument arrays with shell disabled. Worktree
 * creation/deletion is restricted to linked worktrees inside the project's
 * allowed worktree root and never deletes branches.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { ApiError, notFound } from '../errors.js'
import { sanitizeBranchToken, WorktreeManager } from '../git.js'
import { runCommandCapture } from '../process.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { validateAndCreateWorktreeRoot } from '../safety.js'
import { canonicalizeExisting, isInside, makeId } from '../util.js'
import { checkWorkspaceLocation, conversationProject } from './conversation-worktree.js'
import { canonicalizeLenient, normalizeComparable, sameWorktreePath, worktreeIdForPath } from './worktree-path.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import { StudioLockService } from './locks.js'
import { STUDIO_SESSION_PERMISSION_MODES } from './session-permission.js'

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

const ACTIVE_RUN_STATES = new Set(['queued', 'running', 'starting', 'waiting', 'blocked', 'retrying'])
const MAX_WORKTREE_NAME = 48
const MAX_BRANCH_LENGTH = 120
const MAX_BASE_LENGTH = 128

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string
  writer_lock: string | null
  worktree_root: string | null
}

export interface GitWorktreeEntry {
  /** Path as reported by `git worktree list --porcelain`. */
  path: string
  /** Canonical realpath when the directory exists, otherwise the resolved path. */
  realPath: string
  head: string | null
  branch: string | null
  bare: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
  isMain: boolean
  exists: boolean
}

export interface StudioWorktreeItem {
  id: string
  path: string
  branch: string | null
  head: string | null
  isMain: boolean
  managed: boolean
  exists: boolean
  dirty: boolean
  clean: boolean
  detached: boolean
  bare: boolean
  locked: boolean
  prunable: boolean
  inUse: boolean
  activeRuns: number
  activeAttempts: number
  activeTerminals: number
  conversationIds: string[]
  linkedConversationId?: string
  canStartConversation: boolean
  canDelete: boolean
  requiresForce: boolean
  deleteBlockedReason: string | null
}

interface WorktreeUsage {
  owner: 'workspace' | 'fork' | 'conversation' | null
  activeRunIds: string[]
  activeAttemptIds: string[]
  activeTerminalIds: string[]
  conversationIds: string[]
}

interface UsageSnapshot {
  owners: Map<string, 'workspace' | 'fork'>
  conversations: Map<string, string[]>
  runs: Array<{ id: string; state: string; worktree: string; conversationId: string | null }>
  attempts: Array<{
    id: string
    worktree: string
    runWorktree: string
    conversationId: string | null
  }>
  terminals: Array<{ id: string; worktreeId: string | null }>
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function versionConflict(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(409, 'VERSION_CONFLICT', message, messageEn, details)
}

function pathNotAllowed(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(403, 'PATH_NOT_ALLOWED', message, messageEn, details)
}

function conflictError(
  code: 'RESOURCE_IN_USE' | 'INVALID_STATE_TRANSITION' | 'ACTION_NOT_READY' | 'WRITER_LOCK_CONFLICT',
  message: string,
  messageEn: string,
  details?: unknown,
): ApiError {
  return new ApiError(409, code, message, messageEn, details)
}

export { sameWorktreePath, worktreeIdForPath } from './worktree-path.js'

function existingPath(value: string): { exists: boolean; realPath: string; isSymlink: boolean } {
  const resolved = path.resolve(value)
  try {
    const stat = fs.lstatSync(resolved)
    if (stat.isSymbolicLink()) {
      return { exists: false, realPath: canonicalizeLenient(resolved), isSymlink: true }
    }
    const real = fs.realpathSync.native(resolved)
    return { exists: stat.isDirectory(), realPath: real, isSymlink: false }
  } catch {
    return { exists: false, realPath: resolved, isSymlink: false }
  }
}

async function gitCapture(
  cwd: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<Awaited<ReturnType<typeof runCommandCapture>>> {
  return runCommandCapture('git', ['-C', cwd, ...args], {
    timeoutMs,
    maxOutputBytes: 4 * 1024 * 1024,
    env: GIT_ENV,
  })
}

function parseWorktreeListPorcelain(stdout: string, projectRoot: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = []
  let current: {
    path?: string
    head?: string | null
    branch?: string | null
    bare?: boolean
    detached?: boolean
    locked?: boolean
    prunable?: boolean
  } | null = null
  const flush = () => {
    if (current?.path) {
      const rawPath = current.path
      const status = existingPath(rawPath)
      const rawComparable = normalizeComparable(rawPath)
      const canonicalComparable = normalizeComparable(status.realPath)
      const projectComparable = normalizeComparable(projectRoot)
      const isMain = canonicalComparable === projectComparable || rawComparable === projectComparable
      entries.push({
        path: rawPath,
        realPath: status.realPath,
        head: current.head ?? null,
        branch: current.branch ?? null,
        bare: Boolean(current.bare),
        detached: Boolean(current.detached),
        locked: Boolean(current.locked),
        prunable: Boolean(current.prunable),
        isMain,
        exists: status.exists && !status.isSymlink && !current.bare,
      })
    }
    current = null
  }
  for (const rawLine of stdout.replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine.trim()) {
      flush()
      continue
    }
    if (!current) current = {}
    const space = rawLine.indexOf(' ')
    const key = space >= 0 ? rawLine.slice(0, space) : rawLine
    const value = space >= 0 ? rawLine.slice(space + 1).trim() : ''
    switch (key) {
      case 'worktree':
        current.path = value
        break
      case 'HEAD':
        current.head = value
        break
      case 'branch':
        current.branch = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value
        break
      case 'bare':
        current.bare = true
        break
      case 'detached':
        current.detached = true
        break
      case 'locked':
        current.locked = true
        break
      case 'prunable':
        current.prunable = true
        break
      default:
        break
    }
  }
  flush()
  // Git lists the repository's primary checkout first. If another checkout was
  // registered as this project, only the registered directory owns the main ID.
  if (entries[0] && !entries[0].isMain) entries.shift()
  return entries
}

/**
 * Read the real `git worktree list --porcelain` for a repository root. Used by
 * both the HTTP API and the terminal runtime's controlled worktree lookup.
 */
export async function readGitWorktreeList(projectRoot: string): Promise<GitWorktreeEntry[]> {
  const result = await gitCapture(projectRoot, ['worktree', 'list', '--porcelain'], 20_000)
  if (result.exitCode !== 0) {
    throw conflictError(
      'INVALID_STATE_TRANSITION',
      '无法读取 Git 工作树列表。',
      'Unable to read the Git worktree list.',
      {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        stderr: result.stderr.trim().slice(0, 1000),
      },
    )
  }
  return parseWorktreeListPorcelain(result.stdout, projectRoot)
}

function readEnv(services: RelayServices): { worktreesRoot: string; allowedWorktreeRoots: string[] } {
  const raw = (services as { env?: Partial<RuntimeEnvironment> }).env
  const worktreesRoot = path.resolve(raw?.worktreesRoot ?? path.join(process.cwd(), '.relay-worktrees'))
  const configured = (raw?.allowedWorktreeRoots ?? []).map((entry) => path.resolve(entry))
  const allowedWorktreeRoots = configured.length > 0 ? configured : [worktreesRoot]
  if (!allowedWorktreeRoots.some((entry) => sameWorktreePath(entry, worktreesRoot))) {
    allowedWorktreeRoots.push(worktreesRoot)
  }
  return { worktreesRoot, allowedWorktreeRoots }
}

function resolveProject(db: RelayDatabase, projectId: string): { project: ProjectRow; projectRoot: string } {
  const project = db
    .prepare('SELECT id, code, name, path, branch, writer_lock, worktree_root FROM projects WHERE id = ?')
    .get(projectId) as unknown as ProjectRow | undefined
  if (!project) throw notFound('项目', projectId)
  let projectRoot: string
  try {
    projectRoot = fs.realpathSync.native(path.resolve(project.path))
    if (!fs.statSync(projectRoot).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new ApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `项目 ${project.code} 的本地路径不存在或不可用。`,
      `The local path for project ${project.code} is missing or unavailable.`,
      { projectId: project.id },
    )
  }
  return { project, projectRoot }
}

function projectWorktreeRoot(project: ProjectRow, env: { worktreesRoot: string }): string {
  const raw = project.worktree_root?.trim()
  return path.resolve(raw || env.worktreesRoot)
}

function assertConversationMember(
  db: RelayDatabase,
  conversationId: string,
  projectId: string,
): void {
  requireStudioConversationRow(db, conversationId)
  const member = db
    .prepare('SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?')
    .get(conversationId, projectId) as { ok: number } | undefined
  if (!member) {
    throw new ApiError(
      422,
      'TARGET_SCOPE_MISMATCH',
      `项目 ${projectId} 不在会话 ${conversationId} 的范围内。`,
      `Project ${projectId} is outside conversation ${conversationId}.`,
      { conversationId, projectId },
    )
  }
}

function validateWorktreeName(raw: string): string {
  const value = raw.trim()
  const valid =
    value.length >= 1 &&
    value.length <= MAX_WORKTREE_NAME &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.')
  if (!valid) {
    throw validationError(
      `name 必须是 1–${MAX_WORKTREE_NAME} 个字符的字母、数字、点、下划线或连字符，且不能以符号开头或包含 ..。`,
      `name must be 1–${MAX_WORKTREE_NAME} characters of letters, digits, dot, underscore or hyphen, and must not start with punctuation or contain ...`,
      { field: 'name', value },
    )
  }
  return value
}

function validateBranchName(raw: string): string {
  const value = raw.trim()
  const segments = value.split('/')
  const valid =
    value.length >= 1 &&
    value.length <= MAX_BRANCH_LENGTH &&
    /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.includes('@{') &&
    !value.endsWith('.lock') &&
    !value.endsWith('.') &&
    !value.endsWith('/') &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('.') &&
        !segment.endsWith('.') &&
        !segment.endsWith('.lock'),
    ) &&
    value !== '@'
  if (!valid) {
    throw validationError(
      'branch 不是安全的 Git 分支名称。',
      'branch is not a safe Git branch name.',
      { field: 'branch', value },
    )
  }
  return value
}

function validateBaseRef(raw: string): string {
  const value = raw.trim()
  const valid =
    value.length >= 1 &&
    value.length <= MAX_BASE_LENGTH &&
    /^[A-Za-z0-9._/~^@{}-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.endsWith('/') &&
    !value.endsWith('.')
  if (!valid) {
    throw validationError('base 不是安全的 Git 引用。', 'base is not a safe Git ref.', {
      field: 'base',
      value,
    })
  }
  return value
}

function deriveBranchFromName(name: string): string {
  return validateBranchName(`wt/${name.toLowerCase()}`)
}

function assertNoUnsafeExistingComponents(root: string, target: string): void {
  const rootReal = canonicalizeExisting(root)
  if (!isInside(rootReal, target) || sameWorktreePath(rootReal, target)) {
    throw pathNotAllowed('目标工作树路径越出了 worktree_root。', 'The target worktree path escapes worktree_root.', {
      root: rootReal,
      target,
    })
  }
  const relative = path.relative(rootReal, target)
  const segments = relative.split(path.sep).filter(Boolean)
  let cursor = rootReal
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isSymbolicLink()) {
      throw pathNotAllowed(
        '工作树路径包含符号链接，拒绝创建。',
        'The worktree target path contains a symbolic link; refusing to create.',
        { path: cursor },
      )
    }
    if (!stat.isDirectory()) {
      throw conflictError(
        'RESOURCE_IN_USE',
        '工作树目标路径已存在且不是目录。',
        'The worktree target path exists and is not a directory.',
        { path: cursor },
      )
    }
  }
  throw conflictError(
    'RESOURCE_IN_USE',
    '工作树目标路径已存在，不会覆盖已有路径。',
    'The worktree target path already exists; refusing to overwrite it.',
    { path: target },
  )
}

function tableExists(db: RelayDatabase, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined
  return Boolean(row)
}

function loadUsageSnapshot(db: RelayDatabase, projectId: string): UsageSnapshot {
  const runs: UsageSnapshot['runs'] = []
  const attempts: UsageSnapshot['attempts'] = []
  const terminals: UsageSnapshot['terminals'] = []
  try {
    const rows = db
      .prepare(
        `SELECT id, state, worktree, work_conversation_id AS conversationId
         FROM runs WHERE project_id = ?`,
      )
      .all(projectId) as unknown as UsageSnapshot['runs']
    for (const row of rows) runs.push(row)
  } catch {
    // Optional columns/tables may be absent in isolated tests.
  }
  try {
    if (tableExists(db, 'run_attempts')) {
      const rows = db
        .prepare(
          `SELECT a.id AS id, a.worktree AS worktree,
                  COALESCE(r.worktree, '') AS runWorktree,
                  a.work_conversation_id AS conversationId
           FROM run_attempts a LEFT JOIN runs r ON r.id = a.run_id
           WHERE a.project_id = ? AND a.outcome = 'pending'`,
        )
        .all(projectId) as unknown as UsageSnapshot['attempts']
      for (const row of rows) attempts.push(row)
    }
  } catch {
    // run_attempts is optional for this route module.
  }
  try {
    if (tableExists(db, 'studio_terminals')) {
      const rows = db
        .prepare("SELECT id, scope_json FROM studio_terminals WHERE state IN ('starting','running','exiting')")
        .all() as unknown as Array<{ id: string; scope_json: string }>
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.scope_json) as { projectId?: unknown; worktreeId?: unknown }
          if (parsed.projectId !== projectId) continue
          terminals.push({
            id: row.id,
            worktreeId: typeof parsed.worktreeId === 'string' ? parsed.worktreeId : null,
          })
        } catch {
          // Ignore malformed historical scopes.
        }
      }
    }
  } catch {
    // studio_terminals is optional for this route module.
  }
  const owners: UsageSnapshot['owners'] = new Map()
  // These checkouts have lifecycle records outside Git. Deleting one through
  // the generic worktree menu would strand the owning space or conversation.
  if (tableExists(db, 'studio_space_worktrees')) {
    const rows = db.prepare(
      'SELECT worktree_path AS path FROM studio_space_worktrees WHERE project_id = ?',
    ).all(projectId) as Array<{ path: string }>
    for (const row of rows) owners.set(worktreeIdForPath(row.path), 'workspace')
  }
  if (tableExists(db, 'studio_workspace_worktrees')) {
    const rows = db.prepare(
      'SELECT path FROM studio_workspace_worktrees WHERE project_id = ? AND removed_at IS NULL',
    ).all(projectId) as Array<{ path: string }>
    for (const row of rows) owners.set(worktreeIdForPath(row.path), 'workspace')
  }
  if (tableExists(db, 'studio_forks')) {
    const rows = db.prepare(
      `SELECT json_extract(w.value, '$.worktreePath') AS path FROM studio_forks f,
       json_each(CASE WHEN json_valid(f.worktrees_json) THEN f.worktrees_json ELSE '[]' END) w
       WHERE w.type = 'object' AND json_extract(w.value, '$.projectId') = ?`,
    ).all(projectId) as Array<{ path: string | null }>
    for (const row of rows) if (typeof row.path === 'string' && row.path) owners.set(worktreeIdForPath(row.path), 'fork')
  }
  const conversations: UsageSnapshot['conversations'] = new Map()
  if (tableExists(db, 'studio_conversation_worktrees')) {
    const rows = db.prepare(
      `SELECT w.worktree_path, w.conversation_id FROM studio_conversation_worktrees w
       JOIN work_conversations c ON c.id = w.conversation_id
       WHERE w.project_id = ? AND c.state NOT IN ('archived', 'canceled') ORDER BY c.updated_at DESC, c.id`,
    ).all(projectId) as Array<{ worktree_path: string; conversation_id: string }>
    for (const row of rows) {
      const id = worktreeIdForPath(row.worktree_path)
      const ids = conversations.get(id) ?? []
      ids.push(row.conversation_id)
      conversations.set(id, ids)
    }
  }
  return { runs, attempts, terminals, owners, conversations }
}

function usageForWorktree(
  snapshot: UsageSnapshot,
  worktreePath: string,
  worktreeId: string,
  isMain: boolean,
): WorktreeUsage {
  const matchesPath = (candidate: string): boolean => {
    if (!candidate) return false
    return sameWorktreePath(canonicalizeLenient(candidate), canonicalizeLenient(worktreePath))
  }
  const activeRunIds: string[] = []
  const activeAttemptIds: string[] = []
  const activeTerminalIds: string[] = []
  const linked = snapshot.conversations.get(worktreeId)
  const conversationIds = new Set(linked)
  for (const run of snapshot.runs) {
    if (!matchesPath(run.worktree)) continue
    if (run.conversationId) conversationIds.add(run.conversationId)
    if (ACTIVE_RUN_STATES.has(run.state)) activeRunIds.push(run.id)
  }
  for (const attempt of snapshot.attempts) {
    if (!matchesPath(attempt.worktree) && !matchesPath(attempt.runWorktree)) continue
    if (attempt.conversationId) conversationIds.add(attempt.conversationId)
    activeAttemptIds.push(attempt.id)
  }
  for (const terminal of snapshot.terminals) {
    if (!isMain && terminal.worktreeId === worktreeId) activeTerminalIds.push(terminal.id)
  }
  return {
    owner: snapshot.owners.get(worktreeId) ?? (linked ? 'conversation' : null),
    activeRunIds,
    activeAttemptIds,
    activeTerminalIds,
    conversationIds: [...conversationIds].slice(0, 10),
  }
}

function isInsideAnyRoot(realPath: string, roots: string[]): boolean {
  return roots.some((root) => {
    const rootReal = canonicalizeLenient(root)
    return isInside(rootReal, realPath) && !sameWorktreePath(rootReal, realPath)
  })
}

function isManagedWorktree(
  entry: GitWorktreeEntry,
  projectRoot: string,
  rootValue: string,
  envAllowedRoots: string[],
): boolean {
  if (entry.isMain || entry.bare || !entry.exists) return false
  const real = entry.realPath
  const rootReal = canonicalizeLenient(rootValue)
  if (!isInside(rootReal, real) || sameWorktreePath(rootReal, real)) return false
  if (isInside(projectRoot, real) || sameWorktreePath(projectRoot, real)) return false
  if (!isInsideAnyRoot(real, envAllowedRoots)) return false
  try {
    const gitMarker = path.join(real, '.git')
    if (!fs.existsSync(gitMarker)) return false
    const direct = fs.lstatSync(path.resolve(entry.path))
    if (direct.isSymbolicLink() || !direct.isDirectory()) return false
  } catch {
    return false
  }
  return true
}

async function inspectDirty(worktreePath: string): Promise<{ dirty: boolean; count: number }> {
  const result = await gitCapture(
    worktreePath,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    15_000,
  )
  if (result.exitCode !== 0) return { dirty: false, count: 0 }
  const output = result.stdout
  if (!output) return { dirty: false, count: 0 }
  const entries = output.split('\0').filter(Boolean)
  return { dirty: entries.length > 0, count: entries.length }
}

export interface WorktreeListResult {
  conversationWorktreeId?: string
  conversationLocationId?: string
  projectId: string
  projectRoot: string
  worktreeRoot: string
  items: StudioWorktreeItem[]
}

const createWorktreeSchema = z
  .object({
    name: z.string().max(200).optional(),
    branch: z.string().max(200).optional(),
    base: z.string().max(200).optional(),
    conversationId: z.string().trim().min(1).max(128).optional(),
    expectedLocationId: z.string().trim().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict()

const startConversationSchema = z.object({
  expectedHead: z.string().trim().min(1).max(128),
  expectedBranch: z.string().trim().min(1).max(255),
  initialPermission: z.enum(STUDIO_SESSION_PERMISSION_MODES).optional(),
}).strict()

const deleteWorktreeSchema = z
  .object({
    expectedHead: z.string().trim().min(1).max(128),
    confirm: z.boolean(),
    force: z.boolean().optional(),
  })
  .strict()

const listWorktreeQuerySchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

export class StudioWorktreeService {
  private readonly locks: StudioLockService
  private readonly studio: RelayServices['studio']
  private readonly queues = new Map<string, Promise<void>>()
  private readonly env: { worktreesRoot: string; allowedWorktreeRoots: string[] }

  constructor(private readonly db: RelayDatabase, services: RelayServices) {
    this.locks = new StudioLockService(db)
    this.studio = services.studio
    this.env = readEnv(services)
  }

  private async runExclusive<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous.catch(() => undefined).then(() => gate)
    this.queues.set(projectId, chained)
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (this.queues.get(projectId) === chained) this.queues.delete(projectId)
    }
  }

  private async describeItems(
    project: ProjectRow,
    projectRoot: string,
    entries: GitWorktreeEntry[],
  ): Promise<{ rootValue: string; rootReal: string; items: StudioWorktreeItem[] }> {
    const rootValue = projectWorktreeRoot(project, this.env)
    const rootReal = canonicalizeLenient(rootValue)
    const snapshot = loadUsageSnapshot(this.db, project.id)
    const items: StudioWorktreeItem[] = []
    for (const entry of entries) {
      const isMain = entry.isMain
      const id = isMain ? 'main' : worktreeIdForPath(entry.realPath)
      const managed = isManagedWorktree(entry, projectRoot, rootValue, this.env.allowedWorktreeRoots)
      const dirtyInfo = entry.exists && !entry.bare ? await inspectDirty(entry.realPath) : { dirty: false, count: 0 }
      const usage = usageForWorktree(snapshot, entry.realPath, id, isMain)
      const inUse =
        usage.owner !== null ||
        usage.activeRunIds.length > 0 ||
        usage.activeAttemptIds.length > 0 ||
        usage.activeTerminalIds.length > 0
      const available =
        !isMain &&
        managed &&
        entry.exists &&
        !entry.bare &&
        !entry.prunable &&
        !entry.locked &&
        !inUse
      let deleteBlockedReason: string | null = null
      if (isMain) deleteBlockedReason = '主工作区不能删除。'
      else if (!managed) deleteBlockedReason = '该工作树不受项目 worktree_root 管理，拒绝删除。'
      else if (!entry.exists) deleteBlockedReason = '工作树目录不存在或不是真实目录。'
      else if (entry.prunable) deleteBlockedReason = '工作树记录已失效，可通过 git worktree prune 清理。'
      else if (entry.locked) deleteBlockedReason = '工作树已被 Git 锁定，拒绝删除。'
      else if (usage.owner === 'workspace') deleteBlockedReason = '工作树属于工作区或协作空间，请在所属空间中管理。'
      else if (usage.owner === 'fork') deleteBlockedReason = '工作树属于派生会话，需保留会话的独立目录。'
      else if (usage.owner === 'conversation') deleteBlockedReason = '该工作树已关联会话。请先归档或取消会话。'
      else if (inUse) deleteBlockedReason = '有活动运行、尝试或终端正在使用该工作树，拒绝删除。'
      items.push({
        id,
        path: entry.realPath,
        branch: entry.branch,
        head: entry.head,
        isMain,
        managed,
        exists: entry.exists,
        dirty: dirtyInfo.dirty,
        clean: !dirtyInfo.dirty,
        detached: entry.detached,
        bare: entry.bare,
        locked: entry.locked,
        prunable: entry.prunable,
        inUse,
        activeRuns: usage.activeRunIds.length,
        activeAttempts: usage.activeAttemptIds.length,
        activeTerminals: usage.activeTerminalIds.length,
        conversationIds: usage.conversationIds,
        linkedConversationId: snapshot.conversations.get(id)?.[0],
        canStartConversation: available && !entry.detached && !!entry.branch && !!entry.head,
        canDelete: available,
        requiresForce: dirtyInfo.dirty,
        deleteBlockedReason,
      })
    }
    items.sort((left, right) => {
      if (left.isMain !== right.isMain) return left.isMain ? -1 : 1
      return left.path.localeCompare(right.path)
    })
    return { rootValue, rootReal, items }
  }

  async list(projectId: string, conversationId?: string): Promise<WorktreeListResult> {
    const { project, projectRoot } = resolveProject(this.db, projectId)
    if (conversationId) assertConversationMember(this.db, conversationId, projectId)
    const entries = await readGitWorktreeList(projectRoot)
    const { rootReal, items } = await this.describeItems(project, projectRoot, entries)
    const checkout = conversationId ? conversationProject(this.db, conversationId, projectId) : null
    return {
      projectId: project.id,
      projectRoot,
      conversationWorktreeId: checkout?.worktreeId,
      conversationLocationId: checkout?.locationId,
      worktreeRoot: rootReal,
      items,
    }
  }

  async create(
    projectId: string,
    input: z.infer<typeof createWorktreeSchema>,
  ): Promise<{ created: true; worktree: StudioWorktreeItem }> {
    const { project, projectRoot } = resolveProject(this.db, projectId)
    const conversationId = input.conversationId?.trim() || undefined
    if (conversationId) assertConversationMember(this.db, conversationId, projectId)

    const rawName = input.name?.trim() ?? ''
    const name = rawName ? validateWorktreeName(rawName) : ''
    let branch = input.branch?.trim() ?? ''
    if (branch) branch = validateBranchName(branch)
    else if (name) branch = deriveBranchFromName(name)
    else {
      throw validationError(
        '创建本地工作树需要 branch 或 name。',
        'Creating a local worktree requires branch or name.',
        { field: 'branch' },
      )
    }
    const base = input.base?.trim() ? validateBaseRef(input.base) : 'HEAD'

    return this.runExclusive(project.id, async () => {
      const holderId = makeId('WT')
      this.locks.acquire({
        projectId: project.id,
        conversationId: conversationId ?? `studio-worktree:${project.id}`,
        holderKind: 'worktree-create',
        holderId,
      })
      let attemptedCreate = false
      let target: string | null = null
      const branchExistedBefore = false
      try {
        const root = validateAndCreateWorktreeRoot(
          projectWorktreeRoot(project, this.env),
          this.env.allowedWorktreeRoots,
          projectRoot,
        )
        const slugSource = name || branch.replace(/\//g, '-')
        const slug =
          sanitizeBranchToken(slugSource, 'wt', MAX_WORKTREE_NAME)
            .replace(/\.{2,}/g, '.')
            .replace(/^[.-]+|[.-]+$/g, '') || 'wt'
        const projectSegment = sanitizeBranchToken(project.code, 'project', 40)
        const runSegment = sanitizeBranchToken(slug, slug, 64)
        target = path.resolve(root, projectSegment, runSegment)
        if (
          !isInside(root, target) ||
          sameWorktreePath(root, target) ||
          isInside(projectRoot, target) ||
          sameWorktreePath(projectRoot, target)
        ) {
          throw pathNotAllowed('工作树路径不安全。', 'The worktree path is unsafe.', { target, root })
        }
        // Reject an existing path or symlink component before Git touches it.
        assertNoUnsafeExistingComponents(root, target)

        const branchCheck = await gitCapture(projectRoot, [
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${branch}`,
        ])
        if (branchCheck.exitCode === 0) {
          throw conflictError(
            'RESOURCE_IN_USE',
            `分支 ${branch} 已存在，不会覆盖已有分支。`,
            `Branch ${branch} already exists; refusing to overwrite it.`,
            { branch },
          )
        }
        const branchFormat = await gitCapture(projectRoot, ['check-ref-format', '--branch', branch])
        if (branchFormat.exitCode !== 0) {
          throw validationError('branch 不是有效的 Git 分支名称。', 'branch is not a valid Git branch name.', {
            field: 'branch',
            value: branch,
          })
        }
        const checkout = conversationId ? conversationProject(this.db, conversationId, projectId) : null
        if (checkout) checkWorkspaceLocation(checkout, input.expectedLocationId)
        const resolvedBase = await gitCapture(checkout?.path ?? projectRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${base}^{commit}`,
        ])
        const baseCommit = resolvedBase.stdout.trim()
        if (resolvedBase.exitCode !== 0 || !baseCommit) {
          throw validationError(`base ${base} 不存在或不是提交。`, `base ${base} does not exist or is not a commit.`, {
            field: 'base',
            value: base,
          })
        }

        const manager = new WorktreeManager(this.env.worktreesRoot, this.env.allowedWorktreeRoots)
        attemptedCreate = true
        const created = await manager.createOrReuseWorktree({
          runId: runSegment,
          projectId: project.id,
          projectCode: project.code,
          projectPath: projectRoot,
          projectWriterRoot: projectWorktreeRoot(project, this.env),
          branch,
          baseCommit,
        })
        if (!created.created) {
          throw conflictError(
            'RESOURCE_IN_USE',
            '工作树目标路径已存在，不会复用或覆盖已有路径。',
            'The worktree target path already exists; refusing to reuse or overwrite it.',
            { path: created.worktree, branch },
          )
        }
        const expectedReal = canonicalizeExisting(target)
        const createdReal = canonicalizeExisting(created.worktree)
        if (!sameWorktreePath(expectedReal, createdReal) || !isInside(root, createdReal)) {
          throw pathNotAllowed(
            '工作树创建后的 realpath 不在预期受控路径内。',
            'The created worktree realpath is outside the expected controlled path.',
            { expected: expectedReal, actual: createdReal, root },
          )
        }
        const status = await gitCapture(createdReal, [
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
        ])
        if (status.exitCode !== 0) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '工作树已创建但无法校验其 Git 状态，已回滚。',
            'The worktree was created but its Git status could not be verified; rolling back.',
            { stderr: status.stderr.trim().slice(0, 1000) },
          )
        }
        const entries = await readGitWorktreeList(projectRoot)
        const { items } = await this.describeItems(project, projectRoot, entries)
        const id = worktreeIdForPath(createdReal)
        const item = items.find((entry) => entry.id === id)
        if (!item || !item.managed) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '工作树创建后未出现在受控工作树列表中，已回滚。',
            'The worktree did not appear in the controlled worktree list after creation; rolling back.',
            { worktreeId: id, path: createdReal },
          )
        }
        return { created: true as const, worktree: item }
      } catch (error) {
        if (attemptedCreate && target && !branchExistedBefore) {
          await this.cleanupFailedCreate(projectRoot, target, branch)
        }
        throw error
      } finally {
        this.locks.release(project.id, holderId)
      }
    })
  }

  private async cleanupFailedCreate(projectRoot: string, target: string, branch: string): Promise<void> {
    let hadCreatedWorktree = false
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (stat && stat.isDirectory() && !stat.isSymbolicLink()) {
        hadCreatedWorktree = true
        await gitCapture(projectRoot, ['worktree', 'remove', '--force', '--', target], 30_000).catch(
          () => undefined,
        )
        await gitCapture(projectRoot, ['worktree', 'prune'], 15_000).catch(() => undefined)
        const after = fs.lstatSync(target, { throwIfNoEntry: false })
        if (after && after.isDirectory() && !after.isSymbolicLink()) {
          fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
      }
    } catch {
      // Best-effort cleanup after a failed creation.
    }
    if (!hadCreatedWorktree) return
    try {
      const branchCheck = await gitCapture(projectRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
      ])
      if (branchCheck.exitCode === 0) {
        await gitCapture(projectRoot, ['branch', '-D', '--', branch], 15_000).catch(() => undefined)
      }
    } catch {
      // Branch cleanup is best effort; the original error is returned.
    }
  }

  async startConversation(projectId: string, id: string, input: z.infer<typeof startConversationSchema>) {
    return this.runExclusive(projectId, async () => {
      const { project, projectRoot } = resolveProject(this.db, projectId)
      const holderId = makeId('WT')
      this.locks.acquire({ projectId, conversationId: 'studio-worktree:' + projectId, holderKind: 'worktree-start', holderId })
      try {
        const entries = await readGitWorktreeList(projectRoot)
        const entry = entries.find((item) => !item.isMain && worktreeIdForPath(item.realPath) === id)
        if (!entry) throw notFound('独立工作树', id)
        const { items } = await this.describeItems(project, projectRoot, [entry])
        const checkout = items[0]!
        if (!checkout.canStartConversation || !checkout.branch || !checkout.head) {
          throw conflictError(checkout.inUse ? 'RESOURCE_IN_USE' : 'INVALID_STATE_TRANSITION',
            '请选择空闲、受控且已检出分支的本地工作树。',
            'Select an available managed worktree with a checked-out branch.',
            { worktreeId: id, conversationId: checkout.linkedConversationId })
        }
        if (checkout.head !== input.expectedHead || checkout.branch !== input.expectedBranch) {
          throw versionConflict('工作树的分支或提交已变化，请刷新后确认。', 'The worktree branch or HEAD changed.',
            { worktreeId: id, branch: checkout.branch, head: checkout.head })
        }
        return await this.studio.createConversation({
          title: `${project.code} · ${checkout.branch}`,
          projectIds: [projectId],
          initialPermission: input.initialPermission,
        }, { projectId, path: checkout.path, branch: checkout.branch, head: checkout.head })
      } finally {
        this.locks.release(projectId, holderId)
      }
    })
  }

  async remove(
    projectId: string,
    worktreeId: string,
    input: z.infer<typeof deleteWorktreeSchema>,
  ): Promise<{
    removed: true
    id: string
    path: string
    branch: string | null
    head: string | null
    branchRetained: boolean
  }> {
    if (input.confirm !== true) {
      throw validationError(
        '删除本地工作树需要显式确认（confirm: true）。工作树内未提交的改动可能永久丢失，本接口不会自动强制删除。',
        'Deleting a local worktree requires explicit confirmation (confirm: true). Uncommitted changes in the worktree may be lost forever; this endpoint never force-deletes automatically.',
        { field: 'confirm', risk: 'uncommitted_changes_lost' },
      )
    }
    const { project, projectRoot } = resolveProject(this.db, projectId)

    return this.runExclusive(project.id, async () => {
      const holderId = makeId('WT')
      this.locks.acquire({
        projectId: project.id,
        conversationId: `studio-worktree:${project.id}`,
        holderKind: 'worktree-delete',
        holderId,
      })
      try {
        const entries = await readGitWorktreeList(projectRoot)
        const rootValue = projectWorktreeRoot(project, this.env)
        const rootReal = canonicalizeLenient(rootValue)
        if (worktreeId === 'main') {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '主工作区不能通过该接口删除。',
            'The main worktree cannot be removed through this endpoint.',
            { worktreeId, reason: 'main_worktree' },
          )
        }
        const entry = entries.find(
          (candidate) => !candidate.isMain && worktreeIdForPath(candidate.realPath) === worktreeId,
        )
        if (!entry) throw notFound('工作树', worktreeId)
        if (entry.isMain) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '主工作区不能通过该接口删除。',
            'The main worktree cannot be removed through this endpoint.',
            { worktreeId, reason: 'main_worktree' },
          )
        }
        if (!isManagedWorktree(entry, projectRoot, rootValue, this.env.allowedWorktreeRoots)) {
          throw pathNotAllowed(
            '只能删除位于项目 worktree_root 内且受控的 linked 工作树。',
            'Only managed linked worktrees inside the project worktree_root can be removed.',
            { worktreeId, path: entry.path },
          )
        }
        if (!entry.exists) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '工作树目录不存在或不是真实目录。',
            'The worktree directory is missing or is not a real directory.',
            { worktreeId, path: entry.path },
          )
        }
        if (entry.locked) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            '工作树已被 Git 锁定，拒绝删除。',
            'The worktree is locked by Git; refusing to remove it.',
            { worktreeId, path: entry.realPath },
          )
        }
        const currentHead = entry.head ?? ''
        if (currentHead !== input.expectedHead) {
          throw versionConflict(
            '工作树 HEAD 已变化，请重新读取工作树列表。',
            'The worktree HEAD changed; reload the worktree list.',
            {
              worktreeId,
              expectedHead: input.expectedHead,
              currentHead: entry.head,
            },
          )
        }
        const target = entry.realPath
        if (!isInside(rootReal, target) || sameWorktreePath(rootReal, target)) {
          throw pathNotAllowed('工作树路径越出了允许的 worktree_root。', 'The worktree path escapes the allowed worktree_root.', {
            worktreeId,
            path: target,
            root: rootReal,
          })
        }
        const snapshot = loadUsageSnapshot(this.db, project.id)
        const usage = usageForWorktree(snapshot, target, worktreeId, false)
        if (usage.owner) {
          throw conflictError(
            'RESOURCE_IN_USE',
            '该工作树已关联工作区、协作空间或会话，请在所属位置管理。',
            'This worktree is owned by a workspace, space or conversation.',
            { worktreeId, owner: usage.owner },
          )
        }
        if (
          usage.activeRunIds.length > 0 ||
          usage.activeAttemptIds.length > 0 ||
          usage.activeTerminalIds.length > 0
        ) {
          throw conflictError(
            'RESOURCE_IN_USE',
            '该工作树仍有活动运行、尝试或终端在使用，拒绝删除。',
            'The worktree still has active runs, attempts or terminals; refusing to remove it.',
            {
              worktreeId,
              activeRunIds: usage.activeRunIds,
              activeAttemptIds: usage.activeAttemptIds,
              activeTerminalIds: usage.activeTerminalIds,
            },
          )
        }
        const dirtyInfo = await inspectDirty(target)
        if (dirtyInfo.dirty && input.force !== true) {
          throw conflictError(
            'INVALID_STATE_TRANSITION',
            `该工作树有 ${dirtyInfo.count} 项未提交改动；强制删除会永久丢弃这些改动。请在确认理解风险后显式传入 force: true，本接口不会自动强删。`,
            `The worktree has ${dirtyInfo.count} uncommitted change(s); force removal discards them permanently. Pass force: true explicitly after confirming the risk; this endpoint never force-deletes automatically.`,
            {
              worktreeId,
              path: target,
              dirty: true,
              dirtyCount: dirtyInfo.count,
              requiresForce: true,
              risk: 'uncommitted_changes_lost',
            },
          )
        }
        const removeArgs = ['worktree', 'remove']
        if (input.force === true) removeArgs.push('--force')
        removeArgs.push('--', target)
        const removed = await gitCapture(projectRoot, removeArgs, 60_000)
        if (removed.exitCode !== 0) {
          throw conflictError(
            'ACTION_NOT_READY',
            'Git 无法删除该工作树。',
            'Git was unable to remove the worktree.',
            {
              worktreeId,
              path: target,
              exitCode: removed.exitCode,
              timedOut: removed.timedOut,
              stderr: removed.stderr.trim().slice(0, 1200),
            },
          )
        }
        return {
          removed: true as const,
          id: worktreeId,
          path: target,
          branch: entry.branch,
          head: entry.head,
          branchRetained: Boolean(entry.branch),
        }
      } finally {
        this.locks.release(project.id, holderId)
      }
    })
  }
}

function requireOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以创建、关联或删除本地工作树。',
    'Only the local operator can create, link or delete local worktrees.',
  )
}

export function registerStudioWorktreeRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): StudioWorktreeService {
  const service = new StudioWorktreeService(services.db, services)
  const base = `${prefix}/studio/projects/:projectId/worktrees`

  app.get(base, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const query = parseWith(listWorktreeQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(await service.list(projectId, query.conversationId))
  })

  app.post(base, async (request, reply) => {
    requireOperator(request)
    const { projectId } = request.params as { projectId: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createWorktreeSchema, request.body ?? {})
      return service.create(projectId, body)
    })
  })

  app.post(`${base}/:id/conversations`, async (request, reply) => {
    requireOperator(request)
    const { projectId, id } = request.params as { projectId: string; id: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      return service.startConversation(projectId, id, parseWith(startConversationSchema, request.body))
    })
  })

  app.delete(`${base}/:id`, async (request, reply) => {
    requireOperator(request)
    const { projectId, id } = request.params as { projectId: string; id: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(deleteWorktreeSchema, request.body ?? {})
      return service.remove(projectId, id, body)
    })
  })

  return service
}
