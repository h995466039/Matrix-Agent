import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { sha256 } from '../src/util.js'
import { ensureStudioToolSchema } from '../src/studio/tools.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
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

test('project-actions: edit preview/confirm, conflict, receipts, read/changes/test/preview/undo', async context => {
  const env = await setup(context)
  const { app, services, project, conversationId, scope, events } = env
  const base = `/api/v1/studio/conversations/${conversationId}/project-actions`
  const actor = { kind: 'agent', id: 'ag-qh', version: 1 }
  const expectedHead = 'a'.repeat(40)
  const indexDigest = sha256(`index:${project.id}${expectedHead}`)

  const edit = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'edit',
    expectedHead,
    path: 'src/store.config.ts',
    change: { key: 'ordersTitle', value: '订单中心' },
  })
  assert.equal(edit.statusCode, 200, edit.body)
  const pending = edit.json().data
  assert.match(pending.actionId, /^ACT-/)
  assert.equal(pending.state, 'pending')
  assert.equal(pending.revision, 1)
  assert.match(pending.patchHash, /^[0-9a-f]{64}$/)
  assert.equal(pending.indexDigest, indexDigest)
  assert.equal(pending.diff.path, 'src/store.config.ts')
  assert.equal(pending.diff.rows.length, 2)
  assert.equal(pending.diff.rows[0].kind, 'delete')
  assert.equal(pending.diff.rows[1].kind, 'add')
  assert.ok(pending.diff.rows[1].text.includes('订单中心'))

  const confirmUrl = `${base}/${pending.actionId}/confirm`
  const stale = await write(app, 'POST', confirmUrl, {
    revision: 9,
    patchHash: pending.patchHash,
    indexDigest: pending.indexDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  const wrongHash = await write(app, 'POST', confirmUrl, {
    revision: 1,
    patchHash: '0'.repeat(64),
    indexDigest: pending.indexDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(wrongHash.statusCode, 409, wrongHash.body)
  assert.equal(wrongHash.json().error.code, 'VERSION_CONFLICT')

  const confirmed = await write(app, 'POST', confirmUrl, {
    revision: 1,
    patchHash: pending.patchHash,
    indexDigest: pending.indexDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(confirmed.statusCode, 200, confirmed.body)
  const done = confirmed.json().data
  assert.equal(done.actionId, pending.actionId)
  assert.equal(done.state, 'completed')
  assert.equal(done.revision, 2)
  assert.equal(done.branch, 'main')
  assert.match(done.toolId, /^TLS-/)
  assert.ok(done.summary.includes('src/store.config.ts'))
  assert.deepEqual(done.scope, scope)
  assert.deepEqual(done.actor, actor)

  const confirmedAgain = await write(app, 'POST', confirmUrl, {
    revision: 1,
    patchHash: pending.patchHash,
    indexDigest: pending.indexDigest,
    authorizationId: 'AUTH-1',
  })
  assert.equal(confirmedAgain.statusCode, 409, confirmedAgain.body)
  assert.equal(confirmedAgain.json().error.code, 'VERSION_CONFLICT')

  const fetched = await read(app, `${base}/${pending.actionId}`)
  assert.equal(fetched.statusCode, 200, fetched.body)
  const fetchedData = fetched.json().data
  assert.equal(fetchedData.state, 'completed')
  assert.equal(fetchedData.toolId, done.toolId)
  assert.equal(fetchedData.revision, 2)
  assert.equal(fetchedData.diff.rows[1].kind, 'add')
  assert.equal(fetchedData.authorizationId, 'AUTH-1')

  // Receipt item in the original timeline.
  const items = services.db
    .prepare(
      "SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'project_action'",
    )
    .all(conversationId) as unknown as Array<{ source_key: string; kind: string; payload_json: string; body: string }>
  assert.equal(items.length, 1)
  assert.equal(items[0]!.kind, 'activity')
  assert.equal(items[0]!.source_key, `project-action:${pending.actionId}`)
  const payload = JSON.parse(items[0]!.payload_json)
  assert.equal(payload.actor.id, 'ag-qh')
  assert.equal(payload.branch, 'main')
  assert.equal(payload.state, 'completed')
  assert.equal(payload.toolId, done.toolId)
  assert.deepEqual(payload.scope, scope)

  // Undo preview stays pending.
  const undo = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'undo',
    expectedHead,
    path: 'src/store.config.ts',
    change: { key: 'ordersTitle' },
  })
  assert.equal(undo.statusCode, 200, undo.body)
  assert.equal(undo.json().data.state, 'pending')
  assert.equal(undo.json().data.diff.rows.length, 2)

  // read / changes / test / preview complete immediately.
  const readMissing = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
  })
  assert.equal(readMissing.statusCode, 400, readMissing.body)

  const readAction = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'read',
    expectedHead,
    path: 'README.md',
  })
  assert.equal(readAction.statusCode, 200, readAction.body)
  const readData = readAction.json().data
  assert.equal(readData.state, 'completed')
  assert.match(readData.toolId, /^TLS-/)
  assert.equal(readData.result.kind, 'read')
  assert.ok(readData.result.content.includes('Sample Repo'))

  const changes = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'changes',
    expectedHead,
  })
  assert.equal(changes.statusCode, 200, changes.body)
  assert.equal(changes.json().data.state, 'completed')
  assert.equal(changes.json().data.result.kind, 'changes')

  const testAction = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'test',
    expectedHead,
    checkId: 'unit',
  })
  assert.equal(testAction.statusCode, 200, testAction.body)
  const testData = testAction.json().data
  assert.equal(testData.state, 'completed')
  assert.equal(testData.result.passed, true)
  assert.equal(testData.result.checkId, 'unit')
  assert.match(testData.toolId, /^TLS-/)

  const preview = await write(app, 'POST', base, {
    scope,
    actor,
    action: 'preview',
    expectedHead,
  })
  assert.equal(preview.statusCode, 200, preview.body)
  assert.equal(preview.json().data.state, 'completed')
  assert.equal(preview.json().data.result.kind, 'preview')

  // Validation and scope checks.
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

  const recentItems = services.db
    .prepare(
      "SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'project_action'",
    )
    .get(conversationId) as { count: number }
  assert.equal(Number(recentItems.count), 5)

  const toolEvents = events.filter((event) => event.type === 'studio.tool.updated')
  assert.ok(toolEvents.length >= 5)
  for (const event of toolEvents) {
    assert.deepEqual(Object.keys(event.payload).sort(), ['conversationId', 'revision', 'state', 'toolId'])
    assert.equal(event.payload.conversationId, conversationId)
  }
  assert.ok(events.some((event) => event.type === 'item.updated'))
})

