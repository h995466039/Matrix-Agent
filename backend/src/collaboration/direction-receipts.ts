import type { RelayDatabase } from '../db.js'
import type { MissionThread, Run } from '../types.js'
import { nowIso, parseJson } from '../util.js'
import type { DirectionAck, DirectionMode, DirectionReceipt, MissionDirection } from './direction-types.js'

type Delivery = { runId: string; startedAt: string; artifactBoundary: number; live: boolean }
type DirectionContext = {
  memoryId: string
  mode: DirectionMode
  projectCodes: string[]
  receipts: DirectionReceipt[]
  deliveries?: Record<string, Delivery>
}
type DirectionRow = {
  id: string; text: string; createdAt: string; messageId: string; context_json: string
  planId: string | null; runBoundary: number | null
}

// A decision is immutable. Its original operator message is the durable receipt
// ledger, including the exact run attempt that was given each direction ID.
function directionRows(db: RelayDatabase, missionId: string) {
  const rows = db.prepare(`SELECT d.id, d.reason AS text, d.created_at AS createdAt, d.subject_id AS planId,
    json_extract(d.evidence_json, '$.runBoundary') AS runBoundary, m.id AS messageId, m.context_json
    FROM mission_decisions d JOIN mission_messages m ON m.source_key = 'control:' || d.id AND m.mission_id = d.mission_id
    WHERE d.mission_id = ? AND d.subject_type = 'direction' AND d.source = 'human' AND d.decision = 'direct'
    ORDER BY d.rowid DESC`).all(missionId) as DirectionRow[]
  return rows.flatMap(row => {
    const context = parseJson<DirectionContext | null>(row.context_json, null)
    // Old control messages remain available in history. They cannot prove
    // which repositories received them and must never inherit current evidence.
    return Array.isArray(context?.receipts) ? [{ ...row, context }] : []
  })
}

export function listDirections(db: RelayDatabase, missionId: string): MissionDirection[] {
  return directionRows(db, missionId).map(({ id, text, createdAt, messageId, context }) => ({
    id, text, createdAt, messageId, mode: context.mode, projectCodes: context.projectCodes, receipts: context.receipts,
  }))
}

export function revalidationForPlan(db: RelayDatabase, missionId: string, planId: string) {
  return db.prepare(`SELECT id, json_extract(evidence_json, '$.runBoundary') AS runBoundary
    FROM mission_decisions WHERE mission_id = ? AND subject_id = ? AND subject_type = 'direction'
    AND source = 'human' AND decision = 'direct' AND json_extract(evidence_json, '$.mode') = 'revalidate'
    ORDER BY rowid DESC LIMIT 1`).get(missionId, planId) as { id: string; runBoundary: number } | undefined
}

/** Scope pinned direction memory as well as the message feed. Explicitly name
 * pending IDs even when the unread page or the memory page is already full. */
export function threadDirections(db: RelayDatabase, thread: MissionThread) {
  const entries = directionRows(db, thread.missionId)
  const hiddenMemory = new Set<string>()
  const directions: Array<{ id: string; text: string; mode: DirectionMode }> = []
  const plan = db.prepare('SELECT plan_id FROM missions WHERE id = ?').get(thread.missionId)
  const active = plan?.plan_id ? revalidationForPlan(db, thread.missionId, String(plan.plan_id)) : undefined
  for (const { id, text, context } of entries) {
    const receipt = context.receipts.find(item => item.threadId === thread.id)
    const revalidate = context.mode === 'revalidate'
    if (!receipt || (revalidate && active?.id !== id)) {
      hiddenMemory.add(context.memoryId)
      continue
    }
    if (receipt.verificationRunId || (!revalidate && receipt.acknowledgedAt)) continue
    if (revalidate || directions.length < 20) {
      directions.push({ id, text, mode: context.mode })
    } else {
      hiddenMemory.add(context.memoryId)
    }
  }
  return { directions, hiddenMemory }
}

function saveContext(db: RelayDatabase, messageId: string, context: DirectionContext) {
  db.prepare('UPDATE mission_messages SET context_json = ? WHERE id = ?').run(JSON.stringify(context), messageId)
}

