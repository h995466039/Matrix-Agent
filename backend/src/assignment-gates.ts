import type { RelayDatabase } from './db.js'
import type { Proposal, StartAuthorization } from './assignment-types.js'
import type { TurnKind } from './types.js'
import { assignmentConflict, missionAssignment } from './assignment-store.js'
import { managedBlocked, recordManagedStart } from './coordinator-runtime/authorization.js'
import { ApiError } from './errors.js'
import { nowIso } from './util.js'

export function assertAssignmentEditable(db: RelayDatabase, missionId: string) {
  const managed = db.prepare(`SELECT phase FROM missions JOIN coordinator_sessions ON mission_id = missions.id
    WHERE mission_id = ? AND phase IN ('verifying','completed')`).get(missionId)
  if (managed) throw new ApiError(409, 'INVALID_STATE_TRANSITION',
    '托管任务正在验证或已完成，请先退回返工，不能直接改写授权范围。',
    'Request rework before editing the scope of a verifying or completed managed task.',
    { missionId, phase: managed.phase })
  const locked = db.prepare(`SELECT mission.phase FROM assignment_missions link
    JOIN missions mission ON mission.id = link.mission_id
    WHERE link.mission_id = ? AND mission.phase IN ('verifying','completed')`).get(missionId)
  if (locked) throw new ApiError(409, 'INVALID_STATE_TRANSITION',
    '蓝图任务正在验证或已完成，不能直接修改本轮分工。请先退回返工或另建需求。',
    'The blueprint is verifying or complete. Request rework or create a new brief before changing its assignment.',
    { missionId, phase: locked.phase })
}

export function recordAuthorizedStart(db: RelayDatabase, missionId: string, input: StartAuthorization) {
  const reauthorized = recordManagedStart(db, missionId, input)
  const proposal = missionAssignment(db, missionId)
  if (!proposal) {
    if (input.confirmationId) throw assignmentConflict({ missionId })
    return reauthorized
  }
  const confirmation = proposal.confirmation
  if (!proposal.current || confirmation?.state !== 'bound' || confirmation.confirmationId !== input.confirmationId ||
      proposal.planId !== input.expectedPlanId || proposal.planVersion !== input.expectedPlanVersion) {
    throw assignmentConflict({ missionId, planId: proposal.planId, planVersion: proposal.planVersion })
  }
  const previous = db.prepare('SELECT 1 FROM assignment_starts WHERE mission_id = ?').get(missionId)
  const inserted = db.prepare(`INSERT INTO assignment_starts(confirmation_id, mission_id, started_at)
    VALUES (?, ?, ?) ON CONFLICT(confirmation_id) DO NOTHING`).run(confirmation.confirmationId, missionId, nowIso())
  return !!previous && !!inserted.changes
}

export function hasAssignmentStart(db: RelayDatabase, proposal: Proposal): boolean {
  return proposal.confirmation?.state === 'bound' && !!db.prepare(`SELECT 1 FROM assignment_starts
    WHERE confirmation_id = ? AND mission_id = ?`).get(proposal.confirmation.confirmationId, proposal.missionId!)
}

export interface TurnTarget {
  projectId: string
  turnKind?: TurnKind | null
  stepId?: string | null
  agentId?: string | null
  runId?: string
}

export function assignmentBlocked(db: RelayDatabase, missionId: string, target?: TurnTarget): boolean {
  if (managedBlocked(db, missionId, target)) return true
  if (target?.turnKind && target.turnKind !== 'work' && target.turnKind !== 'verify') return false
  const proposal = missionAssignment(db, missionId)
  if (!proposal) return false
  if (!hasAssignmentStart(db, proposal)) return true
  if (!target) return false
  if (target.turnKind === 'verify') return !proposal.planSteps?.some(step => step.projectId === target.projectId)
  const step = proposal.planSteps?.find(item => item.id === target.stepId && item.projectId === target.projectId)
  if (!step || step.agentId !== (target.agentId ?? undefined)) return true
  return !!target.runId && !db.prepare('SELECT 1 FROM mission_steps WHERE id = ? AND run_id = ?').get(step.id, target.runId)
}

export function assertAssignmentStarted(db: RelayDatabase, missionId: string, target?: TurnTarget) {
  if (assignmentBlocked(db, missionId, target)) throw assignmentConflict({ missionId })
}