test('terminals and tool-excerpts: seq/idempotency, resize/close, buffer after, redacted preview', async context => {
  const env = await setup(context)
  const { app, conversationId, scope, events } = env
  const base = `/api/v1/studio/conversations/${conversationId}/terminals`

  const created = await write(app, 'POST', base, {
    scope,
    shell: 'bash',
    cols: 100,
    rows: 30,
  })
  assert.equal(created.statusCode, 201, created.body)
  const terminal = created.json().data
  assert.match(terminal.terminalId, /^TRM-/)
  assert.equal(terminal.state, 'running')
  assert.equal(terminal.seq, 0)

  const missingHost = await write(app, 'POST', base, {
    scope,
    hostId: 'HOST-nope',
  })
  assert.equal(missingHost.statusCode, 404, missingHost.body)

  const initial = await read(app, `${base}/${terminal.terminalId}?after=0`)
  assert.equal(initial.statusCode, 200, initial.body)
  assert.equal(initial.json().data.output, '')
  assert.equal(initial.json().data.seq, 0)

  const inputKey = key('input')
  const inputBody = { seq: 0, action: 'input', data: 'npm test\n' }
  const input = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, inputBody, inputKey)
  assert.equal(input.statusCode, 200, input.body)
  assert.equal(input.json().data.seq, 1)
  assert.equal(input.json().data.state, 'running')

  // Same key + same payload replays without appending the command twice.
  const replay = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, inputBody, inputKey)
  assert.equal(replay.statusCode, 200, replay.body)
  assert.equal(replay.json().data.seq, 1)

  const staleSeq = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 0,
    action: 'input',
    data: 'ls\n',
  })
  assert.equal(staleSeq.statusCode, 409, staleSeq.body)
  assert.equal(staleSeq.json().error.code, 'VERSION_CONFLICT')

  const second = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 1,
    action: 'input',
    data: 'echo ok\n',
  })
  assert.equal(second.statusCode, 200, second.body)
  assert.equal(second.json().data.seq, 2)

  const whole = await read(app, `${base}/${terminal.terminalId}?after=0`)
  assert.equal(whole.json().data.output, 'npm test\necho ok\n')
  const suffix = await read(app, `${base}/${terminal.terminalId}?after=9`)
  assert.equal(suffix.json().data.output, 'echo ok\n')
  const beyond = await read(app, `${base}/${terminal.terminalId}?after=999`)
  assert.equal(beyond.json().data.output, '')
  const badAfter = await read(app, `${base}/${terminal.terminalId}?after=-1`)
  assert.equal(badAfter.statusCode, 400, badAfter.body)

  const resize = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 2,
    action: 'resize',
    cols: 120,
    rows: 40,
  })
  assert.equal(resize.statusCode, 200, resize.body)
  assert.equal(resize.json().data.seq, 3)

  const resizeEmpty = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 3,
    action: 'resize',
  })
  assert.equal(resizeEmpty.statusCode, 400, resizeEmpty.body)

  const closed = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 3,
    action: 'close',
  })
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
  assert.equal(closed.json().data.seq, 4)

  const afterClose = await write(app, 'POST', `${base}/${terminal.terminalId}/actions`, {
    seq: 4,
    action: 'input',
    data: 'ignored\n',
  })
  assert.equal(afterClose.statusCode, 409, afterClose.body)
  assert.equal(afterClose.json().error.code, 'INVALID_STATE_TRANSITION')

  const closedView = await read(app, `${base}/${terminal.terminalId}?after=0`)
  assert.equal(closedView.json().data.state, 'closed')
  assert.equal(closedView.json().data.seq, 4)
  assert.equal(closedView.json().data.output, 'npm test\necho ok\n')

  // Other conversation cannot read this terminal.
  const other = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create2') },
    payload: {},
  })
  const otherId = other.json().data.conversation.id as string
  const foreign = await read(app, `/api/v1/studio/conversations/${otherId}/terminals/${terminal.terminalId}`)
  assert.equal(foreign.statusCode, 404, foreign.body)

  // Tool excerpts live under the conversation.
  const excerptBase = `/api/v1/studio/conversations/${conversationId}/tool-excerpts`
  const withText = await write(app, 'POST', excerptBase, {
    scope,
    toolId: terminal.terminalId,
    revision: 4,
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

  const terminalEvents = events.filter(
    (event) => event.type === 'studio.tool.updated' && event.payload.toolId === terminal.terminalId,
  )
  assert.ok(terminalEvents.length >= 5)
  assert.ok(terminalEvents.some((event) => event.payload.state === 'closed'))
  assert.ok(terminalEvents.every((event) => event.payload.conversationId === conversationId))
})

