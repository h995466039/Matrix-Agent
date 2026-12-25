import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { ApiError } from '../src/errors.js'
import { issueSessionControlToken } from '../src/studio/agent-token.js'
import { migrateStudioV31 } from '../src/studio/schema-v31.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const BASE = '/api/v1'
let keyCounter = 0

function key(prefix = 'ws'): string {
  keyCounter += 1
  return `${prefix}-${Date.now()}-${keyCounter}`
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function gitSucceeds(repo: string, args: string[]): boolean {
  try {
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function setup(t: TestContext, overrides: Record<string, unknown> = {}) {
  const root = makeTempDir('relay-workspace-fleet-')
  const instance = await createTestApp(root, overrides)
  t.after(async () => {
    await instance.close()
  })
  return {
    root,
    instance,
    app: instance.app,
    services: instance.services,
    db: instance.services.db,
  }
}

type TestApp = Awaited<ReturnType<typeof setup>>['app']
type TestDb = Awaited<ReturnType<typeof setup>>['db']

async function registerRepo(app: TestApp, root: string, code: string) {
  const repoPath = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: `${BASE}/projects`,
    payload: {
      code,
      name: `${code} Repo`,
      path: repoPath,
      allowedHarnesses: ['PI'],
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  const project = response.json().data.project as { id: string; code: string; name: string; path: string }
  return { ...project, path: repoPath }
}

async function postWorkspace(
  app: TestApp,
  payload: Record<string, unknown>,
  idemKey = key('ws-create'),
) {
  return app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

async function createWorkspace(
  app: TestApp,
  payload: Record<string, unknown>,
  idemKey = key('ws-create'),
) {
  const response = await postWorkspace(app, payload, idemKey)
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.workspace as any
}

async function getWorkspace(app: TestApp, workspaceId: string) {
  const response = await app.inject({
    method: 'GET',
    url: `${BASE}/studio/workspaces/${encodeURIComponent(workspaceId)}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  return response.json().data.workspace as any
}

async function postWorktree(
  app: TestApp,
  workspaceId: string,
  payload: Record<string, unknown>,
  idemKey = key('wt-create'),
) {
  return app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

function insertSession(
  db: TestDb,
  input: {
    id?: string
    spaceId?: string | null
    projectId?: string | null
    worktreePath?: string | null
    worktreeId?: string | null
    agentId?: string
    mode?: 'chat' | 'terminal'
    title?: string
    state?: string
    model?: string | null
    lastReadSeq?: number
    updatedAt?: string
  },
): string {
  const id = input.id ?? `AGS-${Math.random().toString(36).slice(2, 12)}`
  const now = input.updatedAt ?? new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_agent_sessions(
       id, space_id, project_id, worktree_path, worktree_id, agent_id, mode, title,
       state, model, last_read_seq, last_activity_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.spaceId ?? null,
    input.projectId ?? null,
    input.worktreePath ?? null,
    input.worktreeId ?? null,
    input.agentId ?? 'codex',
    input.mode ?? 'chat',
    input.title ?? '',
    input.state ?? 'idle',
    input.model ?? null,
    input.lastReadSeq ?? 0,
    now,
    now,
    now,
  )
  return id
}

function setSessionWorktree(
  db: TestDb,
  sessionId: string,
  worktree: { id: string; path: string },
  state?: string,
): void {
  if (state) {
    db.prepare(
      'UPDATE studio_agent_sessions SET worktree_id = ?, worktree_path = ?, state = ? WHERE id = ?',
    ).run(worktree.id, worktree.path, state, sessionId)
  } else {
    db.prepare(
      'UPDATE studio_agent_sessions SET worktree_id = ?, worktree_path = ? WHERE id = ?',
    ).run(worktree.id, worktree.path, sessionId)
  }
}

function insertSessionMessage(
  db: TestDb,
  sessionId: string,
  direction: 'in' | 'out',
  body: string,
  id = `MSG-${Math.random().toString(36).slice(2, 10)}`,
): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_agent_messages(
       id, session_id, client_request_id, direction, body, attachments_json, state,
       created_at, delivered_at, applied_at
     ) VALUES (?, ?, ?, ?, ?, '[]', 'delivered', ?, ?, ?)`,
  ).run(id, sessionId, `client-${id}`, direction, body, now, now, direction === 'out' ? now : null)
}

function insertCollabRun(
  db: TestDb,
  input: {
    id?: string
    spaceId: string
    title?: string
    state?: string
    coordinatorSessionId?: string | null
    updatedAt?: string
  },
): string {
  const id = input.id ?? `RUN-${Math.random().toString(36).slice(2, 10)}`
  const now = input.updatedAt ?? new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_collab_runs(
       id, space_id, title, goal, state, coordinator_session_id, created_by,
       policy_json, version, created_at, updated_at, closed_at
     ) VALUES (?, ?, ?, '', ?, ?, 'operator', '{}', 1, ?, ?, NULL)`,
  ).run(id, input.spaceId, input.title ?? 'Collab Run', input.state ?? 'active', input.coordinatorSessionId ?? null, now, now)
  return id
}

function insertCollabTask(
  db: TestDb,
  runId: string,
  stateValue: string,
  id = `CT-${Math.random().toString(36).slice(2, 10)}`,
): string {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_collab_tasks(
       id, run_id, title, description, state, priority, labels_json, created_by,
       sort_order, version, created_at, updated_at, completed_at
     ) VALUES (?, ?, 'Task', '', ?, 0, '[]', 'operator', 0, 1, ?, ?, NULL)`,
  ).run(id, runId, stateValue, now, now)
  return id
}

function insertCollabDispatch(
  db: TestDb,
  input: { id?: string; runId: string; workerSessionId?: string | null; state?: string; taskId?: string | null },
): string {
  const id = input.id ?? `DSP-${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_collab_dispatches(
       id, run_id, task_id, sender_session_id, recipient_session_id, worker_session_id,
       mode, prompt, state, fence_epoch, keep_open, created_at
     ) VALUES (?, ?, ?, NULL, ?, ?, 'session', '', ?, 0, 0, ?)`,
  ).run(id, input.runId, input.taskId ?? null, input.workerSessionId ?? null, input.workerSessionId ?? null, input.state ?? 'running', now)
  return id
}

function insertCollabMessage(
  db: TestDb,
  input: {
    id?: string
    runId: string
    fromKind?: 'operator' | 'session' | 'system'
    fromSessionId?: string | null
    toKind: 'session' | 'coordinator' | 'broadcast'
    toSessionId?: string | null
    kind: 'ask' | 'reply' | 'handoff' | 'escalate' | 'info' | 'result'
    body?: string
    state?: string
    readAt?: string | null
  },
): string {
  const id = input.id ?? `CMSG-${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_collab_messages(
       id, run_id, from_kind, from_session_id, to_kind, to_session_id, kind, body,
       refs_json, client_request_id, state, hops, created_at, read_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, 0, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.fromKind ?? 'operator',
    input.fromSessionId ?? null,
    input.toKind,
    input.toSessionId ?? null,
    input.kind,
    input.body ?? 'message',
    input.state ?? 'delivered',
    now,
    input.readAt ?? null,
  )
  return id
}

function insertBrowser(
  db: TestDb,
  input: {
    id?: string
    spaceId: string | null
    state?: string
    url?: string
    title?: string
    tabs?: unknown[]
    runtimeKind?: string
    updatedAt?: string
  },
): string {
  const id = input.id ?? `BRW-${Math.random().toString(36).slice(2, 10)}`
  const now = input.updatedAt ?? new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_browser_sessions(
       id, cid, state, url, title, tabs_json, active_tab_id, created_at, updated_at,
       closed_at, space_id, runtime_kind
     ) VALUES (?, 'CNV-TEST', ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
  ).run(
    id,
    input.state ?? 'open',
    input.url ?? 'https://example.test/',
    input.title ?? 'Browser',
    JSON.stringify(input.tabs ?? []),
    now,
    now,
    input.spaceId,
    input.runtimeKind ?? 'managed',
  )
  return id
}

function insertRuntime(db: TestDb, agentId: string, displayName: string): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_agent_runtimes(
       host_id, agent_id, display_name, source, executable_path, version, auth_state,
       capabilities_json, models_json, default_model, enabled, error_json, detected_at, updated_at
     ) VALUES ('local', ?, ?, 'builtin', NULL, '1.0.0', 'unknown', '{}', '[]', NULL, 1, NULL, ?, ?)
     ON CONFLICT(host_id, agent_id) DO UPDATE SET display_name = excluded.display_name`,
  ).run(agentId, displayName, now, now)
}

test('migration v31 is idempotent and backfills legacy worktrees', () => {
  const db = new RelayDatabase(':memory:')
  try {
    migrateStudioV31(db)
    migrateStudioV31(db)
    for (const table of [
      'studio_workspace_worktrees',
      'studio_agent_sessions',
      'studio_collab_runs',
      'studio_collab_tasks',
      'studio_collab_messages',
      'studio_events',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
        `${table} exists`,
      )
    }
    const columns = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      )
    assert.ok(columns('studio_spaces').includes('kind'))
    assert.ok(columns('studio_spaces').includes('metadata_json'))
    assert.ok(columns('studio_browser_sessions').includes('space_id'))
    assert.ok(columns('studio_browser_sessions').includes('runtime_kind'))

    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO studio_spaces(
         id, name, exchange_parent_dir, exchange_dir, version, archived_at,
         created_at, updated_at, kind, metadata_json
       ) VALUES ('SPC-MIG', 'Migrated', '/tmp/parent', '/tmp/exchange', 1, NULL, ?, ?, 'space', '{}')`,
    ).run(now, now)
    db.prepare(
      `INSERT INTO studio_space_worktrees(
         space_id, project_id, worktree_path, branch, base_commit, created_at
       ) VALUES ('SPC-MIG', 'PRJ-MIG', '/tmp/wt-mig', 'matrix/legacy', 'abc123', ?)`,
    ).run(now)

    migrateStudioV31(db)
    migrateStudioV31(db)
    const mirrored = db
      .prepare("SELECT * FROM studio_workspace_worktrees WHERE id = 'legacy:SPC-MIG:PRJ-MIG'")
      .get() as Record<string, any> | undefined
    assert.ok(mirrored)
    assert.equal(mirrored.kind, 'member')
    assert.equal(mirrored.path, '/tmp/wt-mig')
    assert.equal(mirrored.branch, 'matrix/legacy')
    assert.equal(mirrored.removed_at, null)
    const count = db
      .prepare(
        "SELECT COUNT(*) AS count FROM studio_workspace_worktrees WHERE id = 'legacy:SPC-MIG:PRJ-MIG'",
      )
      .get() as { count: number | bigint }
    assert.equal(Number(count.count), 1)
  } finally {
    db.close()
  }
})

test('creates a multi-repo workspace with main and linked worktrees, validates inputs and updates metadata', async (t) => {
  const h = await setup(t)
  const repoA = await registerRepo(h.app, h.root, 'API')
  const repoB = await registerRepo(h.app, h.root, 'WEB')

  const missingKey = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces`,
    payload: { name: 'No Key', repos: [{ projectId: repoA.id, worktree: 'main' }] },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const strict = await postWorkspace(h.app, {
    name: 'Strict',
    repos: [{ projectId: repoA.id, worktree: 'main' }],
    extra: true,
  })
  assert.equal(strict.statusCode, 400, strict.body)
  assert.equal(strict.json().error.code, 'VALIDATION_ERROR')

  const createKey = key('ws-multi')
  const payload = {
    name: '支付重构',
    repos: [
      { projectId: repoA.id, worktree: 'main' },
      { projectId: repoB.id, worktree: 'new' },
    ],
  }
  const workspace = await createWorkspace(h.app, payload, createKey)
  assert.equal(workspace.kind, 'workspace')
  assert.equal(workspace.name, '支付重构')
  assert.equal(workspace.version, 1)
  assert.equal(workspace.archivedAt, null)
  assert.deepEqual(workspace.metadata, {})
  assert.equal(workspace.repos.length, 2)
  assert.equal(workspace.repos[0].projectId, repoA.id)
  assert.equal(workspace.repos[0].projectCode, 'API')
  assert.ok(samePath(workspace.repos[0].path, repoA.path))
  assert.ok(samePath(workspace.repos[0].worktreePath, repoA.path))
  assert.equal(workspace.repos[0].kind, 'member')
  assert.equal(workspace.repos[1].projectId, repoB.id)
  assert.ok(!samePath(workspace.repos[1].worktreePath, repoB.path))
  assert.ok(fs.existsSync(path.join(workspace.repos[1].worktreePath, '.git')))
  assert.ok(workspace.repos[1].branch.startsWith('matrix/workspace/'), workspace.repos[1].branch)
  assert.equal(workspace.worktrees.length, 2)
  assert.ok(workspace.worktrees.every((entry: any) => entry.kind === 'member'))
  assert.ok(workspace.exchangeDir.startsWith(path.join(h.root, 'data', 'workspaces-exchange')))
  assert.ok(fs.statSync(workspace.exchangeDir).isDirectory())

  const spaceRow = h.db
    .prepare('SELECT kind, metadata_json FROM studio_spaces WHERE id = ?')
    .get(workspace.id) as { kind: string; metadata_json: string }
  assert.equal(spaceRow.kind, 'workspace')
  assert.equal(spaceRow.metadata_json, '{}')
  const members = h.db
    .prepare('SELECT project_id, tree_mode, target_json FROM studio_space_members WHERE space_id = ? ORDER BY rowid')
    .all(workspace.id) as Array<{ project_id: string; tree_mode: string; target_json: string }>
  assert.equal(members.length, 2)
  assert.equal(members[0]!.tree_mode, 'base')
  assert.equal(members[1]!.tree_mode, 'space')
  assert.deepEqual(JSON.parse(members[0]!.target_json), { kind: 'agent', id: 'workspace', version: 1 })

  const listed = await h.app.inject({ method: 'GET', url: `${BASE}/studio/workspaces` })
  assert.equal(listed.statusCode, 200, listed.body)
  assert.equal(listed.headers['cache-control'], 'no-store')
  const items = listed.json().data.items as any[]
  const summary = items.find((item) => item.id === workspace.id)
  assert.ok(summary)
  assert.equal(summary.memberCount, 2)
  assert.equal(summary.worktreeCount, 2)
  assert.equal(summary.activeSessionCount, 0)
  assert.equal(summary.browserCount, 0)
  assert.equal(summary.collabRunCount, 0)

  const detail = await getWorkspace(h.app, workspace.id)
  assert.equal(detail.id, workspace.id)
  assert.equal(detail.repos.length, 2)
  assert.equal(detail.members.length, 2)

  const replay = await postWorkspace(h.app, payload, createKey)
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.workspace.id, workspace.id)
  assert.equal(replay.json().data.workspace.exchangeDir, workspace.exchangeDir)

  const reused = await postWorkspace(
    h.app,
    { name: 'Different', repos: [{ projectId: repoA.id, worktree: 'main' }] },
    createKey,
  )
  assert.equal(reused.statusCode, 409, reused.body)
  assert.equal(reused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const patchResponse = await h.app.inject({
    method: 'PATCH',
    url: `${BASE}/studio/workspaces/${workspace.id}`,
    headers: { 'idempotency-key': key('patch') },
    payload: { expectedVersion: 1, name: '支付重构 v2', metadata: { team: 'payments' } },
  })
  assert.equal(patchResponse.statusCode, 200, patchResponse.body)
  const patched = patchResponse.json().data.workspace
  assert.equal(patched.name, '支付重构 v2')
  assert.equal(patched.version, 2)
  assert.equal(patched.metadata.team, 'payments')

  const stale = await h.app.inject({
    method: 'PATCH',
    url: `${BASE}/studio/workspaces/${workspace.id}`,
    headers: { 'idempotency-key': key('patch') },
    payload: { expectedVersion: 1, name: 'Stale' },
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  const legacyList = await h.app.inject({ method: 'GET', url: `${BASE}/studio/spaces` })
  assert.equal(legacyList.statusCode, 200, legacyList.body)
  assert.ok(!(legacyList.json().data.items as any[]).some((item) => item.id === workspace.id))
})

test('prepareSessionWorktree creates dedicated agent worktrees, reuses paths and rejects unsafe paths', async (t) => {
  const h = await setup(t)
  const repoA = await registerRepo(h.app, h.root, 'CORE')
  const workspace = await createWorkspace(h.app, {
    name: 'Agent Workspace',
    repos: [{ projectId: repoA.id, worktree: 'new' }],
  })
  const memberWorktree = workspace.worktrees.find((wt: any) => wt.kind === 'member')
  assert.ok(memberWorktree)

  const s1 = insertSession(h.db, {
    id: 'AGS-ONE',
    spaceId: workspace.id,
    projectId: repoA.id,
    state: 'idle',
    title: 'Agent One',
  })
  const s2 = insertSession(h.db, {
    id: 'AGS-TWO',
    spaceId: workspace.id,
    projectId: repoA.id,
    state: 'idle',
    title: 'Agent Two',
  })
  const service = h.services.studioWorkspaces
  const first = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    projectId: repoA.id,
    sessionId: s1,
    dedicatedWorktree: true,
    title: 'Agent One',
  })
  assert.equal(first.created, true)
  assert.equal(first.projectId, repoA.id)
  assert.ok(first.worktreeId)
  assert.ok(first.branch && first.branch.startsWith('matrix/agent/'), first.branch)
  assert.ok(first.worktreePath && fs.existsSync(path.join(first.worktreePath, '.git')))
  assert.ok(!samePath(first.worktreePath!, repoA.path))
  assert.ok(!samePath(first.worktreePath!, memberWorktree.path))

  const row1 = h.db
    .prepare('SELECT * FROM studio_workspace_worktrees WHERE id = ?')
    .get(first.worktreeId) as Record<string, any>
  assert.equal(row1.kind, 'agent')
  assert.equal(row1.owner_session_id, s1)
  assert.equal(row1.display_name, 'Agent One')

  const second = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    projectId: repoA.id,
    sessionId: s2,
    dedicatedWorktree: true,
    title: 'Agent Two',
  })
  assert.equal(second.created, true)
  assert.notEqual(second.worktreeId, first.worktreeId)
  assert.ok(!samePath(second.worktreePath!, first.worktreePath!))
  assert.notEqual(second.branch, first.branch)
  assert.ok(fs.existsSync(path.join(second.worktreePath!, '.git')))

  const reused = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    projectId: repoA.id,
    sessionId: s1,
    worktreePath: first.worktreePath,
  })
  assert.equal(reused.created, false)
  assert.equal(reused.worktreeId, first.worktreeId)
  assert.equal(reused.branch, first.branch)
  assert.ok(samePath(reused.worktreePath!, first.worktreePath!))

  const defaultMember = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    projectId: repoA.id,
    sessionId: s1,
  })
  assert.equal(defaultMember.created, false)
  assert.equal(defaultMember.worktreeId, memberWorktree.id)
  assert.ok(samePath(defaultMember.worktreePath!, memberWorktree.path))

  const inferred = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    sessionId: s1,
    worktreeMode: 'new',
    title: 'Inferred Project',
  })
  assert.equal(inferred.created, true)
  assert.equal(inferred.projectId, repoA.id)

  const missingRow = await service.prepareSessionWorktree({
    spaceId: workspace.id,
    projectId: repoA.id,
    sessionId: 'AGS-LATE-ROW',
    dedicatedWorktree: true,
  })
  assert.equal(missingRow.created, true)
  // The session row FK keeps worktree creation safe until the row exists; once
  // it is inserted, detail/fleet reconciliation restores the owner link.
  const lateSession = insertSession(h.db, {
    id: 'AGS-LATE-ROW',
    spaceId: workspace.id,
    projectId: repoA.id,
    state: 'idle',
  })
  assert.equal(lateSession, 'AGS-LATE-ROW')
  h.db
    .prepare('UPDATE studio_agent_sessions SET worktree_id = ? WHERE id = ?')
    .run(missingRow.worktreeId, 'AGS-LATE-ROW')
  await getWorkspace(h.app, workspace.id)
  const reconciled = h.db
    .prepare('SELECT owner_session_id FROM studio_workspace_worktrees WHERE id = ?')
    .get(missingRow.worktreeId) as { owner_session_id: string | null }
  assert.equal(reconciled.owner_session_id, 'AGS-LATE-ROW')

  const outside = path.join(h.root, 'outside-dir')
  fs.mkdirSync(outside, { recursive: true })
  await assert.rejects(
    () =>
      service.prepareSessionWorktree({
        spaceId: workspace.id,
        projectId: repoA.id,
        sessionId: s1,
        worktreePath: outside,
      }),
    (error: unknown) =>
      error instanceof ApiError && error.statusCode === 403 && error.code === 'PATH_NOT_ALLOWED',
  )

  const badOwner = await postWorktree(h.app, workspace.id, {
    projectId: repoA.id,
    kind: 'agent',
    ownerSessionId: 'AGS-DOES-NOT-EXIST',
  })
  assert.equal(badOwner.statusCode, 404, badOwner.body)
  assert.equal(badOwner.json().error.code, 'RESOURCE_NOT_FOUND')

  const detail = await getWorkspace(h.app, workspace.id)
  const agentWorktrees = detail.worktrees.filter((wt: any) => wt.kind === 'agent')
  assert.ok(agentWorktrees.length >= 4)
})

