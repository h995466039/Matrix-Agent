import type { RelayDatabase } from '../db.js'
import type { AnswerRound, RunFinalizationState, RunState } from '../types.js'
import { parseJson } from '../util.js'

interface AnswerRow {
  project_id: string
  thread_id: string
  project_code: string
  run_id: string | null
  attempt: number
  state: RunState
  blocked_reason: string | null
  engine_result: string | null
  result_json: string
  finalization_state: RunFinalizationState | null
  last_error: string | null
}

export function answerText(engineResult?: string | null, summary?: string): string {
  const text = engineResult?.trim() || summary?.trim() || ''
  return /^(?:Coordination turn completed\.?|Quick answer turn completed\.?|快速问答回合已完成。?)$/i.test(text) ? '' : text
}

export function readAnswerRound(db: RelayDatabase, missionId: string): AnswerRound | undefined {
  const question = db.prepare(`SELECT message.id, message.context_json, mission.project_ids_json
    FROM mission_messages message JOIN missions mission ON mission.id = message.mission_id
    WHERE message.mission_id = ? AND message.source_key = ? AND message.type = 'question'
      AND message.author_type = 'human' AND mission.intent = 'ask'`)
    .get(missionId, `${missionId}:ask-round`) as { id: string; context_json: string | null; project_ids_json: string } | undefined
  if (!question) return undefined
  const context = parseJson<{ projectIds?: string[]; errors?: Record<string, string> }>(question.context_json ?? '', {})
  const projects = new Set(context.projectIds ?? parseJson<string[]>(question.project_ids_json, []))
  const rows = db.prepare(`SELECT thread.project_id, thread.id AS thread_id, project.code AS project_code,
      answer.id AS run_id, answer.attempt, answer.state, answer.blocked_reason, answer.engine_result,
      answer.result_json, job.state AS finalization_state, job.last_error
    FROM mission_threads thread JOIN projects project ON project.id = thread.project_id
    LEFT JOIN runs answer ON answer.rowid = (
      SELECT candidate.rowid FROM runs candidate
      WHERE candidate.mission_id = thread.mission_id AND candidate.thread_id = thread.id
        AND candidate.project_id = thread.project_id AND candidate.turn_kind = 'answer'
        AND (candidate.trigger_message_id = ? OR (? = 1 AND candidate.trigger_message_id IS NULL AND candidate.turn_index = 1))
      ORDER BY candidate.turn_index DESC, candidate.rowid DESC LIMIT 1
    )
    LEFT JOIN run_finalization_jobs job ON job.run_id = answer.id AND job.attempt = answer.attempt
    WHERE thread.mission_id = ? ORDER BY thread.created_at, thread.rowid`)
    .all(question.id, context.projectIds ? 0 : 1, missionId) as unknown as AnswerRow[]
  const targets = rows.filter(row => projects.has(row.project_id)).map((row): AnswerRound['targets'][number] => {
    const target = { projectId: row.project_id, threadId: row.thread_id, projectCode: row.project_code }
    const error = context.errors?.[row.project_id]
    if (!row.run_id) return { ...target, state: 'missing', reason: error }
    const run = { ...target, runId: row.run_id, attempt: row.attempt }
    if (row.finalization_state && row.finalization_state !== 'completed') {
      return { ...run, state: 'finalizing', reason: row.last_error ?? undefined }
    }
    if (['failed', 'canceled'].includes(row.state)) {
      return { ...run, state: 'failed', reason: error || row.blocked_reason || undefined }
    }
    if (row.state !== 'completed') return { ...run, state: 'active', reason: row.blocked_reason ?? undefined }
    const summary = parseJson<{ summary?: string }>(row.result_json, {}).summary
    return answerText(row.engine_result, summary) ? { ...run, state: 'answered' } : { ...run, state: 'empty', reason: error }
  })
  return { questionId: question.id, targets }
}

export function answerNeedsRetry(target: AnswerRound['targets'][number]): boolean {
  return target.state === 'failed' || target.state === 'empty' || target.state === 'missing'
}
