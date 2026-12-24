import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { sha256 } from '../src/util.js'
import { ensureStudioToolSchema } from '../src/studio/tools.js'
import { StudioLockService } from '../src/studio/locks.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function realIndexDigest(repo: string, projectId: string): string {
  const output = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: repo,
    encoding: 'utf8',
  })
  return sha256(`index:${projectId}${output}`)
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return {
    repo,
    project: response.json().data.project as { id: string; code: string },
  }
}

async function setup(context: TestContext) {
  const root = makeTempDir('relay-studio-tools-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const events: Array<{ type: string; payload: any }> = []
  const unsubscribe = services.events.subscribe((event) => {
    events.push({ type: event.type, payload: event.payload })
  })
  context.after(unsubscribe)

  const { repo, project } = await registerRepo(app, root, 'ORDERS')
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: {},
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversation = created.json().data.conversation as { id: string; revision: number }
  const attached = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/projects`,
    headers: { 'idempotency-key': key('attach') },
    payload: {
      expectedConversationRevision: conversation.revision,
      projectIds: [project.id],
      purpose: 'Dock tool tests',
    },
  })
  assert.equal(attached.statusCode, 200, attached.body)

  return {
    root,
    repo,
    app,
    services,
    events,
    project,
    conversationId: conversation.id,
    scope: { conversationId: conversation.id, projectId: project.id },
  }
}

async function write(
  app: TestApp,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload: unknown,
  idempotencyKey: string = key('k'),
) {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': idempotencyKey },
    payload: payload === undefined ? undefined : (payload as any),
  })
}

async function read(app: TestApp, url: string) {
  return app.inject({ method: 'GET', url })
}

function scopeQuery(scope: Record<string, unknown>): string {
  return encodeURIComponent(JSON.stringify(scope))
}

test('studio-tools schema tables exist and are idempotent', async context => {
  const env = await setup(context)
  ensureStudioToolSchema(env.services.db)
  ensureStudioToolSchema(env.services.db)
  const tables = (
    env.services.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>
  ).map((row) => row.name)
  for (const table of [
    'studio_project_actions',
    'studio_ssh_hosts',
    'studio_ssh_connections',
    'studio_ssh_forwards',
    'studio_terminals',
    'studio_browsers',
    'studio_tool_excerpts',
  ]) {
    assert.ok(tables.includes(table), `missing table ${table}`)
  }
})

test('project-actions: real changes/read, unavailable test/preview/edit/undo, validation, conflicts and receipts', async context => {
  const env = await setup(context)
  const { app, services, repo, project, conversationId, scope, events } = env
  const base = `/api/v1/studio/conversations/${conversationId}/project-actions`
  const actor = { kind: 'agent', id: 'ag-qh', version: 1 }
  const expectedHead = 'a'.repeat(40)

  // Validation and scope checks stay intact even for unavailable actions.
  const traversal = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'edit',
    expectedHead,
    path: '../escape.json',
    change: { key: 'ordersTitle', value: 'x' },
  })
  assert.equal(traversal.statusCode, 400, traversal.body)
  assert.equal(traversal.json().error.code, 'VALIDATION_ERROR')

  const absolute = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
    path: '/etc/passwd',
  })
  assert.equal(absolute.statusCode, 400, absolute.body)

  const backslash = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
    path: 'src\\store.config.ts',
  })
  assert.equal(backslash.statusCode, 400, backslash.body)

  const missingValue = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'edit',
    expectedHead,
    path: 'src/store.config.ts',
    change: { key: 'ordersTitle' },
  })
  assert.equal(missingValue.statusCode, 400, missingValue.body)

  const missingEditPath = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'edit',
    expectedHead,
    change: { key: 'ordersTitle', value: 'x' },
  })
  assert.equal(missingEditPath.statusCode, 400, missingEditPath.body)

  const readMissing = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
  })
  assert.equal(readMissing.statusCode, 400, readMissing.body)

  // No controlled executor exists for test/preview/edit/undo: refuse clearly.
  const unavailableCases: Array<Record<string, unknown>> = [
    {
      scope,
      actor,
      action: 'edit',
      expectedHead,
      path: 'src/store.config.ts',
      change: { key: 'ordersTitle', value: '订单中心' },
    },
    {
      scope,
      actor,
      action: 'undo',
      expectedHead,
      path: 'src/store.config.ts',
      change: { key: 'ordersTitle' },
    },
    { scope, actor, action: 'test', expectedHead, checkId: 'unit' },
    { scope, actor, action: 'preview', expectedHead },
  ]
  for (const payload of unavailableCases) {
    const refused = await write(app, 'POST', base, payload)
    assert.equal(refused.statusCode, 409, refused.body)
    assert.equal(refused.json().error.code, 'ACTION_NOT_AVAILABLE')
    assert.match(refused.json().error.message, /受控|工程任务/)
    assert.ok(!refused.body.includes('simulated'))
    assert.ok(!refused.body.includes('applied'))
  }
  const refusedRows = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_project_actions WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(refusedRows.count), 0)

  // Legacy pending previews cannot be confirmed into fake applied successes.
  const pendingId = 'ACT-PENDING1'
  const pendingHash = sha256('pending-patch')
  const pendingDigest = sha256('pending-index')
  const pendingNow = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_project_actions(
        id, cid, actor_json, action, state, scope_json, path, expected_head, head_after,
        patch_hash, index_digest, diff, change_json, revision, authorization_id, result_json,
        created_at, updated_at, confirmed_at
      ) VALUES (?, ?, ?, 'edit', 'pending', ?, 'README.md', ?, NULL, ?, ?, '{}', ?, 1, NULL, NULL, ?, ?, NULL)`,
    )
    .run(
      pendingId,
      conversationId,
      JSON.stringify(actor),
      JSON.stringify(scope),
      expectedHead,
      pendingHash,
      pendingDigest,
      JSON.stringify({ key: 'ordersTitle', value: 'x' }),
      pendingNow,
      pendingNow,
    )
  const confirmUrl = `${base}/${pendingId}/confirm`
  const staleRevision = await write(app, 'POST', confirmUrl, {
    revision: 9,
    patchHash: pendingHash,
    indexDigest: pendingDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'VERSION_CONFLICT')
  const wrongHash = await write(app, 'POST', confirmUrl, {
    revision: 1,
    patchHash: '0'.repeat(64),
    indexDigest: pendingDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(wrongHash.statusCode, 409, wrongHash.body)
  assert.equal(wrongHash.json().error.code, 'VERSION_CONFLICT')
  const refusedConfirm = await write(app, 'POST', confirmUrl, {
    revision: 1,
    patchHash: pendingHash,
    indexDigest: pendingDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(refusedConfirm.statusCode, 409, refusedConfirm.body)
  assert.equal(refusedConfirm.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(refusedConfirm.json().error.message, /受控|工程任务/)
  const pendingAfter = services.db
    .prepare('SELECT state, revision, result_json FROM studio_project_actions WHERE id = ?')
    .get(pendingId) as { state: string; revision: number; result_json: string | null }
  assert.equal(pendingAfter.state, 'pending')
  assert.equal(Number(pendingAfter.revision), 1)
  assert.equal(pendingAfter.result_json, null)
  services.db.prepare('DELETE FROM studio_project_actions WHERE id = ?').run(pendingId)

  // Real read-only Git changes come from the temp repository.
  fs.appendFileSync(path.join(repo, 'README.md'), '\nUpdated line\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'hello notes\n', 'utf8')
  const changes = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'changes',
    expectedHead,
  })
  assert.equal(changes.statusCode, 200, changes.body)
  const changesData = changes.json().data
  assert.equal(changesData.state, 'completed')
  assert.match(changesData.toolId, /^TLS-/)
  assert.equal(changesData.result.kind, 'changes')
  assert.equal(changesData.result.branch, 'main')
  assert.match(changesData.result.head, /^[0-9a-f]{40}$/)
  assert.equal(changesData.result.clean, false)
  assert.equal(changesData.result.dirty, true)
  const changedReadme = changesData.result.files.find((file: any) => file.path === 'README.md')
  const changedNotes = changesData.result.files.find((file: any) => file.path === 'notes.txt')
  assert.equal(changedReadme?.status, 'modified')
  assert.equal(changedNotes?.status, 'untracked')
  assert.ok(changesData.result.diff.includes('Updated line'))
  assert.equal(changesData.result.indexDigest, realIndexDigest(repo, project.id))

  // Real file reads come from the project tree, bounded and missing-safe.
  const readKey = key('read')
  const readBody = {
    scope,
    actor,
    action: 'read',
    expectedHead,
    path: 'README.md',
  }
  const readAction = await write(app, 'POST', base, readBody, readKey)
  assert.equal(readAction.statusCode, 200, readAction.body)
  const readData = readAction.json().data
  assert.equal(readData.state, 'completed')
  assert.match(readData.toolId, /^TLS-/)
  assert.equal(readData.result.kind, 'read')
  assert.equal(readData.result.path, 'README.md')
  assert.ok(readData.result.content.includes('Sample Repo'))
  assert.ok(readData.result.content.includes('Updated line'))
  const replayRead = await write(app, 'POST', base, readBody, readKey)
  assert.equal(replayRead.statusCode, 200, replayRead.body)
  assert.equal(replayRead.json().data.actionId, readData.actionId)

  const readAbsent = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
    path: 'missing.txt',
  })
  assert.equal(readAbsent.statusCode, 200, readAbsent.body)
  assert.equal(readAbsent.json().data.result.kind, 'read')
  assert.equal(readAbsent.json().data.result.content, null)

  // Scope/actor/idempotency protocol checks.
  const staleActor = await write(app, 'POST', base, {
    scope,
    actor: { kind: 'agent', id: 'ag-qh', version: 99 },
    action: 'changes',
    expectedHead,
  })
  assert.equal(staleActor.statusCode, 409, staleActor.body)
  assert.equal(staleActor.json().error.code, 'TARGET_CHANGED')

  const mismatchedScope = await write(app, 'POST', base, {
    scope: { ...scope, conversationId: 'CNV-OTHER' },
    actor,
    action: 'changes',
    expectedHead,
  })
  assert.equal(mismatchedScope.statusCode, 400, mismatchedScope.body)

  const pay = await registerRepo(app, env.root, 'PAY')
  const foreignScope = await write(app, 'POST', base, {
    scope: { conversationId, projectId: pay.project.id },
    actor,
    action: 'changes',
    expectedHead,
  })
  assert.equal(foreignScope.statusCode, 422, foreignScope.body)
  assert.equal(foreignScope.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const noKey = await app.inject({
    method: 'POST',
    url: base,
    payload: { scope, actor, action: 'changes', expectedHead },
  })
  assert.equal(noKey.statusCode, 400, noKey.body)

  const fetched = await read(app, `${base}/${changesData.actionId}`)
  assert.equal(fetched.statusCode, 200, fetched.body)
  assert.equal(fetched.json().data.actionId, changesData.actionId)
  assert.equal(fetched.json().data.state, 'completed')
  assert.equal(fetched.json().data.result.kind, 'changes')
  assert.equal(fetched.json().data.indexDigest, realIndexDigest(repo, project.id))
  const fetchedRead = await read(app, `${base}/${readData.actionId}`)
  assert.equal(fetchedRead.statusCode, 200, fetchedRead.body)
  assert.equal(fetchedRead.json().data.indexDigest, realIndexDigest(repo, project.id))

  const recentItems = services.db
    .prepare(
      "SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'project_action'",
    )
    .get(conversationId) as { count: number }
  assert.equal(Number(recentItems.count), 3)

  const toolEvents = events.filter((event) => event.type === 'studio.tool.updated')
  assert.equal(toolEvents.length, 3)
  for (const event of toolEvents) {
    assert.deepEqual(Object.keys(event.payload).sort(), ['conversationId', 'revision', 'state', 'toolId'])
    assert.equal(event.payload.conversationId, conversationId)
  }
  assert.ok(events.some((event) => event.type === 'item.updated'))
})

test('terminals refuse fake echo; tool-excerpts stay real and redacted', async context => {
  const env = await setup(context)
  const { app, services, conversationId, scope, events } = env
  const base = `/api/v1/studio/conversations/${conversationId}/terminals`

  const created = await write(app, 'POST', base, {
    scope,
    shell: 'bash',
    cols: 100,
    rows: 30,
  })
  assert.equal(created.statusCode, 409, created.body)
  assert.equal(created.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(created.json().error.message, /受控|工程任务/)
  assert.ok(!created.body.includes('running'))
  const terminalRows = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_terminals WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(terminalRows.count), 0)

  const missingHost = await write(app, 'POST', base, {
    scope,
    hostId: 'HOST-nope',
  })
  assert.equal(missingHost.statusCode, 404, missingHost.body)

  const badAfter = await read(app, `${base}/TRM-missing?after=-1`)
  assert.equal(badAfter.statusCode, 400, badAfter.body)
  const missing = await read(app, `${base}/TRM-missing?after=0`)
  assert.equal(missing.statusCode, 404, missing.body)

  // Legacy terminal rows cannot accept inputs or fabricate output either.
  const legacyId = 'TRM-LEGACY1'
  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_terminals(
        id, cid, scope_json, shell, host_id, state, seq, cols, rows, buffer, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, 'bash', NULL, 'running', 0, 80, 24, '', ?, ?, NULL)`,
    )
    .run(legacyId, conversationId, JSON.stringify(scope), now, now)
  const initial = await read(app, `${base}/${legacyId}?after=0`)
  assert.equal(initial.statusCode, 200, initial.body)
  assert.equal(initial.json().data.output, '')
  assert.equal(initial.json().data.seq, 0)

  const inputBody = { seq: 0, action: 'input', data: 'npm test\n' }
  const input = await write(app, 'POST', `${base}/${legacyId}/actions`, inputBody)
  assert.equal(input.statusCode, 409, input.body)
  assert.equal(input.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(input.json().error.message, /受控|工程任务/)
  assert.ok(!input.body.includes('running'))

  const afterInput = await read(app, `${base}/${legacyId}?after=0`)
  assert.equal(afterInput.json().data.output, '')
  assert.equal(afterInput.json().data.seq, 0)

  const staleSeq = await write(app, 'POST', `${base}/${legacyId}/actions`, {
    seq: 9,
    action: 'input',
    data: 'ls\n',
  })
  assert.equal(staleSeq.statusCode, 409, staleSeq.body)
  assert.equal(staleSeq.json().error.code, 'VERSION_CONFLICT')

  const missingData = await write(app, 'POST', `${base}/${legacyId}/actions`, {
    seq: 0,
    action: 'input',
  })
  assert.equal(missingData.statusCode, 400, missingData.body)

  const resizeEmpty = await write(app, 'POST', `${base}/${legacyId}/actions`, {
    seq: 0,
    action: 'resize',
  })
  assert.equal(resizeEmpty.statusCode, 400, resizeEmpty.body)

  const terminalEvents = events.filter(
    (event) => event.type === 'studio.tool.updated' && String(event.payload.toolId).startsWith('TRM-'),
  )
  assert.equal(terminalEvents.length, 0)

  // Other conversation cannot read this terminal.
  const other = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create2') },
    payload: {},
  })
  const otherId = other.json().data.conversation.id as string
  const foreign = await read(app, `/api/v1/studio/conversations/${otherId}/terminals/${legacyId}`)
  assert.equal(foreign.statusCode, 404, foreign.body)

  // Tool excerpts live under the conversation.
  const excerptBase = `/api/v1/studio/conversations/${conversationId}/tool-excerpts`
  const withText = await write(app, 'POST', excerptBase, {
    scope,
    toolId: legacyId,
    revision: 0,
    selection: { kind: 'terminal', startLine: 1, endLine: 2, text: 'npm test\nBearer abc123' },
  })
  assert.equal(withText.statusCode, 200, withText.body)
  const excerpt = withText.json().data
  assert.match(excerpt.excerptId, /^EX-/)
  assert.equal(excerpt.revision, 1)
  assert.ok(excerpt.preview.includes('npm test'))
  assert.ok(!excerpt.preview.includes('abc123'))
  assert.ok(excerpt.preview.includes('[redacted]'))

  const withComment = await write(app, 'POST', excerptBase, {
    scope,
    toolId: 'git',
    revision: 0,
    selection: { path: 'src/store.config.ts', line: 12, side: 'new', comment: '请确认这个默认值' },
  })
  assert.equal(withComment.statusCode, 200, withComment.body)
  assert.ok(withComment.json().data.preview.includes('src/store.config.ts:12'))
  assert.ok(withComment.json().data.preview.includes('请确认这个默认值'))

  const fallback = await write(app, 'POST', excerptBase, {
    scope,
    toolId: 'git',
    revision: 0,
    selection: {},
  })
  assert.equal(fallback.statusCode, 200, fallback.body)
  assert.equal(fallback.json().data.preview, 'git selection')

  const negative = await write(app, 'POST', excerptBase, {
    scope,
    toolId: 'git',
    revision: -1,
    selection: {},
  })
  assert.equal(negative.statusCode, 400, negative.body)
  const noSelection = await write(app, 'POST', excerptBase, {
    scope,
    toolId: 'git',
    revision: 1,
  })
  assert.equal(noSelection.statusCode, 400, noSelection.body)
})

test('SSH hosts: real config CRUD; test/connect/forward refuse fake fingerprint, latency and forwarding', async context => {
  const env = await setup(context)
  const { app, services, conversationId, scope } = env
  const hostsBase = '/api/v1/studio/ssh-hosts'

  const emptyList = await read(app, hostsBase)
  assert.equal(emptyList.statusCode, 200, emptyList.body)
  assert.deepEqual(emptyList.json().data.items, [])

  const created = await write(app, 'POST', hostsBase, {
    name: 'prod',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'key',
    credentialRef: 'cred:prod-secret',
    dir: '/srv/app',
    jump: { hostId: 'HOST-bastion', port: 2222 },
  })
  assert.equal(created.statusCode, 201, created.body)
  const host = created.json().data
  assert.match(host.hostId, /^HOST-/)
  assert.equal(host.version, 1)
  assert.equal(host.port, 22)
  assert.equal(host.credentialConfigured, true)
  assert.equal(host.credentialRef, 'configured')
  assert.equal(host.fingerprint, null)
  assert.deepEqual(host.jump, { hostId: 'HOST-bastion', port: 2222 })
  assert.ok(!JSON.stringify(host).includes('cred:prod-secret'))

  const jumpConflict = await write(app, 'POST', hostsBase, {
    name: 'proxy',
    address: '10.0.0.11',
    user: 'deploy',
    auth: 'agent',
    jump: { hostId: 'HOST-bastion', proxyCommand: 'nc %h %p' },
  })
  assert.equal(jumpConflict.statusCode, 400, jumpConflict.body)

  const duplicateEndpoint = await write(app, 'POST', hostsBase, {
    name: 'prod-copy',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'agent',
  })
  assert.equal(duplicateEndpoint.statusCode, 409, duplicateEndpoint.body)
  assert.equal(duplicateEndpoint.json().error.code, 'RESOURCE_IN_USE')

  const duplicateName = await write(app, 'POST', hostsBase, {
    name: 'PROD',
    address: '10.0.0.99',
    user: 'other',
    auth: 'agent',
  })
  assert.equal(duplicateName.statusCode, 409, duplicateName.body)

  const badPort = await write(app, 'POST', hostsBase, {
    name: 'bad',
    address: '10.0.0.12',
    port: 70000,
    user: 'deploy',
    auth: 'agent',
  })
  assert.equal(badPort.statusCode, 400, badPort.body)

  const patched = await write(app, 'PATCH', `${hostsBase}/${host.hostId}`, {
    expectedVersion: 1,
    name: 'prod-renamed',
    dir: '/srv/next',
  })
  assert.equal(patched.statusCode, 200, patched.body)
  assert.equal(patched.json().data.version, 2)
  assert.equal(patched.json().data.name, 'prod-renamed')
  assert.equal(patched.json().data.dir, '/srv/next')
  assert.equal(patched.json().data.credentialConfigured, true)

  const stalePatch = await write(app, 'PATCH', `${hostsBase}/${host.hostId}`, {
    expectedVersion: 1,
    name: 'too-old',
  })
  assert.equal(stalePatch.statusCode, 409, stalePatch.body)
  assert.equal(stalePatch.json().error.code, 'VERSION_CONFLICT')

  const staleTest = await write(app, 'POST', `${hostsBase}/${host.hostId}/test`, { expectedVersion: 1 })
  assert.equal(staleTest.statusCode, 409, staleTest.body)

  const tested = await write(app, 'POST', `${hostsBase}/${host.hostId}/test`, { expectedVersion: 2 })
  assert.equal(tested.statusCode, 409, tested.body)
  assert.equal(tested.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(tested.json().error.message, /受控|工程任务/)
  assert.ok(!tested.body.includes('SHA256:demo'))
  assert.ok(!tested.body.includes('latencyMs'))
  const storedAfterTest = services.db
    .prepare('SELECT fingerprint FROM studio_ssh_hosts WHERE id = ?')
    .get(host.hostId) as { fingerprint: string | null }
  assert.equal(storedAfterTest.fingerprint, null)

  const list = await read(app, hostsBase)
  const listed = list.json().data.items.find((item: any) => item.hostId === host.hostId)
  assert.equal(listed.version, 2)
  assert.equal(listed.fingerprint, null)

  const connectionsBase = `/api/v1/studio/conversations/${conversationId}/ssh-connections`
  const staleHostConnection = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 1,
    fingerprint: 'SHA256:real-pinned',
  })
  assert.equal(staleHostConnection.statusCode, 409, staleHostConnection.body)
  assert.equal(staleHostConnection.json().error.code, 'VERSION_CONFLICT')

  // Seed a pinned host fingerprint to keep the mismatch protocol assertion.
  services.db
    .prepare('UPDATE studio_ssh_hosts SET fingerprint = ? WHERE id = ?')
    .run('SHA256:real-pinned', host.hostId)
  const wrongFingerprint = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 2,
    fingerprint: 'SHA256:wrong',
  })
  assert.equal(wrongFingerprint.statusCode, 409, wrongFingerprint.body)
  assert.equal(wrongFingerprint.json().error.code, 'VERSION_CONFLICT')

  const connected = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 2,
    fingerprint: 'SHA256:real-pinned',
  })
  assert.equal(connected.statusCode, 409, connected.body)
  assert.equal(connected.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(connected.json().error.message, /受控|工程任务/)
  assert.ok(!connected.body.includes('connected'))
  const connectionCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_ssh_connections WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(connectionCount.count), 0)

  // Legacy active connections can be closed, but never create local forwards.
  const legacyConnectionId = 'SSH-LEGACY1'
  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_ssh_connections(
        id, cid, host_id, scope_json, state, fingerprint, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'connected', ?, 1, ?, ?)`,
    )
    .run(
      legacyConnectionId,
      conversationId,
      host.hostId,
      JSON.stringify(scope),
      'SHA256:real-pinned',
      now,
      now,
    )

  const deleteBusyHost = await write(app, 'DELETE', `${hostsBase}/${host.hostId}`, { expectedVersion: 2 })
  assert.equal(deleteBusyHost.statusCode, 409, deleteBusyHost.body)
  assert.equal(deleteBusyHost.json().error.code, 'RESOURCE_IN_USE')

  const forwardsBase = `${connectionsBase}/${legacyConnectionId}/forwards`
  const forward = await write(app, 'POST', forwardsBase, { localPort: 5432, remotePort: 5432 })
  assert.equal(forward.statusCode, 409, forward.body)
  assert.equal(forward.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(forward.json().error.message, /受控|工程任务/)
  assert.ok(!forward.body.includes('active'))
  const forwardCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_ssh_forwards WHERE connection_id = ?')
    .get(legacyConnectionId) as { count: number }
  assert.equal(Number(forwardCount.count), 0)

  const badLocalPort = await write(app, 'POST', forwardsBase, { localPort: 0, remotePort: 5432 })
  assert.equal(badLocalPort.statusCode, 400, badLocalPort.body)
  const badRemotePort = await write(app, 'POST', forwardsBase, { localPort: 6001, remotePort: 70000 })
  assert.equal(badRemotePort.statusCode, 400, badRemotePort.body)

  const connectionView = await read(app, `${connectionsBase}/${legacyConnectionId}`)
  assert.equal(connectionView.statusCode, 200, connectionView.body)
  assert.equal(connectionView.json().data.state, 'connected')
  assert.deepEqual(connectionView.json().data.forwards, [])

  const disconnected = await write(app, 'DELETE', `${connectionsBase}/${legacyConnectionId}`, {})
  assert.equal(disconnected.statusCode, 200, disconnected.body)
  assert.deepEqual(disconnected.json().data, { removed: true })

  const closedView = await read(app, `${connectionsBase}/${legacyConnectionId}`)
  assert.equal(closedView.json().data.state, 'closed')
  assert.ok(closedView.json().data.forwards.every((entry: any) => entry.state === 'stopped'))

  const closedForward = await write(app, 'POST', forwardsBase, { localPort: 7000, remotePort: 7000 })
  assert.equal(closedForward.statusCode, 409, closedForward.body)
  assert.equal(closedForward.json().error.code, 'INVALID_STATE_TRANSITION')

  const staleDelete = await write(app, 'DELETE', `${hostsBase}/${host.hostId}?expectedVersion=1`, undefined)
  assert.equal(staleDelete.statusCode, 409, staleDelete.body)

  const deleted = await write(app, 'DELETE', `${hostsBase}/${host.hostId}?expectedVersion=2`, undefined)
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.deepEqual(deleted.json().data, { removed: true })

  const missing = await read(app, `${hostsBase}/${host.hostId}`)
  assert.equal(missing.statusCode, 404, missing.body)
})

test('Git: status/diff/history, stage/unstage/commit, branches, switch, compare', async context => {
  const env = await setup(context)
  const { app, repo, project, conversationId, scope } = env
  const base = `/api/v1/studio/conversations/${conversationId}/git`
  const scoped = `scope=${scopeQuery(scope)}`

  const initialStatus = await read(app, `${base}/status?${scoped}`)
  assert.equal(initialStatus.statusCode, 200, initialStatus.body)
  const initial = initialStatus.json().data
  assert.equal(initial.branch, 'main')
  assert.match(initial.head, /^[0-9a-f]{40}$/)
  assert.equal(initial.clean, true)
  assert.equal(initial.dirty, false)
  assert.deepEqual(initial.files, [])
  assert.equal(initial.indexDigest, realIndexDigest(repo, project.id))

  // Direct query parameters also work as a scope encoding.
  const directStatus = await read(
    app,
    `${base}/status?conversationId=${conversationId}&projectId=${project.id}`,
  )
  assert.equal(directStatus.statusCode, 200, directStatus.body)
  assert.equal(directStatus.json().data.head, initial.head)

  fs.appendFileSync(path.join(repo, 'README.md'), '\nUpdated line\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'hello notes\n', 'utf8')

  const dirtyStatus = await read(app, `${base}/status?${scoped}`)
  assert.equal(dirtyStatus.statusCode, 200, dirtyStatus.body)
  const dirty = dirtyStatus.json().data
  assert.equal(dirty.clean, false)
  assert.equal(dirty.head, initial.head)
  assert.equal(dirty.indexDigest, initial.indexDigest)
  const byPath = (files: Array<{ path: string; status: string }>, filePath: string) =>
    files.find((file) => file.path === filePath)
  assert.equal(byPath(dirty.files, 'README.md')?.status, 'modified')
  assert.equal(byPath(dirty.files, 'notes.txt')?.status, 'untracked')

  const diff = await read(app, `${base}/diff?${scoped}`)
  assert.equal(diff.statusCode, 200, diff.body)
  const diffData = diff.json().data
  assert.equal(diffData.branch, 'main')
  assert.equal(diffData.head, initial.head)
  assert.equal(diffData.indexDigest, initial.indexDigest)
  assert.ok(diffData.diff.includes('Updated line'))
  const diffReadme = byPath(diffData.files, 'README.md')
  assert.equal(diffReadme?.status, 'modified')

  const history = await read(app, `${base}/history?${scoped}&limit=5`)
  assert.equal(history.statusCode, 200, history.body)
  const historyData = history.json().data
  assert.equal(historyData.branch, 'main')
  assert.equal(historyData.head, initial.head)
  assert.ok(historyData.commits.length >= 1)
  assert.equal(historyData.commits[0].hash, initial.head)
  assert.equal(historyData.commits[0].subject, 'chore: initial commit')
  assert.equal(historyData.commits[0].author, 'Relay Test')
  const badLimit = await read(app, `${base}/history?${scoped}&limit=0`)
  assert.equal(badLimit.statusCode, 400, badLimit.body)

  const staleHead = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: 'f'.repeat(40),
    indexDigest: dirty.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(staleHead.statusCode, 409, staleHead.body)
  assert.equal(staleHead.json().error.code, 'VERSION_CONFLICT')

  const staleDigest = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: dirty.head,
    indexDigest: '0'.repeat(64),
    paths: ['README.md'],
  })
  assert.equal(staleDigest.statusCode, 409, staleDigest.body)
  assert.equal(staleDigest.json().error.code, 'VERSION_CONFLICT')

  const missingPaths = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: dirty.head,
    indexDigest: dirty.indexDigest,
  })
  assert.equal(missingPaths.statusCode, 400, missingPaths.body)

  const unsafePath = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: dirty.head,
    indexDigest: dirty.indexDigest,
    paths: ['../outside.txt'],
  })
  assert.equal(unsafePath.statusCode, 400, unsafePath.body)

  const staged = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: dirty.head,
    indexDigest: dirty.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(staged.statusCode, 200, staged.body)
  assert.equal(staged.json().data.head, dirty.head)
  assert.ok(staged.json().data.summary.includes('README.md') === false)

  const unstaged = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'unstage',
    expectedHead: dirty.head,
    indexDigest: staged.json().data.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(unstaged.statusCode, 200, unstaged.body)

  const stagedBoth = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: dirty.head,
    indexDigest: unstaged.json().data.indexDigest,
    paths: ['README.md', 'notes.txt'],
  })
  assert.equal(stagedBoth.statusCode, 200, stagedBoth.body)

  const stagedStatus = await read(app, `${base}/status?${scoped}`)
  const stagedFiles = stagedStatus.json().data.files
  assert.equal(byPath(stagedFiles, 'README.md')?.status, 'modified')
  assert.equal(byPath(stagedFiles, 'notes.txt')?.status, 'added')

  const committed = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'commit',
    expectedHead: stagedStatus.json().data.head,
    indexDigest: stagedStatus.json().data.indexDigest,
    message: 'feat: update readme and notes',
  })
  assert.equal(committed.statusCode, 200, committed.body)
  const commitData = committed.json().data
  assert.notEqual(commitData.head, initial.head)
  assert.equal(commitData.commit, commitData.head)
  assert.equal(commitData.branch, 'main')
  assert.equal(commitData.indexDigest, realIndexDigest(repo, project.id))
  assert.notEqual(commitData.indexDigest, initial.indexDigest)

  const cleanStatus = await read(app, `${base}/status?${scoped}`)
  assert.equal(cleanStatus.json().data.clean, true)
  assert.equal(cleanStatus.json().data.head, commitData.head)

  const emptyCommit = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'commit',
    expectedHead: cleanStatus.json().data.head,
    indexDigest: cleanStatus.json().data.indexDigest,
    message: 'nothing to commit',
  })
  assert.equal(emptyCommit.statusCode, 409, emptyCommit.body)
  assert.equal(emptyCommit.json().error.code, 'ACTION_NOT_READY')

  const latestHistory = await read(app, `${base}/history?${scoped}`)
  assert.equal(latestHistory.json().data.commits[0].hash, commitData.head)
  assert.equal(latestHistory.json().data.commits[0].subject, 'feat: update readme and notes')

  const badBranch = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'create_branch',
    expectedHead: commitData.head,
    indexDigest: commitData.indexDigest,
    branch: '../bad',
  })
  assert.equal(badBranch.statusCode, 400, badBranch.body)

  const createdBranch = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'create_branch',
    expectedHead: commitData.head,
    indexDigest: commitData.indexDigest,
    branch: 'feature/tools',
  })
  assert.equal(createdBranch.statusCode, 200, createdBranch.body)
  assert.equal(createdBranch.json().data.branch, 'main')
  assert.equal(createdBranch.json().data.createdBranch, 'feature/tools')
  assert.equal(createdBranch.json().data.head, commitData.head)

  const duplicateBranch = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'create_branch',
    expectedHead: commitData.head,
    indexDigest: commitData.indexDigest,
    branch: 'feature/tools',
  })
  assert.equal(duplicateBranch.statusCode, 409, duplicateBranch.body)
  assert.equal(duplicateBranch.json().error.code, 'RESOURCE_IN_USE')

  const switched = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'switch_branch',
    expectedHead: commitData.head,
    indexDigest: commitData.indexDigest,
    branch: 'feature/tools',
  })
  assert.equal(switched.statusCode, 200, switched.body)
  assert.equal(switched.json().data.branch, 'feature/tools')

  fs.appendFileSync(path.join(repo, 'README.md'), '\nFeature branch work\n', 'utf8')
  const featureStatus = await read(app, `${base}/status?${scoped}`)
  assert.equal(featureStatus.json().data.branch, 'feature/tools')
  const featureStaged = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: featureStatus.json().data.head,
    indexDigest: featureStatus.json().data.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(featureStaged.statusCode, 200, featureStaged.body)
  const featureCommitted = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'commit',
    expectedHead: featureStaged.json().data.head,
    indexDigest: featureStaged.json().data.indexDigest,
    message: 'feat: feature branch work',
  })
  assert.equal(featureCommitted.statusCode, 200, featureCommitted.body)
  const featureHead = featureCommitted.json().data.head as string

  const compare = await read(
    app,
    `${base}/compare?${scoped}&base=main&head=${encodeURIComponent('feature/tools')}`,
  )
  assert.equal(compare.statusCode, 200, compare.body)
  const compareData = compare.json().data
  assert.equal(compareData.baseCommit, commitData.head)
  assert.equal(compareData.headCommit, featureHead)
  assert.equal(compareData.commits.length, 1)
  assert.equal(compareData.commits[0].hash, featureHead)
  assert.equal(compareData.commits[0].subject, 'feat: feature branch work')
  const comparedReadme = compareData.files.find((file: any) => file.path === 'README.md')
  assert.equal(comparedReadme?.status, 'modified')

  const emptyCompare = await read(app, `${base}/compare?${scoped}&base=main&head=main`)
  assert.equal(emptyCompare.statusCode, 200, emptyCompare.body)
  assert.deepEqual(emptyCompare.json().data.commits, [])
  assert.deepEqual(emptyCompare.json().data.files, [])

  const unsafeRef = await read(app, `${base}/compare?${scoped}&base=../bad&head=main`)
  assert.equal(unsafeRef.statusCode, 400, unsafeRef.body)
  const missingRef = await read(app, `${base}/compare?${scoped}&base=no-such-branch&head=main`)
  assert.equal(missingRef.statusCode, 404, missingRef.body)

  const switchMissing = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'switch_branch',
    expectedHead: featureHead,
    indexDigest: featureCommitted.json().data.indexDigest,
    branch: 'missing-branch',
  })
  assert.equal(switchMissing.statusCode, 409, switchMissing.body)
  assert.equal(switchMissing.json().error.code, 'ACTION_NOT_READY')
})

