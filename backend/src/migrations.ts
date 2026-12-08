import type { RelayDatabase } from './db.js'
import { DEFAULT_COORDINATOR_JSON } from './coordinator-defaults.js'
import { makeId, nowIso, parseJson } from './util.js'

export const SCHEMA_VERSION = 4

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
  db.prepare(
    'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run('schema_version', String(SCHEMA_VERSION))
}
