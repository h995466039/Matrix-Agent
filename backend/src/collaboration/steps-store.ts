import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import type { CollaborationLogger } from './domain.js'
import type {
  MissionInterface,
  MissionPlan,
  MissionStep,
  MissionStepState,
  MissionVerification,
  StepAcceptanceCheck,
} from '../types.js'
import { makeId, nowIso, parseJson } from '../util.js'

/**
 * Row-level access for plans, steps, interfaces and verifications.
 *
 * Every function takes the connection it needs and nothing else, so the domain
 * services above it cannot reach into unrelated state.
 */

export function currentPlan(db: RelayDatabase, missionId: string): MissionPlan | undefined {
    const row = db
      .prepare(
        'SELECT * FROM mission_plans WHERE mission_id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(missionId) as
      | {
          id: string
          mission_id: string
          version: number
          state: MissionPlan['state']
          summary: string
          created_by: string
          created_at: string
          updated_at: string
        }
      | undefined
    return row
      ? {
          id: row.id,
          missionId: row.mission_id,
          version: Number(row.version),
          state: row.state,
          summary: row.summary,
          createdBy: row.created_by,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : undefined
  }

export function listSteps(db: RelayDatabase, missionId: string): MissionStep[] {
    const rows = db
      .prepare(
        `SELECT s.*, p.code AS project_code
         FROM mission_steps s JOIN projects p ON p.id = s.project_id
         WHERE s.mission_id = ? ORDER BY s.order_index ASC, s.created_at ASC`,
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      project_id: string
      project_code: string
      thread_id: string | null
      title: string
      description: string
      state: MissionStepState
      depends_on_json: string
      acceptance_json: string
      acceptance_state: string
      acceptance_checks_json: string
      acceptance_note: string
      accepted_at: string | null
      accepted_by: string | null
      order_index: number
      progress: number
      run_id: string | null
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      projectId: row.project_id,
      projectCode: row.project_code,
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      title: row.title,
      description: row.description,
      state: row.state,
      dependsOn: parseJson<string[]>(row.depends_on_json, []),
      acceptance: parseJson<string[]>(row.acceptance_json, []),
      acceptanceState:
        row.acceptance_state === 'accepted' ||
        row.acceptance_state === 'rework' ||
        row.acceptance_state === 'waived'
          ? row.acceptance_state
          : 'pending',
      acceptanceChecks: parseJson<StepAcceptanceCheck[]>(
        row.acceptance_checks_json,
        [],
      ).filter(
        (check) =>
          check &&
          typeof check.label === 'string' &&
          (check.state === 'passed' ||
            check.state === 'failed' ||
            check.state === 'pending'),
      ),
      acceptanceNote: row.acceptance_note,
      ...(row.accepted_at ? { acceptedAt: row.accepted_at } : {}),
      ...(row.accepted_by ? { acceptedBy: row.accepted_by } : {}),
      orderIndex: Number(row.order_index),
      progress: Number(row.progress),
      ...(row.run_id ? { runId: row.run_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

export function sqlUpdateStep(db: RelayDatabase, stepId: string,
    patch: {
      state?: MissionStepState
      progress?: number
      run_id?: string | null
      acceptance_state?: MissionStep['acceptanceState']
      acceptance_checks_json?: string
      acceptance_note?: string
      accepted_at?: string | null
      accepted_by?: string | null
    },): void {
    const entries: string[] = []
    const values: Array<string | number | null> = []
    if (patch.state !== undefined) {
      entries.push('state = ?')
      values.push(patch.state)
    }
    if (patch.progress !== undefined) {
      entries.push('progress = ?')
      values.push(patch.progress)
    }
    if (patch.run_id !== undefined) {
      entries.push('run_id = ?')
      values.push(patch.run_id)
    }
    if (patch.acceptance_state !== undefined) {
      entries.push('acceptance_state = ?')
      values.push(patch.acceptance_state)
    }
    if (patch.acceptance_checks_json !== undefined) {
      entries.push('acceptance_checks_json = ?')
      values.push(patch.acceptance_checks_json)
    }
    if (patch.acceptance_note !== undefined) {
      entries.push('acceptance_note = ?')
      values.push(patch.acceptance_note)
    }
    if (patch.accepted_at !== undefined) {
      entries.push('accepted_at = ?')
      values.push(patch.accepted_at)
    }
    if (patch.accepted_by !== undefined) {
      entries.push('accepted_by = ?')
      values.push(patch.accepted_by)
    }
    if (entries.length === 0) return
    entries.push('updated_at = ?')
    values.push(nowIso(), stepId)
    db.prepare(`UPDATE mission_steps SET ${entries.join(', ')} WHERE id = ?`).run(...values)
  }

export function listInterfaces(db: RelayDatabase, missionId: string): MissionInterface[] {
    const rows = db
      .prepare(
        'SELECT * FROM mission_interfaces WHERE mission_id = ? ORDER BY created_at ASC',
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      from_project_code: string
      to_project_code: string
      topic: string
      owner_project_code: string
      contract_ref: string | null
      contract_content: string
      contract_checksum: string
      state: MissionInterface['state']
      version: number
      proposal: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      fromProjectCode: row.from_project_code,
      toProjectCode: row.to_project_code,
      topic: row.topic,
      ownerProjectCode: row.owner_project_code,
      ...(row.contract_ref ? { contractRef: row.contract_ref } : {}),
      contractContent: row.contract_content,
      contractChecksum: row.contract_checksum,
      state: row.state,
      version: Number(row.version),
      proposal: row.proposal,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

export function listVerifications(db: RelayDatabase, missionId: string): MissionVerification[] {
    const rows = db
      .prepare(
        'SELECT * FROM mission_verifications WHERE mission_id = ? ORDER BY created_at ASC',
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      scope: MissionVerification['scope']
      subject: string
      state: MissionVerification['state']
      checks_json: string
      summary: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      scope: row.scope,
      subject: row.subject,
      state: row.state,
      checks: parseJson<MissionVerification['checks']>(row.checks_json, []),
      summary: row.summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

export function insertVerification(db: RelayDatabase, missionId: string,
    planId: string,
    scope: MissionVerification['scope'],
    subject: string,
    state: MissionVerification['state'],
    checks: MissionVerification['checks'],
    summary: string,): void {
    const now = nowIso()
    db
      .prepare(
        `INSERT INTO mission_verifications(
          id, mission_id, plan_id, scope, subject, state, checks_json, summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(makeId('VER'), missionId, planId, scope, subject, state, JSON.stringify(checks), summary, now, now)
  }

export function upsertProgress(db: RelayDatabase, events: EventBus, step: MissionStep,
    state: string,
    percent: number,
    summary: string,
    runId?: string,): void {
    const now = nowIso()
    db
      .prepare(
        `INSERT INTO mission_progress(
          id, mission_id, step_id, project_code, state, percent, summary, blocker, run_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT(step_id) DO UPDATE SET
          state = excluded.state, percent = excluded.percent, summary = excluded.summary,
          run_id = excluded.run_id, updated_at = excluded.updated_at`,
      )
      .run(
        makeId('PRG'),
        step.missionId,
        step.id,
        step.projectCode,
        state,
        Math.max(0, Math.min(100, percent)),
        summary,
        runId ?? null,
        now,
        now,
      )
    events.emit(
      'progress.updated',
      { missionId: step.missionId, stepId: step.id, state, percent, summary },
      { missionId: step.missionId },
    )
  }

export function updateStep(db: RelayDatabase, events: EventBus, stepId: string,
    patch: { state?: MissionStepState; progress?: number },): void {
    sqlUpdateStep(db, stepId, { ...(patch.state ? { state: patch.state } : {}), ...(patch.progress !== undefined ? { progress: patch.progress } : {}) })
    const step = db
      .prepare(
        `SELECT s.id AS id, s.mission_id AS mission_id, p.code AS project_code
         FROM mission_steps s JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
      )
      .get(stepId) as { id: string; mission_id: string; project_code: string } | undefined
    if (step) {
      events.emit(
        'step.updated',
        { missionId: step.mission_id, stepId, state: patch.state, progress: patch.progress },
        { missionId: step.mission_id },
      )
    }
  }
