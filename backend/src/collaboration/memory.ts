import { CollaborationDomain } from './domain.js'
import { MEMORY_KINDS, MEMORY_STATES } from './shared.js'
import type { MissionMemoryEntry, MissionMemoryKind, MissionMemoryState } from '../types.js'
import { ApiError } from '../errors.js'
import { makeId, nowIso } from '../util.js'

/**
 * Mission memory (the shared blackboard). Owns the CRUD contract of
 * mission_memory; turn prompts and snapshots read it through the facade.
 */
export class MissionMemoryService extends CollaborationDomain {
listMemory(missionId: string): MissionMemoryEntry[] {
    this.missionRow(missionId)
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_memory WHERE mission_id = ?
         ORDER BY pinned DESC, updated_at DESC`,
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      kind: MissionMemoryKind
      title: string
      body: string
      state: MissionMemoryState
      owner_project_code: string | null
      source: MissionMemoryEntry['source']
      confidence: number
      pinned: number
      created_at: string
      updated_at: string
      resolved_at: string | null
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      state: row.state,
      ...(row.owner_project_code
        ? { ownerProjectCode: row.owner_project_code.toUpperCase() }
        : {}),
      source: row.source,
      confidence: Number(row.confidence),
      pinned: row.pinned === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    }))
  }

createMemory(
    missionId: string,
    input: {
      kind?: MissionMemoryKind
      title: string
      body?: string
      state?: MissionMemoryState
      ownerProjectCode?: string
      source?: MissionMemoryEntry['source']
      confidence?: number
      pinned?: boolean
    },
  ): MissionMemoryEntry {
    this.missionRow(missionId)
    const title = input.title.trim()
    if (!title) {
      throw new ApiError(400, 'VALIDATION_ERROR', '记忆标题不能为空。', 'Memory title is required.')
    }
    const kind = input.kind ?? 'fact'
    if (!MEMORY_KINDS.includes(kind)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知的记忆类型。', 'Unknown memory kind.', { kind })
    }
    const state = input.state ?? (kind === 'question' || kind === 'hypothesis' ? 'open' : 'confirmed')
    if (!MEMORY_STATES.includes(state)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知的记忆状态。', 'Unknown memory state.', { state })
    }
    const ownerProjectCode = input.ownerProjectCode?.trim().toUpperCase() || undefined
    if (ownerProjectCode) {
      const codes = new Set(
        this.ensureThreadsForMission(missionId).map((thread) => thread.projectCode.toUpperCase()),
      )
      if (!codes.has(ownerProjectCode)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '记忆归属仓库不在当前任务中。',
          'The memory owner is not a repository in this mission.',
          { ownerProjectCode },
        )
      }
    }
    const now = nowIso()
    const id = makeId('MEM')
    this.db
      .prepare(
        `INSERT INTO mission_memory(
          id, mission_id, kind, title, body, state, owner_project_code,
          source, confidence, pinned, created_at, updated_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        missionId,
        kind,
        title,
        (input.body ?? '').trim(),
        state,
        ownerProjectCode ?? null,
        input.source ?? 'human',
        Math.max(0, Math.min(1, input.confidence ?? 1)),
        input.pinned ? 1 : 0,
        now,
        now,
        state === 'resolved' || state === 'dismissed' ? now : null,
      )
    const entry = this.listMemory(missionId).find((item) => item.id === id)
    if (!entry) {
      throw new ApiError(500, 'INTERNAL_ERROR', '记忆写入后无法读取。', 'Memory was not readable after insert.')
    }
    this.events.emit('memory.updated', { missionId, memory: entry }, { missionId })
    return entry
  }

updateMemory(
    missionId: string,
    memoryId: string,
    patch: {
      kind?: MissionMemoryKind
      title?: string
      body?: string
      state?: MissionMemoryState
      ownerProjectCode?: string | null
      confidence?: number
      pinned?: boolean
    },
  ): MissionMemoryEntry {
    this.missionRow(missionId)
    const existing = this.db
      .prepare('SELECT * FROM mission_memory WHERE id = ? AND mission_id = ?')
      .get(memoryId, missionId) as
      | {
          kind: MissionMemoryKind
          title: string
          body: string
          state: MissionMemoryState
          owner_project_code: string | null
          confidence: number
          pinned: number
          resolved_at: string | null
        }
      | undefined
    if (!existing) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '记忆条目不存在。', 'Memory entry not found.', {
        memoryId,
      })
    }
    const kind = patch.kind ?? existing.kind
    if (!MEMORY_KINDS.includes(kind)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知的记忆类型。', 'Unknown memory kind.', { kind })
    }
    const state = patch.state ?? existing.state
    if (!MEMORY_STATES.includes(state)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未知的记忆状态。', 'Unknown memory state.', { state })
    }
    const title = patch.title?.trim() ?? existing.title
    if (!title) {
      throw new ApiError(400, 'VALIDATION_ERROR', '记忆标题不能为空。', 'Memory title is required.')
    }
    const ownerProjectCode =
      patch.ownerProjectCode === null
        ? null
        : patch.ownerProjectCode !== undefined
          ? patch.ownerProjectCode.trim().toUpperCase() || null
          : existing.owner_project_code
    if (ownerProjectCode) {
      const codes = new Set(
        this.ensureThreadsForMission(missionId).map((thread) => thread.projectCode.toUpperCase()),
      )
      if (!codes.has(ownerProjectCode)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '记忆归属仓库不在当前任务中。',
          'The memory owner is not a repository in this mission.',
          { ownerProjectCode },
        )
      }
    }
    const now = nowIso()
    const resolvedAt =
      state === 'resolved' || state === 'dismissed'
        ? existing.resolved_at ?? now
        : null
    this.db
      .prepare(
        `UPDATE mission_memory
         SET kind = ?, title = ?, body = ?, state = ?, owner_project_code = ?,
             confidence = ?, pinned = ?, updated_at = ?, resolved_at = ?
         WHERE id = ? AND mission_id = ?`,
      )
      .run(
        kind,
        title,
        patch.body?.trim() ?? existing.body,
        state,
        ownerProjectCode,
        Math.max(0, Math.min(1, patch.confidence ?? Number(existing.confidence))),
        patch.pinned === undefined ? existing.pinned : patch.pinned ? 1 : 0,
        now,
        resolvedAt,
        memoryId,
        missionId,
      )
    const entry = this.listMemory(missionId).find((item) => item.id === memoryId)
    if (!entry) {
      throw new ApiError(500, 'INTERNAL_ERROR', '记忆更新后无法读取。', 'Memory was not readable after update.')
    }
    this.events.emit('memory.updated', { missionId, memory: entry }, { missionId })
    return entry
  }

deleteMemory(missionId: string, memoryId: string): void {
    this.missionRow(missionId)
    const existing = this.db
      .prepare('SELECT id FROM mission_memory WHERE id = ? AND mission_id = ?')
      .get(memoryId, missionId) as { id: string } | undefined
    if (!existing) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '记忆条目不存在。', 'Memory entry not found.', {
        memoryId,
      })
    }
    this.db
      .prepare('DELETE FROM mission_memory WHERE id = ? AND mission_id = ?')
      .run(memoryId, missionId)
    this.events.emit('memory.updated', { missionId, memoryId, removed: true }, { missionId })
  }
}