test('Git: external staged content invalidates old index digest, stale commit 409s without committing, reread succeeds', async context => {
  const env = await setup(context)
  const { app, repo, project, conversationId, scope } = env
  const base = `/api/v1/studio/conversations/${conversationId}/git`
  const scoped = `scope=${scopeQuery(scope)}`

  const beforeRes = await read(app, `${base}/status?${scoped}`)
  assert.equal(beforeRes.statusCode, 200, beforeRes.body)
  const before = beforeRes.json().data
  assert.equal(before.head, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim())
  assert.equal(before.indexDigest, realIndexDigest(repo, project.id))
  const beforeHead = before.head as string
  const beforeCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  }).trim()

  // External staging in the temp repo changes the index while HEAD stays put.
  fs.appendFileSync(path.join(repo, 'README.md'), '\nExternal staged content\n', 'utf8')
  execFileSync('git', ['add', '--', 'README.md'], { cwd: repo, stdio: 'pipe' })

  const staleCommit = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'commit',
    expectedHead: beforeHead,
    indexDigest: before.indexDigest,
    message: 'should not commit stale staged content',
  })
  assert.equal(staleCommit.statusCode, 409, staleCommit.body)
  assert.equal(staleCommit.json().error.code, 'VERSION_CONFLICT')
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    beforeHead,
  )
  assert.equal(
    execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    beforeCount,
  )
  assert.equal(
    execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repo, encoding: 'utf8' }).trim(),
    'chore: initial commit',
  )

  const afterRes = await read(app, `${base}/status?${scoped}`)
  assert.equal(afterRes.statusCode, 200, afterRes.body)
  const after = afterRes.json().data
  assert.equal(after.head, beforeHead)
  assert.notEqual(after.indexDigest, before.indexDigest)
  assert.equal(after.indexDigest, realIndexDigest(repo, project.id))

  const committed = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'commit',
    expectedHead: after.head,
    indexDigest: after.indexDigest,
    message: 'feat: external staged content',
  })
  assert.equal(committed.statusCode, 200, committed.body)
  assert.notEqual(committed.json().data.head, beforeHead)
  assert.equal(
    execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repo, encoding: 'utf8' }).trim(),
    'feat: external staged content',
  )

  // Index read failures abort explicitly instead of falling back to HEAD-only data.
  fs.writeFileSync(path.join(repo, '.git', 'index'), 'not-a-valid-git-index', 'utf8')
  const brokenRes = await read(app, `${base}/status?${scoped}`)
  assert.equal(brokenRes.statusCode, 409, brokenRes.body)
  assert.equal(brokenRes.json().error.code, 'ACTION_NOT_READY')
  assert.match(brokenRes.json().error.message, /索引/)
})

