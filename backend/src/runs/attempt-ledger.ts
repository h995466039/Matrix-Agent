import type { RelayDatabase } from '../db.js'
import type {
  AttemptOutcome,
  RecoveryReviewState,
  RecoveryState,
  RunAttempt,
  RunAttemptStep,
} from '../types.js'
import { ApiError } from '../errors.js'
import { makeId, nowIso } from '../util.js'

interface AttemptRow {
  id: string
  run_id: string
  attempt_no: number
  work_conversation_id: string | null
  member_id: string | null
  project_id: string
  binding_id: string | null
  harness: string
  protocol: string
  engine_version: string
  config_snapshot_json: string
  worktree: string
  base_commit: string
  head_commit: string | null
  outcome: AttemptOutcome
  recovery_state: RecoveryState
  recovery_review_state: RecoveryReviewState
  recovery_revision: number
  lease_owner: string | null
  lease_until: string | null
  lease_token: string | null
  generation: number
  pid: number | null
  started_at: string
  ended_at: string | null
  last_heartbeat_at: string | null
  progress_at: string | null
  last_output_at: string | null
  created_at: string
  updated_at: string
}

interface StepRow {
  attempt_id: string
  step_index: number
  step_key: string
  label: string
  state: string
  summary: string
  started_at: string
  ended_at: string | null
}

export interface AttemptFence {
  generation: number
  leaseToken: string
  leaseOwner?: string
}

function parseObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function mapAttemptRow(row: AttemptRow): RunAttempt {
  return {
    id: row.id,
    runId: row.run_id,
    attemptNo: Number(row.attempt_no),
    conversationId: row.work_conversation_id,
    memberId: row.member_id,
    projectId: row.project_id,
    bindingId: row.binding_id,
    harness: row.harness,
    protocol: row.protocol,
    engineVersion: row.engine_version,
    configSnapshot: parseObject(row.config_snapshot_json),
    worktree: row.worktree,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    outcome: row.outcome,
    recoveryState: row.recovery_state,
    recoveryReviewState: row.recovery_review_state,
    recoveryRevision: Number(row.recovery_revision),
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    generation: Number(row.generation),
    pid: row.pid === null ? null : Number(row.pid),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    progressAt: row.progress_at,
    lastOutputAt: row.last_output_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapStepRow(row: StepRow): RunAttemptStep {
  return {
    attemptId: row.attempt_id,
    stepIndex: Number(row.step_index),
    stepKey: row.step_key,
    label: row.label,
    state: row.state,
    summary: row.summary,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  }
}

/**
 * Immutable execution-attempt ledger.
 *
 * Every process launch first inserts a pending row. Outcome/evidence columns
 * are frozen once settled; retries insert a new row. Lease writes are fenced by
 * generation + leaseToken so stale callbacks cannot overwrite current state.
 */
export class AttemptLedger {
  constructor(private readonly db: RelayDatabase) {}

  create(input: {
    id?: string
    runId: string
    attemptNo: number
    conversationId?: string | null
    memberId?: string | null
    projectId: string
    bindingId?: string | null
    harness: string
    protocol?: string
    engineVersion?: string
    configSnapshot?: Record<string, unknown>
    worktree?: string
    baseCommit?: string
    leaseOwner: string
    leaseToken: string
    leaseUntil: string
    startedAt?: string
  }): RunAttempt {
    const id = input.id ?? makeId('ATT')
    const now = input.startedAt ?? nowIso()
    this.db
      .prepare(
        `INSERT INTO run_attempts(
          id, run_id, attempt_no, work_conversation_id, member_id, project_id, binding_id,
          harness, protocol, engine_version, config_snapshot_json, worktree, base_commit,
          head_commit, outcome, recovery_state, recovery_review_state, recovery_revision,
          lease_owner, lease_until, lease_token, generation, pid,
          started_at, ended_at, last_heartbeat_at, progress_at, last_output_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
          'pending', 'none', 'none', 0, ?, ?, ?, 1, NULL,
          ?, NULL, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.attemptNo,
        input.conversationId ?? null,
        input.memberId ?? null,
        input.projectId,
        input.bindingId ?? null,
        input.harness,
        input.protocol ?? '',
        input.engineVersion ?? '',
        JSON.stringify(input.configSnapshot ?? {}),
        input.worktree ?? '',
        input.baseCommit ?? '',
        input.leaseOwner,
        input.leaseUntil,
        input.leaseToken,
        now,
        now,
        now,
        now,
        now,
      )
    return this.get(id)
  }

  get(attemptId: string): RunAttempt {
    const row = this.db
      .prepare('SELECT * FROM run_attempts WHERE id = ?')
      .get(attemptId) as unknown as AttemptRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '执行尝试不存在。', 'Execution attempt was not found.', { attemptId })
    return mapAttemptRow(row)
  }

  find(attemptId: string): RunAttempt | undefined {
    const row = this.db
      .prepare('SELECT * FROM run_attempts WHERE id = ?')
      .get(attemptId) as unknown as AttemptRow | undefined
    return row ? mapAttemptRow(row) : undefined
  }

  listForConversation(conversationId: string, limit = 100): RunAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM run_attempts WHERE work_conversation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(conversationId, limit) as unknown as AttemptRow[]
    return rows.map(mapAttemptRow)
  }

  listForRun(runId: string): RunAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM run_attempts WHERE run_id = ? ORDER BY attempt_no ASC')
      .all(runId) as unknown as AttemptRow[]
    return rows.map(mapAttemptRow)
  }

  listPending(): RunAttempt[] {
    const rows = this.db
      .prepare("SELECT * FROM run_attempts WHERE outcome = 'pending' ORDER BY started_at ASC")
      .all() as unknown as AttemptRow[]
    return rows.map(mapAttemptRow)
  }

  nextAttemptNo(runId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(attempt_no), 0) AS value FROM run_attempts WHERE run_id = ?')
      .get(runId) as { value: number | bigint }
    return Number(row.value) + 1
  }

  private assertFence(row: AttemptRow, fence: AttemptFence): void {
    if (Number(row.generation) !== fence.generation || row.lease_token !== fence.leaseToken) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '执行尝试租约已过期，旧回调被拒绝。',
        'The execution attempt lease is stale; the callback was fenced.',
        {
          attemptId: row.id,
          expectedGeneration: row.generation,
          providedGeneration: fence.generation,
        },
      )
    }
  }

  /** Update only runtime metadata while an attempt is pending and fenced. */
  updateRuntime(
    attemptId: string,
    fence: AttemptFence,
    patch: {
      pid?: number | null
      protocol?: string
      engineVersion?: string
      bindingId?: string | null
      worktree?: string
      baseCommit?: string
      headCommit?: string
      configSnapshot?: Record<string, unknown>
    },
  ): void {
    const row = this.db
      .prepare('SELECT * FROM run_attempts WHERE id = ?')
      .get(attemptId) as unknown as AttemptRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '执行尝试不存在。', 'Execution attempt was not found.', { attemptId })
    if (row.outcome !== 'pending') return
    this.assertFence(row, fence)
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE run_attempts SET
          pid = CASE WHEN ? THEN ? ELSE pid END,
          protocol = CASE WHEN ? THEN ? ELSE protocol END,
          engine_version = CASE WHEN ? THEN ? ELSE engine_version END,
          binding_id = CASE WHEN ? THEN ? ELSE binding_id END,
          worktree = CASE WHEN ? THEN ? ELSE worktree END,
          base_commit = CASE WHEN ? THEN ? ELSE base_commit END,
          head_commit = COALESCE(?, head_commit),
          config_snapshot_json = CASE WHEN ? THEN ? ELSE config_snapshot_json END,
          updated_at = ?
         WHERE id = ? AND outcome = 'pending' AND generation = ? AND lease_token = ?`,
      )
      .run(
        patch.pid !== undefined ? 1 : 0,
        patch.pid ?? null,
        patch.protocol !== undefined ? 1 : 0,
        patch.protocol ?? null,
        patch.engineVersion !== undefined ? 1 : 0,
        patch.engineVersion ?? null,
        patch.bindingId !== undefined ? 1 : 0,
        patch.bindingId ?? null,
        patch.worktree !== undefined ? 1 : 0,
        patch.worktree ?? null,
        patch.baseCommit !== undefined ? 1 : 0,
        patch.baseCommit ?? null,
        patch.headCommit ?? null,
        patch.configSnapshot !== undefined ? 1 : 0,
        patch.configSnapshot ? JSON.stringify(patch.configSnapshot) : null,
        now,
        attemptId,
        fence.generation,
        fence.leaseToken,
      )
  }

  /** Lease renewal changes only lease_until; never bumps attempt revision. */
  renewLease(attemptId: string, fence: AttemptFence, leaseUntil: string): boolean {
    const now = nowIso()
    const result = this.db
      .prepare(
        `UPDATE run_attempts SET lease_until = ?, updated_at = ?
         WHERE id = ? AND outcome = 'pending' AND generation = ? AND lease_token = ?`,
      )
      .run(leaseUntil, now, attemptId, fence.generation, fence.leaseToken)
    return Number(result.changes) > 0
  }

  recordHeartbeat(attemptId: string, fence: AttemptFence): void {
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE run_attempts SET last_heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND outcome = 'pending' AND generation = ? AND lease_token = ?`,
      )
      .run(now, now, attemptId, fence.generation, fence.leaseToken)
  }

  /** Effective progress advances only on normalized semantic events. */
  recordProgress(attemptId: string, fence: AttemptFence, patch: { output?: boolean } = {}): void {
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE run_attempts SET progress_at = ?,
          last_output_at = CASE WHEN ? THEN ? ELSE last_output_at END,
          updated_at = ?
         WHERE id = ? AND outcome = 'pending' AND generation = ? AND lease_token = ?`,
      )
      .run(now, patch.output ? 1 : 0, now, now, attemptId, fence.generation, fence.leaseToken)
  }

  startStep(attemptId: string, input: { stepKey: string; label: string }): number {
    const next = this.db
      .prepare('SELECT COALESCE(MAX(step_index), 0) AS value FROM run_attempt_steps WHERE attempt_id = ?')
      .get(attemptId) as { value: number | bigint }
    const index = Number(next.value) + 1
    this.db
      .prepare(
        `INSERT INTO run_attempt_steps(attempt_id, step_index, step_key, label, state, summary, started_at, ended_at)
         VALUES (?, ?, ?, ?, 'running', '', ?, NULL)`,
      )
      .run(attemptId, index, input.stepKey, input.label, nowIso())
    return index
  }

  finishStep(
    attemptId: string,
    stepIndex: number,
    patch: { state?: string; summary?: string; label?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE run_attempt_steps SET
          state = COALESCE(?, state),
          summary = COALESCE(?, summary),
          label = COALESCE(?, label),
          ended_at = ?
         WHERE attempt_id = ? AND step_index = ?`,
      )
      .run(patch.state ?? null, patch.summary ?? null, patch.label ?? null, nowIso(), attemptId, stepIndex)
  }

  listSteps(attemptId: string): RunAttemptStep[] {
    const rows = this.db
      .prepare('SELECT * FROM run_attempt_steps WHERE attempt_id = ? ORDER BY step_index ASC')
      .all(attemptId) as unknown as StepRow[]
    return rows.map(mapStepRow)
  }

  /**
   * Settle a pending attempt. Fences stale callbacks. For startup recovery the
   * caller may pass recoveryState; review state starts at unreviewed and is
   * never overwritten here if already reviewed.
   */
  settle(
    attemptId: string,
    input: {
      outcome: Exclude<AttemptOutcome, 'pending'>
      reason?: string
      fence?: AttemptFence
      recoveryState?: RecoveryState
      headCommit?: string
      endedAt?: string
    },
  ): RunAttempt {
    const row = this.db
      .prepare('SELECT * FROM run_attempts WHERE id = ?')
      .get(attemptId) as unknown as AttemptRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '执行尝试不存在。', 'Execution attempt was not found.', { attemptId })
    if (row.outcome !== 'pending') {
      if (input.fence) this.assertFence(row, input.fence)
      return mapAttemptRow(row)
    }
    if (input.fence) this.assertFence(row, input.fence)
    const now = input.endedAt ?? nowIso()
    const recovery = input.recoveryState ?? 'none'
    const reviewState: RecoveryReviewState =
      recovery === 'none' ? row.recovery_review_state : row.recovery_review_state === 'none' ? 'unreviewed' : row.recovery_review_state
    this.db
      .prepare(
        `UPDATE run_attempts SET
          outcome = ?, recovery_state = CASE WHEN recovery_state = 'none' THEN ? ELSE recovery_state END,
          recovery_review_state = ?, head_commit = COALESCE(?, head_commit),
          lease_owner = NULL, lease_until = NULL, lease_token = NULL,
          ended_at = ?, updated_at = ?
         WHERE id = ? AND outcome = 'pending' AND generation = ? AND lease_token = ?`,
      )
      .run(
        input.outcome,
        recovery,
        reviewState,
        input.headCommit ?? null,
        now,
        now,
        attemptId,
        row.generation,
        row.lease_token,
      )
    return this.get(attemptId)
  }

  reviewRecovery(
    attemptId: string,
    input: { expectedRevision: number; finding: 'no_side_effect' | 'changes_preserved' | 'cleanup_required' },
  ): RunAttempt {
    const row = this.db
      .prepare('SELECT * FROM run_attempts WHERE id = ?')
      .get(attemptId) as unknown as AttemptRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '执行尝试不存在。', 'Execution attempt was not found.', { attemptId })
    if (row.recovery_state === 'none') {
      throw new ApiError(422, 'INVALID_STATE_TRANSITION', '该尝试没有待核对的恢复状态。', 'This attempt has no recovery state to review.', { attemptId })
    }
    if (row.recovery_review_state !== 'unreviewed' && row.recovery_review_state !== 'cleanup_required') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '该恢复状态已核对完成，旧记录不可重复改写。', 'This recovery review is already complete.', { attemptId, reviewState: row.recovery_review_state })
    }
    const currentRevision = Number(row.recovery_revision)
    if (currentRevision !== input.expectedRevision) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '恢复状态版本已变化，请刷新后重试。',
        'The recovery revision is stale; refresh before retrying.',
        { attemptId, expectedRevision: input.expectedRevision, currentRevision },
      )
    }
    const nextState: RecoveryReviewState =
      input.finding === 'cleanup_required' ? 'cleanup_required' : 'resolved'
    this.db
      .prepare(
        `UPDATE run_attempts SET recovery_review_state = ?, recovery_revision = recovery_revision + 1, updated_at = ?
         WHERE id = ? AND recovery_revision = ?`,
      )
      .run(nextState, nowIso(), attemptId, input.expectedRevision)
    return this.get(attemptId)
  }
}
