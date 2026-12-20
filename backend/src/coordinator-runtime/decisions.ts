import { recordCaseDecision } from '../collaboration-broker/index.js'
import { redactPublicText } from '../conversation/public-text.js'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import type { ManagedCommand, ManagedDecision } from '../types/conversation.js'
import { nowIso, parseJson, sha256 } from '../util.js'

type DecisionCommand = Extract<ManagedCommand, { kind: 'decide' }>
type Source = {
  id: string
  threadId: string | null
  parentId: string | null
  context: string
  body: string
  seq: number
  round: number
}
type Detail = { decision: ManagedDecision; messages: Source[]; threads: string[] }
type Context = { reason?: string; relatedThreadIds?: string[]; decisionId?: string; suggestedOptions?: string[] }

function pending(db: RelayDatabase, missionId: string, token: string) {
  const rows = db.prepare(`SELECT message.id, message.thread_id AS threadId, message.parent_id AS parentId,
      message.body, message.context_json AS context, message.round, entry.seq
    FROM mission_messages message JOIN conversation_entries entry ON entry.mission_id = message.mission_id
      AND entry.kind = 'message' AND json_extract(entry.metadata, '$.sourceId') = message.id
      AND json_extract(entry.metadata, '$.state') = 'escalation'
    WHERE message.mission_id = ? AND message.type = 'escalation' AND message.state = 'pending'
      AND message.requires_human = 1 ORDER BY entry.seq`).all(missionId) as unknown as Source[]
  if (!rows.length) return []
  const threadRows = db.prepare(`SELECT thread.id, project.code FROM mission_threads thread JOIN projects project ON project.id = thread.project_id
    WHERE thread.mission_id = ?`).all(missionId)
  const projects = new Map(threadRows.map(row => [String(row.id), String(row.code)]))
  const groups = new Map<string, Detail>()
  for (const row of rows) {
    const context = parseJson<Context>(row.context, {})
    const reason = context.reason ?? 'project_question'
    const budget = reason === 'round_limit' ? 'round' : reason === 'turn_budget' ? 'turn' : null
    const threads = [...new Set([...(context.relatedThreadIds ?? []), row.threadId])]
      .filter((threadId): threadId is string => !!threadId && projects.has(threadId))
    const groupKey = JSON.stringify([reason, row.body.trim().replace(/\s+/g, ' '), context.suggestedOptions ?? [], budget ? threads : []])
    let group = groups.get(groupKey)
    if (!group) {
      group = { decision: { id: '', reason: redactPublicText(reason, token), question: redactPublicText(row.body, token),
        projects: [], evidenceSeqs: [], budget, ready: false }, messages: [], threads: [] }
      groups.set(groupKey, group)
    }
    group.messages.push(row)
    group.threads.push(...threads)
  }
  for (const group of groups.values()) {
    group.threads = [...new Set(group.threads)]
    group.decision.projects = group.threads.map(threadId => projects.get(threadId)!)
    group.decision.evidenceSeqs = group.messages.map(row => row.seq)
    group.decision.id = sha256(JSON.stringify([missionId, group.messages, group.threads]))
  }
  return [...groups.values()]
}

export function decisionCards(db: RelayDatabase, missionId: string, token: string, ready: boolean) {
  const groups = pending(db, missionId, token)
  if (!groups.length) return []
  const latest = db.prepare(`SELECT metadata FROM conversation_entries WHERE mission_id = ? AND source_key GLOB 'pm:*'
    AND json_extract(metadata, '$.state') = 'report' ORDER BY seq DESC LIMIT 1`).get(missionId)
  const report = parseJson<{ recommendations?: { id: string; advice: string }[] }>(String(latest?.metadata), {})
  return groups.map(({ decision }) => ({
    ...decision, ready, recommendation: report.recommendations?.find(item => item.id === decision.id)?.advice,
  }))
}

export function recordDecision(services: RelayServices, missionId: string, command: DecisionCommand) {
  const { db, env, collaboration } = services
  const group = pending(db, missionId, env.authToken).find(item => item.decision.id === command.id)
  const ready = db.prepare(`SELECT 1 FROM coordinator_sessions session JOIN missions mission ON mission.id = session.mission_id
    WHERE session.mission_id = ? AND session.target_seq <= session.reported_seq AND mission.status <> 'canceled'
    AND NOT EXISTS (SELECT 1 FROM coordinator_jobs WHERE mission_id = ? AND state IN ('queued','running','failed'))`).get(missionId, missionId)
  if (!group || !ready || (command.decision !== 'reject' && (group.decision.budget ? command.decision !== 'approve' : command.decision !== 'answer'))) {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '请核对最新的协调员建议、待决问题及授权范围。', 'Review the latest decision and scope.')
  }
  const resolution = redactPublicText(command.text.trim(), env.authToken).trim()
  if (!resolution) throw new ApiError(400, 'VALIDATION_ERROR', '请填写公开决策说明。', 'Provide a public decision.')
  const rejected = command.decision === 'reject'
  const label = rejected ? '拒绝请求' : command.decision === 'approve' ? '批准追加预算' : '答复'
  const body = `${label}：${resolution}`
  const now = nowIso()
  for (const source of group.messages) {
    const context = parseJson<Context>(source.context, {})
    db.prepare(`UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ? AND mission_id = ? AND state = 'pending'`)
      .run(now, source.id, missionId)
    if (source.parentId && !rejected) db.prepare(`UPDATE mission_messages SET state = 'resolved', resolved_at = ?
      WHERE id = ? AND mission_id = ? AND type = 'question' AND requires_human = 1 AND state = 'pending'`).run(now, source.parentId, missionId)
    if (context.decisionId) db.prepare(`UPDATE mission_decisions SET state = 'resolved', resolved_at = ?
      WHERE id = ? AND mission_id = ? AND state = 'needs_human'`).run(now, context.decisionId, missionId)
    recordCaseDecision(db, missionId, source.id, resolution, command.id, command.decision)
  }
  const resume: string[] = []
  const first = group.messages[0]!
  for (const threadId of group.threads) {
    const source = group.messages.find(item => item.threadId === threadId) ?? first
    collaboration.createMessage({ missionId, authorType: 'system', authorName: 'Coordinator', toThreadId: threadId,
      type: rejected ? 'note' : 'decision', body, parentId: source.id, requiresHuman: false, round: source.round,
      context: { decision: command.decision, decisionId: command.id, sources: group.messages.map(item => item.id) },
      sourceKey: `pm-decision:${command.id}:${threadId}` })
    if (rejected) continue
    if (group.decision.budget) db.prepare(`UPDATE mission_threads SET round_grants = round_grants + ?, turn_budget = turn_budget + ?
      WHERE id = ? AND mission_id = ?`).run(group.decision.budget === 'round' ? 1 : 0, group.decision.budget === 'turn' ? 10 : 0, threadId, missionId)
    const outstanding = db.prepare(`SELECT 1 FROM mission_messages WHERE mission_id = ? AND thread_id = ? AND type = 'escalation' AND state = 'pending'`).get(missionId, threadId)
    if (outstanding) continue
    db.prepare(`UPDATE mission_threads SET state = 'idle', updated_at = ? WHERE id = ? AND mission_id = ? AND state = 'escalated'`)
      .run(now, threadId, missionId)
    resume.push(threadId)
  }
  return { body, resume, question: group.decision.question, evidenceSeqs: group.decision.evidenceSeqs, messageId: first.id }
}
