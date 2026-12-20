import type { RelayDatabase } from '../db.js'
import type { MissionThread, OutboxDocument, Run } from '../types.js'
import { acceptanceChecksFromStep } from '../collaboration/shared.js'
import { normalizeRequirement } from '../delivery/requirements.js'
import { planAuthorization } from '../coordinator-runtime/authorization.js'
import { nowIso, parseJson } from '../util.js'

export function caseContext(db: RelayDatabase, thread: MissionThread, runId: string) {
  const current = db.prepare(`SELECT attempt FROM runs WHERE id = ? AND mission_id = ? AND thread_id = ?`)
    .get(runId, thread.missionId, thread.id)
  if (!current) return []
  const scope = planAuthorization(db, thread.missionId)
  const rows = db.prepare(`SELECT id, state, purpose, reason, expected_result, answer, decision, blocking, evidence_refs, scope_digest
    FROM collaboration_cases WHERE mission_id = ? AND requester_project_id = ? AND state IN ('answered','decided')
    AND (scope_digest = ? OR scope_digest LIKE 'unapproved:%') ORDER BY blocking DESC, updated_at LIMIT 20`)
    .all(thread.missionId, thread.projectId, scope?.authorized ? scope.digest : '')
  const receipt = db.prepare(`INSERT INTO case_context(run_id, attempt, case_id, state) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`)
  return rows.map(row => {
    receipt.run(runId, Number(current.attempt), String(row.id), String(row.state))
    return { caseId: String(row.id), state: String(row.state), question: String(row.purpose), reason: String(row.reason),
      expectedResult: String(row.expected_result), answer: String(row.answer ?? row.decision), blocking: Boolean(row.blocking),
      evidenceRefs: parseJson<string[]>(String(row.evidence_refs), []) }
  })
}

function verifiedReferences(db: RelayDatabase, run: Run, refs: string[]) {
  const artifact = db.prepare(`SELECT 1 FROM artifacts item JOIN runs owner ON owner.id = item.run_id AND owner.attempt = item.attempt
    WHERE item.id = ? AND item.mission_id = ? AND owner.project_id = ? AND owner.thread_id = ? AND owner.id = ? AND item.attempt = ?
      AND item.kind IN ('patch','test-report','contract','handoff') AND item.checksum_sha256 <> '' AND owner.state IN ('waiting','passed','completed')`)
  return [...new Set(refs)].filter(reference => {
    if (reference === `run:${run.id}:${run.attempt ?? 1}`) {
      return !!db.prepare(`SELECT 1 FROM runs WHERE id = ? AND attempt = ? AND mission_id = ? AND project_id = ?
        AND state IN ('waiting','passed','completed') AND json_type(evidence_json, '$.testsPassed') = 'integer'
        AND json_extract(evidence_json, '$.testsPassed') > 0
        AND json_extract(evidence_json, '$.testsFailed') = 0`).get(run.id, run.attempt ?? 1, run.missionId, run.projectId)
    }
    return !!artifact.get(reference, run.missionId, run.projectId, run.threadId ?? null, run.id, run.attempt ?? 1)
  })
}

function hardEvidence(db: RelayDatabase, run: Run, row: {
  case_id: string; related_step_ids: string; dependency_refs: string; answer_message_id: string | null
}, item: NonNullable<OutboxDocument['caseConfirm']>[number]) {
  if (!row.answer_message_id && !db.prepare(`SELECT 1 FROM case_events WHERE case_id = ? AND kind IN ('answered','decided')
    AND (message_id IS NOT NULL OR decision_id IS NOT NULL) LIMIT 1`).get(row.case_id)) {
    return '答复或决定尚未记录'
  }
  const related = parseJson<string[]>(row.related_step_ids, [])
  if (!item.consumerStepId || !related.includes(item.consumerStepId)) return '缺少与本事项关联的消费步骤'
  const step = db.prepare(`SELECT id, acceptance_json, acceptance_checks_json FROM mission_steps
    WHERE id = ? AND mission_id = ? AND project_id = ?`).get(item.consumerStepId, run.missionId, run.projectId) as {
      id: string; acceptance_json: string; acceptance_checks_json: string
    } | undefined
  if (!step) return '消费步骤不存在或不属于发起项目'
  const checks = parseJson<Array<{ label: string; kind: string; required: boolean; state: string; detail: string }>>(
    step.acceptance_checks_json, [])
  const requiredChecks = checks.length ? checks : acceptanceChecksFromStep({
    acceptance: parseJson<string[]>(step.acceptance_json, []),
  })
  const wanted = item.checkId?.trim()
  if (!wanted) return '缺少专项验收检查标识'
  const matched = requiredChecks.find(check => check.required && normalizeRequirement(check.label) === normalizeRequirement(wanted))
  if (!matched) return '专项验收检查不属于该消费步骤的必需验收项'
  if (matched.state === 'failed') return '专项验收检查未通过'
  const contracts = parseJson<string[]>(row.dependency_refs, []).filter(dep => dep.startsWith('interface:'))
  if (contracts.length) {
    const revision = item.contractRevision?.trim()
    if (!revision || !contracts.some(dep => dep === `interface:${revision}` || dep.endsWith(`:v${revision}`) || dep.endsWith(`:${revision}`))) {
      return '当前契约修订与确认所依据的版本不一致'
    }
  }
  if (item.contractRevision?.trim() && !contracts.length) return '本事项没有可核对的接口契约依赖'
  return undefined
}

