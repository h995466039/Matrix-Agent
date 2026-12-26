import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveGenerationModel } from '../src/studio/generation-context.js'
import { OPENCODE_GO_MODEL_ID } from '../src/studio/opencode-go-adapter.js'
import { BUILTIN_MAGPIE_OPENCODE_GO } from '../src/studio/opencode-go.js'
import { ReplyAdapterError, type ReplyAdapter, type ReplyAdapterRequest } from '../src/studio/reply-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const FIXED_TARGET = { kind: 'model' as const, id: OPENCODE_GO_MODEL_ID, version: 1 }

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function allowCatalogCliGate(context: { after: (fn: () => unknown) => void }): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  // Only satisfies the catalog's executable-presence check; the adapter under
  // test still invokes its fixed binary through the injected fake adapter.
  process.env.RELAY_OPENCODE_COMMAND = process.execPath
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

async function createConversation(app: TestApp, payload: Record<string, unknown> = {}): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload,
  })
  return dataOf(response).conversation.id as string
}

async function submitInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
): Promise<{ response: any; receipt?: any }> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('input') },
    payload,
  })
  if (response.statusCode >= 400) return { response }
  return { response, receipt: dataOf(response).receipt }
}

async function getProjection(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  return dataOf(response)
}

async function waitReceiptState(
  app: TestApp,
  conversationId: string,
  clientId: string,
  states: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    last = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data.generation && states.includes(data.generation.state)) return data
    }
    await delay(20)
  }
  assert.fail(`Timed out waiting for generation state ${states.join('/')}; last=${last}`)
}

async function uploadFile(
  app: TestApp,
  conversationId: string,
  filename: string,
  mime: string,
  bytes: Buffer,
): Promise<any> {
  const boundary = '----studio-opencode-go-boundary'
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="conversationId"\r\n\r\n${conversationId}\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/attachments',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'idempotency-key': key('upload'),
    },
    payload,
  })
  return dataOf(response).attachment
}

async function setupWorker(
  context: { after: (fn: () => unknown) => void },
  adapter: ReplyAdapter,
): Promise<{ app: TestApp; db: any; worker: StudioGenerationWorker; startWorker: () => void }> {
  allowCatalogCliGate(context)
  const root = makeTempDir('relay-studio-opencode-go-worker-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const worker = new StudioGenerationWorker({
    db: instance.services.db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: adapter,
  })
  let started = false
  const startWorker = () => {
    if (started) return
    started = true
    worker.start()
  }
  context.after(async () => {
    await worker.close()
    await instance.close()
  })
  return { app: instance.app, db: instance.services.db, worker, startWorker }
}

