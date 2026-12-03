import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_en TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  writer_lock TEXT,
  allowed_harnesses_json TEXT NOT NULL,
  worktree_root TEXT NOT NULL,
  auto_cross_review INTEGER NOT NULL DEFAULT 0,
  policy TEXT NOT NULL DEFAULT '',
  policy_en TEXT NOT NULL DEFAULT '',
  last_commit TEXT NOT NULL,
  last_activity TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_en TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  summary_en TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL DEFAULT '',
  brief_en TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL,
  owner_en TEXT,
  updated_at TEXT NOT NULL,
  project_ids_json TEXT NOT NULL,
  dependencies_json TEXT NOT NULL DEFAULT '[]',
  gates_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL,
  task TEXT NOT NULL,
  task_en TEXT NOT NULL,
  prompt TEXT NOT NULL,
  harness TEXT NOT NULL,
  state TEXT NOT NULL,
  phase TEXT NOT NULL,
  phase_en TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktree TEXT NOT NULL,
  elapsed_seconds INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  started_at_en TEXT,
  ended_at TEXT,
  base_commit TEXT NOT NULL,
  session_id TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  current_activity TEXT NOT NULL DEFAULT '',
  current_activity_en TEXT NOT NULL DEFAULT '',
  last_event TEXT NOT NULL DEFAULT '',
  last_event_en TEXT NOT NULL DEFAULT '',
  blocked_reason TEXT,
  blocked_reason_en TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT NOT NULL DEFAULT '{}',
  attempt INTEGER NOT NULL DEFAULT 1,
  pid INTEGER,
  log_path TEXT,
  accepted_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_steps (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  id TEXT NOT NULL,
  label TEXT NOT NULL,
  label_en TEXT NOT NULL,
  state TEXT NOT NULL,
  duration TEXT NOT NULL,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  summary_en TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, step_index)
);

CREATE TABLE IF NOT EXISTS run_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  time TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  text_en TEXT NOT NULL,
  detail TEXT,
  detail_en TEXT,
  tool TEXT
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE RESTRICT,
  project_code TEXT NOT NULL,
  harness TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  summary_en TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE RESTRICT,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE RESTRICT,
  project_code TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  risk TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  title_en TEXT NOT NULL,
  requested_action TEXT NOT NULL,
  requested_action_en TEXT NOT NULL,
  rationale TEXT NOT NULL,
  rationale_en TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  evidence_en_json TEXT NOT NULL DEFAULT '[]',
  trigger_type TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decision_note TEXT
);

CREATE TABLE IF NOT EXISTS platform_config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sse_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  run_id TEXT,
  mission_id TEXT,
  project_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticker_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  code TEXT NOT NULL,
  text TEXT NOT NULL,
  text_en TEXT NOT NULL,
  run_id TEXT,
  mission_id TEXT,
  project_id TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER,
  response_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (method, path, key)
);

CREATE INDEX IF NOT EXISTS idx_runs_mission ON runs(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_project_state ON runs(project_id, state);
CREATE INDEX IF NOT EXISTS idx_runs_harness_state ON runs(harness, state);
CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_kind ON artifacts(kind);
CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state, requested_at);
CREATE INDEX IF NOT EXISTS idx_sse_events_run ON sse_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_sse_events_mission ON sse_events(mission_id, seq);
CREATE INDEX IF NOT EXISTS idx_sse_events_project ON sse_events(project_id, seq);
CREATE INDEX IF NOT EXISTS idx_ticker_time ON ticker_events(seq);
`

export type SqlValue = string | number | bigint | null | Uint8Array

export class RelayDatabase {
  readonly raw: DatabaseSync
  private transactionDepth = 0

  constructor(readonly filename: string) {
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true })
    this.raw = new DatabaseSync(filename)
    this.raw.exec('PRAGMA foreign_keys = ON;')
    this.raw.exec('PRAGMA busy_timeout = 5000;')
    if (filename !== ':memory:') {
      this.raw.exec('PRAGMA journal_mode = WAL;')
      this.raw.exec('PRAGMA synchronous = NORMAL;')
    }
    this.raw.exec(SCHEMA)
    this.raw
      .prepare('INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION))
  }

  prepare(sql: string) {
    return this.raw.prepare(sql)
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  transaction<T>(callback: () => T): T {
    const isOuter = this.transactionDepth === 0
    const savepoint = `relay_sp_${this.transactionDepth}`
    if (isOuter) this.raw.exec('BEGIN IMMEDIATE;')
    else this.raw.exec(`SAVEPOINT ${savepoint};`)
    this.transactionDepth += 1
    try {
      const result = callback()
      this.transactionDepth -= 1
      if (isOuter) this.raw.exec('COMMIT;')
      else this.raw.exec(`RELEASE SAVEPOINT ${savepoint};`)
      return result
    } catch (error) {
      this.transactionDepth -= 1
      try {
        if (isOuter) this.raw.exec('ROLLBACK;')
        else this.raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`)
      } catch {
        // The original error is more useful than a rollback failure.
      }
      throw error
    }
  }

  close(): void {
    this.raw.close()
  }
}

export function lastId(result: { lastInsertRowid: number | bigint }): number {
  return Number(result.lastInsertRowid)
}
