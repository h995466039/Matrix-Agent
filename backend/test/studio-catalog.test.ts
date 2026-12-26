import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { ensureCatalogAdminSchema } from '../src/studio/catalog-admin.js'
import { createTestApp, makeTempDir } from './helper.js'

interface LocalModelsServer {
  origin: string
  endpoint: string
  requests: Array<{ path: string; authorization: string | undefined }>
}

async function startModelsServer(
  context: { after: (fn: () => unknown) => void },
  models: Array<Record<string, unknown>>,
): Promise<LocalModelsServer> {
  const requests: LocalModelsServer['requests'] = []
  const server = http.createServer((request, response) => {
    requests.push({ path: request.url ?? '', authorization: request.headers.authorization })
    if (request.url !== '/v1/models') {
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end('{"error":"not found"}')
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: models }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  return { origin, endpoint: `${origin}/v1`, requests }
}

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
  idempotencyKey: string = key(method.toLowerCase()),
) {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': idempotencyKey },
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

function errorCode(response: { json: () => any }): string {
  return response.json().error.code
}

async function waitFor<T>(
  probe: () => T,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = probe()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for condition; last=${JSON.stringify(last)}`)
}

test('catalog admin schema is idempotent and creates required tables/columns', () => {
  const db = new RelayDatabase(':memory:')
  try {
    ensureCatalogAdminSchema(db)
    ensureCatalogAdminSchema(db)
    for (const table of ['studio_providers', 'studio_profile_requests', 'studio_profiles']) {
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
        `${table} exists`,
      )
    }
    for (const column of [
      'id',
      'name',
      'protocol',
      'endpoint',
      'credential_ref',
      'enabled',
      'version',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('studio_providers') WHERE name = ?").get(column),
        `studio_providers.${column}`,
      )
    }
    for (const column of [
      'id',
      'profile_id',
      'version',
      'project_id',
      'path',
      'question',
      'options_json',
      'state',
      'conversation_id',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(
        db
          .prepare("SELECT 1 FROM pragma_table_info('studio_profile_requests') WHERE name = ?")
          .get(column),
        `studio_profile_requests.${column}`,
      )
    }
    for (const column of [
      'id',
      'kind',
      'name',
      'bio',
      'glyph',
      'harness',
      'model_id',
      'reasoning_effort',
      'template',
      'tools_json',
      'project_ids_json',
      'enabled',
      'version',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('studio_profiles') WHERE name = ?").get(column),
        `studio_profiles.${column}`,
      )
    }
  } finally {
    db.close()
  }
})

test('providers: validation, redaction, probe/import dedupe, catalog revision and model targets', async (context) => {
  const root = makeTempDir('relay-studio-catalog-providers-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const modelsServer = await startModelsServer(context, [
    {
      id: 'chat',
      name: 'Chat',
      context_window: 131_072,
      reasoning: true,
    },
    {
      id: 'chat-vision',
      name: 'Chat Vision',
      context_window: 262_144,
      vision: true,
      reasoning: true,
    },
  ])

  const initialRevision = dataOf(await read(app, '/api/v1/studio/capabilities')).catalogRevision
  assert.deepEqual(dataOf(await read(app, '/api/v1/studio/providers')).items, [])

  // Writes require an idempotency key.
  const missingKey = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/providers',
    payload: { name: 'No Key', protocol: 'openai-compatible', endpoint: 'https://api.example.com/v1' },
  })
  assert.equal(missingKey.statusCode, 400)
  assert.equal(errorCode(missingKey), 'VALIDATION_ERROR')

  const badProtocol = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Bad',
    protocol: 'grpc',
    endpoint: 'https://api.example.com/v1',
  })
  assert.equal(badProtocol.statusCode, 400)
  assert.equal(errorCode(badProtocol), 'VALIDATION_ERROR')

  const badEndpoint = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Bad URL',
    protocol: 'openai-compatible',
    endpoint: 'https://user:pass@api.example.com/v1?key=1',
  })
  assert.equal(badEndpoint.statusCode, 400)
  assert.equal(errorCode(badEndpoint), 'VALIDATION_ERROR')

  // External plain HTTP is rejected; loopback HTTP is allowed for local servers.
  const externalHttp = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'External HTTP',
    protocol: 'openai-compatible',
    endpoint: 'http://api.example.com/v1',
  })
  assert.equal(externalHttp.statusCode, 400)
  assert.equal(errorCode(externalHttp), 'VALIDATION_ERROR')

  const plaintextKey = 'sk-plaintext-secret-value'
  const rejectedSecret = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Plaintext',
    protocol: 'openai-compatible',
    endpoint: modelsServer.endpoint,
    credentialRef: plaintextKey,
  })
  assert.equal(rejectedSecret.statusCode, 400)
  assert.equal(errorCode(rejectedSecret), 'VALIDATION_ERROR')
  assert.ok(!rejectedSecret.body.includes(plaintextKey))

  const createKey = key('provider-create')
  const createBody = {
    name: 'OpenAI 兼容',
    protocol: 'openai-compatible',
    endpoint: modelsServer.endpoint,
  }
  const created = await write(app, 'POST', '/api/v1/studio/providers', createBody, createKey)
  assert.equal(created.statusCode, 201, created.body)
  const provider = dataOf(created).item
  assert.match(provider.id, /^PV-/)
  assert.equal(provider.version, 1)
  assert.equal(provider.enabled, true)
  assert.equal(provider.credentialState, 'unneeded')
  assert.equal(provider.credentialReason, null)
  assert.equal(provider.endpoint, modelsServer.endpoint)
  assert.equal(provider.credentialRef, undefined)

  // Same idempotency key replays, different body conflicts.
  const replay = await write(app, 'POST', '/api/v1/studio/providers', createBody, createKey)
  assert.equal(replay.statusCode, 201)
  assert.equal(dataOf(replay).item.id, provider.id)
  const reuse = await write(
    app,
    'POST',
    '/api/v1/studio/providers',
    { ...createBody, name: 'Other' },
    createKey,
  )
  assert.equal(reuse.statusCode, 409)
  assert.equal(errorCode(reuse), 'IDEMPOTENCY_KEY_REUSED')

  // ollama without credential is unneeded; explicit credentialRef yields ready and is not echoed.
  const ollama = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地 Ollama',
      protocol: 'ollama',
      endpoint: 'http://localhost:11434',
    }),
  ).item
  assert.equal(ollama.credentialState, 'unneeded')
  assert.equal(ollama.endpoint, 'http://localhost:11434')

  const legacyRef = 'keychain:anthropic-key'
  const anthropicResponse = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Anthropic',
    protocol: 'anthropic',
    endpoint: 'https://api.anthropic.com',
    credentialRef: legacyRef,
  })
  assert.equal(anthropicResponse.statusCode, 400, anthropicResponse.body)
  assert.ok(!anthropicResponse.body.includes(legacyRef))

  const anthropic = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Anthropic',
      protocol: 'anthropic',
      endpoint: 'https://api.anthropic.com',
    }),
  ).item
  assert.equal(anthropic.credentialState, 'missing')
  assert.match(anthropic.credentialReason ?? '', /MATRIX_STUDIO_URL_/)

  const providers = dataOf(await read(app, '/api/v1/studio/providers')).items
  assert.equal(providers.length, 3)

  // Unsupported protocols fail explicitly instead of returning fixture successes.
  const unsupportedTest = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${anthropic.id}/test`,
    undefined,
  )
  assert.equal(unsupportedTest.statusCode, 422)
  assert.equal(errorCode(unsupportedTest), 'CAPABILITY_UNSUPPORTED')
  assert.match(unsupportedTest.json().error.message ?? '', /暂不支持协议/)
  const unsupportedProbe = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${anthropic.id}/probe`,
    { expectedVersion: 1 },
  )
  assert.equal(unsupportedProbe.statusCode, 422)
  assert.equal(errorCode(unsupportedProbe), 'CAPABILITY_UNSUPPORTED')

  // Connection test.
  const tested = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(tested.state, 'ok')
  assert.equal(tested.reason, null)
  assert.ok(typeof tested.checkedAt === 'string' && !Number.isNaN(Date.parse(tested.checkedAt)))
  assert.deepEqual(
    modelsServer.requests.map((request) => request.path),
    ['/v1/models'],
  )
  assert.equal(modelsServer.requests[0]?.authorization, undefined)

  // Probe validates version and returns the provider's real GET /models list.
  const probeConflict = await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/probe`, {
    expectedVersion: 9,
  })
  assert.equal(probeConflict.statusCode, 409)
  assert.equal(errorCode(probeConflict), 'VERSION_CONFLICT')

  const probe = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/probe`, {
      expectedVersion: 1,
    }),
  )
  assert.equal(probe.state, 'ok')
  assert.equal(probe.reason, null)
  assert.match(probe.probeId, /^PB-/)
  assert.ok(Date.parse(probe.expiresAt) > Date.now())
  const probeByCode = new Map<string, any>(probe.items.map((item: any) => [item.code, item]))
  assert.ok(probeByCode.has('chat'))
  assert.ok(probeByCode.has('chat-vision'))
  assert.equal(probeByCode.get('chat').imported, false)
  assert.equal(probeByCode.get('chat').capabilities.vision, false)
  assert.equal(probeByCode.get('chat-vision').capabilities.vision, true)
  assert.equal(probeByCode.get('chat-vision').imported, false)

  // Import creates models and model targets; bumping catalogRevision.
  const importConflict = await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, {
    expectedVersion: 9,
    probeId: probe.probeId,
    codes: ['chat'],
  })
  assert.equal(importConflict.statusCode, 409)
  assert.equal(errorCode(importConflict), 'VERSION_CONFLICT')

  const importedResponse = await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, {
    expectedVersion: 1,
    probeId: probe.probeId,
    codes: ['chat', 'chat-vision'],
  })
  assert.equal(importedResponse.statusCode, 200, importedResponse.body)
  const imported = dataOf(importedResponse)
  assert.equal(imported.skipped, 0)
  assert.equal(imported.items.length, 2)
  assert.ok(imported.catalogRevision > initialRevision)
  const chat = imported.items.find((item: any) => item.code === 'chat')
  const vision = imported.items.find((item: any) => item.code === 'chat-vision')
  assert.ok(chat && vision)
  assert.match(chat.id, /^mdl-/)
  assert.equal(chat.providerId, provider.id)
  assert.equal(chat.provider, 'OpenAI 兼容')
  assert.equal(chat.version, 1)
  assert.equal(chat.enabled, true)
  assert.equal(chat.credentialState, 'unneeded')
  assert.equal(chat.vision, false)
  assert.equal(chat.reasoning, true)
  assert.equal(chat.contextWindow, 131_072)
  assert.equal(chat.probe.state, 'ok')
  assert.equal(chat.reasoningEffort, undefined)
  assert.equal(vision.vision, true)
  assert.equal(vision.contextWindow, 262_144)

  // Re-probe marks imported items.
  const probe2 = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/probe`, {
      expectedVersion: 1,
    }),
  )
  for (const item of probe2.items) assert.equal(item.imported, true)

  // Dedupe by provider + code; no catalog revision bump when nothing changed.
  const importedAgain = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, {
      expectedVersion: 1,
      probeId: probe2.probeId,
      codes: ['chat', 'chat-vision'],
    }),
  )
  assert.deepEqual(importedAgain.items, [])
  assert.equal(importedAgain.skipped, 2)
  assert.equal(importedAgain.catalogRevision, imported.catalogRevision)

  const models = dataOf(await read(app, '/api/v1/studio/models'))
  assert.equal(models.nextCursor, null)
  assert.equal(typeof models.catalogRevision, 'number')
  assert.ok(models.items.some((item: any) => item.id === chat.id && item.code === 'chat'))
  assert.ok(models.items.some((item: any) => item.id === vision.id))

  const targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  const chatTarget = targets.find((item: any) => item.kind === 'model' && item.id === chat.id)
  const visionTarget = targets.find((item: any) => item.kind === 'model' && item.id === vision.id)
  assert.ok(chatTarget, 'imported model target is listed')
  assert.ok(visionTarget, 'imported vision model target is listed')
  assert.deepEqual(chatTarget.routes, ['reply'])
  assert.equal(chatTarget.version, 1)
  assert.equal(chatTarget.defaultModelId, chat.id)
  assert.deepEqual(chatTarget.models[0].mimeTypes, [])
  assert.deepEqual(visionTarget.models[0].mimeTypes, ['image/png', 'image/jpeg', 'image/webp'])
  assert.equal(visionTarget.models[0].maxBytes, 8 * 1024 * 1024)
  assert.deepEqual(visionTarget.models[0].reasoningOptions, ['auto', 'low', 'medium', 'high'])

  // Provider update increments version and invalidates the old probe batch.
  const updateConflict = await write(app, 'PATCH', `/api/v1/studio/providers/${provider.id}`, {
    expectedVersion: 7,
    name: 'Nope',
  })
  assert.equal(updateConflict.statusCode, 409)
  assert.equal(errorCode(updateConflict), 'VERSION_CONFLICT')

  const envName = `CATALOG_PROVIDERS_${Math.random().toString(36).slice(2).toUpperCase()}`
  const keyEnv = `MATRIX_STUDIO_KEY_${envName}`
  const urlEnv = `MATRIX_STUDIO_URL_${envName}`
  process.env[keyEnv] = 'catalog-secret'
  process.env[urlEnv] = `${modelsServer.endpoint}/`
  context.after(() => {
    delete process.env[keyEnv]
    delete process.env[urlEnv]
  })
  const updatedResponse = await write(app, 'PATCH', `/api/v1/studio/providers/${provider.id}`, {
    expectedVersion: 1,
    name: 'OpenAI 兼容 v2',
    credentialRef: `env:${keyEnv}`,
  })
  assert.equal(updatedResponse.statusCode, 200, updatedResponse.body)
  assert.ok(!updatedResponse.body.includes('catalog-secret'))
  assert.ok(!updatedResponse.body.includes(`env:${keyEnv}`))
  const updatedProvider = dataOf(updatedResponse).item
  assert.equal(updatedProvider.version, 2)
  assert.equal(updatedProvider.name, 'OpenAI 兼容 v2')
  assert.equal(updatedProvider.credentialState, 'ready')
  assert.equal(updatedProvider.credentialReason, null)
  const testedWithCredential = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(testedWithCredential.state, 'ok')
  assert.equal(modelsServer.requests.at(-1)?.authorization, 'Bearer catalog-secret')

  const staleImport = await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, {
    expectedVersion: 2,
    probeId: probe.probeId,
    codes: ['chat'],
  })
  assert.equal(staleImport.statusCode, 409)
  assert.equal(errorCode(staleImport), 'VERSION_CONFLICT')

  const refreshedModels = dataOf(await read(app, '/api/v1/studio/models')).items
  assert.equal(
    refreshedModels.find((item: any) => item.id === chat.id).credentialState,
    'ready',
  )

  // Provider referenced by models cannot be deleted.
  const inUse = await write(
    app,
    'DELETE',
    `/api/v1/studio/providers/${provider.id}`,
    { expectedVersion: 2 },
  )
  assert.equal(inUse.statusCode, 409)
  assert.equal(errorCode(inUse), 'RESOURCE_IN_USE')

  // An unused provider can be deleted, with version checking.
  const deleteConflict = await write(
    app,
    'DELETE',
    `/api/v1/studio/providers/${ollama.id}`,
    { expectedVersion: 5 },
  )
  assert.equal(deleteConflict.statusCode, 409)
  assert.equal(errorCode(deleteConflict), 'VERSION_CONFLICT')
  const removed = dataOf(
    await write(app, 'DELETE', `/api/v1/studio/providers/${ollama.id}`, {
      expectedVersion: 1,
    }),
  )
  assert.equal(removed.removed, true)
  assert.equal((await read(app, `/api/v1/studio/providers/${ollama.id}`)).statusCode, 404)
})