test('Git actions use StudioLockService: cross-session conflicts, expiry, failure/success release', async context => {
  const env = await setup(context)
  const { app, repo, project, conversationId, scope, services } = env
  const base = `/api/v1/studio/conversations/${conversationId}/git`
  const scoped = `scope=${scopeQuery(scope)}`
  const locks = new StudioLockService(services.db)

  fs.appendFileSync(path.join(repo, 'README.md'), '\nLock guarded change\n', 'utf8')
  const statusRes = await read(app, `${base}/status?${scoped}`)
  assert.equal(statusRes.statusCode, 200, statusRes.body)
  const status = statusRes.json().data

  // Another conversation holds the Studio project lock: reject and leave the repo untouched.
  const other = locks.acquire({
    projectId: project.id,
    conversationId: 'CNV-OTHER',
    holderKind: 'attempt',
    holderId: 'ATT-OTHER',
  })
  assert.equal(other.holderId, 'ATT-OTHER')
  const blocked = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: status.head,
    indexDigest: status.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(blocked.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.equal(
    execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(),
    '',
  )
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    status.head,
  )
  const stillHeld = locks.inspect(project.id)
  assert.equal(stillHeld.active, true)
  assert.equal(stillHeld.lock?.conversationId, 'CNV-OTHER')
  assert.equal(stillHeld.lock?.holderId, 'ATT-OTHER')

  // Expired lock can be taken over; a failing action still releases only its own lock.
  services.db
    .prepare('UPDATE studio_project_locks SET lease_until = ? WHERE project_id = ?')
    .run(new Date(Date.now() - 1_000).toISOString(), project.id)
  const failed = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: status.head,
    indexDigest: '0'.repeat(64),
    paths: ['README.md'],
  })
  assert.equal(failed.statusCode, 409, failed.body)
  assert.equal(failed.json().error.code, 'VERSION_CONFLICT')
  assert.equal(locks.inspect(project.id).active, false)
  assert.equal(
    execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(),
    '',
  )

  // Successful action releases its lock, letting another conversation acquire it.
  const staged = await write(app, 'POST', `${base}/actions`, {
    scope,
    action: 'stage',
    expectedHead: status.head,
    indexDigest: status.indexDigest,
    paths: ['README.md'],
  })
  assert.equal(staged.statusCode, 200, staged.body)
  assert.equal(locks.inspect(project.id).active, false)
  assert.notEqual(staged.json().data.indexDigest, status.indexDigest)
  assert.equal(
    execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(),
    'README.md',
  )
  const next = locks.acquire({
    projectId: project.id,
    conversationId: 'CNV-OTHER',
    holderKind: 'action',
    holderId: 'ACT-NEXT',
  })
  assert.equal(next.holderId, 'ACT-NEXT')
  assert.equal(locks.release(project.id, 'ACT-NEXT'), true)
})