test('worktree deletion refuses active sessions, dirty trees and main worktrees, and force removes dirty trees', async (t) => {
  const h = await setup(t)
  const repo = await registerRepo(h.app, h.root, 'SAFE')
  const workspace = await createWorkspace(h.app, {
    name: 'Delete Safety',
    repos: [{ projectId: repo.id, worktree: 'main' }],
  })
  const mainWorktree = workspace.worktrees.find((wt: any) => wt.kind === 'member')
  assert.ok(mainWorktree)

  const sessionId = insertSession(h.db, {
    id: 'AGS-ACTIVE',
    spaceId: workspace.id,
    projectId: repo.id,
    state: 'running',
  })
  const createdResponse = await postWorktree(h.app, workspace.id, {
    projectId: repo.id,
    kind: 'agent',
    ownerSessionId: sessionId,
    displayName: 'Safe Agent',
  })
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data.worktree
  assert.equal(created.kind, 'agent')
  assert.ok(fs.existsSync(path.join(created.path, '.git')))
  setSessionWorktree(h.db, sessionId, created)

  const activeRefusal = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/worktrees/${created.id}`,
    headers: { 'idempotency-key': key('del') },
  })
  assert.equal(activeRefusal.statusCode, 409, activeRefusal.body)
  assert.equal(activeRefusal.json().error.code, 'RESOURCE_IN_USE')
  assert.ok(fs.existsSync(created.path))

  h.db.prepare("UPDATE studio_agent_sessions SET state = 'exited' WHERE id = ?").run(sessionId)
  fs.writeFileSync(path.join(created.path, 'dirty.txt'), 'uncommitted\n', 'utf8')

  const dirtyRefusal = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/worktrees/${created.id}`,
    headers: { 'idempotency-key': key('del') },
  })
  assert.equal(dirtyRefusal.statusCode, 409, dirtyRefusal.body)
  assert.equal(dirtyRefusal.json().error.code, 'RESOURCE_IN_USE')
  assert.ok(fs.existsSync(created.path))

  const forced = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/worktrees/${created.id}?force=1`,
    headers: { 'idempotency-key': key('del') },
  })
  assert.equal(forced.statusCode, 200, forced.body)
  assert.equal(forced.json().data.removed, true)
  assert.ok(forced.json().data.worktree.removedAt)
  assert.ok(!fs.existsSync(created.path))
  const removedRow = h.db
    .prepare('SELECT removed_at FROM studio_workspace_worktrees WHERE id = ?')
    .get(created.id) as { removed_at: string | null }
  assert.ok(removedRow.removed_at)
  // Forced removal of a dirty tree keeps the branch so work is not lost.
  assert.ok(gitSucceeds(repo.path, ['show-ref', '--verify', '--quiet', `refs/heads/${created.branch}`]))

  const cleanResponse = await postWorktree(h.app, workspace.id, {
    projectId: repo.id,
    kind: 'agent',
    displayName: 'Clean Agent',
  })
  assert.equal(cleanResponse.statusCode, 201, cleanResponse.body)
  const cleanWorktree = cleanResponse.json().data.worktree
  const cleanDelete = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/worktrees/${cleanWorktree.id}`,
    headers: { 'idempotency-key': key('del') },
  })
  assert.equal(cleanDelete.statusCode, 200, cleanDelete.body)
  assert.ok(!fs.existsSync(cleanWorktree.path))
  assert.ok(
    !gitSucceeds(repo.path, ['show-ref', '--verify', '--quiet', `refs/heads/${cleanWorktree.branch}`]),
  )

  const mainRefusal = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/worktrees/${mainWorktree.id}`,
    headers: { 'idempotency-key': key('del') },
  })
  assert.equal(mainRefusal.statusCode, 409, mainRefusal.body)
  assert.equal(mainRefusal.json().error.code, 'RESOURCE_IN_USE')
  assert.ok(fs.existsSync(repo.path))
})

test('removes members with keep/remove actions and archives without deleting worktrees', async (t) => {
  const h = await setup(t)
  const repoA = await registerRepo(h.app, h.root, 'ALPHA')
  const repoB = await registerRepo(h.app, h.root, 'BETA')
  const repoC = await registerRepo(h.app, h.root, 'GAMMA')
  const workspace = await createWorkspace(h.app, {
    name: 'Members',
    repos: [
      { projectId: repoA.id, worktree: 'new' },
      { projectId: repoB.id, worktree: 'main' },
    ],
  })
  const alphaWorktree = workspace.worktrees.find(
    (wt: any) => wt.projectId === repoA.id && wt.kind === 'member',
  )
  assert.ok(alphaWorktree)

  let current = await getWorkspace(h.app, workspace.id)
  const removeAlpha = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/members/${repoA.id}?worktreeAction=remove&expectedVersion=${current.version}`,
    headers: { 'idempotency-key': key('rm-member') },
  })
  assert.equal(removeAlpha.statusCode, 200, removeAlpha.body)
  current = removeAlpha.json().data.workspace
  assert.equal(current.repos.length, 1)
  assert.equal(current.repos[0].projectId, repoB.id)
  assert.ok(!fs.existsSync(alphaWorktree.path))
  const alphaRow = h.db
    .prepare('SELECT removed_at FROM studio_workspace_worktrees WHERE id = ?')
    .get(alphaWorktree.id) as { removed_at: string | null }
  assert.ok(alphaRow.removed_at)

  const addC = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${workspace.id}/members`,
    headers: { 'idempotency-key': key('add-member') },
    payload: { projectId: repoC.id, worktree: 'new' },
  })
  assert.equal(addC.statusCode, 200, addC.body)
  current = addC.json().data.workspace
  assert.equal(current.repos.length, 2)
  const gammaWorktree = current.worktrees.find(
    (wt: any) => wt.projectId === repoC.id && wt.kind === 'member',
  )
  assert.ok(gammaWorktree)
  assert.ok(fs.existsSync(gammaWorktree.path))

  const removeCKeep = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/members/${repoC.id}?worktreeAction=keep`,
    headers: { 'idempotency-key': key('rm-member') },
  })
  assert.equal(removeCKeep.statusCode, 200, removeCKeep.body)
  current = removeCKeep.json().data.workspace
  assert.equal(current.repos.length, 1)
  assert.ok(fs.existsSync(gammaWorktree.path))
  const gammaRow = h.db
    .prepare('SELECT removed_at FROM studio_workspace_worktrees WHERE id = ?')
    .get(gammaWorktree.id) as { removed_at: string | null }
  assert.ok(gammaRow.removed_at)

  const removeBMain = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/workspaces/${workspace.id}/members/${repoB.id}?worktreeAction=remove`,
    headers: { 'idempotency-key': key('rm-member') },
  })
  assert.equal(removeBMain.statusCode, 200, removeBMain.body)
  current = removeBMain.json().data.workspace
  assert.equal(current.repos.length, 0)
  assert.ok(fs.existsSync(repoB.path))

  // Archive a fresh workspace and confirm worktrees are retained.
  const archiveWorkspace = await createWorkspace(h.app, {
    name: 'To Archive',
    repos: [{ projectId: repoC.id, worktree: 'new' }],
  })
  const archiveWorktree = archiveWorkspace.worktrees[0]
  assert.ok(fs.existsSync(archiveWorktree.path))
  const archiveResponse = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${archiveWorkspace.id}/archive`,
    headers: { 'idempotency-key': key('archive') },
    payload: { expectedVersion: archiveWorkspace.version },
  })
  assert.equal(archiveResponse.statusCode, 200, archiveResponse.body)
  const archived = archiveResponse.json().data.workspace
  assert.ok(archived.archivedAt)
  assert.ok(fs.existsSync(archiveWorktree.path))
  const archivedRow = h.db
    .prepare('SELECT removed_at FROM studio_workspace_worktrees WHERE id = ?')
    .get(archiveWorktree.id) as { removed_at: string | null }
  assert.equal(archivedRow.removed_at, null)

  const listDefault = await h.app.inject({ method: 'GET', url: `${BASE}/studio/workspaces` })
  assert.ok(!(listDefault.json().data.items as any[]).some((item) => item.id === archiveWorkspace.id))
  const listAll = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/workspaces?includeArchived=1`,
  })
  assert.ok((listAll.json().data.items as any[]).some((item) => item.id === archiveWorkspace.id))

  const mutateArchived = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${archiveWorkspace.id}/members`,
    headers: { 'idempotency-key': key('add-member') },
    payload: { projectId: repoA.id, worktree: 'new' },
  })
  assert.equal(mutateArchived.statusCode, 409, mutateArchived.body)
})

