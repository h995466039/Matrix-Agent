import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { ApiError } from '../src/errors.js'
import { deriveAgentToken } from '../src/auth.js'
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

test('Studio MCP servers: configuration CRUD, scope, versioning and credential/connection failures', async context => {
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
  assert.equal(probe.statusCode, 422, probe.body)
  assert.equal(probe.json().error.code, 'MCP_CREDENTIAL_MISSING')
  assert.equal(probe.json().error.details.credentialState, 'missing')
  assert.equal(probe.json().data, undefined)

  const probeReplay = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 1 },
    probeKey,
  )
  assert.equal(probeReplay.statusCode, 422, probeReplay.body)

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
  assert.equal(sync.statusCode, 422, sync.body)
  assert.equal(sync.json().error.code, 'MCP_CREDENTIAL_MISSING')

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
  assert.equal(stdioProbe.statusCode, 502, stdioProbe.body)
  assert.equal(stdioProbe.json().error.code, 'MCP_UNREACHABLE')
  assert.equal(typeof stdioProbe.json().error.details.reason, 'string')
  assert.equal(stdioProbe.json().data, undefined)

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

interface RouteResourceRequest {
  authorization?: string
  method: string
  params: Record<string, unknown>
}

async function startResourcePromptHttp(options: { unsupported?: boolean } = {}) {
  const requests: RouteResourceRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch {
        body = {}
      }
      const method = typeof body.method === 'string' ? body.method : ''
      const params =
        body.params && typeof body.params === 'object'
          ? (body.params as Record<string, unknown>)
          : {}
      requests.push({
        authorization: req.headers.authorization,
        method,
        params,
      })
      const respond = (message: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(message))
      }
      if (method === 'notifications/initialized' || body.id === undefined) {
        res.writeHead(202)
        res.end()
        return
      }
      if (method === 'initialize') {
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: 'route-fake-http', version: '1.0.0' },
          },
        })
        return
      }
      if (method === 'tools/list') {
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'lookup',
                description: 'Lookup docs',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
              },
            ],
          },
        })
        return
      }
      const unsupported = options.unsupported === true
      if (method === 'resources/list') {
        if (unsupported) {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32601, message: 'Method not found' },
          })
          return
        }
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            resources: [
              {
                uri: 'docs://guide',
                name: 'Guide',
                description: 'Guide description mcp-route-secret-token',
                mimeType: 'text/plain',
              },
              {
                uri: 'docs://bin',
                name: 'Binary blob',
                description: 'Binary resource',
                mimeType: 'application/octet-stream',
              },
            ],
          },
        })
        return
      }
      if (method === 'resources/read') {
        if (unsupported) {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32601, message: 'Method not found' },
          })
          return
        }
        const uri = typeof params.uri === 'string' ? params.uri : ''
        if (uri === 'docs://guide') {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              contents: [
                {
                  uri: 'docs://guide',
                  mimeType: 'text/plain',
                  text: 'guide body sk-route-secret-123 Bearer mcp-route-secret-token token=raw-route-value',
                },
              ],
            },
          })
          return
        }
        if (uri === 'docs://bin') {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              contents: [
                {
                  uri: 'docs://bin',
                  mimeType: 'application/octet-stream',
                  blob: Buffer.from('binary-route-data').toString('base64'),
                },
              ],
            },
          })
          return
        }
        respond({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32002, message: 'Resource not found sk-route-secret-123 Bearer mcp-route-secret-token' },
        })
        return
      }
      if (method === 'prompts/list') {
        if (unsupported) {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32601, message: 'Method not found' },
          })
          return
        }
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            prompts: [
              {
                name: 'release_notes',
                description: 'Release notes prompt',
                arguments: [
                  { name: 'version', description: 'Release version', required: true },
                  { name: 'channel', description: 'Release channel', required: false },
                ],
              },
            ],
          },
        })
        return
      }
      if (method === 'prompts/get') {
        if (unsupported) {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32601, message: 'Method not found' },
          })
          return
        }
        const name = typeof params.name === 'string' ? params.name : ''
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {}
        if (name !== 'release_notes') {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32602, message: 'Unknown prompt sk-route-secret-123 mcp-route-secret-token' },
          })
          return
        }
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            description: 'Release notes for ' + String(args.version ?? ''),
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: 'Write release notes for ' + String(args.version ?? '') + ' sk-route-secret-123 token=raw-route-value',
                },
              },
              {
                role: 'assistant',
                content: { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
              },
            ],
          },
        })
        return
      }
      respond({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    initializeCount() {
      return requests.filter((request) => request.method === 'initialize').length
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test('Studio MCP resources/prompts routes: real data, redaction, pooling, errors, disabled/version/credential checks', async context => {
  const root = makeTempDir('relay-studio-mcp-resources-')
  const instance = await createTestApp(root)
  const previousEnv = {
    first: process.env.MATRIX_STUDIO_KEY_MCP_ROUTE,
    second: process.env.MATRIX_STUDIO_KEY_MCP_ROUTE_2,
    unset: process.env.MATRIX_STUDIO_KEY_MCP_ROUTE_UNSET,
  }
  process.env.MATRIX_STUDIO_KEY_MCP_ROUTE = 'mcp-route-secret-token'
  process.env.MATRIX_STUDIO_KEY_MCP_ROUTE_2 = 'mcp-route-rotated-token'
  delete process.env.MATRIX_STUDIO_KEY_MCP_ROUTE_UNSET
  const fake = await startResourcePromptHttp()
  const unsupported = await startResourcePromptHttp({ unsupported: true })
  context.after(async () => {
    for (const [key, value] of [
      ['MATRIX_STUDIO_KEY_MCP_ROUTE', previousEnv.first],
      ['MATRIX_STUDIO_KEY_MCP_ROUTE_2', previousEnv.second],
      ['MATRIX_STUDIO_KEY_MCP_ROUTE_UNSET', previousEnv.unset],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await Promise.all([fake.close(), unsupported.close()])
    await instance.close()
  })
  const { app } = instance

  const created = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    {
      name: 'Route resources MCP',
      transport: 'http',
      url: fake.url,
      credentialRef: 'env:MATRIX_STUDIO_KEY_MCP_ROUTE',
    },
    idKey('mcp-route-res-create'),
  )
  assert.equal(created.statusCode, 201, created.body)
  const server = created.json().data.item
  assert.equal(server.version, 1)

  const probe = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${server.id}/probe`,
    { expectedVersion: 1 },
    idKey('mcp-route-probe'),
  )
  assert.equal(probe.statusCode, 200, probe.body)
  assert.equal(probe.json().data.tools.length, 1)
  assert.equal(probe.json().data.tools[0].allowed, false)

  const base = `/api/v1/studio/mcp-servers/${server.id}`
  const listResources = await inject(
    app,
    'POST',
    `${base}/resources/list`,
    { expectedVersion: 2 },
    idKey('mcp-route-res-list'),
  )
  assert.equal(listResources.statusCode, 200, listResources.body)
  const resourceData = listResources.json().data
  assert.equal(resourceData.protocolVersion, '2024-11-05')
  assert.equal(resourceData.truncated, false)
  assert.deepEqual(
    resourceData.resources.map((resource: { uri: string }) => resource.uri),
    ['docs://guide', 'docs://bin'],
  )
  assert.equal(resourceData.resources[0].name, 'Guide')
  assert.equal(resourceData.resources[0].mimeType, 'text/plain')
  assert.equal(listResources.body.includes('mcp-route-secret-token'), false)
  assert.match(resourceData.resources[0].description, /\*\*\*/)

  const readGuide = await inject(
    app,
    'POST',
    `${base}/resources/read`,
    { expectedVersion: 2, uri: 'docs://guide' },
    idKey('mcp-route-res-read-guid'),
  )
  assert.equal(readGuide.statusCode, 200, readGuide.body)
  const guideData = readGuide.json().data
  assert.equal(guideData.contents.length, 1)
  assert.equal(guideData.contents[0].uri, 'docs://guide')
  assert.equal(guideData.contents[0].kind, 'text')
  assert.equal(guideData.contents[0].truncated, false)
  assert.match(guideData.contents[0].text, /guide body/)
  assert.match(guideData.contents[0].text, /\*\*\*/)
  assert.equal(readGuide.body.includes('mcp-route-secret-token'), false)
  assert.equal(readGuide.body.includes('sk-route-secret-123'), false)
  assert.equal(readGuide.body.includes('raw-route-value'), false)

  const readBinary = await inject(
    app,
    'POST',
    `${base}/resources/read`,
    { expectedVersion: 2, uri: 'docs://bin' },
    idKey('mcp-route-res-read-bin'),
  )
  assert.equal(readBinary.statusCode, 200, readBinary.body)
  const binaryData = readBinary.json().data
  assert.equal(binaryData.contents[0].kind, 'blob')
  assert.equal(binaryData.contents[0].blobBytes, Buffer.from('binary-route-data').length)
  assert.equal(binaryData.contents[0].truncated, false)
  assert.equal(typeof binaryData.contents[0].blobPreview, 'string')
  assert.equal('text' in binaryData.contents[0], false)

  const listPrompts = await inject(
    app,
    'POST',
    `${base}/prompts/list`,
    { expectedVersion: 2 },
    idKey('mcp-route-prompts-list'),
  )
  assert.equal(listPrompts.statusCode, 200, listPrompts.body)
  const promptsData = listPrompts.json().data
  assert.equal(promptsData.prompts.length, 1)
  assert.equal(promptsData.prompts[0].name, 'release_notes')
  assert.equal(promptsData.prompts[0].arguments[0].name, 'version')
  assert.equal(promptsData.prompts[0].arguments[0].required, true)
  assert.equal(promptsData.prompts[0].arguments[1].required, false)

  const getPrompt = await inject(
    app,
    'POST',
    `${base}/prompts/get`,
    { expectedVersion: 2, name: 'release_notes', arguments: { version: '1.2.3' } },
    idKey('mcp-route-prompts-get'),
  )
  assert.equal(getPrompt.statusCode, 200, getPrompt.body)
  const promptData = getPrompt.json().data
  assert.match(promptData.description, /1\.2\.3/)
  assert.equal(promptData.messages.length, 2)
  assert.equal(promptData.messages[0].role, 'user')
  assert.match(promptData.messages[0].content[0].text, /1\.2\.3/)
  assert.equal(getPrompt.body.includes('sk-route-secret-123'), false)
  assert.equal(getPrompt.body.includes('raw-route-value'), false)
  assert.equal(promptData.messages[1].content[0].type, 'image')
  assert.equal(promptData.messages[1].content[0].omitted, true)
  assert.equal('data' in promptData.messages[1].content[0], false)
  const promptGetRequest = fake.requests.find(
    (request) => request.method === 'prompts/get',
  )
  assert.deepEqual(promptGetRequest?.params.arguments, { version: '1.2.3' })

  // Probe and all resource/prompt reads reused the same pooled HTTP session.
  assert.equal(fake.initializeCount(), 1)
  for (const request of fake.requests) {
    if (request.method === 'initialize') continue
    assert.equal(request.authorization, 'Bearer mcp-route-secret-token')
  }

  // Server-side JSON-RPC errors are real 422s with redacted messages.
  const missingResource = await inject(
    app,
    'POST',
    `${base}/resources/read`,
    { expectedVersion: 2, uri: 'docs://missing' },
    idKey('mcp-route-res-missing'),
  )
  assert.equal(missingResource.statusCode, 422, missingResource.body)
  assert.equal(missingResource.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.equal(missingResource.json().error.details.reason, 'MCP_RPC_ERROR')
  assert.equal(missingResource.json().error.details.rpcCode, -32002)
  assert.equal(missingResource.body.includes('sk-route-secret-123'), false)
  assert.equal(missingResource.body.includes('mcp-route-secret-token'), false)
  assert.match(missingResource.json().error.details.rpcMessage, /\*\*\*/)

  const missingPrompt = await inject(
    app,
    'POST',
    `${base}/prompts/get`,
    { expectedVersion: 2, name: 'missing_prompt' },
    idKey('mcp-route-prompt-missing'),
  )
  assert.equal(missingPrompt.statusCode, 422, missingPrompt.body)
  assert.equal(missingPrompt.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.equal(missingPrompt.json().error.details.reason, 'MCP_RPC_ERROR')
  assert.equal(missingPrompt.body.includes('sk-route-secret-123'), false)

  // Strict validation, missing server and stale version.
  const extraField = await inject(
    app,
    'POST',
    `${base}/resources/list`,
    { expectedVersion: 2, extra: true },
    idKey('mcp-route-res-extra'),
  )
  assert.equal(extraField.statusCode, 400, extraField.body)
  assert.equal(extraField.json().error.code, 'VALIDATION_ERROR')
  assert.equal(extraField.json().error.details.field, 'body')

  const emptyUri = await inject(
    app,
    'POST',
    `${base}/resources/read`,
    { expectedVersion: 2, uri: '   ' },
    idKey('mcp-route-res-empty-uri'),
  )
  assert.equal(emptyUri.statusCode, 400, emptyUri.body)
  assert.equal(emptyUri.json().error.details.field, 'uri')

  const badArgs = await inject(
    app,
    'POST',
    `${base}/prompts/get`,
    { expectedVersion: 2, name: 'release_notes', arguments: { version: 123 } },
    idKey('mcp-route-prompt-bad-args'),
  )
  assert.equal(badArgs.statusCode, 400, badArgs.body)
  assert.equal(badArgs.json().error.details.field, 'arguments.version')

  const extraPromptBody = await inject(
    app,
    'POST',
    `${base}/prompts/get`,
    { expectedVersion: 2, name: 'release_notes', unexpected: true },
    idKey('mcp-route-prompt-extra'),
  )
  assert.equal(extraPromptBody.statusCode, 400, extraPromptBody.body)

  const unknownServer = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers/MC-DOES-NOT-EXIST/resources/list',
    { expectedVersion: 1 },
    idKey('mcp-route-unknown'),
  )
  assert.equal(unknownServer.statusCode, 404, unknownServer.body)
  assert.equal(unknownServer.json().error.code, 'RESOURCE_NOT_FOUND')

  const staleVersion = await inject(
    app,
    'POST',
    `${base}/resources/list`,
    { expectedVersion: 1 },
    idKey('mcp-route-stale'),
  )
  assert.equal(staleVersion.statusCode, 409, staleVersion.body)
  assert.equal(staleVersion.json().error.code, 'VERSION_CONFLICT')

  // Disabled servers refuse resource/prompt reads without touching the network.
  const disabled = await inject(
    app,
    'PATCH',
    base,
    { expectedVersion: 2, enabled: false },
    idKey('mcp-route-disable'),
  )
  assert.equal(disabled.statusCode, 200, disabled.body)
  assert.equal(disabled.json().data.item.version, 3)
  const requestsBeforeDisabled = fake.requests.length
  const disabledList = await inject(
    app,
    'POST',
    `${base}/resources/list`,
    { expectedVersion: 3 },
    idKey('mcp-route-disabled-list'),
  )
  assert.equal(disabledList.statusCode, 409, disabledList.body)
  assert.equal(disabledList.json().error.code, 'INVALID_STATE_TRANSITION')
  const disabledPrompt = await inject(
    app,
    'POST',
    `${base}/prompts/list`,
    { expectedVersion: 3 },
    idKey('mcp-route-disabled-prompts'),
  )
  assert.equal(disabledPrompt.statusCode, 409, disabledPrompt.body)
  assert.equal(fake.requests.length, requestsBeforeDisabled)

  // Credential rotation invalidates the pooled session and uses the new token.
  const reenabled = await inject(
    app,
    'PATCH',
    base,
    { expectedVersion: 3, enabled: true },
    idKey('mcp-route-enable'),
  )
  assert.equal(reenabled.statusCode, 200, reenabled.body)
  assert.equal(reenabled.json().data.item.version, 4)
  const rotated = await inject(
    app,
    'PATCH',
    base,
    {
      expectedVersion: 4,
      credentialRef: 'env:MATRIX_STUDIO_KEY_MCP_ROUTE_2',
    },
    idKey('mcp-route-rotate'),
  )
  assert.equal(rotated.statusCode, 200, rotated.body)
  assert.equal(rotated.json().data.item.version, 5)
  assert.equal(rotated.json().data.item.connectionRevision, 2)
  assert.equal(fake.initializeCount(), 1)
  const afterRotate = await inject(
    app,
    'POST',
    `${base}/resources/list`,
    { expectedVersion: 5 },
    idKey('mcp-route-rotated-list'),
  )
  assert.equal(afterRotate.statusCode, 200, afterRotate.body)
  assert.equal(fake.initializeCount(), 2)
  const lastAuth = fake.requests
    .filter((request) => request.method !== 'notifications/initialized')
    .at(-1)?.authorization
  assert.equal(lastAuth, 'Bearer mcp-route-rotated-token')

  // Missing credential fails before any network call.
  const missingCred = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    {
      name: 'Missing cred MCP',
      transport: 'http',
      url: fake.url,
      credentialRef: 'env:MATRIX_STUDIO_KEY_MCP_ROUTE_UNSET',
    },
    idKey('mcp-route-missing-cred-create'),
  )
  assert.equal(missingCred.statusCode, 201, missingCred.body)
  const missingServer = missingCred.json().data.item
  const countBeforeMissing = fake.requests.length
  const missingRead = await inject(
    app,
    'POST',
    `/api/v1/studio/mcp-servers/${missingServer.id}/resources/list`,
    { expectedVersion: 1 },
    idKey('mcp-route-missing-cred-read'),
  )
  assert.equal(missingRead.statusCode, 422, missingRead.body)
  assert.equal(missingRead.json().error.code, 'MCP_CREDENTIAL_MISSING')
  assert.equal(fake.requests.length, countBeforeMissing)

  // Method-not-found is surfaced as an explicit unsupported capability error.
  const unsupportedCreated = await inject(
    app,
    'POST',
    '/api/v1/studio/mcp-servers',
    { name: 'Unsupported MCP', transport: 'http', url: unsupported.url },
    idKey('mcp-route-unsupported-create'),
  )
  assert.equal(unsupportedCreated.statusCode, 201, unsupportedCreated.body)
  const unsupportedServer = unsupportedCreated.json().data.item
  for (const [action, payload, capability] of [
    ['resources/list', { expectedVersion: 1 }, 'resources'],
    ['resources/read', { expectedVersion: 1, uri: 'docs://guide' }, 'resources'],
    ['prompts/list', { expectedVersion: 1 }, 'prompts'],
    ['prompts/get', { expectedVersion: 1, name: 'release_notes' }, 'prompts'],
  ] as const) {
    const response = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${unsupportedServer.id}/${action}`,
      payload,
      idKey(`mcp-route-unsupported-${action.replace('/', '-')}`),
    )
    assert.equal(response.statusCode, 422, response.body)
    assert.equal(response.json().error.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(response.json().error.details.capability, capability)
    assert.equal(response.json().error.details.reason, 'MCP_METHOD_NOT_FOUND')
    assert.equal(response.json().data, undefined)
  }
  assert.equal(unsupported.initializeCount(), 1, 'unsupported method errors keep the pooled session')
})

test('Studio MCP resources/prompts routes are operator-only POST endpoints', async context => {
  const root = makeTempDir('relay-studio-mcp-auth-')
  const operatorToken = 'mcp-route-operator-token'
  const instance = await createTestApp(root, { authToken: operatorToken })
  const fake = await startResourcePromptHttp()
  context.after(async () => {
    await fake.close()
    await instance.close()
  })
  const { app } = instance
  const agentToken = deriveAgentToken(operatorToken)
  const operatorHeaders = {
    authorization: `Bearer ${operatorToken}`,
    'idempotency-key': idKey('mcp-route-auth-create'),
  }
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/mcp-servers',
    headers: operatorHeaders,
    payload: { name: 'Auth resources MCP', transport: 'http', url: fake.url },
  })
  assert.equal(created.statusCode, 201, created.body)
  const server = created.json().data.item
  const base = `/api/v1/studio/mcp-servers/${server.id}`
  const actions: Array<{ path: string; payload: Record<string, unknown> }> = [
    { path: 'resources/list', payload: { expectedVersion: 1 } },
    { path: 'resources/read', payload: { expectedVersion: 1, uri: 'docs://guide' } },
    { path: 'prompts/list', payload: { expectedVersion: 1 } },
    { path: 'prompts/get', payload: { expectedVersion: 1, name: 'release_notes' } },
  ]

  for (const action of actions) {
    const noToken = await app.inject({
      method: 'POST',
      url: `${base}/${action.path}`,
      headers: { 'idempotency-key': idKey('mcp-route-no-token') },
      payload: action.payload,
    })
    assert.equal(noToken.statusCode, 401, noToken.body)

    const agent = await app.inject({
      method: 'POST',
      url: `${base}/${action.path}`,
      headers: {
        authorization: `Bearer ${agentToken}`,
        'idempotency-key': idKey('mcp-route-agent'),
      },
      payload: action.payload,
    })
    assert.equal(agent.statusCode, 403, agent.body)
    assert.equal(agent.json().error.code, 'FORBIDDEN')
  }
  assert.equal(fake.requests.length, 0, 'unauthorized/agent attempts never reach the MCP server')

  for (const action of actions) {
    const operator = await app.inject({
      method: 'POST',
      url: `${base}/${action.path}`,
      headers: {
        authorization: `Bearer ${operatorToken}`,
        'idempotency-key': idKey('mcp-route-operator'),
      },
      payload: action.payload,
    })
    assert.equal(operator.statusCode, 200, operator.body)
  }
  assert.equal(fake.initializeCount(), 1)
})
