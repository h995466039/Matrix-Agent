import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { RelayDatabase } from '../src/db.js'
import { runMigrations, SCHEMA_VERSION } from '../src/migrations.js'
import { migrateStudioV31 } from '../src/studio/schema-v31.js'
import { StudioEventStore } from '../src/studio/events.js'
import { capabilities } from '../src/studio/catalog.js'
import { makeTempDir } from './helper.js'

function freshDb(filename = ':memory:'): RelayDatabase {
  return new RelayDatabase(filename)
}

test('v31 migration creates all collaboration tables and is idempotent', () => {
  const root = makeTempDir('relay-v31-')
  const db = freshDb(path.join(root, 'relay.db'))
  try {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 33)
    const meta = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }
    assert.equal(meta.value, String(SCHEMA_VERSION))

    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const table of [
      'studio_agent_runtimes',
      'studio_agent_custom_adapters',
      'studio_agent_profiles',
      'studio_agent_sessions',
      'studio_agent_session_events',
      'studio_agent_messages',
      'studio_agent_session_tokens',
      'studio_workspace_worktrees',
      'studio_collab_runs',
      'studio_collab_participants',
      'studio_collab_tasks',
      'studio_collab_dispatches',
      'studio_collab_messages',
      'studio_collab_gates',
      'studio_system_one_collab',
      'studio_events',
      'studio_browser_profiles',
      'studio_browser_annotations',
      'studio_browser_downloads',
    ]) {
      assert.ok(tables.has(table), `missing table ${table}`)
    }
    const spaceColumns = new Set(
      (db.prepare('PRAGMA table_info(studio_spaces)').all() as Array<{ name: string }>).map((row) => row.name),
    )
    assert.ok(spaceColumns.has('kind'))
    assert.ok(spaceColumns.has('metadata_json'))
    const browserColumns = new Set(
      (db.prepare('PRAGMA table_info(studio_browser_sessions)').all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const column of ['space_id', 'project_id', 'worktree_path', 'owner_session_id', 'runtime_kind', 'runtime_version', 'profile_id']) {
      assert.ok(browserColumns.has(column), `missing browser column ${column}`)
    }

    // Idempotent re-run and legacy space worktree backfill.
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO studio_spaces(id, name, exchange_parent_dir, exchange_dir, version, archived_at, created_at, updated_at)
       VALUES ('SPC-LEGACY', 'legacy', '/tmp/p', '/tmp/p/ex', 1, NULL, ?, ?)`,
    ).run(now, now)
    db.prepare(
      `INSERT INTO studio_space_worktrees(space_id, project_id, worktree_path, branch, base_commit, created_at)
       VALUES ('SPC-LEGACY', 'PRJ-1', '/tmp/wt', 'matrix/space/x', 'abc', ?)`,
    ).run(now)
    migrateStudioV31(db)
    migrateStudioV31(db)
    const legacy = db
      .prepare("SELECT * FROM studio_workspace_worktrees WHERE id = 'legacy:SPC-LEGACY:PRJ-1'")
      .get() as Record<string, unknown>
    assert.equal(legacy.space_id, 'SPC-LEGACY')
    assert.equal(legacy.kind, 'member')
    assert.equal(legacy.path, '/tmp/wt')
    // runMigrations is a no-op at current version.
    runMigrations(db)
  } finally {
    db.close()
  }
})

test('studio_events store filters scopes and flags resync beyond replay cap', () => {
  const db = freshDb()
  try {
    const store = new StudioEventStore(db)
    const first = store.emit('studio.agent.session', { state: 'running' }, { sessionId: 'AGS-1', workspaceId: 'SPC-1' })
    assert.ok(first.id > 0)
    store.emit('studio.collab.message', { body: 'hello' }, { runId: 'RUN-1', workspaceId: 'SPC-1' })
    store.emit('studio.agent.message', { text: 'other' }, { sessionId: 'AGS-2' })
    assert.equal(store.list({ sessionId: 'AGS-1' }).items.length, 1)
    assert.equal(store.list({ runId: 'RUN-1' }).items.length, 1)
    assert.equal(store.list({ workspaceId: 'SPC-1' }).items.length, 2)
    assert.equal(store.list({ types: ['studio.collab.message'] }).items.length, 1)
    assert.equal(store.list({ after: first.id }).items.length, 2)

    // Secret-looking keys are scrubbed.
    const scrubbed = store.emit('studio.collab.message', { body: 'x', token: 'secret', nested: { password: 'p', ok: 1 } })
    assert.equal('token' in scrubbed.payload, false)
    assert.equal('password' in (scrubbed.payload.nested as Record<string, unknown>), false)

    for (let index = 0; index < 501; index += 1) {
      store.emit('studio.fleet.updated', { index }, { workspaceId: 'SPC-2' })
    }
    const resync = store.list({ after: first.id, workspaceId: 'SPC-2' })
    assert.equal(resync.resyncRequired, true)
    assert.equal(resync.items.length, 500)
  } finally {
    db.close()
  }
})

test('capabilities expose the new v31 feature flags', () => {
  const db = freshDb()
  try {
    const caps = capabilities(db)
    assert.equal(caps.features.agentCatalog, true)
    assert.equal(caps.features.agentSessions, true)
    assert.equal(caps.features.fleet, true)
    assert.equal(caps.features.workspaces, true)
    assert.equal(caps.features.collab, true)
    assert.equal(caps.features.chromiumBrowser, true)
    assert.equal(caps.features.browserSnapshots, true)
    assert.equal(caps.features.pluginToolchain, false)
  } finally {
    db.close()
  }
})