test('cleanup preview and cleanup respect active sessions, dirty trees and member worktrees', async (t) => {
  const h = await setup(t)
  const repo = await registerRepo(h.app, h.root, 'CLEAN')
  const workspace = await createWorkspace(h.app, {
    name: 'Cleanup',
    repos: [{ projectId: repo.id, worktree: 'new' }],
  })
  const memberWorktree = workspace.worktrees.find((wt: any) => wt.kind === 'member')

  async function makeAgentWorktree(sessionId: string, state: string, title: string) {
    insertSession(h.db, {
      id: sessionId,
      spaceId: workspace.id,
      projectId: repo.id,
      state,
      title,
    })
    const response = await postWorktree(h.app, workspace.id, {
      projectId: repo.id,
      kind: 'agent',
      ownerSessionId: sessionId,
      displayName: title,
    })
    assert.equal(response.statusCode, 201, response.body)
    const worktree = response.json().data.worktree
    setSessionWorktree(h.db, sessionId, worktree)
    return worktree
  }

  const ended = await makeAgentWorktree('AGS-ENDED', 'exited', 'Ended')
  const active = await makeAgentWorktree('AGS-IDLE', 'idle', 'Still Active')
  const dirty = await makeAgentWorktree('AGS-FAILED', 'failed', 'Dirty Failed')
  fs.writeFileSync(path.join(dirty.path, 'wip.txt'), 'dirty\n', 'utf8')
  const orphanResponse = await postWorktree(h.app, workspace.id, {
    projectId: repo.id,
    kind: 'agent',
    displayName: 'Orphan',
  })
  assert.equal(orphanResponse.statusCode, 201, orphanResponse.body)
  const orphan = orphanResponse.json().data.worktree

  const previewResponse = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${workspace.id}/cleanup/preview`,
    headers: { 'idempotency-key': key('preview') },
  })
  assert.equal(previewResponse.statusCode, 200, previewResponse.body)
  const preview = previewResponse.json().data.items as any[]
  const byId = new Map(preview.map((item) => [item.worktreeId, item]))
  assert.equal(byId.get(ended.id)?.removable, true)
  assert.equal(byId.get(ended.id)?.reason, 'session_ended')
  assert.equal(byId.get(active.id)?.removable, false)
  assert.equal(byId.get(active.id)?.reason, 'active_session')
  assert.equal(byId.get(dirty.id)?.removable, false)
  assert.equal(byId.get(dirty.id)?.reason, 'dirty')
  assert.equal(byId.get(dirty.id)?.dirty, true)
  assert.equal(byId.get(orphan.id)?.removable, true)
  assert.equal(byId.get(orphan.id)?.reason, 'no_owner_session')
  assert.equal(byId.get(memberWorktree.id)?.removable, false)
  assert.equal(byId.get(memberWorktree.id)?.reason, 'member_worktree')

  const cleanupResponse = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${workspace.id}/cleanup`,
    headers: { 'idempotency-key': key('cleanup') },
    payload: {},
  })
  assert.equal(cleanupResponse.statusCode, 200, cleanupResponse.body)
  const cleanup = cleanupResponse.json().data
  const cleanedIds = cleanup.cleaned.map((entry: any) => entry.worktreeId)
  assert.ok(cleanedIds.includes(ended.id))
  assert.ok(cleanedIds.includes(orphan.id))
  assert.ok(!fs.existsSync(ended.path))
  assert.ok(!fs.existsSync(orphan.path))
  assert.ok(fs.existsSync(active.path))
  assert.ok(fs.existsSync(dirty.path))

  const skippedActive = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${workspace.id}/cleanup`,
    headers: { 'idempotency-key': key('cleanup') },
    payload: { worktreeIds: [active.id, memberWorktree.id] },
  })
  assert.equal(skippedActive.statusCode, 200, skippedActive.body)
  const skipped = skippedActive.json().data.skipped as any[]
  assert.equal(skipped.find((entry) => entry.worktreeId === active.id)?.reason, 'active_session')
  assert.equal(
    skipped.find((entry) => entry.worktreeId === memberWorktree.id)?.reason,
    'member_worktree',
  )
  assert.equal(skippedActive.json().data.cleaned.length, 0)

  const forcedDirty = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces/${workspace.id}/cleanup`,
    headers: { 'idempotency-key': key('cleanup') },
    payload: { worktreeIds: [dirty.id], force: true },
  })
  assert.equal(forcedDirty.statusCode, 200, forcedDirty.body)
  assert.deepEqual(
    forcedDirty.json().data.cleaned.map((entry: any) => entry.worktreeId),
    [dirty.id],
  )
  assert.ok(!fs.existsSync(dirty.path))
  assert.ok(fs.existsSync(active.path))
})