test('models: manual declaration, probe invalidation, update and target sync', async (context) => {
  const root = makeTempDir('relay-studio-catalog-models-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const modelsServer = await startModelsServer(context, [
    { id: 'gemini-pro.1:latest', name: 'Gemini Pro', context_window: 131_072, vision: true, reasoning: true },
  ])
  const envName = `CATALOG_MODELS_${Math.random().toString(36).slice(2).toUpperCase()}`
  const keyEnv = `MATRIX_STUDIO_KEY_${envName}`
  const urlEnv = `MATRIX_STUDIO_URL_${envName}`
  process.env[keyEnv] = 'models-secret'
  process.env[urlEnv] = modelsServer.endpoint
  context.after(() => {
    delete process.env[keyEnv]
    delete process.env[urlEnv]
  })

  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地兼容代理',
      protocol: 'openai-compatible',
      endpoint: modelsServer.endpoint,
      credentialRef: `env:${keyEnv}`,
    }),
  ).item
  const beforeCreate = dataOf(await read(app, '/api/v1/studio/models')).catalogRevision

  const invalidCode = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: provider.id,
    code: '-bad code',
    name: 'Bad',
    contextWindow: 131_072,
    vision: false,
    reasoning: false,
  })
  assert.equal(invalidCode.statusCode, 400)
  assert.equal(errorCode(invalidCode), 'VALIDATION_ERROR')

  const invalidName = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: provider.id,
    code: 'valid-code',
    name: 'x'.repeat(49),
    contextWindow: 131_072,
    vision: false,
    reasoning: false,
  })
  assert.equal(invalidName.statusCode, 400)

  const invalidWindow = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: provider.id,
    code: 'valid-code',
    name: 'Valid',
    contextWindow: 2048 * 1024 + 1,
    vision: false,
    reasoning: false,
  })
  assert.equal(invalidWindow.statusCode, 400)

  const invalidEffort = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: provider.id,
    code: 'valid-code',
    name: 'Valid',
    contextWindow: 131_072,
    vision: false,
    reasoning: false,
    reasoningEffort: 'high',
  })
  assert.equal(invalidEffort.statusCode, 400)

  const unknownProvider = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: 'PV-missing',
    code: 'valid-code',
    name: 'Valid',
    contextWindow: 131_072,
    vision: false,
    reasoning: false,
  })
  assert.equal(unknownProvider.statusCode, 404)
  assert.equal(errorCode(unknownProvider), 'RESOURCE_NOT_FOUND')

  const createdResponse = await write(app, 'POST', '/api/v1/studio/models', {
    providerId: provider.id,
    code: 'gemini-pro.1:latest',
    name: 'Gemini Pro',
    contextWindow: 131_072,
    vision: true,
    reasoning: true,
    reasoningEffort: 'medium',
  })
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const createdData = dataOf(createdResponse)
  const model = createdData.item
  assert.match(model.id, /^mdl-/)
  assert.match(model.id, /^[A-Za-z0-9_-]+$/)
  assert.equal(model.name, 'Gemini Pro')
  assert.equal(model.code, 'gemini-pro.1:latest')
  assert.equal(model.version, 1)
  assert.equal(model.enabled, true)
  assert.equal(model.provider, '本地兼容代理')
  assert.equal(model.providerId, provider.id)
  assert.equal(model.credentialState, 'ready')
  assert.equal(model.contextWindow, 131_072)
  assert.equal(model.vision, true)
  assert.equal(model.reasoning, true)
  assert.equal(model.reasoningEffort, 'medium')
  assert.equal(model.probe.state, 'stale')
  assert.equal(model.probe.checkedAt, null)
  assert.ok(createdData.catalogRevision > beforeCreate)

  let targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  let target = targets.find((item: any) => item.id === model.id)
  assert.ok(target)
  assert.equal(target.version, 1)
  assert.equal(target.name, 'Gemini Pro')
  assert.deepEqual(target.models[0].reasoningOptions, ['auto', 'low', 'medium', 'high'])
  assert.deepEqual(target.models[0].mimeTypes, ['image/png', 'image/jpeg', 'image/webp'])
  assert.equal(target.models[0].maxBytes, 8 * 1024 * 1024)
  assert.equal(target.models[0].contextWindow, 131_072)

  const probeConflict = await write(app, 'POST', `/api/v1/studio/models/${model.id}/probe`, {
    version: 2,
  })
  assert.equal(probeConflict.statusCode, 409)
  assert.equal(errorCode(probeConflict), 'VERSION_CONFLICT')

  const probeVersionBefore = dataOf(await read(app, '/api/v1/studio/models')).catalogRevision
  const probed = dataOf(
    await write(app, 'POST', `/api/v1/studio/models/${model.id}/probe`, { version: 1 }),
  )
  assert.equal(probed.model.id, model.id)
  assert.equal(probed.model.version, 1)
  assert.equal(probed.model.probe.state, 'ok')
  assert.ok(typeof probed.model.probe.checkedAt === 'string')
  assert.equal(probed.model.probe.reason, null)
  assert.ok(probed.catalogRevision > probeVersionBefore)
  assert.equal(modelsServer.requests.at(-1)?.path, '/v1/models')
  assert.equal(modelsServer.requests.at(-1)?.authorization, 'Bearer models-secret')

  const updateConflict = await write(app, 'PATCH', `/api/v1/studio/models/${model.id}`, {
    expectedVersion: 5,
    name: 'Nope',
  })
  assert.equal(updateConflict.statusCode, 409)
  assert.equal(errorCode(updateConflict), 'VERSION_CONFLICT')

  // A name-only change keeps the probe and bumps model/target versions.
  const renamed = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${model.id}`, {
      expectedVersion: 1,
      name: 'Gemini Pro 2',
    }),
  )
  assert.equal(renamed.item.version, 2)
  assert.equal(renamed.item.name, 'Gemini Pro 2')
  assert.equal(renamed.item.probe.state, 'ok')
  targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  const renamedTargets = targets.filter((item: any) => item.id === model.id)
  assert.equal(renamedTargets.length, 1)
  assert.equal(renamedTargets[0].version, 2)
  assert.equal(renamedTargets[0].name, 'Gemini Pro 2')

  // Changing limits invalidates the old probe.
  const narrowed = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${model.id}`, {
      expectedVersion: 2,
      contextWindow: 65_536,
      vision: false,
    }),
  )
  assert.equal(narrowed.item.version, 3)
  assert.equal(narrowed.item.contextWindow, 65_536)
  assert.equal(narrowed.item.vision, false)
  assert.equal(narrowed.item.probe.state, 'stale')
  assert.equal(narrowed.item.probe.checkedAt, null)

  const fixedReasoning = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${model.id}`, {
      expectedVersion: 3,
      reasoning: false,
    }),
  )
  assert.equal(fixedReasoning.item.version, 4)
  assert.equal(fixedReasoning.item.reasoning, false)
  assert.equal(fixedReasoning.item.reasoningEffort, undefined)
  assert.equal(fixedReasoning.item.probe.state, 'stale')

  targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  target = targets.find((item: any) => item.id === model.id)
  assert.ok(target)
  assert.equal(target.version, 4)
  assert.deepEqual(target.models[0].reasoningOptions, [])
  assert.deepEqual(target.models[0].mimeTypes, [])
  assert.equal(target.models[0].maxBytes, 0)

  // Disabling hides the model target from the enabled catalog but keeps it in /studio/models.
  const disabled = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${model.id}`, {
      expectedVersion: 4,
      enabled: false,
    }),
  )
  assert.equal(disabled.item.version, 5)
  assert.equal(disabled.item.enabled, false)
  targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  assert.equal(
    targets.find((item: any) => item.id === model.id),
    undefined,
  )
  const listed = dataOf(await read(app, '/api/v1/studio/models')).items.find(
    (item: any) => item.id === model.id,
  )
  assert.equal(listed.enabled, false)
  assert.equal(listed.version, 5)

  // Direct DB sanity: one active latest version and target rows share the version.
  const latestModel = services.db
    .prepare('SELECT version, remote_model, provider FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(model.id) as any
  assert.equal(Number(latestModel.version), 5)
  assert.equal(latestModel.remote_model, 'gemini-pro.1:latest')
  assert.equal(latestModel.provider, provider.id)
  const modelTargets = services.db
    .prepare("SELECT version, enabled FROM studio_targets WHERE kind = 'model' AND id = ? ORDER BY version ASC")
    .all(model.id) as Array<{ version: number; enabled: number }>
  assert.equal(modelTargets.length, 5)
  assert.equal(modelTargets.filter((item) => Number(item.enabled) === 1).length, 0)

  const deleteInUse = await write(app, 'DELETE', `/api/v1/studio/providers/${provider.id}`, {
    expectedVersion: 1,
  })
  assert.equal(deleteInUse.statusCode, 409)
  assert.equal(errorCode(deleteInUse), 'RESOURCE_IN_USE')
})