test('SSH hosts, versioning, fingerprint test/connect, loopback forward conflicts and cleanup', async context => {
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
  assert.equal(tested.statusCode, 200, tested.body)
  const testData = tested.json().data
  assert.equal(testData.state, 'ok')
  assert.match(testData.fingerprint, /^SHA256:demo-/)
  assert.equal(testData.latencyMs, 12)
  assert.equal(testData.reason, null)
  const stored = services.db
    .prepare('SELECT fingerprint FROM studio_ssh_hosts WHERE id = ?')
    .get(host.hostId) as { fingerprint: string }
  assert.equal(stored.fingerprint, testData.fingerprint)

  const list = await read(app, hostsBase)
  const listed = list.json().data.items.find((item: any) => item.hostId === host.hostId)
  assert.equal(listed.version, 2)
  assert.equal(listed.fingerprint, testData.fingerprint)

  const connectionsBase = `/api/v1/studio/conversations/${conversationId}/ssh-connections`
  const wrongFingerprint = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 2,
    fingerprint: 'SHA256:demo-wrong',
  })
  assert.equal(wrongFingerprint.statusCode, 409, wrongFingerprint.body)
  assert.equal(wrongFingerprint.json().error.code, 'VERSION_CONFLICT')

  const staleHostConnection = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 1,
    fingerprint: testData.fingerprint,
  })
  assert.equal(staleHostConnection.statusCode, 409, staleHostConnection.body)

  const connected = await write(app, 'POST', connectionsBase, {
    scope,
    hostId: host.hostId,
    expectedVersion: 2,
    fingerprint: testData.fingerprint,
  })
  assert.equal(connected.statusCode, 201, connected.body)
  const connection = connected.json().data
  assert.match(connection.connectionId, /^SSH-/)
  assert.equal(connection.state, 'connected')

  const deleteBusyHost = await write(app, 'DELETE', `${hostsBase}/${host.hostId}`, { expectedVersion: 2 })
  assert.equal(deleteBusyHost.statusCode, 409, deleteBusyHost.body)
  assert.equal(deleteBusyHost.json().error.code, 'RESOURCE_IN_USE')

  const forwardsBase = `${connectionsBase}/${connection.connectionId}/forwards`
  const forward = await write(app, 'POST', forwardsBase, { localPort: 5432, remotePort: 5432 })
  assert.equal(forward.statusCode, 201, forward.body)
  const forwardData = forward.json().data
  assert.match(forwardData.forwardId, /^FWD-/)
  assert.equal(forwardData.state, 'active')

  const conflict = await write(app, 'POST', forwardsBase, { localPort: 5432, remotePort: 6000 })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'RESOURCE_IN_USE')

  const badLocalPort = await write(app, 'POST', forwardsBase, { localPort: 0, remotePort: 5432 })
  assert.equal(badLocalPort.statusCode, 400, badLocalPort.body)
  const badRemotePort = await write(app, 'POST', forwardsBase, { localPort: 6001, remotePort: 70000 })
  assert.equal(badRemotePort.statusCode, 400, badRemotePort.body)

  const stopped = await write(app, 'DELETE', `${forwardsBase}/${forwardData.forwardId}`, {})
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.deepEqual(stopped.json().data, { removed: true, state: 'stopped' })

  const secondForward = await write(app, 'POST', forwardsBase, { localPort: 5432, remotePort: 6000 })
  assert.equal(secondForward.statusCode, 201, secondForward.body)

  const connectionView = await read(app, `${connectionsBase}/${connection.connectionId}`)
  assert.equal(connectionView.statusCode, 200, connectionView.body)
  assert.equal(connectionView.json().data.forwards.length, 2)
  assert.equal(
    connectionView.json().data.forwards.filter((entry: any) => entry.state === 'active').length,
    1,
  )

  const disconnected = await write(app, 'DELETE', `${connectionsBase}/${connection.connectionId}`, {})
  assert.equal(disconnected.statusCode, 200, disconnected.body)
  assert.deepEqual(disconnected.json().data, { removed: true })

  const closedView = await read(app, `${connectionsBase}/${connection.connectionId}`)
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
  assert.equal(initial.indexDigest, sha256(`index:${project.id}${initial.head}`))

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
  assert.equal(commitData.indexDigest, sha256(`index:${project.id}${commitData.head}`))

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

