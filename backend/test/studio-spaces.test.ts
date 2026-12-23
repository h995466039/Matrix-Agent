import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RelayDatabase } from '../src/db.js'
import { ensureStudioSpaceSchema } from '../src/studio/spaces.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const
const ENGINE_TARGET = { kind: 'engine', id: 'eng-pi', version: 1 } as const
const MODEL_TARGET = { kind: 'model', id: 'mdl-chat', version: 1 } as const

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function member(
  projectId: string,
  target: Record<string, unknown> = { ...AGENT_TARGET },
  treeMode: 'base' | 'space' = 'space',
) {
  return { projectId, target, treeMode }
}

async function setup(prefix: string) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root)
  return {
    root,
    instance,
    app: instance.app,
    services: instance.services,
    db: instance.services.db,
  }
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repoPath = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Repo`,
      path: repoPath,
      allowedHarnesses: ['PI'],
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  const project = response.json().data.project as { id: string; code: string; name: string }
  return { id: project.id, code: project.code, name: project.name, path: repoPath }
}

async function createEmptyStudio(app: TestApp, payload: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-conv') },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation as { id: string; revision: number; title: string }
}

async function postSpace(
  app: TestApp,
  payload: Record<string, unknown>,
  idemKey = key('space-create'),
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

async function createSpace(
  app: TestApp,
  payload: Record<string, unknown>,
  idemKey = key('space-create'),
) {
  const response = await postSpace(app, payload, idemKey)
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.item as any
}

async function putSpace(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idemKey = key('space-bind'),
) {
  return app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${conversationId}/space`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