test('profiles: defaults, validation, target sync, built-in protection and requests', async (context) => {
  const root = makeTempDir('relay-studio-catalog-profiles-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const initial = dataOf(await read(app, '/api/v1/studio/profiles'))
  assert.equal(initial.nextCursor, null)
  const builtinAgent = initial.items.find((item: any) => item.id === 'ag-qh')
  const builtinBot = initial.items.find((item: any) => item.id === 'bot-release')
  assert.ok(builtinAgent, 'built-in agent ag-qh is listed')
  assert.ok(builtinBot, 'built-in bot bot-release is listed')
  assert.equal(builtinAgent.kind, 'agent')
  assert.equal(builtinAgent.harness, 'DSH')
  assert.equal(builtinBot.kind, 'bot')

  const botsOnly = dataOf(await read(app, '/api/v1/studio/profiles?kind=bot')).items
  assert.ok(botsOnly.every((item: any) => item.kind === 'bot'))
  const search = dataOf(await read(app, '/api/v1/studio/profiles?q=%E9%9D%92%E7%A6%BE')).items
  assert.deepEqual(search.map((item: any) => item.id), ['ag-qh'])
  assert.equal(dataOf(await read(app, '/api/v1/studio/profiles/ag-qh')).item.id, 'ag-qh')
  assert.equal((await read(app, '/api/v1/studio/profiles/PRF-missing')).statusCode, 404)

  const validationCases: Array<Record<string, unknown>> = [
    { kind: 'agent', name: '无引擎', bio: '缺少 harness' },
    { kind: 'bot', name: '坏模板', bio: '模板非法', template: 'unknown' },
    { kind: 'bot', name: '坏工具', bio: '写入缺少 files', tools: ['write'] },
    { kind: 'bot', name: 'x'.repeat(41), bio: '名称过长' },
    { kind: 'bot', name: '职责过长', bio: 'x'.repeat(601) },
    { kind: 'bot', name: '未知模型', bio: '模型不存在', modelId: 'mdl-missing' },
    { kind: 'agent', name: '相对目录', bio: '相对 cwd', harness: 'PI', cwd: 'relative/dir' },
    { kind: 'bot', name: '带引擎', bio: 'bot 不接受 harness', harness: 'PI' },
    { kind: 'agent', name: '带模板', bio: 'agent 不接受 template', harness: 'PI', template: 'blank' },
  ]
  for (const payload of validationCases) {
    const response = await write(app, 'POST', '/api/v1/studio/profiles', payload)
    assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} -> ${response.body}`)
    assert.equal(errorCode(response), 'VALIDATION_ERROR')
  }

  const revisionBefore = dataOf(await read(app, '/api/v1/studio/capabilities')).catalogRevision
  const botResponse = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'bot',
    name: '审查助手',
    bio: '审查改动并指出风险',
    glyph: '审',
    modelId: 'mdl-chat',
    reasoningEffort: 'low',
    template: 'review',
    tools: ['files', 'checks', 'preview', 'write'],
    projectIds: ['PRJ-1'],
    enabled: true,
  })
  assert.equal(botResponse.statusCode, 201, botResponse.body)
  const botData = dataOf(botResponse)
  const bot = botData.item
  assert.match(bot.id, /^PRF-/)
  assert.equal(bot.kind, 'bot')
  assert.equal(bot.version, 1)
  assert.equal(bot.template, 'review')
  assert.deepEqual(bot.tools, ['files', 'checks', 'preview', 'write'])
  assert.deepEqual(bot.projectIds, ['PRJ-1'])
  assert.equal(bot.modelId, 'mdl-chat')
  assert.equal(bot.reasoningEffort, 'low')
  assert.equal(bot.harness, null)
  assert.ok(botData.catalogRevision > revisionBefore)

  const opencodeAgent = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'agent',
    name: 'OpenCode 代理',
    bio: 'OpenCode v2 探测通过后可执行工程任务',
    harness: 'OPENCODE',
  })
  assert.equal(opencodeAgent.statusCode, 201, opencodeAgent.body)
  assert.equal(dataOf(opencodeAgent).item.harness, 'OPENCODE')

  const agentResponse = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'agent',
    name: '自定义代理',
    bio: '检查项目并运行检查',
    glyph: '代',
    harness: 'DSH',
    modelId: 'mdl-chat',
    reasoningEffort: 'high',
    command: 'opencode',
    args: ['--run', 'check'],
    cwd: process.cwd(),
    permission: 'workspace',
  })
  assert.equal(agentResponse.statusCode, 201, agentResponse.body)
  const agent = dataOf(agentResponse).item
  assert.match(agent.id, /^PRF-/)
  assert.equal(agent.kind, 'agent')
  assert.equal(agent.harness, 'DSH')
  assert.equal(agent.command, 'opencode')
  assert.deepEqual(agent.args, ['--run', 'check'])
  assert.equal(agent.cwd, process.cwd())
  assert.equal(agent.permission, 'workspace')
  assert.equal(agent.launchConfigApplied, false)
  assert.deepEqual(agent.displayOnlyFields, ['command', 'args', 'cwd'])
  assert.equal(agent.template, null)

  let targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  let botTarget = targets.find((item: any) => item.kind === 'bot' && item.id === bot.id)
  let agentTarget = targets.find((item: any) => item.kind === 'agent' && item.id === agent.id)
  assert.ok(botTarget, 'created bot target is listed')
  assert.ok(agentTarget, 'created agent target is listed')
  assert.deepEqual(botTarget.routes, ['reply'])
  assert.equal(botTarget.defaultModelId, 'mdl-chat')
  assert.equal(botTarget.models[0].id, 'mdl-chat')
  assert.deepEqual(botTarget.routes, ['reply'])
  assert.deepEqual(agentTarget.routes, ['reply', 'task'])
  assert.equal(agentTarget.harness, 'DSH')
  assert.equal(agentTarget.permission, 'workspace')
  assert.equal(agentTarget.launchConfigApplied, false)
  assert.deepEqual(agentTarget.displayOnlyFields, ['command', 'args', 'cwd'])
  assert.equal(agentTarget.defaultModelId, 'mdl-chat')

  // Omitting modelId resolves to an enabled default model at creation time.
  const defaultModelBotResponse = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'bot',
    name: '默认模型助手',
    bio: '未指定模型时解析默认模型',
  })
  assert.equal(defaultModelBotResponse.statusCode, 201, defaultModelBotResponse.body)
  const defaultModelBot = dataOf(defaultModelBotResponse).item
  assert.equal(defaultModelBot.modelId, 'mdl-chat')
  targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  const defaultModelTarget = targets.find(
    (item: any) => item.kind === 'bot' && item.id === defaultModelBot.id,
  )
  assert.equal(defaultModelTarget.defaultModelId, 'mdl-chat')
  assert.equal(defaultModelTarget.models[0].id, 'mdl-chat')

  // When no enabled model exists, profile creation is rejected up front.
  const modelIds = ['mdl-chat', 'mdl-vision'] as const
  for (const modelId of modelIds) {
    const current = dataOf(await read(app, `/api/v1/studio/models/${modelId}`)).item
    const disabled = await write(app, 'PATCH', `/api/v1/studio/models/${modelId}`, {
      expectedVersion: current.version,
      enabled: false,
    })
    assert.equal(disabled.statusCode, 200, disabled.body)
  }
  const noModelResponse = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'agent',
    name: '无模型代理',
    bio: '无可用模型时拒绝创建',
    harness: 'PI',
  })
  assert.equal(noModelResponse.statusCode, 422, noModelResponse.body)
  assert.equal(errorCode(noModelResponse), 'MODEL_UNAVAILABLE')
  for (const modelId of modelIds) {
    const current = dataOf(await read(app, `/api/v1/studio/models/${modelId}`)).item
    const enabled = await write(app, 'PATCH', `/api/v1/studio/models/${modelId}`, {
      expectedVersion: current.version,
      enabled: true,
    })
    assert.equal(enabled.statusCode, 200, enabled.body)
  }

  // Update conflicts and success.
  const updateConflict = await write(app, 'PATCH', `/api/v1/studio/profiles/${bot.id}`, {
    expectedVersion: 4,
    name: '改名',
  })
  assert.equal(updateConflict.statusCode, 409)
  assert.equal(errorCode(updateConflict), 'VERSION_CONFLICT')

  const disabledBot = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/profiles/${bot.id}`, {
      expectedVersion: 1,
      enabled: false,
    }),
  ).item
  assert.equal(disabledBot.version, 2)
  assert.equal(disabledBot.enabled, false)
  targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  assert.equal(
    targets.find((item: any) => item.kind === 'bot' && item.id === bot.id),
    undefined,
  )

  const updatedAgent = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/profiles/${agent.id}`, {
      expectedVersion: 1,
      name: '自定义代理 2',
      reasoningEffort: 'medium',
      permission: 'read',
      args: ['--check'],
    }),
  ).item
  assert.equal(updatedAgent.version, 2)
  assert.equal(updatedAgent.name, '自定义代理 2')
  assert.equal(updatedAgent.reasoningEffort, 'medium')
  assert.equal(updatedAgent.permission, 'read')
  assert.deepEqual(updatedAgent.args, ['--check'])
  targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  const agentTargetVersions = targets.filter(
    (item: any) => item.kind === 'agent' && item.id === agent.id,
  )
  assert.equal(agentTargetVersions.length, 1)
  assert.equal(agentTargetVersions[0].version, 2)
  assert.equal(agentTargetVersions[0].name, '自定义代理 2')

  // Built-in protections: name locked, can disable, cannot delete.
  const renameBuiltin = await write(app, 'PATCH', '/api/v1/studio/profiles/bot-release', {
    expectedVersion: 1,
    name: '新名字',
  })
  assert.equal(renameBuiltin.statusCode, 409)
  assert.equal(errorCode(renameBuiltin), 'RESOURCE_IN_USE')

  const disableBuiltin = dataOf(
    await write(app, 'PATCH', '/api/v1/studio/profiles/bot-release', {
      expectedVersion: 1,
      enabled: false,
    }),
  ).item
  assert.equal(disableBuiltin.version, 2)
  assert.equal(disableBuiltin.enabled, false)

  for (const builtinId of ['ag-qh', 'bot-release', 'matrix']) {
    const response = await write(app, 'DELETE', `/api/v1/studio/profiles/${builtinId}`, undefined)
    assert.equal(response.statusCode, 409, builtinId)
    assert.equal(errorCode(response), 'RESOURCE_IN_USE')
  }

  // Profile requests can be seeded in the table and answered once.
  const emptyRequests = dataOf(await read(app, `/api/v1/studio/profiles/${bot.id}/requests`))
  assert.deepEqual(emptyRequests, { items: [], nextCursor: null })

  const missingRequest = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-missing/answer`,
    { expectedVersion: 1, optionId: '补充回滚步骤' },
  )
  assert.equal(missingRequest.statusCode, 404)
  assert.equal(errorCode(missingRequest), 'RESOURCE_NOT_FOUND')

  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_profile_requests(
        id, profile_id, version, project_id, path, question, options_json, state,
        conversation_id, created_at, updated_at
      ) VALUES ('REQ-1', ?, 1, NULL, 'README.md', '发布说明缺少回滚步骤', ?, 'pending', NULL, ?, ?)`,
    )
    .run(bot.id, JSON.stringify(['补充回滚步骤', '只列风险']), now, now)

  const listedRequests = dataOf(await read(app, `/api/v1/studio/profiles/${bot.id}/requests`))
  assert.equal(listedRequests.nextCursor, null)
  assert.equal(listedRequests.items.length, 1)
  const requestItem = listedRequests.items[0]
  assert.deepEqual(requestItem, {
    id: 'REQ-1',
    version: 1,
    projectId: null,
    path: 'README.md',
    question: '发布说明缺少回滚步骤',
    options: ['补充回滚步骤', '只列风险'],
    state: 'pending',
    conversationId: null,
  })

  const badVersion = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
    { expectedVersion: 2, optionId: '补充回滚步骤' },
  )
  assert.equal(badVersion.statusCode, 409)
  assert.equal(errorCode(badVersion), 'VERSION_CONFLICT')

  const badOption = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
    { expectedVersion: 1, optionId: '不存在的选项' },
  )
  assert.equal(badOption.statusCode, 400)
  assert.equal(errorCode(badOption), 'VALIDATION_ERROR')

  const countConversations = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as {
        count: number | bigint
      }).count,
    )
  const countTurns = (conversationId?: string) => {
    const row = (conversationId
      ? services.db
          .prepare('SELECT COUNT(*) AS count FROM studio_turns WHERE cid = ?')
          .get(conversationId)
      : services.db.prepare('SELECT COUNT(*) AS count FROM studio_turns').get()) as {
      count: number | bigint
    }
    return Number(row.count)
  }
  const conversationsBeforeDisabled = countConversations()
  const turnsBeforeDisabled = countTurns()

  // A disabled profile cannot answer through a ghost conversation.
  const disabledAnswer = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
    { expectedVersion: 1, optionId: '补充回滚步骤' },
  )
  assert.equal(disabledAnswer.statusCode, 409, disabledAnswer.body)
  assert.equal(errorCode(disabledAnswer), 'INVALID_STATE_TRANSITION')
  assert.equal(disabledAnswer.json().error.details.reason, 'profile_disabled')
  assert.equal(countConversations(), conversationsBeforeDisabled)
  assert.equal(countTurns(), turnsBeforeDisabled)
  const stillPending = dataOf(await read(app, `/api/v1/studio/profiles/${bot.id}/requests`)).items[0]
  assert.equal(stillPending.state, 'pending')
  assert.equal(stillPending.version, 1)

  const reenabledBot = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/profiles/${bot.id}`, {
      expectedVersion: 2,
      enabled: true,
    }),
  ).item
  assert.equal(reenabledBot.version, 3)
  assert.equal(reenabledBot.enabled, true)

  const answerKey = key('answer')
  const answeredResponse = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
    { expectedVersion: 1, optionId: '补充回滚步骤' },
    answerKey,
  )
  assert.equal(answeredResponse.statusCode, 200, answeredResponse.body)
  const answer = dataOf(answeredResponse)
  assert.equal(answer.state, 'answered')
  assert.match(answer.conversationId, /^CNV-/)
  assert.match(answer.turnId, /^TURN-/)

  // The answer creates real conversation, member target/turn and generation rows.
  const conversationRow = services.db
    .prepare('SELECT id, state FROM work_conversations WHERE id = ?')
    .get(answer.conversationId) as { id: string; state: string } | undefined
  assert.ok(conversationRow, 'real work_conversations row exists')
  assert.equal(conversationRow.state, 'active')
  const studioConversationRow = services.db
    .prepare('SELECT cid, protocol FROM studio_conversations WHERE cid = ?')
    .get(answer.conversationId) as { cid: string; protocol: number } | undefined
  assert.ok(studioConversationRow, 'real studio_conversations row exists')
  assert.equal(Number(studioConversationRow.protocol), 1)
  const turnRow = services.db
    .prepare(
      `SELECT id, cid, route, target_kind, target_id, target_version
       FROM studio_turns WHERE id = ?`,
    )
    .get(answer.turnId) as
    | {
        id: string
        cid: string
        route: string
        target_kind: string
        target_id: string
        target_version: number
      }
    | undefined
  assert.ok(turnRow, 'real studio_turns row exists')
  assert.equal(turnRow.cid, answer.conversationId)
  assert.equal(turnRow.route, 'reply')
  assert.equal(turnRow.target_kind, 'bot')
  assert.equal(turnRow.target_id, bot.id)
  assert.equal(Number(turnRow.target_version), 3)
  const generationRow = services.db
    .prepare('SELECT id, cid, turn_id, state FROM studio_generations WHERE turn_id = ?')
    .get(answer.turnId) as
    | { id: string; cid: string; turn_id: string; state: string }
    | undefined
  assert.ok(generationRow, 'real studio_generations row exists')
  assert.equal(generationRow.cid, answer.conversationId)
  const userItems = services.db
    .prepare(
      `SELECT source_type, body FROM work_conversation_items
       WHERE work_conversation_id = ? ORDER BY seq ASC`,
    )
    .all(answer.conversationId) as Array<{ source_type: string; body: string | null }>
  assert.ok(
    userItems.some(
      (item) => item.source_type === 'studio_user' && String(item.body ?? '').includes('补充回滚步骤'),
    ),
    'the chosen option is written as a real user input',
  )
  await waitFor(
    () =>
      services.db
        .prepare('SELECT state FROM studio_generations WHERE id = ?')
        .get(generationRow.id) as { state: string },
    (row) => row.state === 'completed' || row.state === 'failed' || row.state === 'stopped',
  )
  const completedGeneration = services.db
    .prepare('SELECT state FROM studio_generations WHERE id = ?')
    .get(generationRow.id) as { state: string }
  assert.equal(completedGeneration.state, 'completed')
  const replyItem = services.db
    .prepare(
      `SELECT body FROM work_conversation_items
       WHERE work_conversation_id = ? AND source_type = 'studio_reply'
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(answer.conversationId) as { body: string | null } | undefined
  assert.ok(String(replyItem?.body ?? '').trim().length > 0, 'a real reply item was produced')
  assert.equal(countTurns(answer.conversationId), 1)

  const opened = await read(app, `/api/v1/conversations/${answer.conversationId}`)
  assert.equal(opened.statusCode, 200, opened.body)
  assert.equal(opened.json().data.conversation.id, answer.conversationId)
  assert.equal(opened.json().data.studio.latestTurnId, answer.turnId)

  // Idempotent replay returns the same conversation/turn and adds no second turn.
  const replay = dataOf(
    await write(
      app,
      'POST',
      `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
      { expectedVersion: 1, optionId: '补充回滚步骤' },
      answerKey,
    ),
  )
  assert.deepEqual(replay, answer)
  assert.equal(countTurns(answer.conversationId), 1)

  const repeat = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-1/answer`,
    { expectedVersion: 1, optionId: '补充回滚步骤' },
  )
  assert.equal(repeat.statusCode, 409)
  assert.equal(errorCode(repeat), 'VERSION_CONFLICT')
  assert.equal(countTurns(answer.conversationId), 1)

  const afterAnswer = dataOf(await read(app, `/api/v1/studio/profiles/${bot.id}/requests`)).items[0]
  assert.equal(afterAnswer.state, 'answered')
  assert.equal(afterAnswer.version, 2)
  assert.equal(afterAnswer.conversationId, answer.conversationId)

  // A request linked to an existing writable Studio conversation reuses it.
  services.db
    .prepare(
      `INSERT INTO studio_profile_requests(
        id, profile_id, version, project_id, path, question, options_json, state,
        conversation_id, created_at, updated_at
      ) VALUES ('REQ-2', ?, 1, NULL, 'README.md', '继续补充发布检查', ?, 'pending', ?, ?, ?)`,
    )
    .run(bot.id, JSON.stringify(['继续', '停止']), answer.conversationId, now, now)
  const reusedResponse = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-2/answer`,
    { expectedVersion: 1, optionId: '继续' },
  )
  assert.equal(reusedResponse.statusCode, 200, reusedResponse.body)
  const reusedAnswer = dataOf(reusedResponse)
  assert.equal(reusedAnswer.conversationId, answer.conversationId)
  assert.notEqual(reusedAnswer.turnId, answer.turnId)
  assert.equal(countTurns(answer.conversationId), 2)
  assert.ok(
    services.db.prepare('SELECT 1 AS ok FROM studio_turns WHERE id = ?').get(reusedAnswer.turnId),
  )

  // A canceled/archived conversation is read-only and must not receive a turn.
  services.db
    .prepare(
      `INSERT INTO work_conversations(
        id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
        active_mission_id, created_at, updated_at, archived_at, canceled_at
      ) VALUES ('CNV-READONLY', 'CNV-READONLY', '只读会话', '只读会话', NULL, NULL, 'solo', 'canceled', 0,
        NULL, ?, ?, NULL, ?)`,
    )
    .run(now, now, now)
  services.db
    .prepare('INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)')
    .run('CNV-READONLY', now)
  services.db
    .prepare(
      `INSERT INTO studio_profile_requests(
        id, profile_id, version, project_id, path, question, options_json, state,
        conversation_id, created_at, updated_at
      ) VALUES ('REQ-3', ?, 1, NULL, 'README.md', '只读会话中的请求', ?, 'pending', 'CNV-READONLY', ?, ?)`,
    )
    .run(bot.id, JSON.stringify(['继续']), now, now)
  const readOnlyAnswer = await write(
    app,
    'POST',
    `/api/v1/studio/profiles/${bot.id}/requests/REQ-3/answer`,
    { expectedVersion: 1, optionId: '继续' },
  )
  assert.equal(readOnlyAnswer.statusCode, 409, readOnlyAnswer.body)
  assert.equal(errorCode(readOnlyAnswer), 'CONVERSATION_READ_ONLY')
  assert.equal(countTurns('CNV-READONLY'), 0)
  const request3 = services.db
    .prepare('SELECT state, version, conversation_id FROM studio_profile_requests WHERE id = ?')
    .get('REQ-3') as { state: string; version: number; conversation_id: string | null }
  assert.equal(request3.state, 'pending')
  assert.equal(Number(request3.version), 1)
  assert.equal(request3.conversation_id, 'CNV-READONLY')

  // A profile with request history cannot be deleted; the agent can.
  const botDeleteInUse = await write(app, 'DELETE', `/api/v1/studio/profiles/${bot.id}`, {
    expectedVersion: 3,
  })
  assert.equal(botDeleteInUse.statusCode, 409)
  assert.equal(errorCode(botDeleteInUse), 'RESOURCE_IN_USE')

  const agentDeleteConflict = await write(app, 'DELETE', `/api/v1/studio/profiles/${agent.id}`, {
    expectedVersion: 1,
  })
  assert.equal(agentDeleteConflict.statusCode, 409)
  assert.equal(errorCode(agentDeleteConflict), 'VERSION_CONFLICT')

  const deleted = dataOf(
    await write(app, 'DELETE', `/api/v1/studio/profiles/${agent.id}`, { expectedVersion: 2 }),
  )
  assert.equal(deleted.removed, true)
  assert.equal((await read(app, `/api/v1/studio/profiles/${agent.id}`)).statusCode, 404)
  targets = dataOf(await read(app, '/api/v1/studio/targets')).items
  assert.equal(
    targets.find((item: any) => item.kind === 'agent' && item.id === agent.id),
    undefined,
  )
  const persistedProfile = services.db
    .prepare('SELECT 1 AS ok FROM studio_profiles WHERE id = ?')
    .get(agent.id)
  assert.equal(persistedProfile, undefined)
})