test('OpenCode Go fixed model routes to the dedicated adapter with filtered multi-turn history and real usage', async (context) => {
  const requests: ReplyAdapterRequest[] = []
  const spy: ReplyAdapter = {
    name: 'opencode-go-spy',
    async generate(request, _signal, onDelta) {
      requests.push(request)
      const text = request.body === '真实第一问' ? '真实第一答' : request.body === '真实第二问' ? '真实第二答' : '全新答复'
      await onDelta(text)
      return {
        text,
        requestId: `fake-${requests.length}`,
        usage: {
          inputTokens: 12 + requests.length,
          outputTokens: 4,
          cachedInputTokens: 2,
          generationMs: 5,
          contextWindow: request.model.contextWindow ?? null,
          source: 'provider',
        },
      }
    },
  }
  const { app, db, startWorker } = await setupWorker(context, spy)
  startWorker()
  const conversationId = await createConversation(app)

  const fixture = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'demo-1',
      body: '演示问题',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(fixture.receipt)
  const demoCompleted = await waitReceiptState(app, conversationId, 'demo-1', ['completed'])
  const demoItem = (await getProjection(app, conversationId)).items.find(
    (item: any) => item.id === demoCompleted.generation.itemId,
  )
  assert.match(demoItem.body, /通用对话 的回复/)
  assert.equal(requests.length, 0)

  const first = await submitInput(app, conversationId, {
    expectedConversationRevision: 1,
    input: {
      clientId: 'real-1',
      body: '真实第一问',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(first.receipt)
  const firstCompleted = await waitReceiptState(app, conversationId, 'real-1', ['completed'])
  assert.equal(firstCompleted.generation.usage.source, 'provider')
  assert.equal(firstCompleted.generation.usage.inputTokens, 13)
  assert.equal(firstCompleted.generation.usage.outputTokens, 4)
  assert.equal(firstCompleted.generation.usage.cachedInputTokens, 2)
  assert.equal(firstCompleted.generation.usage.contextWindow, 131_072)
  const storedRequestId = db
    .prepare('SELECT provider_request_id FROM studio_generations WHERE id = ?')
    .get(firstCompleted.generation.id) as { provider_request_id: string | null }
  assert.equal(storedRequestId.provider_request_id, 'fake-1')
  assert.deepEqual(firstCompleted.generation.error ?? null, null)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.model.id, OPENCODE_GO_MODEL_ID)
  assert.equal(requests[0]!.body, '真实第一问')
  assert.deepEqual(requests[0]!.history, [], 'fixture/demo replies must be excluded from real model context')

  const second = await submitInput(app, conversationId, {
    expectedConversationRevision: 2,
    input: {
      clientId: 'real-2',
      body: '真实第二问',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(second.receipt)
  const secondCompleted = await waitReceiptState(app, conversationId, 'real-2', ['completed'])
  assert.equal(secondCompleted.generation.usage.inputTokens, 14)
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.body, '真实第二问')
  assert.deepEqual(requests[1]!.history, [
    { role: 'user', text: '真实第一问' },
    { role: 'assistant', text: '真实第一答' },
  ])

  const fresh = await submitInput(app, conversationId, {
    expectedConversationRevision: 3,
    input: {
      clientId: 'fresh-1',
      body: '全新话题',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      context: { mode: 'fresh' },
    },
  })
  assert.ok(fresh.receipt)
  await waitReceiptState(app, conversationId, 'fresh-1', ['completed'])
  assert.equal(requests.length, 3)
  assert.equal(requests[2]!.body, '全新话题')
  assert.deepEqual(requests[2]!.history, [])
  const projection = await getProjection(app, conversationId)
  const realReplies = projection.items.filter(
    (item: any) =>
      item.sourceType === 'studio_reply' &&
      (item.body === '真实第一答' || item.body === '真实第二答' || item.body === '全新答复'),
  )
  assert.equal(realReplies.length, 3)
})

test('OpenCode Go fixed model supports reasoning effort, rejects unsupported images and inlines selected small text attachments', async (context) => {
  const requests: ReplyAdapterRequest[] = []
  const spy: ReplyAdapter = {
    name: 'opencode-go-text-attachment-spy',
    async generate(request, _signal, onDelta) {
      requests.push(request)
      const text = `INLINE-ACK-${requests.length}`
      await onDelta(text)
      return { text, requestId: `spy-${requests.length}` }
    },
  }
  const { app, db, startWorker } = await setupWorker(context, spy)
  startWorker()
  const conversationId = await createConversation(app)
  const attachment = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)
  assert.equal(attachment.state, 'ready')

  const imageRejected = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'img-1',
      body: '看图',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [attachment.id],
    },
  })
  assert.equal(imageRejected.response.statusCode, 422)
  assert.equal(imageRejected.response.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const reasoningAccepted = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'reason-1',
      body: '推理',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      reasoningEffort: 'high',
    },
  })
  assert.ok(reasoningAccepted.receipt, reasoningAccepted.response.body)
  const reasoningCompleted = await waitReceiptState(app, conversationId, 'reason-1', ['completed'])
  assert.equal(reasoningCompleted.generation.state, 'completed')
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.reasoningEffort, 'high')

  const textFile = await uploadFile(app, conversationId, 'notes.txt', 'text/plain', Buffer.from('hello'))
  const textAccepted = await submitInput(app, conversationId, {
    expectedConversationRevision: 1,
    input: {
      clientId: 'text-1',
      body: '带文本附件',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [textFile.id],
    },
  })
  assert.ok(textAccepted.receipt)
  const completed = await waitReceiptState(app, conversationId, 'text-1', ['completed'])
  assert.equal(completed.generation.state, 'completed')
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.attachments, undefined)
  assert.match(requests[1]!.body, /hello/)
  assert.match(requests[1]!.body, /用户选择的文本\/代码附件/)
  assert.match(requests[1]!.body, /云端/)

  // Even if a stale or manually edited catalog row claims vision or different
  // reasoning options, the fixed model stays text-only with its fixed options
  // in generation context.
  db.prepare('UPDATE studio_models SET limits_json = ? WHERE id = ?').run(
    JSON.stringify({
      name: 'Tampered',
      contextWindow: 16_384,
      vision: true,
      reasoning: true,
      mimeTypes: ['image/png'],
      maxBytes: 1024 * 1024,
    }),
    OPENCODE_GO_MODEL_ID,
  )
  const model = resolveGenerationModel(db, { modelId: OPENCODE_GO_MODEL_ID })
  assert.equal(model.isFixture, false)
  assert.deepEqual(model.mimeTypes, [])
  assert.equal(model.maxBytes, 0)
  assert.deepEqual(model.reasoningOptions, ['low', 'medium', 'high'])
  assert.equal(model.contextWindow, 16_384)
})

