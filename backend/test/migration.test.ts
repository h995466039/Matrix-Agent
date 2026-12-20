import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BASE_SCHEMA, RelayDatabase } from '../src/db.js'
import { runMigrations, SCHEMA_VERSION } from '../src/migrations.js'
import { migrateWorkConversationsV27 } from '../src/work-conversation/schema.js'
import { makeTempDir } from './helper.js'

test('v1 database migrates to current schema, backfills threads/edges/turn fields and seeds agents', () => {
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
    assert.equal(Number(version.user_version), SCHEMA_VERSION)
    const meta = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string }
    assert.equal(meta.value, String(SCHEMA_VERSION))
    assert.equal(db.prepare('SELECT coverage FROM conversations WHERE mission_id = ?').get('MSN-LEGACY')?.coverage, 'partial')
    assert.deepEqual(db.prepare('SELECT kind FROM conversation_entries WHERE mission_id = ? ORDER BY seq').all('MSN-LEGACY').map(row => row.kind),
      ['goal', 'mission', 'run', 'finalization'])
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'run_finalization_jobs'").get())
    const legacyFinalization = db
      .prepare('SELECT run_id, attempt, state FROM run_finalization_jobs WHERE run_id = ?')
      .get('RUN-LEGACY') as { run_id: string; attempt: number; state: string } | undefined
    assert.equal(legacyFinalization?.run_id, 'RUN-LEGACY')
    assert.equal(Number(legacyFinalization?.attempt), 1)
    assert.equal(legacyFinalization?.state, 'pending')
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'assignment_bindings'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'attempt'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('approvals') WHERE name = 'holder_attempt'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('spaces') WHERE name = 'exchange_dir'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'exchange_baseline_json'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'space_exchange_files'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_takeovers'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'relay_end_takeovers'").get())
    const caseEventColumns = db.prepare("SELECT name FROM pragma_table_info('case_events')").all().map(row => String(row.name))
    for (const column of ['consumer_step_id', 'check_id', 'contract_revision']) {
      assert.ok(caseEventColumns.includes(column), `case_events keeps ${column}`)
    }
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

test('v26 migration preserves contract data, adds delivery fields and upgrades to current schema idempotently', () => {
  const db = new RelayDatabase(':memory:')
  try {
    const now = '2026-12-20T00:00:00.000Z'
    const content = 'POST /orders returns orderId and idempotencyKey.'
    db.prepare(
      `INSERT INTO projects(
        id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
        last_commit, last_activity, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('PRJ-V27', 'ORDERS', 'Orders', 'Orders', 'C:\\orders', 'main', '["PI"]', 'C:\\work', 'abc', now, now, now)
    db.prepare(
      `INSERT INTO missions(id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('MSN-V27', 'MSN-V27', 'Contract migration', 'Contract migration', 'watching', 'user', now, '["PRJ-V27"]', now)
    db.prepare(
      `INSERT INTO mission_plans(id, mission_id, version, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('PLAN-V27', 'MSN-V27', 2, 'proposed', now, now)
    db.exec(`
      DROP TABLE mission_interfaces;
      CREATE TABLE mission_interfaces (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES mission_plans(id) ON DELETE CASCADE,
        from_project_code TEXT NOT NULL,
        to_project_code TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        owner_project_code TEXT NOT NULL DEFAULT '',
        contract_ref TEXT,
        contract_content TEXT NOT NULL DEFAULT '',
        contract_checksum TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'proposed',
        version INTEGER NOT NULL DEFAULT 1,
        proposal TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(mission_id, plan_id, from_project_code, to_project_code, topic)
      );
      CREATE INDEX idx_interfaces_mission ON mission_interfaces(mission_id, plan_id);
    `)
    db.prepare(
      `INSERT INTO mission_interfaces(
        id, mission_id, plan_id, from_project_code, to_project_code, topic, owner_project_code,
        contract_ref, contract_content, contract_checksum, state, version, proposal, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'IFACE-LEGACY',
      'MSN-V27',
      'PLAN-V27',
      'ORDERS',
      'PAY',
      '订单接口契约',
      'ORDERS',
      'contracts/orders.md',
      content,
      'legacy-checksum',
      'aligned',
      2,
      'legacy proposal',
      now,
      now,
    )
    db.exec('PRAGMA user_version = 26')

    runMigrations(db)

    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), SCHEMA_VERSION)
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('mission_interfaces')")
      .all()
      .map((row) => String(row.name))
    for (const column of [
      'provider_step_id',
      'consumer_step_id',
      'delivered_attempt_id',
      'delivered_at',
      'delivery_evidence',
      'verified_attempt_id',
      'verified_at',
    ]) {
      assert.ok(columns.includes(column), `mission_interfaces.${column} was added`)
    }
    const migrated = db
      .prepare('SELECT * FROM mission_interfaces WHERE id = ?')
      .get('IFACE-LEGACY') as Record<string, unknown>
    assert.equal(migrated.mission_id, 'MSN-V27')
    assert.equal(migrated.plan_id, 'PLAN-V27')
    assert.equal(migrated.from_project_code, 'ORDERS')
    assert.equal(migrated.to_project_code, 'PAY')
    assert.equal(migrated.topic, '订单接口契约')
    assert.equal(migrated.owner_project_code, 'ORDERS')
    assert.equal(migrated.contract_ref, 'contracts/orders.md')
    assert.equal(migrated.contract_content, content)
    assert.equal(migrated.contract_checksum, 'legacy-checksum')
    assert.equal(migrated.state, 'aligned')
    assert.equal(Number(migrated.version), 2)
    assert.equal(migrated.proposal, 'legacy proposal')
    assert.equal(migrated.delivery_evidence, '')
    for (const column of [
      'provider_step_id',
      'consumer_step_id',
      'delivered_attempt_id',
      'delivered_at',
      'verified_attempt_id',
      'verified_at',
    ]) {
      assert.equal(migrated[column], null, `mission_interfaces.${column} defaults to null`)
    }

    migrateWorkConversationsV27(db)
    migrateWorkConversationsV27(db)
    assert.deepEqual(
      {
        ...(db.prepare('SELECT * FROM mission_interfaces WHERE id = ?').get('IFACE-LEGACY') as Record<string, unknown>),
      },
      { ...migrated },
    )
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM mission_interfaces').get() as { count: number }).count),
      1,
    )
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_interfaces_mission'").get())
  } finally {
    db.close()
  }
})

function legacyTurns(context: TestContext) {
  const db = new RelayDatabase(':memory:')
  context.after(() => db.close())
  db.exec(`
    DROP TABLE run_finalization_jobs;
    PRAGMA user_version = 16;
    INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
      last_commit, last_activity, created_at, updated_at)
    VALUES ('repo', 'API', 'API', 'API', '/repo', 'main', '["PI"]', '/work', 'abc', '1', '1', '1');
  `)
  function add(id: string, kind: 'work' | 'answer' | 'analysis' | 'align') {
    const phase = kind === 'work' ? 'implementing' : kind === 'align' ? 'aligning' : 'analyzing'
    db.prepare(`INSERT INTO missions(id, code, name, name_en, status, phase, intent, owner,
      project_ids_json, analysis_json, created_at, updated_at)
      VALUES (?1, ?1, ?1, ?1, 'watching', ?2, ?3, 'user', '["repo"]',
        '{"state":"running","candidates":[{"projectCode":"API"}],"reports":[]}', '1', '1')`)
      .run({ '?1': id, '?2': phase, '?3': kind === 'answer' ? 'ask' : 'build' })
    db.prepare(`INSERT INTO mission_threads(id, mission_id, project_id, harness, state, created_at, updated_at)
      VALUES (?, ?, 'repo', 'PI', 'active', '1', '1')`).run(id, id)
    db.prepare(`INSERT INTO runs(id, mission_id, thread_id, project_id, task_id, task, task_en, prompt, harness,
      state, phase, phase_en, branch, worktree, started_at, ended_at, base_commit, created_at, updated_at,
      turn_kind, turn_index, turn_state, review_required, result_json)
      VALUES (?, ?, ?, 'repo', 'task', ?, '', '', 'PI', ?, '', '', 'main', '', '2', '3', 'abc', '2', '4',
        ?, 1, ?, ?, '{"summary":"result"}')`)
      .run(id, id, id, kind === 'align' ? 'Align plan v2' : kind, kind === 'work' ? 'waiting' : 'completed',
        kind, kind === 'work' ? 'review' : 'running', Number(kind === 'work'))
    if (kind === 'answer') {
      db.prepare(`INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, body, source_key, created_at)
        VALUES (?, ?, 'human', 'user', 'question', 'first', ?, '1')`).run(`question:${id}`, id, `${id}:ask-round`)
    }
    if (kind === 'align' || kind === 'work') {
      db.prepare(`INSERT INTO mission_plans(id, mission_id, version, state, created_at, updated_at)
        VALUES (?, ?, 2, ?, '1', '1')`).run(id, id, kind === 'align' ? 'aligning' : 'aligned')
      db.prepare('UPDATE missions SET plan_id = id WHERE id = ?').run(id)
      if (kind === 'align') {
        db.prepare(`INSERT INTO mission_plan_acks(plan_id, project_id, thread_id, created_at, updated_at)
          VALUES (?, 'repo', ?, '1', '1')`).run(id, id)
      } else {
        db.prepare(`INSERT INTO mission_steps(id, mission_id, plan_id, project_id, thread_id, title, state, run_id, created_at, updated_at)
          VALUES (?, ?, ?, 'repo', ?, 'task', 'running', ?, '1', '1')`).run(id, id, id, id, id)
        db.prepare('UPDATE runs SET step_id = id WHERE id = ?').run(id)
      }
    }
  }
  const migrate = () => {
    runMigrations(db)
    return db.prepare('SELECT run_id FROM run_finalization_jobs ORDER BY run_id').all().map(row => row.run_id)
  }
  return { db, add, migrate }
}

test('v17 does not reopen accepted, archived, canceled or superseded work', context => {
  const { db, add, migrate } = legacyTurns(context)
  for (const id of ['pending', 'passed', 'completed', 'canceled', 'handoff', 'reviewed', 'accepted', 'waived',
    'replaced', 'old-plan', 'closed', 'stopped']) add(id, 'work')
  db.exec(`
    UPDATE runs SET state = id WHERE id IN ('passed','completed','canceled');
    UPDATE runs SET handoff_artifact_id = 'artifact' WHERE id = 'handoff';
    UPDATE mission_threads SET state = 'review' WHERE id = 'reviewed';
    UPDATE mission_steps SET acceptance_state = id WHERE id IN ('accepted','waived');
    UPDATE mission_steps SET run_id = 'replacement' WHERE id = 'replaced';
    UPDATE mission_plans SET state = 'superseded' WHERE id = 'old-plan';
    UPDATE missions SET phase = 'completed' WHERE id = 'closed';
    UPDATE missions SET status = 'canceled' WHERE id = 'stopped';
  `)
  assert.deepEqual(migrate(), ['pending'])
})

test('v17 recovers unarchived lightweight turns only for current reports and plan acknowledgements', context => {
  const { db, add, migrate } = legacyTurns(context)
  for (const id of ['analysis', 'reported', 'saved', 'old-turn', 'other-repo', 'closed', 'settled']) add(id, 'analysis')
  for (const id of ['align', 'old-version', 'acknowledged', 'stopped']) add(id, 'align')
  db.exec(`
    UPDATE runs SET turn_state = 'queued', attempt = 2 WHERE id = 'analysis';
    UPDATE missions SET analysis_json = json_set(analysis_json, '$.reports',
      json('[{"projectCode":"API","state":"reported"}]')) WHERE id = 'reported';
    UPDATE runs SET analysis_json = '{"state":"reported"}' WHERE id = 'saved';
    UPDATE missions SET phase = 'implementing' WHERE id = 'old-turn';
    UPDATE missions SET analysis_json = replace(analysis_json, 'API', 'WEB') WHERE id = 'other-repo';
    UPDATE missions SET status = 'completed' WHERE id = 'closed';
    UPDATE runs SET turn_state = 'completed' WHERE id = 'settled';
    UPDATE runs SET task = 'Align plan v1' WHERE id = 'old-version';
    UPDATE mission_plan_acks SET state = 'accepted' WHERE plan_id = 'acknowledged';
    UPDATE missions SET phase = 'canceled' WHERE id = 'stopped';
  `)
  assert.deepEqual(migrate(), ['align', 'analysis'])
  assert.deepEqual({ ...db.prepare("SELECT * FROM run_finalization_jobs WHERE run_id = 'analysis'").get() }, {
    run_id: 'analysis', attempt: 2, state: 'pending', attempts: 0, last_error: null, next_retry_at: null,
    lease_until: null, started_at: '3', completed_at: null, updated_at: '3',
  })
})

test('v17 binds only an unambiguous pending first answer and preserves existing deliveries', context => {
  const { db, add, migrate } = legacyTurns(context)
  for (const id of ['first', 'bound', 'follow-up', 'different', 'delivered', 'resolved', 'no-round', 'canceled']) add(id, 'answer')
  db.exec(`
    INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, to_thread_id, body, created_at)
      VALUES ('later', 'first', 'human', 'user', 'question', 'first', 'follow-up', '4');
    UPDATE runs SET turn_index = 2 WHERE id IN ('follow-up','bound');
    UPDATE runs SET trigger_message_id = 'question:bound' WHERE id = 'bound';
    UPDATE runs SET trigger_message_id = 'other' WHERE id = 'different';
    INSERT INTO mission_messages(id, mission_id, thread_id, author_type, author_name, type, body, source_key, created_at)
      VALUES ('note', 'delivered', 'delivered', 'agent', 'PI', 'note', 'result', 'delivered:answer', '3');
    UPDATE mission_messages SET state = 'resolved' WHERE mission_id = 'resolved';
    UPDATE mission_messages SET source_key = NULL WHERE mission_id = 'no-round';
    UPDATE runs SET state = 'canceled' WHERE id = 'canceled';
  `)
  assert.deepEqual(migrate(), ['bound', 'first'])
  const bindings = db.prepare('SELECT id, trigger_message_id FROM runs WHERE trigger_message_id IS NOT NULL ORDER BY id')
  assert.deepEqual(bindings.all().map(row => [row.id, row.trigger_message_id]), [
    ['bound', 'question:bound'], ['different', 'other'], ['first', 'question:first'],
  ])
  db.exec(`UPDATE run_finalization_jobs SET state = 'completed', attempts = 1; PRAGMA user_version = 16;`)
  assert.deepEqual(migrate(), ['bound', 'first'])
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM run_finalization_jobs WHERE state = 'completed'").get()?.count, 2)
})