test('Git: switch actions refuse dirty worktree (untracked/staged/unstaged), keep read-only switch_tree, and release locks', async context => {
  const env = await setup(context)
  const { app, repo, project, conversationId, scope, services } = env
  const base = `/api/v1/studio/conversations/${conversationId}/git`
  const scoped = `scope=${scopeQuery(scope)}`
  const locks = new StudioLockService(services.db)
  const realGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const currentStatus = async () => {
    const res = await read(app, `${base}/status?${scoped}`)
    assert.equal(res.statusCode, 200, res.body)
    return res.json().data as {
      branch: string
      head: string
      indexDigest: string
      clean: boolean
      dirty: boolean
      files: Array<{ path: string; status: string }>
    }
  }
  const gitAction = (body: Record<string, unknown>) =>
    write(app, 'POST', `${base}/actions`, { scope, ...body })
  const assertLockReleased = () => {
    assert.equal(locks.inspect(project.id).active, false)
    const next = locks.acquire({
      projectId: project.id,
      conversationId: 'CNV-LOCK-PROBE',
      holderKind: 'action',
      holderId: 'ACT-LOCK-PROBE',
    })
    assert.equal(next.holderId, 'ACT-LOCK-PROBE')
    assert.equal(locks.release(project.id, 'ACT-LOCK-PROBE'), true)
  }
  const expectDirtyRefusal = async (
    response: Awaited<ReturnType<typeof write>>,
    action: 'switch_branch' | 'switch_tree',
    expectedPath: string,
  ) => {
    assert.equal(response.statusCode, 409, response.body)
    const error = response.json().error
    assert.equal(error.code, 'ACTION_NOT_READY')
    assert.match(error.message, /工作区不干净.*未提交改动/)
    assert.equal(error.details.dirty, true)
    assert.equal(error.details.action, action)
    assert.ok(
      error.details.files.some((file: { path: string }) => file.path === expectedPath),
      JSON.stringify(error.details),
    )
    assertLockReleased()
  }
  const assertStillOnMain = (expectedHead: string) => {
    assert.equal(realGit('branch', '--show-current'), 'main')
    assert.equal(realGit('rev-parse', 'HEAD'), expectedHead)
  }

  const initial = await currentStatus()
  const created = await gitAction({
    action: 'create_branch',
    expectedHead: initial.head,
    indexDigest: initial.indexDigest,
    branch: 'feature/clean-switch',
  })
  assert.equal(created.statusCode, 200, created.body)
  assertLockReleased()

  // 1) Untracked file blocks switch_branch.
  const untrackedPath = path.join(repo, 'untracked-only.txt')
  fs.writeFileSync(untrackedPath, 'not tracked\n', 'utf8')
  const withUntracked = await currentStatus()
  assert.equal(withUntracked.branch, 'main')
  assert.equal(
    withUntracked.files.find((file) => file.path === 'untracked-only.txt')?.status,
    'untracked',
  )
  const untrackedRefusal = await gitAction({
    action: 'switch_branch',
    expectedHead: withUntracked.head,
    indexDigest: withUntracked.indexDigest,
    branch: 'feature/clean-switch',
  })
  await expectDirtyRefusal(untrackedRefusal, 'switch_branch', 'untracked-only.txt')
  assertStillOnMain(initial.head)
  assert.equal(fs.readFileSync(untrackedPath, 'utf8'), 'not tracked\n')
  assert.equal(realGit('status', '--porcelain=v1'), '?? untracked-only.txt')

  // View-only switch_tree (no branch) is still allowed on a dirty tree and writes nothing.
  const viewTree = await gitAction({
    action: 'switch_tree',
    expectedHead: withUntracked.head,
    indexDigest: withUntracked.indexDigest,
  })
  assert.equal(viewTree.statusCode, 200, viewTree.body)
  assert.equal(viewTree.json().data.branch, 'main')
  assert.equal(viewTree.json().data.head, initial.head)
  assert.equal(viewTree.json().data.indexDigest, withUntracked.indexDigest)
  assert.match(viewTree.json().data.summary, /切换工作树/)
  assertLockReleased()
  assertStillOnMain(initial.head)
  assert.equal(fs.readFileSync(untrackedPath, 'utf8'), 'not tracked\n')

  // 2) Unstaged tracked modification blocks branch-switching switch_tree.
  fs.rmSync(untrackedPath)
  const readmePath = path.join(repo, 'README.md')
  const originalReadme = fs.readFileSync(readmePath, 'utf8')
  fs.appendFileSync(readmePath, '\nunstaged only\n', 'utf8')
  const withUnstaged = await currentStatus()
  assert.equal(withUnstaged.files.find((file) => file.path === 'README.md')?.status, 'modified')
  assert.equal(realGit('diff', '--cached', '--name-only'), '')
  const unstagedRefusal = await gitAction({
    action: 'switch_tree',
    expectedHead: withUnstaged.head,
    indexDigest: withUnstaged.indexDigest,
    branch: 'feature/clean-switch',
  })
  await expectDirtyRefusal(unstagedRefusal, 'switch_tree', 'README.md')
  assertStillOnMain(initial.head)
  assert.match(fs.readFileSync(readmePath, 'utf8'), /unstaged only/)
  assert.equal(realGit('diff', '--cached', '--name-only'), '')

  // 3) Staged change blocks both actions and leaves index/worktree untouched.
  execFileSync('git', ['add', '--', 'README.md'], { cwd: repo, stdio: 'pipe' })
  const withStaged = await currentStatus()
  assert.notEqual(withStaged.indexDigest, initial.indexDigest)
  assert.equal(withStaged.files.find((file) => file.path === 'README.md')?.status, 'modified')
  assert.equal(realGit('diff', '--cached', '--name-only'), 'README.md')
  const stagedDigest = withStaged.indexDigest
  const stagedIndexBefore = realIndexDigest(repo, project.id)
  for (const action of ['switch_branch', 'switch_tree'] as const) {
    const refused = await gitAction({
      action,
      expectedHead: withStaged.head,
      indexDigest: stagedDigest,
      branch: 'feature/clean-switch',
    })
    await expectDirtyRefusal(refused, action, 'README.md')
    assertStillOnMain(initial.head)
    assert.equal(realGit('diff', '--cached', '--name-only'), 'README.md')
    assert.equal(realGit('status', '--porcelain=v1'), 'M  README.md')
    assert.equal(realIndexDigest(repo, project.id), stagedIndexBefore)
    assert.match(fs.readFileSync(readmePath, 'utf8'), /unstaged only/)
  }

  // Restore clean tree; clean switch_tree(branch) and switch_branch still work and release locks.
  execFileSync('git', ['reset', '-q', 'HEAD', '--', 'README.md'], { cwd: repo, stdio: 'pipe' })
  fs.writeFileSync(readmePath, originalReadme, 'utf8')
  const clean = await currentStatus()
  assert.equal(clean.clean, true)
  assert.equal(clean.files.length, 0)
  const cleanTreeSwitch = await gitAction({
    action: 'switch_tree',
    expectedHead: clean.head,
    indexDigest: clean.indexDigest,
    branch: 'feature/clean-switch',
  })
  assert.equal(cleanTreeSwitch.statusCode, 200, cleanTreeSwitch.body)
  assert.equal(cleanTreeSwitch.json().data.branch, 'feature/clean-switch')
  assert.equal(realGit('branch', '--show-current'), 'feature/clean-switch')
  assertLockReleased()

  const featureClean = await currentStatus()
  const cleanBranchSwitch = await gitAction({
    action: 'switch_branch',
    expectedHead: featureClean.head,
    indexDigest: featureClean.indexDigest,
    branch: 'main',
  })
  assert.equal(cleanBranchSwitch.statusCode, 200, cleanBranchSwitch.body)
  assert.equal(cleanBranchSwitch.json().data.branch, 'main')
  assert.equal(realGit('branch', '--show-current'), 'main')
  assert.equal(realGit('rev-parse', 'HEAD'), initial.head)
  assert.equal(realGit('status', '--porcelain=v1'), '')
  assertLockReleased()
})

