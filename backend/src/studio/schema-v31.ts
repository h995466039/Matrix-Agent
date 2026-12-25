import type { RelayDatabase } from '../db.js'

function tableColumns(db: RelayDatabase, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>
  return new Set(rows.map((row) => String(row.name ?? '')))
}

function addColumn(db: RelayDatabase, table: string, column: string, ddl: string): void {
  if (!tableColumns(db, table).has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }
}

/**
 * Matrix Studio schema v31 (multi-project / multi-agent collaboration).
 * Additive only: creates the agent, workspace worktree, collab, unified event
 * and embedded-browser extension tables and backfills legacy compatibility rows.
 */
export function migrateStudioV31(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_agent_runtimes (
  host_id TEXT NOT NULL DEFAULT 'local',
  agent_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','custom')),
  executable_path TEXT,
  version TEXT,
  auth_state TEXT NOT NULL DEFAULT 'unknown' CHECK (auth_state IN ('ready','needs_login','unknown','error')),
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  models_json TEXT NOT NULL DEFAULT '[]',
  default_model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  error_json TEXT,
  detected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (host_id, agent_id)
);

CREATE TABLE IF NOT EXISTS studio_agent_custom_adapters (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  executable TEXT NOT NULL,
  probe_args_json TEXT NOT NULL DEFAULT '[]',
  launch_args_json TEXT NOT NULL DEFAULT '[]',
  model_args_json TEXT NOT NULL DEFAULT '[]',
  env_refs_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_agent_profiles (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  label TEXT NOT NULL,
  home_mode TEXT NOT NULL DEFAULT 'default' CHECK (home_mode IN ('default','isolated')),
  home_path TEXT,
  env_refs_json TEXT NOT NULL DEFAULT '[]',
  credential_ref TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, label)
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_profiles_agent ON studio_agent_profiles(agent_id, is_default);

CREATE TABLE IF NOT EXISTS studio_agent_sessions (
  id TEXT PRIMARY KEY,
  space_id TEXT,
  project_id TEXT,
  worktree_path TEXT,
  worktree_id TEXT,
  conversation_id TEXT,
  agent_id TEXT NOT NULL,
  profile_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('chat','terminal')),
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('starting','running','idle','exited','failed','stopping','stopped','unknown')),
  external_session_id TEXT,
  model TEXT,
  effort TEXT,
  pid INTEGER,
  launch_argv_json TEXT NOT NULL DEFAULT '[]',
  env_keys_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  control_token_hash TEXT,
  last_activity_at TEXT,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_space ON studio_agent_sessions(space_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_worktree ON studio_agent_sessions(project_id, worktree_path);
CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_agent ON studio_agent_sessions(agent_id, state);

CREATE TABLE IF NOT EXISTS studio_agent_session_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('state','message','tool','output','status','usage','error','hook')),
  role TEXT NOT NULL DEFAULT 'system' CHECK (role IN ('user','assistant','system','agent','tool')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_session_events_session ON studio_agent_session_events(session_id, id);

CREATE TABLE IF NOT EXISTS studio_agent_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  body TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('queued','delivered','applied','failed')),
  error_json TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  applied_at TEXT,
  UNIQUE(session_id, client_request_id)
);

CREATE TABLE IF NOT EXISTS studio_agent_session_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  run_id TEXT,
  scopes_json TEXT NOT NULL DEFAULT '["self"]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_agent_session_tokens_session ON studio_agent_session_tokens(session_id);

CREATE TABLE IF NOT EXISTS studio_spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exchange_parent_dir TEXT NOT NULL,
  exchange_dir TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_space_members (
  space_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  target_json TEXT NOT NULL,
  tree_mode TEXT NOT NULL,
  PRIMARY KEY (space_id, project_id)
);

-- studio_conversation_spaces stays owned by ensureStudioSpaceSchema (lazy P1
-- spaces schema) so older databases and minimal test schemas remain compatible.

CREATE TABLE IF NOT EXISTS studio_space_worktrees (
  space_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, project_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_space_worktrees_path
  ON studio_space_worktrees(worktree_path);

CREATE TABLE IF NOT EXISTS studio_workspace_worktrees (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES studio_spaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT,
  kind TEXT NOT NULL DEFAULT 'member' CHECK (kind IN ('member','agent')),
  owner_session_id TEXT REFERENCES studio_agent_sessions(id) ON DELETE SET NULL,
  parent_worktree_id TEXT,
  display_name TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_workspace_worktrees_active_path
  ON studio_workspace_worktrees(path) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_studio_workspace_worktrees_space ON studio_workspace_worktrees(space_id, project_id);

CREATE TABLE IF NOT EXISTS studio_collab_runs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','active','paused','completed','canceled')) DEFAULT 'open',
  coordinator_session_id TEXT,
  created_by TEXT NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_runs_space ON studio_collab_runs(space_id, state, updated_at);

CREATE TABLE IF NOT EXISTS studio_collab_participants (
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES studio_agent_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('coordinator','worker','observer')),
  joined_at TEXT NOT NULL,
  left_at TEXT,
  PRIMARY KEY (run_id, session_id)
);

CREATE TABLE IF NOT EXISTS studio_collab_tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('todo','in_progress','blocked','review','done','canceled')) DEFAULT 'todo',
  priority INTEGER NOT NULL DEFAULT 0,
  labels_json TEXT NOT NULL DEFAULT '[]',
  assignee_session_id TEXT,
  created_by TEXT NOT NULL,
  sort_order REAL NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_tasks_run ON studio_collab_tasks(run_id, state, sort_order);

