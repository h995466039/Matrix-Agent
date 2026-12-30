import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { ApiError } from '../src/errors.js'
import { resolveStudioModel } from '../src/studio/provider-runtime.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

interface RecordedRequest {
  method: string
  path: string
  authorization: string | undefined
}

interface TestServer {
  origin: string
  endpoint: string
  requests: RecordedRequest[]
}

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

async function startServer(
  context: { after: (fn: () => unknown) => void },
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<TestServer> {
  const requests: RecordedRequest[] = []
  const server = http.createServer((request, response) => {
    requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      authorization: request.headers.authorization,
    })
    handler(request, response)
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

function installEnvCredential(
  context: { after: (fn: () => unknown) => void },
  prefix: string,
  options: { endpointUrl?: string; keyValue?: string | null },
): { ref: string; suffix: string; keyEnv: string; urlEnv: string } {
  const suffix = `${prefix}_${Math.random().toString(36).slice(2).toUpperCase()}`
  const keyEnv = `MATRIX_STUDIO_KEY_${suffix}`
  const urlEnv = `MATRIX_STUDIO_URL_${suffix}`
  if (options.endpointUrl !== undefined) process.env[urlEnv] = options.endpointUrl
  if (options.keyValue !== null && options.keyValue !== undefined) {
    process.env[keyEnv] = options.keyValue
  }
  context.after(() => {
    delete process.env[keyEnv]
    delete process.env[urlEnv]
  })
  return { ref: `env:${keyEnv}`, suffix, keyEnv, urlEnv }
}

function assertApiError(fn: () => unknown, code: string, messagePart?: string): ApiError {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof ApiError, `expected ApiError, got ${String(caught)}`)
  assert.equal(caught.code, code)
  if (messagePart) assert.match(caught.message, new RegExp(messagePart))
  return caught
}

test('OpenAI-compatible provider uses real GET /models for test, probe, import and model probe', async (context) => {
  const root = makeTempDir('relay-studio-provider-http-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  let responseMode: 'ok' | 'renamed' = 'ok'
  const server = await startServer(context, (request, response) => {
    if (request.url !== '/v1/models') {
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end('{"error":"not found"}')
      return
    }
    const models =
      responseMode === 'ok'
        ? [
            {
              id: 'model-a',
              name: 'Model A',
              context_window: 65_536,
              reasoning: true,
            },
            {
              id: 'model-b',
              name: 'Model B',
              context_length: 131_072,
              capabilities: { vision: true, reasoning: true },
            },
            { id: 'model-a', name: 'Duplicate A' },
            { id: 'bad id with spaces' },
            'model-c',
          ]
        : [{ id: 'other-model' }]
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: models }))
  })
  const credential = installEnvCredential(context, 'PROVIDER_HTTP', {
    endpointUrl: `${server.endpoint}/`,
    keyValue: 'runtime-secret',
  })
  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地 OpenAI 兼容',
      protocol: 'openai-compatible',
      endpoint: `${server.endpoint}/`,
      credentialRef: credential.ref,
    }),
  ).item
  assert.equal(provider.endpoint, server.endpoint)
  assert.equal(provider.credentialState, 'ready')

  // Test connection is real, idempotent and sends the configured bearer key.
  const testKey = key('test-provider')
  const testedResponse = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${provider.id}/test`,
    undefined,
    testKey,
  )
  const tested = dataOf(testedResponse)
  assert.equal(tested.state, 'ok', testedResponse.body)
  assert.equal(tested.reason, null)
  assert.equal(server.requests.length, 1)
  assert.deepEqual(
    { method: server.requests[0]?.method, path: server.requests[0]?.path },
    { method: 'GET', path: '/v1/models' },
  )
  assert.equal(server.requests[0]?.authorization, 'Bearer runtime-secret')
  const replayed = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined, testKey),
  )
  assert.deepEqual(replayed, tested)
  assert.equal(server.requests.length, 1, 'idempotent replay does not hit the provider again')

  const probe = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/probe`, {
      expectedVersion: 1,
    }),
  )
  assert.equal(probe.state, 'ok')
  assert.equal(probe.reason, null)
  assert.match(probe.probeId, /^PB-/)
  assert.ok(Date.parse(probe.expiresAt) > Date.now())
  assert.deepEqual(
    probe.items.map((item: any) => item.code),
    ['model-a', 'model-b', 'model-c'],
  )
  const itemA = probe.items.find((item: any) => item.code === 'model-a')
  const itemB = probe.items.find((item: any) => item.code === 'model-b')
  assert.deepEqual(itemA.capabilities, { vision: false, reasoning: true, contextWindow: 65_536 })
  assert.deepEqual(itemB.capabilities, { vision: true, reasoning: true, contextWindow: 131_072 })
  assert.equal(itemA.imported, false)
  assert.equal(itemA.name, 'Model A')

  const revisionBeforeImport = dataOf(await read(app, '/api/v1/studio/models')).catalogRevision
  const importKey = key('import-models')
  const importBody = {
    expectedVersion: 1,
    probeId: probe.probeId,
    codes: ['model-a', 'model-b'],
  }
  const imported = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, importBody, importKey),
  )
  assert.equal(imported.items.length, 2)
  assert.equal(imported.skipped, 0)
  assert.ok(imported.catalogRevision > revisionBeforeImport)
  const importedA = imported.items.find((item: any) => item.code === 'model-a')
  assert.ok(importedA)
  assert.equal(importedA.contextWindow, 65_536)
  assert.equal(importedA.vision, false)
  assert.equal(importedA.reasoning, true)
  assert.equal(importedA.credentialState, 'ready')
  assert.equal(importedA.probe.state, 'ok')
  assert.ok(!JSON.stringify(imported).includes('runtime-secret'))
  assert.ok(!JSON.stringify(imported).includes(credential.ref))

  // Import replay + dedupe: same idempotency key replays, a new key skips duplicates.
  const importedReplay = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, importBody, importKey),
  )
  assert.deepEqual(importedReplay, imported)
  const importedAgain = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/import`, {
      expectedVersion: 1,
      probeId: probe.probeId,
      codes: ['model-a', 'model-b'],
    }),
  )
  assert.deepEqual(importedAgain.items, [])
  assert.equal(importedAgain.skipped, 2)
  assert.equal(importedAgain.catalogRevision, imported.catalogRevision)

  // Model probe verifies the remote code against the provider's model list.
  const countsBeforeProbe = server.requests.length
  const probed = dataOf(
    await write(app, 'POST', `/api/v1/studio/models/${importedA.id}/probe`, { version: 1 }),
  )
  assert.equal(probed.model.id, importedA.id)
  assert.equal(probed.model.version, 1)
  assert.equal(probed.model.probe.state, 'ok')
  assert.equal(probed.model.probe.checkedAt !== null, true)
  assert.equal(probed.model.probe.reason, null)
  assert.equal(server.requests.length, countsBeforeProbe + 1)
  assert.equal(server.requests.at(-1)?.path, '/v1/models')
  assert.equal(server.requests.at(-1)?.authorization, 'Bearer runtime-secret')

  responseMode = 'renamed'
  const missing = dataOf(
    await write(app, 'POST', `/api/v1/studio/models/${importedA.id}/probe`, { version: 1 }),
  )
  assert.equal(missing.model.version, 1)
  assert.equal(missing.model.probe.state, 'failed')
  assert.match(missing.model.probe.reason ?? '', /model-a/)
})

test('provider requests fail cleanly on HTTP errors, redirects, oversized bodies, invalid responses and timeouts', async (context) => {
  const root = makeTempDir('relay-studio-provider-errors-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  let mode: 'error' | 'redirect' | 'huge' | 'invalid' | 'missing' | 'slow' = 'error'
  const server = await startServer(context, (request, response) => {
    if (mode === 'error') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: `upstream failure ${request.headers.authorization ?? ''}` }))
      return
    }
    if (mode === 'redirect') {
      response.writeHead(302, { Location: '/v1/models-target' })
      response.end()
      return
    }
    if (mode === 'huge') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(`{"data":[${'x'.repeat(1024 * 1024 + 64)}]}`)
      return
    }
    if (mode === 'invalid') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end('not-json')
      return
    }
    if (mode === 'missing') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ object: 'list' }))
      return
    }
    setTimeout(() => {
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'slow-model' }] }))
      }
    }, 400)
  })
  const credential = installEnvCredential(context, 'PROVIDER_ERRORS', {
    endpointUrl: server.endpoint,
    keyValue: 'error-secret-key',
  })
  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '错误供应商',
      protocol: 'openai-compatible',
      endpoint: server.endpoint,
      credentialRef: credential.ref,
    }),
  ).item
  const model = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: provider.id,
      code: 'model-a',
      name: 'Model A',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item

  mode = 'error'
  const failedTest = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(failedTest.state, 'failed')
  assert.match(failedTest.reason ?? '', /HTTP 500/)
  assert.ok(!JSON.stringify(failedTest).includes('error-secret-key'))
  const failedProbe = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/probe`, {
      expectedVersion: 1,
    }),
  )
  assert.equal(failedProbe.state, 'failed')
  assert.match(failedProbe.reason ?? '', /HTTP 500/)
  assert.deepEqual(failedProbe.items, [])
  const failedModelProbe = dataOf(
    await write(app, 'POST', `/api/v1/studio/models/${model.id}/probe`, { version: 1 }),
  )
  assert.equal(failedModelProbe.model.probe.state, 'failed')
  assert.match(failedModelProbe.model.probe.reason ?? '', /HTTP 500/)
  assert.ok(!JSON.stringify(failedModelProbe).includes('error-secret-key'))

  mode = 'redirect'
  const requestsBeforeRedirect = server.requests.length
  const redirectTest = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(redirectTest.state, 'failed')
  assert.match(redirectTest.reason ?? '', /重定向/)
  assert.equal(server.requests.length, requestsBeforeRedirect + 1)
  assert.equal(server.requests.at(-1)?.path, '/v1/models')

  mode = 'huge'
  const hugeTest = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(hugeTest.state, 'failed')
  assert.match(hugeTest.reason ?? '', /大小限制|超过/)

  mode = 'invalid'
  const invalidTest = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(invalidTest.state, 'failed')
  assert.match(invalidTest.reason ?? '', /JSON/)

  mode = 'missing'
  const missingListTest = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  assert.equal(missingListTest.state, 'failed')
  assert.match(missingListTest.reason ?? '', /模型列表/)

  const previousTimeout = process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
  process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS = '120'
  context.after(() => {
    if (previousTimeout === undefined) delete process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
    else process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS = previousTimeout
  })
  mode = 'slow'
  const startedAt = Date.now()
  const timedOut = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${provider.id}/test`, undefined),
  )
  const elapsed = Date.now() - startedAt
  assert.equal(timedOut.state, 'failed')
  assert.match(timedOut.reason ?? '', /超时/)
  assert.ok(elapsed < 2_000, `timeout test took too long: ${elapsed}ms`)
})

test('credentials are env-only, URL-matched, redacted and legacy references prompt migration', async (context) => {
  const root = makeTempDir('relay-studio-provider-credentials-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const endpoint = 'http://127.0.0.1:9/v1'

  const legacy = 'keychain:legacy-provider'
  const rejectedLegacy = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Legacy',
    protocol: 'openai-compatible',
    endpoint,
    credentialRef: legacy,
  })
  assert.equal(rejectedLegacy.statusCode, 400)
  assert.equal(errorCode(rejectedLegacy), 'VALIDATION_ERROR')
  assert.ok(!rejectedLegacy.body.includes(legacy))

  const plaintext = 'sk-very-private-secret'
  const rejectedPlaintext = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Plaintext',
    protocol: 'openai-compatible',
    endpoint,
    credentialRef: plaintext,
  })
  assert.equal(rejectedPlaintext.statusCode, 400)
  assert.equal(errorCode(rejectedPlaintext), 'VALIDATION_ERROR')
  assert.ok(!rejectedPlaintext.body.includes(plaintext))

  const badEnvName = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Old env',
    protocol: 'openai-compatible',
    endpoint,
    credentialRef: 'env:OPENAI_API_KEY',
  })
  assert.equal(badEnvName.statusCode, 400)
  assert.equal(errorCode(badEnvName), 'VALIDATION_ERROR')

  // Missing MATRIX_STUDIO_URL_<NAME>: credential is not usable.
  const missingUrl = installEnvCredential(context, 'CRED_MISSING_URL', {
    keyValue: 'secret-missing-url',
  })
  const missingUrlProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Missing URL',
      protocol: 'openai-compatible',
      endpoint,
      credentialRef: missingUrl.ref,
    }),
  ).item
  assert.equal(missingUrlProvider.credentialState, 'missing')
  assert.match(missingUrlProvider.credentialReason ?? '', new RegExp(missingUrl.urlEnv))
  assert.ok(!JSON.stringify(missingUrlProvider).includes('secret-missing-url'))
  const missingUrlTest = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${missingUrlProvider.id}/test`,
    undefined,
  )
  assert.equal(missingUrlTest.statusCode, 422)
  assert.equal(errorCode(missingUrlTest), 'INVALID_STATE_TRANSITION')
  assert.match(missingUrlTest.json().error.message, new RegExp(missingUrl.urlEnv))
  assert.ok(!missingUrlTest.body.includes('secret-missing-url'))

  // URL env mismatch (prefix/path is not enough; full normalized base must match).
  const mismatch = installEnvCredential(context, 'CRED_MISMATCH', {
    endpointUrl: 'http://127.0.0.1:9',
    keyValue: 'secret-mismatch',
  })
  const mismatchProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Mismatch URL',
      protocol: 'openai-compatible',
      endpoint,
      credentialRef: mismatch.ref,
    }),
  ).item
  assert.equal(mismatchProvider.credentialState, 'missing')
  assert.match(mismatchProvider.credentialReason ?? '', new RegExp(mismatch.urlEnv))
  const mismatchProbe = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${mismatchProvider.id}/probe`,
    { expectedVersion: 1 },
  )
  assert.equal(mismatchProbe.statusCode, 422)
  assert.equal(errorCode(mismatchProbe), 'INVALID_STATE_TRANSITION')
  assert.ok(!mismatchProbe.body.includes('secret-mismatch'))

  // Key env missing: another unrelated variable is never consulted.
  const missingKey = installEnvCredential(context, 'CRED_MISSING_KEY', {
    endpointUrl: endpoint,
  })
  process.env.MATRIX_STUDIO_KEY_UNRELATED = 'unrelated-secret'
  context.after(() => {
    delete process.env.MATRIX_STUDIO_KEY_UNRELATED
  })
  const missingKeyProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Missing key',
      protocol: 'openai-compatible',
      endpoint,
      credentialRef: missingKey.ref,
    }),
  ).item
  assert.equal(missingKeyProvider.credentialState, 'missing')
  assert.match(missingKeyProvider.credentialReason ?? '', new RegExp(missingKey.keyEnv))

  // Valid env reference with normalized trailing slash in URL env becomes ready.
  const ready = installEnvCredential(context, 'CRED_READY', {
    endpointUrl: `${endpoint}/`,
    keyValue: 'secret-ready-value',
  })
  const readyProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Ready',
      protocol: 'openai-compatible',
      endpoint: `${endpoint}/`,
      credentialRef: ready.ref,
    }),
  ).item
  assert.equal(readyProvider.endpoint, endpoint)
  assert.equal(readyProvider.credentialState, 'ready')
  assert.equal(readyProvider.credentialReason, null)
  assert.ok(!JSON.stringify(readyProvider).includes('secret-ready-value'))
  assert.ok(!JSON.stringify(readyProvider).includes(ready.ref))

  // Simulate a row stored by the previous version with a legacy reference.
  services.db
    .prepare('UPDATE studio_providers SET credential_ref = ? WHERE id = ?')
    .run(legacy, readyProvider.id)
  const legacyList = dataOf(await read(app, `/api/v1/studio/providers/${readyProvider.id}`)).item
  assert.equal(legacyList.credentialState, 'missing')
  assert.match(legacyList.credentialReason ?? '', /迁移/)
  assert.ok(!JSON.stringify(legacyList).includes(legacy))
  assert.ok(!JSON.stringify(legacyList).includes('credentialRef'))
  const legacyTest = await write(
    app,
    'POST',
    `/api/v1/studio/providers/${readyProvider.id}/test`,
    undefined,
  )
  assert.equal(legacyTest.statusCode, 422)
  assert.equal(errorCode(legacyTest), 'INVALID_STATE_TRANSITION')
  assert.match(legacyTest.json().error.message, /迁移/)
  assert.ok(!legacyTest.body.includes(legacy))

  // Saving with the same legacy ref keeps it (still unavailable); a new
  // non-env ref is rejected, while migrating to a valid env ref works.
  const preserved = await write(app, 'PATCH', `/api/v1/studio/providers/${readyProvider.id}`, {
    expectedVersion: 1,
    name: 'Ready renamed',
    credentialRef: legacy,
  })
  assert.equal(preserved.statusCode, 200, preserved.body)
  const preservedItem = dataOf(preserved).item
  assert.equal(preservedItem.credentialState, 'missing')
  assert.match(preservedItem.credentialReason ?? '', /迁移/)
  const storedLegacy = services.db
    .prepare('SELECT credential_ref FROM studio_providers WHERE id = ?')
    .get(readyProvider.id) as { credential_ref: string }
  assert.equal(storedLegacy.credential_ref, legacy)
  const rejectedNew = await write(app, 'PATCH', `/api/v1/studio/providers/${readyProvider.id}`, {
    expectedVersion: 2,
    credentialRef: 'keychain:new-ref',
  })
  assert.equal(rejectedNew.statusCode, 400)
  assert.equal(errorCode(rejectedNew), 'VALIDATION_ERROR')
  const migrated = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/providers/${readyProvider.id}`, {
      expectedVersion: 2,
      credentialRef: ready.ref,
    }),
  ).item
  assert.equal(migrated.credentialState, 'ready')
})