test('OpenCode Go fixed model requires the exact provider/remote pair and never downgrades to fixture or HTTP', async (context) => {
  let calls = 0
  const spy: ReplyAdapter = {
    name: 'opencode-go-must-not-run',
    async generate() {
      calls += 1
      throw new Error('adapter should not be called for mismatched configuration')
    },
  }
  const { app, db, startWorker } = await setupWorker(context, spy)
  const conversationId = await createConversation(app)
  const queued = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'mismatch-1',
      body: '配置不匹配测试',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(queued.receipt)

  // Corrupt the fixed row after the input is durably queued and before the
  // worker picks it up, so the worker's dedicated guard is exercised directly.
  db.prepare(
    `UPDATE studio_models
     SET provider = 'fixture', remote_model = 'fixture-chat', endpoint_ref = 'fixture://chat'
     WHERE id = ?`,
  ).run(OPENCODE_GO_MODEL_ID)
  startWorker()
  const failed = await waitReceiptState(app, conversationId, 'mismatch-1', ['failed'])
  assert.equal(failed.generation.error.code, 'MODEL_CONFIG_INVALID')
  assert.equal(failed.generation.error.retryable, false)
  assert.equal(calls, 0)
  const failedItem = (await getProjection(app, conversationId)).items.find(
    (item: any) => item.id === failed.generation.itemId,
  )
  assert.equal(failedItem.payload.state, 'failed')
  assert.ok(!String(failedItem.body ?? '').includes('通用对话 的回复'))
})

