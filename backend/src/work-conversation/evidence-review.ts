import type { RelayDatabase } from '../db.js'
import type { Criterion } from '../system-one/policy.js'
import type { StepReviewInput } from '../system-one/task-quality.js'
import type { DeliveryRevision, JointTestAttempt, V5DeliveryStepEvidence } from '../types.js'
import { parseJson } from '../util.js'

type Reference = Criterion['evidence'][number]

export function stepReport(
  db: RelayDatabase, conversationId: string, attemptId: string, reply: string, failed: boolean,
): Pick<StepReviewInput, 'report' | 'fact'> {
  if (failed) return { report: '', fact: 'conflict' }
  const tests = db.prepare(`SELECT payload_json FROM work_conversation_items
    WHERE work_conversation_id = ? AND source_type = 'attempt_test' AND source_id = ?`)
    .all(conversationId, attemptId)
  const lines: string[] = []
  for (const row of tests) {
    const item = parseJson<Record<string, unknown>>(String(row.payload_json), {})
    if (item.attemptId !== attemptId) continue
    if (Number(item.failed) > 0) return { report: '', fact: 'conflict' }
    if (Number.isSafeInteger(item.passed) && Number(item.passed) > 0 && item.failed === 0) {
      lines.push(`本次测试通过 ${item.passed} 项。`)
    }
  }
  const report = [...lines, reply].join('\n').trim()
  return report ? { report } : { report, fact: 'missing' }
}

function stepReferences(
  db: RelayDatabase,
  delivery: DeliveryRevision,
  step: V5DeliveryStepEvidence,
): Reference[] {
  const references: Reference[] = []
  const bySeq = db.prepare(
    `SELECT source_id, payload_json FROM work_conversation_items
     WHERE work_conversation_id = ? AND seq = ? AND source_type = ?`,
  )
  for (const item of delivery.evidence.evidenceItems) {
    if (
      item.attemptId !== step.attemptId || !step.evidenceItemSeqs.includes(item.seq) ||
      (item.stepId && item.stepId !== step.stepId) || (item.projectId && item.projectId !== step.projectId)
    ) continue
    const row = bySeq.get(delivery.conversationId, item.seq, item.sourceType)
    if (!row || typeof row.payload_json !== 'string') continue
    const data = parseJson<Record<string, unknown>>(row.payload_json, {})
    if (data.attemptId !== step.attemptId || (data.planId && data.planId !== delivery.planId)) continue
    const seq = item.seq
    if (item.sourceType === 'attempt_test' && row.source_id === step.attemptId) {
      const passed = Number(data.passed)
      const failed = Number(data.failed)
      if (![passed, failed].every((count) => Number.isSafeInteger(count) && count >= 0)) continue
      references.push({
        seq,
        kind: failed ? 'failure' : 'indirect',
        summary: `工具测试汇总：${passed} 项通过、${failed} 项失败，缺少分项断言。`,
      })
    } else if (item.sourceType === 'attempt_change' && row.source_id === step.attemptId && item.commit === step.commit) {
      references.push({ seq, kind: 'indirect', summary: `本次提交修改了 ${step.files.length} 个文件。` })
    } else if (item.sourceType === 'attempt_reply' && row.source_id === step.attemptId && item.body.trim()) {
      references.push({ seq, kind: 'indirect', summary: '执行者已提供完成情况说明。' })
    } else if (item.sourceType === 'contract_delivery' || item.sourceType === 'contract_verification') {
      const contract = delivery.evidence.contracts.find((entry) => entry.id === row.source_id)
      if (!contract || contract.checksum !== data.checksum || contract.version !== data.version) continue
      const verified = item.sourceType === 'contract_verification'
      const attempt = verified ? contract.verifiedAttemptId : contract.deliveredAttemptId
      const linkedStep = verified ? contract.consumerStepId : contract.providerStepId
      if (attempt !== step.attemptId || linkedStep !== step.stepId) continue
      references.push({ seq, kind: 'indirect', summary: `接口契约 v${contract.version} 已${verified ? '核对' : '交付'}。` })
    }
  }
  return references
}

function jointReference(
  db: RelayDatabase,
  delivery: DeliveryRevision,
  joint: JointTestAttempt | null,
  step: V5DeliveryStepEvidence,
  criterion: string,
): Reference | null {
  if (
    !joint?.result || joint.deliveryDigest !== delivery.digest || joint.deliveryRevisionId !== delivery.id ||
    joint.missionId !== delivery.missionId || joint.conversationId !== delivery.conversationId ||
    joint.revision !== joint.result.revision || joint.resultDigest !== joint.result.resultDigest ||
    !joint.result.projects.some((p) =>
      p.code === step.projectCode && p.attemptId === step.attemptId && p.commit === step.commit,
    )
  ) return null
  // A project-wide green run cannot prove every business condition. Only bind
  // a runner check explicitly named after this criterion, on the exact commit.
  const checks = joint.result.checks.filter((check) => check.name.trim() === criterion.trim())
  if (!checks.length) return null
  const row = db.prepare(
    `SELECT seq, payload_json FROM work_conversation_items
     WHERE work_conversation_id = ? AND source_type = 'joint_test_result' AND source_id = ?`,
  ).get(delivery.conversationId, joint.id)
  if (!row || typeof row.payload_json !== 'string') return null
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  if (payload.resultDigest !== joint.resultDigest || payload.deliveryDigest !== delivery.digest) return null
  const seq = Number(row.seq)
  if (checks.some((check) => !check.passed)) return { seq, kind: 'failure', summary: `联调未通过：${criterion}` }
  const assertion = checks.find((check) => /\b(?:assert(?:\.\w+)?|expect)\s*\(/.test(check.detail ?? ''))
  return assertion
    ? { seq, kind: 'assertion', summary: `联调断言通过：${criterion}。${assertion.detail}` }
    : { seq, kind: 'indirect', summary: `联调检查通过：${criterion}。缺少断言明细。` }
}

export function reviewCriteria(
  db: RelayDatabase,
  delivery: DeliveryRevision,
  joint: JointTestAttempt | null,
): Criterion[] {
  const ownsAttempt = db.prepare(
    `SELECT 1 FROM mission_steps step
     JOIN runs run ON run.id = step.run_id AND run.mission_id = step.mission_id
     JOIN run_attempts attempt ON attempt.id = run.current_attempt_id
     WHERE step.id = ? AND step.plan_id = ? AND step.mission_id = ?
       AND attempt.work_conversation_id = ? AND attempt.project_id = ? AND attempt.id = ?`,
  )
  return delivery.evidence.steps.flatMap((step) => {
    const linked = step.attemptId && ownsAttempt.get(
      step.stepId, delivery.planId, delivery.missionId, delivery.conversationId, step.projectId, step.attemptId,
    )
    const references = linked ? stepReferences(db, delivery, step) : []
    return step.acceptance.map((criterion, criterionIndex) => {
      const check = linked && jointReference(db, delivery, joint, step, criterion)
      return {
        stepId: step.stepId,
        criterionIndex,
        criterion,
        evidence: check ? [check, ...references] : references,
      }
    })
  })
}
