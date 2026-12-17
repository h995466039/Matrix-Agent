import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BASE_SCHEMA, RelayDatabase } from '../src/db.js'
import { makeTempDir } from './helper.js'

test('v1 database migrates to v16, backfills threads/edges/turn fields and seeds agents', () => {
  const root = makeTempDir('relay-migration-')
  const filename = path.join(root, 'relay.db')
  const now = '2026-12-04T00:00:00.000Z'
  const raw = new DatabaseSync(filename)
  raw.exec(BASE_SCHEMA)
  raw
    .prepare(
      `INSERT INTO projects(
        id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
        last_commit, last_activity, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'PRJ-LEGACY',
      'LEGACY',
      'Legacy Repo',
      'Legacy Repo',
      'C:\\legacy\\repo',
      'main',
      '["PI"]',
      'C:\\legacy\\worktrees',
      'abc123',
      now,
      now,
      now,
    )
  raw
    .prepare(
      `INSERT INTO missions(
        id, code, name, name_en, status, owner, updated_at, project_ids_json,
        dependencies_json, gates_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'MSN-LEGACY',
      'MSN-LEG',
      'Legacy Mission',
      'Legacy Mission',
      'live',
      'Ada',
      now,
      '["PRJ-LEGACY"]',
      '[{"id":"DEP-1","label":"x","labelEn":"x","from":"PRJ-LEGACY","to":"PRJ-LEGACY","state":"waiting","detail":"","detailEn":""}]',
      '[]',
      now,
    )
  raw
    .prepare(
      `INSERT INTO runs(
        id, mission_id, project_id, task_id, task, task_en, prompt, harness, state,
        phase, phase_en, branch, worktree, elapsed_seconds, started_at, base_commit,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'RUN-LEGACY',
      'MSN-LEGACY',
      'PRJ-LEGACY',
      'TSK-1',
      'Legacy task',
      'Legacy task',
      'Do the legacy thing',
      'PI',
      'waiting',
      '等待验收',
      'Waiting',
      'relay/legacy',
      '',
      12,
      now,
      'abc123',
      now,
      now,
    )
  raw.exec('PRAGMA user_version = 1')
  raw.close()

  const db = new RelayDatabase(filename)
  try {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), 16)
    const meta = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string }
    assert.equal(meta.value, '16')
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'assignment_bindings'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'attempt'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('approvals') WHERE name = 'holder_attempt'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('spaces') WHERE name = 'exchange_dir'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'exchange_baseline_json'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'space_exchange_files'").get())
    const actionLog = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mission_action_log'",
      )
      .get() as { name: string } | undefined
    assert.ok(actionLog)
    const legacyIntent = db
      .prepare('SELECT intent FROM missions WHERE id = ?')
      .get('MSN-LEGACY') as { intent: string }
    assert.equal(legacyIntent.intent, 'build')
    const coordinator = db
      .prepare('SELECT coordinator_json FROM missions WHERE id = ?')
      .get('MSN-LEGACY') as { coordinator_json: string }
    assert.equal(JSON.parse(coordinator.coordinator_json).enabled, true)

    const threads = db
      .prepare('SELECT * FROM mission_threads WHERE mission_id = ?')
      .all('MSN-LEGACY') as Array<{
      id: string
      project_id: string
      harness: string
      state: string
    }>
    assert.equal(threads.length, 1)
    assert.equal(threads[0]!.project_id, 'PRJ-LEGACY')
    assert.equal(threads[0]!.harness, 'PI')
    assert.equal(threads[0]!.state, 'idle')

    const run = db
      .prepare('SELECT thread_id, turn_index, turn_kind, turn_state, review_required FROM runs WHERE id = ?')
      .get('RUN-LEGACY') as {
      thread_id: string
      turn_index: number
      turn_kind: string
      turn_state: string
      review_required: number
    }
    assert.equal(run.thread_id, threads[0]!.id)
    assert.equal(Number(run.turn_index), 1)
    assert.equal(run.turn_kind, 'work')
    assert.equal(run.turn_state, 'review')
    assert.equal(Number(run.review_required), 1)

    const agents = db
      .prepare('SELECT id, enabled, builtin FROM custom_agents ORDER BY id')
      .all() as Array<{ id: string; enabled: number; builtin: number }>
    assert.equal(agents.length, 4)
    assert.ok(agents.every((agent) => Number(agent.enabled) === 1 && Number(agent.builtin) === 1))
    const agentColumns = db
      .prepare("SELECT name FROM pragma_table_info('runs') WHERE name LIKE 'agent_%'")
      .all() as Array<{ name: string }>
    assert.deepEqual(
      agentColumns.map((column) => column.name).sort(),
      ['agent_accent', 'agent_icon', 'agent_id', 'agent_name'],
    )
    const relationColumns = db
      .prepare("SELECT name FROM pragma_table_info('mission_relations')")
      .all() as Array<{ name: string }>
    assert.ok(
      relationColumns.some((column) => column.name === 'relation_type'),
      'mission_relations stores the relationship kind',
    )
    const projectColumns = db
      .prepare("SELECT name FROM pragma_table_info('projects')")
      .all() as Array<{ name: string }>
    assert.ok(
      projectColumns.some((column) => column.name === 'default_agent_id'),
      'projects can bind a repository agent',
    )
  } finally {
    db.close()
  }

  const reopened = new RelayDatabase(filename)
  try {
    const threads = reopened
      .prepare('SELECT COUNT(*) AS count FROM mission_threads WHERE mission_id = ?')
      .get('MSN-LEGACY') as { count: number }
    assert.equal(Number(threads.count), 1)
  } finally {
    reopened.close()
  }
})
