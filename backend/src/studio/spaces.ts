import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { sanitizeBranchToken } from '../git.js'
import { runCommandCapture } from '../process.js'
import { canonicalizeExisting, makeId, nowIso, parseJson } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { validateAndCreateWorktreeRoot } from '../safety.js'
import type {
  StudioTargetKey,
  StudioTargetKind,
} from '../types/studio.js'
import type {
  ConversationMember,
  WorkConversation,
  WorkConversationItem,
} from '../types/work-conversation.js'
import {
  mapConversation,
  mapItem,
  mapMember,
  type ConversationRow,
  type ItemRow,
  type MemberRow,
} from '../work-conversation/store.js'
import { seedStudioCatalog, STUDIO_FEATURES } from './catalog.js'
import {
  branchStudioConversation,
  preflightStudioFork,
  type BranchForkWorktreeInput,
} from './conversation-branch.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'

export type StudioSpaceTreeMode = 'base' | 'space'

export interface StudioSpaceMemberWorktree {
  worktreePath: string
  branch: string
  baseCommit: string
  exists: boolean
}

export interface StudioSpaceMemberItem {
  projectId: string
  target: StudioTargetKey
  treeMode: StudioSpaceTreeMode
  /** Present only for real treeMode="space" members with a persisted worktree. */
  worktree?: StudioSpaceMemberWorktree
}

export interface StudioSpaceItem {
  id: string
  name: string
  version: number
  exchangeDir: string
  exchangeParentDir: string
  archivedAt: string | null
  members: StudioSpaceMemberItem[]
  /** Manually selected coordinator; null means the built-in Matrix coordinator. */
  coordinator: StudioTargetKey | null
}

export interface StudioForkWorktree {
  projectId: string
  memberId: string
  worktreePath: string
  branch: string | null
  baseCommit: string | null
  headCommit: string | null
}

export interface StudioSpaceServiceDeps {
  db: RelayDatabase
  events?: EventBus
  env?: RuntimeEnvironment
}

interface SpaceRow {
  id: string
  name: string
  exchange_parent_dir: string
  exchange_dir: string
  version: number | bigint
  archived_at: string | null
  coordinator_json?: string | null
  created_at: string
  updated_at: string
}

interface SpaceMemberRow {
  space_id: string
  project_id: string
  target_json: string
  tree_mode: string
}

interface SpaceWorktreeRow {
  space_id: string
  project_id: string
  worktree_path: string
  branch: string
  base_commit: string
  created_at: string
}

interface StudioProjectRow {
  id: string
  code: string
  name: string
  path: string
  worktree_root: string | null
  last_commit: string
}

interface CreatedWorktreeCleanup {
  projectPath: string
  worktreePath: string
  branch: string
}

interface PreparedSpaceWorktree {
  projectId: string
  worktreePath: string
  branch: string
  baseCommit: string
  created: boolean
}

interface ValidatedSpaceMember {
  projectId: string
  target: StudioTargetKey
  treeMode: StudioSpaceTreeMode
  targetName: string
  targetBio: string
  projectCode: string
  projectName: string
}

interface TargetRow {
  kind: string
  id: string
  version: number | bigint
  name: string
  bio: string
  enabled: number | bigint
  config_json: string
}

/**
 * P1 space tables are additive over the Studio v30 migration. Routes call this
 * lazily so tests and existing databases do not require a new migration step.
 */
export function ensureStudioSpaceSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exchange_parent_dir TEXT NOT NULL,
  exchange_dir TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  coordinator_json TEXT
);

CREATE TABLE IF NOT EXISTS studio_space_members (
  space_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  target_json TEXT NOT NULL,
  tree_mode TEXT NOT NULL,
  PRIMARY KEY (space_id, project_id)
);

