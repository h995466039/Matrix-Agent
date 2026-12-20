import type { RelayDatabase } from '../db.js'
import type { ConversationEntry } from '../types/conversation.js'

type EntrySource = {
  table: string
  select: string
  join?: string
  filter?: string
  change?: string
}

const sources: Record<Exclude<ConversationEntry['kind'], 'output'>, EntrySource> = {
  goal: {
    table: 'missions',
    select: `item.id, item.created_at, 'system', 'Relay', COALESCE(NULLIF(item.brief, ''), item.name),
      json_object('sourceId', item.id)`,
    change: 'OLD.brief IS NOT NEW.brief',
  },
  mission: {
    table: 'missions',
    select: `item.id, item.updated_at, 'system', 'Relay', item.status,
      json_object('state', item.phase, 'sourceId', item.id)`,
    change: 'OLD.status IS NOT NEW.status OR OLD.phase IS NOT NEW.phase',
  },
  message: {
    table: 'mission_messages',
    select: `item.mission_id, item.created_at, item.author_type, item.author_name, item.body,
      json_object('state', item.type, 'sourceId', item.id, 'parentId', item.parent_id, 'topic', item.topic,
        'originalBody', CASE WHEN json_valid(item.context_json) THEN json_extract(item.context_json, '$.mediation.original') END,
        'projectCode', sender.code, 'toProjectCode', receiver.code, 'runId', origin.id,
        'attempt', CASE WHEN conversation.coverage = 'complete' THEN origin.attempt END)`,
    join: `LEFT JOIN mission_threads sending ON sending.id = item.thread_id AND sending.mission_id = item.mission_id
      LEFT JOIN projects sender ON sender.id = sending.project_id
      LEFT JOIN mission_threads receiving ON receiving.id = item.to_thread_id AND receiving.mission_id = item.mission_id
      LEFT JOIN projects receiver ON receiver.id = receiving.project_id
      JOIN conversations conversation ON conversation.mission_id = item.mission_id
      LEFT JOIN runs origin ON origin.mission_id = item.mission_id AND origin.thread_id = item.thread_id AND origin.id = COALESCE(
        CASE WHEN json_valid(item.context_json) THEN json_extract(item.context_json, '$.runId') END,
        substr(item.source_key, 1, instr(item.source_key, ':') - 1))`,
  },
  run: {
    table: 'runs',
    select: `item.mission_id, item.updated_at, 'system', 'Relay', COALESCE(NULLIF(item.blocked_reason, ''), item.task),
      json_object('state', item.state, 'runId', item.id, 'attempt', item.attempt,
        'projectCode', project.code, 'parentId', item.trigger_message_id)`,
    join: 'JOIN projects project ON project.id = item.project_id',
    change: 'OLD.state IS NOT NEW.state OR OLD.attempt IS NOT NEW.attempt OR OLD.blocked_reason IS NOT NEW.blocked_reason',
  },
  artifact: {
    table: 'artifacts',
    select: `item.mission_id, item.created_at, 'system', 'Relay', item.name,
      json_object('sourceId', item.id, 'state', item.kind, 'projectCode', item.project_code,
        'runId', item.run_id, 'attempt', item.attempt)`,
  },
  step: {
    table: 'mission_steps',
    select: `item.mission_id, item.updated_at, 'system', 'Relay', item.title,
      json_object('sourceId', item.id, 'state', item.state, 'topic', item.acceptance_state, 'projectCode', project.code,
        'runId', item.run_id)`,
    join: 'JOIN projects project ON project.id = item.project_id',
    change: 'OLD.state IS NOT NEW.state OR OLD.acceptance_state IS NOT NEW.acceptance_state',
  },
  approval: {
    table: 'approvals',
    select: `item.mission_id, COALESCE(item.decided_at, item.requested_at), 'system', 'Relay', item.title,
      json_object('sourceId', item.id, 'state', item.state, 'topic', item.decision_note, 'runId', item.run_id,
        'projectCode', item.project_code)`,
    change: 'OLD.state IS NOT NEW.state',
  },
  finalization: {
    table: 'run_finalization_jobs',
    select: `origin.mission_id, item.updated_at, 'system', 'Relay', COALESCE(item.last_error, ''),
      json_object('state', item.state, 'runId', item.run_id, 'attempt', item.attempt, 'projectCode', project.code)`,
    join: `JOIN runs origin ON origin.id = item.run_id JOIN projects project ON project.id = origin.project_id`,
    change: 'OLD.state IS NOT NEW.state OR OLD.last_error IS NOT NEW.last_error',
  },
  delivery: {
    table: 'mission_decisions',
    select: `item.mission_id, item.created_at, 'human', 'Operator', item.reason,
      json_object('sourceId', item.id, 'state', item.decision, 'topic',
        CASE WHEN json_valid(item.evidence_json) THEN json_extract(item.evidence_json, '$.deliveryRevision') END)`,
    filter: `item.subject_type = 'delivery' AND item.source = 'human' AND item.decision IN ('accepted', 'rework')`,
  },
}