CREATE TABLE IF NOT EXISTS studio_collab_dispatches (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  task_id TEXT,
  sender_session_id TEXT,
  recipient_session_id TEXT,
  worker_session_id TEXT,
  mode TEXT NOT NULL DEFAULT 'session' CHECK (mode IN ('session','spawn')),
  prompt TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('queued','starting','running','settled','failed','canceled','abandoned')) DEFAULT 'queued',
  fence_epoch INTEGER NOT NULL DEFAULT 0,
  keep_open INTEGER NOT NULL DEFAULT 0,
  result_message_id TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  settled_at TEXT,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_dispatches_run ON studio_collab_dispatches(run_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_collab_dispatches_worker ON studio_collab_dispatches(worker_session_id);

CREATE TABLE IF NOT EXISTS studio_collab_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('operator','session','system')),
  from_session_id TEXT,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('session','coordinator','broadcast')),
  to_session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('ask','reply','handoff','escalate','info','result')),
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  reply_to_message_id TEXT,
  client_request_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('delivered','queued','read','replied','archived','failed')) DEFAULT 'delivered',
  hops INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  read_at TEXT,
  replied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_messages_run ON studio_collab_messages(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_collab_messages_to ON studio_collab_messages(run_id, to_session_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_collab_messages_client
  ON studio_collab_messages(run_id, from_session_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS studio_collab_gates (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
  task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','resolved','canceled')) DEFAULT 'open',
  requested_by_session_id TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  resolution_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_collab_gates_run ON studio_collab_gates(run_id, state);

CREATE TABLE IF NOT EXISTS studio_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  workspace_id TEXT,
  run_id TEXT,
  session_id TEXT,
  browser_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_events_scope ON studio_events(workspace_id, run_id, session_id, browser_id, id);

CREATE TABLE IF NOT EXISTS studio_browser_sessions (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  loading INTEGER NOT NULL DEFAULT 0,
  page_revision INTEGER NOT NULL DEFAULT 1,
  can_go_back INTEGER NOT NULL DEFAULT 0,
  can_go_forward INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 1280,
  height INTEGER NOT NULL DEFAULT 800,
  error TEXT,
  records_json TEXT NOT NULL DEFAULT '[]',
  next_seq INTEGER NOT NULL DEFAULT 1,
  dropped_records INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  tabs_json TEXT NOT NULL DEFAULT '[]',
  active_tab_id TEXT,
  selected_element_json TEXT,
  profile_mode TEXT NOT NULL DEFAULT 'ephemeral',
  profile_scope TEXT NOT NULL DEFAULT 'conversation',
  profile_key TEXT,
  keep_profile INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_studio_browser_sessions_cid
  ON studio_browser_sessions(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_browser_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('workspace','project','conversation','session')),
  scope_id TEXT,
  profile_dir TEXT NOT NULL,
  persistent INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS studio_browser_annotations (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  tab_id TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  selected_ref TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_browser_annotations_browser ON studio_browser_annotations(browser_id, tab_id, created_at);

CREATE TABLE IF NOT EXISTS studio_browser_downloads (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  tab_id TEXT,
  url TEXT NOT NULL,
  suggested_filename TEXT,
  target_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','completed','canceled','failed')),
  bytes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`)

  // Extend studio_spaces / studio_browser_sessions with v31 multi-workspace columns.
  addColumn(db, 'studio_spaces', 'kind', "TEXT NOT NULL DEFAULT 'space'")
  addColumn(db, 'studio_spaces', 'metadata_json', "TEXT NOT NULL DEFAULT '{}'")
  addColumn(db, 'studio_browser_sessions', 'space_id', 'TEXT')
  addColumn(db, 'studio_browser_sessions', 'project_id', 'TEXT')
  addColumn(db, 'studio_browser_sessions', 'worktree_path', 'TEXT')
  addColumn(db, 'studio_browser_sessions', 'owner_session_id', 'TEXT')
  addColumn(db, 'studio_browser_sessions', 'runtime_kind', "TEXT NOT NULL DEFAULT 'system'")
  addColumn(db, 'studio_browser_sessions', 'runtime_version', 'TEXT')
  addColumn(db, 'studio_browser_sessions', 'profile_id', 'TEXT')

  // Backfill legacy space worktrees as member worktrees (idempotent).
  db.exec(`
INSERT OR IGNORE INTO studio_workspace_worktrees(
  id, space_id, project_id, path, branch, base_commit, kind, owner_session_id,
  parent_worktree_id, display_name, labels_json, comment, created_at, removed_at
)
SELECT 'legacy:' || space_id || ':' || project_id, space_id, project_id, worktree_path,
       branch, base_commit, 'member', NULL, NULL, NULL, '[]', '', created_at, NULL
FROM studio_space_worktrees
`)
  // Backfill browser session scope from conversation bindings where available.
  const hasConversationSpaces = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'studio_conversation_spaces'")
    .get() as { ok: number } | undefined
  if (hasConversationSpaces?.ok) {
    db.exec(`
UPDATE studio_browser_sessions
SET space_id = (
  SELECT space_id FROM studio_conversation_spaces WHERE conversation_id = studio_browser_sessions.cid
)
WHERE space_id IS NULL
`)
  }
}
