import type { RelayDatabase } from '../db.js'

/**
 * Matrix Agent V5 schema (user_version 29).
 *
 * These tables are additive. Existing Mission/Run/Plan/Delivery tables remain
 * the execution and evidence source; the V5 aggregate links to them through
 * `mission_links`. Nothing here rewrites legacy rows.
 */
export function migrateWorkConversationsV5(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS work_conversations (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  title_en TEXT NOT NULL DEFAULT '',
  space_id TEXT,
  primary_project_id TEXT,
  kind TEXT NOT NULL DEFAULT 'solo' CHECK (kind IN ('solo','team')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','archived','canceled')),
  revision INTEGER NOT NULL DEFAULT 0,
  active_mission_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  canceled_at TEXT
);

CREATE TABLE IF NOT EXISTS conversation_dispatch_controls (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('hold','resume')),
  target_hold_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_dispatch_controls_conversation
  ON conversation_dispatch_controls(work_conversation_id, created_at);

CREATE TABLE IF NOT EXISTS mission_links (
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL UNIQUE REFERENCES missions(id) ON DELETE RESTRICT,
  episode INTEGER NOT NULL DEFAULT 1,
  role TEXT NOT NULL DEFAULT 'primary',
  owner TEXT NOT NULL DEFAULT 'v5' CHECK (owner IN ('legacy','v5')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (work_conversation_id, mission_id)
);
CREATE INDEX IF NOT EXISTS idx_mission_links_conversation ON mission_links(work_conversation_id, episode);

CREATE TABLE IF NOT EXISTS conversation_plan_authorizations (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  authorized_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_plan_authorizations_plan
  ON conversation_plan_authorizations(plan_id, authorized_at DESC);

CREATE TABLE IF NOT EXISTS work_conversation_members (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  custom_agent_id TEXT,
  display_name TEXT NOT NULL,
  role_label TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(work_conversation_id, project_id)
);

CREATE TABLE IF NOT EXISTS user_input_queue (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'user',
  body TEXT NOT NULL,
  attachment_ids_json TEXT NOT NULL DEFAULT '[]',
  recipient_json TEXT NOT NULL DEFAULT '{"mode":"auto"}',
  requested_action TEXT NOT NULL DEFAULT 'ask' CHECK (requested_action IN ('ask','investigate','modify','message')),
  requested_timing TEXT NOT NULL DEFAULT 'auto' CHECK (requested_timing IN ('auto','steer','after_turn')),
  effective_timing TEXT NOT NULL DEFAULT 'immediate' CHECK (effective_timing IN ('immediate','after_turn','steer')),
  context_refs_json TEXT NOT NULL DEFAULT '[]',
  expected_revision_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted','queued','delivered','applied','rejected','canceled','unknown')),
  reason TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  delivery_stage TEXT NOT NULL DEFAULT 'idle' CHECK (delivery_stage IN ('idle','claimed','handing_off')),
  delivery_method TEXT CHECK (delivery_method IS NULL OR delivery_method IN ('host_attempt','native_steer','native_follow_up')),
  lease_owner TEXT,
  lease_until TEXT,
  lease_token TEXT,
  delivery_generation INTEGER NOT NULL DEFAULT 0,
  handoff_started_at TEXT,
  delivered_attempt_id TEXT,
  retry_of TEXT,
  prompt_snapshot TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  applied_at TEXT,
  settled_at TEXT,
  UNIQUE(work_conversation_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_user_input_queue_conversation_state
  ON user_input_queue(work_conversation_id, state, created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  author TEXT NOT NULL DEFAULT 'user',
  input_id TEXT,
  item_id TEXT,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading','ready','attached','deleted','failed')),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_conversation ON attachments(work_conversation_id, state);

CREATE TABLE IF NOT EXISTS run_attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  work_conversation_id TEXT,
  member_id TEXT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  binding_id TEXT,
  harness TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT '',
  engine_version TEXT NOT NULL DEFAULT '',
  config_snapshot_json TEXT NOT NULL DEFAULT '{}',
  worktree TEXT NOT NULL DEFAULT '',
  base_commit TEXT NOT NULL DEFAULT '',
  head_commit TEXT,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','completed','passed','failed','canceled')),
  recovery_state TEXT NOT NULL DEFAULT 'none' CHECK (recovery_state IN ('none','interrupted','unknown')),
  recovery_review_state TEXT NOT NULL DEFAULT 'none' CHECK (recovery_review_state IN ('none','unreviewed','cleanup_required','resolved')),
  recovery_revision INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until TEXT,
  lease_token TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_heartbeat_at TEXT,
  progress_at TEXT,
  last_output_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_run_attempts_conversation ON run_attempts(work_conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_attempts_run ON run_attempts(run_id, attempt_no);

CREATE TABLE IF NOT EXISTS run_attempt_steps (
  attempt_id TEXT NOT NULL REFERENCES run_attempts(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  step_key TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (attempt_id, step_index)
);

CREATE TABLE IF NOT EXISTS reconciliation_records (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('input_reconcile','attempt_recovery')),
  subject_id TEXT NOT NULL,
  subject_revision INTEGER NOT NULL,
  result TEXT NOT NULL,
  note TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  actor TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reconciliation_records_subject ON reconciliation_records(work_conversation_id, kind, subject_id);

CREATE TABLE IF NOT EXISTS harness_bindings (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  harness TEXT NOT NULL,
  native_session_id TEXT,
  protocol TEXT NOT NULL DEFAULT '',
  engine_version TEXT NOT NULL DEFAULT '',
  config_snapshot_json TEXT NOT NULL DEFAULT '{}',
  last_attempt_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  base_commit TEXT,
  head_commit TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','retired','incompatible','lost')),
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_harness_bindings_active
  ON harness_bindings(work_conversation_id, member_id, project_id) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS joint_test_attempts (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  runner_digest TEXT NOT NULL DEFAULT '',
  manifest_digest TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','passed','failed','interrupted','unknown')),
  lease_owner TEXT,
  lease_until TEXT,
  lease_token TEXT,
  result_json TEXT,
  error TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, revision, attempt)
);
CREATE INDEX IF NOT EXISTS idx_joint_test_attempts_mission ON joint_test_attempts(mission_id, revision, attempt DESC);

CREATE TABLE IF NOT EXISTS work_conversation_items (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message','activity','plan','change','test','collaboration','decision','delivery','recovery','system')),
  source_type TEXT NOT NULL,
  source_id TEXT,
  source_key TEXT NOT NULL,
  author_ref TEXT,
  body TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  item_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(work_conversation_id, source_key),
  UNIQUE(work_conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_work_conversation_items_conversation_seq
  ON work_conversation_items(work_conversation_id, seq);

CREATE TRIGGER IF NOT EXISTS relay_reconciliation_records_append_only
BEFORE UPDATE ON reconciliation_records
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_records is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_reconciliation_records_no_delete
BEFORE DELETE ON reconciliation_records
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_records is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_run_attempts_outcome_frozen
BEFORE UPDATE OF outcome ON run_attempts
WHEN OLD.outcome <> 'pending' AND NEW.outcome <> OLD.outcome
BEGIN
  SELECT RAISE(ABORT, 'run_attempts.outcome is immutable after settlement');
END;

CREATE TRIGGER IF NOT EXISTS relay_run_attempts_no_delete
BEFORE DELETE ON run_attempts
BEGIN
  SELECT RAISE(ABORT, 'run_attempts is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_run_attempt_steps_no_delete
BEFORE DELETE ON run_attempt_steps
BEGIN
  SELECT RAISE(ABORT, 'run_attempt_steps is append-only');
END;
`)

  addColumnIfMissing(db, 'runs', 'work_conversation_id', 'TEXT')
  addColumnIfMissing(db, 'runs', 'current_attempt_id', 'TEXT')
  addColumnIfMissing(db, 'runs', 'recovery_state', "TEXT NOT NULL DEFAULT 'none'")
  addColumnIfMissing(db, 'runs', 'interruption_kind', 'TEXT')
  addColumnIfMissing(db, 'runs', 'last_progress_at', 'TEXT')
  addColumnIfMissing(db, 'runs', 'first_response_at', 'TEXT')
  addColumnIfMissing(db, 'runs', 'queued_at', 'TEXT')
  addColumnIfMissing(db, 'run_events', 'attempt_id', 'TEXT')
  addColumnIfMissing(db, 'artifacts', 'attempt_id', 'TEXT')
  addColumnIfMissing(db, 'sse_events', 'conversation_id', 'TEXT')
  // Per-repository owner attached from a bound Studio space (Agent/Bot/Engine).
  addColumnIfMissing(db, 'work_conversation_members', 'target_kind', 'TEXT')
  addColumnIfMissing(db, 'work_conversation_members', 'target_id', 'TEXT')
  addColumnIfMissing(db, 'work_conversation_members', 'target_version', 'INTEGER')

  db.exec(`
CREATE INDEX IF NOT EXISTS idx_runs_conversation ON runs(work_conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_events_attempt ON run_events(attempt_id, seq);
CREATE INDEX IF NOT EXISTS idx_artifacts_attempt ON artifacts(attempt_id);
CREATE INDEX IF NOT EXISTS idx_sse_events_conversation ON sse_events(conversation_id, seq);
`)
}

function addColumnIfMissing(
  db: RelayDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (rows.some((row) => row.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function migrateWorkConversationsV25(db: RelayDatabase): void {
  addColumnIfMissing(db, 'user_input_queue', 'resolved_recipient', 'TEXT')
  addColumnIfMissing(db, 'user_input_queue', 'target_attempt_id', 'TEXT')
  addColumnIfMissing(db, 'user_input_queue', 'queue_seq', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'mission_steps', 'access', "TEXT NOT NULL DEFAULT 'write'")
  db.exec(`
UPDATE user_input_queue SET queue_seq = rowid WHERE queue_seq = 0;
UPDATE user_input_queue
SET resolved_recipient = CASE
  WHEN json_extract(recipient_json, '$.mode') = 'member'
    AND EXISTS (
      SELECT 1 FROM work_conversation_members member
      WHERE member.work_conversation_id = user_input_queue.work_conversation_id
        AND member.id = json_extract(user_input_queue.recipient_json, '$.memberId')
    )
    THEN json_extract(recipient_json, '$.memberId')
  WHEN (
    SELECT COUNT(*) FROM work_conversation_members member
    WHERE member.work_conversation_id = user_input_queue.work_conversation_id
  ) = 1
    THEN (
      SELECT member.id FROM work_conversation_members member
      WHERE member.work_conversation_id = user_input_queue.work_conversation_id
      LIMIT 1
    )
  ELSE NULL
END
WHERE resolved_recipient IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_input_queue_conversation_queue
  ON user_input_queue(work_conversation_id, queue_seq);
`)
}

export function migrateWorkConversationsV26(db: RelayDatabase): void {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_input_queue'")
    .get() as { sql?: string } | undefined
  if (table?.sql?.includes("'plan'")) return
  db.exec(`
ALTER TABLE user_input_queue RENAME TO user_input_queue_v25;
CREATE TABLE user_input_queue (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'user',
  body TEXT NOT NULL,
  attachment_ids_json TEXT NOT NULL DEFAULT '[]',
  recipient_json TEXT NOT NULL DEFAULT '{"mode":"auto"}',
  requested_action TEXT NOT NULL DEFAULT 'ask' CHECK (requested_action IN ('ask','investigate','plan','modify','message')),
  requested_timing TEXT NOT NULL DEFAULT 'auto' CHECK (requested_timing IN ('auto','steer','after_turn')),
  effective_timing TEXT NOT NULL DEFAULT 'immediate' CHECK (effective_timing IN ('immediate','after_turn','steer')),
  context_refs_json TEXT NOT NULL DEFAULT '[]',
  expected_revision_json TEXT NOT NULL DEFAULT '{}',
  resolved_recipient TEXT,
  target_attempt_id TEXT,
  queue_seq INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted','queued','delivered','applied','rejected','canceled','unknown')),
  reason TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  delivery_stage TEXT NOT NULL DEFAULT 'idle' CHECK (delivery_stage IN ('idle','claimed','handing_off')),
  delivery_method TEXT CHECK (delivery_method IS NULL OR delivery_method IN ('host_attempt','native_steer','native_follow_up')),
  lease_owner TEXT,
  lease_until TEXT,
  lease_token TEXT,
  delivery_generation INTEGER NOT NULL DEFAULT 0,
  handoff_started_at TEXT,
  delivered_attempt_id TEXT,
  retry_of TEXT,
  prompt_snapshot TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  applied_at TEXT,
  settled_at TEXT,
  UNIQUE(work_conversation_id, client_id)
);
INSERT INTO user_input_queue(
  id, work_conversation_id, client_id, author, body, attachment_ids_json, recipient_json,
  requested_action, requested_timing, effective_timing, context_refs_json, expected_revision_json,
  resolved_recipient, target_attempt_id, queue_seq, state, reason, revision, delivery_stage,
  delivery_method, lease_owner, lease_until, lease_token, delivery_generation, handoff_started_at,
  delivered_attempt_id, retry_of, prompt_snapshot, created_at, updated_at, delivered_at, applied_at, settled_at
)
SELECT
  id, work_conversation_id, client_id, author, body, attachment_ids_json, recipient_json,
  requested_action, requested_timing, effective_timing, context_refs_json, expected_revision_json,
  resolved_recipient, target_attempt_id, queue_seq, state, reason, revision, delivery_stage,
  delivery_method, lease_owner, lease_until, lease_token, delivery_generation, handoff_started_at,
  delivered_attempt_id, retry_of, prompt_snapshot, created_at, updated_at, delivered_at, applied_at, settled_at
FROM user_input_queue_v25;
DROP TABLE user_input_queue_v25;
CREATE INDEX IF NOT EXISTS idx_user_input_queue_conversation_state
  ON user_input_queue(work_conversation_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_user_input_queue_conversation_queue
  ON user_input_queue(work_conversation_id, queue_seq);
`)
}

export function migrateWorkConversationsV27(db: RelayDatabase): void {
  addColumnIfMissing(db, 'mission_interfaces', 'provider_step_id', 'TEXT')
  addColumnIfMissing(db, 'mission_interfaces', 'consumer_step_id', 'TEXT')
  addColumnIfMissing(db, 'mission_interfaces', 'delivered_attempt_id', 'TEXT')
  addColumnIfMissing(db, 'mission_interfaces', 'delivered_at', 'TEXT')
  addColumnIfMissing(db, 'mission_interfaces', 'delivery_evidence', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'mission_interfaces', 'verified_attempt_id', 'TEXT')
  addColumnIfMissing(db, 'mission_interfaces', 'verified_at', 'TEXT')
}

export function migrateWorkConversationsV28(db: RelayDatabase): void {
  addColumnIfMissing(db, 'joint_test_attempts', 'work_conversation_id', 'TEXT')
  addColumnIfMissing(db, 'joint_test_attempts', 'delivery_revision_id', 'TEXT')
  addColumnIfMissing(db, 'joint_test_attempts', 'delivery_digest', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'joint_test_attempts', 'pid', 'INTEGER')
  addColumnIfMissing(db, 'joint_test_attempts', 'result_digest', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'joint_test_attempts', 'failure_projects_json', "TEXT NOT NULL DEFAULT '[]'")
  addColumnIfMissing(db, 'joint_test_attempts', 'manifest_json', "TEXT NOT NULL DEFAULT '{}'")

  db.exec(`
CREATE TABLE IF NOT EXISTS delivery_revisions (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  episode INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL,
  plan_id TEXT NOT NULL DEFAULT '',
  plan_version INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft','pending','accepted','rework_requested','superseded')),
  digest TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  report_seq INTEGER NOT NULL DEFAULT 0,
  action_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  accepted_at TEXT,
  decided_at TEXT,
  decided_by TEXT,
  superseded_at TEXT,
  UNIQUE(work_conversation_id, revision),
  UNIQUE(mission_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_delivery_revisions_conversation
  ON delivery_revisions(work_conversation_id, revision DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_revisions_mission
  ON delivery_revisions(mission_id, revision DESC);

CREATE TABLE IF NOT EXISTS delivery_decisions (
  id TEXT PRIMARY KEY,
  delivery_revision_id TEXT NOT NULL REFERENCES delivery_revisions(id) ON DELETE RESTRICT,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('accepted','rework','continue_revision')),
  step_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'user',
  report_seq INTEGER NOT NULL DEFAULT 0,
  revision_digest TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_decisions_revision
  ON delivery_decisions(delivery_revision_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_delivery_decisions_conversation
  ON delivery_decisions(work_conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS conversation_cases (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  requester_member_id TEXT,
  target_member_id TEXT,
  purpose TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  expected_result TEXT NOT NULL DEFAULT '',
  related_step_ids_json TEXT NOT NULL DEFAULT '[]',
  dependency_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  blocking INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'sent'
    CHECK (state IN ('sent','answered','escalated','decided','rejected','resolved')),
  answer TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  resolution TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_conversation_cases_conversation
  ON conversation_cases(work_conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_conversation_cases_state
  ON conversation_cases(work_conversation_id, state);

CREATE TABLE IF NOT EXISTS conversation_case_events (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES conversation_cases(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_case_events_case
  ON conversation_case_events(case_id, created_at ASC);

CREATE TABLE IF NOT EXISTS conversation_project_takeovers (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  token TEXT NOT NULL UNIQUE,
  initial_revision TEXT NOT NULL,
  final_revision TEXT,
  notes_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conversation_takeover_active
  ON conversation_project_takeovers(work_conversation_id, project_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_conversation_takeover_history
  ON conversation_project_takeovers(work_conversation_id, project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS conversation_collaboration_snapshots (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  cursor INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  as_of TEXT NOT NULL,
  projection_json TEXT NOT NULL,
  complete INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(work_conversation_id, cursor)
);
CREATE INDEX IF NOT EXISTS idx_conversation_snapshots_cursor
  ON conversation_collaboration_snapshots(work_conversation_id, cursor DESC);

CREATE INDEX IF NOT EXISTS idx_joint_test_attempts_conversation
  ON joint_test_attempts(work_conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_joint_test_attempts_delivery
  ON joint_test_attempts(delivery_revision_id, attempt DESC);

CREATE TRIGGER IF NOT EXISTS relay_delivery_revisions_accepted_frozen
BEFORE UPDATE ON delivery_revisions
WHEN OLD.state = 'accepted'
BEGIN
  SELECT RAISE(ABORT, 'accepted delivery revisions are immutable');
END;

CREATE TRIGGER IF NOT EXISTS relay_delivery_revisions_no_delete
BEFORE DELETE ON delivery_revisions
BEGIN
  SELECT RAISE(ABORT, 'delivery revisions are append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_delivery_decisions_no_update
BEFORE UPDATE ON delivery_decisions
BEGIN
  SELECT RAISE(ABORT, 'delivery_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_delivery_decisions_no_delete
BEFORE DELETE ON delivery_decisions
BEGIN
  SELECT RAISE(ABORT, 'delivery_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_conversation_case_events_no_update
BEFORE UPDATE ON conversation_case_events
BEGIN
  SELECT RAISE(ABORT, 'conversation_case_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_conversation_case_events_no_delete
BEFORE DELETE ON conversation_case_events
BEGIN
  SELECT RAISE(ABORT, 'conversation_case_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_joint_test_attempts_terminal_frozen
BEFORE UPDATE ON joint_test_attempts
WHEN OLD.state IN ('passed','failed','interrupted','unknown')
BEGIN
  SELECT RAISE(ABORT, 'joint test attempts are immutable after settlement');
END;

CREATE TRIGGER IF NOT EXISTS relay_joint_test_attempts_no_delete
BEFORE DELETE ON joint_test_attempts
BEGIN
  SELECT RAISE(ABORT, 'joint test attempts are append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_conversation_snapshots_no_update
BEFORE UPDATE ON conversation_collaboration_snapshots
BEGIN
  SELECT RAISE(ABORT, 'conversation_collaboration_snapshots is append-only');
END;

CREATE TRIGGER IF NOT EXISTS relay_conversation_snapshots_no_delete
BEFORE DELETE ON conversation_collaboration_snapshots
BEGIN
  SELECT RAISE(ABORT, 'conversation_collaboration_snapshots is append-only');
END;
`)
}

export function migrateWorkConversationsV29(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS conversation_coordinator_states (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  goal_input_id TEXT NOT NULL UNIQUE REFERENCES user_input_queue(id) ON DELETE RESTRICT,
  goal_body TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'routing'
    CHECK (phase IN ('routing','investigating','drafting_plan','awaiting_authorization','executing','verifying','delivery','done','failed')),
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active','waiting','completed','failed','canceled')),
  selected_json TEXT NOT NULL DEFAULT '[]',
  excluded_json TEXT NOT NULL DEFAULT '[]',
  route_summary TEXT NOT NULL DEFAULT '',
  investigations_json TEXT NOT NULL DEFAULT '[]',
  plan_input_id TEXT,
  plan_id TEXT,
  report_item_seq INTEGER,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_coordinator_states_conversation
  ON conversation_coordinator_states(work_conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversation_coordinator_states_state
  ON conversation_coordinator_states(work_conversation_id, state, created_at ASC);

CREATE TABLE IF NOT EXISTS conversation_coordinator_jobs (
  id TEXT PRIMARY KEY,
  work_conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  state_id TEXT NOT NULL REFERENCES conversation_coordinator_states(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('route','investigate','plan','report')),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','completed','failed','canceled')),
  project_id TEXT,
  project_code TEXT NOT NULL DEFAULT '',
  member_id TEXT,
  focus TEXT NOT NULL DEFAULT '',
  input_id TEXT,
  lease_owner TEXT,
  lease_until TEXT,
  lease_token TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  available_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_coordinator_jobs_state
  ON conversation_coordinator_jobs(state_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_conversation_coordinator_jobs_conversation
  ON conversation_coordinator_jobs(work_conversation_id, state, updated_at DESC);
`)
}
