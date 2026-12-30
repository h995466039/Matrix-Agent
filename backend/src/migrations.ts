import type { RelayDatabase } from './db.js'
import { migrateConversations } from './conversation/schema.js'
import { migrateCaseHistory, migrateCoordinator, migrateManagedWakeups } from './coordinator-runtime/schema.js'
import { migrateSpaceSession } from './coordinator-runtime/space.js'
import { migrateTakeovers } from './coordinator-runtime/takeover.js'
import { migrateCollaborationCases } from './collaboration-broker/index.js'
import {
  migrateWorkConversationsV5,
  migrateWorkConversationsV25,
  migrateWorkConversationsV26,
  migrateWorkConversationsV27,
  migrateWorkConversationsV28,
  migrateWorkConversationsV29,
} from './work-conversation/schema.js'
import { migrateStudioV30 } from './studio/schema.js'
import { migrateStudioV31 } from './studio/schema-v31.js'
import { DEFAULT_COORDINATOR_JSON } from './coordinator-defaults.js'
import { makeId, nowIso, parseJson } from './util.js'

export const SCHEMA_VERSION = 33

interface MissionRow {
  id: string
  project_ids_json: string
  dependencies_json: string
}

interface ProjectRow {
  id: string
  code: string
  name: string
  name_en: string
  allowed_harnesses_json: string
}

interface DependencyRow {
  from?: string
  to?: string
  state?: string
}

const TURN_STATE_BY_RUN: Record<string, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'review',
  passed: 'completed',
  failed: 'failed',
  canceled: 'canceled',
  blocked: 'escalated',
  paused: 'running',
  completed: 'completed',
}

function schemaVersion(db: RelayDatabase): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined
  return Number(row?.user_version ?? 0)
}

function hasColumn(db: RelayDatabase, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((row) => row.name === column)
}

