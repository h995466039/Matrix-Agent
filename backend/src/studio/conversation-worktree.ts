import fs from 'node:fs'
import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import type { StudioCheckout } from '../types/studio.js'
import { isInside, parseJson, sha256 } from '../util.js'
import { sameWorktreePath, worktreeIdForPath } from './worktree-path.js'
import type { StudioForkWorktree } from './spaces.js'

type Conversation = { id: string; space_id: string | null; state?: string }
type Project = {
  id: string
  code: string
  path: string
  worktree_root: string | null
  last_commit: string
}

export interface ScopedWorktree {
  origin: 'fork' | 'space' | 'linked'
  worktreePath: string
  branch: string
  baseCommit: string
}

type ProjectRow = Project & {
  name: string
  branch: string
  writer_lock: string | null
}

export interface WorkspaceProject extends ProjectRow {
  rootKind: 'project_root' | ScopedWorktree['origin']
  worktreeId: string
  locationId: string
}

export interface VerifiedCheckout {
  projectId: string
  path: string
  branch: string
  head: string
}

export function ensureConversationWorktreeSchema(db: RelayDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_conversation_worktrees (
      conversation_id TEXT PRIMARY KEY REFERENCES work_conversations(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id),
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_commit TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_studio_conversation_worktrees_project
      ON studio_conversation_worktrees(project_id);
  `)
}

function hasTable(db: RelayDatabase, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

export function linkedCheckout(db: RelayDatabase, conversationId: string): VerifiedCheckout | undefined {
  if (!hasTable(db, 'studio_conversation_worktrees')) return undefined
  return db.prepare(
    `SELECT project_id AS projectId, worktree_path AS path, branch, base_commit AS head
     FROM studio_conversation_worktrees WHERE conversation_id = ?`,
  ).get(conversationId) as VerifiedCheckout | undefined
}

/** History branches share their source checkout. An explicit fork supplies fresh trees. */
export function forkCheckouts(db: RelayDatabase, conversationId: string) {
  if (!hasTable(db, 'studio_forks')) return []
  const fork = db.prepare('SELECT worktrees_json FROM studio_forks WHERE conversation_id = ?')
    .get(conversationId) as { worktrees_json: string } | undefined
  if (!fork) return []
  const entries = parseJson<StudioForkWorktree[] | null>(fork.worktrees_json, null)
  if (!Array.isArray(entries) || entries.some((item) => !item || typeof item.projectId !== 'string')) {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', '派生会话的工作树记录已损坏。',
      'The conversation has invalid fork metadata.', { conversationId })
  }
  return entries
}

// A fork owns its checkouts even when it inherited the parent's space.
function lookupWorktree(db: RelayDatabase, conversation: Conversation, project: Project): ScopedWorktree | null {
  const entries = forkCheckouts(db, conversation.id)
  if (entries.length > 0) {
    const entry = entries.find((item) => item && item.projectId === project.id)
    const worktreePath =
      typeof entry?.worktreePath === 'string' ? entry.worktreePath.trim() : ''
    const branch = typeof entry?.branch === 'string' ? entry.branch.trim() : ''
    const baseCommit = typeof entry?.baseCommit === 'string' ? entry.baseCommit.trim() : ''
    if (!entry || !worktreePath || !branch) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `派生会话 ${conversation.id} 缺少项目 ${project.code} 的独立工作树记录；不能回退到主工作树执行。`,
        `Forked conversation ${conversation.id} is missing its independent worktree for project ${project.code}; refusing to fall back to the main worktree.`,
        {
          reason: 'STUDIO_FORK_WORKTREE_MISSING',
          conversationId: conversation.id,
          projectId: project.id,
          worktrees: entries.length,
        },
      )
    }
    return {
      origin: 'fork',
      worktreePath,
      branch,
      baseCommit: baseCommit || project.last_commit,
    }
  }
  const linked = linkedCheckout(db, conversation.id)
  if (linked?.projectId === project.id) {
    if (conversation.state === 'archived' || conversation.state === 'canceled') {
      throw new ApiError(409, 'CONVERSATION_READ_ONLY', '该会话已释放关联工作树。',
        'This conversation has released its checkout.', { conversationId: conversation.id, projectId: project.id })
    }
    return { origin: 'linked', worktreePath: linked.path, branch: linked.branch, baseCommit: linked.head }
  }
  if (
    conversation.space_id &&
    hasTable(db, 'studio_space_members') &&
    hasTable(db, 'studio_space_worktrees')
  ) {
    const spaceMember = db
      .prepare('SELECT tree_mode FROM studio_space_members WHERE space_id = ? AND project_id = ?')
      .get(conversation.space_id, project.id) as { tree_mode: string } | undefined
    if (spaceMember?.tree_mode === 'space') {
      const row = db
        .prepare(
          `SELECT worktree_path, branch, base_commit FROM studio_space_worktrees
           WHERE space_id = ? AND project_id = ?`,
        )
        .get(conversation.space_id, project.id) as
        | { worktree_path: string; branch: string; base_commit: string }
        | undefined
      if (!row || !row.worktree_path || !row.branch) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `空间 ${conversation.space_id} 的项目 ${project.code} 配置为独立工作树，但工作树记录缺失；请编辑空间以重建工作树。`,
          `Space ${conversation.space_id} configures project ${project.code} as treeMode="space" but its worktree record is missing; edit the space to recreate it.`,
          {
            reason: 'STUDIO_SPACE_WORKTREE_MISSING',
            conversationId: conversation.id,
            spaceId: conversation.space_id,
            projectId: project.id,
          },
        )
      }
      return {
        origin: 'space',
        worktreePath: row.worktree_path,
        branch: row.branch,
        baseCommit: row.base_commit || project.last_commit,
      }
    }
  }
  return null
}

function assertUsable(
  conversationId: string,
  project: Project,
  scoped: ScopedWorktree,
  defaultRoot?: string,
): void {
  const isFork = scoped.origin === 'fork'
  const isLinked = scoped.origin === 'linked'
  const reason = 'STUDIO_' + scoped.origin.toUpperCase() + '_WORKTREE_MISSING'
  const missingMessage = isFork
    ? `派生会话 ${conversationId} 的独立工作树缺失或无效：${scoped.worktreePath}`
    : `${isLinked ? '会话' : '空间'}独立工作树缺失或无效：${scoped.worktreePath}`
  const missingMessageEn = isFork
    ? `The independent fork worktree for conversation ${conversationId} is missing or invalid: ${scoped.worktreePath}`
    : `The independent ${scoped.origin} worktree is missing or invalid: ${scoped.worktreePath}`
  const fail = (extra: Record<string, unknown> = {}): never => {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', missingMessage, missingMessageEn, {
      reason,
      conversationId,
      projectId: project.id,
      worktreePath: scoped.worktreePath,
      branch: scoped.branch,
      ...extra,
    })
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(scoped.worktreePath)
  } catch {
    return fail({ reason: 'missing' })
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail({ reason: 'not_directory' })
  if (!fs.existsSync(path.join(scoped.worktreePath, '.git'))) fail({ reason: 'not_git_worktree' })
  let real: string
  let projectReal: string
  try {
    real = fs.realpathSync.native(path.resolve(scoped.worktreePath))
    projectReal = fs.realpathSync.native(path.resolve(project.path))
  } catch {
    return fail({ reason: 'unresolvable' })
  }
  if (sameWorktreePath(real, projectReal) || isInside(projectReal, real)) {
    fail({ reason: 'project_root_overlap' })
  }
  const rootRaw = project.worktree_root?.trim() || defaultRoot
  if (!rootRaw) return fail({ reason: 'missing_worktree_root' })
  let rootReal = path.resolve(rootRaw)
  try {
    rootReal = fs.realpathSync.native(rootReal)
  } catch {
    // Keep resolved root when it does not exist yet.
  }
  if (!isInside(rootReal, real) || sameWorktreePath(rootReal, real)) {
    fail({ reason: 'outside_worktree_root', worktreeRoot: rootReal })
  }
}

// Capture the branch at enqueue time. Keep the stored binding for an offline tree
// so dispatch can reject it with a receipt, just like other unavailable targets.
export function snapshotConversationWorktree(db: RelayDatabase, conversation: Conversation, project: Project) {
  const scoped = lookupWorktree(db, conversation, project)
  if (!scoped) return null
  return { ...scoped, branch: currentBranch(project.path, scoped.worktreePath, scoped.branch) }
}

// Tool actions, queued inputs and approved plan steps must all see the same frozen binding.
export function resolveConversationCheckout(
  db: RelayDatabase,
  conversation: Conversation,
  project: Project,
  defaultRoot?: string,
) {
  const scoped = lookupWorktree(db, conversation, project)
  let version: number | null = null
  if (conversation.space_id && scoped?.origin !== 'fork') {
    const binding = conversationSpaceBinding(db, conversation.id, conversation.space_id)
    if (binding && (binding.archived_at || binding.version !== binding.space_version)) {
      throw new ApiError(409, 'VERSION_CONFLICT', '协作空间已变化，请重新确认会话绑定。',
        'The collaboration space changed. Confirm the conversation binding again.',
        { reason: 'workspace_changed', conversationId: conversation.id, projectId: project.id })
    }
    version = binding?.version ?? null
  }
  if (!scoped) return { worktree: null, version }
  assertUsable(conversation.id, project, scoped, defaultRoot)
  const branch = currentBranch(project.path, scoped.worktreePath, '')
  if (!branch || branch.startsWith('HEAD · ')) {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', '会话工作树已失效或处于分离状态，请检查分支。',
      'The selected worktree is invalid or its HEAD is detached.', { conversationId: conversation.id, projectId: project.id })
  }
  return { worktree: { ...scoped, branch }, version }
}

function metadata(file: string): string {
  const stat = fs.lstatSync(file)
  return stat.isFile() && stat.size <= 4096 ? fs.readFileSync(file, 'utf8').trim() : ''
}

function gitDirectory(root: string): string | null {
  const marker = path.join(root, '.git')
  if (fs.lstatSync(marker).isDirectory()) return marker
  const pointer = metadata(marker)
  if (!pointer.startsWith('gitdir: ')) return null
  const directory = fs.realpathSync.native(path.resolve(root, pointer.slice(8)))
  return fs.lstatSync(directory).isDirectory() ? directory : null
}

// Reading HEAD avoids spawning Git for every folder expansion. The registered project
// may itself be a linked checkout, in which case its gitdir points to a commondir.
function currentBranch(projectPath: string, root: string, fallback: string): string {
  try {
    const directory = gitDirectory(root)
    if (!directory) return fallback
    if (!sameWorktreePath(projectPath, root)) {
      const projectDirectory = gitDirectory(projectPath)
      if (!projectDirectory) return fallback
      const commonFile = path.join(projectDirectory, 'commondir')
      const common = fs.existsSync(commonFile)
        ? fs.realpathSync.native(path.resolve(projectDirectory, metadata(commonFile)))
        : projectDirectory
      if (!sameWorktreePath(path.dirname(directory), path.join(common, 'worktrees'))) return fallback
      const backlink = metadata(path.join(directory, 'gitdir'))
      if (!backlink || !sameWorktreePath(path.resolve(directory, backlink), path.join(root, '.git'))) return fallback
    }
    const head = metadata(path.join(directory, 'HEAD'))
    if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length)
    if (/^[a-f0-9]{40,64}$/i.test(head)) return 'HEAD · ' + head.slice(0, 10)
  } catch {
    // A registered project may be offline or have no local Git metadata.
  }
  return fallback
}

export function requireMemberProject(db: RelayDatabase, conversationId: string, projectId: string) {
  const project = db.prepare(
    'SELECT id, code, name, path, branch, worktree_root, last_commit, writer_lock FROM projects WHERE id = ?',
  ).get(projectId) as ProjectRow | undefined
  if (!project) throw notFound('项目', projectId)
  const conversation = db.prepare(
    `SELECT c.id, c.space_id, c.state FROM work_conversations c
     JOIN work_conversation_members m ON m.work_conversation_id = c.id
     WHERE c.id = ? AND m.project_id = ?`,
  ).get(conversationId, projectId) as Conversation | undefined
  if (!conversation) {
    throw new ApiError(
      422, 'TARGET_SCOPE_MISMATCH',
      `项目 ${projectId} 不在会话 ${conversationId} 的范围内。`,
      `Project ${projectId} is outside conversation ${conversationId}.`,
      { conversationId, projectId },
    )
  }
  return { project, conversation }
}

export function conversationSpaceBinding(db: RelayDatabase, conversationId: string, spaceId: string | null) {
  if (!spaceId || !hasTable(db, 'studio_conversation_spaces')) return undefined
  return db.prepare(
    `SELECT b.space_version, s.version, s.archived_at FROM studio_conversation_spaces b
     LEFT JOIN studio_spaces s ON s.id = b.space_id WHERE b.conversation_id = ? AND b.space_id = ?`,
  ).get(conversationId, spaceId) as
    | { space_version: number; version: number | null; archived_at: string | null }
    | undefined
}

// A location ID is an optimistic concurrency check, never a path supplied by the UI.
export function conversationProject(
  db: RelayDatabase,
  conversationId: string,
  projectId: string,
): WorkspaceProject {
  const { project, conversation } = requireMemberProject(db, conversationId, projectId)
  const { worktree: scoped, version } = resolveConversationCheckout(db, conversation, project)
  const root = scoped?.worktreePath ?? project.path
  const branch = scoped?.branch ?? currentBranch(project.path, root, project.branch)
  const worktreeId = scoped ? worktreeIdForPath(root) : 'main'
  const locationId = sha256(JSON.stringify([projectId, root, branch, conversation.space_id, version]))
  return { ...project, path: root, branch, rootKind: scoped?.origin ?? 'project_root', worktreeId, locationId }
}

// Both the model's overview and the Studio status bar describe the same active checkout.
// Unavailable members must not prevent reading the conversation or recovering an edit.
export function conversationCheckoutView(db: RelayDatabase, conversationId: string, projectId: string): StudioCheckout {
  try {
    const { branch, rootKind, locationId, worktreeId } = conversationProject(db, conversationId, projectId)
    return { projectId, branch, rootKind, locationId, worktreeId }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return { projectId, rootKind: 'unavailable', branch: '' }
  }
}

export function checkWorkspaceLocation(project: WorkspaceProject, expectedLocationId?: string): void {
  if (expectedLocationId && expectedLocationId !== project.locationId) {
    throw new ApiError(409, 'VERSION_CONFLICT',
      '工作树或分支已变化，操作已停止。请核对项目和分支后重试。',
      'The workspace changed. Check the original worktree before continuing.',
      { reason: 'workspace_changed', projectId: project.id })
  }
}
