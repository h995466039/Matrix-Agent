import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { ProjectRowLite, RunRow, StepRow } from '../run-manager.js'

/**
 * Row-level reads for the run domain. Kept free of lifecycle state so the
 * reader, the manager and the collaboration layer can share one definition.
 */

export function getSteps(db: RelayDatabase, runId: string): StepRow[] {
    return db
      .prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC')
      .all(runId) as unknown as StepRow[]
  }

export function rawRun(db: RelayDatabase, runId: string): RunRow | undefined {
    return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RunRow | undefined
  }

export function projectRow(db: RelayDatabase, projectId: string): ProjectRowLite & { last_activity?: string } {
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as unknown as (ProjectRowLite & { last_activity?: string }) | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库不存在。', 'Project was not found.', { projectId })
    return row
  }
