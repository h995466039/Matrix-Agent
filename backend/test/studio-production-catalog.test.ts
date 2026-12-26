import assert from 'node:assert/strict'
import test from 'node:test'
import { STUDIO_DEMO_CATALOG_ENV } from '../src/studio/catalog.js'
import { createTestApp, makeTempDir } from './helper.js'

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

async function read(app: { inject: (input: any) => Promise<any> }, url: string) {
  return app.inject({ method: 'GET', url })
}

async function withDemoFlag<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env[STUDIO_DEMO_CATALOG_ENV]
  if (value === undefined) delete process.env[STUDIO_DEMO_CATALOG_ENV]
  else process.env[STUDIO_DEMO_CATALOG_ENV] = value
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env[STUDIO_DEMO_CATALOG_ENV]
    else process.env[STUDIO_DEMO_CATALOG_ENV] = previous
  }
}

test('production catalog starts clean: no fixture models, targets or built-in demo profiles', async (context) => {
  await withDemoFlag(undefined, async () => {
    const root = makeTempDir('relay-studio-production-catalog-')
    const instance = await createTestApp(root)
    context.after(instance.close)

    const targetData = dataOf(await read(instance.app, '/api/v1/studio/targets?limit=100'))
    const targetIds = targetData.items.map((item: any) => item.id)
    for (const fixtureId of ['mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release']) {
      assert.equal(targetIds.includes(fixtureId), false, `${fixtureId} must not be seeded in production`)
    }
    assert.equal(targetIds.includes('matrix'), true, 'real collaboration team remains available')
    for (const engineId of ['eng-pi', 'eng-dsh', 'eng-opencode']) {
      const engine = targetData.items.find((item: any) => item.id === engineId)
      assert.ok(engine, `${engineId} remains available for engineering tasks`)
      assert.deepEqual(engine.routes, ['task'], `${engineId} must not advertise a fixture reply route`)
      assert.deepEqual(engine.models, [], `${engineId} must not reference fixture models`)
      assert.equal(engine.defaultModelId, null)
    }
    assert.equal(
      targetData.items.some((item: any) => item.kind === 'agent' || item.kind === 'bot'),
      false,
      'no built-in demo agents or bots are present in a fresh production catalog',
    )

    const modelData = dataOf(await read(instance.app, '/api/v1/studio/models'))
    assert.equal(
      modelData.items.some((item: any) => item.id === 'mdl-chat' || item.id === 'mdl-vision' || item.providerId === 'fixture'),
      false,
      'no fixture models exist in production',
    )
    const profileData = dataOf(await read(instance.app, '/api/v1/studio/profiles'))
    assert.deepEqual(profileData.items, [], 'no fake built-in Agent/Bot profiles exist in production')
  })
})

test('demo catalog stays explicitly opt-in for deterministic demo/test runs', async (context) => {
  await withDemoFlag('1', async () => {
    const root = makeTempDir('relay-studio-demo-catalog-')
    const instance = await createTestApp(root)
    context.after(instance.close)
    const targetIds = dataOf(await read(instance.app, '/api/v1/studio/targets?limit=100')).items.map(
      (item: any) => item.id,
    )
    for (const fixtureId of ['mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release']) {
      assert.equal(targetIds.includes(fixtureId), true, `${fixtureId} is seeded only when demo catalog is enabled`)
    }
    const profiles = dataOf(await read(instance.app, '/api/v1/studio/profiles')).items
    assert.ok(profiles.some((item: any) => item.id === 'ag-qh'))
    assert.ok(profiles.some((item: any) => item.id === 'bot-release'))
  })
})

test('pristine legacy demo catalog is migrated to production on restart; user data is left untouched', async (context) => {
  const root = makeTempDir('relay-studio-demo-migration-')
  const first = await withDemoFlag('1', () => createTestApp(root))
  // Trigger lazy profile materialization like an earlier desktop run would have.
  dataOf(await read(first.app, '/api/v1/studio/profiles'))
  await first.close()

  const second = await withDemoFlag(undefined, () => createTestApp(root))
  context.after(second.close)
  const targetData = dataOf(await read(second.app, '/api/v1/studio/targets?limit=100'))
  const targetIds = targetData.items.map((item: any) => item.id)
  for (const fixtureId of ['mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release']) {
    assert.equal(targetIds.includes(fixtureId), false, `${fixtureId} removed from migrated production catalog`)
  }
  const pi = targetData.items.find((item: any) => item.id === 'eng-pi')
  assert.deepEqual(pi.routes, ['task'])
  assert.deepEqual(pi.models, [])
  const modelData = dataOf(await read(second.app, '/api/v1/studio/models'))
  assert.equal(
    modelData.items.some((item: any) => item.providerId === 'fixture' || item.id === 'mdl-chat' || item.id === 'mdl-vision'),
    false,
  )
  assert.deepEqual(dataOf(await read(second.app, '/api/v1/studio/profiles')).items, [])
})

test('production restart keeps a legacy catalog intact once user providers exist', async (context) => {
  const root = makeTempDir('relay-studio-demo-legacy-')
  const first = await withDemoFlag('1', () => createTestApp(root))
  const created = await first.app.inject({
    method: 'POST',
    url: '/api/v1/studio/providers',
    headers: { 'idempotency-key': 'legacy-provider-create' },
    payload: {
      name: '用户供应商',
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:9/v1',
    },
  })
  assert.ok(created.statusCode < 400, created.body)
  const providerId = created.json().data.item.id
  await first.close()

  const second = await withDemoFlag(undefined, () => createTestApp(root))
  context.after(second.close)
  const providers = dataOf(await read(second.app, '/api/v1/studio/providers')).items
  assert.ok(providers.some((item: any) => item.id === providerId), 'user provider survives restart')
  const targetIds = dataOf(await read(second.app, '/api/v1/studio/targets?limit=100')).items.map(
    (item: any) => item.id,
  )
  assert.equal(targetIds.includes('mdl-chat'), true, 'legacy demo rows remain when user data may reference them')
})
