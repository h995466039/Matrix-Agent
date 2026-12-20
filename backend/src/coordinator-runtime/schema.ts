import type { RelayDatabase } from '../db.js'
import { migrateAuthorizations } from './authorization.js'

export function migrateCoordinator(db: RelayDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_sessions (
      mission_id TEXT PRIMARY KEY REFERENCES missions(id) ON DELETE CASCADE,
      roster_json TEXT NOT NULL DEFAULT '[]',
      route_json TEXT,
      reported_seq INTEGER NOT NULL DEFAULT 0,
      target_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS coordinator_jobs (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES coordinator_sessions(mission_id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('route','ask','report')),
      state TEXT NOT NULL CHECK(state IN ('queued','running','failed','completed','canceled')),
      question TEXT,
      input_seq INTEGER,
      error TEXT,
      available_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pm_pending ON coordinator_jobs(mission_id)
      WHERE state IN ('queued','running','failed');
    CREATE INDEX IF NOT EXISTS idx_pm_queue ON coordinator_jobs(available_at) WHERE state = 'queued';
    CREATE INDEX IF NOT EXISTS idx_pm_dirty ON coordinator_sessions(target_seq) WHERE target_seq > reported_seq;
    CREATE INDEX IF NOT EXISTS idx_pm_transcript ON conversation_entries(mission_id, seq)
      WHERE kind IN ('goal','delivery') OR source_key GLOB 'pm:*';
    CREATE TRIGGER IF NOT EXISTS relay_pm_stop AFTER UPDATE OF phase, status ON missions
      WHEN NEW.phase = 'canceled' OR NEW.status = 'canceled' BEGIN
      UPDATE coordinator_jobs SET state = 'canceled', updated_at = NEW.updated_at
        WHERE mission_id = NEW.id AND state IN ('queued','running','failed');
    END;
    CREATE TRIGGER IF NOT EXISTS relay_pm_wakeup AFTER INSERT ON conversation_entries
      WHEN NEW.source_key IS NULL AND (
        (NEW.kind = 'mission' AND (json_extract(NEW.metadata, '$.state') IN ('planned','completed','reworking','verifying') OR NEW.body = 'blocked'))
        OR NEW.kind IN ('approval','delivery')
        OR (NEW.kind = 'message' AND json_extract(NEW.metadata, '$.state') IN ('decision','escalation'))
        OR (NEW.kind = 'step' AND json_extract(NEW.metadata, '$.state') IN ('done','failed','blocked'))
        OR (NEW.kind = 'finalization' AND json_extract(NEW.metadata, '$.state') = 'retrying')
      ) BEGIN
      UPDATE coordinator_sessions SET target_seq = NEW.seq WHERE mission_id = NEW.mission_id;
    END;
  `)
  migrateAuthorizations(db)
  db.exec(`CREATE TRIGGER IF NOT EXISTS relay_managed_authorized AFTER INSERT ON mission_authorizations BEGIN
    INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    VALUES (NEW.mission_id, 'message', NEW.authorized_at, 'human', 'Operator',
      '已授权按计划 v' || NEW.plan_version || ' 托管执行，不包括自动合并或发布。',
      json_object('state', 'authorize', 'sourceId', NEW.id, 'topic', NEW.plan_id), 'pm:authorization:' || NEW.id);
  END;`)
}

export function migrateManagedWakeups(db: RelayDatabase) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_pm_escalation_entries ON conversation_entries(mission_id, json_extract(metadata, '$.sourceId'))
      WHERE kind = 'message' AND json_extract(metadata, '$.state') = 'escalation';
    CREATE TRIGGER IF NOT EXISTS relay_pm_joint_result AFTER INSERT ON mission_decisions
      WHEN NEW.subject_type = 'joint_test' AND EXISTS (SELECT 1 FROM coordinator_sessions WHERE mission_id = NEW.mission_id) BEGIN
      INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata)
      VALUES (NEW.mission_id, 'message', NEW.created_at, 'system', 'Relay', NEW.reason,
        json_object('state', 'decision', 'sourceId', NEW.id, 'topic', 'joint_test'));
    END;
  `)
}

export function migrateCaseHistory(db: RelayDatabase) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS relay_case_history AFTER INSERT ON case_events BEGIN
      INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
      SELECT item.mission_id, 'message', NEW.created_at, 'system', 'Relay',
        CASE WHEN NEW.kind = 'requested' THEN NEW.body || char(10) || '原因：' || item.reason || char(10) || '预期：' || item.expected_result
          ELSE NEW.body END,
        json_object('state', 'case_' || NEW.kind, 'topic', item.purpose, 'sourceId', item.id,
          'projectCode', item.requester_project_code, 'toProjectCode', item.target_project_code,
          'parentId', NEW.message_id, 'attempt', NEW.attempt, 'runId', NEW.run_id), 'case-event:' || NEW.seq
        FROM collaboration_cases item WHERE item.id = NEW.case_id;
      UPDATE coordinator_sessions SET target_seq = (SELECT high_water FROM conversations WHERE mission_id = coordinator_sessions.mission_id)
        WHERE mission_id = (SELECT mission_id FROM collaboration_cases WHERE id = NEW.case_id)
          AND NEW.kind IN ('resolved','rejected');
    END;
  `)
}