export function recordDirectionContext(db: RelayDatabase, thread: MissionThread, runId: string, ids: string[], live = false) {
  if (!ids.length) return
  db.transaction(() => {
    const run = db.prepare(`SELECT started_at AS startedAt,
      COALESCE((SELECT MAX(rowid) FROM artifacts WHERE run_id = r.id), 0) AS artifactBoundary
      FROM runs r WHERE id = ? AND mission_id = ? AND thread_id = ? AND state = 'running'`)
      .get(runId, thread.missionId, thread.id) as { startedAt: string; artifactBoundary: number } | undefined
    if (!run) return
    for (const row of directionRows(db, thread.missionId)) {
      if (!ids.includes(row.id)) continue
      const context = row.context
      const receipt = context.receipts.find(item => item.threadId === thread.id)
      if (!receipt) continue
      // A file written to a live inbox isn't proof that it was read.
      if (!live) receipt.contextAt ??= nowIso()
      context.deliveries ??= {}
      context.deliveries[thread.id] = { runId, startedAt: run.startedAt, artifactBoundary: run.artifactBoundary, live }
      saveContext(db, row.messageId, context)
    }
  })
}

/** Derive no acknowledgements from cursors, statuses, handoffs or reports.
 * Evidence comes solely from the run manager, never from outbox assertions. */
export function finishDirectionTurn(db: RelayDatabase, run: Run, acks: DirectionAck[]) {
  const threadId = run.threadId
  if (!threadId) return
  db.transaction(() => {
    const attempt = db.prepare(`SELECT rowid AS ordinal FROM runs WHERE id = ? AND mission_id = ? AND thread_id = ?
      AND project_id = ? AND started_at = ? AND state NOT IN ('running','queued','paused')`)
      .get(run.id, run.missionId, threadId, run.projectId, run.startedAt) as { ordinal: number } | undefined
    if (!attempt) return
    for (const row of directionRows(db, run.missionId)) {
      const { context } = row
      const receipt = context.receipts.find(item => item.threadId === threadId)
      const delivery = context.deliveries?.[threadId]
      if (!receipt || delivery?.runId !== run.id || delivery.startedAt !== run.startedAt) continue
      delete context.deliveries![threadId]
      const ack = acks.find(a => a.id === row.id)
      if (ack && !receipt.acknowledgedAt) {
        const now = nowIso()
        receipt.contextAt ??= now
        receipt.acknowledgedAt = now
        receipt.ackRunId = run.id
        if (ack.note) receipt.ackNote = ack.note
      }
      const work = run.turnKind === 'work'
      const verify = run.turnKind === 'verify'
      const controlled = context.mode === 'revalidate' && row.runBoundary !== null && attempt.ordinal > row.runBoundary &&
        (verify || (work && run.stepId && db.prepare(`SELECT 1 FROM mission_steps WHERE id = ? AND plan_id = ? AND run_id = ?`)
          .get(run.stepId, row.planId, run.id)))
      // A live update may be acknowledged but the tests could predate it.
      // Ordinary notifications require an explicit ack in this very turn.
      if (!delivery.live && (work || verify) && (controlled || (context.mode === 'notify' && ack)) &&
          !['blocked', 'canceled'].includes(run.state)) {
        if (work) {
          receipt.executedAt = run.startedAt
          receipt.runId = run.id
          delete receipt.verificationRunId
          receipt.artifactIds = []
          delete receipt.testRunId
          delete receipt.testCounts
        } else {
          receipt.verificationRunId = run.id
        }
        const artifacts = db.prepare(`SELECT id, kind FROM artifacts WHERE mission_id = ? AND run_id = ? AND rowid > ? ORDER BY rowid`)
          .all(run.missionId, run.id, delivery.artifactBoundary) as Array<{ id: string; kind: string }>
        receipt.artifactIds.push(...artifacts.map(a => a.id))
        const { testsPassed: passed, testsFailed: failed, testsSkipped: skipped } = run.evidence
        const total = passed + failed + skipped
        // Reassignment/retry can reuse a run id with old evidence still present
        // until the new CLI attempt has actually archived a fresh test report.
        if (total > 0 && artifacts.some(a => a.kind === 'test-report')) {
          receipt.testRunId = run.id
          receipt.testCounts = { passed, failed, skipped, total }
        }
      }
      saveContext(db, row.messageId, context)
    }
  })
}