CREATE TABLE IF NOT EXISTS studio_conversation_spaces (
  conversation_id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  space_version INTEGER NOT NULL,
  exchange_dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  coordinator_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_conversation_spaces_space
  ON studio_conversation_spaces(space_id);

CREATE TABLE IF NOT EXISTS studio_space_worktrees (
  space_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, project_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_space_worktrees_path
  ON studio_space_worktrees(worktree_path);

CREATE TABLE IF NOT EXISTS studio_forks (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  worktrees_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_forks_parent ON studio_forks(parent_id);
`)
  ensureSpaceColumn(db, 'studio_spaces', 'coordinator_json', 'TEXT')
  ensureSpaceColumn(db, 'studio_conversation_spaces', 'coordinator_json', 'TEXT')
}

function ensureSpaceColumn(
  db: RelayDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (columns.some((item) => item.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

const targetKeySchema = z
  .object({
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']),
    id: z.string().trim().min(1).max(128),
    version: z.coerce.number().int().positive(),
  })
  .strict()

const spaceMemberSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    target: targetKeySchema,
    treeMode: z.enum(['base', 'space']),
  })
  .strict()

const membersSchema = z.array(spaceMemberSchema).min(1).max(20)

const createSpaceSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    exchangeParentDir: z.string().trim().min(1).max(2000),
    members: membersSchema,
    coordinator: targetKeySchema.nullable().optional(),
  })
  .strict()

const updateSpaceSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    members: membersSchema.optional(),
    coordinator: targetKeySchema.nullable().optional(),
  })
  .strict()

const deleteSpaceBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

const deleteSpaceQuerySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const bindSpaceSchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    space: z
      .object({
        id: z.string().trim().min(1).max(128),
        version: z.coerce.number().int().positive(),
      })
      .strict()
      .nullable(),
  })
  .strict()

const forkSchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    throughSeq: z.coerce.number().int().positive(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

function pathNotAllowed(): ApiError {
  return new ApiError(
    400,
    'PATH_NOT_ALLOWED',
    '交换目录必须使用独立的本地绝对路径，不能与仓库、工作树或其他空间重叠，也不能包含链接。',
    'Use a dedicated absolute local exchange path without links or repository/worktree/space overlap.',
  )
}

function targetScopeMismatch(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(422, 'TARGET_SCOPE_MISMATCH', message, messageEn, details)
}

function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === ''
}

function insidePath(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  )
}

function overlapsPath(left: string, right: string): boolean {
  return insidePath(left, right) || insidePath(right, left)
}

function canonicalizeLenient(value: string): string {
  const resolved = path.resolve(value)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export function validateExchangeParentDir(raw: string): string {
  const value = raw.trim()
  if (!value || /[\x00-\x1f\x7f]/.test(value)) throw pathNotAllowed()
  if (!path.isAbsolute(value)) throw pathNotAllowed()
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value)) throw pathNotAllowed()
  const rawParts = value.split(/[\\/]+/)
  if (rawParts.some((part) => part === '.' || part === '..' || /^\.git$/i.test(part))) {
    throw pathNotAllowed()
  }
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  if (samePath(resolved, root)) throw pathNotAllowed()
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let cursor = root
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw pathNotAllowed()
  }
  const existing = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw pathNotAllowed()
    try {
      if (!samePath(fs.realpathSync.native(resolved), resolved)) throw pathNotAllowed()
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw pathNotAllowed()
    }
  }
  return resolved
}

export function assertExchangeDirAllowed(db: RelayDatabase, exchangeDir: string): void {
  const target = path.resolve(exchangeDir)
  const projects = db
    .prepare('SELECT path, worktree_root FROM projects')
    .all() as Array<{ path: string; worktree_root: string | null }>
  for (const project of projects) {
    if (project.path && overlapsPath(canonicalizeLenient(project.path), target)) {
      throw pathNotAllowed()
    }
    if (project.worktree_root && overlapsPath(canonicalizeLenient(project.worktree_root), target)) {
      throw pathNotAllowed()
    }
  }
  const spaces = db
    .prepare('SELECT exchange_dir FROM studio_spaces')
    .all() as Array<{ exchange_dir: string }>
  for (const space of spaces) {
    if (space.exchange_dir && overlapsPath(canonicalizeLenient(space.exchange_dir), target)) {
      throw pathNotAllowed()
    }
  }
}

export function ensureDirectorySafe(dir: string): void {
  const resolved = path.resolve(dir)
  const root = path.parse(resolved).root
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let cursor = root
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw pathNotAllowed()
      continue
    }
    try {
      fs.mkdirSync(cursor, { mode: 0o700 })
    } catch (error) {
      if (error instanceof ApiError) throw error
      const after = fs.lstatSync(cursor, { throwIfNoEntry: false })
      if (!after || after.isSymbolicLink() || !after.isDirectory()) throw pathNotAllowed()
    }
  }
  const finalStat = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isDirectory()) throw pathNotAllowed()
  try {
    if (!samePath(fs.realpathSync.native(resolved), resolved)) throw pathNotAllowed()
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw pathNotAllowed()
  }
}

const WORKTREE_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function sameComparablePath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right)
}

async function gitCapture(
  cwd: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<Awaited<ReturnType<typeof runCommandCapture>>> {
  return runCommandCapture('git', ['-C', cwd, ...args], {
    timeoutMs,
    maxOutputBytes: 4 * 1024 * 1024,
    env: WORKTREE_GIT_ENV,
  })
}

function worktreeError(
  code: string,
  message: string,
  messageEn: string,
  details?: Record<string, unknown>,
): ApiError {
  const normalized =
    code === 'RESOURCE_IN_USE' || code === 'VERSION_CONFLICT' || code === 'PATH_NOT_ALLOWED'
      ? code
      : 'INVALID_STATE_TRANSITION'
  const reason = code === normalized ? undefined : code
  return new ApiError(409, normalized, message, messageEn, reason ? { ...(details ?? {}), reason } : details)
}

function worktreeRootForProject(project: StudioProjectRow, env?: RuntimeEnvironment): string {
  const raw = (project.worktree_root ?? '').trim() || env?.worktreesRoot || ''
  if (!raw) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `项目 ${project.code} 未配置工作树根目录。`,
      `Project ${project.code} has no worktree root configured.`,
      { projectId: project.id, reason: 'WORKTREE_ROOT_MISSING' },
    )
  }
  return raw
}

function analyzeWorktreePath(
  projectPath: string,
  worktreeRoot: string | null | undefined,
  candidate: string,
): { usable: boolean; exists: boolean } {
  if (!candidate || !path.isAbsolute(candidate)) return { usable: false, exists: false }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(candidate)
  } catch {
    return { usable: false, exists: false }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { usable: false, exists: true }
  try {
    if (!fs.existsSync(path.join(candidate, '.git'))) return { usable: false, exists: true }
    const real = fs.realpathSync.native(path.resolve(candidate))
    const realProject = fs.realpathSync.native(path.resolve(projectPath))
    if (sameComparablePath(real, realProject) || insidePath(realProject, real)) {
      return { usable: false, exists: true }
    }
    if (worktreeRoot) {
      const rootReal = canonicalizeLenient(worktreeRoot)
      if (!insidePath(rootReal, real) || sameComparablePath(rootReal, real)) {
        return { usable: false, exists: true }
      }
    }
    return { usable: true, exists: true }
  } catch {
    return { usable: false, exists: true }
  }
}

function assertNoUnsafeWorktreeTarget(root: string, target: string): void {
  const rootReal = canonicalizeLenient(root)
  if (!insidePath(rootReal, target) || sameComparablePath(rootReal, target)) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      '目标工作树路径越出了 worktree_root。',
      'The target worktree path escapes worktree_root.',
      { root: rootReal, target },
    )
  }
  const relative = path.relative(rootReal, target)
  const segments = relative.split(path.sep).filter(Boolean)
  let cursor = rootReal
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      throw new ApiError(
        400,
        'PATH_NOT_ALLOWED',
        '目标工作树路径包含符号链接，拒绝创建。',
        'The target worktree path contains a symbolic link; refusing to create.',
        { path: cursor },
      )
    }
    if (!stat.isDirectory()) {
      throw worktreeError(
        'RESOURCE_IN_USE',
        '目标工作树路径已存在且不是目录。',
        'The target worktree path exists and is not a directory.',
        { path: cursor },
      )
    }
  }
  const existing = fs.lstatSync(target, { throwIfNoEntry: false })
  if (existing) {
    throw worktreeError(
      'RESOURCE_IN_USE',
      '目标工作树路径已存在，不会覆盖或复用已有路径。',
      'The target worktree path already exists; refusing to overwrite or reuse it.',
      { path: target },
    )
  }
}

async function resolveProjectHeadCommit(project: StudioProjectRow): Promise<string> {
  const projectPath = canonicalizeLenient(project.path)
  const head = await gitCapture(projectPath, ['rev-parse', 'HEAD'])
  if (head.exitCode === 0 && head.stdout.trim()) return head.stdout.trim()
  if (project.last_commit?.trim()) return project.last_commit.trim()
  throw worktreeError(
    'INVALID_STATE_TRANSITION',
    `无法读取项目 ${project.code} 的 HEAD 提交。`,
    `Unable to read the HEAD commit for project ${project.code}.`,
    { projectId: project.id, path: project.path, stderr: head.stderr.trim().slice(0, 800) },
  )
}

async function resolveWorktreeHeadCommit(worktreePath: string): Promise<string | null> {
  try {
    const result = await gitCapture(worktreePath, ['rev-parse', 'HEAD'], 10_000)
    return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null
  } catch {
    return null
  }
}

async function removeCreatedWorktree(target: CreatedWorktreeCleanup): Promise<void> {
  const { projectPath, worktreePath, branch } = target
  try {
    if (fs.existsSync(worktreePath)) {
      await gitCapture(projectPath, ['worktree', 'remove', '--force', '--', worktreePath], 30_000).catch(
        () => undefined,
      )
      await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
      const after = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
      if (after && after.isDirectory() && !after.isSymbolicLink()) {
        fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
      try {
        const parent = path.dirname(worktreePath)
        if (path.basename(parent) !== path.sep && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent)
        }
      } catch {
        // Parent directory may hold other worktrees; leave it alone.
      }
    } else {
      await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
    }
  } catch {
    // Best-effort cleanup after a failed create.
  }
  try {
    const branchCheck = await gitCapture(projectPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    if (branchCheck.exitCode === 0) {
      await gitCapture(projectPath, ['branch', '-D', '--', branch], 15_000).catch(() => undefined)
    }
  } catch {
    // Branch cleanup is best effort; the original error is returned.
  }
}

async function cleanupCreatedWorktrees(created: CreatedWorktreeCleanup[]): Promise<void> {
  for (const target of created) await removeCreatedWorktree(target)
}

async function removeStaleWorktreeIfClean(
  projectPath: string,
  worktreePath: string,
  branch: string,
): Promise<boolean> {
  if (!fs.existsSync(worktreePath)) {
    await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
    const branchCheck = await gitCapture(projectPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    if (branchCheck.exitCode === 0) {
      await gitCapture(projectPath, ['branch', '-D', '--', branch], 15_000).catch(() => undefined)
    }
    return true
  }
  try {
    const status = await gitCapture(worktreePath, ['status', '--porcelain=v1', '-z'], 15_000)
    if (status.exitCode !== 0) return false
    if (status.stdout.length > 0) return false
    const removed = await gitCapture(
      projectPath,
      ['worktree', 'remove', '--', worktreePath],
      30_000,
    )
    if (removed.exitCode !== 0) return false
    await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
    const branchCheck = await gitCapture(projectPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    if (branchCheck.exitCode === 0) {
      await gitCapture(projectPath, ['branch', '-D', '--', branch], 15_000).catch(() => undefined)
    }
    return true
  } catch {
    return false
  }
}

async function createIndependentWorktree(input: {
  project: StudioProjectRow
  env?: RuntimeEnvironment
  branch: string
  runSegment: string
  baseCommit?: string
}): Promise<{ worktreePath: string; branch: string; baseCommit: string }> {
  let projectPath: string
  try {
    projectPath = canonicalizeExisting(path.resolve(input.project.path))
    if (!fs.statSync(projectPath).isDirectory()) throw new Error('not a directory')
  } catch {
    throw worktreeError(
      'INVALID_STATE_TRANSITION',
      `项目 ${input.project.code} 的仓库路径不存在或不可用。`,
      `The repository path for project ${input.project.code} is missing or unavailable.`,
      { projectId: input.project.id, path: input.project.path },
    )
  }
  const rootRaw = worktreeRootForProject(input.project, input.env)
  const allowedRoots =
    input.env && input.env.allowedWorktreeRoots.length > 0
      ? [...input.env.allowedWorktreeRoots]
      : [path.resolve(rootRaw)]
  const root = validateAndCreateWorktreeRoot(rootRaw, allowedRoots, projectPath)
  const projectSegment = sanitizeBranchToken(input.project.code, 'project', 40)
  const runSegment = sanitizeBranchToken(input.runSegment, 'wt', 64)
  const target = path.resolve(root, projectSegment, runSegment)
  if (
    !insidePath(root, target) ||
    sameComparablePath(root, target) ||
    insidePath(projectPath, target) ||
    sameComparablePath(projectPath, target)
  ) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      '工作树路径不安全。',
      'The worktree path is unsafe.',
      { target, root, projectPath },
    )
  }
  assertNoUnsafeWorktreeTarget(root, target)
  const branchFormat = await gitCapture(projectPath, ['check-ref-format', '--branch', input.branch])
  if (branchFormat.exitCode !== 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `分支名 ${input.branch} 不是有效的 Git 分支名称。`,
      `Branch name ${input.branch} is not a valid Git branch name.`,
      { branch: input.branch },
    )
  }
  const branchCheck = await gitCapture(projectPath, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${input.branch}`,
  ])
  if (branchCheck.exitCode === 0) {
    throw worktreeError(
      'RESOURCE_IN_USE',
      `分支 ${input.branch} 已存在，独立工作树不会复用已有分支。`,
      `Branch ${input.branch} already exists; independent worktrees never reuse existing branches.`,
      { branch: input.branch },
    )
  }
  const list = await gitCapture(projectPath, ['worktree', 'list', '--porcelain'], 20_000)
  if (list.exitCode !== 0) {
    throw worktreeError(
      'INVALID_STATE_TRANSITION',
      '无法读取 Git 工作树列表。',
      'Unable to read the Git worktree list.',
      { stderr: list.stderr.trim().slice(0, 800) },
    )
  }
  for (const line of list.stdout.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.startsWith('worktree ')) continue
    const listed = line.slice('worktree '.length).trim()
    if (!listed) continue
    if (sameComparablePath(canonicalizeLenient(listed), canonicalizeLenient(target))) {
      throw worktreeError(
        'RESOURCE_IN_USE',
        '目标路径已被现有 Git 工作树占用。',
        'The target path is already occupied by an existing Git worktree.',
        { target, listed },
      )
    }
  }
  let baseCommit = input.baseCommit?.trim() ?? ''
  if (baseCommit) {
    const verified = await gitCapture(projectPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${baseCommit}^{commit}`,
    ])
    if (verified.exitCode !== 0 || !verified.stdout.trim()) {
      throw worktreeError(
        'INVALID_STATE_TRANSITION',
        `基准提交 ${baseCommit} 不存在。`,
        `Base commit ${baseCommit} does not exist.`,
        { projectId: input.project.id, baseCommit },
      )
    }
    baseCommit = verified.stdout.trim()
  } else {
    baseCommit = await resolveProjectHeadCommit(input.project)
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const parentReal = canonicalizeExisting(path.dirname(target))
  if (!insidePath(root, parentReal)) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      '工作树父目录越出了 worktree_root。',
      'The worktree parent directory escapes worktree_root.',
      { parent: parentReal, root },
    )
  }
  let attempted = false
  try {
    attempted = true
    const add = await gitCapture(
      projectPath,
      ['worktree', 'add', '-b', input.branch, target, baseCommit],
      60_000,
    )
    if (add.exitCode !== 0) {
      throw worktreeError(
        'INVALID_STATE_TRANSITION',
        '无法创建 Git Worktree。',
        'Unable to create the Git worktree.',
        {
          exitCode: add.exitCode,
          timedOut: add.timedOut,
          stderr: add.stderr.trim().slice(0, 1200),
          branch: input.branch,
          target,
        },
      )
    }
    const realWorktree = canonicalizeExisting(target)
    if (
      !insidePath(root, realWorktree) ||
      sameComparablePath(root, realWorktree) ||
      insidePath(projectPath, realWorktree) ||
      sameComparablePath(projectPath, realWorktree)
    ) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '工作树的 realpath 越出了允许的 worktree_root。',
        'The worktree realpath escapes its allowed worktree_root.',
        { worktree: realWorktree, root },
      )
    }
    if (!fs.existsSync(path.join(realWorktree, '.git'))) {
      throw worktreeError(
        'INVALID_STATE_TRANSITION',
        '工作树创建后缺少 .git 标记。',
        'The created worktree is missing its .git marker.',
        { worktree: realWorktree, branch: input.branch },
      )
    }
    return { worktreePath: realWorktree, branch: input.branch, baseCommit }
  } catch (error) {
    if (attempted) await removeCreatedWorktree({ projectPath, worktreePath: target, branch: input.branch })
    throw error
  }
}

export interface ControlledWorktreeProject {
  id: string
  code: string
  path: string
  worktree_root: string | null
  last_commit?: string | null
}

export interface ControlledWorktreeResult {
  worktreePath: string
  branch: string
  baseCommit: string
}

/**
 * Safe linked-worktree creation entry point shared by legacy spaces, workspace
 * members, agent sessions and fork flows. All validation (worktree_root,
 * allowed roots, symlink checks, branch check-ref-format, rollback on failure)
 * stays inside this module.
 */
export async function createControlledWorktree(input: {
  project: ControlledWorktreeProject
  env?: RuntimeEnvironment
  branch: string
  runSegment: string
  baseRef?: string
}): Promise<ControlledWorktreeResult> {
  return createIndependentWorktree({
    project: {
      id: input.project.id,
      code: input.project.code,
      name: input.project.code,
      path: input.project.path,
      worktree_root: input.project.worktree_root,
      last_commit: input.project.last_commit ?? '',
    },
    env: input.env,
    branch: input.branch,
    runSegment: input.runSegment,
    baseCommit: input.baseRef,
  })
}

/**
 * Safe removal of a linked worktree. Refuses dirty trees unless force=true,
 * never removes the repository root checkout, and optionally deletes the
 * branch after a clean removal.
 */
export async function removeControlledWorktree(input: {
  projectPath: string
  worktreePath: string
  branch?: string | null
  force?: boolean
  deleteBranch?: boolean
}): Promise<{ removed: boolean; branchDeleted: boolean }> {
  const projectPath = canonicalizeLenient(input.projectPath)
  const worktreePath = path.resolve(input.worktreePath)
  if (sameComparablePath(projectPath, worktreePath)) {
    throw worktreeError(
      'RESOURCE_IN_USE',
      '不能删除项目主仓库工作树。',
      'The project main worktree cannot be removed.',
      { path: worktreePath, reason: 'MAIN_WORKTREE' },
    )
  }
  const force = input.force === true
  const existing = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new ApiError(
        400,
        'PATH_NOT_ALLOWED',
        '工作树路径不是受控目录，拒绝删除。',
        'The worktree path is not a controlled directory; refusing to remove.',
        { path: worktreePath },
      )
    }
    if (!force) {
      const status = await gitCapture(worktreePath, ['status', '--porcelain=v1', '-z'], 15_000)
      if (status.exitCode !== 0) {
        throw worktreeError(
          'INVALID_STATE_TRANSITION',
          '无法读取工作树状态，拒绝删除。',
          'Unable to read worktree status; refusing to remove.',
          { path: worktreePath, stderr: status.stderr.trim().slice(0, 800) },
        )
      }
      if (status.stdout.length > 0) {
        throw worktreeError(
          'RESOURCE_IN_USE',
          '工作树包含未提交的更改，拒绝删除。',
          'The worktree has uncommitted changes; refusing to remove.',
          { path: worktreePath, dirty: true },
        )
      }
    }
    const remove = await gitCapture(
      projectPath,
      ['worktree', 'remove', ...(force ? ['--force'] : []), '--', worktreePath],
      60_000,
    )
    if (remove.exitCode !== 0) {
      throw worktreeError(
        'INVALID_STATE_TRANSITION',
        '无法移除 Git 工作树。',
        'Unable to remove the Git worktree.',
        {
          path: worktreePath,
          exitCode: remove.exitCode,
          timedOut: remove.timedOut,
          stderr: remove.stderr.trim().slice(0, 1200),
        },
      )
    }
    await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
    if (fs.existsSync(worktreePath)) {
      if (!force) {
        return { removed: false, branchDeleted: false }
      }
      const after = fs.lstatSync(worktreePath, { throwIfNoEntry: false })
      if (after && after.isDirectory() && !after.isSymbolicLink()) {
        fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  } else {
    await gitCapture(projectPath, ['worktree', 'prune'], 15_000).catch(() => undefined)
  }
  let branchDeleted = false
  const branch = input.branch?.trim()
  if (input.deleteBranch && branch) {
    const branchCheck = await gitCapture(projectPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    if (branchCheck.exitCode === 0) {
      const deleted = await gitCapture(projectPath, ['branch', '-D', '--', branch], 15_000)
      branchDeleted = deleted.exitCode === 0
    }
  }
  return { removed: true, branchDeleted }
}

function isRelayDatabase(value: StudioSpaceServiceDeps | RelayDatabase): value is RelayDatabase {
  return typeof (value as RelayDatabase).prepare === 'function'
}

export class StudioSpaceService {
  private readonly db: RelayDatabase
  private readonly events?: EventBus
  private readonly env?: RuntimeEnvironment

  constructor(deps: StudioSpaceServiceDeps | RelayDatabase, events?: EventBus) {
    if (isRelayDatabase(deps)) {
      this.db = deps
      this.events = events
    } else {
      this.db = deps.db
      this.events = deps.events
      this.env = deps.env
    }
    ensureStudioSpaceSchema(this.db)
  }

  listSpaces(): { items: StudioSpaceItem[]; nextCursor: null } {
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_spaces WHERE archived_at IS NULL
           AND COALESCE(kind, 'space') = 'space'
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as unknown as SpaceRow[]
    return { items: rows.map((row) => this.hydrate(row)), nextCursor: null }
  }

  getSpace(spaceId: string): { item: StudioSpaceItem } {
    return { item: this.hydrate(this.requireSpaceRow(spaceId)) }
  }

  async createSpace(input: {
    name: string
    exchangeParentDir: string
    members: Array<{ projectId: string; target: StudioTargetKey; treeMode: StudioSpaceTreeMode }>
    coordinator?: StudioTargetKey | null
  }): Promise<{ item: StudioSpaceItem }> {
    const validated = this.validateMembers(input.members)
    const coordinator = this.validateCoordinatorTarget(input.coordinator)
    const exchangeParentDir = validateExchangeParentDir(input.exchangeParentDir)
    const id = makeId('SPC')
    const exchangeDir = path.join(exchangeParentDir, id, 'exchange')
    if (!insidePath(exchangeParentDir, exchangeDir) || samePath(exchangeParentDir, exchangeDir)) {
      throw pathNotAllowed()
    }
    assertExchangeDirAllowed(this.db, exchangeDir)
    const prepared = await this.prepareSpaceWorktrees(id, validated)
    try {
      const now = nowIso()
      const item = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO studio_spaces(
               id, name, exchange_parent_dir, exchange_dir, version, archived_at,
               coordinator_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 1, NULL, ?, ?, ?)`,
          )
          .run(
            id,
            input.name,
            exchangeParentDir,
            exchangeDir,
            coordinator ? JSON.stringify(coordinator) : null,
            now,
            now,
          )
        for (const member of validated) this.insertSpaceMember(id, member)
        for (const worktree of prepared.upserts) this.upsertSpaceWorktree(id, worktree, now)
        ensureDirectorySafe(exchangeDir)
        return this.hydrate(this.requireSpaceRow(id))
      })
      this.events?.emit('space.updated', { space: item }, {})
      return { item }
    } catch (error) {
      await cleanupCreatedWorktrees(prepared.created)
      throw error
    }
  }

  async updateSpace(
    spaceId: string,
    input: {
      expectedVersion: number
      name?: string
      members?: Array<{ projectId: string; target: StudioTargetKey; treeMode: StudioSpaceTreeMode }>
      coordinator?: StudioTargetKey | null
    },
  ): Promise<{ item: StudioSpaceItem }> {
    if (
      input.name === undefined &&
      input.members === undefined &&
      input.coordinator === undefined
    ) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '更新空间至少需要提供 name、members 或 coordinator。',
        'Updating a space requires name, members or coordinator.',
      )
    }
    const initialCurrent = this.requireSpaceRow(spaceId)
    this.requireActiveSpace(initialCurrent)
    this.requireSpaceVersion(initialCurrent, input.expectedVersion)
    const validated = input.members ? this.validateMembers(input.members) : null
    const coordinator =
      input.coordinator !== undefined
        ? this.validateCoordinatorTarget(input.coordinator)
        : undefined
    const previousWorktrees = validated
      ? (this.db
          .prepare('SELECT * FROM studio_space_worktrees WHERE space_id = ?')
          .all(spaceId) as unknown as SpaceWorktreeRow[])
      : []
    const prepared = validated
      ? await this.prepareSpaceWorktrees(spaceId, validated)
      : { upserts: [] as PreparedSpaceWorktree[], created: [] as CreatedWorktreeCleanup[] }
    let item: StudioSpaceItem
    try {
      const now = nowIso()
      item = this.db.transaction(() => {
        const current = this.requireSpaceRow(spaceId)
        this.requireActiveSpace(current)
        this.requireSpaceVersion(current, input.expectedVersion)
        if (validated) {
          this.db.prepare('DELETE FROM studio_space_members WHERE space_id = ?').run(spaceId)
          for (const member of validated) this.insertSpaceMember(spaceId, member)
          for (const worktree of prepared.upserts) this.upsertSpaceWorktree(spaceId, worktree, now)
        }
        this.db
          .prepare(
            `UPDATE studio_spaces
             SET name = ?, coordinator_json = ?, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.name ?? current.name,
            coordinator !== undefined
              ? coordinator
                ? JSON.stringify(coordinator)
                : null
              : (current.coordinator_json ?? null),
            now,
            spaceId,
          )
        return this.hydrate(this.requireSpaceRow(spaceId))
      })
    } catch (error) {
      await cleanupCreatedWorktrees(prepared.created)
      throw error
    }
    if (validated) {
      try {
        await this.cleanupStaleSpaceWorktrees(spaceId, validated, previousWorktrees)
      } catch {
        // Stale worktree cleanup is best-effort; dirty trees are retained.
      }
    }
    this.events?.emit('space.updated', { space: item }, {})
    return { item }
  }

  private async cleanupStaleSpaceWorktrees(
    spaceId: string,
    validated: ValidatedSpaceMember[],
    previousWorktrees: SpaceWorktreeRow[],
  ): Promise<void> {
    const desired = new Set(
      validated.filter((member) => member.treeMode === 'space').map((member) => member.projectId),
    )
    const stale = previousWorktrees.filter((row) => !desired.has(row.project_id))
    if (stale.length === 0) return
    const bound = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_conversation_spaces WHERE space_id = ?')
      .get(spaceId) as { count: number | bigint }
    // Bound conversations keep their frozen space tree references; never remove
    // a space worktree while a conversation still points at the space.
    if (Number(bound.count) > 0) return
    for (const row of stale) {
      const project = this.db
        .prepare('SELECT id, code, name, path, worktree_root, last_commit FROM projects WHERE id = ?')
        .get(row.project_id) as StudioProjectRow | undefined
      let removed = false
      if (!project) {
        removed = true
      } else {
        try {
          removed = await removeStaleWorktreeIfClean(project.path, row.worktree_path, row.branch)
        } catch {
          removed = false
        }
      }
      if (removed) {
        this.db
          .prepare('DELETE FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?')
          .run(spaceId, row.project_id)
        // Keep the v31 workspace worktree mirror in sync on legacy deletes.
        this.db
          .prepare(
            `UPDATE studio_workspace_worktrees
             SET removed_at = ?
             WHERE id = ? AND removed_at IS NULL`,
          )
          .run(nowIso(), `legacy:${spaceId}:${row.project_id}`)
      }
    }
  }

  deleteSpace(
    spaceId: string,
    expectedVersion: number,
  ): { removed: true; item: StudioSpaceItem } {
    const now = nowIso()
    const item = this.db.transaction(() => {
      const current = this.requireSpaceRow(spaceId)
      this.requireActiveSpace(current)
      this.requireSpaceVersion(current, expectedVersion)
      const linked = this.db
        .prepare(
          `SELECT binding.conversation_id AS conversationId
           FROM studio_conversation_spaces binding
           JOIN work_conversations conversation ON conversation.id = binding.conversation_id
           WHERE binding.space_id = ?`,
        )
        .all(spaceId) as Array<{ conversationId: string }>
      if (linked.length > 0) {
        // Archiving must never rewrite bound conversations' space_id, revision
        // or immutable space snapshot. The user must exit the binding first.
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          `空间 ${spaceId} 仍被会话引用，请先退出空间绑定再归档。`,
          `Space ${spaceId} is still bound to conversations; exit those bindings before archiving.`,
          { spaceId, conversationIds: linked.map((row) => row.conversationId) },
        )
      }
      this.db
        .prepare(
          'UPDATE studio_spaces SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?',
        )
        .run(now, now, spaceId)
      return this.hydrate(this.requireSpaceRow(spaceId))
    })
    this.events?.emit('space.updated', { space: item }, {})
    return { removed: true, item }
  }

  async bindConversationSpace(
    conversationId: string,
    input: {
      expectedConversationRevision: number
      space: { id: string; version: number } | null
    },
  ): Promise<{
    conversation: WorkConversation
    members: ConversationMember[]
    space: StudioSpaceItem | null
  }> {
    requireStudioConversationRow(this.db, conversationId)
    const initial = this.conversationRow(conversationId)
    this.requireWritableConversation(initial)
    this.requireConversationRevision(initial, input.expectedConversationRevision)
    const now = nowIso()

    if (input.space === null) {
      const row = this.db.transaction(() => {
        requireStudioConversationRow(this.db, conversationId)
        const current = this.conversationRow(conversationId)
        this.requireWritableConversation(current)
        this.requireConversationRevision(current, input.expectedConversationRevision)
        this.db
          .prepare('DELETE FROM studio_conversation_spaces WHERE conversation_id = ?')
          .run(conversationId)
        this.db
          .prepare(
            'UPDATE work_conversations SET space_id = NULL, revision = revision + 1, updated_at = ? WHERE id = ?',
          )
          .run(now, conversationId)
        return this.conversationRow(conversationId)
      })
      this.events?.emit(
        'conversation.updated',
        { conversation: mapConversation(row) },
        { conversationId },
      )
      return {
        conversation: mapConversation(row),
        members: this.membersFor(conversationId),
        space: null,
      }
    }

    const requestedSpace = input.space
    const initialSpace = this.requireSpaceRow(requestedSpace.id)
    if (initialSpace.archived_at) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `空间 ${requestedSpace.id} 已归档，不能绑定。`,
        `Space ${requestedSpace.id} is archived and cannot be bound.`,
        { spaceId: requestedSpace.id, archivedAt: initialSpace.archived_at },
      )
    }
    if (Number(initialSpace.version) !== requestedSpace.version) {
      throw this.spaceVersionConflict(requestedSpace.id, requestedSpace.version, Number(initialSpace.version))
    }
    const hydratedSpace = this.hydrate(initialSpace)
    const validated = this.validateMembers(hydratedSpace.members)
    if (this.hasInFlightWork(conversationId)) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '会话仍有在途任务或排队输入，不能更换或绑定空间。',
        'The conversation still has in-flight work; its space binding cannot change.',
        { conversationId },
      )
    }
    const prepared = await this.prepareSpaceWorktrees(requestedSpace.id, validated)
    let result: {
      row: ConversationRow
      space: StudioSpaceItem
      item: WorkConversationItem
    }
    try {
      result = this.db.transaction(() => {
      requireStudioConversationRow(this.db, conversationId)
      const current = this.conversationRow(conversationId)
      this.requireWritableConversation(current)
      this.requireConversationRevision(current, input.expectedConversationRevision)
      const spaceRow = this.requireSpaceRow(requestedSpace.id)
      if (spaceRow.archived_at) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          `空间 ${requestedSpace.id} 已归档，不能绑定。`,
          `Space ${requestedSpace.id} is archived and cannot be bound.`,
          { spaceId: requestedSpace.id, archivedAt: spaceRow.archived_at },
        )
      }
      if (Number(spaceRow.version) !== requestedSpace.version) {
        throw this.spaceVersionConflict(
          requestedSpace.id,
          requestedSpace.version,
          Number(spaceRow.version),
        )
      }
      if (this.hasInFlightWork(conversationId)) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '会话仍有在途任务或排队输入，不能更换或绑定空间。',
          'The conversation still has in-flight work; its space binding cannot change.',
          { conversationId },
        )
      }
      const existingMembers = this.db
        .prepare(
          `SELECT id, project_id FROM work_conversation_members
           WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
        )
        .all(conversationId) as Array<{ id: string; project_id: string }>
      const existingByProject = new Map(
        existingMembers.map((member) => [member.project_id, member]),
      )
      const added = validated.filter((member) => !existingByProject.has(member.projectId))
      if (existingMembers.length + added.length > 20) {
        throw new ApiError(
          422,
          'VALIDATION_ERROR',
          '单个会话最多关联 20 个项目。',
          'A conversation can link at most 20 projects.',
          { maxProjects: 20 },
        )
      }
      const allProjectIds = [
        ...existingMembers.map((member) => member.project_id),
        ...added.map((member) => member.projectId),
      ]
      let missionId = current.active_mission_id
      if (!missionId) {
        missionId = makeId('MSN')
        const firstMember = added[0] ?? validated[0]!
        this.db
          .prepare(
            `INSERT INTO missions(
              id, code, name, name_en, status, intent, phase, summary, summary_en, brief, brief_en,
              owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json, gates_json,
              coordinator_json, created_at
            ) VALUES (?, ?, ?, ?, 'watching', 'research', 'analyzing', ?, ?, ?, ?, 'Matrix Agent', 'Matrix Agent',
              ?, ?, ?, '[]', '[]', '', ?)`,
          )
          .run(
            missionId,
            missionId,
            current.title,
            current.title,
            `${firstMember.projectCode} 会话工作回合`,
            `${firstMember.projectCode} conversation episode`,
            current.title,
            current.title,
            now,
            spaceRow.id,
            JSON.stringify(allProjectIds),
            now,
          )
        this.db
          .prepare(
            `INSERT INTO mission_links(work_conversation_id, mission_id, episode, role, owner, created_at, updated_at)
             VALUES (?, ?, COALESCE((SELECT MAX(episode) FROM mission_links WHERE work_conversation_id = ?), 0) + 1, 'primary', 'v5', ?, ?)`,
          )
          .run(conversationId, missionId, conversationId, now, now)
      } else {
        this.db
          .prepare(
            'UPDATE missions SET project_ids_json = ?, space_id = ?, updated_at = ? WHERE id = ?',
          )
          .run(JSON.stringify(allProjectIds), spaceRow.id, now, missionId)
      }
      for (const member of validated) {
        const existing = existingByProject.get(member.projectId)
        if (existing) {
          this.updateConversationMemberTarget(existing.id, member, now)
        } else {
          this.insertConversationMember(conversationId, member, now)
        }
      }
      const primaryProjectId =
        current.primary_project_id ?? added[0]?.projectId ?? allProjectIds[0] ?? null
      const kind = allProjectIds.length > 1 ? 'team' : 'solo'
      this.db
        .prepare(
          `UPDATE work_conversations
           SET primary_project_id = ?, active_mission_id = ?, kind = ?, space_id = ?,
               revision = revision + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(primaryProjectId, missionId, kind, spaceRow.id, now, conversationId)
      this.db
        .prepare(
          `INSERT INTO studio_conversation_spaces(
             conversation_id, space_id, space_version, exchange_dir, coordinator_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             space_id = excluded.space_id,
             space_version = excluded.space_version,
             exchange_dir = excluded.exchange_dir,
             coordinator_json = excluded.coordinator_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          conversationId,
          spaceRow.id,
          Number(spaceRow.version),
          spaceRow.exchange_dir,
          spaceRow.coordinator_json ?? null,
          now,
          now,
        )
      for (const worktree of prepared.upserts) this.upsertSpaceWorktree(spaceRow.id, worktree, now)
      this.retireBindingsForSpaceWorktrees(conversationId, spaceRow.id, validated)
      const item = this.appendSpaceBindingItem(
        conversationId,
        spaceRow,
        added.map((member) => member.projectId),
        now,
      )
      return { row: this.conversationRow(conversationId), space: this.hydrate(spaceRow), item }
      })
    } catch (error) {
      await cleanupCreatedWorktrees(prepared.created)
      throw error
    }
    this.events?.emit(
      'item.updated',
      { conversationId, item: result.item },
      { conversationId },
    )
    this.events?.emit(
      'conversation.updated',
      { conversation: mapConversation(result.row) },
      { conversationId },
    )
    return {
      conversation: mapConversation(result.row),
      members: this.membersFor(conversationId),
      space: result.space,
    }
  }

  async forkConversation(
    conversationId: string,
    input: {
      expectedConversationRevision: number
      throughSeq: number
      title?: string
    },
  ): Promise<{
    conversation: WorkConversation
    members: ConversationMember[]
    parentId: string
    throughSeq: number
    worktrees: StudioForkWorktree[]
  }> {
    requireStudioConversationRow(this.db, conversationId)
    const source = this.conversationRow(conversationId)
    this.requireWritableConversation(source)
    this.requireConversationRevision(source, input.expectedConversationRevision)
    if (this.hasInFlightWork(conversationId)) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '会话仍有在途任务或排队输入，不能派生会话。',
        'The conversation still has in-flight work; wait until it settles before forking.',
        { conversationId },
      )
    }
    // Validate the full reply-copyable source (task/workflow/private data is
    // rejected before any Git worktree is created).
    const preflight = preflightStudioFork(this.db, conversationId, input.throughSeq)
    const newId = makeId('CNV')
    const sourceWorktrees: BranchForkWorktreeInput[] = []
    const created: CreatedWorktreeCleanup[] = []
    try {
      for (const member of preflight.members) {
        const project = this.requireProjectForWorktree(member.project_id)
        const baseCommit = await this.resolveForkBaseCommit(conversationId, source.space_id, project)
        const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
        const conversationToken = sanitizeBranchToken(newId, 'fork', 40).toLowerCase()
        const projectToken = sanitizeBranchToken(project.code, 'project', 32) || 'project'
        const branch = `matrix/fork/${conversationToken}/${projectToken}/${nonce}`
        const runSegment = sanitizeBranchToken(`fork-${conversationToken}-${nonce}`, 'fork', 64)
        const worktree = await createIndependentWorktree({
          project,
          env: this.env,
          branch,
          runSegment,
          baseCommit,
        })
        created.push({
          projectPath: canonicalizeLenient(project.path),
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
        })
        sourceWorktrees.push({
          projectId: project.id,
          memberId: member.id,
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          headCommit: worktree.baseCommit,
        })
      }
      // Re-check source state after async Git work before mutating the DB.
      const freshSource = this.conversationRow(conversationId)
      this.requireWritableConversation(freshSource)
      this.requireConversationRevision(freshSource, input.expectedConversationRevision)
      if (this.hasInFlightWork(conversationId)) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '会话仍有在途任务或排队输入，不能派生会话。',
          'The conversation still has in-flight work; wait until it settles before forking.',
          { conversationId },
        )
      }
      const result = branchStudioConversation(
        { db: this.db, events: this.events ?? new EventBus(this.db) },
        conversationId,
        { title: input.title, throughSeq: input.throughSeq },
        { newConversationId: newId, throughSeq: input.throughSeq, worktrees: sourceWorktrees },
      )
      return {
        conversation: result.conversation,
        members: result.members,
        parentId: conversationId,
        throughSeq: result.throughSeq,
        worktrees: result.worktrees,
      }
    } catch (error) {
      const committed = this.db
        .prepare('SELECT 1 AS ok FROM work_conversations WHERE id = ?')
        .get(newId) as { ok: number } | undefined
      if (!committed) await cleanupCreatedWorktrees(created)
      throw error
    }
  }

  private async prepareSpaceWorktrees(
    spaceId: string,
    members: ValidatedSpaceMember[],
  ): Promise<{ upserts: PreparedSpaceWorktree[]; created: CreatedWorktreeCleanup[] }> {
    const upserts: PreparedSpaceWorktree[] = []
    const created: CreatedWorktreeCleanup[] = []
    try {
      const existingRows = this.db
        .prepare('SELECT * FROM studio_space_worktrees WHERE space_id = ?')
        .all(spaceId) as unknown as SpaceWorktreeRow[]
      const existingByProject = new Map(existingRows.map((row) => [row.project_id, row]))
      for (const member of members) {
        if (member.treeMode !== 'space') continue
        const project = this.requireProjectForWorktree(member.projectId)
        const existing = existingByProject.get(project.id)
        if (existing) {
          const analysis = analyzeWorktreePath(
            project.path,
            worktreeRootForProject(project, this.env),
            existing.worktree_path,
          )
          if (analysis.usable) continue
          if (analysis.exists) {
            throw worktreeError(
              'STUDIO_SPACE_WORKTREE_INVALID',
              `空间 ${spaceId} 的项目 ${project.code} 工作树路径已存在但不是有效的受控工作树：${existing.worktree_path}`,
              `The space worktree path for project ${project.code} exists but is not a valid controlled worktree: ${existing.worktree_path}`,
              { spaceId, projectId: project.id, worktreePath: existing.worktree_path },
            )
          }
          await gitCapture(project.path, ['worktree', 'prune'], 15_000).catch(() => undefined)
        }
        const nonce = sanitizeBranchToken(makeId('W'), 'w', 10).toLowerCase()
        const spaceToken = sanitizeBranchToken(spaceId, 'space', 40).toLowerCase()
        const projectToken = sanitizeBranchToken(project.code, 'project', 32) || 'project'
        const branch = `matrix/space/${spaceToken}/${projectToken}/${nonce}`
        const runSegment = sanitizeBranchToken(`space-${spaceToken}-${nonce}`, 'space', 64)
        const baseCommit = await resolveProjectHeadCommit(project)
        const worktree = await createIndependentWorktree({
          project,
          env: this.env,
          branch,
          runSegment,
          baseCommit,
        })
        created.push({
          projectPath: canonicalizeLenient(project.path),
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
        })
        upserts.push({
          projectId: project.id,
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          created: true,
        })
      }
      return { upserts, created }
    } catch (error) {
      await cleanupCreatedWorktrees(created)
      throw error
    }
  }

  private requireProjectForWorktree(projectId: string): StudioProjectRow {
    const project = this.db
      .prepare('SELECT id, code, name, path, worktree_root, last_commit FROM projects WHERE id = ?')
      .get(projectId) as StudioProjectRow | undefined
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

  private async resolveForkBaseCommit(
    sourceConversationId: string,
    sourceSpaceId: string | null,
    project: StudioProjectRow,
  ): Promise<string> {
    const binding = this.db
      .prepare(
        `SELECT worktree_path FROM harness_bindings
         WHERE work_conversation_id = ? AND project_id = ? AND state = 'active'
           AND worktree_path IS NOT NULL
         ORDER BY last_used_at DESC LIMIT 1`,
      )
      .get(sourceConversationId, project.id) as { worktree_path: string } | undefined
    if (binding?.worktree_path && fs.existsSync(path.join(binding.worktree_path, '.git'))) {
      const head = await resolveWorktreeHeadCommit(binding.worktree_path)
      if (head) return head
    }
    const forkRow = this.db
      .prepare('SELECT worktrees_json FROM studio_forks WHERE conversation_id = ?')
      .get(sourceConversationId) as { worktrees_json: string } | undefined
    if (forkRow) {
      const entries = parseJson<
        Array<{ projectId?: unknown; worktreePath?: unknown }>
      >(forkRow.worktrees_json, [])
      const entry = Array.isArray(entries)
        ? entries.find((item) => item && item.projectId === project.id)
        : undefined
      if (typeof entry?.worktreePath === 'string' && fs.existsSync(path.join(entry.worktreePath, '.git'))) {
        const head = await resolveWorktreeHeadCommit(entry.worktreePath)
        if (head) return head
      }
    }
    if (sourceSpaceId) {
      const spaceWorktree = this.db
        .prepare(
          'SELECT worktree_path FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?',
        )
        .get(sourceSpaceId, project.id) as { worktree_path: string } | undefined
      if (
        spaceWorktree?.worktree_path &&
        fs.existsSync(path.join(spaceWorktree.worktree_path, '.git'))
      ) {
        const head = await resolveWorktreeHeadCommit(spaceWorktree.worktree_path)
        if (head) return head
      }
    }
    return resolveProjectHeadCommit(project)
  }

  private upsertSpaceWorktree(
    spaceId: string,
    worktree: PreparedSpaceWorktree,
    now: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO studio_space_worktrees(
           space_id, project_id, worktree_path, branch, base_commit, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id, project_id) DO UPDATE SET
           worktree_path = excluded.worktree_path,
           branch = excluded.branch,
           base_commit = excluded.base_commit,
           created_at = excluded.created_at`,
      )
      .run(
        spaceId,
        worktree.projectId,
        worktree.worktreePath,
        worktree.branch,
        worktree.baseCommit,
        now,
      )
    // Mirror legacy space worktrees into v31 studio_workspace_worktrees so the
    // new workspace/fleet read model sees them without losing old API behavior.
    this.db
      .prepare(
        `INSERT INTO studio_workspace_worktrees(
           id, space_id, project_id, path, branch, base_commit, kind, owner_session_id,
           parent_worktree_id, display_name, labels_json, comment, created_at, removed_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'member', NULL, NULL, NULL, '[]', '', ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           space_id = excluded.space_id,
           project_id = excluded.project_id,
           path = excluded.path,
           branch = excluded.branch,
           base_commit = excluded.base_commit,
           kind = 'member',
           removed_at = NULL,
           created_at = excluded.created_at`,
      )
      .run(
        `legacy:${spaceId}:${worktree.projectId}`,
        spaceId,
        worktree.projectId,
        worktree.worktreePath,
        worktree.branch,
        worktree.baseCommit,
        now,
      )
  }

  private retireBindingsForSpaceWorktrees(
    conversationId: string,
    spaceId: string,
    members: ValidatedSpaceMember[],
  ): void {
    for (const member of members) {
      if (member.treeMode !== 'space') continue
      const worktree = this.db
        .prepare(
          'SELECT worktree_path FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?',
        )
        .get(spaceId, member.projectId) as { worktree_path: string } | undefined
      if (!worktree) {
        throw worktreeError(
          'STUDIO_SPACE_WORKTREE_MISSING',
          `空间 ${spaceId} 的项目 ${member.projectId} 缺少独立工作树记录。`,
          `Space ${spaceId} is missing its independent worktree for project ${member.projectId}.`,
          { spaceId, projectId: member.projectId },
        )
      }
      const bindings = this.db
        .prepare(
          `SELECT id, worktree_path FROM harness_bindings
           WHERE work_conversation_id = ? AND project_id = ? AND state = 'active'`,
        )
        .all(conversationId, member.projectId) as Array<{
        id: string
        worktree_path: string | null
      }>
      for (const binding of bindings) {
        if (!binding.worktree_path || !sameComparablePath(binding.worktree_path, worktree.worktree_path)) {
          this.db
            .prepare("UPDATE harness_bindings SET state = 'incompatible' WHERE id = ?")
            .run(binding.id)
        }
      }
    }
  }

  private validateMembers(
    members: Array<{ projectId: string; target: StudioTargetKey; treeMode: StudioSpaceTreeMode }>,
  ): ValidatedSpaceMember[] {
    const seen = new Set<string>()
    for (const member of members) {
      if (seen.has(member.projectId)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `项目 ${member.projectId} 在成员列表中重复。`,
          `Project ${member.projectId} appears more than once.`,
          { projectId: member.projectId },
        )
      }
      seen.add(member.projectId)
    }
    seedStudioCatalog(this.db)
    const projectQuery = this.db.prepare(
      'SELECT id, code, name, allowed_harnesses_json, default_agent_id FROM projects WHERE id = ?',
    )
    const targetQuery = this.db.prepare(
      'SELECT kind, id, version, name, bio, enabled, config_json FROM studio_targets WHERE kind = ? AND id = ? AND version = ?',
    )
    const customAgentQuery = this.db.prepare('SELECT enabled FROM custom_agents WHERE id = ?')
    return members.map((member) => {
      const project = projectQuery.get(member.projectId) as
        | {
            id: string
            code: string
            name: string
            allowed_harnesses_json: string | null
            default_agent_id: string | null
          }
        | undefined
      if (!project) {
        throw targetScopeMismatch(
          `项目 ${member.projectId} 不存在。`,
          `Project ${member.projectId} was not found.`,
          { projectId: member.projectId },
        )
      }
      if (
        member.target.kind !== 'agent' &&
        member.target.kind !== 'engine' &&
        member.target.kind !== 'bot'
      ) {
        throw targetScopeMismatch(
          `空间成员只能选择启用的 Bot、Agent 或引擎，不能使用 ${member.target.kind}。`,
          `Space members must use an enabled Bot, agent or engine target, not ${member.target.kind}.`,
          { projectId: project.id, target: member.target },
        )
      }
      const target = targetQuery.get(
        member.target.kind,
        member.target.id,
        member.target.version,
      ) as TargetRow | undefined
      if (!target || Number(target.enabled) !== 1) {
        throw targetScopeMismatch(
          `目标 ${member.target.kind}:${member.target.id}@${member.target.version} 不存在或未启用。`,
          `Target ${member.target.kind}:${member.target.id}@${member.target.version} is missing or disabled.`,
          { projectId: project.id, target: member.target },
        )
      }
      const config = parseJson<{ routes?: unknown; harness?: unknown }>(target.config_json, {})
      const routes = Array.isArray(config.routes)
        ? config.routes.filter((route): route is string => typeof route === 'string')
        : []
      const requiredRoute = target.kind === 'bot' ? 'reply' : 'task'
      if (routes.length > 0 && !routes.includes(requiredRoute)) {
        throw targetScopeMismatch(
          target.kind === 'bot'
            ? `Bot ${target.name} 未开放普通回复路线，不能作为空间成员。`
            : `目标 ${member.target.kind}:${member.target.id}@${member.target.version} 未开放任务路线，不能作为空间成员。`,
          target.kind === 'bot'
            ? `Bot ${target.name} does not allow the reply route and cannot be a space member.`
            : `Target ${member.target.kind}:${member.target.id}@${member.target.version} does not allow the task route.`,
          { projectId: project.id, target: member.target, routes },
        )
      }
      if (target.kind === 'engine') {
        const harness = typeof config.harness === 'string' ? config.harness.trim() : ''
        const allowedHarnesses = parseJson<unknown[]>(project.allowed_harnesses_json, []).filter(
          (entry): entry is string => typeof entry === 'string',
        )
        if (!harness) {
          throw targetScopeMismatch(
            `引擎目标 ${target.id} 缺少可校验的 harness 配置。`,
            `Engine target ${target.id} has no harness configured for authorization.`,
            { projectId: project.id, target: member.target },
          )
        }
        if (allowedHarnesses.length > 0 && !allowedHarnesses.includes(harness)) {
          throw targetScopeMismatch(
            `项目 ${project.code} 不允许使用引擎 ${harness}。`,
            `Project ${project.code} does not allow engine ${harness}.`,
            { projectId: project.id, harness, allowedHarnesses, target: member.target },
          )
        }
      } else if (target.kind === 'agent') {
        if (project.default_agent_id && project.default_agent_id !== target.id) {
          throw targetScopeMismatch(
            `项目 ${project.code} 已绑定其他默认智能体 ${project.default_agent_id}，不能授权 ${target.id}。`,
            `Project ${project.code} is bound to agent ${project.default_agent_id}, not ${target.id}.`,
            {
              projectId: project.id,
              defaultAgentId: project.default_agent_id,
              target: member.target,
            },
          )
        }
        const customAgent = customAgentQuery.get(target.id) as { enabled: number | bigint } | undefined
        if (customAgent && Number(customAgent.enabled) !== 1) {
          throw targetScopeMismatch(
            `智能体 ${target.id} 已停用，不能作为空间成员。`,
            `Agent ${target.id} is disabled and cannot be a space member.`,
            { projectId: project.id, target: member.target },
          )
        }
      }
      return {
        projectId: project.id,
        target: {
          kind: target.kind as StudioTargetKind,
          id: target.id,
          version: Number(target.version),
        },
        treeMode: member.treeMode,
        targetName: target.name.trim() || target.id,
        targetBio: target.bio.trim(),
        projectCode: project.code,
        projectName: project.name,
      }
    })
  }

  private validateCoordinatorTarget(raw: StudioTargetKey | null | undefined): StudioTargetKey | null {
    if (raw === undefined || raw === null) return null
    if (raw.kind === 'team') {
      seedStudioCatalog(this.db)
      const teamTarget = this.db
        .prepare(
          `SELECT version, enabled FROM studio_targets
           WHERE kind = 'team' AND id = ? AND version = ?`,
        )
        .get(raw.id, raw.version) as { version: number | bigint; enabled: number | bigint } | undefined
      if (raw.id !== 'matrix' || !teamTarget || Number(teamTarget.enabled) !== 1) {
        throw targetScopeMismatch(
          `未知的团队协调员目标 ${raw.kind}:${raw.id}@${raw.version}。`,
          `Unknown team coordinator target ${raw.kind}:${raw.id}@${raw.version}.`,
          { target: raw, field: 'coordinator' },
        )
      }
      return { kind: 'team', id: raw.id, version: Number(teamTarget.version) }
    }
    if (raw.kind !== 'bot' && raw.kind !== 'agent') {
      throw targetScopeMismatch(
        `协调员只能选择 Matrix、Bot 或 Agent，不能使用 ${raw.kind}。`,
        `A coordinator must be Matrix, a Bot or an Agent, not ${raw.kind}.`,
        { target: raw, field: 'coordinator' },
      )
    }
    seedStudioCatalog(this.db)
    const target = this.db
      .prepare(
        `SELECT kind, id, version, enabled, config_json FROM studio_targets
         WHERE kind = ? AND id = ? AND version = ?`,
      )
      .get(raw.kind, raw.id, raw.version) as TargetRow | undefined
    if (!target || Number(target.enabled) !== 1) {
      throw targetScopeMismatch(
        `协调员目标 ${raw.kind}:${raw.id}@${raw.version} 不存在或未启用。`,
        `Coordinator target ${raw.kind}:${raw.id}@${raw.version} is missing or disabled.`,
        { target: raw, field: 'coordinator' },
      )
    }
    const config = parseJson<{ routes?: unknown }>(target.config_json, {})
    const routes = Array.isArray(config.routes)
      ? config.routes.filter((route): route is string => typeof route === 'string')
      : []
    if (routes.length > 0 && !routes.includes('reply')) {
      throw targetScopeMismatch(
        `协调员 ${target.id} 未开放普通回复路线，不能担任协调员。`,
        `Coordinator ${target.id} does not allow the reply route.`,
        { target: raw, routes, field: 'coordinator' },
      )
    }
    return {
      kind: target.kind as StudioTargetKind,
      id: target.id,
      version: Number(target.version),
    }
  }

  private insertSpaceMember(spaceId: string, member: ValidatedSpaceMember): void {
    this.db
      .prepare(
        `INSERT INTO studio_space_members(space_id, project_id, target_json, tree_mode)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        spaceId,
        member.projectId,
        JSON.stringify({
          kind: member.target.kind,
          id: member.target.id,
          version: member.target.version,
        }),
        member.treeMode,
      )
  }

  private insertConversationMember(
    conversationId: string,
    member: ValidatedSpaceMember,
    now: string,
  ): string {
    let customAgentId: string | null = null
    if (member.target.kind === 'agent') {
      const agent = this.db
        .prepare('SELECT id FROM custom_agents WHERE id = ?')
        .get(member.target.id) as { id: string } | undefined
      if (agent) customAgentId = agent.id
    }
    const id = makeId('MEM')
    const roleLabel =
      member.projectCode.trim() || member.targetBio || member.target.id
    this.db
      .prepare(
        `INSERT INTO work_conversation_members(
          id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state,
          target_kind, target_id, target_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        conversationId,
        member.projectId,
        customAgentId,
        member.targetName,
        roleLabel,
        member.target.kind,
        member.target.id,
        member.target.version,
        now,
        now,
      )
    return id
  }

  private updateConversationMemberTarget(
    memberId: string,
    member: ValidatedSpaceMember,
    now: string,
  ): void {
    let customAgentId: string | null = null
    if (member.target.kind === 'agent') {
      const agent = this.db
        .prepare('SELECT id FROM custom_agents WHERE id = ?')
        .get(member.target.id) as { id: string } | undefined
      if (agent) customAgentId = agent.id
    }
    this.db
      .prepare(
        `UPDATE work_conversation_members
         SET custom_agent_id = ?, display_name = ?, role_label = ?, target_kind = ?,
             target_id = ?, target_version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        customAgentId,
        member.targetName,
        member.projectCode.trim() || member.targetBio || member.target.id,
        member.target.kind,
        member.target.id,
        member.target.version,
        now,
        memberId,
      )
  }

  private appendSpaceBindingItem(
    conversationId: string,
    space: SpaceRow,
    addedProjectIds: string[],
    now: string,
  ): WorkConversationItem {
    const maxRow = this.db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?',
      )
      .get(conversationId) as { seq: number | bigint }
    const id = makeId('ITM')
    const seq = Number(maxRow.seq) + 1
    const sourceKey = `studio:space_binding:${space.id}:${id}`
    const payload = {
      spaceId: space.id,
      spaceVersion: Number(space.version),
      exchangeDir: space.exchange_dir,
      addedProjectIds,
      coordinator: space.coordinator_json
        ? parseJson<Partial<StudioTargetKey>>(space.coordinator_json, {})
        : null,
      source: 'studio',
    }
    this.db
      .prepare(
        `INSERT INTO work_conversation_items(
          id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
          payload_json, item_revision, created_at, updated_at
        ) VALUES (?, ?, ?, 'system', 'space_binding', ?, ?, 'user', ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        conversationId,
        seq,
        space.id,
        sourceKey,
        `绑定空间 ${space.name}。`,
        JSON.stringify(payload),
        now,
        now,
      )
    const row = this.db
      .prepare('SELECT * FROM work_conversation_items WHERE id = ?')
      .get(id) as unknown as ItemRow
    return mapItem(row)
  }

  private hasInFlightWork(conversationId: string): boolean {
    const pendingInput = this.db
      .prepare(
        `SELECT 1 AS hit FROM user_input_queue
         WHERE work_conversation_id = ? AND state IN ('accepted','queued','delivered') LIMIT 1`,
      )
      .get(conversationId)
    if (pendingInput) return true
    const activeGeneration = this.db
      .prepare(
        `SELECT 1 AS hit FROM studio_generations
         WHERE cid = ? AND state IN ('queued','streaming','stopping') LIMIT 1`,
      )
      .get(conversationId)
    if (activeGeneration) return true
    const activeRun = this.db
      .prepare(
        `SELECT 1 AS hit FROM runs run
         JOIN mission_links link ON link.mission_id = run.mission_id
         WHERE link.work_conversation_id = ?
           AND run.state IN ('queued','running','paused','blocked','waiting') LIMIT 1`,
      )
      .get(conversationId)
    if (activeRun) return true
    const coordinator = this.db
      .prepare(
        `SELECT 1 AS hit FROM conversation_coordinator_states
         WHERE work_conversation_id = ? AND state IN ('active','waiting') LIMIT 1`,
      )
      .get(conversationId)
    return !!coordinator
  }

  private membersFor(conversationId: string): ConversationMember[] {
    const rows = this.db
      .prepare(
        `SELECT member.*, project.code AS project_code, project.name AS project_name
         FROM work_conversation_members member
         JOIN projects project ON project.id = member.project_id
         WHERE member.work_conversation_id = ?
         ORDER BY member.created_at ASC, member.rowid ASC`,
      )
      .all(conversationId) as unknown as MemberRow[]
    return rows.map(mapMember)
  }

  private memberRows(spaceId: string): SpaceMemberRow[] {
    return this.db
      .prepare(
        'SELECT * FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC',
      )
      .all(spaceId) as unknown as SpaceMemberRow[]
  }

  private hydrate(row: SpaceRow): StudioSpaceItem {
    const worktrees = new Map(
      (
        this.db
          .prepare('SELECT * FROM studio_space_worktrees WHERE space_id = ?')
          .all(row.id) as unknown as SpaceWorktreeRow[]
      ).map((worktree) => [worktree.project_id, worktree]),
    )
    const members: StudioSpaceMemberItem[] = this.memberRows(row.id).map((member) => {
      const parsed = parseJson<Partial<StudioTargetKey>>(member.target_json, {})
      const treeMode: StudioSpaceTreeMode = member.tree_mode === 'space' ? 'space' : 'base'
      const worktree = treeMode === 'space' ? worktrees.get(member.project_id) : undefined
      return {
        projectId: member.project_id,
        target: {
          kind: (parsed.kind ?? 'agent') as StudioTargetKind,
          id: String(parsed.id ?? ''),
          version: Number(parsed.version ?? 1),
        },
        treeMode,
        ...(worktree
          ? {
              worktree: {
                worktreePath: worktree.worktree_path,
                branch: worktree.branch,
                baseCommit: worktree.base_commit,
                exists: fs.existsSync(path.join(worktree.worktree_path, '.git')),
              },
            }
          : {}),
      }
    })
    const coordinator = parseJson<Partial<StudioTargetKey> | null>(
      row.coordinator_json ?? null,
      null,
    )
    const coordinatorKey: StudioTargetKey | null =
      coordinator && typeof coordinator.kind === 'string' && typeof coordinator.id === 'string'
        ? {
            kind: coordinator.kind as StudioTargetKind,
            id: coordinator.id,
            version: Number(coordinator.version ?? 1),
          }
        : null
    return {
      id: row.id,
      name: row.name,
      version: Number(row.version),
      exchangeDir: row.exchange_dir,
      exchangeParentDir: row.exchange_parent_dir,
      archivedAt: row.archived_at ?? null,
      members,
      coordinator: coordinatorKey,
    }
  }

  private requireSpaceRow(spaceId: string): SpaceRow {
    const row = this.db
      .prepare('SELECT * FROM studio_spaces WHERE id = ?')
      .get(spaceId) as unknown as SpaceRow | undefined
    if (!row) throw notFound('协作空间', spaceId)
    return row
  }

  private requireActiveSpace(row: SpaceRow): void {
    if (row.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `空间 ${row.id} 已归档，只读。`,
        `Space ${row.id} is archived and read-only.`,
        { spaceId: row.id, archivedAt: row.archived_at },
      )
    }
  }

  private requireSpaceVersion(row: SpaceRow, expectedVersion: number): void {
    const currentVersion = Number(row.version)
    if (currentVersion !== expectedVersion) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `空间版本已变化（当前 ${currentVersion}）。`,
        'The space version is stale.',
        { spaceId: row.id, expectedVersion, currentVersion },
      )
    }
  }

  private spaceVersionConflict(spaceId: string, expectedVersion: number, currentVersion: number): ApiError {
    return new ApiError(
      409,
      'VERSION_CONFLICT',
      `空间版本已变化（当前 ${currentVersion}）。`,
      'The space version is stale.',
      { spaceId, expectedVersion, currentVersion },
    )
  }

  private conversationRow(conversationId: string): ConversationRow {
    const row = this.db
      .prepare('SELECT * FROM work_conversations WHERE id = ?')
      .get(conversationId) as unknown as ConversationRow | undefined
    if (!row) throw notFound('会话', conversationId)
    return row
  }

  private requireWritableConversation(row: ConversationRow): void {
    if (row.state === 'active' || row.state === 'paused') return
    throw new ApiError(
      409,
      'CONVERSATION_READ_ONLY',
      '会话已取消或归档，只读。',
      'The conversation is read-only.',
      { conversationId: row.id, state: row.state },
    )
  }

  private requireConversationRevision(row: ConversationRow, expectedRevision: number): void {
    const currentRevision = Number(row.revision)
    if (currentRevision !== expectedRevision) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `会话版本已变化（当前 ${currentRevision}）。`,
        'The conversation revision is stale.',
        { conversationId: row.id, expectedRevision, currentRevision },
      )
    }
  }
}

export function registerStudioSpaceRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  ensureStudioSpaceSchema(services.db)
  const spaces = new StudioSpaceService(services)

  app.get(`${prefix}/studio/spaces`, async () => ok(spaces.listSpaces()))

  app.post(`${prefix}/studio/spaces`, async (request, reply) =>
    withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createSpaceSchema, request.body)
      return spaces.createSpace(body)
    }),
  )

  app.get(`${prefix}/studio/spaces/:spaceId`, async (request) => {
    const { spaceId } = request.params as { spaceId: string }
    return ok(spaces.getSpace(spaceId))
  })

  app.patch(`${prefix}/studio/spaces/:spaceId`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateSpaceSchema, request.body)
      return spaces.updateSpace(spaceId, body)
    })
  })

  app.delete(`${prefix}/studio/spaces/:spaceId`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      let expectedVersion: number | undefined
      const rawBody = request.body
      if (rawBody !== undefined && rawBody !== null) {
        if (typeof rawBody === 'object' && !Array.isArray(rawBody) && Object.keys(rawBody).length === 0) {
          expectedVersion = undefined
        } else {
          expectedVersion = parseWith(deleteSpaceBodySchema, rawBody).expectedVersion
        }
      }
      if (expectedVersion === undefined) {
        const query = parseWith(deleteSpaceQuerySchema, request.query ?? {})
        expectedVersion = query.expectedVersion
      }
      if (expectedVersion === undefined) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '删除空间需要提供 expectedVersion。',
          'Deleting a space requires expectedVersion.',
        )
      }
      return spaces.deleteSpace(spaceId, expectedVersion)
    })
  })

  app.put(`${prefix}/studio/conversations/:id/space`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(bindSpaceSchema, request.body)
      return spaces.bindConversationSpace(id, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/forks`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(forkSchema, request.body)
      return spaces.forkConversation(id, body)
    })
  })
}
