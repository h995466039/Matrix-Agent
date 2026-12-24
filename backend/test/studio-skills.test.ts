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
  assert.equal(importedItem.origin, 'import')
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

test('Studio MCP servers: configuration CRUD, scope, versioning and explicit unconnected-client errors', async context => {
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
  assert.equal(probe.statusCode, 501, probe.body)
  assert.equal(probe.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(probe.json().error.details.configured, true)
  assert.equal(probe.json().error.details.connected, false)
  assert.equal(probe.json().error.details.reason, 'mcp_client_unavailable')
  assert.equal(probe.json().data, undefined)

  const probeReplay = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 1 },
    probeKey,
  )
  assert.equal(probeReplay.statusCode, 501, probeReplay.body)

  const serverAfterProbe = await inject(app, 'GET', `/api/v1/studio/mcp-servers/${server.id}`)
  assert.equal(serverAfterProbe.statusCode, 200, serverAfterProbe.body)
  assert.equal(serverAfterProbe.json().data.item.version, 1)
  assert.equal(serverAfterProbe.json().data.item.toolsRevision, 0)
  assert.deepEqual(serverAfterProbe.json().data.item.tools, [])
  assert.equal(serverAfterProbe.json().data.item.allowed, false)

  const sync = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/sync`,
    { expectedVersion: 1 },
    idKey('mcp-sync'),
  )
  assert.equal(sync.statusCode, 501, sync.body)
  assert.equal(sync.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const unknownAllowed = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, toolsRevision: 0, allowed: ['docs_lookup'] },
    idKey('mcp-auth-unknown'),
  )
  assert.equal(unknownAllowed.statusCode, 400, unknownAllowed.body)
  assert.equal(unknownAllowed.json().error.details.field, 'allowed')

  const renamed = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, name: 'Docs MCP v2' },
    idKey('mcp-rename'),
  )
  assert.equal(renamed.statusCode, 200, renamed.body)
  assert.equal(renamed.json().data.item.version, 2)
  assert.equal(renamed.json().data.item.name, 'Docs MCP v2')

  const stalePatch = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 1, name: 'Stale' },
    idKey('mcp-stale'),
  )
  assert.equal(stalePatch.statusCode, 409, stalePatch.body)
  assert.equal(stalePatch.json().error.code, 'VERSION_CONFLICT')

  const disabled = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${server.id}`,
    { expectedVersion: 2, enabled: false },
    idKey('mcp-disable'),
  )
  assert.equal(disabled.statusCode, 200, disabled.body)
  const disabledItem = disabled.json().data.item
  assert.equal(disabledItem.version, 3)
  assert.equal(disabledItem.enabled, false)
  assert.equal(typeof disabledItem.disabledAt, 'string')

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
  const reenabledItem = reenabled.json().data.item
  assert.equal(reenabledItem.version, 4)
  assert.equal(reenabledItem.enabled, true)
  assert.equal(reenabledItem.disabledAt, null)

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
  assert.equal(identityItem.toolsRevision, 0)
  assert.equal(identityItem.allowed, false)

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
  assert.equal(stdioProbe.statusCode, 501, stdioProbe.body)
  assert.equal(stdioProbe.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const argsChange = await inject(
    app,
    'PATCH',
    `/api/v1/studio/mcp-servers/${stdioItem.id}`,
    { expectedVersion: 1, args: ['server.js', '--verbose'] },
    idKey('mcp-stdio-args'),
  )
  assert.equal(argsChange.statusCode, 200, argsChange.body)
  assert.equal(argsChange.json().data.item.version, 2)
  assert.equal(argsChange.json().data.item.connectionRevision, 2)
  assert.equal(argsChange.json().data.item.toolsRevision, 0)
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