test('resolveStudioModel resolves non-fixture providers, supports /v1 bases and rejects invalid state clearly', async (context) => {
  const root = makeTempDir('relay-studio-provider-resolve-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  assertApiError(() => resolveStudioModel(services.db, 'mdl-missing'), 'RESOURCE_NOT_FOUND')
  assertApiError(
    () => resolveStudioModel(services.db, 'mdl-chat'),
    'CAPABILITY_UNSUPPORTED',
    '没有可用的供应商连接',
  )

  const localEndpoint = 'http://127.0.0.1:9/v1'
  const localProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地无凭据',
      protocol: 'openai-compatible',
      endpoint: `${localEndpoint}/`,
    }),
  ).item
  const localModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: localProvider.id,
      code: 'local-chat',
      name: 'Local Chat',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  const resolvedLocal = resolveStudioModel(services.db, localModel.id)
  assert.deepEqual(resolvedLocal, {
    endpoint: localEndpoint,
    remoteModel: 'local-chat',
    protocol: 'openai-compatible',
  })
  assert.equal('apiKey' in resolvedLocal, false)

  const env = installEnvCredential(context, 'RESOLVE_LOCAL', {
    endpointUrl: `${localEndpoint}/`,
    keyValue: 'resolve-local-key',
  })
  const envProvider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: '本地有凭据',
      protocol: 'openai-compatible',
      endpoint: localEndpoint,
      credentialRef: env.ref,
    }),
  ).item
  const envModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: envProvider.id,
      code: 'env-chat',
      name: 'Env Chat',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  assert.deepEqual(resolveStudioModel(services.db, envModel.id), {
    endpoint: localEndpoint,
    apiKey: 'resolve-local-key',
    remoteModel: 'env-chat',
    protocol: 'openai-compatible',
  })

  const disabledModel = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${envModel.id}`, {
      expectedVersion: 1,
      enabled: false,
    }),
  ).item
  assert.equal(disabledModel.enabled, false)
  assertApiError(() => resolveStudioModel(services.db, envModel.id), 'INVALID_STATE_TRANSITION', '停用')

  const disabledModelForProvider = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${localModel.id}`, {
      expectedVersion: 1,
      enabled: false,
    }),
  ).item
  assert.equal(disabledModelForProvider.enabled, false)
  const disabledProviderModel = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/models/${localModel.id}`, {
      expectedVersion: 2,
      enabled: true,
    }),
  ).item
  assert.equal(disabledProviderModel.enabled, true)
  dataOf(
    await write(app, 'PATCH', `/api/v1/studio/providers/${localProvider.id}`, {
      expectedVersion: 1,
      enabled: false,
    }),
  )
  assertApiError(
    () => resolveStudioModel(services.db, localModel.id),
    'INVALID_STATE_TRANSITION',
    '停用',
  )

  const unsupported = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Gemini',
      protocol: 'gemini',
      endpoint: 'https://api.example.com/v1beta',
    }),
  ).item
  const unsupportedModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: unsupported.id,
      code: 'gemini-pro',
      name: 'Gemini Pro',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  assertApiError(
    () => resolveStudioModel(services.db, unsupportedModel.id),
    'CAPABILITY_UNSUPPORTED',
    '暂不支持协议',
  )
  const unsupportedProbe = await write(
    app,
    'POST',
    `/api/v1/studio/models/${unsupportedModel.id}/probe`,
    { version: 1 },
  )
  assert.equal(unsupportedProbe.statusCode, 422)
  assert.equal(errorCode(unsupportedProbe), 'CAPABILITY_UNSUPPORTED')

  // External HTTPS requires an explicit matching URL env + key; no network is touched.
  const externalNoCred = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'External',
      protocol: 'openai-compatible',
      endpoint: 'https://api.example.com/v1',
    }),
  ).item
  assert.equal(externalNoCred.credentialState, 'missing')
  const externalNoCredModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: externalNoCred.id,
      code: 'external-chat',
      name: 'External Chat',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  assertApiError(
    () => resolveStudioModel(services.db, externalNoCredModel.id),
    'INVALID_STATE_TRANSITION',
    'MATRIX_STUDIO_URL_',
  )

  const externalEnv = installEnvCredential(context, 'RESOLVE_EXTERNAL', {
    endpointUrl: 'https://api.example.com/v1/',
    keyValue: 'external-key',
  })
  const externalReady = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'External Ready',
      protocol: 'openai-compatible',
      endpoint: 'https://api.example.com/v1',
      credentialRef: externalEnv.ref,
    }),
  ).item
  const externalModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: externalReady.id,
      code: 'external-ready',
      name: 'External Ready',
      contextWindow: 32_768,
      vision: false,
      reasoning: false,
    }),
  ).item
  assert.deepEqual(resolveStudioModel(services.db, externalModel.id), {
    endpoint: 'https://api.example.com/v1',
    apiKey: 'external-key',
    remoteModel: 'external-ready',
    protocol: 'openai-compatible',
  })

  // A model row pointing at a missing provider fails explicitly.
  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO studio_models(
        id, version, provider, remote_model, endpoint_ref, credential_ref,
        limits_json, probe_json, enabled, updated_at
      ) VALUES (?, 1, ?, ?, ?, NULL, '{}', '{}', 1, ?)`,
    )
    .run('mdl-orphan', 'PV-missing', 'orphan-chat', 'PV-missing', now)
  assertApiError(
    () => resolveStudioModel(services.db, 'mdl-orphan'),
    'INVALID_STATE_TRANSITION',
    '不存在',
  )

  // Fixture model probing remains an explicit fixture demo path.
  const fixtureProbe = dataOf(
    await write(app, 'POST', '/api/v1/studio/models/mdl-chat/probe', { version: 1 }),
  )
  assert.equal(fixtureProbe.model.probe.state, 'ok')
})

