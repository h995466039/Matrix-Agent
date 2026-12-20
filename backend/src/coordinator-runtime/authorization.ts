import { executionScope } from '../assignment-store.js'
import { managedStart, type StartAuthorization } from '../assignment-types.js'
import type { TurnTarget } from '../assignment-gates.js'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import type { MissionStep, Run } from '../types.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'

export function migrateAuthorizations(db: RelayDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mission_authorizations (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES coordinator_sessions(mission_id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE RESTRICT,
      plan_version INTEGER NOT NULL,
      digest TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      authorized_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_authorizations_mission ON mission_authorizations(mission_id);
  `)
}

interface ManagedSession {
  route_json: string | null
  project_ids_json: string
  plan_id: string | null
  intent: string
  phase: string
  status: string
}

function session(db: RelayDatabase, missionId: string) {
  return db.prepare(`SELECT route_json, project_ids_json, plan_id, intent, phase, status
    FROM coordinator_sessions JOIN missions ON missions.id = coordinator_sessions.mission_id
    WHERE mission_id = ?`).get(missionId) as unknown as ManagedSession | undefined
}

function selectedProjects(db: RelayDatabase, current: ManagedSession) {
  const route = parseJson<{ candidates?: Array<{ projectCode: string }> } | null>(current.route_json, null)
  if (!Array.isArray(route?.candidates) || route.candidates.some(item => typeof item?.projectCode !== 'string')) return []
  const codes = new Set(route.candidates.map(item => item.projectCode.toUpperCase()))
  const rows = db.prepare('SELECT id, code FROM projects WHERE id IN (SELECT value FROM json_each(?))').all(current.project_ids_json)
  if (rows.length !== codes.size || rows.some(project => !codes.has(String(project.code).toUpperCase()))) return []
  return rows.map(project => String(project.id)).sort()
}

function validDependencies(steps: MissionStep[]) {
  const pending = new Map(steps.map(step => [step.id, step.dependsOn]))
  const resolved = new Set<string>()
  while (pending.size) {
    const before = pending.size
    for (const [stepId, dependencies] of pending) {
      if (!dependencies.every(dependency => resolved.has(dependency))) continue
      pending.delete(stepId)
      resolved.add(stepId)
    }
    if (before === pending.size) return false
  }
  return true
}

function authorizationSnapshot(db: RelayDatabase, missionId: string, current = session(db, missionId)) {
  if (!current || current.intent !== 'build') return undefined
  const execution = executionScope(db, missionId)
  if (!execution || execution.plan.state !== 'aligned' || execution.plan.id !== current.plan_id) return undefined
  const { plan, plannedSteps, threads, steps, scope } = execution
  const projects = selectedProjects(db, current)
  if (!plannedSteps.length || !validDependencies(plannedSteps) || plannedSteps.some(step =>
    !projects.includes(step.projectId) || threads.get(step.threadId ?? '')?.project_id !== step.projectId)) return undefined
  const scopeJson = JSON.stringify({ missionId, planId: plan.id, planVersion: plan.version, summary: plan.summary, projects, scope })
  const digest = sha256(scopeJson)
  const previous = db.prepare(`SELECT digest FROM mission_authorizations WHERE mission_id = ?
    ORDER BY rowid DESC LIMIT 1`).get(missionId)
  return { planId: plan.id, planVersion: plan.version, digest, authorized: previous?.digest === digest,
    previous, scopeJson, steps }
}

export function planAuthorization(db: RelayDatabase, missionId: string) {
  const snapshot = authorizationSnapshot(db, missionId)
  if (!snapshot) return undefined
  const { planId, planVersion, digest, authorized } = snapshot
  return { planId, planVersion, digest, authorized }
}

function conflict(missionId: string) {
  return new ApiError(409, 'INVALID_STATE_TRANSITION',
    '托管任务需要在协调员会话中核对并授权当前计划，不能直接派发项目回合。',
    'Review and authorize the current plan in the coordinator session instead of dispatching directly.', { missionId })
}

export function assertManualDispatch(db: RelayDatabase, missionId: string) {
  if (session(db, missionId)) throw conflict(missionId)
}

export async function startManaged(services: RelayServices, missionId: string, digest: string): Promise<Run[]> {
  const plan = planAuthorization(services.db, missionId)
  if (!plan || plan.digest !== digest) throw conflict(missionId)
  if (plan.authorized) return []
  return services.collaboration.startImplementation(missionId, { [managedStart]: digest })
}

export function recordManagedStart(db: RelayDatabase, missionId: string, input: StartAuthorization) {
  const current = session(db, missionId)
  if (!current && !input[managedStart]) return false
  const snapshot = current && input[managedStart] ? authorizationSnapshot(db, missionId, current) : undefined
  if (!snapshot || snapshot.digest !== input[managedStart] || snapshot.authorized) throw conflict(missionId)
  if (db.prepare("SELECT 1 FROM approvals WHERE mission_id = ? AND state = 'pending' LIMIT 1").get(missionId)) {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请先处理任务的待审批事项。', 'Resolve pending approvals before starting.', { missionId })
  }
  db.prepare(`INSERT INTO mission_authorizations(id, mission_id, plan_id, plan_version, digest, scope_json, authorized_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(makeId('AUT'), missionId, snapshot.planId, snapshot.planVersion,
      snapshot.digest, snapshot.scopeJson, nowIso())
  return !!snapshot.previous
}

export function managedBlocked(db: RelayDatabase, missionId: string, target?: TurnTarget) {
  const current = session(db, missionId)
  if (!current) return false
  if (target && (current.phase === 'canceled' || current.phase === 'completed' || current.status === 'canceled')) return true
  if (target?.turnKind === 'analysis' || target?.turnKind === 'align' || target?.turnKind === 'answer') {
    if (target.turnKind === 'align' ? current.phase !== 'aligning' : current.phase !== 'analyzing') return true
    if ((target.turnKind === 'answer') !== (current.intent === 'ask')) return true
    return !selectedProjects(db, current).includes(target.projectId)
  }
  const snapshot = authorizationSnapshot(db, missionId, current)
  if (!snapshot?.authorized) return true
  if (!target) return false
  const step = snapshot.steps.find(item => item.projectId === target.projectId &&
    (target.turnKind !== 'work' || item.id === target.stepId))
  if (!step || step.agentId !== (target.agentId ?? undefined)) return true
  if (target.turnKind === 'verify') return current.phase !== 'verifying'
  if (target.turnKind === 'review' || target.turnKind === 'reply') return false
  if (target.turnKind !== 'work' || current.phase !== 'implementing') return true
  return !!target.runId && !db.prepare('SELECT 1 FROM mission_steps WHERE id = ? AND run_id = ?').get(step.id, target.runId)
}
