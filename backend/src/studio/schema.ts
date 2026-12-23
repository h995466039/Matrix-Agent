import type { RelayDatabase } from '../db.js'

/** Matrix Studio schema (user_version 30). Additive over V5 schema v29. */
export function migrateStudioV30(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_conversations (
  cid TEXT PRIMARY KEY REFERENCES work_conversations(id) ON DELETE CASCADE,
  protocol INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  upgraded_at TEXT
);

CREATE TABLE IF NOT EXISTS studio_targets (
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model','engine','agent','bot','team')),
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  custom_agent_id TEXT,
  model_ids_json TEXT NOT NULL DEFAULT '[]',
  default_model_id TEXT,
  template_ref TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kind, id, version)
);
CREATE INDEX IF NOT EXISTS idx_studio_targets_enabled ON studio_targets(enabled, kind, name);

CREATE TABLE IF NOT EXISTS studio_models (
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  provider TEXT NOT NULL DEFAULT 'fixture',
  remote_model TEXT NOT NULL DEFAULT '',
  endpoint_ref TEXT NOT NULL DEFAULT '',
  credential_ref TEXT,
  limits_json TEXT NOT NULL DEFAULT '{}',
  probe_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS studio_turns (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('reply','task')),
  intent TEXT NOT NULL,
  user_item_id TEXT NOT NULL UNIQUE REFERENCES work_conversation_items(id) ON DELETE RESTRICT,
  input_id TEXT,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  target_snapshot_json TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  refs_json TEXT NOT NULL DEFAULT '[]',
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(cid, client_id)
);
CREATE INDEX IF NOT EXISTS idx_studio_turns_cid_created ON studio_turns(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_turn_projects (
  turn_id TEXT NOT NULL REFERENCES studio_turns(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  member_id TEXT,
  PRIMARY KEY (turn_id, project_id),
  UNIQUE(turn_id, position)
);

CREATE TABLE IF NOT EXISTS studio_generations (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES studio_turns(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_conversation_items(id) ON DELETE RESTRICT,
  retry_of TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','streaming','stopping','completed','stopped','failed','interrupted','unknown')),
  revision INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  provider_request_id TEXT,
  usage_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_generations_cid_created ON studio_generations(cid, created_at, id);
CREATE INDEX IF NOT EXISTS idx_studio_generations_state ON studio_generations(state, lease_until);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_generations_active_cid
  ON studio_generations(cid) WHERE state IN ('queued','streaming','stopping');

CREATE TABLE IF NOT EXISTS studio_requests (
  actor TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  cid TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor, method, path, key)
);
CREATE INDEX IF NOT EXISTS idx_studio_requests_cid ON studio_requests(cid, created_at);

CREATE TABLE IF NOT EXISTS studio_plan_scopes (
  plan_id TEXT PRIMARY KEY REFERENCES mission_plans(id) ON DELETE CASCADE,
  cid TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  scope_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_step_retries (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  episode INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  previous_attempt_id TEXT NOT NULL REFERENCES run_attempts(id) ON DELETE RESTRICT,
  attempt_id TEXT REFERENCES run_attempts(id) ON DELETE RESTRICT,
  generation INTEGER,
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  plan_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','failed','canceled')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(previous_attempt_id)
);
CREATE INDEX IF NOT EXISTS idx_studio_step_retries_cid ON studio_step_retries(cid, created_at);

CREATE TABLE IF NOT EXISTS studio_evidence (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  attempt_id TEXT REFERENCES run_attempts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file','diff','records')),
  commit_id TEXT NOT NULL,
  path TEXT NOT NULL,
  checksum TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_evidence_lookup
  ON studio_evidence(cid, project_id, commit_id, path);
CREATE INDEX IF NOT EXISTS idx_studio_evidence_attempt
  ON studio_evidence(attempt_id, kind);
`)
}