test('openai-responses providers support CRUD, loopback keyless and env credentials, /models test/probe/import and protocol-aware runtime access', async (context) => {
  const root = makeTempDir('relay-studio-provider-responses-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const server = await startServer(context, (request, response) => {
    if (request.url !== '/v1/models') {
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end('{"error":"not found"}')
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify({
        object: 'list',
        data: [
          {
            id: 'responses-model',
            name: 'Responses Model',
            context_window: 32_768,
            reasoning: true,
          },
        ],
      }),
    )
  })

  // Loopback openai-responses without credential is keyless and accepted by CRUD.
  const keylessResponse = await write(app, 'POST', '/api/v1/studio/providers', {
    name: 'Responses Loopback',
    protocol: 'openai-responses',
    endpoint: server.endpoint,
  })
  assert.equal(keylessResponse.statusCode, 201, keylessResponse.body)
  const keyless = dataOf(keylessResponse).item
  assert.equal(keyless.protocol, 'openai-responses')
  assert.equal(keyless.credentialState, 'unneeded')
  assert.equal(keyless.credentialReason, null)
  assert.equal(dataOf(await read(app, `/api/v1/studio/providers/${keyless.id}`)).item.protocol, 'openai-responses')
  assert.ok(
    dataOf(await read(app, '/api/v1/studio/providers')).items.some(
      (item: any) => item.id === keyless.id && item.protocol === 'openai-responses',
    ),
  )

  // PATCH accepts protocol and switches loopback to env credentials; secrets stay hidden.
  const credential = installEnvCredential(context, 'RESPONSES_PROVIDER', {
    endpointUrl: `${server.endpoint}/`,
    keyValue: 'responses-secret',
  })
  const patchedResponse = await write(app, 'PATCH', `/api/v1/studio/providers/${keyless.id}`, {
    expectedVersion: 1,
    name: 'Responses Patched',
    protocol: 'openai-responses',
    credentialRef: credential.ref,
  })
  assert.equal(patchedResponse.statusCode, 200, patchedResponse.body)
  const patched = dataOf(patchedResponse).item
  assert.equal(patched.protocol, 'openai-responses')
  assert.equal(patched.name, 'Responses Patched')
  assert.equal(patched.credentialState, 'ready')
  assert.equal(patched.credentialReason, null)
  assert.ok(!JSON.stringify(patchedResponse.body).includes('responses-secret'))
  assert.ok(!JSON.stringify(patchedResponse.body).includes(credential.ref))

  // /test, /probe, /import and model probe all use GET <base>/models.
  const tested = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${patched.id}/test`, undefined),
  )
  assert.equal(tested.state, 'ok')
  assert.equal(server.requests.at(-1)?.method, 'GET')
  assert.equal(server.requests.at(-1)?.path, '/v1/models')
  assert.equal(server.requests.at(-1)?.authorization, 'Bearer responses-secret')

  const probe = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${patched.id}/probe`, {
      expectedVersion: 2,
    }),
  )
  assert.equal(probe.state, 'ok')
  assert.equal(probe.reason, null)
  assert.deepEqual(
    probe.items.map((item: any) => item.code),
    ['responses-model'],
  )
  assert.deepEqual(probe.items[0].capabilities, {
    vision: false,
    reasoning: true,
    contextWindow: 32_768,
  })
  assert.ok(!JSON.stringify(probe).includes('responses-secret'))

  const imported = dataOf(
    await write(app, 'POST', `/api/v1/studio/providers/${patched.id}/import`, {
      expectedVersion: 2,
      probeId: probe.probeId,
      codes: ['responses-model'],
    }),
  )
  assert.equal(imported.items.length, 1)
  const importedModel = imported.items[0]
  assert.equal(importedModel.providerId, patched.id)
  assert.equal(importedModel.code, 'responses-model')
  assert.equal(importedModel.contextWindow, 32_768)
  assert.equal(importedModel.credentialState, 'ready')

  const modelProbe = dataOf(
    await write(app, 'POST', `/api/v1/studio/models/${importedModel.id}/probe`, {
      version: 1,
    }),
  )
  assert.equal(modelProbe.model.probe.state, 'ok')
  assert.equal(server.requests.at(-1)?.path, '/v1/models')
  assert.equal(server.requests.at(-1)?.authorization, 'Bearer responses-secret')
  assert.ok(!JSON.stringify(modelProbe).includes('responses-secret'))

  assert.deepEqual(resolveStudioModel(services.db, importedModel.id), {
    endpoint: server.endpoint,
    apiKey: 'responses-secret',
    remoteModel: 'responses-model',
    protocol: 'openai-responses',
  })

  // Keyless loopback responses model resolves without apiKey.
  const loopbackKeyless = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Loopback Keyless Responses',
      protocol: 'openai-responses',
      endpoint: server.endpoint,
    }),
  ).item
  assert.equal(loopbackKeyless.credentialState, 'unneeded')
  const loopbackKeylessModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: loopbackKeyless.id,
      code: 'responses-keyless',
      name: 'Responses Keyless',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item
  const resolvedKeyless = resolveStudioModel(services.db, loopbackKeylessModel.id)
  assert.deepEqual(resolvedKeyless, {
    endpoint: server.endpoint,
    remoteModel: 'responses-keyless',
    protocol: 'openai-responses',
  })
  assert.equal('apiKey' in resolvedKeyless, false)

  // External HTTPS responses provider requires an explicit env credential reference.
  const externalNoCred = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'External Responses',
      protocol: 'openai-responses',
      endpoint: 'https://api.example.com/v1',
    }),
  ).item
  assert.equal(externalNoCred.credentialState, 'missing')
  const externalNoCredModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: externalNoCred.id,
      code: 'responses-external',
      name: 'Responses External',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item
  assertApiError(
    () => resolveStudioModel(services.db, externalNoCredModel.id),
    'INVALID_STATE_TRANSITION',
    'MATRIX_STUDIO_URL_',
  )
  const externalEnv = installEnvCredential(context, 'RESPONSES_EXTERNAL', {
    endpointUrl: 'https://api.example.com/v1/',
    keyValue: 'external-responses-key',
  })
  const externalReady = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'External Responses Ready',
      protocol: 'openai-responses',
      endpoint: 'https://api.example.com/v1',
      credentialRef: externalEnv.ref,
    }),
  ).item
  assert.equal(externalReady.credentialState, 'ready')
  const externalReadyModel = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: externalReady.id,
      code: 'responses-external-ready',
      name: 'Responses External Ready',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item
  assert.deepEqual(resolveStudioModel(services.db, externalReadyModel.id), {
    endpoint: 'https://api.example.com/v1',
    apiKey: 'external-responses-key',
    remoteModel: 'responses-external-ready',
    protocol: 'openai-responses',
  })

  // Unsupported legacy protocols remain rejected with CAPABILITY_UNSUPPORTED.
  for (const protocol of ['anthropic', 'gemini', 'ollama'] as const) {
    const endpoint =
      protocol === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.example.com/v1'
    const unsupported = dataOf(
      await write(app, 'POST', '/api/v1/studio/providers', {
        name: `Unsupported ${protocol}`,
        protocol,
        endpoint,
      }),
    ).item
    const unsupportedTest = await write(
      app,
      'POST',
      `/api/v1/studio/providers/${unsupported.id}/test`,
      undefined,
    )
    assert.equal(unsupportedTest.statusCode, 422)
    assert.equal(errorCode(unsupportedTest), 'CAPABILITY_UNSUPPORTED')
    assert.match(unsupportedTest.json().error.message ?? '', /暂不支持协议/)
    assert.deepEqual(unsupportedTest.json().error.details.supported, [
      'openai-compatible',
      'openai-responses',
    ])
    const unsupportedProbe = await write(
      app,
      'POST',
      `/api/v1/studio/providers/${unsupported.id}/probe`,
      { expectedVersion: 1 },
    )
    assert.equal(unsupportedProbe.statusCode, 422)
    assert.equal(errorCode(unsupportedProbe), 'CAPABILITY_UNSUPPORTED')
    assert.match(unsupportedProbe.json().error.message ?? '', /暂不支持协议/)
    const unsupportedModel = dataOf(
      await write(app, 'POST', '/api/v1/studio/models', {
        providerId: unsupported.id,
        code: `model-${protocol}`,
        name: `Unsupported ${protocol}`,
        contextWindow: 8192,
        vision: false,
        reasoning: false,
      }),
    ).item
    assertApiError(
      () => resolveStudioModel(services.db, unsupportedModel.id),
      'CAPABILITY_UNSUPPORTED',
      '暂不支持协议',
    )
    const unsupportedImport = await write(
      app,
      'POST',
      `/api/v1/studio/providers/${unsupported.id}/import`,
      { expectedVersion: 1, probeId: probe.probeId, codes: ['responses-model'] },
    )
    assert.equal(unsupportedImport.statusCode, 422)
    assert.equal(errorCode(unsupportedImport), 'CAPABILITY_UNSUPPORTED')
    assert.match(unsupportedImport.json().error.message ?? '', /暂不支持协议/)
  }
})