function addColumn(db: RelayDatabase, table: string, column: string, definition: string): void {
  if (hasColumn(db, table, column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function migrateV2(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS mission_threads (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT '',
  harness TEXT NOT NULL,
  session_id TEXT,
  state TEXT NOT NULL DEFAULT 'idle',
  initial_task TEXT NOT NULL DEFAULT '',
  current_goal TEXT NOT NULL DEFAULT '',
  goal_completed INTEGER NOT NULL DEFAULT 0,
  worktree TEXT,
  branch TEXT,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  turn_budget INTEGER NOT NULL DEFAULT 20,
  round_grants INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, project_id)
);

CREATE TABLE IF NOT EXISTS mission_edges (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  from_thread_id TEXT NOT NULL REFERENCES mission_threads(id) ON DELETE CASCADE,
  to_thread_id TEXT NOT NULL REFERENCES mission_threads(id) ON DELETE CASCADE,
  gate TEXT NOT NULL DEFAULT 'upstream_passed',
  state TEXT NOT NULL DEFAULT 'waiting',
  handoff_artifact_id TEXT,
  frozen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, from_thread_id, to_thread_id)
);

CREATE TABLE IF NOT EXISTS mission_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  thread_id TEXT,
  author_type TEXT NOT NULL,
  author_name TEXT NOT NULL,
  to_thread_id TEXT,
  type TEXT NOT NULL,
  topic TEXT,
  body TEXT NOT NULL,
  artifact_id TEXT,
  parent_id TEXT,
  source_key TEXT UNIQUE,
  context_json TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  requires_human INTEGER NOT NULL DEFAULT 0,
  round INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_threads_mission ON mission_threads(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_edges_mission ON mission_edges(mission_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON mission_edges(to_thread_id, state);
CREATE INDEX IF NOT EXISTS idx_messages_mission_seq ON mission_messages(mission_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_to_state ON mission_messages(to_thread_id, state);
CREATE INDEX IF NOT EXISTS idx_messages_human ON mission_messages(requires_human, state);
CREATE INDEX IF NOT EXISTS idx_messages_topic ON mission_messages(topic, mission_id);
`)

  addColumn(db, 'runs', 'thread_id', 'TEXT')
  addColumn(db, 'runs', 'turn_index', 'INTEGER')
  addColumn(db, 'runs', 'turn_kind', 'TEXT')
  addColumn(db, 'runs', 'turn_state', 'TEXT')
  addColumn(db, 'runs', 'trigger_message_id', 'TEXT')
  addColumn(db, 'runs', 'parent_run_id', 'TEXT')
  addColumn(db, 'runs', 'review_required', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(db, 'runs', 'checkpoint_commit', 'TEXT')
  addColumn(db, 'runs', 'handoff_artifact_id', 'TEXT')
  addColumn(db, 'runs', 'outbox_json', 'TEXT')
  addColumn(db, 'runs', 'delivery_cursor', 'INTEGER')

  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, turn_index)')

  const missions = db.prepare('SELECT id, project_ids_json, dependencies_json FROM missions').all() as unknown as MissionRow[]
  const projects = db.prepare('SELECT id, code, name, name_en, allowed_harnesses_json FROM projects').all() as unknown as ProjectRow[]
  const projectById = new Map(projects.map((project) => [project.id, project]))

  const findThread = db.prepare(
    'SELECT id FROM mission_threads WHERE mission_id = ? AND project_id = ?',
  )
  const insertThread = db.prepare(
    `INSERT INTO mission_threads(
      id, mission_id, project_id, role, harness, state, initial_task, current_goal,
      goal_completed, last_seen_seq, turn_budget, round_grants, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'idle', '', '', 0, 0, 20, 0, ?, ?)`,
  )

  for (const mission of missions) {
    const projectIds = parseJson<string[]>(mission.project_ids_json, [])
    for (const projectId of projectIds) {
      const project = projectById.get(projectId)
      if (!project) continue
      const existing = findThread.get(mission.id, projectId) as { id: string } | undefined
      if (existing) continue
      const allowed = parseJson<string[]>(project.allowed_harnesses_json, [])
      const harness = allowed[0] ?? 'PI'
      const now = nowIso()
      insertThread.run(
        makeId('THR'),
        mission.id,
        project.id,
        project.name,
        harness,
        now,
        now,
      )
    }
  }

  const insertEdge = db.prepare(
    `INSERT INTO mission_edges(
      id, mission_id, from_thread_id, to_thread_id, gate, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'upstream_passed', ?, ?, ?)
    ON CONFLICT(mission_id, from_thread_id, to_thread_id) DO NOTHING`,
  )
  const allThreads = db
    .prepare('SELECT id, mission_id, project_id FROM mission_threads')
    .all() as Array<{ id: string; mission_id: string; project_id: string }>
  const threadKey = new Map(allThreads.map((thread) => [`${thread.mission_id}:${thread.project_id}`, thread.id]))
  const projectCode = new Map(projects.map((project) => [project.code, project.id]))

  for (const mission of missions) {
    const dependencies = parseJson<DependencyRow[]>(mission.dependencies_json, [])
    for (const dependency of dependencies) {
      const fromProject = dependency.from
        ? projectById.has(dependency.from)
          ? dependency.from
          : projectCode.get(dependency.from)
        : undefined
      const toProject = dependency.to
        ? projectById.has(dependency.to)
          ? dependency.to
          : projectCode.get(dependency.to)
        : undefined
      if (!fromProject || !toProject) continue
      const fromThread = threadKey.get(`${mission.id}:${fromProject}`)
      const toThread = threadKey.get(`${mission.id}:${toProject}`)
      if (!fromThread || !toThread || fromThread === toThread) continue
      const now = nowIso()
      insertEdge.run(
        makeId('EDG'),
        mission.id,
        fromThread,
        toThread,
        dependency.state === 'blocked' ? 'blocked' : dependency.state === 'active' ? 'active' : dependency.state === 'frozen' ? 'frozen' : 'waiting',
        now,
        now,
      )
    }
  }

  const runs = db
    .prepare('SELECT id, mission_id, project_id, state, created_at FROM runs ORDER BY mission_id, created_at ASC')
    .all() as Array<{
    id: string
    mission_id: string
    project_id: string
    state: string
    created_at: string
  }>
  const updateRun = db.prepare(
    `UPDATE runs SET thread_id = ?, turn_index = ?, turn_kind = 'work',
     turn_state = ?, review_required = ? WHERE id = ?`,
  )
  const turnCounters = new Map<string, number>()
  for (const run of runs) {
    const threadId = threadKey.get(`${run.mission_id}:${run.project_id}`)
    if (!threadId) continue
    const next = (turnCounters.get(threadId) ?? 0) + 1
    turnCounters.set(threadId, next)
    updateRun.run(
      threadId,
      next,
      TURN_STATE_BY_RUN[run.state] ?? 'queued',
      run.state === 'waiting' ? 1 : 0,
      run.id,
    )
  }
}

function migrateV3(db: RelayDatabase): void {
  // Engine selection is snapshotted per run so later settings changes cannot
  // rewrite the history of an already-dispatched turn.
  addColumn(db, 'runs', 'provider', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'runs', 'model', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'runs', 'reasoning_effort', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'runs', 'last_output_at', 'TEXT')
  addColumn(db, 'runs', 'last_output', 'TEXT')
  addColumn(db, 'runs', 'engine_result', 'TEXT')
  addColumn(db, 'runs', 'coordinator_json', 'TEXT')
  addColumn(db, 'artifacts', 'title', 'TEXT')

  // Mission coordinator configuration lives with the mission so decisions and
  // history survive restarts. Existing missions receive the documented default.
  addColumn(db, 'missions', 'coordinator_json', "TEXT NOT NULL DEFAULT ''")
  db.prepare(
    "UPDATE missions SET coordinator_json = ? WHERE coordinator_json IS NULL OR trim(coordinator_json) = ''",
  ).run(DEFAULT_COORDINATOR_JSON)
  db.prepare(
    "UPDATE artifacts SET title = name WHERE title IS NULL OR trim(title) = ''",
  ).run()
}

interface SeedAgent {
  id: string
  name: string
  nameEn: string
  role: string
  roleEn: string
  description: string
  descriptionEn: string
  systemPrompt: string
  harness: string
  provider: string
  model: string
  reasoningEffort: string
  accent: string
  icon: string
  tags: string[]
}

const DEFAULT_AGENTS: SeedAgent[] = [
  {
    id: 'AGT-ATLAS',
    name: '阿特拉斯',
    nameEn: 'Atlas',
    role: '跨仓协调官',
    roleEn: 'Mission coordinator',
    description: '拆解跨仓库目标、编排依赖顺序，并在交接前确认契约边界。',
    descriptionEn: 'Decomposes cross-repo goals, sequences dependencies, and guards contract boundaries.',
    systemPrompt:
      'You are Atlas, the mission coordinator. Break the objective into verifiable repository-level turns, state dependencies explicitly, and never widen a contract without recording the impact.',
    harness: 'PI',
    provider: '',
    model: '',
    reasoningEffort: '',
    accent: 'amber',
    icon: 'layers',
    tags: ['coordination', 'planning'],
  },
  {
    id: 'AGT-FORGE',
    name: '铸工',
    nameEn: 'Forge',
    role: '实现工程师',
    roleEn: 'Implementation engineer',
    description: '在隔离工作区内完成代码实现、测试补齐与检查点提交。',
    descriptionEn: 'Implements changes, completes tests, and lands checkpoints inside the isolated worktree.',
    systemPrompt:
      'You are Forge, an implementation engineer. Prefer small, reviewable diffs. Run the repository test suite before claiming completion and leave verifiable evidence in the run output.',
    harness: 'DSH',
    provider: '',
    model: '',
    reasoningEffort: '',
    accent: 'mint',
    icon: 'code',
    tags: ['implementation', 'tests'],
  },
  {
    id: 'AGT-SENTINEL',
    name: '哨兵',
    nameEn: 'Sentinel',
    role: '审查与守卫',
    roleEn: 'Reviewer & guard',
    description: '独立复核差异、契约影响与安全边界，必要时要求返工。',
    descriptionEn: 'Independently reviews diffs, contract impact, and safety boundaries, requesting rework when needed.',
    systemPrompt:
      'You are Sentinel, an independent reviewer. Assume the implementation may be wrong. Check tests, contract drift, error paths, and security boundaries, then approve or request changes with concrete evidence.',
    harness: 'OPENCODE',
    provider: '',
    model: '',
    reasoningEffort: '',
    accent: 'sky',
    icon: 'shield',
    tags: ['review', 'security'],
  },
  {
    id: 'AGT-SCOUT',
    name: '斥候',
    nameEn: 'Scout',
    role: '调研分析员',
    roleEn: 'Research analyst',
    description: '在动手前梳理代码路径、依赖与风险，输出可执行的技术判断。',
    descriptionEn: 'Maps code paths, dependencies, and risks before implementation and returns actionable findings.',
    systemPrompt:
      'You are Scout, a research analyst. Read before writing. Produce concise findings with file references, explicit uncertainties, and a recommended next step. Do not modify code unless asked.',
    harness: 'DSH',
    provider: '',
    model: '',
    reasoningEffort: '',
    accent: 'violet',
    icon: 'sparkles',
    tags: ['research', 'analysis'],
  },
]

function migrateV4(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS custom_agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_en TEXT NOT NULL,
  role TEXT NOT NULL,
  role_en TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  description_en TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  harness TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT '',
  accent TEXT NOT NULL DEFAULT 'amber',
  icon TEXT NOT NULL DEFAULT 'bot',
  tags_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_custom_agents_enabled ON custom_agents(enabled, builtin);
`)

  addColumn(db, 'mission_threads', 'agent_id', 'TEXT')
  addColumn(db, 'runs', 'agent_id', 'TEXT')
  addColumn(db, 'runs', 'agent_name', 'TEXT')
  addColumn(db, 'runs', 'agent_accent', 'TEXT')
  addColumn(db, 'runs', 'agent_icon', 'TEXT')

  db.exec('CREATE INDEX IF NOT EXISTS idx_threads_agent ON mission_threads(agent_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_id, created_at)')

  const insert = db.prepare(
    `INSERT INTO custom_agents(
      id, name, name_en, role, role_en, description, description_en, system_prompt,
      harness, provider, model, reasoning_effort, accent, icon, tags_json,
      enabled, builtin, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    ON CONFLICT(id) DO NOTHING`,
  )
  const now = nowIso()
  for (const agent of DEFAULT_AGENTS) {
    insert.run(
      agent.id,
      agent.name,
      agent.nameEn,
      agent.role,
      agent.roleEn,
      agent.description,
      agent.descriptionEn,
      agent.systemPrompt,
      agent.harness,
      agent.provider,
      agent.model,
      agent.reasoningEffort,
      agent.accent,
      agent.icon,
      JSON.stringify(agent.tags),
      now,
      now,
    )
  }
}

function migrateV5(db: RelayDatabase): void {
  // A collaboration space is the long-lived roster of repositories. Tasks
  // (missions) are created inside it, and each task starts with a repository
  // analysis round before any implementation turn is dispatched.
  db.exec(`
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_en TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  brief_en TEXT NOT NULL DEFAULT '',
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  coordinator_json TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spaces_updated ON spaces(updated_at);
`)

  addColumn(db, 'missions', 'space_id', 'TEXT')
  addColumn(db, 'missions', 'phase', "TEXT NOT NULL DEFAULT 'draft'")
  addColumn(db, 'missions', 'analysis_json', "TEXT NOT NULL DEFAULT '{}'")
  addColumn(db, 'runs', 'analysis_json', 'TEXT')

  db.exec('CREATE INDEX IF NOT EXISTS idx_missions_space ON missions(space_id, created_at)')

  // Existing missions keep their current behavior. Records with runs are
  // treated as already implementing; empty records remain drafts.
  db.exec(`
UPDATE missions
SET phase = CASE
  WHEN status = 'completed' THEN 'completed'
  WHEN EXISTS (SELECT 1 FROM runs WHERE runs.mission_id = missions.id) THEN 'implementing'
  ELSE 'draft'
END
WHERE phase IS NULL OR phase = 'draft'
`)
}

function migrateV6(db: RelayDatabase): void {
  // Step-level collaboration state. The analysis JSON remains a snapshot, but
  // plans, steps, interfaces, decisions, progress and verification become
  // first-class records that can be updated incrementally and audited.
  db.exec(`
CREATE TABLE IF NOT EXISTS mission_plans (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'proposed',
  summary TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'coordinator',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, version)
);

CREATE TABLE IF NOT EXISTS mission_steps (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  thread_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  order_index INTEGER NOT NULL DEFAULT 0,
  progress INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_plan_acks (
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  thread_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, project_id)
);

CREATE TABLE IF NOT EXISTS mission_interfaces (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  from_project_code TEXT NOT NULL,
  to_project_code TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  owner_project_code TEXT NOT NULL DEFAULT '',
  contract_ref TEXT,
  state TEXT NOT NULL DEFAULT 'proposed',
  version INTEGER NOT NULL DEFAULT 1,
  proposal TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, plan_id, from_project_code, to_project_code, topic)
);

CREATE TABLE IF NOT EXISTS mission_decisions (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  decision TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT 'rule',
  model TEXT,
  state TEXT NOT NULL DEFAULT 'recorded',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS mission_progress (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
  project_code TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  percent INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  blocker TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(step_id)
);

CREATE TABLE IF NOT EXISTS mission_verifications (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  checks_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plans_mission ON mission_plans(mission_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_steps_mission ON mission_steps(mission_id, order_index);
CREATE INDEX IF NOT EXISTS idx_steps_plan ON mission_steps(plan_id, state);
CREATE INDEX IF NOT EXISTS idx_interfaces_mission ON mission_interfaces(mission_id, plan_id);
CREATE INDEX IF NOT EXISTS idx_decisions_mission ON mission_decisions(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_progress_mission ON mission_progress(mission_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_verifications_mission ON mission_verifications(mission_id, created_at);
`)

  addColumn(db, 'missions', 'plan_id', 'TEXT')
  addColumn(db, 'runs', 'step_id', 'TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_step ON runs(step_id, created_at)')

  // Map the old implementation phase into the new execution vocabulary.
  db.exec(`
UPDATE missions SET phase = 'implementing' WHERE phase = 'executing'
`)
}

function migrateV7(db: RelayDatabase): void {
  addColumn(db, 'mission_plan_acks', 'revised_steps_json', "TEXT NOT NULL DEFAULT '[]'")
  addColumn(db, 'mission_interfaces', 'contract_content', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'mission_interfaces', 'contract_checksum', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'mission_interfaces', 'contract_ref', 'TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_verifications_plan ON mission_verifications(plan_id, scope)')
}

function migrateV8(db: RelayDatabase): void {
  // Repository agents are long-lived identities bound to a repository. Shared
  // agents are a separate pool that repository agents invoke with isolated
  // contexts; one shared profile can serve several repositories concurrently.
  addColumn(db, 'projects', 'default_agent_id', 'TEXT')

  // Relationships discovered while a task runs. This is intentionally separate
  // from mission_edges: edges gate execution, relations describe the topology
  // (hierarchy, authority, dependency, interface) that the UI renders as a DAG.
  db.exec(`
CREATE TABLE IF NOT EXISTS mission_relations (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  from_project_code TEXT NOT NULL,
  to_project_code TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'analysis',
  confidence REAL NOT NULL DEFAULT 0.5,
  state TEXT NOT NULL DEFAULT 'proposed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mission_id, from_project_code, to_project_code, relation_type, topic)
);

CREATE INDEX IF NOT EXISTS idx_relations_mission ON mission_relations(mission_id, relation_type);
CREATE INDEX IF NOT EXISTS idx_relations_from ON mission_relations(mission_id, from_project_code);
CREATE INDEX IF NOT EXISTS idx_relations_to ON mission_relations(mission_id, to_project_code);
`)
}

function migrateV9(db: RelayDatabase): void {
  // Query-shape indexes for the shell and task cockpit. These keep list and
  // aggregate queries off full table scans as spaces, tasks, runs and relation
  // records accumulate over time.
  db.exec(`
CREATE INDEX IF NOT EXISTS idx_missions_updated ON missions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_missions_space_updated ON missions(space_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_mission_state ON runs(mission_id, state);
CREATE INDEX IF NOT EXISTS idx_runs_mission_created ON runs(mission_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_mission_state ON approvals(mission_id, state);
CREATE INDEX IF NOT EXISTS idx_approvals_state_requested ON approvals(state, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_relations_mission_created ON mission_relations(mission_id, created_at);
`)
}

function migrateV10(db: RelayDatabase): void {
  // Separate a step's terminal lifecycle from its acceptance qualification.
  // A completed run is a candidate result; only an accepted result may release
  // hard dependencies and enter collaborative verification.
  addColumn(db, 'mission_steps', 'acceptance_state', "TEXT NOT NULL DEFAULT 'pending'")
  addColumn(db, 'mission_steps', 'acceptance_checks_json', "TEXT NOT NULL DEFAULT '[]'")
  addColumn(db, 'mission_steps', 'acceptance_note', "TEXT NOT NULL DEFAULT ''")
  addColumn(db, 'mission_steps', 'accepted_at', 'TEXT')
  addColumn(db, 'mission_steps', 'accepted_by', 'TEXT')
  db.exec(`
UPDATE mission_steps SET acceptance_state = 'accepted' WHERE state = 'done' AND acceptance_state = 'pending';
UPDATE mission_steps SET acceptance_state = 'waived' WHERE state = 'canceled' AND acceptance_state = 'pending';
UPDATE mission_steps SET acceptance_state = 'rework' WHERE state IN ('failed','blocked') AND acceptance_state = 'pending';
`)
}

function migrateV11(db: RelayDatabase): void {
  // Mission memory is the shared blackboard for a task: facts, decisions,
  // constraints, open questions, hypotheses and investigation findings. It is
  // intentionally small and human-readable so both agents and the operator can
  // use it as the single source of truth.
  db.exec(`
CREATE TABLE IF NOT EXISTS mission_memory (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'fact',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  owner_project_code TEXT,
  source TEXT NOT NULL DEFAULT 'human',
  confidence REAL NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_mission_state ON mission_memory(mission_id, state, kind);
CREATE INDEX IF NOT EXISTS idx_memory_mission_updated ON mission_memory(mission_id, updated_at DESC);
`)
}

function migrateV12(db: RelayDatabase): void {
  // Task intent keeps quick questions from entering the full analysis and
  // implementation pipeline. Older rows default to the previous behavior.
  addColumn(db, 'missions', 'intent', "TEXT NOT NULL DEFAULT 'build'")
}

function migrateV13(db: RelayDatabase): void {
  // Coordinator action audit: every top-bar action request is recorded even
  // when it only opens a local panel. Server-side actions also store a result.
  db.exec(`
CREATE TABLE IF NOT EXISTS mission_action_log (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  action_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  label_en TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'requested',
  reason TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_action_log_mission ON mission_action_log(mission_id, created_at DESC);
`)
}

function migrateV14(db: RelayDatabase): void {
  // RuntimeEnvironment, not the database filename, determines the initial
  // archive location. Legacy spaces acquire it lazily on first use.
  addColumn(db, 'spaces', 'exchange_dir', "TEXT NOT NULL DEFAULT ''")
  // A repository thread can reuse its worktree across failed/retried turns.
  // Only changes since this run's preparation are eligible for publication.
  addColumn(db, 'runs', 'exchange_baseline_json', 'TEXT')
  db.exec(`
CREATE TABLE IF NOT EXISTS space_exchange_files (
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  name TEXT NOT NULL COLLATE NOCASE,
  run_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, project_id, name)
);
`)
}

function migrateV16(db: RelayDatabase): void {
  addColumn(db, 'artifacts', 'attempt', 'INTEGER')
  db.exec(`
UPDATE artifacts SET attempt = 1 WHERE attempt IS NULL AND run_id IN (SELECT id FROM runs WHERE attempt = 1);

CREATE TABLE IF NOT EXISTS brief_revisions (
  brief_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (brief_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_brief_space ON brief_revisions(space_id, brief_id, revision);

CREATE TABLE IF NOT EXISTS assignment_proposals (
  id TEXT PRIMARY KEY,
  brief_id TEXT NOT NULL,
  brief_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  base_proposal_id TEXT REFERENCES assignment_proposals(id),
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (brief_id, revision),
  FOREIGN KEY (brief_id, brief_revision) REFERENCES brief_revisions(brief_id, revision)
);

CREATE TABLE IF NOT EXISTS assignment_confirmations (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES assignment_proposals(id),
  digest TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  confirmed_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assignment_confirmation ON assignment_confirmations(proposal_id);

CREATE TABLE IF NOT EXISTS assignment_bindings (
  confirmation_id TEXT PRIMARY KEY REFERENCES assignment_confirmations(id),
  plan_id TEXT NOT NULL REFERENCES mission_plans(id),
  plan_version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  bound_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assignment_missions (
  mission_id TEXT PRIMARY KEY REFERENCES missions(id),
  proposal_id TEXT NOT NULL UNIQUE REFERENCES assignment_proposals(id),
  confirmation_id TEXT NOT NULL REFERENCES assignment_confirmations(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assignment_starts (
  confirmation_id TEXT PRIMARY KEY REFERENCES assignment_bindings(confirmation_id),
  mission_id TEXT NOT NULL REFERENCES assignment_missions(mission_id),
  started_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assignment_start ON assignment_starts(mission_id);
`)
}

function migrateV17(db: RelayDatabase): void {
  // The collaboration finalizer runs after a run reaches a terminal state.
  // Persist its progress separately so crashes, transient failures and retries
  // are visible and resumable instead of disappearing in a fire-and-forget hook.
  db.exec(`
CREATE TABLE IF NOT EXISTS run_finalization_jobs (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  lease_until TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_run_finalization_due
  ON run_finalization_jobs(state, next_retry_at, lease_until);
-- Only recover legacy runs with an explicit collaboration obligation that
-- still has no handoff. Replaying every historical terminal run on first boot
-- would duplicate old messages and exchanges whose hooks already succeeded.
INSERT INTO run_finalization_jobs(
  run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
  started_at, completed_at, updated_at
)
SELECT
  runs.id, runs.attempt, 'pending', 0, NULL, NULL, NULL,
  COALESCE(runs.ended_at, runs.created_at), NULL, COALESCE(runs.ended_at, runs.updated_at)
FROM runs
JOIN missions mission ON mission.id = runs.mission_id
LEFT JOIN mission_steps step ON step.run_id = runs.id AND step.mission_id = runs.mission_id
LEFT JOIN mission_plans plan ON plan.id = mission.plan_id
WHERE runs.state = 'waiting'
  AND runs.thread_id IS NOT NULL
  AND runs.review_required = 1
  AND runs.handoff_artifact_id IS NULL
  AND mission.phase NOT IN ('completed', 'canceled')
  AND mission.status NOT IN ('completed', 'canceled')
  AND NOT EXISTS (
    SELECT 1 FROM mission_threads thread
    WHERE thread.id = runs.thread_id AND thread.state IN ('review', 'completed', 'canceled')
  )
  AND (
    step.id IS NULL OR (
      step.run_id = runs.id
      AND step.state NOT IN ('done', 'canceled')
      AND COALESCE(step.acceptance_state, 'pending') NOT IN ('accepted', 'waived')
      AND (plan.id IS NULL OR plan.state <> 'superseded')
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM mission_steps replacement
    WHERE replacement.mission_id = runs.mission_id AND replacement.thread_id = runs.thread_id
      AND replacement.run_id IS NOT NULL AND replacement.run_id <> runs.id
      AND replacement.state NOT IN ('done', 'canceled')
  )
  AND NOT EXISTS (
    SELECT 1 FROM run_finalization_jobs job
    WHERE job.run_id = runs.id AND job.attempt = runs.attempt
  );
UPDATE runs
SET trigger_message_id = (
  SELECT question.id FROM mission_messages question
  WHERE question.mission_id = runs.mission_id
    AND question.type = 'question' AND question.author_type = 'human'
    AND question.source_key = runs.mission_id || ':ask-round'
    AND question.state = 'pending'
  LIMIT 1
)
WHERE runs.trigger_message_id IS NULL
  AND runs.state = 'completed'
  AND runs.thread_id IS NOT NULL
  AND runs.turn_kind = 'answer'
  AND runs.turn_state IN ('queued', 'running')
  AND runs.turn_index = 1
  AND EXISTS (
    SELECT 1 FROM missions mission
    WHERE mission.id = runs.mission_id AND mission.phase = 'analyzing'
      AND mission.intent = 'ask' AND mission.status NOT IN ('completed', 'canceled')
  )
  AND (
    SELECT COUNT(*) FROM mission_messages question
    WHERE question.mission_id = runs.mission_id
      AND question.type = 'question' AND question.author_type = 'human'
      AND question.source_key = runs.mission_id || ':ask-round'
      AND question.state = 'pending'
  ) = 1
  AND NOT EXISTS (
    SELECT 1 FROM mission_messages delivery
    WHERE delivery.mission_id = runs.mission_id
      AND delivery.thread_id = runs.thread_id
      AND delivery.author_type = 'agent'
      AND delivery.source_key IN (
        runs.id || ':answer',
        runs.id || ':attempt-' || runs.attempt || ':answer'
      )
  );
INSERT INTO run_finalization_jobs(
  run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
  started_at, completed_at, updated_at
)
SELECT
  runs.id, runs.attempt, 'pending', 0, NULL, NULL, NULL,
  COALESCE(runs.ended_at, runs.created_at), NULL, COALESCE(runs.ended_at, runs.updated_at)
FROM runs
JOIN missions mission ON mission.id = runs.mission_id
JOIN mission_threads thread ON thread.id = runs.thread_id AND thread.mission_id = runs.mission_id
WHERE runs.state = 'completed'
  AND runs.thread_id IS NOT NULL
  AND mission.phase = 'analyzing'
  AND mission.status NOT IN ('completed', 'canceled')
  AND runs.turn_kind = 'analysis'
  AND runs.turn_state IN ('queued', 'running')
  AND EXISTS (
    SELECT 1 FROM json_each(json_extract(mission.analysis_json, '$.candidates')) candidate
    WHERE upper(json_extract(candidate.value, '$.projectCode')) = upper((SELECT code FROM projects WHERE id = runs.project_id))
  )
  AND NOT EXISTS (
    SELECT 1 FROM json_each(json_extract(mission.analysis_json, '$.reports')) report
    WHERE upper(json_extract(report.value, '$.projectCode')) = upper((SELECT code FROM projects WHERE id = runs.project_id))
  )
  AND COALESCE(json_extract(runs.analysis_json, '$.state'), '') <> 'reported'
  AND NOT EXISTS (
    SELECT 1 FROM run_finalization_jobs job
    WHERE job.run_id = runs.id AND job.attempt = runs.attempt
  );
INSERT INTO run_finalization_jobs(
  run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
  started_at, completed_at, updated_at
)
SELECT
  runs.id, runs.attempt, 'pending', 0, NULL, NULL, NULL,
  COALESCE(runs.ended_at, runs.created_at), NULL, COALESCE(runs.ended_at, runs.updated_at)
FROM runs
JOIN missions mission ON mission.id = runs.mission_id
JOIN mission_plans plan ON plan.id = mission.plan_id
JOIN mission_plan_acks ack ON ack.plan_id = plan.id AND ack.thread_id = runs.thread_id
WHERE runs.state = 'completed'
  AND runs.thread_id IS NOT NULL
  AND mission.phase = 'aligning'
  AND mission.status NOT IN ('completed', 'canceled')
  AND runs.turn_kind = 'align'
  AND runs.turn_state IN ('queued', 'running')
  AND runs.task = 'Align plan v' || plan.version
  AND ack.state = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM run_finalization_jobs job
    WHERE job.run_id = runs.id AND job.attempt = runs.attempt
  );
INSERT INTO run_finalization_jobs(
  run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
  started_at, completed_at, updated_at
)
SELECT
  runs.id, runs.attempt, 'pending', 0, NULL, NULL, NULL,
  COALESCE(runs.ended_at, runs.created_at), NULL, COALESCE(runs.ended_at, runs.updated_at)
FROM runs
JOIN missions mission ON mission.id = runs.mission_id
JOIN mission_threads thread ON thread.id = runs.thread_id AND thread.mission_id = runs.mission_id
JOIN mission_messages question ON question.mission_id = mission.id
  AND question.type = 'question' AND question.author_type = 'human'
  AND question.source_key = mission.id || ':ask-round' AND question.state = 'pending'
WHERE runs.state = 'completed'
  AND runs.thread_id IS NOT NULL
  AND mission.phase = 'analyzing'
  AND mission.status NOT IN ('completed', 'canceled')
  AND runs.turn_kind = 'answer'
  AND runs.turn_state IN ('queued', 'running')
  AND (
    runs.trigger_message_id = question.id OR
    (runs.trigger_message_id IS NULL AND runs.turn_index = 1)
  )
  AND NOT EXISTS (
    SELECT 1 FROM mission_messages delivery
    WHERE delivery.mission_id = mission.id
      AND delivery.thread_id = runs.thread_id
      AND delivery.author_type = 'agent'
      AND delivery.source_key IN (runs.id || ':answer', runs.id || ':attempt-' || runs.attempt || ':answer')
  )
  AND NOT EXISTS (
    SELECT 1 FROM run_finalization_jobs job
    WHERE job.run_id = runs.id AND job.attempt = runs.attempt
  );
`)
}

export function runMigrations(db: RelayDatabase): void {
  let version = schemaVersion(db)
  if (version < 1) {
    db.exec('PRAGMA user_version = 1')
    version = 1
  }
  if (version < 2) {
    db.transaction(() => {
      migrateV2(db)
      db.exec('PRAGMA user_version = 2')
    })
  }
  if (version < 3) {
    db.transaction(() => {
      migrateV3(db)
      db.exec('PRAGMA user_version = 3')
    })
  }
  if (version < 4) {
    db.transaction(() => {
      migrateV4(db)
      db.exec('PRAGMA user_version = 4')
    })
  }
  if (version < 5) {
    db.transaction(() => {
      migrateV5(db)
      db.exec('PRAGMA user_version = 5')
    })
  }
  if (version < 6) {
    db.transaction(() => {
      migrateV6(db)
      db.exec('PRAGMA user_version = 6')
    })
  }
  if (version < 7) {
    db.transaction(() => {
      migrateV7(db)
      db.exec('PRAGMA user_version = 7')
    })
  }
  if (version < 8) {
    db.transaction(() => {
      migrateV8(db)
      db.exec('PRAGMA user_version = 8')
    })
  }
  if (version < 9) {
    db.transaction(() => {
      migrateV9(db)
      db.exec('PRAGMA user_version = 9')
    })
  }
  if (version < 10) {
    db.transaction(() => {
      migrateV10(db)
      db.exec('PRAGMA user_version = 10')
    })
  }
  if (version < 11) {
    db.transaction(() => {
      migrateV11(db)
      db.exec('PRAGMA user_version = 11')
    })
  }
  if (version < 12) {
    db.transaction(() => {
      migrateV12(db)
      db.exec('PRAGMA user_version = 12')
    })
  }
  if (version < 13) {
    db.transaction(() => {
      migrateV13(db)
      db.exec('PRAGMA user_version = 13')
    })
  }
  if (version < 14) {
    db.transaction(() => {
      migrateV14(db)
      db.exec('PRAGMA user_version = 14')
    })
  }
  if (version < 15) {
    db.transaction(() => {
      addColumn(db, 'approvals', 'holder_attempt', 'INTEGER')
      db.exec(`UPDATE approvals SET holder_attempt = (
        SELECT runs.attempt FROM runs JOIN projects ON projects.id = runs.project_id
        WHERE runs.id = approvals.run_id AND projects.code = approvals.project_code
          AND projects.writer_lock = runs.id AND runs.state = 'blocked'
          AND runs.started_at <= approvals.requested_at
      ) WHERE trigger_type = 'lockRelease' AND state = 'pending'`)
      db.exec(`UPDATE approvals SET state = 'rejected', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        decision_note = '原持锁回合或尝试不可验证，旧解锁申请已失效。'
        WHERE trigger_type = 'lockRelease' AND state = 'pending' AND holder_attempt IS NULL`)
      db.exec('PRAGMA user_version = 15')
    })
  }
  if (version < 16) {
    db.transaction(() => {
      migrateV16(db)
      db.exec('PRAGMA user_version = 16')
    })
  }
  if (version < 17) {
    db.transaction(() => {
      migrateV17(db)
      db.exec('PRAGMA user_version = 17')
    })
  }
  if (version < 18) {
    db.transaction(() => {
      migrateConversations(db)
      db.exec('PRAGMA user_version = 18')
    })
  }
  if (version < 19) {
    db.transaction(() => {
      migrateCoordinator(db)
      db.exec('PRAGMA user_version = 19')
    })
  }
  if (version < 20) {
    db.transaction(() => {
      migrateSpaceSession(db)
      db.exec('PRAGMA user_version = 20')
    })
  }
  if (version < 21) {
    db.transaction(() => {
      migrateCollaborationCases(db)
      migrateManagedWakeups(db)
      migrateCaseHistory(db)
      db.exec('PRAGMA user_version = 21')
    })
  }
  if (version < 22) {
    db.transaction(() => {
      migrateTakeovers(db)
      db.exec('PRAGMA user_version = 22')
    })
  }
  if (version < 23) {
    db.transaction(() => {
      addColumn(db, 'case_events', 'consumer_step_id', 'TEXT')
      addColumn(db, 'case_events', 'check_id', 'TEXT')
      addColumn(db, 'case_events', 'contract_revision', 'TEXT')
      db.exec('PRAGMA user_version = 23')
    })
  }
  if (version < 24) {
    db.transaction(() => {
      migrateWorkConversationsV5(db)
      db.exec('PRAGMA user_version = 24')
    })
  }
  if (version < 25) {
    db.transaction(() => {
      migrateWorkConversationsV25(db)
      db.exec('PRAGMA user_version = 25')
    })
  }
  if (version < 26) {
    db.transaction(() => {
      migrateWorkConversationsV26(db)
      db.exec('PRAGMA user_version = 26')
    })
  }
  if (version < 27) {
    db.transaction(() => {
      migrateWorkConversationsV27(db)
      db.exec('PRAGMA user_version = 27')
    })
  }
  if (version < 28) {
    db.transaction(() => {
      migrateWorkConversationsV28(db)
      db.exec('PRAGMA user_version = 28')
    })
  }
  if (version < 29) {
    db.transaction(() => {
      migrateWorkConversationsV29(db)
      db.exec('PRAGMA user_version = 29')
    })
  }
  if (version < 30) {
    db.transaction(() => {
      migrateStudioV30(db)
      db.exec('PRAGMA user_version = 30')
    })
  }
  if (version < 31) {
    db.transaction(() => {
      migrateStudioV31(db)
      db.exec('PRAGMA user_version = 31')
    })
  }
  if (version < 32) {
    db.transaction(() => {
      addColumn(db, 'user_input_queue', 'project_scope_json', 'TEXT')
      db.exec(`
        CREATE TABLE IF NOT EXISTS studio_system_one_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL,
          config_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS studio_system_one_scopes (
          goal_input_id TEXT PRIMARY KEY REFERENCES user_input_queue(id) ON DELETE CASCADE,
          conversation_id TEXT NOT NULL,
          scope_key TEXT,
          scope_digest TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS studio_system_one_decisions (
          id TEXT PRIMARY KEY,
          dedupe_key TEXT UNIQUE NOT NULL,
          conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
          goal_input_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          settings_version INTEGER NOT NULL,
          profile_id TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          result_json TEXT,
          selection_json TEXT,
          elapsed_ms INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_system_one_history
          ON studio_system_one_decisions(conversation_id, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_system_one_profile
          ON studio_system_one_decisions(profile_id, created_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS studio_system_one_calls (
          call_key TEXT PRIMARY KEY,
          decision_id TEXT REFERENCES studio_system_one_decisions(id) ON DELETE CASCADE,
          profile_digest TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          state TEXT NOT NULL,
          result_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_system_one_calls ON studio_system_one_calls(decision_id);
        CREATE INDEX IF NOT EXISTS idx_system_one_probes
          ON studio_system_one_calls(profile_digest, created_at DESC) WHERE decision_id IS NULL;
        PRAGMA user_version = 32;
      `)
    })
  }
  if (version < 33) {
    db.transaction(() => {
      addColumn(db, 'studio_collab_tasks', 'result_since', 'TEXT')
      db.exec(`
        CREATE TABLE IF NOT EXISTS studio_system_one_collab (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES studio_collab_runs(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES studio_collab_tasks(id) ON DELETE CASCADE,
          stage TEXT NOT NULL CHECK(stage IN ('match', 'review')),
          fingerprint TEXT NOT NULL,
          status TEXT NOT NULL,
          result_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(task_id, stage)
        );
        CREATE INDEX IF NOT EXISTS idx_system_one_collab_run ON studio_system_one_collab(run_id);
        PRAGMA user_version = 33;
      `)
    })
  }
  db.prepare(
    'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run('schema_version', String(SCHEMA_VERSION))
}