export function confirmCases(db: RelayDatabase, run: Run, confirmations: NonNullable<OutboxDocument['caseConfirm']>) {
  return db.transaction(() => {
    const authorization = planAuthorization(db, run.missionId)
    const rejected: string[] = []
    for (const item of confirmations) {
      const row = db.prepare(`SELECT item.id AS case_id, item.blocking, item.scope_digest, item.evidence_refs,
          item.related_step_ids, item.dependency_refs, item.answer_message_id FROM collaboration_cases item
        JOIN case_context receipt ON receipt.case_id = item.id AND receipt.state = item.state
        JOIN runs source ON source.id = receipt.run_id AND source.attempt = receipt.attempt AND source.mission_id = item.mission_id
        WHERE item.id = ? AND item.mission_id = ? AND item.requester_project_id = ? AND item.requester_project_id = source.project_id
          AND item.state IN ('answered','decided') AND source.id = ? AND source.attempt = ? AND source.thread_id = ?
          AND source.state IN ('waiting','passed','completed')`).get(item.caseId, run.missionId, run.projectId, run.id, run.attempt ?? 1, run.threadId ?? null) as {
            case_id: string; blocking: number; scope_digest: string; evidence_refs: string; related_step_ids: string;
            dependency_refs: string; answer_message_id: string | null
          } | undefined
      const key = `confirmed:${item.caseId}:${run.id}:${run.attempt ?? 1}`
      if (db.prepare('SELECT 1 FROM case_events WHERE source_key = ?').get(key)) continue
      const evidence = verifiedReferences(db, run, item.evidenceRefs ?? [])
      const hard = row?.blocking ? hardEvidence(db, run, row, item) : undefined
      if (!row || !item.resolution.trim() || (row.blocking && (!evidence.length || hard)) ||
          (!String(row.scope_digest).startsWith('unapproved:') && (!authorization?.authorized || authorization.digest !== row.scope_digest))) {
        rejected.push(item.caseId)
        continue
      }
      const refs = [...parseJson<string[]>(String(row.evidence_refs), []), ...evidence]
      const timestamp = nowIso()
      db.prepare(`UPDATE collaboration_cases SET state = 'resolved', resolution = ?, evidence_refs = ?, updated_at = ? WHERE id = ?`)
        .run(item.resolution, JSON.stringify(refs), timestamp, item.caseId)
      db.prepare(`INSERT INTO case_events(case_id, kind, run_id, attempt, body, source_key, created_at,
          consumer_step_id, check_id, contract_revision)
        VALUES (?, 'resolved', ?, ?, ?, ?, ?, ?, ?, ?)`).run(item.caseId, run.id, run.attempt ?? 1, item.resolution, key, timestamp,
        item.consumerStepId ?? null, item.checkId ?? null, item.contractRevision ?? null)
    }
    return rejected
  })
}

export function pendingCases(db: RelayDatabase, missionId: string, projectId: string) {
  return !!db.prepare(`SELECT 1 FROM collaboration_cases WHERE mission_id = ? AND requester_project_id = ?
    AND state <> 'resolved' AND (blocking = 1 OR state IN ('escalated','rejected')) LIMIT 1`).get(missionId, projectId)
}