async function forkConversation(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idemKey = key('fork'),
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/forks`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

async function waitForGenerationTerminal(
  app: TestApp,
  conversationId: string,
  clientId: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs
  let latest = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    latest = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      const state = data?.generation?.state
      if (state && ['completed', 'failed', 'stopped', 'interrupted'].includes(state)) {
        return data
      }
    }
    await delay(25)
  }
  assert.fail(`Timed out waiting for generation; latest=${latest}`)
}

function count(db: RelayDatabase, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { count: number | bigint }
  return Number(row.count)
}

test('ensureStudioSpaceSchema creates P1 tables and columns idempotently', () => {
  const db = new RelayDatabase(':memory:')
  try {
    ensureStudioSpaceSchema(db)
    ensureStudioSpaceSchema(db)
    for (const table of [
      'studio_spaces',
      'studio_space_members',
      'studio_conversation_spaces',
      'studio_forks',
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
    assert.deepEqual(columns('studio_spaces'), [
      'id',
      'name',
      'exchange_parent_dir',
      'exchange_dir',
      'version',
      'archived_at',
      'created_at',
      'updated_at',
    ])
    assert.deepEqual(columns('studio_space_members'), [
      'space_id',
      'project_id',
      'target_json',
      'tree_mode',
    ])
    assert.deepEqual(columns('studio_conversation_spaces'), [
      'conversation_id',
      'space_id',
      'space_version',
      'exchange_dir',
      'created_at',
      'updated_at',
    ])
    assert.deepEqual(columns('studio_forks'), [
      'conversation_id',
      'parent_id',
      'through_seq',
      'worktrees_json',
      'created_at',
    ])
  } finally {
    db.close()
  }
})

test('Studio spaces CRUD: create/list/get/patch/archive, validation and idempotency', async context => {
  const { root, instance, app, db } = await setup('relay-studio-spaces-crud-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const exchangeRoot = path.join(root, 'exchange-root')
  const createPayload = {
    name: '订单与支付',
    exchangeParentDir: exchangeRoot,
    members: [
      member(orders.id, { ...AGENT_TARGET }, 'space'),
      member(pay.id, { ...ENGINE_TARGET }, 'base'),
    ],
  }

  const missingKey = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    payload: createPayload,
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const createKey = key('create-main')
  const createdResponse = await postSpace(app, createPayload, createKey)
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data.item
  assert.match(created.id, /^SPC-/)
  assert.equal(created.name, '订单与支付')
  assert.equal(created.version, 1)
  assert.equal(created.exchangeParentDir, path.resolve(exchangeRoot))
  assert.equal(created.exchangeDir, path.join(path.resolve(exchangeRoot), created.id, 'exchange'))
  assert.equal(created.archivedAt, null)
  assert.deepEqual(created.members, [
    { projectId: orders.id, target: AGENT_TARGET, treeMode: 'space' },
    { projectId: pay.id, target: ENGINE_TARGET, treeMode: 'base' },
  ])
  assert.equal(fs.existsSync(created.exchangeDir), true)

  const replay = await postSpace(app, createPayload, createKey)
  assert.equal(replay.statusCode, 201, replay.body)
  assert.deepEqual(replay.json().data.item, created)
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM studio_spaces'), 1)
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM studio_space_members'), 2)

  const reused = await postSpace(app, { ...createPayload, name: '另一个空间' }, createKey)
  assert.equal(reused.statusCode, 409, reused.body)
  assert.equal(reused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const list = await app.inject({ method: 'GET', url: '/api/v1/studio/spaces' })
  assert.equal(list.statusCode, 200, list.body)
  const listData = list.json().data
  assert.equal(listData.nextCursor, null)
  assert.equal(listData.items.length, 1)
  assert.deepEqual(listData.items[0], created)

  const fetched = await app.inject({ method: 'GET', url: `/api/v1/studio/spaces/${created.id}` })
  assert.equal(fetched.statusCode, 200, fetched.body)
  assert.deepEqual(fetched.json().data.item, created)

  const missing = await app.inject({ method: 'GET', url: '/api/v1/studio/spaces/SPC-missing' })
  assert.equal(missing.statusCode, 404, missing.body)
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND')

  const patchNoKey = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    payload: { expectedVersion: 1, name: '改名' },
  })
  assert.equal(patchNoKey.statusCode, 400, patchNoKey.body)

  const patchEmpty = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    headers: { 'idempotency-key': key('patch-empty') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(patchEmpty.statusCode, 400, patchEmpty.body)
  assert.equal(patchEmpty.json().error.code, 'VALIDATION_ERROR')

  const patchStale = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    headers: { 'idempotency-key': key('patch-stale') },
    payload: { expectedVersion: 9, name: '过期' },
  })
  assert.equal(patchStale.statusCode, 409, patchStale.body)
  assert.equal(patchStale.json().error.code, 'VERSION_CONFLICT')

  const patchBadTarget = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    headers: { 'idempotency-key': key('patch-bad-target') },
    payload: {
      expectedVersion: 1,
      members: [member(orders.id, { ...MODEL_TARGET }, 'space')],
    },
  })
  assert.equal(patchBadTarget.statusCode, 422, patchBadTarget.body)
  assert.equal(patchBadTarget.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const unchanged = await app.inject({ method: 'GET', url: `/api/v1/studio/spaces/${created.id}` })
  assert.equal(unchanged.json().data.item.version, 1)
  assert.equal(unchanged.json().data.item.members.length, 2)

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    headers: { 'idempotency-key': key('patch-ok') },
    payload: {
      expectedVersion: 1,
      name: '支付专用',
      members: [member(pay.id, { ...AGENT_TARGET }, 'base')],
    },
  })
  assert.equal(patched.statusCode, 200, patched.body)
  const patchedItem = patched.json().data.item
  assert.equal(patchedItem.version, 2)
  assert.equal(patchedItem.name, '支付专用')
  assert.equal(patchedItem.exchangeDir, created.exchangeDir)
  assert.deepEqual(patchedItem.members, [
    { projectId: pay.id, target: AGENT_TARGET, treeMode: 'base' },
  ])

  const nameOnly = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${created.id}`,
    headers: { 'idempotency-key': key('patch-name-only') },
    payload: { expectedVersion: 2, name: '支付与对账' },
  })
  assert.equal(nameOnly.statusCode, 200, nameOnly.body)
  assert.equal(nameOnly.json().data.item.version, 3)
  assert.deepEqual(nameOnly.json().data.item.members, patchedItem.members)

  const second = await createSpace(app, {
    name: '待归档空间',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })
  assert.notEqual(second.exchangeDir, created.exchangeDir)
  assert.equal(fs.existsSync(second.exchangeDir), true)

  const deleteNoVersion = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${second.id}`,
    headers: { 'idempotency-key': key('delete-no-version') },
  })
  assert.equal(deleteNoVersion.statusCode, 400, deleteNoVersion.body)
  assert.equal(deleteNoVersion.json().error.code, 'VALIDATION_ERROR')

  const deleteStale = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${second.id}`,
    headers: { 'idempotency-key': key('delete-stale') },
    payload: { expectedVersion: 9 },
  })
  assert.equal(deleteStale.statusCode, 409, deleteStale.body)
  assert.equal(deleteStale.json().error.code, 'VERSION_CONFLICT')

  const archived = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${second.id}?expectedVersion=1`,
    headers: { 'idempotency-key': key('delete-ok') },
  })
  assert.equal(archived.statusCode, 200, archived.body)
  const archivedData = archived.json().data
  assert.equal(archivedData.removed, true)
  assert.equal(archivedData.item.id, second.id)
  assert.equal(archivedData.item.version, 2)
  assert.equal(typeof archivedData.item.archivedAt, 'string')

  const listAfterArchive = await app.inject({ method: 'GET', url: '/api/v1/studio/spaces' })
  assert.deepEqual(
    listAfterArchive.json().data.items.map((item: any) => item.id),
    [created.id],
  )
  const archivedGet = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/spaces/${second.id}`,
  })
  assert.equal(archivedGet.statusCode, 200, archivedGet.body)
  assert.equal(archivedGet.json().data.item.archivedAt, archivedData.item.archivedAt)

  const deleteAgain = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${second.id}`,
    headers: { 'idempotency-key': key('delete-again') },
    payload: { expectedVersion: 2 },
  })
  assert.equal(deleteAgain.statusCode, 409, deleteAgain.body)
  assert.equal(deleteAgain.json().error.code, 'INVALID_STATE_TRANSITION')

  const patchArchived = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/spaces/${second.id}`,
    headers: { 'idempotency-key': key('patch-archived') },
    payload: { expectedVersion: 2, name: '不能改' },
  })
  assert.equal(patchArchived.statusCode, 409, patchArchived.body)
})

