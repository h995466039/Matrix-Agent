import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { ProjectRowLite, RunRow, StepRow } from '../run-manager.js'

/**
 * Row-level reads for the run domain. Kept free of lifecycle state so the
 * reader, the manager and the collaboration layer can share one definition.
 */

export function getSteps(db: RelayDatabase, runId: string): StepRow[] {
  return getStepsForRuns(db, [runId])
}

export function getStepsForRuns(db: RelayDatabase, runIds: readonly string[]): StepRow[] {
  if (!runIds.length) return []
  return db
    .prepare(`SELECT * FROM run_steps WHERE run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY run_id, step_index`)
    .all(...runIds) as unknown as StepRow[]
}

export function rawRun(db: RelayDatabase, runId: string): RunRow | undefined {
    return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RunRow | undefined
  }

export function assertNoPendingUnlock(db: RelayDatabase, missionId: string, runId?: string): void {
  const pending = db.prepare(
    `SELECT approval.id AS approvalId, holder.id AS runId, holder.project_id AS projectId
     FROM approvals approval JOIN runs holder ON holder.id = approval.run_id AND holder.attempt = approval.holder_attempt
     JOIN projects project ON project.id = holder.project_id AND project.writer_lock = holder.id
     WHERE approval.mission_id = ? AND approval.trigger_type = 'lockRelease' AND approval.state = 'pending'
       AND (? IS NULL OR holder.id = ?) LIMIT 1`,
  ).get(missionId, runId ?? null, runId ?? null)
  if (!pending) return
  throw new ApiError(
    409, 'APPROVAL_ALREADY_PENDING', '持锁回合正等待解锁审批，请先处理审批再取消。',
    'Resolve the pending unlock approval before canceling the run or its mission.',
    { missionId, ...pending },
  )
}

export function projectRow(db: RelayDatabase, projectId: string): ProjectRowLite & { last_activity?: string } {
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as unknown as (ProjectRowLite & { last_activity?: string }) | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库不存在。', 'Project was not found.', { projectId })
    return row
  }
