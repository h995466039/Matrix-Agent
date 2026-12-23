import assert from 'node:assert/strict'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { ApiError } from '../src/errors.js'
import { validateSkillBindings } from '../src/studio/skills.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const

function idKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function setup(prefix: string) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root)
  return { root, instance, app: instance.app, db: instance.services.db }
}

async function inject(
  app: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  keyValue?: string,
) {
  const headers: Record<string, string> = {}
  if (keyValue !== undefined) headers['idempotency-key'] = keyValue
  const options: Record<string, unknown> = { method, url, headers }
  if (payload !== undefined) options.payload = payload
  return app.inject(options as Parameters<TestApp['inject']>[0])
}

async function createStudioConversation(app: TestApp): Promise<{ id: string; revision: number }> {
  const response = await inject(app, 'POST', '/api/v1/studio/conversations', {}, idKey('conv'))
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation
}

async function registerRepo(app: TestApp, root: string, code: string): Promise<{ id: string; code: string }> {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await inject(app, 'POST', '/api/v1/projects', {
    code,
    name: `${code} Repo`,
    path: repo,
    allowedHarnesses: ['PI'],
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

async function attachProjects(
  app: TestApp,
  conversationId: string,
  projectIds: string[],
  expectedConversationRevision: number,
) {
  const response = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversationId}/projects`,
    {
      expectedConversationRevision,
      projectIds,
      purpose: 'Test conversation scope for skills and MCP tools',
    },
    idKey('attach'),
  )
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

function rowsByKey<T extends { key: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((item) => [item.key, item]))
}

test('Studio skills: schema, builtins, discovery, validate and install with idempotency', async context => {
  const { instance, app, db } = await setup('relay-studio-skills-')
  context.after(instance.close)

  for (const table of ['studio_skills', 'studio_mcp_servers', 'studio_mcp_calls', 'studio_mcp_excerpts']) {
    assert.ok(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      `${table} exists`,
    )
  }

  const listed = await inject(app, 'GET', '/api/v1/studio/skills')
  assert.equal(listed.statusCode, 200, listed.body)
  const listData = listed.json().data
  assert.equal(listData.nextCursor, null)
  const builtins = listData.items.filter((item: any) => item.origin === 'builtin')
  assert.deepEqual(
    builtins.map((item: any) => item.key),
    ['plan', 'review', 'test', 'trace'],
  )
  for (const item of builtins) {
    assert.equal(item.enabled, true)
    assert.equal(item.version, 1)
    assert.equal(item.available, true)
    assert.equal(item.reason, null)
  }

  const discover = await inject(app, 'GET', '/api/v1/studio/skills/discover')
  assert.equal(discover.statusCode, 200, discover.body)
  const candidates = discover.json().data.items as Array<{
    candidateId: string
    key: string
    name: string
    description: string
    digest: string
  }>
  assert.equal(candidates.length, 2)
  const byKey = rowsByKey(candidates)
  const apiCandidate = byKey.get('api-contract')
  const releaseCandidate = byKey.get('release-notes')
  assert.ok(apiCandidate, 'api-contract candidate exists')
  assert.ok(releaseCandidate, 'release-notes candidate exists')
  assert.equal(apiCandidate.candidateId, 'cat-api-contract')
  assert.equal(releaseCandidate.candidateId, 'cat-release')
  assert.match(apiCandidate.digest, /^[0-9a-f]{64}$/)
  assert.match(releaseCandidate.digest, /^[0-9a-f]{64}$/)

  const source = [
    '---',
    'name: api-contract',
    'title: API Contract',
    'description: Check API contracts',
    'owner: qa',
    '---',
    '# Steps',
    '',
    'Inspect endpoints.',
  ].join('\n')
  const validSource = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source,
    fileName: 'SKILL.md',
  })
  assert.equal(validSource.statusCode, 200, validSource.body)
  const validSourceData = validSource.json().data
  assert.equal(validSourceData.valid, true)
  assert.deepEqual(validSourceData.parsed, {
    key: 'api-contract',
    name: 'API Contract',
    description: 'Check API contracts',
    body: '# Steps\n\nInspect endpoints.',
  })
  assert.deepEqual(validSourceData.metadata, { owner: 'qa' })
  assert.match(validSourceData.preview, /^---\nname: api-contract\ntitle: API Contract\ndescription: Check API contracts\nowner: qa\n---/)

  const validForm = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    key: 'local-helper',
    name: 'Local Helper',
    description: 'Helps locally',
    body: 'Do the thing.',
  })
  assert.equal(validForm.statusCode, 200, validForm.body)
  assert.deepEqual(validForm.json().data.parsed, {
    key: 'local-helper',
    name: 'Local Helper',
    description: 'Helps locally',
    body: 'Do the thing.',
  })
  assert.deepEqual(validForm.json().data.metadata, {})
  assert.match(validForm.json().data.preview, /title: Local Helper/)

  const noFrontmatter = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source: '# Just markdown',
  })
  assert.equal(noFrontmatter.statusCode, 400, noFrontmatter.body)
  assert.equal(noFrontmatter.json().error.code, 'VALIDATION_ERROR')
  assert.equal(noFrontmatter.json().error.details.field, 'source')

  const duplicateField = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source: ['---', 'name: dup', 'name: dup2', 'description: x', '---', 'body'].join('\n'),
  })
  assert.equal(duplicateField.statusCode, 400, duplicateField.body)
  assert.equal(duplicateField.json().error.details.field, 'name')

  const missingDescription = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source: ['---', 'name: no-desc', '---', 'body'].join('\n'),
  })
  assert.equal(missingDescription.statusCode, 400, missingDescription.body)
  assert.equal(missingDescription.json().error.details.field, 'description')

  const bothModes = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source,
    key: 'api-contract',
  })
  assert.equal(bothModes.statusCode, 400, bothModes.body)
  assert.equal(bothModes.json().error.details.field, 'source')

  const badKey = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    key: 'Bad Key',
    name: 'Bad',
    description: 'Bad',
    body: 'Bad',
  })
  assert.equal(badKey.statusCode, 400, badKey.body)
  assert.equal(badKey.json().error.details.field, 'key')

  const oversize = await inject(app, 'POST', '/api/v1/studio/skills/validate', {
    source: `---\nname: huge\ndescription: huge\n---\n${'x'.repeat(65 * 1024)}`,
  })
  assert.equal(oversize.statusCode, 400, oversize.body)
  assert.equal(oversize.json().error.details.field, 'source')

  const installKey = idKey('install')
  const installPayload = { candidateId: apiCandidate.candidateId, digest: apiCandidate.digest }
  const installed = await inject(app, 'POST', '/api/v1/studio/skills/install', installPayload, installKey)
  assert.equal(installed.statusCode, 201, installed.body)
  const installedItem = installed.json().data.item
  assert.match(installedItem.id, /^SK-/)
  assert.equal(installedItem.key, 'api-contract')
  assert.equal(installedItem.origin, 'import')
  assert.equal(installedItem.version, 1)
  assert.equal(installedItem.enabled, true)
  assert.equal(installedItem.available, true)
  assert.equal(installedItem.reason, null)

  const rediscover = await inject(app, 'GET', '/api/v1/studio/skills/discover')
  assert.deepEqual(
    rediscover.json().data.items.map((item: any) => item.key),
    ['release-notes'],
  )

  const replay = await inject(app, 'POST', '/api/v1/studio/skills/install', installPayload, installKey)
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.item.id, installedItem.id)

  const reusedKey = await inject(
    app,
    'POST',
    '/api/v1/studio/skills/install',
    { candidateId: releaseCandidate.candidateId, digest: releaseCandidate.digest },
    installKey,
  )
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const duplicateInstall = await inject(
    app,
    'POST',
    '/api/v1/studio/skills/install',
    installPayload,
    idKey('install-dup'),
  )
  assert.equal(duplicateInstall.statusCode, 409, duplicateInstall.body)
  assert.equal(duplicateInstall.json().error.code, 'SKILL_KEY_CONFLICT')

  const staleDigest = await inject(
    app,
    'POST',
    '/api/v1/studio/skills/install',
    { candidateId: releaseCandidate.candidateId, digest: '0'.repeat(64) },
    idKey('install-bad-digest'),
  )
  assert.equal(staleDigest.statusCode, 409, staleDigest.body)
  assert.equal(staleDigest.json().error.code, 'VERSION_CONFLICT')

  const unknownCandidate = await inject(
    app,
    'POST',
    '/api/v1/studio/skills/install',
    { candidateId: 'cat-missing', digest: '0'.repeat(64) },
    idKey('install-missing'),
  )
  assert.equal(unknownCandidate.statusCode, 404, unknownCandidate.body)
  assert.equal(unknownCandidate.json().error.code, 'RESOURCE_NOT_FOUND')
})

test('Studio skills: CRUD, builtin protection, scope availability and validateSkillBindings', async context => {
  const { root, instance, app, db } = await setup('relay-studio-skills-crud-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const conversation = await createStudioConversation(app)
  await attachProjects(app, conversation.id, [orders.id], 0)

  const missingIdem = await inject(app, 'POST', '/api/v1/studio/skills', {
    key: 'no-key-here',
    name: 'No Key',
    description: 'No key',
    body: 'Body',
  })
  assert.equal(missingIdem.statusCode, 400, missingIdem.body)
  assert.equal(missingIdem.json().error.code, 'VALIDATION_ERROR')

  const created = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    {
      key: 'local-helper',
      name: 'Local Helper',
      description: 'Helps locally',
      body: 'Follow the local helper instructions.',
    },
    idKey('skill-create'),
  )
  assert.equal(created.statusCode, 201, created.body)
  const localItem = created.json().data.item
  assert.match(localItem.id, /^SK-/)
  assert.equal(localItem.origin, 'local')
  assert.equal(localItem.version, 1)
  assert.equal(localItem.enabled, true)
  assert.equal(localItem.body, 'Follow the local helper instructions.')
  assert.deepEqual(localItem.metadata, {})

  const duplicate = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    { key: 'local-helper', name: 'Dup', description: 'Dup', body: 'Dup' },
    idKey('skill-dup'),
  )
  assert.equal(duplicate.statusCode, 409, duplicate.body)
  assert.equal(duplicate.json().error.code, 'SKILL_KEY_CONFLICT')

  const reserved = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    { key: 'plan', name: 'Plan Override', description: 'Override', body: 'Override' },
    idKey('skill-reserved'),
  )
  assert.equal(reserved.statusCode, 409, reserved.body)
  assert.equal(reserved.json().error.code, 'SKILL_KEY_CONFLICT')

  const invalidKey = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    { key: 'Invalid Key', name: 'Bad', description: 'Bad', body: 'Bad' },
    idKey('skill-bad-key'),
  )
  assert.equal(invalidKey.statusCode, 400, invalidKey.body)
  assert.equal(invalidKey.json().error.details.field, 'key')

  const tooLongBody = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    { key: 'long-body', name: 'Long', description: 'Long', body: 'x'.repeat(32_769) },
    idKey('skill-long'),
  )
  assert.equal(tooLongBody.statusCode, 400, tooLongBody.body)
  assert.equal(tooLongBody.json().error.details.field, 'body')

  const sourceCreated = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    {
      source: [
        '---',
        'name: imported-helper',
        'description: Imported helper',
        'owner: qa',
        '---',
        'Imported instructions.',
      ].join('\n'),
      fileName: 'SKILL.md',
      metadata: { tier: 'core' },
    },
    idKey('skill-source'),
  )
  assert.equal(sourceCreated.statusCode, 201, sourceCreated.body)
  const importedItem = sourceCreated.json().data.item
  assert.equal(importedItem.key, 'imported-helper')
  assert.equal(importedItem.origin, 'local')
  assert.deepEqual(importedItem.metadata, { owner: 'qa', tier: 'core' })

  const patched = await inject(
    app,
    'PATCH',
    `/api/v1/studio/skills/${localItem.id}`,
    {
      expectedVersion: 1,
      name: 'Updated Helper',
      description: 'Updated description',
      body: 'Updated body.',
      enabled: false,
    },
    idKey('skill-patch'),
  )
  assert.equal(patched.statusCode, 200, patched.body)
  const patchedItem = patched.json().data.item
  assert.equal(patchedItem.version, 2)
  assert.equal(patchedItem.name, 'Updated Helper')
  assert.equal(patchedItem.enabled, false)
  assert.equal(patchedItem.available, false)
  assert.equal(patchedItem.reason, 'disabled')

  const stalePatch = await inject(
    app,
    'PATCH',
    `/api/v1/studio/skills/${localItem.id}`,
    { expectedVersion: 1, name: 'Stale' },
    idKey('skill-patch-stale'),
  )
  assert.equal(stalePatch.statusCode, 409, stalePatch.body)
  assert.equal(stalePatch.json().error.code, 'VERSION_CONFLICT')

  const builtinEdit = await inject(
    app,
    'PATCH',
    '/api/v1/studio/skills/SK-PLAN',
    { expectedVersion: 1, body: 'Override builtin' },
    idKey('builtin-edit'),
  )
  assert.equal(builtinEdit.statusCode, 400, builtinEdit.body)
  assert.equal(builtinEdit.json().error.code, 'VALIDATION_ERROR')
  assert.equal(builtinEdit.json().error.details.field, 'body')

  const builtinDisable = await inject(
    app,
    'PATCH',
    '/api/v1/studio/skills/SK-PLAN',
    { expectedVersion: 1, enabled: false },
    idKey('builtin-disable'),
  )
  assert.equal(builtinDisable.statusCode, 200, builtinDisable.body)
  assert.equal(builtinDisable.json().data.item.version, 2)
  assert.equal(builtinDisable.json().data.item.enabled, false)
  assert.equal(builtinDisable.json().data.item.reason, 'disabled')

  const builtinEnable = await inject(
    app,
    'PATCH',
    '/api/v1/studio/skills/SK-PLAN',
    { expectedVersion: 2, enabled: true },
    idKey('builtin-enable'),
  )
  assert.equal(builtinEnable.statusCode, 200, builtinEnable.body)
  assert.equal(builtinEnable.json().data.item.version, 3)
  assert.equal(builtinEnable.json().data.item.enabled, true)

  const ordersSkillRes = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    {
      key: 'orders-helper',
      name: 'Orders Helper',
      description: 'Orders scoped',
      body: 'Orders body',
      projectId: orders.id,
    },
    idKey('skill-orders'),
  )
  assert.equal(ordersSkillRes.statusCode, 201, ordersSkillRes.body)
  const ordersSkill = ordersSkillRes.json().data.item
  assert.equal(ordersSkill.projectId, orders.id)

  const paySkillRes = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    {
      key: 'pay-helper',
      name: 'Pay Helper',
      description: 'Pay scoped',
      body: 'Pay body',
      projectId: pay.id,
    },
    idKey('skill-pay'),
  )
  assert.equal(paySkillRes.statusCode, 201, paySkillRes.body)
  const paySkill = paySkillRes.json().data.item

  const targetSkillRes = await inject(
    app,
    'POST',
    '/api/v1/studio/skills',
    {
      key: 'qh-helper',
      name: 'QH Helper',
      description: 'Target scoped',
      body: 'QH body',
      target: AGENT_TARGET,
    },
    idKey('skill-qh'),
  )
  assert.equal(targetSkillRes.statusCode, 201, targetSkillRes.body)
  const targetSkill = targetSkillRes.json().data.item
  assert.deepEqual(targetSkill.target, AGENT_TARGET)

  const scopedList = await inject(
    app,
    'GET',
    `/api/v1/studio/skills?conversationId=${conversation.id}&target=agent:ag-qh:1&q=helper`,
  )
  assert.equal(scopedList.statusCode, 200, scopedList.body)
  const scopedItems = rowsByKey(scopedList.json().data.items)
  assert.equal(scopedItems.get('orders-helper')?.available, true)
  assert.equal(scopedItems.get('orders-helper')?.reason, null)
  assert.equal(scopedItems.get('pay-helper')?.available, false)
  assert.equal(scopedItems.get('pay-helper')?.reason, 'project_scope')
  assert.equal(scopedItems.get('qh-helper')?.available, true)
  assert.equal(scopedItems.get('local-helper')?.available, false)
  assert.equal(scopedItems.get('local-helper')?.reason, 'disabled')

  const availableOnly = await inject(
    app,
    'GET',
    `/api/v1/studio/skills?conversationId=${conversation.id}&target=agent:ag-qh:1&q=helper&filter=available`,
  )
  assert.equal(availableOnly.statusCode, 200, availableOnly.body)
  assert.deepEqual(
    availableOnly
      .json()
      .data.items.map((item: any) => item.key)
      .sort(),
    ['imported-helper', 'orders-helper', 'qh-helper'],
  )

  const disabledOnly = await inject(app, 'GET', '/api/v1/studio/skills?q=helper&filter=disabled')
  assert.equal(disabledOnly.statusCode, 200, disabledOnly.body)
  assert.deepEqual(
    disabledOnly.json().data.items.map((item: any) => item.key),
    ['local-helper'],
  )

  const targetMismatch = await inject(
    app,
    'GET',
    `/api/v1/studio/skills?conversationId=${conversation.id}&target=agent:bot-release:1&q=helper`,
  )
  assert.equal(targetMismatch.statusCode, 200, targetMismatch.body)
  const mismatchItems = rowsByKey(targetMismatch.json().data.items)
  assert.equal(mismatchItems.get('qh-helper')?.available, false)
  assert.equal(mismatchItems.get('qh-helper')?.reason, 'target_scope')

  const byProjectQuery = await inject(
    app,
    'GET',
    `/api/v1/studio/skills?projectIds=${pay.id}&target=agent:ag-qh:1&q=helper`,
  )
  assert.equal(byProjectQuery.statusCode, 200, byProjectQuery.body)
  const projectItems = rowsByKey(byProjectQuery.json().data.items)
  assert.equal(projectItems.get('orders-helper')?.available, false)
  assert.equal(projectItems.get('orders-helper')?.reason, 'project_scope')
  assert.equal(projectItems.get('pay-helper')?.available, true)
  assert.equal(projectItems.get('qh-helper')?.available, true)

  const missingConversation = await inject(app, 'GET', '/api/v1/studio/skills?conversationId=CNV-MISSING')
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)

  const detail = await inject(app, 'GET', `/api/v1/studio/skills/${localItem.id}`)
  assert.equal(detail.statusCode, 200, detail.body)
  assert.equal(detail.json().data.item.body, 'Updated body.')
  assert.equal(detail.json().data.item.key, 'local-helper')

  assert.doesNotThrow(() =>
    validateSkillBindings(db, conversation.id, [
      { id: ordersSkill.id, key: ordersSkill.key, version: ordersSkill.version },
    ]),
  )
  assert.doesNotThrow(() => validateSkillBindings(db, conversation.id, []))
  assert.doesNotThrow(() => validateSkillBindings(db, conversation.id, undefined))

  const assertSkillChanged = (bindings: Array<{ id: string; key: string; version: number }>, reason: string) => {
    assert.throws(
      () => validateSkillBindings(db, conversation.id, bindings),
      (error: unknown) => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.statusCode, 409)
        assert.equal(error.code, 'SKILL_CHANGED')
        assert.equal((error.details as { reason?: string }).reason, reason)
        return true
      },
    )
  }
  assertSkillChanged(
    [{ id: ordersSkill.id, key: ordersSkill.key, version: ordersSkill.version + 1 }],
    'version_changed',
  )
  assertSkillChanged([{ id: ordersSkill.id, key: 'wrong-key', version: 1 }], 'key_changed')
  assertSkillChanged(
    [{ id: paySkill.id, key: paySkill.key, version: paySkill.version }],
    'project_scope',
  )
  assertSkillChanged(
    [{ id: localItem.id, key: localItem.key, version: patchedItem.version }],
    'disabled',
  )
  assertSkillChanged([{ id: 'SK-MISSING', key: 'missing', version: 1 }], 'missing')

  const deleteBuiltin = await inject(
    app,
    'DELETE',
    '/api/v1/studio/skills/SK-PLAN',
    undefined,
    idKey('builtin-delete'),
  )
  assert.equal(deleteBuiltin.statusCode, 409, deleteBuiltin.body)
  assert.equal(deleteBuiltin.json().error.code, 'RESOURCE_IN_USE')

  const deleteKey = idKey('skill-delete')
  const deleted = await inject(
    app,
    'DELETE',
    `/api/v1/studio/skills/${localItem.id}`,
    { expectedVersion: patchedItem.version },
    deleteKey,
  )
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.deepEqual(deleted.json().data, { removed: true })
  const deleteReplay = await inject(
    app,
    'DELETE',
    `/api/v1/studio/skills/${localItem.id}`,
    { expectedVersion: patchedItem.version },
    deleteKey,
  )
  assert.equal(deleteReplay.statusCode, 200, deleteReplay.body)
  assert.deepEqual(deleteReplay.json().data, { removed: true })

  const afterDelete = await inject(app, 'GET', `/api/v1/studio/skills/${localItem.id}`)
  assert.equal(afterDelete.statusCode, 404, afterDelete.body)
  assertSkillChanged(
    [{ id: localItem.id, key: localItem.key, version: patchedItem.version }],
    'missing',
  )
  void importedItem
})

test('Studio MCP servers: create/patch/probe/sync, authorization, identity reset and credential/connection errors', async context => {
  const { instance, app } = await setup('relay-studio-mcp-servers-')
  context.after(instance.close)

  const empty = await inject(app, 'GET', '/api/v1/studio/mcp-servers')
  assert.equal(empty.statusCode, 200, empty.body)
  assert.deepEqual(empty.json().data, { items: [], nextCursor: null })

  const invalidStdio = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Bad stdio', transport: 'stdio' },
    idKey('mcp-bad-stdio'),
  )
  assert.equal(invalidStdio.statusCode, 400, invalidStdio.body)
  assert.equal(invalidStdio.json().error.details.field, 'command')

  const invalidHttp = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Bad http', transport: 'http' },
    idKey('mcp-bad-http'),
  )
  assert.equal(invalidHttp.statusCode, 400, invalidHttp.body)
  assert.equal(invalidHttp.json().error.details.field, 'url')

  const invalidScheme = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Bad scheme', transport: 'http', url: 'ftp://mcp.example.test/rpc' },
    idKey('mcp-bad-scheme'),
  )
  assert.equal(invalidScheme.statusCode, 400, invalidScheme.body)
  assert.equal(invalidScheme.json().error.details.field, 'url')

  const created = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    {
      name: 'Docs MCP',
      transport: 'http',
      url: 'https://mcp.example.test/rpc',
      credentialRef: 'vault://mcp-docs-token',
    },
    idKey('mcp-create'),
  )
  assert.equal(created.statusCode, 201, created.body)
  const server = created.json().data.item
  assert.match(server.id, /^MC-/)
  assert.equal(server.version, 1)
  assert.equal(server.transport, 'http')
  assert.equal(server.enabled, true)
  assert.equal(server.connectionRevision, 1)
  assert.equal(server.toolsRevision, 0)
  assert.deepEqual(server.tools, [])
  assert.equal(server.allowed, false)
  assert.equal(server.credentialState, 'ready')
  assert.equal(server.credentialRef, undefined)
  assert.equal(created.body.includes('vault://mcp-docs-token'), false)

  const listRedacted = await inject(app, 'GET', '/api/v1/studio/mcp-servers')
  assert.equal(listRedacted.statusCode, 200, listRedacted.body)
  assert.equal(listRedacted.body.includes('vault://mcp-docs-token'), false)
  assert.equal(listRedacted.json().data.items[0].credentialState, 'ready')

  const probeKey = idKey('mcp-probe')
  const probe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 1 },
    probeKey,
  )
  assert.equal(probe.statusCode, 200, probe.body)
  const probeData = probe.json().data
  assert.equal(probeData.state, 'ok')
  assert.equal(probeData.reason, null)
  assert.equal(typeof probeData.checkedAt, 'string')
  assert.equal(probeData.connectionRevision, 1)
  assert.equal(probeData.toolsRevision, 1)
  assert.deepEqual(
    probeData.tools.map((tool: any) => tool.name),
    ['docs_lookup', 'issue_lookup'],
  )
  assert.ok(probeData.tools.every((tool: any) => tool.allowed === false))
  assert.equal(probeData.tools[0].inputSchema.type, 'object')

  const probeReplay = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 1 },
    probeKey,
  )
  assert.equal(probeReplay.statusCode, 200, probeReplay.body)
  assert.equal(probeReplay.json().data.toolsRevision, 1)

  const serverAfterProbe = await inject(app, 'GET', `/api/v1/studio/mcp-servers/${server.id}`)
  assert.equal(serverAfterProbe.statusCode, 200, serverAfterProbe.body)
  assert.equal(serverAfterProbe.json().data.item.version, 1)
  assert.equal(serverAfterProbe.json().data.item.toolsRevision, 1)
  assert.equal(serverAfterProbe.json().data.item.allowed, false)

  const staleToolsRevision = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, toolsRevision: 99, allowed: ['docs_lookup'] },
    idKey('mcp-auth-stale'),
  )
  assert.equal(staleToolsRevision.statusCode, 409, staleToolsRevision.body)
  assert.equal(staleToolsRevision.json().error.code, 'VERSION_CONFLICT')

  const unknownAllowed = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, toolsRevision: 1, allowed: ['docs_lookup', 'nope'] },
    idKey('mcp-auth-unknown'),
  )
  assert.equal(unknownAllowed.statusCode, 400, unknownAllowed.body)
  assert.equal(unknownAllowed.json().error.details.field, 'allowed')

  const authorized = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, toolsRevision: 1, allowed: ['docs_lookup'] },
    idKey('mcp-auth'),
  )
  assert.equal(authorized.statusCode, 200, authorized.body)
  const authorizedItem = authorized.json().data.item
  assert.equal(authorizedItem.version, 2)
  assert.equal(authorizedItem.toolsRevision, 1)
  assert.equal(authorizedItem.connectionRevision, 1)
  assert.equal(authorizedItem.allowed, true)
  assert.equal(authorizedItem.tools.find((tool: any) => tool.name === 'docs_lookup').allowed, true)
  assert.equal(authorizedItem.tools.find((tool: any) => tool.name === 'issue_lookup').allowed, false)

  const sync = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/sync`,
    { expectedVersion: 2 },
    idKey('mcp-sync'),
  )
  assert.equal(sync.statusCode, 200, sync.body)
  assert.equal(sync.json().data.toolsRevision, 1)
  assert.equal(sync.json().data.tools.find((tool: any) => tool.name === 'docs_lookup').allowed, true)
  assert.equal(sync.json().data.tools.find((tool: any) => tool.name === 'issue_lookup').allowed, false)

  const disabled = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 2, name: 'Docs MCP v2', enabled: false },
    idKey('mcp-disable'),
  )
  assert.equal(disabled.statusCode, 200, disabled.body)
  const disabledItem = disabled.json().data.item
  assert.equal(disabledItem.version, 3)
  assert.equal(disabledItem.name, 'Docs MCP v2')
  assert.equal(disabledItem.enabled, false)
  assert.equal(typeof disabledItem.disabledAt, 'string')
  assert.equal(disabledItem.allowed, true)
  assert.equal(disabledItem.connectionRevision, 1)
  assert.equal(disabledItem.toolsRevision, 1)

  const probeDisabled = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 3 },
    idKey('mcp-probe-disabled'),
  )
  assert.equal(probeDisabled.statusCode, 409, probeDisabled.body)
  assert.equal(probeDisabled.json().error.code, 'INVALID_STATE_TRANSITION')

  const reenabled = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 3, enabled: true },
    idKey('mcp-enable'),
  )
  assert.equal(reenabled.statusCode, 200, reenabled.body)
  assert.equal(reenabled.json().data.item.version, 4)
  assert.equal(reenabled.json().data.item.enabled, true)
  assert.equal(reenabled.json().data.item.disabledAt, null)
  assert.equal(reenabled.json().data.item.allowed, true)

  const identityChange = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 4, url: 'https://mcp.example.test/rpc-v2' },
    idKey('mcp-identity'),
  )
  assert.equal(identityChange.statusCode, 200, identityChange.body)
  const identityItem = identityChange.json().data.item
  assert.equal(identityItem.version, 5)
  assert.equal(identityItem.connectionRevision, 2)
  assert.equal(identityItem.toolsRevision, 1)
  assert.equal(identityItem.allowed, false)
  assert.ok(identityItem.tools.every((tool: any) => tool.allowed === false))

  const reauthorized = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 5, toolsRevision: 1, allowed: ['docs_lookup'] },
    idKey('mcp-reauth'),
  )
  assert.equal(reauthorized.statusCode, 200, reauthorized.body)
  assert.equal(reauthorized.json().data.item.version, 6)
  assert.equal(reauthorized.json().data.item.allowed, true)

  const missingCredential = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    {
      name: 'Auth MCP',
      transport: 'http',
      url: 'https://mcp.example.test/auth',
      credentialRef: 'missing',
    },
    idKey('mcp-missing-cred'),
  )
  assert.equal(missingCredential.statusCode, 201, missingCredential.body)
  const missingServer = missingCredential.json().data.item
  assert.equal(missingServer.credentialState, 'missing')
  const missingProbe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${missingServer.id}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-missing-probe'),
  )
  assert.equal(missingProbe.statusCode, 422, missingProbe.body)
  assert.equal(missingProbe.json().error.code, 'MCP_CREDENTIAL_MISSING')

  const unreachable = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Down MCP', transport: 'http', url: 'https://unreachable.example.test/mcp' },
    idKey('mcp-down'),
  )
  assert.equal(unreachable.statusCode, 201, unreachable.body)
  const unreachableProbe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${unreachable.json().data.item.id}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-down-probe'),
  )
  assert.equal(unreachableProbe.statusCode, 502, unreachableProbe.body)
  assert.equal(unreachableProbe.json().error.code, 'MCP_UNREACHABLE')

  const failingStdio = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Fail stdio', transport: 'stdio', command: 'fail-mcp', args: ['--serve'] },
    idKey('mcp-fail-stdio'),
  )
  assert.equal(failingStdio.statusCode, 201, failingStdio.body)
  const failingProbe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${failingStdio.json().data.item.id}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-fail-probe'),
  )
  assert.equal(failingProbe.statusCode, 502, failingProbe.body)
  assert.equal(failingProbe.json().error.code, 'MCP_UNREACHABLE')

  const stdio = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Repo MCP', transport: 'stdio', command: 'node', args: ['server.js'] },
    idKey('mcp-stdio'),
  )
  assert.equal(stdio.statusCode, 201, stdio.body)
  const stdioItem = stdio.json().data.item
  assert.equal(stdioItem.command, 'node')
  assert.deepEqual(stdioItem.args, ['server.js'])
  assert.equal(stdioItem.url, null)
  assert.equal(stdioItem.connectionRevision, 1)
  assert.equal(stdioItem.toolsRevision, 0)

  const stdioProbe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${stdioItem.id}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-stdio-probe'),
  )
  assert.equal(stdioProbe.statusCode, 200, stdioProbe.body)
  assert.deepEqual(
    stdioProbe.json().data.tools.map((tool: any) => tool.name),
    ['docs_lookup', 'repo_search'],
  )
  assert.equal(stdioProbe.json().data.toolsRevision, 1)

  const argsChange = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${stdioItem.id}`,
    { expectedVersion: 1, args: ['server.js', '--verbose'], toolsRevision: 1 },
    idKey('mcp-stdio-args'),
  )
  assert.equal(argsChange.statusCode, 200, argsChange.body)
  assert.equal(argsChange.json().data.item.version, 2)
  assert.equal(argsChange.json().data.item.connectionRevision, 2)
  assert.equal(argsChange.json().data.item.toolsRevision, 1)
  assert.deepEqual(argsChange.json().data.item.args, ['server.js', '--verbose'])
  assert.equal(argsChange.json().data.item.allowed, false)

  const deleteKey = idKey('mcp-delete')
  const deleted = await inject(app, 'DELETE', `/api/v1/studio/mcp-servers/${stdioItem.id}`, undefined, deleteKey)
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.deepEqual(deleted.json().data, { removed: true })
  const deleteReplay = await inject(app, 'DELETE', `/api/v1/studio/mcp-servers/${stdioItem.id}`, undefined, deleteKey)
  assert.equal(deleteReplay.statusCode, 200, deleteReplay.body)
  assert.deepEqual(deleteReplay.json().data, { removed: true })

  const gone = await inject(app, 'GET', `/api/v1/studio/mcp-servers/${stdioItem.id}`)
  assert.equal(gone.statusCode, 404, gone.body)
})

test('Studio MCP calls: authorization, scope, unknown/failed states, revocation, identity reset and redacted excerpts', async context => {
  const { root, instance, app } = await setup('relay-studio-mcp-calls-')
  context.after(instance.close)

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const conversation = await createStudioConversation(app)
  await attachProjects(app, conversation.id, [orders.id], 0)
  const otherConversation = await createStudioConversation(app)
  await attachProjects(app, otherConversation.id, [pay.id], 0)

  const createdServer = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Docs MCP', transport: 'http', url: 'https://mcp.example.test/rpc' },
    idKey('mcp-create'),
  )
  assert.equal(createdServer.statusCode, 201, createdServer.body)
  const serverId = createdServer.json().data.item.id as string

  const probe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${serverId}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-probe'),
  )
  assert.equal(probe.statusCode, 200, probe.body)
  assert.equal(probe.json().data.toolsRevision, 1)

  const authorized = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: 1, toolsRevision: 1, allowed: ['docs_lookup'] },
    idKey('mcp-auth'),
  )
  assert.equal(authorized.statusCode, 200, authorized.body)
  let serverVersion = authorized.json().data.item.version as number
  let toolsRevision = authorized.json().data.item.toolsRevision as number
  assert.equal(serverVersion, 2)
  assert.equal(toolsRevision, 1)

  const unauthorizedCall = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    {
      serverId,
      expectedVersion: serverVersion,
      toolsRevision,
      tool: 'issue_lookup',
      arguments: { query: 'status' },
      target: AGENT_TARGET,
      projectIds: [orders.id],
    },
    idKey('call-forbidden'),
  )
  assert.equal(unauthorizedCall.statusCode, 403, unauthorizedCall.body)
  assert.equal(unauthorizedCall.json().error.code, 'MCP_TOOL_FORBIDDEN')

  const query = 'refund retry sk-live-secret123 token=tok_abc cookie=sid42'
  const callPayload = {
    serverId,
    expectedVersion: serverVersion,
    toolsRevision,
    tool: 'docs_lookup',
    arguments: { query },
    target: AGENT_TARGET,
    projectIds: [orders.id],
  }
  const callKey = idKey('call-ok')
  const call = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    callPayload,
    callKey,
  )
  assert.equal(call.statusCode, 202, call.body)
  const callData = call.json().data
  assert.match(callData.callId, /^MCALL-/)
  assert.equal(callData.state, 'completed')
  const callId = callData.callId as string

  const callReplay = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    callPayload,
    callKey,
  )
  assert.equal(callReplay.statusCode, 202, callReplay.body)
  assert.equal(callReplay.json().data.callId, callId)

  const callKeyReused = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, arguments: { query: 'different' } },
    callKey,
  )
  assert.equal(callKeyReused.statusCode, 409, callKeyReused.body)
  assert.equal(callKeyReused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const expectedPreview = `tool result for docs_lookup: ${JSON.stringify({ query })}`
  const callDetail = await inject(
    app,
    'GET',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}`,
  )
  assert.equal(callDetail.statusCode, 200, callDetail.body)
  assert.equal(callDetail.json().data.state, 'completed')
  assert.equal(callDetail.json().data.revision, 1)
  assert.equal(callDetail.json().data.preview, expectedPreview)
  assert.equal(callDetail.json().data.error, null)

  const missingArgument = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, arguments: {} },
    idKey('call-missing-arg'),
  )
  assert.equal(missingArgument.statusCode, 400, missingArgument.body)
  assert.equal(missingArgument.json().error.details.field, 'arguments')

  const unknownTool = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, tool: 'unknown_tool', arguments: { query: 'x' } },
    idKey('call-unknown-tool'),
  )
  assert.equal(unknownTool.statusCode, 403, unknownTool.body)
  assert.equal(unknownTool.json().error.code, 'MCP_TOOL_FORBIDDEN')

  const wrongToolsRevision = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, toolsRevision: 9 },
    idKey('call-wrong-tools'),
  )
  assert.equal(wrongToolsRevision.statusCode, 409, wrongToolsRevision.body)
  assert.equal(wrongToolsRevision.json().error.code, 'VERSION_CONFLICT')

  const wrongVersion = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, expectedVersion: 1 },
    idKey('call-wrong-version'),
  )
  assert.equal(wrongVersion.statusCode, 409, wrongVersion.body)
  assert.equal(wrongVersion.json().error.code, 'VERSION_CONFLICT')

  const wrongProject = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, projectIds: [pay.id] },
    idKey('call-wrong-project'),
  )
  assert.equal(wrongProject.statusCode, 400, wrongProject.body)
  assert.equal(wrongProject.json().error.code, 'VALIDATION_ERROR')
  assert.equal(wrongProject.json().error.details.field, 'projectIds')

  const badTarget = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, target: { kind: 'agent', id: 'ag-nope', version: 1 } },
    idKey('call-bad-target'),
  )
  assert.equal(badTarget.statusCode, 409, badTarget.body)
  assert.equal(badTarget.json().error.code, 'TARGET_CHANGED')

  const unknownState = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, arguments: { query: 'slow', simulate: 'unknown' } },
    idKey('call-unknown'),
  )
  assert.equal(unknownState.statusCode, 202, unknownState.body)
  assert.equal(unknownState.json().data.state, 'unknown')
  const unknownDetail = await inject(
    app,
    'GET',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${unknownState.json().data.callId}`,
  )
  assert.equal(unknownDetail.statusCode, 200, unknownDetail.body)
  assert.equal(unknownDetail.json().data.state, 'unknown')
  assert.equal(unknownDetail.json().data.preview, null)

  const unknownExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${unknownState.json().data.callId}/excerpts`,
    { revision: 1, selection: { text: 'slow' } },
    idKey('excerpt-unknown'),
  )
  assert.equal(unknownExcerpt.statusCode, 409, unknownExcerpt.body)
  assert.equal(unknownExcerpt.json().error.code, 'STALE_REFERENCE')

  const failedState = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, arguments: { query: 'boom', simulate: 'fail' } },
    idKey('call-fail'),
  )
  assert.equal(failedState.statusCode, 202, failedState.body)
  assert.equal(failedState.json().data.state, 'failed')
  const failedDetail = await inject(
    app,
    'GET',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${failedState.json().data.callId}`,
  )
  assert.equal(failedDetail.statusCode, 200, failedDetail.body)
  assert.equal(failedDetail.json().data.state, 'failed')
  assert.equal(failedDetail.json().data.preview, null)
  assert.equal(failedDetail.json().data.error.code, 'MCP_TOOL_FAILED')

  const failedExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${failedState.json().data.callId}/excerpts`,
    { revision: 1, selection: { text: 'boom' } },
    idKey('excerpt-failed'),
  )
  assert.equal(failedExcerpt.statusCode, 409, failedExcerpt.body)
  assert.equal(failedExcerpt.json().error.code, 'STALE_REFERENCE')

  const crossConversation = await inject(
    app,
    'GET',
    `/api/v1/studio/conversations/${otherConversation.id}/mcp-calls/${callId}`,
  )
  assert.equal(crossConversation.statusCode, 404, crossConversation.body)

  const excerptKey = idKey('excerpt')
  const excerptPayload = {
    revision: 1,
    selection: { start: 0, end: expectedPreview.length, kind: 'result' },
  }
  const excerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    excerptPayload,
    excerptKey,
  )
  assert.equal(excerpt.statusCode, 200, excerpt.body)
  const excerptData = excerpt.json().data
  assert.match(excerptData.excerptId, /^EX-/)
  assert.equal(excerptData.revision, 1)
  assert.equal(excerptData.preview.includes('sk-live-secret123'), false)
  assert.equal(excerptData.preview.includes('tok_abc'), false)
  assert.equal(excerptData.preview.includes('sid42'), false)
  assert.equal(excerptData.preview.includes('***'), true)
  assert.equal(excerptData.preview.includes('refund retry'), true)
  assert.equal(excerptData.preview.includes('tool result for docs_lookup'), true)

  const excerptReplay = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    excerptPayload,
    excerptKey,
  )
  assert.equal(excerptReplay.statusCode, 200, excerptReplay.body)
  assert.equal(excerptReplay.json().data.excerptId, excerptData.excerptId)

  const excerptText = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: { text: 'refund retry' } },
    idKey('excerpt-text'),
  )
  assert.equal(excerptText.statusCode, 200, excerptText.body)
  assert.equal(excerptText.json().data.preview, 'refund retry')

  const staleExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 0, selection: { text: 'refund retry' } },
    idKey('excerpt-stale'),
  )
  assert.equal(staleExcerpt.statusCode, 409, staleExcerpt.body)
  assert.equal(staleExcerpt.json().error.code, 'STALE_REFERENCE')

  const emptySelection = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: {} },
    idKey('excerpt-empty'),
  )
  assert.equal(emptySelection.statusCode, 400, emptySelection.body)
  assert.equal(emptySelection.json().error.code, 'VALIDATION_ERROR')

  const missingSelection = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: { text: 'not in preview' } },
    idKey('excerpt-missing-text'),
  )
  assert.equal(missingSelection.statusCode, 400, missingSelection.body)
  assert.equal(missingSelection.json().error.code, 'VALIDATION_ERROR')

  // Revocation: new calls are forbidden and old references become stale.
  const revoked = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, toolsRevision, allowed: [] },
    idKey('mcp-revoke'),
  )
  assert.equal(revoked.statusCode, 200, revoked.body)
  serverVersion = revoked.json().data.item.version
  toolsRevision = revoked.json().data.item.toolsRevision
  assert.equal(revoked.json().data.item.allowed, false)
  assert.equal(toolsRevision, 1)

  const revokedCall = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, expectedVersion: serverVersion, toolsRevision },
    idKey('call-revoked'),
  )
  assert.equal(revokedCall.statusCode, 403, revokedCall.body)
  assert.equal(revokedCall.json().error.code, 'MCP_TOOL_FORBIDDEN')

  const revokedExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: { text: 'refund retry' } },
    idKey('excerpt-revoked'),
  )
  assert.equal(revokedExcerpt.statusCode, 409, revokedExcerpt.body)
  assert.equal(revokedExcerpt.json().error.code, 'STALE_REFERENCE')
  assert.equal(revokedExcerpt.json().error.details.reason, 'tool_revoked')

  // Re-authorizing the same tool restores old references (connection unchanged).
  const restored = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, toolsRevision, allowed: ['docs_lookup'] },
    idKey('mcp-restore'),
  )
  assert.equal(restored.statusCode, 200, restored.body)
  serverVersion = restored.json().data.item.version
  toolsRevision = restored.json().data.item.toolsRevision
  const restoredExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: { text: 'refund retry' } },
    idKey('excerpt-restored'),
  )
  assert.equal(restoredExcerpt.statusCode, 200, restoredExcerpt.body)

  // Identity change clears authorization, bumps revisions and invalidates old calls.
  const identity = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, url: 'https://mcp.example.test/rpc-v2' },
    idKey('mcp-identity'),
  )
  assert.equal(identity.statusCode, 200, identity.body)
  serverVersion = identity.json().data.item.version
  toolsRevision = identity.json().data.item.toolsRevision
  assert.equal(identity.json().data.item.connectionRevision, 2)
  assert.equal(toolsRevision, 1)
  assert.equal(identity.json().data.item.allowed, false)

  const reauthAfterIdentity = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, toolsRevision, allowed: ['docs_lookup'] },
    idKey('mcp-reauth'),
  )
  assert.equal(reauthAfterIdentity.statusCode, 200, reauthAfterIdentity.body)
  serverVersion = reauthAfterIdentity.json().data.item.version
  toolsRevision = reauthAfterIdentity.json().data.item.toolsRevision
  assert.equal(reauthAfterIdentity.json().data.item.allowed, true)

  const staleAfterIdentity = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${callId}/excerpts`,
    { revision: 1, selection: { text: 'refund retry' } },
    idKey('excerpt-after-identity'),
  )
  assert.equal(staleAfterIdentity.statusCode, 409, staleAfterIdentity.body)
  assert.equal(staleAfterIdentity.json().error.code, 'STALE_REFERENCE')
  assert.equal(staleAfterIdentity.json().error.details.reason, 'connection_changed')

  const freshCall = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, expectedVersion: serverVersion, toolsRevision, arguments: { query: 'fresh' } },
    idKey('call-fresh'),
  )
  assert.equal(freshCall.statusCode, 202, freshCall.body)
  const freshCallId = freshCall.json().data.callId as string
  const freshExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${freshCallId}/excerpts`,
    { revision: 1, selection: { text: 'fresh' } },
    idKey('excerpt-fresh'),
  )
  assert.equal(freshExcerpt.statusCode, 200, freshExcerpt.body)

  // Disabling blocks calls and excerpts while disabled, then restores on enable.
  const disable = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, enabled: false },
    idKey('mcp-disable'),
  )
  assert.equal(disable.statusCode, 200, disable.body)
  serverVersion = disable.json().data.item.version
  assert.equal(disable.json().data.item.allowed, true)

  const disabledCall = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
    { ...callPayload, expectedVersion: serverVersion, toolsRevision, arguments: { query: 'fresh' } },
    idKey('call-disabled'),
  )
  assert.equal(disabledCall.statusCode, 409, disabledCall.body)
  assert.equal(disabledCall.json().error.code, 'ACTION_NOT_READY')

  const disabledExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${freshCallId}/excerpts`,
    { revision: 1, selection: { text: 'fresh' } },
    idKey('excerpt-disabled'),
  )
  assert.equal(disabledExcerpt.statusCode, 409, disabledExcerpt.body)
  assert.equal(disabledExcerpt.json().error.code, 'STALE_REFERENCE')
  assert.equal(disabledExcerpt.json().error.details.reason, 'server_disabled')

  const enable = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${serverId}`,
    { expectedVersion: serverVersion, enabled: true },
    idKey('mcp-enable'),
  )
  assert.equal(enable.statusCode, 200, enable.body)
  serverVersion = enable.json().data.item.version
  const enabledExcerpt = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${freshCallId}/excerpts`,
    { revision: 1, selection: { text: 'fresh' } },
    idKey('excerpt-enabled'),
  )
  assert.equal(enabledExcerpt.statusCode, 200, enabledExcerpt.body)

  // Project-scoped server cannot be called outside its project scope.
  const scopedServerRes = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    {
      name: 'Orders MCP',
      transport: 'http',
      url: 'https://mcp.example.test/orders',
      projectId: orders.id,
    },
    idKey('mcp-scoped'),
  )
  assert.equal(scopedServerRes.statusCode, 201, scopedServerRes.body)
  const scopedServerId = scopedServerRes.json().data.item.id as string
  const scopedProbe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${scopedServerId}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-scoped-probe'),
  )
  assert.equal(scopedProbe.statusCode, 200, scopedProbe.body)
  const scopedAuth = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${scopedServerId}`,
    { expectedVersion: 1, toolsRevision: 1, allowed: ['docs_lookup'] },
    idKey('mcp-scoped-auth'),
  )
  assert.equal(scopedAuth.statusCode, 200, scopedAuth.body)
  const scopedOutsideCall = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${otherConversation.id}/mcp-calls`,
    {
      serverId: scopedServerId,
      expectedVersion: scopedAuth.json().data.item.version,
      toolsRevision: 1,
      tool: 'docs_lookup',
      arguments: { query: 'orders' },
      target: AGENT_TARGET,
      projectIds: [pay.id],
    },
    idKey('call-scoped-outside'),
  )
  assert.equal(scopedOutsideCall.statusCode, 403, scopedOutsideCall.body)
  assert.equal(scopedOutsideCall.json().error.code, 'MCP_TOOL_FORBIDDEN')
})
