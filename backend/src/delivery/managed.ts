import type { DeliveryReport, ManagedAcceptance } from './types.js'
import { planAuthorization } from '../coordinator-runtime/authorization.js'
import { redactPublicText } from '../conversation/public-text.js'
import type { RelayDatabase } from '../db.js'
import { notFound } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import type { DeliveryEvidence, MissionAction } from '../types.js'
import { parseJson } from '../util.js'

type Binding = DeliveryEvidence & { managedAcceptance?: ManagedAcceptance }
type Gate = { enabled: boolean; reason?: string; reasonEn?: string; reportSeq?: number }

function reportFor(db: RelayDatabase, missionId: string, revision: string, signedSeq?: number) {
  const row = db.prepare(`SELECT entry.seq, entry.body, entry.created_at, entry.metadata, job.input_seq,
      session.target_seq, session.reported_seq
    FROM conversation_entries entry JOIN coordinator_sessions session ON session.mission_id = entry.mission_id
    LEFT JOIN coordinator_jobs job ON job.id = json_extract(entry.metadata, '$.sourceId')
      AND job.mission_id = entry.mission_id AND job.kind = 'report' AND job.state = 'completed'
    WHERE entry.mission_id = ? AND entry.kind = 'message' AND entry.actor = 'coordinator'
      AND entry.source_key GLOB 'pm:*' AND json_extract(entry.metadata, '$.state') = 'report'
      AND (? IS NULL OR entry.seq = ?) ORDER BY entry.seq DESC LIMIT 1`)
    .get(missionId, signedSeq ?? null, signedSeq ?? null)
  if (!row?.input_seq || !String(row.body).trim() || Number(row.input_seq) >= Number(row.seq)) return
  if (signedSeq === undefined && (Number(row.input_seq) !== Number(row.reported_seq) || Number(row.target_seq) > Number(row.input_seq))) return
  const metadata = parseJson<{ deliveryRevision?: string; evidenceSeqs?: number[] }>(String(row.metadata), {})
  const refs = metadata.evidenceSeqs
  if (metadata.deliveryRevision !== revision || !Array.isArray(refs) || !refs.length || refs.length > 12 ||
      refs.some(seq => !Number.isSafeInteger(seq) || seq <= 0 || seq > Number(row.input_seq))) return
  const count = db.prepare(`SELECT count(*) AS total FROM conversation_entries WHERE mission_id = ?
    AND seq IN (SELECT value FROM json_each(?)) AND actor <> 'coordinator' AND kind <> 'finalization'`)
    .get(missionId, JSON.stringify(refs))
  if (Number(count?.total) !== refs.length) return
  return { seq: Number(row.seq), createdAt: String(row.created_at), body: String(row.body), evidenceSeqs: refs }
}

function blocked(reason: string, reasonEn: string): Gate {
  return { enabled: false, reason, reasonEn }
}

