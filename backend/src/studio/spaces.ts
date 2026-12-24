import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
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
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'

export type StudioSpaceTreeMode = 'base' | 'space'

export interface StudioSpaceMemberItem {
  projectId: string
  target: StudioTargetKey
  treeMode: StudioSpaceTreeMode
}

export interface StudioSpaceItem {
  id: string
  name: string
  version: number
  exchangeDir: string
  exchangeParentDir: string
  archivedAt: string | null
  members: StudioSpaceMemberItem[]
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
}

interface SpaceRow {
  id: string
  name: string
  exchange_parent_dir: string
  exchange_dir: string
  version: number | bigint
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface SpaceMemberRow {
  space_id: string
  project_id: string
  target_json: string
  tree_mode: string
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
  updated_at TEXT NOT NULL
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
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_conversation_spaces_space
  ON studio_conversation_spaces(space_id);

CREATE TABLE IF NOT EXISTS studio_forks (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  worktrees_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_forks_parent ON studio_forks(parent_id);
`)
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
  })
  .strict()

const updateSpaceSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    members: membersSchema.optional(),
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

function validateExchangeParentDir(raw: string): string {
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

function assertExchangeDirAllowed(db: RelayDatabase, exchangeDir: string): void {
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

function ensureDirectorySafe(dir: string): void {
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

/**
 * Forking is only truthful once every member repository gets its own Git
 * worktree/branch. Until that exists, never copy the source conversation's
 * worktree paths into a new conversation: reject explicitly so callers cannot
 * mistake metadata copying for an isolated fork.
 */
const FORK_WORKTREE_IMPLEMENTED = false
// Space independent worktrees are also not implemented yet. Until they are,
// treeMode="space" must be rejected on create/update/bind so API callers
// cannot mistake persisted configuration for real isolation.
const SPACE_WORKTREE_IMPLEMENTED = false

function forkUnavailableError(): ApiError {
  return new ApiError(
    422,
    'STUDIO_FEATURE_DISABLED',
    '独立工作树派生尚未实现，当前禁止派生会话，以免复用原工作树路径造成隔离假象。',
    'Forking is disabled until independent worktrees per repository are implemented; the source worktrees are never reused.',
    {
      feature: 'fork',
      operation: 'forkConversation',
      capabilityEnabled: STUDIO_FEATURES.fork,
      worktreeImplemented: FORK_WORKTREE_IMPLEMENTED,
    },
  )
}

function spaceWorktreeUnavailableError(
  operation: 'createSpace' | 'updateSpace' | 'bindConversationSpace',
  extra: { projectId?: string; spaceId?: string } = {},
): ApiError {
  const legacyBinding = operation === 'bindConversationSpace'
  return new ApiError(
    422,
    'STUDIO_FEATURE_DISABLED',
    legacyBinding
      ? `空间 ${extra.spaceId ?? ''} 含有旧版 treeMode=space 配置，独立工作树尚未实现，不能绑定为已隔离空间；请先将所有成员改回 base。`
      : '空间独立工作树尚未实现，当前禁止创建或变更为 treeMode=space；请使用 base（主工作树）。',
    legacyBinding
      ? `Space ${extra.spaceId ?? ''} contains legacy treeMode="space" members while independent worktrees are not implemented; change all members to "base" before binding.`
      : 'Independent space worktrees are not implemented; treeMode "space" is rejected until real per-repository worktrees exist. Use "base".',
    {
      feature: 'spaceWorktree',
      operation,
      capabilityEnabled: false,
      worktreeImplemented: SPACE_WORKTREE_IMPLEMENTED,
      ...extra,
    },
  )
}

function isRelayDatabase(value: StudioSpaceServiceDeps | RelayDatabase): value is RelayDatabase {
  return typeof (value as RelayDatabase).prepare === 'function'
}

export class StudioSpaceService {
  private readonly db: RelayDatabase
  private readonly events?: EventBus

  constructor(deps: StudioSpaceServiceDeps | RelayDatabase, events?: EventBus) {
    if (isRelayDatabase(deps)) {
      this.db = deps
      this.events = events
    } else {
      this.db = deps.db
      this.events = deps.events
    }
    ensureStudioSpaceSchema(this.db)
  }

  listSpaces(): { items: StudioSpaceItem[]; nextCursor: null } {
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_spaces WHERE archived_at IS NULL
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as unknown as SpaceRow[]
    return { items: rows.map((row) => this.hydrate(row)), nextCursor: null }
  }

  getSpace(spaceId: string): { item: StudioSpaceItem } {
    return { item: this.hydrate(this.requireSpaceRow(spaceId)) }
  }

  createSpace(input: {
    name: string
    exchangeParentDir: string
    members: Array<{ projectId: string; target: StudioTargetKey; treeMode: StudioSpaceTreeMode }>
  }): { item: StudioSpaceItem } {
    this.assertSpaceTreeModesSupported(input.members, 'createSpace')
    const validated = this.validateMembers(input.members)
    const exchangeParentDir = validateExchangeParentDir(input.exchangeParentDir)
    const id = makeId('SPC')
    const exchangeDir = path.join(exchangeParentDir, id, 'exchange')
    if (!insidePath(exchangeParentDir, exchangeDir) || samePath(exchangeParentDir, exchangeDir)) {
      throw pathNotAllowed()
    }
    assertExchangeDirAllowed(this.db, exchangeDir)
    const now = nowIso()
    const item = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_spaces(
             id, name, exchange_parent_dir, exchange_dir, version, archived_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 1, NULL, ?, ?)`,
        )
        .run(id, input.name, exchangeParentDir, exchangeDir, now, now)
      for (const member of validated) this.insertSpaceMember(id, member)
      ensureDirectorySafe(exchangeDir)
      return this.hydrate(this.requireSpaceRow(id))
    })
    this.events?.emit('space.updated', { space: item }, {})
    return { item }
  }

  updateSpace(
    spaceId: string,
    input: {
      expectedVersion: number
      name?: string
      members?: Array<{ projectId: string; target: StudioTargetKey; treeMode: StudioSpaceTreeMode }>
    },
  ): { item: StudioSpaceItem } {
    if (input.name === undefined && input.members === undefined) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '更新空间至少需要提供 name 或 members。',
        'Updating a space requires name or members.',
      )
    }
    if (input.members) this.assertSpaceTreeModesSupported(input.members, 'updateSpace')
    const validated = input.members ? this.validateMembers(input.members) : null
    const now = nowIso()
    const item = this.db.transaction(() => {
      const current = this.requireSpaceRow(spaceId)
      this.requireActiveSpace(current)
      this.requireSpaceVersion(current, input.expectedVersion)
      if (validated) {
        this.db.prepare('DELETE FROM studio_space_members WHERE space_id = ?').run(spaceId)
        for (const member of validated) this.insertSpaceMember(spaceId, member)
      }
      this.db
        .prepare(
          'UPDATE studio_spaces SET name = ?, version = version + 1, updated_at = ? WHERE id = ?',
        )
        .run(input.name ?? current.name, now, spaceId)
      return this.hydrate(this.requireSpaceRow(spaceId))
    })
    this.events?.emit('space.updated', { space: item }, {})
    return { item }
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

  bindConversationSpace(
    conversationId: string,
    input: {
      expectedConversationRevision: number
      space: { id: string; version: number } | null
    },
  ): {
    conversation: WorkConversation
    members: ConversationMember[]
    space: StudioSpaceItem | null
  } {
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
    const legacySpaceMember = hydratedSpace.members.find((member) => member.treeMode === 'space')
    if (legacySpaceMember && !SPACE_WORKTREE_IMPLEMENTED) {
      throw spaceWorktreeUnavailableError('bindConversationSpace', {
        spaceId: requestedSpace.id,
        projectId: legacySpaceMember.projectId,
      })
    }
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

    const result = this.db.transaction(() => {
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
      const existingProjectIds = new Set(existingMembers.map((member) => member.project_id))
      const added = validated.filter((member) => !existingProjectIds.has(member.projectId))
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
      for (const member of added) this.insertConversationMember(conversationId, member, now)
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
             conversation_id, space_id, space_version, exchange_dir, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             space_id = excluded.space_id,
             space_version = excluded.space_version,
             exchange_dir = excluded.exchange_dir,
             updated_at = excluded.updated_at`,
        )
        .run(conversationId, spaceRow.id, Number(spaceRow.version), spaceRow.exchange_dir, now, now)
      const item = this.appendSpaceBindingItem(
        conversationId,
        spaceRow,
        added.map((member) => member.projectId),
        now,
      )
      return { row: this.conversationRow(conversationId), space: this.hydrate(spaceRow), item }
    })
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

  forkConversation(
    conversationId: string,
    input: {
      expectedConversationRevision: number
      throughSeq: number
      title?: string
    },
  ): {
    conversation: WorkConversation
    parentId: string
    throughSeq: number
    worktrees: StudioForkWorktree[]
  } {
    // Preserve the Studio-vs-legacy protocol boundary before rejecting the
    // operation; legacy callers still get CONVERSATION_MODE_MISMATCH.
    requireStudioConversationRow(this.db, conversationId)
    void input
    throw forkUnavailableError()
  }

  private assertSpaceTreeModesSupported(
    members: Array<{ projectId: string; treeMode: StudioSpaceTreeMode }>,
    operation: 'createSpace' | 'updateSpace',
  ): void {
    if (SPACE_WORKTREE_IMPLEMENTED) return
    const unsupported = members.find((member) => member.treeMode === 'space')
    if (unsupported) {
      throw spaceWorktreeUnavailableError(operation, { projectId: unsupported.projectId })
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
      if (member.target.kind !== 'agent' && member.target.kind !== 'engine') {
        throw targetScopeMismatch(
          `空间成员只能选择启用的 Agent 或引擎，不能使用 ${member.target.kind}。`,
          `Space members must use an enabled agent or engine target, not ${member.target.kind}.`,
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
      if (routes.length > 0 && !routes.includes('task')) {
        throw targetScopeMismatch(
          `目标 ${member.target.kind}:${member.target.id}@${member.target.version} 未开放任务路线，不能作为空间成员。`,
          `Target ${member.target.kind}:${member.target.id}@${member.target.version} does not allow the task route.`,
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
          id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        id,
        conversationId,
        member.projectId,
        customAgentId,
        member.targetName,
        roleLabel,
        now,
        now,
      )
    return id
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
    const members: StudioSpaceMemberItem[] = this.memberRows(row.id).map((member) => {
      const parsed = parseJson<Partial<StudioTargetKey>>(member.target_json, {})
      return {
        projectId: member.project_id,
        target: {
          kind: (parsed.kind ?? 'agent') as StudioTargetKind,
          id: String(parsed.id ?? ''),
          version: Number(parsed.version ?? 1),
        },
        treeMode: member.tree_mode === 'space' ? 'space' : 'base',
      }
    })
    return {
      id: row.id,
      name: row.name,
      version: Number(row.version),
      exchangeDir: row.exchange_dir,
      exchangeParentDir: row.exchange_parent_dir,
      archivedAt: row.archived_at ?? null,
      members,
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