test('fleet aggregates workspace repos, agents, browsers and runs with filters, stale fallback, redaction and attention', async (t) => {
  const h = await setup(t)
  const repoA = await registerRepo(h.app, h.root, 'FLEET')
  const repoB = await registerRepo(h.app, h.root, 'OLD')
  const workspace = await createWorkspace(h.app, {
    name: 'Fleet Workspace',
    repos: [{ projectId: repoA.id, worktree: 'new' }],
  })
  insertRuntime(h.db, 'codex', 'Codex')

  const s1 = insertSession(h.db, {
    id: 'AGS-RUN',
    spaceId: workspace.id,
    projectId: repoA.id,
    agentId: 'codex',
    mode: 'chat',
    title: '修复支付回调',
    state: 'running',
    model: 'gpt-6-astra',
  })
  const s2 = insertSession(h.db, {
    id: 'AGS-IDLE-ASK',
    spaceId: workspace.id,
    projectId: repoA.id,
    agentId: 'claude',
    mode: 'chat',
    title: '等待确认',
    state: 'idle',
  })
  const s3 = insertSession(h.db, {
    id: 'AGS-IDLE-DISPATCH',
    spaceId: workspace.id,
    projectId: repoA.id,
    agentId: 'claude',
    mode: 'terminal',
    title: '工作中',
    state: 'idle',
  })
  const s4 = insertSession(h.db, {
    id: 'AGS-FAILED',
    spaceId: workspace.id,
    projectId: repoA.id,
    agentId: 'claude',
    mode: 'chat',
    title: '失败会话',
    state: 'failed',
  })

  const s1WorktreeResponse = await postWorktree(h.app, workspace.id, {
    projectId: repoA.id,
    kind: 'agent',
    ownerSessionId: s1,
    displayName: 'Agent Run',
  })
  assert.equal(s1WorktreeResponse.statusCode, 201, s1WorktreeResponse.body)
  const s1Worktree = s1WorktreeResponse.json().data.worktree
  setSessionWorktree(h.db, s1, s1Worktree)
  fs.writeFileSync(path.join(s1Worktree.path, 'agent.txt'), 'agent change\n', 'utf8')
  git(s1Worktree.path, ['add', 'agent.txt'])
  git(s1Worktree.path, ['commit', '-m', 'agent: add change'])
  fs.writeFileSync(path.join(repoA.path, 'main.txt'), 'main change\n', 'utf8')
  git(repoA.path, ['add', 'main.txt'])
  git(repoA.path, ['commit', '-m', 'main: advance'])
  fs.writeFileSync(path.join(s1Worktree.path, 'untracked.txt'), 'dirty\n', 'utf8')

  insertSessionMessage(
    h.db,
    s1,
    'in',
    `检查回调重试逻辑 token=supersecret123456 ${'长文本'.repeat(80)}`,
  )
  insertSessionMessage(
    h.db,
    s1,
    'out',
    `已定位到重试计数判断 Authorization: Bearer abcdefghijklmnopqrstuvwxyz ${'y'.repeat(300)}`,
  )

  const runId = insertCollabRun(h.db, {
    id: 'RUN-FLEET',
    spaceId: workspace.id,
    title: '多仓联调',
    state: 'active',
    coordinatorSessionId: s2,
  })
  insertCollabTask(h.db, runId, 'todo', 'CT-OPEN-1')
  insertCollabTask(h.db, runId, 'in_progress', 'CT-OPEN-2')
  insertCollabTask(h.db, runId, 'done', 'CT-DONE')
  insertCollabDispatch(h.db, { runId, workerSessionId: s3, state: 'running' })
  h.db
    .prepare(
      `INSERT INTO studio_collab_participants(run_id, session_id, role, joined_at, left_at)
       VALUES (?, ?, 'worker', ?, NULL), (?, ?, 'coordinator', ?, NULL)`,
    )
    .run(runId, s3, new Date().toISOString(), runId, s2, new Date().toISOString())
  insertCollabMessage(h.db, {
    runId,
    toKind: 'session',
    toSessionId: s2,
    kind: 'ask',
    body: '需要确认重试上限',
  })
  const browserId = insertBrowser(h.db, {
    id: 'BRW-FLEET',
    spaceId: workspace.id,
    title: 'Stripe Dashboard',
    url: 'https://dashboard.stripe.test/',
    tabs: [{ id: 'tab-1' }, { id: 'tab-2' }],
    runtimeKind: 'managed',
  })

  const brokenPath = path.join(h.root, 'not-a-git-worktree')
  fs.mkdirSync(brokenPath, { recursive: true })
  const now = new Date().toISOString()
  h.db
    .prepare(
      `INSERT INTO studio_workspace_worktrees(
         id, space_id, project_id, path, branch, base_commit, kind, owner_session_id,
         parent_worktree_id, display_name, labels_json, comment, created_at, removed_at
       ) VALUES ('WT-STALE', ?, ?, ?, 'broken-branch', NULL, 'agent', NULL, NULL, NULL, '[]', '', ?, NULL)`,
    )
    .run(workspace.id, repoA.id, brokenPath, now)

  const response = await h.app.inject({ method: 'GET', url: `${BASE}/studio/fleet` })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  const fleet = response.json().data
  assert.ok(fleet.generatedAt)
  assert.equal(fleet.workspaces.length, 1)
  const ws = fleet.workspaces[0]
  assert.equal(ws.id, workspace.id)
  assert.equal(ws.kind, 'workspace')
  assert.equal(ws.name, 'Fleet Workspace')

  const agents = ws.agents as any[]
  const bySession = new Map(agents.map((agent) => [agent.sessionId, agent]))
  const agent1 = bySession.get(s1)
  assert.ok(agent1)
  assert.equal(agent1.agentName, 'Codex')
  assert.equal(agent1.agentId, 'codex')
  assert.equal(agent1.state, 'running')
  assert.equal(agent1.mode, 'chat')
  assert.equal(agent1.model, 'gpt-6-astra')
  assert.equal(agent1.worktreePath, s1Worktree.path)
  assert.ok(agent1.lastUserMessage.length <= 200)
  assert.ok(agent1.lastAssistantMessage.length <= 200)
  assert.ok(agent1.lastUserMessage.includes('[redacted]'))
  assert.ok(!agent1.lastUserMessage.includes('supersecret123456'))
  assert.ok(!agent1.lastAssistantMessage.includes('abcdefghijklmnopqrstuvwxyz'))
  assert.equal(agent1.needsAttention, false)
  assert.equal(agent1.unread, false)
  assert.ok(agent1.updatedAt)

  const agent2 = bySession.get(s2)
  assert.ok(agent2)
  assert.equal(agent2.agentName, 'claude')
  assert.equal(agent2.unread, true)
  assert.equal(agent2.needsAttention, true)

  const agent3 = bySession.get(s3)
  assert.ok(agent3)
  assert.equal(agent3.state, 'idle')
  assert.equal(agent3.needsAttention, false)

  const agent4 = bySession.get(s4)
  assert.ok(agent4)
  assert.equal(agent4.state, 'failed')
  assert.equal(agent4.needsAttention, true)

  const s1Repo = (ws.repos as any[]).find((entry) => entry.worktreePath === s1Worktree.path)
  assert.ok(s1Repo)
  assert.equal(s1Repo.projectId, repoA.id)
  assert.equal(s1Repo.code, 'FLEET')
  assert.equal(s1Repo.worktreeId, s1Worktree.id)
  assert.ok(samePath(s1Repo.path, repoA.path))
  assert.equal(s1Repo.branch, s1Worktree.branch)
  assert.equal(s1Repo.baseRef, 'main')
  assert.equal(s1Repo.dirty, true)
  assert.equal(s1Repo.ahead, 1)
  assert.equal(s1Repo.behind, 1)
  assert.deepEqual(s1Repo.ports, [])
  assert.ok(s1Repo.activeSessionIds.includes(s1))
  assert.equal(s1Repo.stale, undefined)

  const staleRepo = (ws.repos as any[]).find((entry) => entry.worktreePath === brokenPath)
  assert.ok(staleRepo)
  assert.equal(staleRepo.stale, true)
  assert.equal(staleRepo.dirty, null)
  assert.equal(staleRepo.ahead, null)
  assert.equal(staleRepo.behind, null)

  assert.deepEqual(ws.browsers, [
    {
      browserId,
      title: 'Stripe Dashboard',
      url: 'https://dashboard.stripe.test/',
      state: 'open',
      tabCount: 2,
      runtime: 'managed',
    },
  ])
  assert.deepEqual(ws.collabRuns, [
    {
      runId,
      title: '多仓联调',
      state: 'active',
      openTasks: 2,
      activeWorkers: 1,
    },
  ])
  assert.equal(fleet.totals.workspaces, 1)
  assert.equal(fleet.totals.activeAgents, 3)
  assert.equal(fleet.totals.runningAgents, 1)
  assert.equal(fleet.totals.openRuns, 1)

  // Filters.
  const codexOnly = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?agentId=codex`,
  })
  assert.equal(codexOnly.statusCode, 200, codexOnly.body)
  assert.equal(codexOnly.json().data.workspaces.length, 1)
  assert.deepEqual(
    codexOnly.json().data.workspaces[0].agents.map((agent: any) => agent.sessionId),
    [s1],
  )

  const failedOnly = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?state=failed`,
  })
  assert.equal(failedOnly.statusCode, 200, failedOnly.body)
  assert.deepEqual(
    failedOnly.json().data.workspaces[0].agents.map((agent: any) => agent.sessionId),
    [s4],
  )

  const attentionOnly = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?needsAttention=1`,
  })
  assert.equal(attentionOnly.statusCode, 200, attentionOnly.body)
  const attentionIds = attentionOnly
    .json()
    .data.workspaces[0].agents.map((agent: any) => agent.sessionId)
    .sort()
  assert.deepEqual(attentionIds, [s2, s4].sort())

  const invalidSince = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?since=galaxy`,
  })
  assert.equal(invalidSince.statusCode, 400, invalidSince.body)
  assert.equal(invalidSince.json().error.code, 'VALIDATION_ERROR')

  // Second, older workspace for project/since/archive/limit filters.
  const oldWorkspace = await createWorkspace(h.app, {
    name: 'Old Workspace',
    repos: [{ projectId: repoB.id, worktree: 'main' }],
  })
  h.db
    .prepare("UPDATE studio_spaces SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
    .run(oldWorkspace.id)

  const projectFilter = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?projectId=${encodeURIComponent(repoA.id)}`,
  })
  assert.equal(projectFilter.statusCode, 200, projectFilter.body)
  assert.deepEqual(
    projectFilter.json().data.workspaces.map((entry: any) => entry.id),
    [workspace.id],
  )

  const sinceFilter = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?since=30m`,
  })
  assert.equal(sinceFilter.statusCode, 200, sinceFilter.body)
  assert.ok(
    !(sinceFilter.json().data.workspaces as any[]).some((entry) => entry.id === oldWorkspace.id),
  )
  assert.ok(
    (sinceFilter.json().data.workspaces as any[]).some((entry) => entry.id === workspace.id),
  )

  h.db
    .prepare('UPDATE studio_spaces SET archived_at = ? WHERE id = ?')
    .run(new Date().toISOString(), oldWorkspace.id)
  const archivedDefault = await h.app.inject({ method: 'GET', url: `${BASE}/studio/fleet` })
  assert.ok(
    !(archivedDefault.json().data.workspaces as any[]).some((entry) => entry.id === oldWorkspace.id),
  )
  const archivedIncluded = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet?includeArchived=1`,
  })
  assert.ok(
    (archivedIncluded.json().data.workspaces as any[]).some((entry) => entry.id === oldWorkspace.id),
  )
  const limited = await h.app.inject({ method: 'GET', url: `${BASE}/studio/fleet?limit=1` })
  assert.equal(limited.statusCode, 200, limited.body)
  assert.equal(limited.json().data.workspaces.length, 1)
})

test('legacy worktrees sync into the new table, old spaces list hides workspaces and upgrade works', async (t) => {
  const h = await setup(t)
  const repo = await registerRepo(h.app, h.root, 'LEGACY')
  const target = { kind: 'agent', id: 'ag-qh', version: 1 }

  const createLegacy = async (name: string, exchangeParentDir: string, idemKey = key('space')) => {
    const response = await h.app.inject({
      method: 'POST',
      url: `${BASE}/studio/spaces`,
      headers: { 'idempotency-key': idemKey },
      payload: {
        name,
        exchangeParentDir,
        members: [{ projectId: repo.id, target, treeMode: 'space' }],
      },
    })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().data.item as any
  }

  const space1 = await createLegacy('Legacy Space 1', path.join(h.root, 'exchange-1'))
  const legacyWorktree = h.db
    .prepare('SELECT * FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?')
    .get(space1.id, repo.id) as Record<string, any> | undefined
  assert.ok(legacyWorktree)
  const mirrored = h.db
    .prepare('SELECT * FROM studio_workspace_worktrees WHERE id = ?')
    .get(`legacy:${space1.id}:${repo.id}`) as Record<string, any> | undefined
  assert.ok(mirrored)
  assert.equal(mirrored.kind, 'member')
  assert.equal(mirrored.path, legacyWorktree.worktree_path)
  assert.equal(mirrored.branch, legacyWorktree.branch)
  assert.equal(mirrored.removed_at, null)

  const oldList = await h.app.inject({ method: 'GET', url: `${BASE}/studio/spaces` })
  assert.ok((oldList.json().data.items as any[]).some((item) => item.id === space1.id))
  const newList = await h.app.inject({ method: 'GET', url: `${BASE}/studio/workspaces` })
  const listed = (newList.json().data.items as any[]).find((item) => item.id === space1.id)
  assert.ok(listed)
  assert.equal(listed.kind, 'space')

  const upgrade = await h.app.inject({
    method: 'PATCH',
    url: `${BASE}/studio/workspaces/${space1.id}`,
    headers: { 'idempotency-key': key('upgrade') },
    payload: { expectedVersion: 1, kind: 'workspace', name: 'Upgraded Legacy' },
  })
  assert.equal(upgrade.statusCode, 200, upgrade.body)
  const upgraded = upgrade.json().data.workspace
  assert.equal(upgraded.kind, 'workspace')
  assert.equal(upgraded.name, 'Upgraded Legacy')
  assert.equal(upgraded.worktrees.length, 1)
  assert.equal(upgraded.worktrees[0].path, legacyWorktree.worktree_path)

  const oldListAfterUpgrade = await h.app.inject({ method: 'GET', url: `${BASE}/studio/spaces` })
  assert.ok(
    !(oldListAfterUpgrade.json().data.items as any[]).some((item) => item.id === space1.id),
  )

  // Legacy stale cleanup mirrors removal into studio_workspace_worktrees.
  const space2 = await createLegacy('Legacy Space 2', path.join(h.root, 'exchange-2'))
  const wt2 = h.db
    .prepare('SELECT * FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?')
    .get(space2.id, repo.id) as Record<string, any> | undefined
  assert.ok(wt2)
  const patch = await h.app.inject({
    method: 'PATCH',
    url: `${BASE}/studio/spaces/${space2.id}`,
    headers: { 'idempotency-key': key('space-patch') },
    payload: {
      expectedVersion: 1,
      members: [{ projectId: repo.id, target, treeMode: 'base' }],
    },
  })
  assert.equal(patch.statusCode, 200, patch.body)
  const remaining = h.db
    .prepare('SELECT COUNT(*) AS count FROM studio_space_worktrees WHERE space_id = ?')
    .get(space2.id) as { count: number | bigint }
  assert.equal(Number(remaining.count), 0)
  const removedMirror = h.db
    .prepare('SELECT removed_at FROM studio_workspace_worktrees WHERE id = ?')
    .get(`legacy:${space2.id}:${repo.id}`) as { removed_at: string | null } | undefined
  assert.ok(removedMirror)
  assert.ok(removedMirror.removed_at)
})

test('workspace and fleet routes are operator-only and reject session control tokens', async (t) => {
  const h = await setup(t, { authToken: 'operator-secret-token' })
  insertSession(h.db, {
    id: 'AGS-TOKEN',
    agentId: 'codex',
    mode: 'chat',
    state: 'idle',
  })
  const { rawToken } = issueSessionControlToken(h.db, { sessionId: 'AGS-TOKEN' })

  const noAuth = await h.app.inject({ method: 'GET', url: `${BASE}/studio/fleet` })
  assert.equal(noAuth.statusCode, 401, noAuth.body)

  const sessionToken = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet`,
    headers: { authorization: `Bearer ${rawToken}` },
  })
  assert.equal(sessionToken.statusCode, 403, sessionToken.body)

  const sessionPost = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces`,
    headers: { authorization: `Bearer ${rawToken}`, 'idempotency-key': key('ws') },
    payload: { name: 'Denied', repos: [] },
  })
  assert.equal(sessionPost.statusCode, 403, sessionPost.body)

  const operatorHeaders = { authorization: 'Bearer operator-secret-token' }
  const operatorFleet = await h.app.inject({
    method: 'GET',
    url: `${BASE}/studio/fleet`,
    headers: operatorHeaders,
  })
  assert.equal(operatorFleet.statusCode, 200, operatorFleet.body)
  assert.equal(operatorFleet.headers['cache-control'], 'no-store')

  const operatorMissingIdem = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/workspaces`,
    headers: operatorHeaders,
    payload: { name: 'No Key', repos: [{ projectId: 'PRJ-X', worktree: 'main' }] },
  })
  assert.equal(operatorMissingIdem.statusCode, 400, operatorMissingIdem.body)
  assert.equal(operatorMissingIdem.json().error.code, 'VALIDATION_ERROR')
})
