import type { RelayDatabase } from '../db.js'

export interface ReworkPromptRequirement {
  decisionId: string
  deliveryRevisionId: string
  deliveryRevision: number
  reason: string
}

interface ReworkPromptRow {
  decisionId: string
  deliveryRevisionId: string
  deliveryRevision: number | bigint
  reason: string | null
}

/**
 * Resolve the latest rework decision only for the exact active mission, plan
 * version, project and plan step that is about to run. The reworked delivery
 * revision must still be in `rework_requested`, so stale decisions from an
 * older delivery/revision or another step/project/conversation never leak into
 * the execution prompt.
 */
export function latestReworkPromptRequirement(
  db: RelayDatabase,
  input: {
    conversationId: string
    missionId: string
    planId: string
    planVersion: number
    projectId: string
    stepId: string
  },
): ReworkPromptRequirement | null {
  const row = db
    .prepare(
      `SELECT d.id AS decisionId, d.delivery_revision_id AS deliveryRevisionId,
              dr.revision AS deliveryRevision, d.reason AS reason
       FROM delivery_decisions d
       JOIN delivery_revisions dr
         ON dr.id = d.delivery_revision_id
        AND dr.work_conversation_id = d.work_conversation_id
        AND dr.mission_id = d.mission_id
       JOIN mission_steps s
         ON s.id = d.step_id
        AND s.mission_id = d.mission_id
        AND s.plan_id = dr.plan_id
       JOIN work_conversations wc
         ON wc.id = d.work_conversation_id
        AND wc.active_mission_id = d.mission_id
       WHERE d.work_conversation_id = ?
         AND d.mission_id = ?
         AND d.action = 'rework'
         AND d.step_id = ?
         AND s.project_id = ?
         AND dr.plan_id = ?
         AND dr.plan_version = ?
         AND dr.state = 'rework_requested'
         AND d.id = (
           SELECT d2.id
           FROM delivery_decisions d2
           JOIN delivery_revisions dr2
             ON dr2.id = d2.delivery_revision_id
            AND dr2.work_conversation_id = d2.work_conversation_id
            AND dr2.mission_id = d2.mission_id
           WHERE d2.work_conversation_id = d.work_conversation_id
             AND d2.mission_id = d.mission_id
             AND d2.action = 'rework'
           ORDER BY d2.created_at DESC, d2.rowid DESC
           LIMIT 1
         )
       LIMIT 1`,
    )
    .get(
      input.conversationId,
      input.missionId,
      input.stepId,
      input.projectId,
      input.planId,
      input.planVersion,
    ) as unknown as ReworkPromptRow | undefined
  if (!row) return null
  const reason = typeof row.reason === 'string' ? row.reason.trim() : ''
  if (!reason) return null
  return {
    decisionId: String(row.decisionId),
    deliveryRevisionId: String(row.deliveryRevisionId),
    deliveryRevision: Number(row.deliveryRevision),
    reason: reason.slice(0, 2000),
  }
}
