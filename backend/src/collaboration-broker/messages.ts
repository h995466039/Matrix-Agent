import type { RelayDatabase } from '../db.js'
import type { MissionPlanService } from '../collaboration/plans.js'
import type { CaseEvent } from '../types/conversation.js'
import type { MissionThread, OutboxMessage, Run } from '../types.js'
import { planAuthorization } from '../coordinator-runtime/authorization.js'
import { makeId, nowIso } from '../util.js'
import { questionPolicy } from './policy.js'

interface CaseInput {
  db: RelayDatabase
  plans: Pick<MissionPlanService, 'createMessage'>
  run: Run
  thread: MissionThread
  target?: MissionThread
  message: OutboxMessage
  index: number
  context: Record<string, unknown>
}

function source(input: CaseInput) {
  return `case:${input.run.id}:${input.run.attempt ?? 1}:${input.index}`
}

function append(input: CaseInput, caseId: string, kind: CaseEvent['kind'], body: string, messageId?: string) {
  const { db, run } = input
  const timestamp = nowIso()
  db.prepare(`INSERT INTO case_events(case_id, kind, run_id, attempt, message_id, body, source_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(caseId, kind, run.id, run.attempt ?? 1, messageId ?? null, body, `${source(input)}:${kind}`, timestamp)
  db.prepare('UPDATE collaboration_cases SET updated_at = ? WHERE id = ?').run(timestamp, caseId)
}

function escalate(input: CaseInput, caseId: string, reason: string, parentId?: string) {
  const { db, plans, thread, run, message } = input
  const body = `${thread.projectCode} → ${message.to}：${reason}。${message.body}`
  const escalation = plans.createMessage({
    missionId: thread.missionId, threadId: thread.id, toThreadId: thread.id, authorType: 'system', authorName: 'Relay',
    type: 'escalation', topic: '跨项目协作待协调', body, requiresHuman: true, round: 1, parentId,
    sourceKey: `case-escalation:${caseId}`, context: { reason: 'collaboration_case', caseId, runId: run.id, relatedThreadIds: [thread.id] },
  })
  if (parentId) db.prepare(`UPDATE mission_messages SET state = 'escalated' WHERE id = ? AND state = 'pending'`).run(parentId)
  db.prepare(`UPDATE collaboration_cases SET state = 'escalated', escalation_message_id = ? WHERE id = ?`).run(escalation.id, caseId)
  append(input, caseId, 'escalated', body, escalation.id)
}

function ask(input: CaseInput) {
  const { db, plans, thread, target, run, message, context } = input
  const policy = questionPolicy(db, run, thread, target, message)
  const current = db.prepare(`SELECT * FROM collaboration_cases WHERE mission_id = ? AND scope_digest = ? AND fingerprint = ?`)
    .get(thread.missionId, policy.scope, policy.fingerprint)
  if (current) {
    const caseId = String(current.id)
    const existing = current.resolution ?? current.decision ?? current.answer
    if (existing) {
      const reference = String(current.answer_message_id ?? current.escalation_message_id ?? caseId)
      const citation = plans.createMessage({ missionId: thread.missionId, authorType: 'system', authorName: 'Relay', toThreadId: thread.id,
        type: 'note', topic: '已有协作依据', body: `引用 ${reference}：${existing}`, requiresHuman: false, round: 0,
        context: { origin: 'case_reference', caseId, evidenceRef: reference }, sourceKey: `${source(input)}:citation` })
      append(input, caseId, 'reused', String(existing), citation.id)
      return
    }
    append(input, caseId, 'merged', message.body, String(current.question_message_id ?? current.escalation_message_id))
    const attempts = db.prepare(`SELECT count(DISTINCT run_id || ':' || attempt) AS total FROM case_events
      WHERE case_id = ? AND kind IN ('requested','merged')`).get(caseId)
    if (current.state === 'sent' && Number(attempts?.total) >= 3) {
      escalate(input, caseId, '同一问题已连续三轮没有进展', String(current.question_message_id))
    }
    return
  }
  const caseId = makeId('CAS')
  const timestamp = nowIso()
  db.prepare(`INSERT INTO collaboration_cases(id, mission_id, scope_digest, fingerprint, requester_project_id,
    requester_project_code, target_project_id, target_project_code, purpose, reason, expected_result, related_step_ids,
    dependency_refs, blocking, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?)`)
    .run(caseId, thread.missionId, policy.scope, policy.fingerprint, thread.projectId, thread.projectCode,
      target?.projectId ?? null, policy.targetCode, message.body, policy.reason, policy.expected,
      JSON.stringify(policy.relatedStepIds), JSON.stringify(policy.dependencyRefs), policy.blocking ? 1 : 0, timestamp, timestamp)
  append(input, caseId, 'requested', message.body)
  if (policy.issue || !target || message.requiresHuman) {
    escalate(input, caseId, policy.issue || '发起方请求人工判断')
    return
  }
  if (policy.known) {
    const answer = policy.known.body.slice(0, 1200)
    const reference = plans.createMessage({ missionId: thread.missionId, authorType: 'system', authorName: 'Relay', toThreadId: thread.id,
      type: 'answer', topic: message.topic, body: `引用 ${policy.known.reference}：${answer}`, requiresHuman: false, round: 1,
      context: { origin: 'case_reference', caseId, evidenceRef: policy.known.reference }, sourceKey: `case-reference:${caseId}` })
    db.prepare(`UPDATE collaboration_cases SET state = 'answered', answer = ?, answer_message_id = ?, evidence_refs = ? WHERE id = ?`)
      .run(answer, reference.id, JSON.stringify([policy.known.reference]), caseId)
    append(input, caseId, 'reused', answer, reference.id)
    return
  }
  const question = plans.createMessage({ missionId: thread.missionId, threadId: thread.id, toThreadId: target.id, authorType: 'agent',
    authorName: `${run.harness} ${thread.role}`, type: 'question', topic: message.topic, body: message.body, requiresHuman: false,
    round: 1, context: { ...context, caseId, reason: policy.reason, expectedResult: policy.expected, blocking: policy.blocking }, sourceKey: source(input) })
  db.prepare('UPDATE collaboration_cases SET question_message_id = ? WHERE id = ?').run(question.id, caseId)
  append(input, caseId, 'sent', message.body, question.id)
}

function answer(input: CaseInput) {
  const { db, plans, thread, target, run, message, context } = input
  if (!target || !message.parentId || message.requiresHuman) return false
  const authorization = planAuthorization(db, thread.missionId)
  if (!authorization?.authorized) return false
  const parent = db.prepare(`SELECT item.id FROM collaboration_cases item JOIN mission_messages question ON question.id = item.question_message_id
    WHERE item.mission_id = ? AND item.scope_digest = ? AND item.requester_project_id = ? AND item.target_project_id = ?
      AND item.state = 'sent' AND question.id = ? AND question.state = 'pending' AND question.thread_id = ? AND question.to_thread_id = ?`)
    .get(thread.missionId, authorization.digest, target.projectId, thread.projectId, message.parentId, target.id, thread.id)
  if (!parent) return false
  const caseId = String(parent.id)
  const response = plans.createMessage({ missionId: thread.missionId, threadId: thread.id, toThreadId: target.id, authorType: 'agent',
    authorName: `${run.harness} ${thread.role}`, type: 'answer', topic: message.topic, body: message.body, requiresHuman: false,
    parentId: message.parentId, round: 1, context: { ...context, caseId }, sourceKey: source(input), deferResume: true })
  db.prepare(`UPDATE collaboration_cases SET state = 'answered', answer_message_id = ?, answer = ? WHERE id = ?`)
    .run(response.id, message.body, caseId)
  append(input, caseId, 'answered', message.body, response.id)
  return true
}

export function routeCaseMessage(input: CaseInput) {
  const { db, message, thread, run } = input
  return db.transaction(() => {
    const previous = db.prepare(`SELECT 1 FROM case_events WHERE source_key IN (?, ?, ?, ?)`)
      .get(...['requested', 'merged', 'answered', 'reused'].map(kind => `${source(input)}:${kind}`))
    if (previous) return 'duplicate'
    if (!message.body.trim() || !db.prepare(`SELECT 1 FROM runs WHERE id = ? AND attempt = ? AND mission_id = ? AND thread_id = ? AND project_id = ?
      AND state IN ('waiting','passed','completed')`)
      .get(run.id, run.attempt ?? 1, thread.missionId, thread.id, thread.projectId)) return 'invalid'
    if (message.type === 'question') {
      ask(input)
      return 'recorded'
    }
    return message.type === 'answer' && answer(input) ? 'answered' : 'invalid'
  })
}