test('Browsers: navigation revisions, records filters, selection/comment, history and close', async context => {
  const env = await setup(context)
  const { app, conversationId, scope, events } = env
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
  assert.equal(created.statusCode, 201, created.body)
  const browser = created.json().data
  assert.match(browser.browserId, /^BRW-/)
  assert.equal(browser.pageRevision, 1)
  assert.equal(browser.title, 'example.com')
  assert.equal(browser.url, 'https://example.com/orders')

  const recordsUrl = `${base}/${browser.browserId}/records`
  const initialRecords = await read(app, `${recordsUrl}?pageRevision=1&after=0`)
  assert.equal(initialRecords.statusCode, 200, initialRecords.body)
  const initialData = initialRecords.json().data
  assert.equal(initialData.records.length, 2)
  assert.deepEqual(
    initialData.records.map((record: any) => record.kind),
    ['console', 'network'],
  )
  assert.equal(initialData.records[0].level, 'info')
  assert.equal(initialData.records[0].text, 'page loaded')
  assert.equal(initialData.records[1].method, 'GET')
  assert.equal(initialData.records[1].url, 'https://example.com/orders')
  assert.equal(initialData.records[1].status, 200)
  assert.equal(initialData.records[1].durationMs, 42)
  assert.equal(initialData.nextAfter, 2)

  const networkOnly = await read(app, `${recordsUrl}?pageRevision=1&kind=network`)
  assert.equal(networkOnly.statusCode, 200, networkOnly.body)
  assert.equal(networkOnly.json().data.records.length, 1)
  assert.equal(networkOnly.json().data.records[0].kind, 'network')

  const badKind = await read(app, `${recordsUrl}?kind=bogus`)
  assert.equal(badKind.statusCode, 400, badKind.body)
  const badRevisionQuery = await read(app, `${recordsUrl}?pageRevision=0`)
  assert.equal(badRevisionQuery.statusCode, 400, badRevisionQuery.body)

  const actionsBase = `${base}/${browser.browserId}/actions`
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

  const navigated = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'navigate',
    url: 'https://example.com/pay',
  })
  assert.equal(navigated.statusCode, 200, navigated.body)
  const page2 = navigated.json().data
  assert.equal(page2.pageRevision, 2)
  assert.equal(page2.title, 'example.com')
  assert.equal(page2.url, 'https://example.com/pay')
  assert.equal(page2.state, 'open')

  const page2Records = await read(app, `${recordsUrl}?pageRevision=2&after=0`)
  assert.equal(page2Records.statusCode, 200, page2Records.body)
  const page2Data = page2Records.json().data
  assert.equal(page2Data.records.length, 2)
  assert.ok(page2Data.records.every((record: any) => record.pageRevision === 2))
  assert.equal(page2Data.records[1].url, 'https://example.com/pay')
  const page2AfterConsole = await read(app, `${recordsUrl}?pageRevision=2&after=3`)
  assert.equal(page2AfterConsole.json().data.records.length, 1)
  assert.equal(page2AfterConsole.json().data.records[0].kind, 'network')

  const page1Records = await read(app, `${recordsUrl}?pageRevision=1`)
  assert.equal(page1Records.json().data.records.length, 2)
  assert.ok(page1Records.json().data.records.every((record: any) => record.pageRevision === 1))

  const selected = await write(app, 'POST', actionsBase, {
    pageRevision: 2,
    action: 'select',
    selector: '#pay-toggle',
  })
  assert.equal(selected.statusCode, 200, selected.body)
  assert.equal(selected.json().data.pageRevision, 2)
  assert.deepEqual(selected.json().data.selection, { selector: '#pay-toggle', pageRevision: 2 })

  const missingSelector = await write(app, 'POST', actionsBase, {
    pageRevision: 2,
    action: 'select',
  })
  assert.equal(missingSelector.statusCode, 400, missingSelector.body)

  const selectionRecords = await read(app, `${recordsUrl}?kind=selection`)
  assert.equal(selectionRecords.statusCode, 200, selectionRecords.body)
  assert.equal(selectionRecords.json().data.records.length, 1)
  assert.equal(selectionRecords.json().data.records[0].selector, '#pay-toggle')

  const staleComment = await write(app, 'POST', actionsBase, {
    pageRevision: 1,
    action: 'comment',
    selector: '#pay-toggle',
    comment: 'stale',
  })
  assert.equal(staleComment.statusCode, 409, staleComment.body)
  assert.equal(staleComment.json().error.code, 'VERSION_CONFLICT')

  const missingComment = await write(app, 'POST', actionsBase, {
    pageRevision: 2,
    action: 'comment',
    selector: '#pay-toggle',
  })
  assert.equal(missingComment.statusCode, 400, missingComment.body)

  const commented = await write(app, 'POST', actionsBase, {
    pageRevision: 2,
    action: 'comment',
    selector: '#pay-toggle',
    comment: '启用在线退款',
  })
  assert.equal(commented.statusCode, 200, commented.body)
  assert.equal(commented.json().data.pageRevision, 2)
  assert.equal(commented.json().data.url, 'https://example.com/pay')

  const commentRecords = await read(app, `${recordsUrl}?kind=comment&pageRevision=2`)
  assert.equal(commentRecords.statusCode, 200, commentRecords.body)
  assert.equal(commentRecords.json().data.records.length, 1)
  assert.equal(commentRecords.json().data.records[0].comment, '启用在线退款')
  assert.equal(commentRecords.json().data.records[0].selector, '#pay-toggle')
  assert.equal(commentRecords.json().data.records[0].pageRevision, 2)

  const backed = await write(app, 'POST', actionsBase, { pageRevision: 2, action: 'back' })
  assert.equal(backed.statusCode, 200, backed.body)
  assert.equal(backed.json().data.pageRevision, 3)
  assert.equal(backed.json().data.url, 'https://example.com/orders')

  const forwarded = await write(app, 'POST', actionsBase, { pageRevision: 3, action: 'forward' })
  assert.equal(forwarded.statusCode, 200, forwarded.body)
  assert.equal(forwarded.json().data.pageRevision, 4)
  assert.equal(forwarded.json().data.url, 'https://example.com/pay')

  const refreshed = await write(app, 'POST', actionsBase, { pageRevision: 4, action: 'refresh' })
  assert.equal(refreshed.statusCode, 200, refreshed.body)
  assert.equal(refreshed.json().data.pageRevision, 5)
  assert.equal(refreshed.json().data.url, 'https://example.com/pay')

  const refreshRecords = await read(app, `${recordsUrl}?kind=console&pageRevision=5`)
  assert.equal(refreshRecords.statusCode, 200, refreshRecords.body)
  assert.ok(refreshRecords.json().data.records.some((record: any) => record.text === 'page reloaded'))

  const closed = await write(app, 'POST', actionsBase, { pageRevision: 5, action: 'close' })
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
  assert.equal(closed.json().data.pageRevision, 5)

  const afterClose = await write(app, 'POST', actionsBase, {
    pageRevision: 5,
    action: 'navigate',
    url: 'https://example.com/',
  })
  assert.equal(afterClose.statusCode, 409, afterClose.body)
  assert.equal(afterClose.json().error.code, 'INVALID_STATE_TRANSITION')

  const browserView = await read(app, `${base}/${browser.browserId}`)
  assert.equal(browserView.statusCode, 200, browserView.body)
  assert.equal(browserView.json().data.state, 'closed')

  // Other conversations cannot read the browser or its records.
  const other = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create2') },
    payload: {},
  })
  const otherId = other.json().data.conversation.id as string
  const foreignRecords = await read(
    app,
    `/api/v1/studio/conversations/${otherId}/browsers/${browser.browserId}/records`,
  )
  assert.equal(foreignRecords.statusCode, 404, foreignRecords.body)

  const browserEvents = events.filter(
    (event) => event.type === 'studio.tool.updated' && event.payload.toolId === browser.browserId,
  )
  assert.ok(browserEvents.length >= 6)
  assert.ok(browserEvents.some((event) => event.payload.state === 'closed'))
  assert.ok(browserEvents.every((event) => event.payload.conversationId === conversationId))
})
