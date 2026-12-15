import type { RelayDatabase } from '../db.js'
import type { MissionDelivery, MissionPlan, MissionStep, MissionVerification } from '../types.js'
import { parseJson, sha256 } from '../util.js'

export function deliveryRevision(plan: MissionPlan, steps: MissionStep[], verifications: MissionVerification[]): string {
  // Even under the same plan, a new run or verification invalidates old buttons.
  return sha256(JSON.stringify([
    plan.id,
    steps.map((step) => [step.id, step.runId, step.acceptedAt, step.acceptanceState]),
    verifications.map((item) => item.id).sort(),
  ])).slice(0, 24)
}

/**
 * Project the same decision for lists, bootstrap and the cockpit, in one query
 * per hydration batch. A new successful verification supersedes any older
 * delivery decision, including one made against the same plan. Use insertion
 * order, not timestamps (two decisions can share the same millisecond).
 */
export function loadDeliveries(db: RelayDatabase, ids: string[]): Map<string, MissionDelivery> {
  const rows = db.prepare(
    `SELECT m.id, m.phase, d.decision, d.reason, d.created_at, d.evidence_json
     FROM missions m
     JOIN mission_plans p ON p.id = (SELECT id FROM mission_plans WHERE mission_id = m.id ORDER BY version DESC LIMIT 1)
     LEFT JOIN mission_decisions d ON d.rowid = (
       SELECT MAX(rowid) FROM mission_decisions WHERE mission_id = m.id AND subject_id = p.id AND (
         (subject_type = 'delivery' AND source = 'human') OR
         (subject_type = 'plan' AND category = 'verification' AND decision = 'passed')
       )
     )
     WHERE m.id IN (${ids.map(() => '?').join(',')}) AND m.intent = 'build' AND p.state = 'aligned'
     AND (
       (m.phase IN ('implementing','verifying','reworking') AND m.status != 'canceled' AND d.decision = 'rework')
       OR (m.phase = 'completed' AND m.status = 'completed'
         AND EXISTS (SELECT 1 FROM mission_steps WHERE plan_id = p.id AND state = 'done')
         AND NOT EXISTS (SELECT 1 FROM mission_steps WHERE plan_id = p.id AND NOT (
           (state = 'done' AND acceptance_state = 'accepted') OR (state = 'canceled' AND acceptance_state = 'waived')
         ))
         AND (SELECT MIN(state = 'passed') FROM mission_verifications WHERE mission_id = m.id AND plan_id = p.id) = 1
       )
     )`,
  ).all(...ids) as Array<{
    id: string; phase: string; decision: string | null; reason: string; created_at: string; evidence_json: string
  }>
  const result = new Map<string, MissionDelivery>()
  for (const row of rows) {
    if (row.phase !== 'completed') {
      const { stepId } = parseJson<{ stepId?: string }>(row.evidence_json, {})
      result.set(row.id, { state: 'reworking', decidedAt: row.created_at, stepId, reason: row.reason })
    } else if (row.decision === 'accepted') {
      result.set(row.id, { state: 'accepted', decidedAt: row.created_at })
    } else if (row.decision !== 'rework') {
      result.set(row.id, { state: 'pending' })
    }
  }
  return result
}