export function migrateConversations(db: RelayDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      mission_id TEXT PRIMARY KEY REFERENCES missions(id) ON DELETE CASCADE,
      coverage TEXT NOT NULL CHECK(coverage IN ('partial','complete')),
      high_water INTEGER NOT NULL DEFAULT 0,
      notified_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_notifications ON conversations(high_water) WHERE high_water > notified_seq;
    CREATE TABLE IF NOT EXISTS conversation_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      mission_id TEXT NOT NULL REFERENCES conversations(mission_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      metadata TEXT NOT NULL,
      source_key TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_entries ON conversation_entries(mission_id, seq);
    CREATE TABLE IF NOT EXISTS archive_checkpoints (
      mission_id TEXT PRIMARY KEY REFERENCES conversations(mission_id) ON DELETE CASCADE,
      target_seq INTEGER NOT NULL,
      through_seq INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      retry_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_archive_due ON archive_checkpoints(retry_at, target_seq) WHERE target_seq > through_seq;
    CREATE TRIGGER IF NOT EXISTS relay_conversation_watermark AFTER INSERT ON conversation_entries BEGIN
      UPDATE conversations SET high_water = NEW.seq WHERE mission_id = NEW.mission_id;
      INSERT INTO archive_checkpoints (mission_id, target_seq) VALUES (NEW.mission_id, NEW.seq)
        ON CONFLICT(mission_id) DO UPDATE SET target_seq = excluded.target_seq;
    END;
    INSERT OR IGNORE INTO conversations(mission_id, coverage) SELECT id, 'partial' FROM missions;
  `)

  const append = `INSERT INTO conversation_entries(kind, mission_id, created_at, actor, author, body, metadata)`
  const history: string[] = []
  const initial: string[] = []
  for (const [kind, source] of Object.entries(sources)) {
    const select = `SELECT '${kind}', ${source.select} FROM ${source.table} item ${source.join ?? ''}
      WHERE ${source.filter ?? '1'}`
    history.push(select)
    const insert = `${append} ${select} AND item.rowid = NEW.rowid;`
    if (source.table === 'missions') {
      initial.push(insert)
    } else {
      db.exec(`CREATE TRIGGER IF NOT EXISTS relay_${kind}_entry AFTER INSERT ON ${source.table} BEGIN ${insert} END;`)
    }
    if (source.change) {
      const update = kind === 'goal' ? insert.replace('item.created_at', 'item.updated_at') : insert
      db.exec(`CREATE TRIGGER IF NOT EXISTS relay_${kind}_change AFTER UPDATE ON ${source.table}
        WHEN ${source.change} BEGIN ${update} END;`)
    }
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS relay_conversation_create AFTER INSERT ON missions BEGIN
      INSERT INTO conversations(mission_id, coverage) VALUES(NEW.id, 'complete');
      ${initial.join('\n')}
    END;`)
  if (db.prepare('SELECT 1 FROM conversations WHERE high_water = 0 LIMIT 1').get()) {
    db.exec(`WITH history(kind, mission_id, created_at, actor, author, body, metadata) AS (
      ${history.join('\nUNION ALL\n')}
    ) ${append} SELECT * FROM history WHERE mission_id IN (SELECT mission_id FROM conversations WHERE high_water = 0)
      ORDER BY created_at, CASE kind WHEN 'goal' THEN 0 WHEN 'mission' THEN 1 WHEN 'run' THEN 2 ELSE 3 END`)
  }
}
