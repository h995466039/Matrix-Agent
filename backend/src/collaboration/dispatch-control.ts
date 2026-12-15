import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { Mission } from '../types.js'

export const directionPreviewSchema = z.object({
  text: z.string().trim().min(1).max(800),
  messageId: z.string().trim().min(1).optional(),
  projectCodes: z.array(z.string().trim().min(1).max(100)).min(1).optional(),
})

export const dispatchControlSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('hold'), text: z.string().trim().min(1).max(800).optional() }),
  z.object({ action: z.literal('resume'), holdId: z.string().trim().min(1) }),
  directionPreviewSchema.extend({
    action: z.literal('direct'),
    mode: z.enum(['notify', 'revalidate']).optional(),
    revision: z.string().trim().min(1).max(128).optional(),
  }),
])
export type DispatchControl = z.infer<typeof dispatchControlSchema>

/** Only explicit human dispatch decisions affect the queue. The decision log is
 * append-only and already durable; no in-memory latch or second source of truth. */
export function loadDispatchHolds(db: RelayDatabase, ids: string[]) {
  const result = new Map<string, NonNullable<Mission['dispatchHold']>>()
  if (!ids.length) return result
  const rows = db.prepare(`SELECT id, mission_id, reason, created_at FROM mission_decisions
    WHERE decision = 'hold' AND rowid IN (
      SELECT MAX(rowid) FROM mission_decisions WHERE mission_id IN (${ids.map(() => '?').join(',')})
      AND subject_type = 'dispatch_control' AND source = 'human' GROUP BY mission_id
    )`).all(...ids) as Array<{ id: string; mission_id: string; reason: string; created_at: string }>
  for (const row of rows) result.set(row.mission_id, { id: row.id, reason: row.reason, createdAt: row.created_at })
  return result
}

export function getDispatchHold(db: RelayDatabase, missionId: string) {
  return loadDispatchHolds(db, [missionId]).get(missionId)
}
