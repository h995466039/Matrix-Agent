import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { nowIso } from '../util.js'

export interface StudioProjectLock {
  projectId: string
  conversationId: string
  holderKind: string
  holderId: string
  leaseUntil: string
  acquiredAt: string
  updatedAt: string
}

interface LockRow {
  project_id: string
  conversation_id: string
  holder_kind: string
  holder_id: string
  lease_until: string
  acquired_at: string
  updated_at: string
}

export function ensureStudioLockSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_project_locks (
  project_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  holder_kind TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_project_locks_conversation
  ON studio_project_locks(conversation_id, holder_id);
`)
}

function mapLock(row: LockRow): StudioProjectLock {
  return {
    projectId: row.project_id,
    conversationId: row.conversation_id,
    holderKind: row.holder_kind,
    holderId: row.holder_id,
    leaseUntil: row.lease_until,
    acquiredAt: row.acquired_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Cross-conversation project lock used by Studio scoped writes, Git writes and
 * project actions. It also respects a legacy RunManager writer lock so a Studio
 * writer cannot bypass an older running write turn.
 */
export class StudioLockService {
  constructor(private readonly db: RelayDatabase) {
    ensureStudioLockSchema(db)
  }

  private row(projectId: string): LockRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_project_locks WHERE project_id = ?')
      .get(projectId) as unknown as LockRow | undefined
  }

  private purgeExpired(row: LockRow | undefined): LockRow | undefined {
    if (!row) return undefined
    if (row.lease_until > nowIso()) return row
    this.db
      .prepare('DELETE FROM studio_project_locks WHERE project_id = ? AND lease_until = ?')
      .run(row.project_id, row.lease_until)
    return undefined
  }

  inspect(projectId: string): { active: boolean; lock: StudioProjectLock | null; legacyWriterLock: string | null } {
    const lock = this.purgeExpired(this.row(projectId))
    const project = this.db
      .prepare('SELECT writer_lock FROM projects WHERE id = ?')
      .get(projectId) as { writer_lock: string | null } | undefined
    return {
      active: !!lock,
      lock: lock ? mapLock(lock) : null,
      legacyWriterLock: project?.writer_lock ?? null,
    }
  }

  acquire(input: {
    projectId: string
    conversationId: string
    holderKind: string
    holderId: string
    leaseMs?: number
  }): StudioProjectLock {
    const project = this.db
      .prepare('SELECT id, writer_lock FROM projects WHERE id = ?')
      .get(input.projectId) as { id: string; writer_lock: string | null } | undefined
    if (!project) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `项目 ${input.projectId} 不存在。`, `Project ${input.projectId} was not found.`, {
        projectId: input.projectId,
      })
    }
    const leaseMs = Math.max(5_000, Math.min(input.leaseMs ?? 60_000, 24 * 60 * 60 * 1000))
    const now = nowIso()
    const leaseUntil = new Date(Date.now() + leaseMs).toISOString()
    return this.db.transaction(() => {
      if (project.writer_lock && project.writer_lock !== input.holderId) {
        throw new ApiError(
          409,
          'WRITER_LOCK_CONFLICT',
          `项目 ${input.projectId} 正被旧运行 ${project.writer_lock} 持有写锁。`,
          `Project ${input.projectId} is write-locked by legacy run ${project.writer_lock}.`,
          { projectId: input.projectId, holderRunId: project.writer_lock },
        )
      }
      const existing = this.purgeExpired(this.row(input.projectId))
      if (existing) {
        if (
          existing.conversation_id === input.conversationId &&
          existing.holder_kind === input.holderKind &&
          existing.holder_id === input.holderId
        ) {
          this.db
            .prepare('UPDATE studio_project_locks SET lease_until = ?, updated_at = ? WHERE project_id = ?')
            .run(leaseUntil, now, input.projectId)
          return mapLock({ ...existing, lease_until: leaseUntil, updated_at: now })
        }
        throw new ApiError(
          409,
          'WRITER_LOCK_CONFLICT',
          `项目 ${input.projectId} 正在被会话 ${existing.conversation_id} 的 ${existing.holder_id} 占用。`,
          `Project ${input.projectId} is locked by conversation ${existing.conversation_id} (${existing.holder_id}).`,
          {
            projectId: input.projectId,
            holderConversationId: existing.conversation_id,
            holderKind: existing.holder_kind,
            holderId: existing.holder_id,
            leaseUntil: existing.lease_until,
          },
        )
      }
      this.db
        .prepare(
          `INSERT INTO studio_project_locks(
            project_id, conversation_id, holder_kind, holder_id, lease_until, acquired_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.projectId, input.conversationId, input.holderKind, input.holderId, leaseUntil, now, now)
      return mapLock({
        project_id: input.projectId,
        conversation_id: input.conversationId,
        holder_kind: input.holderKind,
        holder_id: input.holderId,
        lease_until: leaseUntil,
        acquired_at: now,
        updated_at: now,
      })
    })
  }

  release(projectId: string, holderId?: string): boolean {
    const row = this.purgeExpired(this.row(projectId))
    if (!row) return false
    if (holderId && row.holder_id !== holderId) return false
    const result = this.db
      .prepare('DELETE FROM studio_project_locks WHERE project_id = ? AND holder_id = ?')
      .run(projectId, row.holder_id)
    return Number(result.changes) > 0
  }

  renew(projectId: string, holderId: string, leaseMs = 60_000): StudioProjectLock {
    const row = this.purgeExpired(this.row(projectId))
    if (!row || row.holder_id !== holderId) {
      throw new ApiError(409, 'WRITER_LOCK_CONFLICT', '项目锁已失效或被其他持有者接管。', 'The project lock is stale or owned by another holder.', {
        projectId,
        holderId,
      })
    }
    const now = nowIso()
    const leaseUntil = new Date(Date.now() + Math.max(5_000, Math.min(leaseMs, 24 * 60 * 60 * 1000))).toISOString()
    this.db
      .prepare('UPDATE studio_project_locks SET lease_until = ?, updated_at = ? WHERE project_id = ? AND holder_id = ?')
      .run(leaseUntil, now, projectId, holderId)
    return mapLock({ ...row, lease_until: leaseUntil, updated_at: now })
  }

  releaseConversation(conversationId: string): number {
    const result = this.db
      .prepare('DELETE FROM studio_project_locks WHERE conversation_id = ?')
      .run(conversationId)
    return Number(result.changes)
  }
}