test('Studio space validation rejects relative, linked, overlapping paths and invalid members/targets', async context => {
  const { root, instance, app, db } = await setup('relay-studio-spaces-validation-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const exchangeRoot = path.join(root, 'exchange-root')
  const validPayload = {
    name: '校验空间',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  }

  const relative = await postSpace(app, {
    ...validPayload,
    exchangeParentDir: 'relative/exchange-root',
  })
  assert.equal(relative.statusCode, 400, relative.body)
  assert.equal(relative.json().error.code, 'PATH_NOT_ALLOWED')

  const overlapRepo = await postSpace(app, {
    ...validPayload,
    exchangeParentDir: orders.path,
  })
  assert.equal(overlapRepo.statusCode, 400, overlapRepo.body)
  assert.equal(overlapRepo.json().error.code, 'PATH_NOT_ALLOWED')

  const withParentSegment = await postSpace(app, {
    ...validPayload,
    exchangeParentDir: `${exchangeRoot}${path.sep}..${path.sep}exchange-root`,
  })
  assert.equal(withParentSegment.statusCode, 400, withParentSegment.body)
  assert.equal(withParentSegment.json().error.code, 'PATH_NOT_ALLOWED')

  const first = await createSpace(app, validPayload)

  const overlapSpace = await postSpace(app, {
    ...validPayload,
    exchangeParentDir: first.exchangeDir,
  })
  assert.equal(overlapSpace.statusCode, 400, overlapSpace.body)
  assert.equal(overlapSpace.json().error.code, 'PATH_NOT_ALLOWED')

  const realDir = path.join(root, 'real-exchange')
  const linkDir = path.join(root, 'link-exchange')
  fs.mkdirSync(realDir, { recursive: true })
  let linked = false
  try {
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {
    linked = false
  }
  if (linked) {
    const symlinkParent = await postSpace(app, {
      ...validPayload,
      exchangeParentDir: linkDir,
    })
    assert.equal(symlinkParent.statusCode, 400, symlinkParent.body)
    assert.equal(symlinkParent.json().error.code, 'PATH_NOT_ALLOWED')
  }

  const modelTarget = await postSpace(app, {
    ...validPayload,
    name: '模型目标',
    exchangeParentDir: path.join(root, 'exchange-model'),
    members: [member(orders.id, { ...MODEL_TARGET }, 'space')],
  })
  assert.equal(modelTarget.statusCode, 422, modelTarget.body)
  assert.equal(modelTarget.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const wrongVersion = await postSpace(app, {
    ...validPayload,
    name: '版本错误',
    exchangeParentDir: path.join(root, 'exchange-version'),
    members: [member(orders.id, { kind: 'agent', id: 'ag-qh', version: 99 }, 'space')],
  })
  assert.equal(wrongVersion.statusCode, 422, wrongVersion.body)
  assert.equal(wrongVersion.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const unknownProject = await postSpace(app, {
    ...validPayload,
    name: '未知项目',
    exchangeParentDir: path.join(root, 'exchange-project'),
    members: [member('PRJ-NOPE', { ...AGENT_TARGET }, 'space')],
  })
  assert.equal(unknownProject.statusCode, 422, unknownProject.body)
  assert.equal(unknownProject.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const duplicate = await postSpace(app, {
    ...validPayload,
    name: '重复项目',
    exchangeParentDir: path.join(root, 'exchange-duplicate'),
    members: [
      member(orders.id, { ...AGENT_TARGET }, 'space'),
      member(orders.id, { ...ENGINE_TARGET }, 'base'),
    ],
  })
  assert.equal(duplicate.statusCode, 400, duplicate.body)
  assert.equal(duplicate.json().error.code, 'VALIDATION_ERROR')

  const emptyMembers = await postSpace(app, {
    ...validPayload,
    name: '空成员',
    members: [],
  })
  assert.equal(emptyMembers.statusCode, 400, emptyMembers.body)
  assert.equal(emptyMembers.json().error.code, 'VALIDATION_ERROR')

  const badTreeMode = await postSpace(app, {
    ...validPayload,
    name: '树模式',
    members: [{ projectId: orders.id, target: { ...AGENT_TARGET }, treeMode: 'main' }],
  })
  assert.equal(badTreeMode.statusCode, 400, badTreeMode.body)
  assert.equal(badTreeMode.json().error.code, 'VALIDATION_ERROR')

  const longName = await postSpace(app, {
    ...validPayload,
    name: 'x'.repeat(121),
  })
  assert.equal(longName.statusCode, 400, longName.body)
  assert.equal(longName.json().error.code, 'VALIDATION_ERROR')

  const unknownField = await postSpace(app, {
    ...validPayload,
    extra: true,
  })
  assert.equal(unknownField.statusCode, 400, unknownField.body)

  db.prepare(
    "UPDATE studio_targets SET enabled = 0 WHERE kind = 'agent' AND id = 'ag-qh' AND version = 1",
  ).run()
  const disabledTarget = await postSpace(app, {
    ...validPayload,
    name: '停用目标',
    exchangeParentDir: path.join(root, 'exchange-disabled'),
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })
  assert.equal(disabledTarget.statusCode, 422, disabledTarget.body)
  assert.equal(disabledTarget.json().error.code, 'TARGET_SCOPE_MISMATCH')

  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM studio_spaces'), 1)
  assert.equal(
    count(db, 'SELECT COUNT(*) AS count FROM studio_space_members WHERE space_id = ?', first.id),
    1,
  )
})

test('PUT conversation space binds missing projects, reuses Mission and exits cleanly', async context => {
  const { root, instance, app, db } = await setup('relay-studio-space-bind-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const space = await createSpace(app, {
    name: '订单与支付',
    exchangeParentDir: path.join(root, 'exchange-root'),
    members: [
      member(orders.id, { ...AGENT_TARGET }, 'space'),
      member(pay.id, { ...ENGINE_TARGET }, 'base'),
    ],
  })

  const empty = await createEmptyStudio(app)
  assert.equal(empty.revision, 0)

  const missingKey = await app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${empty.id}/space`,
    payload: { expectedConversationRevision: 0, space: { id: space.id, version: 1 } },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const staleRevision = await putSpace(app, empty.id, {
    expectedConversationRevision: 5,
    space: { id: space.id, version: 1 },
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'VERSION_CONFLICT')

  const staleSpaceVersion = await putSpace(app, empty.id, {
    expectedConversationRevision: 0,
    space: { id: space.id, version: 9 },
  })
  assert.equal(staleSpaceVersion.statusCode, 409, staleSpaceVersion.body)
  assert.equal(staleSpaceVersion.json().error.code, 'VERSION_CONFLICT')

  const missingSpace = await putSpace(app, empty.id, {
    expectedConversationRevision: 0,
    space: { id: 'SPC-missing', version: 1 },
  })
  assert.equal(missingSpace.statusCode, 404, missingSpace.body)
  assert.equal(missingSpace.json().error.code, 'RESOURCE_NOT_FOUND')

  const bindKey = key('bind-main')
  const bound = await putSpace(
    app,
    empty.id,
    { expectedConversationRevision: 0, space: { id: space.id, version: 1 } },
    bindKey,
  )
  assert.equal(bound.statusCode, 200, bound.body)
  const boundData = bound.json().data
  assert.equal(boundData.conversation.id, empty.id)
  assert.equal(boundData.conversation.revision, 1)
  assert.equal(boundData.conversation.kind, 'team')
  assert.equal(boundData.conversation.state, 'active')
  assert.equal(boundData.conversation.primaryProjectId, orders.id)
  assert.equal(boundData.conversation.spaceId, space.id)
  assert.ok(boundData.conversation.activeMissionId)
  assert.equal(boundData.space.id, space.id)
  assert.equal(boundData.space.version, 1)
  assert.equal(boundData.space.exchangeDir, space.exchangeDir)
  assert.equal(boundData.members.length, 2)

  const ordersMember = boundData.members.find((entry: any) => entry.projectId === orders.id)
  const payMember = boundData.members.find((entry: any) => entry.projectId === pay.id)
  assert.ok(ordersMember)
  assert.ok(payMember)
  assert.equal(ordersMember.displayName, '青禾')
  assert.equal(ordersMember.roleLabel, 'ORDERS')
  assert.equal(ordersMember.projectCode, 'ORDERS')
  assert.equal(
    ordersMember.customAgentId,
    db.prepare("SELECT id FROM custom_agents WHERE id = 'ag-qh'").get() ? 'ag-qh' : null,
  )
  assert.equal(payMember.displayName, 'Pi')
  assert.equal(payMember.roleLabel, 'PAY')
  assert.equal(payMember.customAgentId, null)

  const bindingRow = db
    .prepare('SELECT * FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(empty.id) as any
  assert.equal(bindingRow.space_id, space.id)
  assert.equal(Number(bindingRow.space_version), 1)
  assert.equal(bindingRow.exchange_dir, space.exchangeDir)

  const missionLink = db
    .prepare(
      "SELECT mission_id FROM mission_links WHERE work_conversation_id = ? AND owner = 'v5'",
    )
    .get(empty.id) as { mission_id: string }
  assert.equal(missionLink.mission_id, boundData.conversation.activeMissionId)
  const missionRow = db
    .prepare('SELECT * FROM missions WHERE id = ?')
    .get(missionLink.mission_id) as any
  assert.equal(missionRow.space_id, space.id)
  assert.deepEqual(JSON.parse(missionRow.project_ids_json).sort(), [orders.id, pay.id].sort())

  const items = db
    .prepare(
      'SELECT * FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC',
    )
    .all(empty.id) as any[]
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'system')
  assert.equal(items[0].source_type, 'space_binding')
  assert.equal(items[0].source_id, space.id)
  assert.equal(JSON.parse(items[0].payload_json).spaceId, space.id)
  assert.equal(JSON.parse(items[0].payload_json).spaceVersion, 1)

  const projection = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${empty.id}`,
  })
  assert.equal(projection.statusCode, 200, projection.body)
  assert.ok(
    projection
      .json()
      .data.items.some((item: any) => item.sourceType === 'space_binding' && item.kind === 'system'),
  )

  const replayed = await putSpace(
    app,
    empty.id,
    { expectedConversationRevision: 0, space: { id: space.id, version: 1 } },
    bindKey,
  )
  assert.equal(replayed.statusCode, 200, replayed.body)
  assert.deepEqual(replayed.json().data, boundData)
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ?',
      empty.id,
    ),
    1,
  )

  // A second conversation already linked to PAY through attachProjects keeps its
  // primary project and Mission when binding the same space adds ORDERS.
  const attached = await createEmptyStudio(app)
  const attachResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${attached.id}/projects`,
    headers: { 'idempotency-key': key('attach') },
    payload: {
      expectedConversationRevision: 0,
      projectIds: [pay.id],
      purpose: '核对支付回调',
    },
  })
  assert.equal(attachResponse.statusCode, 200, attachResponse.body)
  const attachData = attachResponse.json().data
  assert.equal(attachData.conversation.revision, 1)
  assert.equal(attachData.conversation.primaryProjectId, pay.id)
  const existingMissionId = attachData.conversation.activeMissionId
  assert.ok(existingMissionId)

  const bindAttached = await putSpace(app, attached.id, {
    expectedConversationRevision: 1,
    space: { id: space.id, version: 1 },
  })
  assert.equal(bindAttached.statusCode, 200, bindAttached.body)
  const attachedData = bindAttached.json().data
  assert.equal(attachedData.conversation.revision, 2)
  assert.equal(attachedData.conversation.kind, 'team')
  assert.equal(attachedData.conversation.primaryProjectId, pay.id)
  assert.equal(attachedData.conversation.activeMissionId, existingMissionId)
  assert.equal(attachedData.members.length, 2)
  const addedOrders = attachedData.members.find((entry: any) => entry.projectId === orders.id)
  assert.ok(addedOrders)
  assert.equal(addedOrders.displayName, '青禾')
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM mission_links WHERE work_conversation_id = ?',
      attached.id,
    ),
    1,
  )
  const updatedMission = db
    .prepare('SELECT project_ids_json FROM missions WHERE id = ?')
    .get(existingMissionId) as { project_ids_json: string }
  assert.deepEqual(
    JSON.parse(updatedMission.project_ids_json).sort(),
    [orders.id, pay.id].sort(),
  )
  assert.equal(
    count(
      db,
      "SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'space_binding'",
      attached.id,
    ),
    1,
  )

  const exitResponse = await putSpace(app, attached.id, {
    expectedConversationRevision: 2,
    space: null,
  })
  assert.equal(exitResponse.statusCode, 200, exitResponse.body)
  const exitData = exitResponse.json().data
  assert.equal(exitData.space, null)
  assert.equal(exitData.conversation.id, attached.id)
  assert.equal(exitData.conversation.spaceId, null)
  assert.equal(exitData.conversation.revision, 3)
  assert.equal(exitData.members.length, 2)
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM studio_conversation_spaces WHERE conversation_id = ?',
      attached.id,
    ),
    0,
  )
  const conversationRow = db
    .prepare('SELECT space_id FROM work_conversations WHERE id = ?')
    .get(attached.id) as { space_id: string | null }
  assert.equal(conversationRow.space_id, null)
})

test('PUT conversation space guards pending work, legacy conversations, archived spaces and read-only conversations', async context => {
  const { root, instance, app, db } = await setup('relay-studio-space-conflicts-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const exchangeRoot = path.join(root, 'exchange-root')
  const space = await createSpace(app, {
    name: '冲突空间',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })

  const pendingConversation = await createEmptyStudio(app)
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO user_input_queue(id, work_conversation_id, client_id, body, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('INP-pending-space', pendingConversation.id, 'pending-input', '排队中的工作', now, now)

  const blocked = await putSpace(app, pendingConversation.id, {
    expectedConversationRevision: 0,
    space: { id: space.id, version: 1 },
  })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(blocked.json().error.code, 'RESOURCE_IN_USE')
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM studio_conversation_spaces WHERE conversation_id = ?',
      pendingConversation.id,
    ),
    0,
  )
  assert.equal(
    (db.prepare('SELECT revision FROM work_conversations WHERE id = ?').get(pendingConversation.id) as { revision: number }).revision,
    0,
  )

  db.prepare("UPDATE user_input_queue SET state = 'applied' WHERE id = 'INP-pending-space'").run()
  const unblocked = await putSpace(app, pendingConversation.id, {
    expectedConversationRevision: 0,
    space: { id: space.id, version: 1 },
  })
  assert.equal(unblocked.statusCode, 200, unblocked.body)
  assert.equal(unblocked.json().data.conversation.revision, 1)

  const legacyResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': key('legacy-create') },
    payload: { projectId: orders.id, title: '旧版会话' },
  })
  assert.equal(legacyResponse.statusCode, 201, legacyResponse.body)
  const legacyId = legacyResponse.json().data.conversation.id
  const legacyBind = await putSpace(app, legacyId, {
    expectedConversationRevision: 0,
    space: null,
  })
  assert.equal(legacyBind.statusCode, 409, legacyBind.body)
  assert.equal(legacyBind.json().error.code, 'CONVERSATION_MODE_MISMATCH')
  const legacyFork = await forkConversation(app, legacyId, {
    expectedConversationRevision: 0,
    throughSeq: 1,
  })
  assert.equal(legacyFork.statusCode, 409, legacyFork.body)
  assert.equal(legacyFork.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const archivedSpace = await createSpace(app, {
    name: '待归档',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })
  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${archivedSpace.id}`,
    headers: { 'idempotency-key': key('delete-archived-space') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  const freshConversation = await createEmptyStudio(app)
  const bindArchived = await putSpace(app, freshConversation.id, {
    expectedConversationRevision: 0,
    space: { id: archivedSpace.id, version: 2 },
  })
  assert.equal(bindArchived.statusCode, 409, bindArchived.body)
  assert.equal(bindArchived.json().error.code, 'RESOURCE_IN_USE')

  db.prepare(
    "UPDATE work_conversations SET state = 'archived', archived_at = ? WHERE id = ?",
  ).run(now, freshConversation.id)
  const readOnly = await putSpace(app, freshConversation.id, {
    expectedConversationRevision: 0,
    space: null,
  })
  assert.equal(readOnly.statusCode, 409, readOnly.body)
  assert.equal(readOnly.json().error.code, 'CONVERSATION_READ_ONLY')
})

test('DELETE /studio/spaces protects bound in-flight conversations then archives and unbinds', async context => {
  const { root, instance, app, db } = await setup('relay-studio-space-delete-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const exchangeRoot = path.join(root, 'exchange-root')

  const space = await createSpace(app, {
    name: '在用空间',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })
  const conversation = await createEmptyStudio(app)
  const bound = await putSpace(app, conversation.id, {
    expectedConversationRevision: 0,
    space: { id: space.id, version: 1 },
  })
  assert.equal(bound.statusCode, 200, bound.body)

  const protectedDelete = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${space.id}`,
    headers: { 'idempotency-key': key('delete-protected') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(protectedDelete.statusCode, 409, protectedDelete.body)
  assert.equal(protectedDelete.json().error.code, 'RESOURCE_IN_USE')
  assert.deepEqual(
    protectedDelete.json().error.details.conversationIds,
    [conversation.id],
  )

  const stillThere = await app.inject({ method: 'GET', url: `/api/v1/studio/spaces/${space.id}` })
  assert.equal(stillThere.statusCode, 200, stillThere.body)
  assert.equal(stillThere.json().data.item.archivedAt, null)
  assert.equal(stillThere.json().data.item.version, 1)

  const exited = await putSpace(app, conversation.id, {
    expectedConversationRevision: 1,
    space: null,
  })
  assert.equal(exited.statusCode, 200, exited.body)
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM studio_conversation_spaces WHERE conversation_id = ?',
      conversation.id,
    ),
    0,
  )

  const archived = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${space.id}`,
    headers: { 'idempotency-key': key('delete-after-exit') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(archived.statusCode, 200, archived.body)
  assert.equal(archived.json().data.removed, true)
  assert.equal(archived.json().data.item.archivedAt !== null, true)

  // A bound conversation whose active mission was cleared can be unbound by delete.
  const spaceTwo = await createSpace(app, {
    name: '无在途任务空间',
    exchangeParentDir: exchangeRoot,
    members: [member(orders.id, { ...AGENT_TARGET }, 'space')],
  })
  const conversationTwo = await createEmptyStudio(app)
  const boundTwo = await putSpace(app, conversationTwo.id, {
    expectedConversationRevision: 0,
    space: { id: spaceTwo.id, version: 1 },
  })
  assert.equal(boundTwo.statusCode, 200, boundTwo.body)
  db.prepare('UPDATE work_conversations SET active_mission_id = NULL WHERE id = ?').run(
    conversationTwo.id,
  )
  const deleteTwo = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/spaces/${spaceTwo.id}`,
    headers: { 'idempotency-key': key('delete-two') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(deleteTwo.statusCode, 200, deleteTwo.body)
  assert.equal(deleteTwo.json().data.removed, true)
  assert.equal(deleteTwo.json().data.item.version, 2)
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM studio_conversation_spaces WHERE conversation_id = ?',
      conversationTwo.id,
    ),
    0,
  )
  const rowTwo = db
    .prepare('SELECT space_id, revision FROM work_conversations WHERE id = ?')
    .get(conversationTwo.id) as { space_id: string | null; revision: number }
  assert.equal(rowTwo.space_id, null)
  assert.equal(Number(rowTwo.revision), 2)

  const deleteMissing = await app.inject({
    method: 'DELETE',
    url: '/api/v1/studio/spaces/SPC-missing',
    headers: { 'idempotency-key': key('delete-missing') },
    payload: { expectedVersion: 1 },
  })
  assert.equal(deleteMissing.statusCode, 404, deleteMissing.body)
  assert.equal(deleteMissing.json().error.code, 'RESOURCE_NOT_FOUND')
})

test('POST forks copies public completed history, rebuilds members/Mission and records worktrees without git changes', async context => {
  const { root, instance, app, db } = await setup('relay-studio-forks-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const space = await createSpace(app, {
    name: '派生空间',
    exchangeParentDir: path.join(root, 'exchange-root'),
    members: [
      member(orders.id, { ...AGENT_TARGET }, 'space'),
      member(pay.id, { ...ENGINE_TARGET }, 'base'),
    ],
  })
  const source = await createEmptyStudio(app, { title: '订单排查' })
  const bound = await putSpace(app, source.id, {
    expectedConversationRevision: 0,
    space: { id: space.id, version: 1 },
  })
  assert.equal(bound.statusCode, 200, bound.body)
  const boundConversation = bound.json().data.conversation
  assert.equal(boundConversation.revision, 1)
  const sourceMissionId = boundConversation.activeMissionId as string
  assert.ok(sourceMissionId)

  const submit = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${source.id}/inputs`,
    headers: { 'idempotency-key': key('fork-input') },
    payload: {
      expectedConversationRevision: 1,
      input: {
        clientId: 'fork-client-1',
        body: '为什么重试失败？',
        target: { ...MODEL_TARGET },
        route: 'reply',
        projectIds: [],
      },
    },
  })
  assert.equal(submit.statusCode, 202, submit.body)
  const receipt = await waitForGenerationTerminal(app, source.id, 'fork-client-1')
  assert.equal(receipt.generation.state, 'completed')
  const replyItem = db
    .prepare(
      "SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'studio_reply'",
    )
    .get(source.id) as any
  assert.ok(replyItem)
  assert.ok(String(replyItem.body ?? '').length > 0)

  const sourceRevision = Number(
    (db.prepare('SELECT revision FROM work_conversations WHERE id = ?').get(source.id) as {
      revision: number
    }).revision,
  )
  assert.equal(sourceRevision, 2)

  // Insert additional items to verify filtering by visibility/completion and kind.
  const insertExtra = (
    seq: number,
    kind: string,
    sourceType: string,
    body: string,
    payload: Record<string, unknown>,
  ) => {
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO work_conversation_items(
        id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
        payload_json, item_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'user', ?, ?, 0, ?, ?)`,
    ).run(
      `ITM-extra-${seq}`,
      source.id,
      seq,
      kind,
      sourceType,
      `test:extra:${seq}`,
      body,
      JSON.stringify(payload),
      now,
      now,
    )
  }
  insertExtra(4, 'activity', 'attempt_activity', 'tool running', { state: 'running' })
  insertExtra(5, 'message', 'attempt_reply', 'partial output', { state: 'partial' })
  insertExtra(6, 'plan', 'plan_proposal', 'Plan body', {})
  insertExtra(7, 'system', 'member_include', 'system note', {})

  const missingKey = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${source.id}/forks`,
    payload: { expectedConversationRevision: sourceRevision, throughSeq: 2 },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const zeroSeq = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision,
    throughSeq: 0,
  })
  assert.equal(zeroSeq.statusCode, 400, zeroSeq.body)
  assert.equal(zeroSeq.json().error.code, 'VALIDATION_ERROR')

  const beyond = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision,
    throughSeq: 8,
  })
  assert.equal(beyond.statusCode, 400, beyond.body)
  assert.equal(beyond.json().error.code, 'VALIDATION_ERROR')

  const staleRevision = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision - 1,
    throughSeq: 2,
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'VERSION_CONFLICT')

  const onlySystem = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision,
    throughSeq: 1,
  })
  assert.equal(onlySystem.statusCode, 400, onlySystem.body)
  assert.equal(onlySystem.json().error.code, 'VALIDATION_ERROR')

  const sourceMembers = db
    .prepare(
      'SELECT * FROM work_conversation_members WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all(source.id) as any[]
  assert.equal(sourceMembers.length, 2)

  const forkAKey = key('fork-a')
  const forkAResponse = await forkConversation(
    app,
    source.id,
    { expectedConversationRevision: sourceRevision, throughSeq: 2 },
    forkAKey,
  )
  assert.equal(forkAResponse.statusCode, 201, forkAResponse.body)
  const forkA = forkAResponse.json().data
  assert.match(forkA.conversation.id, /^CNV-/)
  assert.notEqual(forkA.conversation.id, source.id)
  assert.equal(forkA.parentId, source.id)
  assert.equal(forkA.throughSeq, 2)
  assert.deepEqual(forkA.worktrees, [])
  assert.equal(forkA.conversation.title, '订单排查 · fork')
  assert.equal(forkA.conversation.titleEn, '订单排查 · fork')
  assert.equal(forkA.conversation.kind, 'team')
  assert.equal(forkA.conversation.state, 'active')
  assert.equal(forkA.conversation.revision, 1)
  assert.equal(forkA.conversation.primaryProjectId, sourceMembers[0].project_id)
  assert.equal(forkA.conversation.spaceId, null)
  assert.ok(forkA.conversation.activeMissionId)
  assert.notEqual(forkA.conversation.activeMissionId, sourceMissionId)

  const forkAItems = db
    .prepare(
      'SELECT * FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC',
    )
    .all(forkA.conversation.id) as any[]
  assert.equal(forkAItems.length, 1)
  assert.equal(Number(forkAItems[0].seq), 1)
  assert.equal(forkAItems[0].kind, 'message')
  assert.equal(forkAItems[0].source_type, 'studio_user')
  assert.equal(forkAItems[0].body, '为什么重试失败？')
  assert.equal(forkAItems[0].source_id, null)
  assert.ok(String(forkAItems[0].source_key).startsWith('fork:'))
  assert.equal(Number(forkAItems[0].item_revision), 0)

  const forkAMembers = db
    .prepare(
      'SELECT * FROM work_conversation_members WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all(forkA.conversation.id) as any[]
  assert.equal(forkAMembers.length, 2)
  for (const [index, memberRow] of forkAMembers.entries()) {
    const original = sourceMembers[index]
    assert.notEqual(memberRow.id, original.id)
    assert.equal(memberRow.project_id, original.project_id)
    assert.equal(memberRow.display_name, original.display_name)
    assert.equal(memberRow.role_label, original.role_label)
    assert.equal(memberRow.custom_agent_id, original.custom_agent_id)
    assert.equal(memberRow.state, 'active')
  }

  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM studio_conversations WHERE cid = ?',
      forkA.conversation.id,
    ),
    1,
  )
  const forkLink = db
    .prepare('SELECT * FROM mission_links WHERE work_conversation_id = ?')
    .get(forkA.conversation.id) as any
  assert.equal(Number(forkLink.episode), 1)
  assert.equal(forkLink.owner, 'v5')
  assert.equal(forkLink.mission_id, forkA.conversation.activeMissionId)
  const forkMission = db
    .prepare('SELECT * FROM missions WHERE id = ?')
    .get(forkLink.mission_id) as any
  assert.equal(forkMission.space_id, null)
  assert.deepEqual(
    JSON.parse(forkMission.project_ids_json).sort(),
    [orders.id, pay.id].sort(),
  )
  const forkRow = db
    .prepare('SELECT * FROM studio_forks WHERE conversation_id = ?')
    .get(forkA.conversation.id) as any
  assert.equal(forkRow.parent_id, source.id)
  assert.equal(Number(forkRow.through_seq), 2)
  assert.deepEqual(JSON.parse(forkRow.worktrees_json), [])

  const replay = await forkConversation(
    app,
    source.id,
    { expectedConversationRevision: sourceRevision, throughSeq: 2 },
    forkAKey,
  )
  assert.equal(replay.statusCode, 201, replay.body)
  assert.deepEqual(replay.json().data, forkA)
  assert.equal(
    count(db, 'SELECT COUNT(*) AS count FROM studio_forks WHERE conversation_id = ?', forkA.conversation.id),
    1,
  )

  const reusedKey = await forkConversation(
    app,
    source.id,
    { expectedConversationRevision: sourceRevision, throughSeq: 3 },
    forkAKey,
  )
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const forkBResponse = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision,
    throughSeq: 7,
    title: '验证另一种退避策略',
  })
  assert.equal(forkBResponse.statusCode, 201, forkBResponse.body)
  const forkB = forkBResponse.json().data
  assert.equal(forkB.conversation.title, '验证另一种退避策略')
  assert.equal(forkB.throughSeq, 7)
  const forkBItems = db
    .prepare(
      'SELECT * FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC',
    )
    .all(forkB.conversation.id) as any[]
  assert.deepEqual(
    forkBItems.map((item) => [Number(item.seq), item.kind, item.source_type]),
    [
      [1, 'message', 'studio_user'],
      [2, 'message', 'studio_reply'],
      [3, 'plan', 'plan_proposal'],
    ],
  )
  assert.equal(forkBItems[0].body, '为什么重试失败？')
  assert.equal(forkBItems[1].body, replyItem.body)
  assert.equal(forkBItems[2].body, 'Plan body')
  for (const item of forkBItems) {
    assert.equal(item.source_id, null)
    assert.ok(String(item.source_key).startsWith('fork:'))
    assert.equal(Number(item.item_revision), 0)
  }
  // Source timeline is untouched by forks, and no extra fork system item is appended.
  assert.equal(
    count(
      db,
      'SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ?',
      source.id,
    ),
    7,
  )
  assert.equal(
    count(
      db,
      "SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'fork'",
      forkB.conversation.id,
    ),
    0,
  )

  // Projection reads cleanly for the forked conversation.
  const forkProjection = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${forkB.conversation.id}`,
  })
  assert.equal(forkProjection.statusCode, 200, forkProjection.body)
  const projectionData = forkProjection.json().data
  assert.equal(projectionData.conversation.id, forkB.conversation.id)
  assert.equal(projectionData.items.length, 3)

  // Record an active harness binding and a retired one on the source; only the
  // active binding contributes a worktree descriptor and no git state changes.
  const ordersMember = sourceMembers.find((entry) => entry.project_id === orders.id)
  const paySourceMember = sourceMembers.find((entry) => entry.project_id === pay.id)
  assert.ok(ordersMember)
  assert.ok(paySourceMember)
  const fakeWorktree = path.join(root, 'worktrees', 'orders-fork-src')
  const now = new Date().toISOString()
  const insertBinding = (
    id: string,
    memberId: string,
    projectId: string,
    state: string,
    worktreePath: string | null,
    branch: string | null,
  ) => {
    db.prepare(
      `INSERT INTO harness_bindings(
        id, work_conversation_id, member_id, project_id, harness, native_session_id, protocol,
        engine_version, config_snapshot_json, last_attempt_id, worktree_path, branch, base_commit,
        head_commit, state, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, 'PI', NULL, '', '', '{}', NULL, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      source.id,
      memberId,
      projectId,
      worktreePath,
      branch,
      worktreePath ? 'base123' : null,
      worktreePath ? 'head456' : null,
      state,
      now,
      now,
    )
  }
  insertBinding(
    'BND-active-orders',
    ordersMember.id,
    orders.id,
    'active',
    fakeWorktree,
    'relay/fork-src',
  )
  insertBinding(
    'BND-retired-pay',
    paySourceMember.id,
    pay.id,
    'retired',
    path.join(root, 'worktrees', 'pay-old'),
    'relay/old-pay',
  )

  const gitSnapshot = () => ({
    worktrees: execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: orders.path,
      encoding: 'utf8',
    }),
    refs: execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)'], {
      cwd: orders.path,
      encoding: 'utf8',
    }),
  })
  const beforeGit = gitSnapshot()
  const forkCResponse = await forkConversation(app, source.id, {
    expectedConversationRevision: sourceRevision,
    throughSeq: 7,
  })
  assert.equal(forkCResponse.statusCode, 201, forkCResponse.body)
  const forkC = forkCResponse.json().data
  assert.equal(forkC.worktrees.length, 1)
  assert.deepEqual(forkC.worktrees[0], {
    projectId: orders.id,
    memberId: ordersMember.id,
    worktreePath: fakeWorktree,
    branch: 'relay/fork-src',
    baseCommit: 'base123',
    headCommit: 'head456',
  })
  const forkCRow = db
    .prepare('SELECT worktrees_json FROM studio_forks WHERE conversation_id = ?')
    .get(forkC.conversation.id) as { worktrees_json: string }
  assert.deepEqual(JSON.parse(forkCRow.worktrees_json), forkC.worktrees)
  assert.equal(fs.existsSync(fakeWorktree), false)
  assert.deepEqual(gitSnapshot(), beforeGit)

  // Empty conversations and >200-char default titles are handled.
  const empty = await createEmptyStudio(app)
  const emptyFork = await forkConversation(app, empty.id, {
    expectedConversationRevision: 0,
    throughSeq: 1,
  })
  assert.equal(emptyFork.statusCode, 400, emptyFork.body)
  assert.equal(emptyFork.json().error.code, 'VALIDATION_ERROR')

  const longTitle = 'x'.repeat(200)
  const longSource = await createEmptyStudio(app, { title: longTitle })
  db.prepare(
    `INSERT INTO work_conversation_items(
      id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
      payload_json, item_revision, created_at, updated_at
    ) VALUES (?, ?, 1, 'message', 'studio_user', NULL, 'test:long:1', 'user', 'hi', '{}', 0, ?, ?)`,
  ).run('ITM-long-1', longSource.id, now, now)
  const longFork = await forkConversation(app, longSource.id, {
    expectedConversationRevision: 0,
    throughSeq: 1,
  })
  assert.equal(longFork.statusCode, 201, longFork.body)
  const longForkTitle = longFork.json().data.conversation.title as string
  assert.ok(longForkTitle.length <= 200)
  assert.ok(longForkTitle.endsWith(' · fork'))
})
