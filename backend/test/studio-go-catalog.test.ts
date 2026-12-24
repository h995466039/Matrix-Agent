import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { ApiError } from '../src/errors.js'
import { catalogRevision, requireTarget, seedStudioCatalog } from '../src/studio/catalog.js'
import {
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REMOTE_MODEL,
} from '../src/studio/opencode-go.js'
import { createTestApp, fixtureCommand, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function write(
  app: TestApp,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload: Record<string, unknown> | undefined,
) {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': key(method.toLowerCase()) },
    ...(payload === undefined ? {} : { payload }),
  })
}

async function read(app: TestApp, url: string) {
  return app.inject({ method: 'GET', url })
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function withOpencodeCli(
  context: { after: (fn: () => unknown) => void },
  command: string,
): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  process.env.RELAY_OPENCODE_COMMAND = command
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

test('new catalog idempotently seeds the fixed OpenCode Go model without faking login or fixture state', async (context) => {
  const root = makeTempDir('relay-studio-go-catalog-seed-')
  withOpencodeCli(context, fixtureCommand('fake-opencode'))
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const capabilities = dataOf(await read(app, '/api/v1/studio/capabilities'))
  const targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  const target = targets.find((item: any) => item.id === OPENCODE_GO_MODEL_ID)
  assert.ok(target, 'fixed model target is listed when the CLI is present')
  assert.equal(target.kind, 'model')
  assert.equal(target.version, 1)
  assert.equal(target.name, 'DeepSeek V4.1 Flash')
  assert.equal(target.bio, 'OpenCode Go · 本机登录 · 云端生成')
  assert.equal(target.harness, null)
  assert.deepEqual(target.routes, ['reply'])
  assert.equal(target.reason, null)
  assert.equal(target.defaultModelId, OPENCODE_GO_MODEL_ID)
  assert.equal(target.models.length, 1)
  const descriptor = target.models[0]
  assert.equal(descriptor.id, OPENCODE_GO_MODEL_ID)
  assert.equal(descriptor.version, 1)
  assert.equal(descriptor.name, 'DeepSeek V4.1 Flash')
  assert.deepEqual(descriptor.routes, ['reply'])
  assert.equal(descriptor.stream, 'token')
  assert.equal(descriptor.canAbort, true)
  assert.deepEqual(descriptor.mimeTypes, [])
  assert.equal(descriptor.maxBytes, 0)
  assert.equal(descriptor.contextWindow, 131_072)
  assert.deepEqual(descriptor.reasoningOptions, ['low', 'medium', 'high'])

  const models = dataOf(await read(app, '/api/v1/studio/models')).items
  const model = models.find((item: any) => item.id === OPENCODE_GO_MODEL_ID)
  assert.ok(model, 'fixed model is listed when the CLI is present')
  assert.equal(model.name, 'DeepSeek V4.1 Flash')
  assert.equal(model.version, 1)
  assert.equal(model.enabled, true)
  assert.equal(model.provider, OPENCODE_GO_PROVIDER)
  assert.equal(model.providerId, OPENCODE_GO_PROVIDER)
  assert.equal(model.code, OPENCODE_GO_REMOTE_MODEL)
  assert.equal(model.credentialState, 'unverified')
  assert.notEqual(model.credentialState, 'missing')
  assert.notEqual(model.credentialState, 'ready')
  assert.match(model.credentialReason ?? '', /不读取|不验证|CLI/)
  assert.match(model.credentialReason ?? '', /登录/)
  assert.equal(model.probe.state, 'stale')
  assert.equal(model.probe.checkedAt, null)
  assert.equal(model.vision, false)
  assert.equal(model.reasoning, true)
  assert.equal(model.reasoningEffort, undefined)
  assert.equal(model.contextWindow, 131_072)
  assert.ok(!JSON.stringify({ target, model }).includes('fixture'))

  assert.deepEqual(dataOf(await read(app, '/api/v1/studio/providers')).items, [])

  const row = services.db
    .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(row.provider, OPENCODE_GO_PROVIDER)
  assert.equal(row.remote_model, OPENCODE_GO_REMOTE_MODEL)
  assert.equal(row.endpoint_ref, OPENCODE_GO_PROVIDER)
  assert.equal(row.credential_ref, null)
  assert.equal(row.enabled, 1)
  const limits = JSON.parse(row.limits_json)
  assert.equal(limits.vision, false)
  assert.equal(limits.reasoning, true)
  assert.equal(limits.reasoningEffort, null)
  assert.deepEqual(limits.mimeTypes, [])
  assert.equal(limits.maxBytes, 0)
  assert.deepEqual(limits.routes, ['reply'])
  const probe = JSON.parse(row.probe_json)
  assert.equal(probe.state, 'stale')
  assert.equal(probe.source, undefined)

  // Repeated reads are idempotent and do not bump the catalog revision.
  const repeatedCapabilities = dataOf(await read(app, '/api/v1/studio/capabilities'))
  assert.equal(repeatedCapabilities.catalogRevision, capabilities.catalogRevision)
  assert.equal(
    (
      services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_models WHERE id = ?')
        .get(OPENCODE_GO_MODEL_ID) as any
    ).count,
    1,
  )
  assert.equal(
    (
      services.db
        .prepare("SELECT COUNT(*) AS count FROM studio_targets WHERE kind = 'model' AND id = ?")
        .get(OPENCODE_GO_MODEL_ID) as any
    ).count,
    1,
  )

  const probed = await write(
    app,
    'POST',
    `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}/probe`,
    { version: 1 },
  )
  assert.equal(probed.statusCode, 422)
  assert.equal(probed.json().error.code, 'CAPABILITY_UNSUPPORTED')
  const afterProbe = dataOf(await read(app, `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`)).item
  assert.equal(afterProbe.probe.state, 'stale')
  assert.equal(afterProbe.probe.checkedAt, null)
})

test('old databases receive the fixed model idempotently and keep user-disabled state', async (context) => {
  const root = makeTempDir('relay-studio-go-catalog-old-')
  withOpencodeCli(context, fixtureCommand('fake-opencode'))
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  // Simulate a database seeded before the fixed model existed.
  services.db
    .prepare("DELETE FROM studio_targets WHERE kind = 'model' AND id = ?")
    .run(OPENCODE_GO_MODEL_ID)
  services.db.prepare('DELETE FROM studio_models WHERE id = ?').run(OPENCODE_GO_MODEL_ID)
  const beforeRow = services.db
    .prepare('SELECT 1 AS ok FROM studio_models WHERE id = ?')
    .get(OPENCODE_GO_MODEL_ID)
  assert.equal(beforeRow, undefined)
  const beforeRevision = catalogRevision(services.db)

  const targetsAfterSeed = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  assert.ok(targetsAfterSeed.some((item: any) => item.id === OPENCODE_GO_MODEL_ID))
  const afterSeedCapabilities = dataOf(await read(app, '/api/v1/studio/capabilities'))
  assert.ok(afterSeedCapabilities.catalogRevision > beforeRevision)
  const repeatedCapabilities = dataOf(await read(app, '/api/v1/studio/capabilities'))
  assert.equal(repeatedCapabilities.catalogRevision, afterSeedCapabilities.catalogRevision)

  // A user-disabled fixed model must stay disabled across later seeds.
  const disabled = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`, {
      expectedVersion: 1,
      enabled: false,
    }),
  ).item
  assert.equal(disabled.version, 2)
  assert.equal(disabled.enabled, false)
  seedStudioCatalog(services.db)
  seedStudioCatalog(services.db)
  const disabledModel = dataOf(await read(app, `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`)).item
  assert.equal(disabledModel.version, 2)
  assert.equal(disabledModel.enabled, false)
  assert.equal(disabledModel.name, 'DeepSeek V4.1 Flash')
  assert.equal(disabledModel.probe.state, 'stale')
  const targetsWhenDisabled = dataOf(await read(app, '/api/v1/studio/targets')).items
  assert.equal(
    targetsWhenDisabled.find((item: any) => item.id === OPENCODE_GO_MODEL_ID),
    undefined,
  )
  const disabledTarget = services.db
    .prepare(
      `SELECT version, enabled, name, bio FROM studio_targets
       WHERE kind = 'model' AND id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(disabledTarget.version, 2)
  assert.equal(disabledTarget.enabled, 0)
  assert.equal(disabledTarget.name, 'DeepSeek V4.1 Flash')
  assert.equal(disabledTarget.bio, 'OpenCode Go · 本机登录 · 云端生成')

  // A legacy disabled row with old non-reasoning limits/config is repaired
  // in place without re-enabling it or creating a new version.
  services.db
    .prepare('UPDATE studio_models SET limits_json = ? WHERE id = ? AND version = 2')
    .run(
      JSON.stringify({
        name: 'DeepSeek V4.1 Flash',
        contextWindow: 131_072,
        vision: false,
        reasoning: false,
        reasoningEffort: null,
        mimeTypes: [],
        maxBytes: 0,
        routes: ['reply'],
        stream: 'token',
        canAbort: true,
      }),
      OPENCODE_GO_MODEL_ID,
    )
  services.db
    .prepare(
      `UPDATE studio_targets SET config_json = ?
       WHERE kind = 'model' AND id = ? AND version = 2`,
    )
    .run(
      JSON.stringify({
        routes: ['reply'],
        reason: null,
        models: [
          {
            id: OPENCODE_GO_MODEL_ID,
            version: 2,
            name: 'DeepSeek V4.1 Flash',
            routes: ['reply'],
            stream: 'token',
            canAbort: true,
            mimeTypes: [],
            maxBytes: 0,
            contextWindow: 131_072,
            reasoningOptions: [],
          },
        ],
      }),
      OPENCODE_GO_MODEL_ID,
    )
  const revisionBeforeLegacyRepair = catalogRevision(services.db)
  seedStudioCatalog(services.db)
  const repairedLegacyModel = services.db
    .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(Number(repairedLegacyModel.version), 2)
  assert.equal(Number(repairedLegacyModel.enabled), 0)
  const repairedLegacyLimits = JSON.parse(repairedLegacyModel.limits_json)
  assert.equal(repairedLegacyLimits.reasoning, true)
  assert.equal(repairedLegacyLimits.reasoningEffort, null)
  const repairedLegacyTarget = services.db
    .prepare(
      `SELECT * FROM studio_targets
       WHERE kind = 'model' AND id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(Number(repairedLegacyTarget.version), 2)
  assert.equal(Number(repairedLegacyTarget.enabled), 0)
  const repairedLegacyConfig = JSON.parse(repairedLegacyTarget.config_json)
  assert.deepEqual(repairedLegacyConfig.models[0].reasoningOptions, ['low', 'medium', 'high'])
  const revisionAfterLegacyRepair = catalogRevision(services.db)
  assert.ok(revisionAfterLegacyRepair > revisionBeforeLegacyRepair)
  seedStudioCatalog(services.db)
  seedStudioCatalog(services.db)
  assert.equal(catalogRevision(services.db), revisionAfterLegacyRepair)
  const repairedLegacyModelApi = dataOf(
    await read(app, `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`),
  ).item
  assert.equal(repairedLegacyModelApi.version, 2)
  assert.equal(repairedLegacyModelApi.enabled, false)
  assert.equal(repairedLegacyModelApi.reasoning, true)

  // Re-enabling is explicit and remains supported.
  const reenabled = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`, {
      expectedVersion: 2,
      enabled: true,
    }),
  ).item
  assert.equal(reenabled.version, 3)
  assert.equal(reenabled.enabled, true)
  const visibleAgain = dataOf(await read(app, '/api/v1/studio/targets')).items
  assert.ok(visibleAgain.some((item: any) => item.id === OPENCODE_GO_MODEL_ID))
})

