import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { makeId, nowIso } from '../util.js'
import { mapConversation, type ConversationRow } from '../work-conversation/store.js'
import type {
  StudioGroupMemberView,
  StudioGroupRoomItem,
  StudioGroupSummary,
  StudioGroupView,
  StudioTargetKey,
} from '../types/studio.js'
import { withStudioIdempotency } from './http.js'
import { getStudioDefaultSessionPermission } from './session-permission.js'

export const STUDIO_GROUP_MAX_MEMBERS = 12
export const STUDIO_GROUP_MAX_HOPS = 6

export function ensureStudioGroupSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_group_rooms (
  conversation_id TEXT PRIMARY KEY REFERENCES work_conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_group_members (
  room_id TEXT NOT NULL REFERENCES studio_group_rooms(conversation_id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (room_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_studio_group_members_position
  ON studio_group_members(room_id, position);
`)
}

interface GroupRoomRow {
  conversation_id: string
  name: string
  version: number | bigint
  created_at: string
  updated_at: string
}

interface GroupMemberRow {
  room_id: string
  profile_id: string
  display_name: string
  position: number | bigint
}

interface GroupProfileRow {
  id: string
  kind: string
  name: string
  bio: string
  enabled: number | bigint
}

export interface GroupMemberCandidate {
  profileId: string
  name: string
  bio: string
}

function isGroupRoomTableReady(db: RelayDatabase): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'studio_group_rooms'",
    )
    .get() as { ok: number } | undefined
  return Boolean(row)
}

export function isStudioGroupRoom(db: RelayDatabase, conversationId: string): boolean {
  if (!isGroupRoomTableReady(db)) return false
  const row = db
    .prepare('SELECT 1 AS ok FROM studio_group_rooms WHERE conversation_id = ?')
    .get(conversationId) as { ok: number } | undefined
  return Boolean(row)
}

function memberTargetKey(db: RelayDatabase, profileId: string): StudioTargetKey | null {
  const row = db
    .prepare(
      `SELECT version FROM studio_targets
       WHERE kind = 'bot' AND id = ? AND enabled = 1
       ORDER BY version DESC LIMIT 1`,
    )
    .get(profileId) as { version: number | bigint } | undefined
  return row
    ? { kind: 'bot', id: profileId, version: Number(row.version) }
    : null
}

function groupMemberViews(db: RelayDatabase, roomId: string): StudioGroupMemberView[] {
  const rows = db
    .prepare(
      `SELECT member.profile_id, member.display_name,
              profile.name AS profile_name, profile.bio AS profile_bio,
              profile.enabled AS profile_enabled, profile.kind AS profile_kind
       FROM studio_group_members member
       LEFT JOIN studio_profiles profile ON profile.id = member.profile_id
       WHERE member.room_id = ?
       ORDER BY member.position ASC, member.rowid ASC`,
    )
    .all(roomId) as Array<{
    profile_id: string
    display_name: string
    profile_name: string | null
    profile_bio: string | null
    profile_enabled: number | bigint | null
    profile_kind: string | null
  }>
  return rows.map((row) => {
    const profileReady =
      row.profile_kind === 'bot' &&
      row.profile_enabled !== null &&
      row.profile_enabled !== undefined &&
      Number(row.profile_enabled) === 1
    const target = profileReady ? memberTargetKey(db, row.profile_id) : null
    return {
      profileId: row.profile_id,
      name: (row.profile_name || row.display_name || row.profile_id).trim(),
      bio: (row.profile_bio ?? '').trim(),
      enabled: Boolean(profileReady && target),
      target: target ?? null,
    }
  })
}

function roomView(db: RelayDatabase, room: GroupRoomRow): StudioGroupView {
  return {
    conversationId: room.conversation_id,
    name: room.name,
    version: Number(room.version),
    members: groupMemberViews(db, room.conversation_id),
    maxHops: STUDIO_GROUP_MAX_HOPS,
  }
}

function requireRoomRow(db: RelayDatabase, conversationId: string): GroupRoomRow {
  ensureStudioGroupSchema(db)
  const row = db
    .prepare('SELECT * FROM studio_group_rooms WHERE conversation_id = ?')
    .get(conversationId) as GroupRoomRow | undefined
  if (!row) {
    throw notFound('Bot 群聊', conversationId)
  }
  return row
}

export function getStudioGroupView(
  db: RelayDatabase,
  conversationId: string,
): StudioGroupView | null {
  if (!isStudioGroupRoom(db, conversationId)) return null
  return roomView(db, requireRoomRow(db, conversationId))
}

export function getStudioGroupSummary(
  db: RelayDatabase,
  conversationId: string,
): StudioGroupSummary | null {
  const view = getStudioGroupView(db, conversationId)
  if (!view) return null
  return {
    conversationId: view.conversationId,
    name: view.name,
    memberNames: view.members.map((member) => member.name),
  }
}

/**
 * Find explicit `@BotName` mentions in a group message. Longest names win so
 * one bot name cannot shadow another, and each member is returned once in the
 * order they were first mentioned. ASCII names ignore case.
 */
export function extractGroupMentions(
  body: string,
  members: Array<{ profileId: string; name: string }>,
): string[] {
  const text = body.toLowerCase()
  const candidates = members
    .map((member) => ({
      profileId: member.profileId,
      name: member.name.trim().toLowerCase(),
    }))
    .filter((member) => member.name.length > 0)
    .toSorted((left, right) => right.name.length - left.name.length)
  const matches: Array<{ index: number; profileId: string }> = []
  let cursor = 0
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor)
    if (at < 0) break
    let matched: { profileId: string; name: string } | null = null
    for (const candidate of candidates) {
      if (text.startsWith(candidate.name, at + 1)) {
        matched = candidate
        break
      }
    }
    if (!matched) {
      cursor = at + 1
      continue
    }
    matches.push({ index: at, profileId: matched.profileId })
    cursor = at + 1 + matched.name.length
  }
  matches.sort((left, right) => left.index - right.index)
  const ordered: string[] = []
  for (const match of matches) {
    if (!ordered.includes(match.profileId)) ordered.push(match.profileId)
  }
  return ordered
}

export function validateGroupMembers(
  db: RelayDatabase,
  memberIds: string[],
  options: { allowDisabledIds?: Set<string> } = {},
): GroupMemberCandidate[] {
  const unique = Array.from(new Set(memberIds.map((id) => id.trim()).filter(Boolean)))
  if (unique.length === 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Bot 群聊至少需要选择一个 Bot 成员。',
      'A Bot group room requires at least one Bot member.',
      { field: 'memberIds' },
    )
  }
  if (unique.length > STUDIO_GROUP_MAX_MEMBERS) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `Bot 群聊最多支持 ${STUDIO_GROUP_MAX_MEMBERS} 个成员。`,
      `A Bot group room supports at most ${STUDIO_GROUP_MAX_MEMBERS} members.`,
      { field: 'memberIds', max: STUDIO_GROUP_MAX_MEMBERS },
    )
  }
  const profileQuery = db.prepare(
    'SELECT id, kind, name, bio, enabled FROM studio_profiles WHERE id = ?',
  )
  const candidates: GroupMemberCandidate[] = []
  for (const profileId of unique) {
    const profile = profileQuery.get(profileId) as GroupProfileRow | undefined
    if (!profile) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `Bot 成员 ${profileId} 不存在。`,
        `Bot member ${profileId} was not found.`,
        { memberId: profileId },
      )
    }
    if (profile.kind !== 'bot') {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `${profile.name} 不是 Bot，不能加入 Bot 群聊。`,
        `${profile.name} is not a Bot and cannot join a Bot group room.`,
        { memberId: profileId, kind: profile.kind },
      )
    }
    if (Number(profile.enabled) !== 1 && !options.allowDisabledIds?.has(profileId)) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `Bot ${profile.name} 已停用，不能加入群聊。`,
        `Bot ${profile.name} is disabled and cannot join a group room.`,
        { memberId: profileId },
      )
    }
    candidates.push({
      profileId: profile.id,
      name: profile.name.trim() || profile.id,
      bio: profile.bio.trim(),
    })
  }
  const seenNames = new Map<string, string>()
  for (const candidate of candidates) {
    const normalized = candidate.name.toLowerCase()
    const duplicate = seenNames.get(normalized)
    if (duplicate) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        `Bot 群聊成员必须拥有不同名称：${candidate.name} 重复。请先修改其中一个 Bot 的名称。`,
        `Bot group members must have distinct names: ${candidate.name} is duplicated.`,
        { reason: 'GROUP_NAME_CONFLICT', names: [duplicate, candidate.profileId] },
      )
    }
    seenNames.set(normalized, candidate.profileId)
  }
  return candidates
}

function defaultRoomName(members: GroupMemberCandidate[]): string {
  const names = members.map((member) => member.name)
  const joined = names.join('、')
  const title = `与 ${joined} 的群聊`
  return title.length <= 120 ? title : `${title.slice(0, 119)}…`
}

export class StudioGroupService {
  constructor(
    private readonly deps: { db: RelayDatabase; events?: EventBus },
  ) {
    ensureStudioGroupSchema(deps.db)
  }

  private get db(): RelayDatabase {
    return this.deps.db
  }

  private itemFor(room: GroupRoomRow): StudioGroupRoomItem {
    const conversation = this.db
      .prepare('SELECT * FROM work_conversations WHERE id = ?')
      .get(room.conversation_id) as ConversationRow | undefined
    const view = roomView(this.db, room)
    return {
      ...view,
      title: conversation?.title ?? view.name,
      state: conversation?.state ?? 'active',
      conversationRevision: Number(conversation?.revision ?? 0),
      createdAt: room.created_at,
      updatedAt: room.updated_at,
    }
  }

  listRooms(): { items: StudioGroupRoomItem[] } {
    ensureStudioGroupSchema(this.db)
    const rows = this.db
      .prepare(
        `SELECT room.* FROM studio_group_rooms room
         JOIN work_conversations conversation ON conversation.id = room.conversation_id
         WHERE conversation.state NOT IN ('archived','canceled')
         ORDER BY conversation.updated_at DESC, room.rowid DESC`,
      )
      .all() as unknown as GroupRoomRow[]
    return { items: rows.map((row) => this.itemFor(row)) }
  }

  getRoom(conversationId: string): { item: StudioGroupRoomItem } {
    return { item: this.itemFor(requireRoomRow(this.db, conversationId)) }
  }

  createRoom(input: { name?: string; memberIds: string[] }): {
    item: StudioGroupRoomItem
  } {
    const members = validateGroupMembers(this.db, input.memberIds)
    const name = (input.name ?? '').trim() || defaultRoomName(members)
    if (name.length > 120) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '群聊名称最多 120 个字符。',
        'Group room name may contain at most 120 characters.',
        { field: 'name' },
      )
    }
    const now = nowIso()
    const conversationId = makeId('CNV')
    const defaultPermission = getStudioDefaultSessionPermission(this.db).mode
    const item = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO work_conversations(
            id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
            active_mission_id, created_at, updated_at, archived_at, canceled_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
        )
        .run(conversationId, conversationId, name, name, now, now)
      this.db
        .prepare(
          'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
        )
        .run(conversationId, now)
      this.db
        .prepare(
          'INSERT INTO studio_session_permissions(cid, mode, updated_at) VALUES (?, ?, ?)',
        )
        .run(conversationId, defaultPermission, now)
      this.db
        .prepare(
          `INSERT INTO studio_group_rooms(conversation_id, name, version, created_at, updated_at)
           VALUES (?, ?, 1, ?, ?)`,
        )
        .run(conversationId, name, now, now)
      const insertMember = this.db.prepare(
        `INSERT INTO studio_group_members(room_id, profile_id, display_name, position, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      members.forEach((member, index) => {
        insertMember.run(conversationId, member.profileId, member.name, index, now)
      })
      return this.itemFor(requireRoomRow(this.db, conversationId))
    })
    this.deps.events?.emit(
      'conversation.updated',
      {
        conversation: mapConversation(
          this.db
            .prepare('SELECT * FROM work_conversations WHERE id = ?')
            .get(conversationId) as unknown as ConversationRow,
        ),
      },
      { conversationId },
    )
    return { item }
  }

  updateRoom(
    conversationId: string,
    input: {
      expectedVersion: number
      name?: string
      memberIds?: string[]
    },
  ): { item: StudioGroupRoomItem } {
    const current = requireRoomRow(this.db, conversationId)
    if (Number(current.version) !== input.expectedVersion) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `群聊版本已变化（当前 ${Number(current.version)}）。`,
        'The group room version is stale.',
        {
          conversationId,
          expectedVersion: input.expectedVersion,
          currentVersion: Number(current.version),
        },
      )
    }
    if (input.name === undefined && input.memberIds === undefined) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '更新群聊至少需要提供 name 或 memberIds。',
        'Updating a group room requires name or memberIds.',
      )
    }
    const members = input.memberIds
      ? validateGroupMembers(this.db, input.memberIds, {
          allowDisabledIds: new Set(
            (
              this.db
                .prepare('SELECT profile_id FROM studio_group_members WHERE room_id = ?')
                .all(conversationId) as Array<{ profile_id: string }>
            ).map((row) => row.profile_id),
          ),
        })
      : null
    const nextName = input.name !== undefined ? input.name.trim() : current.name
    if (!nextName || nextName.length > 120) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '群聊名称长度必须为 1–120 个字符。',
        'Group room name must contain 1–120 characters.',
        { field: 'name' },
      )
    }
    const now = nowIso()
    const item = this.db.transaction(() => {
      if (members) {
        this.db
          .prepare('DELETE FROM studio_group_members WHERE room_id = ?')
          .run(conversationId)
        const insertMember = this.db.prepare(
          `INSERT INTO studio_group_members(room_id, profile_id, display_name, position, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        members.forEach((member, index) => {
          insertMember.run(conversationId, member.profileId, member.name, index, now)
        })
      }
      this.db
        .prepare(
          `UPDATE studio_group_rooms
           SET name = ?, version = version + 1, updated_at = ?
           WHERE conversation_id = ?`,
        )
        .run(nextName, now, conversationId)
      this.db
        .prepare(
          `UPDATE work_conversations
           SET title = ?, title_en = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextName, nextName, now, conversationId)
      return this.itemFor(requireRoomRow(this.db, conversationId))
    })
    this.deps.events?.emit(
      'conversation.updated',
      {
        conversation: mapConversation(
          this.db
            .prepare('SELECT * FROM work_conversations WHERE id = ?')
            .get(conversationId) as unknown as ConversationRow,
        ),
      },
      { conversationId },
    )
    return { item }
  }

  deleteRoom(
    conversationId: string,
    expectedVersion: number,
  ): { removed: true; conversationId: string } {
    const current = requireRoomRow(this.db, conversationId)
    if (Number(current.version) !== expectedVersion) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `群聊版本已变化（当前 ${Number(current.version)}）。`,
        'The group room version is stale.',
        {
          conversationId,
          expectedVersion,
          currentVersion: Number(current.version),
        },
      )
    }
    const active = this.db
      .prepare(
        `SELECT 1 AS hit FROM studio_generations
         WHERE cid = ? AND state IN ('queued','streaming','stopping') LIMIT 1`,
      )
      .get(conversationId)
    if (active) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '群聊仍有进行中的回复，请等待完成或停止后再删除。',
        'The group room still has an active reply; wait or stop it before deleting.',
        { conversationId },
      )
    }
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM studio_group_rooms WHERE conversation_id = ?').run(conversationId)
      this.db.prepare('DELETE FROM work_conversations WHERE id = ?').run(conversationId)
    })
    return { removed: true, conversationId }
  }
}

const createGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    memberIds: z.array(z.string().trim().min(1).max(128)).min(1).max(STUDIO_GROUP_MAX_MEMBERS),
  })
  .strict()

const updateGroupSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    memberIds: z.array(z.string().trim().min(1).max(128)).min(1).max(STUDIO_GROUP_MAX_MEMBERS).optional(),
  })
  .strict()

const deleteGroupSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

export function registerStudioGroupRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  ensureStudioGroupSchema(services.db)
  const groups = new StudioGroupService({ db: services.db, events: services.events })

  app.get(`${prefix}/studio/groups`, async () => ok(groups.listRooms()))

  app.post(`${prefix}/studio/groups`, async (request, reply) =>
    withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createGroupSchema, request.body)
      return groups.createRoom(body)
    }),
  )

  app.get(`${prefix}/studio/groups/:conversationId`, async (request) => {
    const { conversationId } = request.params as { conversationId: string }
    return ok(groups.getRoom(conversationId))
  })

  app.patch(`${prefix}/studio/groups/:conversationId`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateGroupSchema, request.body)
      return groups.updateRoom(conversationId, body)
    })
  })

  app.delete(`${prefix}/studio/groups/:conversationId`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(deleteGroupSchema, request.body)
      return groups.deleteRoom(conversationId, body.expectedVersion)
    })
  })
}