test('Browsers: refuse fabricated page/console/network output; keep validation and ownership', async context => {
  const env = await setup(context)
  const { app, services, conversationId, scope, events } = env
  const base = `/api/v1/studio/conversations/${conversationId}/browsers`

  const scriptUrl = await write(app, 'POST', base, { scope, url: 'javascript:alert(1)' })
  assert.equal(scriptUrl.statusCode, 400, scriptUrl.body)
  const ftpUrl = await write(app, 'POST', base, { scope, url: 'ftp://example.com/file' })
  assert.equal(ftpUrl.statusCode, 400, ftpUrl.body)
  const badUrl = await write(app, 'POST', base, { scope, url: 'not a url' })
  assert.equal(badUrl.statusCode, 400, badUrl.body)
  const scopeMismatch = await write(app, 'POST', base, {
    scope: { ...scope, conversationId: 'CNV-OTHER' },
    url: 'https://example.com/',
  })
  assert.equal(scopeMismatch.statusCode, 400, scopeMismatch.body)

  const created = await write(app, 'POST', base, { scope, url: 'https://example.com/orders' })
  assert.equal(created.statusCode, 409, created.body)
  assert.equal(created.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(created.json().error.message, /受控|工程任务/)
  assert.ok(!created.body.includes('pageRevision'))
  const browserRows = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_browsers WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(browserRows.count), 0)

  // Legacy rows expose no fake console/network records and reject actions.
  const legacyId = 'BRW-LEGACY1'
  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_browsers(
        id, cid, scope_json, url, title, page_revision, state, records_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'https://example.com/orders', 'example.com', 1, 'open', '[]', ?, ?)`,
    )
    .run(legacyId, conversationId, JSON.stringify(scope), now, now)

  const recordsUrl = `${base}/${legacyId}/records`
  const initialRecords = await read(app, `${recordsUrl}?pageRevision=1&after=0`)
  assert.equal(initialRecords.statusCode, 409, initialRecords.body)
  assert.equal(initialRecords.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(initialRecords.json().error.message, /受控|工程任务/)
  assert.ok(!initialRecords.body.includes('"records"'))

  const badKind = await read(app, `${recordsUrl}?kind=bogus`)
  assert.equal(badKind.statusCode, 400, badKind.body)
  const badRevisionQuery = await read(app, `${recordsUrl}?pageRevision=0`)
  assert.equal(badRevisionQuery.statusCode, 400, badRevisionQuery.body)

  const actionsBase = `${base}/${legacyId}/actions`
  const staleNavigate = await write(app, 'POST', actionsBase, {
    pageRevision: 99,
    action: 'navigate',
    url: 'https://example.com/pay',
  })
  assert.equal(staleNavigate.statusCode, 409, staleNavigate.body)
  assert.equal(staleNavigate.json().error.code, 'VERSION_CONFLICT')

  const missingUrl = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'navigate',
  })
  assert.equal(missingUrl.statusCode, 400, missingUrl.body)

  const validNavigate = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'navigate',
    url: 'https://example.com/pay',
  })
  assert.equal(validNavigate.statusCode, 409, validNavigate.body)
  assert.equal(validNavigate.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.match(validNavigate.json().error.message, /受控|工程任务/)

  const missingSelector = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'select',
  })
  assert.equal(missingSelector.statusCode, 400, missingSelector.body)

  const validSelect = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'select',
    selector: '#pay-toggle',
  })
  assert.equal(validSelect.statusCode, 409, validSelect.body)
  assert.equal(validSelect.json().error.code, 'ACTION_NOT_AVAILABLE')

  const missingComment = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'comment',
    selector: '#pay-toggle',
  })
  assert.equal(missingComment.statusCode, 400, missingComment.body)

  const validComment = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'comment',
    selector: '#pay-toggle',
    comment: '启用在线退款',
  })
  assert.equal(validComment.statusCode, 409, validComment.body)
  assert.equal(validComment.json().error.code, 'ACTION_NOT_AVAILABLE')

  const afterRejected = services.db
    .prepare('SELECT url, page_revision, state, records_json FROM studio_browsers WHERE id = ?')
    .get(legacyId) as { url: string; page_revision: number; state: string; records_json: string }
  assert.equal(afterRejected.url, 'https://example.com/orders')
  assert.equal(Number(afterRejected.page_revision), 1)
  assert.equal(afterRejected.state, 'open')
  assert.equal(afterRejected.records_json, '[]')

  const browserView = await read(app, `${base}/${legacyId}`)
  assert.equal(browserView.statusCode, 200, browserView.body)
  assert.equal(browserView.json().data.state, 'open')
  assert.equal(browserView.json().data.pageRevision, 1)

  // Other conversations cannot read the browser or its records.
  const other = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create2') },
    payload: {},
  })
  const otherId = other.json().data.conversation.id as string
  const foreignBrowser = await read(app, `/api/v1/studio/conversations/${otherId}/browsers/${legacyId}`)
  assert.equal(foreignBrowser.statusCode, 404, foreignBrowser.body)
  const foreignRecords = await read(
    app,
    `/api/v1/studio/conversations/${otherId}/browsers/${legacyId}/records`,
  )
  assert.equal(foreignRecords.statusCode, 404, foreignRecords.body)

  const browserEvents = events.filter(
    (event) => event.type === 'studio.tool.updated' && event.payload.toolId === legacyId,
  )
  assert.equal(browserEvents.length, 0)
})