test('OpenCode Go fixed model failure is sanitized and cancellation preserves partial output', async (context) => {
  let mode: 'fail' | 'cancel' = 'fail'
  let aborted = false
  const adapter: ReplyAdapter = {
    name: 'opencode-go-behavior',
    async generate(request, signal, onDelta) {
      if (mode === 'fail') {
        throw new ReplyAdapterError('OPENCODE_CLI_FAILED', '本机 OpenCode 生成失败。', false)
      }
      await onDelta('部分')
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          aborted = true
          const error = new Error('Aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
      void request
    },
  }
  const { app, worker, startWorker } = await setupWorker(context, adapter)
  startWorker()
  const conversationId = await createConversation(app)
  const first = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'fail-1',
      body: '失败测试',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(first.receipt)
  const failed = await waitReceiptState(app, conversationId, 'fail-1', ['failed'])
  assert.equal(failed.generation.error.code, 'OPENCODE_CLI_FAILED')
  assert.equal(failed.generation.error.message, '本机 OpenCode 生成失败。')

  mode = 'cancel'
  const cancel = await submitInput(app, conversationId, {
    expectedConversationRevision: 1,
    input: {
      clientId: 'cancel-1',
      body: '取消测试',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(cancel.receipt)
  const deadline = Date.now() + 5_000
  let partial = ''
  while (Date.now() < deadline) {
    const projection = await getProjection(app, conversationId)
    const item = projection.items.find(
      (entry: any) =>
        entry.sourceType === 'studio_reply' && entry.payload?.generationId === cancel.receipt.generationId,
    )
    partial = item?.body ?? ''
    if (partial === '部分') break
    await delay(20)
  }
  assert.equal(partial, '部分')
  const stop = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${cancel.receipt.generationId}/stop`,
    headers: { 'idempotency-key': key('stop') },
    payload: { reason: '用户停止' },
  })
  assert.ok(stop.statusCode < 400, stop.body)
  // In production the service's worker and the generation worker are the same
  // instance; this test harness runs its own worker, so forward the abort.
  worker.abort(cancel.receipt.generationId)
  const stopped = await waitReceiptState(app, conversationId, 'cancel-1', ['stopped'])
  assert.equal(stopped.generation.state, 'stopped')
  assert.equal(aborted, true)
  const stoppedItem = (await getProjection(app, conversationId)).items.find(
    (item: any) => item.id === stopped.generation.itemId,
  )
  assert.equal(stoppedItem.body, '部分')
  assert.equal(stoppedItem.payload.state, 'stopped')
})

test('OpenCode Go legacy fixed target prefers enabled built-in Magpie HTTP route and falls back to CLI when unavailable', async (context) => {
  allowCatalogCliGate(context)
  const requests: Array<{ path: string; body: any }> = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let body: unknown = null
      try {
        body = bodyText ? JSON.parse(bodyText) : null
      } catch {
        body = bodyText
      }
      requests.push({ path: request.url ?? '', body })
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'x-request-id': 'req-magpie-legacy',
      })
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先分析 ' } }] })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '再回答' } }] })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '旧对话已切换到 Magpie' } }] })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 21, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 3 } },
        })}\n\n`,
      )
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = `http://127.0.0.1:${address.port}/v1`

  const root = makeTempDir('relay-studio-opencode-go-magpie-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const db = instance.services.db
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_providers(
       id, name, protocol, endpoint, credential_ref, enabled, version, created_at, updated_at
     ) VALUES (?, ?, 'openai-compatible', ?, NULL, 1, 1, ?, ?)`,
  ).run(BUILTIN_MAGPIE_OPENCODE_GO.providerId, BUILTIN_MAGPIE_OPENCODE_GO.providerName, endpoint, now, now)
  db.prepare(
    `INSERT INTO studio_models(
       id, version, provider, remote_model, endpoint_ref, credential_ref,
       limits_json, probe_json, enabled, updated_at
     ) VALUES (?, 1, ?, ?, ?, NULL, ?, ?, 1, ?)`,
  ).run(
    BUILTIN_MAGPIE_OPENCODE_GO.modelId,
    BUILTIN_MAGPIE_OPENCODE_GO.providerId,
    BUILTIN_MAGPIE_OPENCODE_GO.remoteModel,
    BUILTIN_MAGPIE_OPENCODE_GO.providerId,
    JSON.stringify({ contextWindow: BUILTIN_MAGPIE_OPENCODE_GO.contextWindow }),
    JSON.stringify({ state: 'stale', checkedAt: null, reason: null }),
    now,
  )
  const worker = new StudioGenerationWorker({
    db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    providerMaxRetries: 0,
  })
  worker.start()
  context.after(async () => {
    await worker.close()
    await instance.close()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const conversationId = await createConversation(instance.app)
  const submitted = await submitInput(instance.app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'legacy-magpie-1',
      body: '旧对话问题',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.ok(submitted.receipt)
  const completed = await waitReceiptState(instance.app, conversationId, 'legacy-magpie-1', ['completed'])
  assert.equal(completed.generation.usage.source, 'provider')
  assert.equal(completed.generation.usage.inputTokens, 21)
  assert.equal(completed.generation.usage.outputTokens, 6)
  assert.equal(completed.generation.usage.cachedInputTokens, 3)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.path, '/v1/chat/completions')
  assert.equal(requests[0]!.body.model, BUILTIN_MAGPIE_OPENCODE_GO.remoteModel)
  const item = (await getProjection(instance.app, conversationId)).items.find(
    (entry: any) => entry.id === completed.generation.itemId,
  )
  assert.equal(item.body, '旧对话已切换到 Magpie')
  assert.equal(item.payload.reasoning, '先分析 再回答')

  // Disabling the built-in HTTP route restores the dedicated CLI adapter path.
  db.prepare('UPDATE studio_models SET enabled = 0 WHERE id = ?').run(
    BUILTIN_MAGPIE_OPENCODE_GO.modelId,
  )
  const fallback = (worker as any).selectAdapter({ id: OPENCODE_GO_MODEL_ID, isFixture: false })
  assert.equal(fallback.name, 'opencode-go')
})