test('missing OpenCode CLI hides the fixed model from available lists and target selection', async (context) => {
  const root = makeTempDir('relay-studio-go-catalog-absent-')
  withOpencodeCli(context, path.join(root, 'missing-opencode-cli'))
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  assert.equal(
    targets.find((item: any) => item.id === OPENCODE_GO_MODEL_ID),
    undefined,
  )
  const models = dataOf(await read(app, '/api/v1/studio/models')).items
  assert.equal(
    models.find((item: any) => item.id === OPENCODE_GO_MODEL_ID),
    undefined,
  )
  let error: unknown
  try {
    requireTarget(services.db, { kind: 'model', id: OPENCODE_GO_MODEL_ID, version: 1 })
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof ApiError)
  assert.equal(error.code, 'TARGET_CHANGED')

  // The fixed row still exists for the database contract; it is just not offered.
  const row = services.db
    .prepare('SELECT provider, remote_model, enabled FROM studio_models WHERE id = ?')
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(row.provider, OPENCODE_GO_PROVIDER)
  assert.equal(row.remote_model, OPENCODE_GO_REMOTE_MODEL)
  assert.equal(row.enabled, 1)
})

test('reserved fixed model ID cannot be impersonated and catalog repair never fakes fixture/login', async (context) => {
  const root = makeTempDir('relay-studio-go-catalog-reserved-')
  withOpencodeCli(context, fixtureCommand('fake-opencode'))
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  for (const patch of [
    { expectedVersion: 1, name: 'Fake Model' },
    { expectedVersion: 1, contextWindow: 4096 },
    { expectedVersion: 1, vision: true },
    { expectedVersion: 1, reasoning: true },
    { expectedVersion: 1, reasoningEffort: 'high' },
  ]) {
    const response = await write(
      app,
      'PATCH',
      `/api/v1/studio/models/${OPENCODE_GO_MODEL_ID}`,
      patch,
    )
    assert.equal(response.statusCode, 409, response.body)
    assert.equal(response.json().error.code, 'RESOURCE_IN_USE')
  }

  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地兼容',
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:9/v1',
    }),
  ).item
  const custom = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: provider.id,
      code: OPENCODE_GO_REMOTE_MODEL,
      name: 'Custom Flash',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  assert.notEqual(custom.id, OPENCODE_GO_MODEL_ID)
  assert.equal(custom.code, OPENCODE_GO_REMOTE_MODEL)
  assert.equal(custom.providerId, provider.id)

  // Even a manually corrupted fixture row at the reserved ID is repaired,
  // preserving the user's disabled choice instead of re-enabling it.
  const revisionBeforeRepair = dataOf(await read(app, '/api/v1/studio/capabilities')).catalogRevision
  services.db
    .prepare(
      `UPDATE studio_models
       SET provider = 'fixture', remote_model = 'fixture-chat', endpoint_ref = 'fixture://chat',
           credential_ref = 'env:MATRIX_STUDIO_KEY_FAKE', limits_json = '{}',
           probe_json = '{"state":"ok","checkedAt":"2026-01-01T00:00:00.000Z","reason":null,"source":"fixture"}',
           enabled = 0, updated_at = '2026-01-01T00:00:00.000Z'
       WHERE id = ?`,
    )
    .run(OPENCODE_GO_MODEL_ID)
  services.db
    .prepare(
      `UPDATE studio_targets
       SET name = 'Fixture Fake', bio = 'fixture 模型', enabled = 0,
           config_json = '{"routes":["reply"],"reason":null,"models":[]}'
       WHERE kind = 'model' AND id = ?`,
    )
    .run(OPENCODE_GO_MODEL_ID)
  seedStudioCatalog(services.db)
  const repaired = services.db
    .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(repaired.provider, OPENCODE_GO_PROVIDER)
  assert.equal(repaired.remote_model, OPENCODE_GO_REMOTE_MODEL)
  assert.equal(repaired.endpoint_ref, OPENCODE_GO_PROVIDER)
  assert.equal(repaired.credential_ref, null)
  assert.equal(repaired.enabled, 0)
  const repairedLimits = JSON.parse(repaired.limits_json)
  assert.equal(repairedLimits.vision, false)
  assert.equal(repairedLimits.reasoning, true)
  assert.equal(repairedLimits.reasoningEffort, null)
  assert.deepEqual(repairedLimits.routes, ['reply'])
  assert.deepEqual(repairedLimits.mimeTypes, [])
  const repairedProbe = JSON.parse(repaired.probe_json)
  assert.equal(repairedProbe.state, 'stale')
  assert.equal(repairedProbe.source, undefined)
  const repairedTarget = services.db
    .prepare(
      `SELECT name, bio, enabled, config_json FROM studio_targets
       WHERE kind = 'model' AND id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get(OPENCODE_GO_MODEL_ID) as any
  assert.equal(repairedTarget.name, 'DeepSeek V4.1 Flash')
  assert.equal(repairedTarget.bio, 'OpenCode Go · 本机登录 · 云端生成')
  assert.equal(repairedTarget.enabled, 0)
  const repairedTargetConfig = JSON.parse(repairedTarget.config_json)
  assert.deepEqual(repairedTargetConfig.models[0].reasoningOptions, ['low', 'medium', 'high'])
  const revisionAfterRepair = dataOf(await read(app, '/api/v1/studio/capabilities')).catalogRevision
  assert.ok(revisionAfterRepair > revisionBeforeRepair)
  seedStudioCatalog(services.db)
  const revisionAfterStable = dataOf(await read(app, '/api/v1/studio/capabilities')).catalogRevision
  assert.equal(revisionAfterStable, revisionAfterRepair)
})
