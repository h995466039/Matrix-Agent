import type { RelayDatabase } from '../db.js'
import type { CaseEvent, CollaborationCase } from '../types/conversation.js'
import { redactPublicText } from '../conversation/public-text.js'
import { nowIso, parseJson } from '../util.js'

export type { CaseEvent, CollaborationCase } from '../types/conversation.js'

export function migrateCollaborationCases(db: RelayDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collaboration_cases (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES coordinator_sessions(mission_id) ON DELETE CASCADE,
      scope_digest TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      requester_project_id TEXT NOT NULL,
      requester_project_code TEXT NOT NULL,
      target_project_id TEXT,
      target_project_code TEXT NOT NULL,
      purpose TEXT NOT NULL,
      reason TEXT NOT NULL,
      expected_result TEXT NOT NULL,
      related_step_ids TEXT NOT NULL,
      dependency_refs TEXT NOT NULL,
      evidence_refs TEXT NOT NULL DEFAULT '[]',
      blocking INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('sent','answered','escalated','decided','rejected','resolved')),
      question_message_id TEXT UNIQUE,
      answer_message_id TEXT UNIQUE,
      escalation_message_id TEXT UNIQUE,
      answer TEXT,
      decision TEXT,
      resolution TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(mission_id, scope_digest, fingerprint)
    );
    CREATE TABLE IF NOT EXISTS case_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id TEXT NOT NULL REFERENCES collaboration_cases(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      run_id TEXT,
      attempt INTEGER,
      message_id TEXT,
      decision_id TEXT,
      body TEXT NOT NULL,
      source_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_case_events_case ON case_events(case_id, seq);
    CREATE INDEX IF NOT EXISTS idx_managed_reply_source ON runs(thread_id, trigger_message_id) WHERE turn_kind = 'reply';
    CREATE TRIGGER IF NOT EXISTS relay_unique_case_reply BEFORE UPDATE OF trigger_message_id, thread_id, turn_kind ON runs
      WHEN NEW.turn_kind = 'reply' AND NEW.trigger_message_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM coordinator_sessions WHERE mission_id = NEW.mission_id)
        AND EXISTS (SELECT 1 FROM runs pending WHERE pending.thread_id = NEW.thread_id AND pending.turn_kind = 'reply'
          AND pending.trigger_message_id = NEW.trigger_message_id AND pending.id <> NEW.id AND pending.state NOT IN ('failed','canceled'))
      BEGIN SELECT RAISE(ABORT, 'Collaboration message already has a reply turn'); END;
    CREATE TABLE IF NOT EXISTS case_context (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      case_id TEXT NOT NULL REFERENCES collaboration_cases(id) ON DELETE CASCADE,
      state TEXT NOT NULL,
      PRIMARY KEY(run_id, attempt, case_id)
    );
  `)
}

export function listCollaborationCases(db: RelayDatabase, missionId: string, authToken = ''): CollaborationCase[] {
  const rows = db.prepare(`SELECT * FROM collaboration_cases WHERE mission_id = ? ORDER BY updated_at DESC, rowid DESC`).all(missionId)
  if (!rows.length) return []
  const clean = (value: unknown) => redactPublicText(String(value), authToken)
  const optional = (value: unknown) => value ? clean(value) : undefined
  const list = (value: unknown) => parseJson<string[]>(String(value), []).map(clean)
  const events = new Map<string, CaseEvent[]>()
  const history = db.prepare(`SELECT event.* FROM case_events event JOIN collaboration_cases item ON item.id = event.case_id
    WHERE item.mission_id = ? ORDER BY event.seq`).all(missionId)
  for (const entry of history) {
    const caseId = String(entry.case_id)
    const items = events.get(caseId) ?? []
    items.push({ seq: Number(entry.seq), kind: entry.kind as CaseEvent['kind'], runId: optional(entry.run_id),
      attempt: entry.attempt ? Number(entry.attempt) : undefined, messageId: optional(entry.message_id), decisionId: optional(entry.decision_id),
      consumerStepId: optional(entry.consumer_step_id), checkId: optional(entry.check_id),
      contractRevision: optional(entry.contract_revision),
      body: clean(entry.body), createdAt: String(entry.created_at) })
    events.set(caseId, items)
  }
  return rows.map(row => ({
    id: String(row.id), missionId, requesterProjectId: String(row.requester_project_id), requesterProjectCode: clean(row.requester_project_code),
    targetProjectId: optional(row.target_project_id), targetProjectCode: clean(row.target_project_code),
    purpose: clean(row.purpose), reason: clean(row.reason), expectedResult: clean(row.expected_result),
    relatedStepIds: list(row.related_step_ids), dependencyRefs: list(row.dependency_refs), evidenceRefs: list(row.evidence_refs),
    blocking: Boolean(row.blocking), state: row.state as CollaborationCase['state'], questionMessageId: optional(row.question_message_id),
    answerMessageId: optional(row.answer_message_id), escalationMessageId: optional(row.escalation_message_id),
    answer: optional(row.answer), decision: optional(row.decision), resolution: optional(row.resolution),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), events: events.get(String(row.id)) ?? [],
  }))
}

export function recordCaseDecision(db: RelayDatabase, missionId: string, escalationMessageId: string, resolution: string, decisionId: string,
  decision: 'answer' | 'approve' | 'reject' = 'answer') {
  if (!resolution.trim() || !decisionId.trim()) return
  db.transaction(() => {
    const timestamp = nowIso()
    const state = decision === 'reject' ? 'rejected' : 'decided'
    const row = db.prepare(`UPDATE collaboration_cases SET state = ?, decision = ?, updated_at = ?
      WHERE mission_id = ? AND escalation_message_id = ? AND state = 'escalated' RETURNING id`)
      .get(state, resolution, timestamp, missionId, escalationMessageId)
    if (!row) return
    db.prepare(`INSERT INTO case_events(case_id, kind, message_id, decision_id, body, source_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(String(row.id), state, escalationMessageId, decisionId, resolution, `decision:${row.id}:${decisionId}`, timestamp)
  })
}