test('models accept configurable custom reasoning options and validate defaults', async (context) => {
  const root = makeTempDir('relay-studio-custom-reasoning-catalog-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Reasoning provider',
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:9/v1',
    }),
  ).item

  const created = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: provider.id,
      code: 'custom-reasoner',
      name: 'Custom Reasoner',
      contextWindow: 131_072,
      vision: false,
      reasoning: true,
      reasoningOptions: ['Low', ' high ', 'xhigh', 'MAX', 'high'],
      reasoningEffort: 'XHIGH',
    }),
  ).item
  assert.deepEqual(created.reasoningOptions, ['low', 'high', 'xhigh', 'max'])
  assert.equal(created.reasoningEffort, 'xhigh')

  let targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  let target = targets.find((item: any) => item.id === created.id)
  assert.ok(target)
  assert.deepEqual(target.models[0].reasoningOptions, ['low', 'high', 'xhigh', 'max'])

  const updated = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${created.id}`, {
      expectedVersion: 1,
      reasoningOptions: ['minimal', 'low', 'max'],
      reasoningEffort: 'max',
    }),
  ).item
  assert.equal(updated.version, 2)
  assert.deepEqual(updated.reasoningOptions, ['minimal', 'low', 'max'])
  assert.equal(updated.reasoningEffort, 'max')

  targets = dataOf(await read(app, '/api/v1/studio/targets?kind=model')).items
  target = targets.find((item: any) => item.id === created.id)
  assert.deepEqual(target.models[0].reasoningOptions, ['minimal', 'low', 'max'])

  for (const payload of [
    {
      providerId: provider.id,
      code: 'bad-default',
      name: 'Bad default',
      contextWindow: 8192,
      vision: false,
      reasoning: true,
      reasoningOptions: ['low', 'high'],
      reasoningEffort: 'max',
    },
    {
      providerId: provider.id,
      code: 'bad-token',
      name: 'Bad token',
      contextWindow: 8192,
      vision: false,
      reasoning: true,
      reasoningOptions: ['low', 'bad value'],
    },
    {
      providerId: provider.id,
      code: 'only-auto',
      name: 'Only auto',
      contextWindow: 8192,
      vision: false,
      reasoning: true,
      reasoningOptions: ['auto'],
    },
    {
      providerId: provider.id,
      code: 'fixed-with-options',
      name: 'Fixed with options',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
      reasoningOptions: ['high'],
    },
  ]) {
    const rejected = await write(app, 'POST', '/api/v1/studio/models', payload)
    assert.equal(rejected.statusCode, 400, rejected.body)
  }

  const removingDefault = await write(app, 'PATCH', `/api/v1/studio/models/${created.id}`, {
    expectedVersion: 2,
    reasoningOptions: ['minimal', 'low'],
  })
  assert.equal(removingDefault.statusCode, 400, removingDefault.body)
})

test('reply submission rejects a disabled target model before creating a turn or generation', async (context) => {
  const root = makeTempDir('relay-studio-disabled-model-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  services.db
    .prepare("UPDATE studio_models SET enabled = 0 WHERE id = 'mdl-chat' AND version = 1")
    .run()
  const response = await write(app, 'POST', '/api/v1/studio/conversations', {
    input: {
      clientId: 'disabled-model-reply',
      body: 'hello disabled model',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.equal(response.statusCode, 422, response.body)
  assert.equal(errorCode(response), 'MODEL_UNAVAILABLE')
  assert.equal(
    Number((services.db.prepare('SELECT COUNT(*) AS count FROM studio_generations').get() as { count: number }).count),
    0,
  )
  assert.equal(
    Number((services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count),
    0,
  )
})
