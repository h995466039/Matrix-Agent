import assert from 'node:assert/strict'
import { StatementSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { ArtifactService } from '../src/artifact-service.js'
import { ConfigService } from '../src/config-service.js'
import { RelayDatabase } from '../src/db.js'
import { loadEnvironment } from '../src/env.js'
import { EventBus } from '../src/events.js'
import { WorktreeManager } from '../src/git.js'
import { RunReader } from '../src/runs/reader.js'
import { makeTempDir } from './helper.js'

function fixture(context: TestContext) {
  const db = new RelayDatabase(':memory:')
  context.after(() => db.close())
  const env = loadEnvironment({
    env: {}, dataDir: makeTempDir('relay-reader-'),
    commandOverrides: { PI: process.execPath, DSH: process.execPath, OPENCODE: process.execPath },
  })
  const config = new ConfigService(db, env)
  config.initialize()
  config.get()
  const events = new EventBus(db)
  const workspace = new WorktreeManager(env.worktreesRoot, env.allowedWorktreeRoots)
  const reader = new RunReader(db, config, events, workspace, new ArtifactService(db, events, env), new Map(), new Map())
  db.exec(`
    INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
      last_commit, last_activity, created_at, updated_at)
      VALUES ('api', 'API', '接口', 'API', '', '', '[]', '', '', '', '', '');
    INSERT INTO missions(id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at)
      VALUES ('orders', 'ORD', '订单', 'Orders', 'completed', '', '', '["api"]', '');
    WITH RECURSIVE sample(number) AS (SELECT 0 UNION ALL SELECT number + 1 FROM sample WHERE number < 123)
    INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness, state,
      phase, phase_en, branch, worktree, started_at, base_commit, created_at, updated_at, attempt,
      evidence_json, result_json)
      SELECT printf('run-%03d', number), 'orders', 'api', 'task', printf('Task %03d', number), '', 'prompt', 'PI',
        CASE WHEN number = 4 THEN 'failed' ELSE 'passed' END, '', '', '', '', '', '',
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:05Z', 2,
        '{"testsPassed":1,"artifacts":[{"id":"obsolete"}]}',
        '{"summary":"result","rawLogs":["log"],"crossReview":{"reviewer":"PI","state":"pending",
          "note":"","noteEn":"","updatedAt":"2026-01-01T00:00:05Z"}}' FROM sample;
    INSERT INTO run_steps(run_id, step_index, id, label, label_en, state, duration)
      SELECT id, 1, id || '-check', '', '', 'active', '' FROM runs UNION ALL
      SELECT id, 0, id || '-work', '', '', 'done', '' FROM runs;
    INSERT INTO artifacts(id, run_id, mission_id, project_code, harness, name, kind, size_bytes,
      checksum_sha256, storage_path, created_at, attempt)
      SELECT runs.id || suffix, runs.id, mission_id, 'API', harness, suffix, 'log', 10, suffix, '', '2026-01-01', revision
      FROM runs CROSS JOIN (SELECT '-old' AS suffix, 1 AS revision UNION ALL SELECT '-unknown', NULL
        UNION ALL SELECT '-first', 2 UNION ALL SELECT '-also', 2) WHERE runs.id <> 'run-005';
    INSERT INTO run_events(id, run_id, time, kind, text, text_en)
      SELECT runs.id || suffix, runs.id, '', 'signal', suffix, suffix FROM runs
      CROSS JOIN (SELECT '-start' AS suffix UNION ALL SELECT '-work' UNION ALL SELECT '-end');
    INSERT INTO run_finalization_jobs(
      run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
      started_at, completed_at, updated_at
    ) VALUES (
      'run-001', 2, 'retrying', 2, 'summary store unavailable',
      '2026-01-01T00:01:00.000Z', NULL, '2026-01-01', NULL, '2026-01-01T00:00:30.000Z'
    );
  `)
  return reader
}

function countReads(context: TestContext) {
  const single = context.mock.method(StatementSync.prototype, 'get')
  const many = context.mock.method(StatementSync.prototype, 'all')
  return () => single.mock.callCount() + many.mock.callCount()
}

test('120 run summaries use bounded SQL and preserve step order and current-attempt evidence', (context) => {
  const reader = fixture(context)
  const reads = countReads(context)
  const page = reader.listRuns({ sort: 'task', dir: 'asc', limit: 120, offset: 3, detail: false })
  assert.equal(page.total, 124)
  assert.equal(page.items.length, 120)
  assert.equal(page.items[0]?.id, 'run-003')
  assert.equal(page.items.at(-1)?.id, 'run-122')
  context.diagnostic(`120 summaries: ${reads()} SQLite reads`)
  assert.ok(reads() <= 4)
  for (const item of page.items) {
    assert.deepEqual(item, reader.getRunView(item.id, { detail: false }))
    assert.equal(item.prompt, '')
    assert.deepEqual(item.events, [])
    assert.deepEqual(item.result.rawLogs, [])
    assert.equal(item.result.summary, 'result')
    assert.equal(item.evidence.testsPassed, 1)
    assert.deepEqual(item.steps.map((step) => step.id), [`${item.id}-work`, `${item.id}-check`])
    assert.equal(item.steps[1]?.state, item.id === 'run-004' ? 'failed' : 'done')
    assert.deepEqual(item.evidence.artifacts.map((artifact) => artifact.id),
      item.id === 'run-005' ? [] : [`${item.id}-first`, `${item.id}-also`])
  }
  const retrying = reader.getRunView('run-001', { detail: false })
  assert.deepEqual(retrying.finalization, {
    state: 'retrying',
    attempts: 2,
    lastError: 'summary store unavailable',
    nextRetryAt: '2026-01-01T00:01:00.000Z',
    startedAt: '2026-01-01',
    updatedAt: '2026-01-01T00:00:30.000Z',
  })
})

test('detail pages limit recent events per run in chronological order and keep filtered totals', (context) => {
  const reader = fixture(context)
  const reads = countReads(context)
  const filters = { missionId: 'orders', projectId: 'api', state: 'passed' as const, q: 'TASK 00', sort: 'task' }
  const page = reader.listRuns({ ...filters, limit: 3, eventLimit: 2 })
  assert.equal(page.total, 9)
  assert.deepEqual(page.items.map((item) => item.id), ['run-009', 'run-008', 'run-007'])
  assert.ok(reads() <= 5)
  for (const item of page.items) {
    assert.deepEqual(item.events.map((event) => event.id), [`${item.id}-work`, `${item.id}-end`])
    assert.deepEqual(item.result.rawLogs, ['log'])
    assert.equal(item.prompt, 'prompt')
  }
  const full = reader.listRuns(filters)
  assert.deepEqual(full.items[0]?.events, reader.getRunEvents('run-009'))
  assert.deepEqual(reader.listRuns({ ...filters, offset: 9 }), { total: 9, items: [] })
})