export function managedDeliveryGate(db: RelayDatabase, missionId: string, binding: Binding): Gate | undefined {
  const session = db.prepare(`SELECT mission.status, mission.phase, mission.plan_id FROM coordinator_sessions session
    JOIN missions mission ON mission.id = session.mission_id WHERE session.mission_id = ?`).get(missionId)
  if (!session) return undefined
  if (session.status !== 'completed' || session.phase !== 'completed' || session.plan_id !== binding.planId ||
      !planAuthorization(db, missionId)?.authorized) {
    return blocked('目标或计划与授权不一致，请先核对授权。', 'The current plan does not match its authorization.')
  }
  if (binding.verification !== 'current' || !binding.verifications.length || binding.verifications.some(item => item.state !== 'passed') ||
      !binding.managedAcceptance?.matrix.length || binding.managedAcceptance.matrix.some(item =>
        item.acceptanceState !== 'waived' && (item.acceptanceState !== 'accepted' || item.checks.some(check => check.required && check.state !== 'passed')))) {
    return blocked('验收条件或验证证据尚未通过，请核对或退回返工。', 'Acceptance requirements or evidence are incomplete.')
  }
  const missing = (binding.managedAcceptance?.requirements ?? [])
    .filter(item => item.conclusion !== 'passed' && item.conclusion !== 'waived')
  if (missing.length) {
    const names = missing.slice(0, 3).map(item => item.text).join('；')
    return blocked(
      `原始验收条件未满足或未拆分为步骤：${names}${missing.length > 3 ? ` 等 ${missing.length} 项` : ''}`,
      `Original acceptance criteria are unmet or uncovered: ${missing.slice(0, 3).map(item => item.text).join('; ')}`,
    )
  }
  if (binding.joint.state === 'running' || (binding.joint.required && binding.joint.state !== 'passed')) {
    return blocked('联调尚未完成或本轮必需的联调未通过。', 'Wait for the current joint checks to pass.')
  }
  const pending = db.prepare(`SELECT
    EXISTS(SELECT 1 FROM collaboration_cases WHERE mission_id = ? AND state <> 'resolved'
      AND (blocking = 1 OR state IN ('escalated','rejected'))) AS unresolved,
    EXISTS(SELECT 1 FROM approvals WHERE mission_id = ? AND state = 'pending') OR
    EXISTS(SELECT 1 FROM mission_decisions WHERE mission_id = ? AND state = 'needs_human') OR
    EXISTS(SELECT 1 FROM mission_messages WHERE mission_id = ? AND state = 'pending'
      AND (type = 'escalation' OR requires_human = 1)) AS decisions,
    EXISTS(SELECT 1 FROM runs run LEFT JOIN run_finalization_jobs job ON job.run_id = run.id AND job.attempt = run.attempt
      WHERE run.mission_id = ? AND (run.state IN ('queued','running','waiting','blocked','paused') OR job.state <> 'completed')) AS working,
    EXISTS(SELECT 1 FROM coordinator_jobs WHERE mission_id = ? AND state IN ('queued','running','failed')) AS processing`)
    .get(missionId, missionId, missionId, missionId, missionId, missionId)!
  if (pending.decisions) return blocked('仍有待决问题或审批，请先处理。', 'Resolve pending decisions and approvals first.')
  if (pending.unresolved) return blocked('仍有阻断事项未落实，收到答复不等于已解决。', 'Blocking cases still require evidence of resolution.')
  if (pending.working) return blocked('仍有项目执行或结果归档未完结。', 'Project runs or result archival are still pending.')
  if (pending.processing) return blocked('请等待协调员完成当前汇报或重试失败的调用。', 'Wait for the coordinator or retry the failed turn.')
  const report = reportFor(db, missionId, binding.revision)
  if (!report) return blocked('协调员尚未针对本次交付修订提交有效报告。', 'A coordinator report for this exact delivery revision is required.')
  return { enabled: true, reportSeq: report.seq }
}

export function applyManagedDeliveryGate(db: RelayDatabase, missionId: string, binding: Binding, actions: MissionAction[]) {
  const accept = actions.find(action => action.kind === 'accept_delivery')
  if (!accept?.enabled) return
  const gate = managedDeliveryGate(db, missionId, binding)
  if (!gate) return
  if (gate.enabled) accept.id = `accept-delivery-${binding.revision}-report-${gate.reportSeq}`
  else {
    accept.enabled = false
    accept.reason = gate.reason!
    accept.reasonEn = gate.reasonEn!
  }
}

export function managedDeliveryReport(services: RelayServices, missionId: string): DeliveryReport {
  const { db, env } = services
  const snapshot = services.collaboration.getSnapshot(missionId)
  if (!snapshot.mission.managed) throw notFound('托管交付', missionId)
  const binding: Binding | undefined = snapshot.deliveryEvidence
  const accepted = snapshot.delivery?.state === 'accepted'
  const receipt = accepted && binding ? db.prepare(`SELECT json_extract(evidence_json, '$.coordinatorReportSeq') AS seq
    FROM mission_decisions WHERE mission_id = ? AND subject_type = 'delivery' AND subject_id = ?
      AND decision = 'accepted' AND source = 'human' ORDER BY rowid DESC LIMIT 1`).get(missionId, binding.planId) : undefined
  const report = binding && (!accepted || receipt?.seq) ? reportFor(db, missionId, binding.revision,
    accepted ? Number(receipt?.seq) : undefined) : undefined
  const acceptance = binding?.managedAcceptance
  const data: DeliveryReport = {
    missionId, state: snapshot.delivery?.state ?? 'unavailable', revision: binding?.revision,
    goal: acceptance?.goal ?? snapshot.mission.brief, planSummary: acceptance?.planSummary ?? snapshot.plan?.summary ?? '',
    report, matrix: acceptance?.matrix ?? [], requirements: acceptance?.requirements ?? [], evidence: binding,
    actions: snapshot.actions.filter(action => action.kind === 'accept_delivery' || action.kind === 'rework_delivery'),
  }
  return JSON.parse(JSON.stringify(data, (_key, value) => typeof value === 'string' ? redactPublicText(value, env.authToken) : value)) as DeliveryReport
}
