import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  OpenAICompatibleReplyAdapter,
  ReplyAdapterError,
} from '../src/studio/reply-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

interface RecordedRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: any
  bodyText: string
}

interface LocalServer {
  origin: string
  endpoint: string
  requests: RecordedRequest[]
}

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function startServer(
  context: { after: (fn: () => unknown) => void },
  handler: (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    record: RecordedRequest,
  ) => void | Promise<void>,
): Promise<LocalServer> {
  const requests: RecordedRequest[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let body: unknown = bodyText
      try {
        body = bodyText ? JSON.parse(bodyText) : null
      } catch {
        body = bodyText
      }
      const record: RecordedRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body,
        bodyText,
      }
      requests.push(record)
      Promise.resolve(handler(request, response, record)).catch(() => {
        try {
          response.destroy()
        } catch {
          // ignore
        }
      })
    })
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

function writeSse(
  response: http.ServerResponse,
  text: string,
  usage = { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } },
): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'req-local-1' })
  response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  response.write(
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
  )
  response.write('data: [DONE]\n\n')
  response.end()
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function installEnvCredential(
  context: { after: (fn: () => unknown) => void },
  prefix: string,
  endpointUrl: string,
  keyValue: string,
): string {
  const suffix = `${prefix}_${Math.random().toString(36).slice(2).toUpperCase()}`
  const keyEnv = `MATRIX_STUDIO_KEY_${suffix}`
  const urlEnv = `MATRIX_STUDIO_URL_${suffix}`
  process.env[urlEnv] = endpointUrl
  process.env[keyEnv] = keyValue
  context.after(() => {
    delete process.env[keyEnv]
    delete process.env[urlEnv]
  })
  return `env:${keyEnv}`
}

async function setupProviderModel(
  app: TestApp,
  context: { after: (fn: () => unknown) => void },
  server: LocalServer,
  options: {
    code: string
    name?: string
    contextWindow?: number
    vision?: boolean
    reasoning?: boolean
    reasoningOptions?: string[]
    reasoningEffort?: string
    apiKey?: string
  },
): Promise<{ modelId: string; apiKey: string; endpoint: string }> {
  const apiKey = options.apiKey ?? `sk-local-secret-${Math.random().toString(36).slice(2)}`
  const credentialRef = installEnvCredential(context, 'GEN', server.endpoint, apiKey)
  const provider = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/providers',
      headers: { 'idempotency-key': key('provider') },
      payload: {
        name: `本地供应商 ${options.code}`,
        protocol: 'openai-compatible',
        endpoint: server.endpoint,
        credentialRef,
      },
    }),
  ).item
  const model = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/models',
      headers: { 'idempotency-key': key('model') },
      payload: {
        providerId: provider.id,
        code: options.code,
        name: options.name ?? options.code,
        contextWindow: options.contextWindow ?? 8192,
        vision: options.vision ?? false,
        reasoning: options.reasoning ?? false,
        ...(options.reasoningOptions ? { reasoningOptions: options.reasoningOptions } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      },
    }),
  ).item
  return { modelId: model.id as string, apiKey, endpoint: server.endpoint }
}

async function createConversation(
  app: TestApp,
  payload: Record<string, unknown> = {},
): Promise<string> {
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
): Promise<any> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('input') },
    payload,
  })
  return dataOf(response).receipt
}

async function getReceipt(app: TestApp, conversationId: string, clientId: string): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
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
      const generation = response.json().data.generation
      if (generation && states.includes(generation.state)) return response.json().data
    }
    await delay(20)
  }
  assert.fail(`Timed out waiting for generation state ${states.join('/')}; last=${last}`)
}

async function waitGenerationState(
  app: TestApp,
  conversationId: string,
  generationId: string,
  states: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const projection = await getProjection(app, conversationId)
    const generation = projection.studio?.latestGeneration
    if (generation && generation.id === generationId && states.includes(generation.state)) {
      return generation
    }
    last = JSON.stringify(generation ?? null)
    await delay(20)
  }
  assert.fail(`Timed out waiting for generation ${generationId} state ${states.join('/')}; last=${last}`)
}

async function waitForReplyBody(
  app: TestApp,
  conversationId: string,
  generationId: string,
  expected: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const projection = await getProjection(app, conversationId)
    const item = projection.items.find(
      (entry: any) =>
        entry.sourceType === 'studio_reply' && entry.payload?.generationId === generationId,
    )
    if (item?.body === expected) return
    await delay(20)
  }
  assert.fail(`Timed out waiting for reply ${generationId} to contain ${expected}`)
}

async function getProjection(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  return dataOf(response)
}

async function uploadFile(
  app: TestApp,
  conversationId: string,
  filename: string,
  mime: string,
  bytes: Buffer,
): Promise<any> {
  const boundary = '----studio-generation-boundary'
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

function lastUserText(messages: any[]): string {
  const last = messages[messages.length - 1]
  if (typeof last?.content === 'string') return last.content
  if (Array.isArray(last?.content)) {
    return last.content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => part.text)
      .join('')
  }
  return ''
}

test('OpenAI-compatible adapter handles split SSE frames, history, reasoning, images and usage', async (context) => {
  const server = await startServer(context, async (_request, response, record) => {
    assert.equal(record.path, '/v1/chat/completions')
    assert.equal(record.headers.authorization, 'Bearer test-key')
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'x-request-id': 'req-local-1',
    })
    assert.equal(record.body.model, 'remote-model')
    assert.equal(record.body.stream, true)
    assert.deepEqual(record.body.stream_options, { include_usage: true })
    assert.equal(record.body.reasoning_effort, 'high')
    assert.equal(record.body.messages.length, 3)
    assert.deepEqual(record.body.messages[0], { role: 'user', content: '旧问题' })
    assert.deepEqual(record.body.messages[1], { role: 'assistant', content: '旧回答' })
    assert.equal(record.body.messages[2].role, 'user')
    assert.ok(Array.isArray(record.body.messages[2].content))
    assert.deepEqual(record.body.messages[2].content[0], { type: 'text', text: '看图' })
    assert.equal(record.body.messages[2].content[1].type, 'image_url')
    assert.match(record.body.messages[2].content[1].image_url.url, /^data:image\/png;base64,/)

    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'private-thinking' } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ id: 'chunk-request-id', choices: [{ delta: { content: '你' } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 21, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } })}\r\n\r\n`,
      'data: [DONE]\r\n\r\n',
    ].join('')
    const bytes = Buffer.from(sse, 'utf8')
    const firstChinese = bytes.indexOf(Buffer.from('你'))
    const crlf = bytes.indexOf(Buffer.from('\r\n'))
    const cutPoints = Array.from(
      new Set([3, 9, firstChinese + 1, crlf + 1, bytes.length - 20, bytes.length]),
    )
      .filter((point) => point > 0 && point <= bytes.length)
      .sort((a, b) => a - b)
    let previous = 0
    for (const point of cutPoints) {
      response.write(bytes.subarray(previous, point))
      previous = point
      await delay(2)
    }
    response.end()
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: `${server.endpoint}/`,
    apiKey: 'test-key',
    remoteModel: 'remote-model',
  })
  const chunks: string[] = []
  const result = await adapter.generate(
    {
      generationId: 'GEN-SSE',
      target: { kind: 'model', id: 'mdl-custom', version: 1 },
      targetName: 'Custom',
      model: {
        id: 'mdl-custom',
        version: 1,
        contextWindow: 16_384,
        mimeTypes: ['image/png'],
        maxBytes: 1024 * 1024,
        reasoningOptions: ['auto', 'low', 'medium', 'high'],
      },
      body: '看图',
      history: [
        { role: 'user', text: '旧问题' },
        { role: 'assistant', text: '旧回答' },
      ],
      reasoningEffort: 'high',
      attachments: [{ id: 'ATT-1', mime: 'image/png', filename: 'pixel.png', bytes: PNG_1X1 }],
    },
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.deepEqual(chunks, ['你', '好'])
  assert.equal(result.text, '你好')
  assert.equal(result.requestId, 'req-local-1')
  assert.equal(result.usage.inputTokens, 21)
  assert.equal(result.usage.outputTokens, 2)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.contextWindow, 16_384)
  assert.equal(result.usage.source, 'provider')
  assert.ok((result.usage.generationMs ?? 0) > 0)
  assert.ok(!JSON.stringify(result).includes('private-thinking'))
  assert.equal(server.requests.length, 1)
})

test('OpenAI-compatible adapter rejects unsupported attachments and keeps errors, redirects and headers secret-free', async (context) => {
  let mode: 'http-error' | 'redirect' | 'stream-error' = 'http-error'
  const server = await startServer(context, (request, response) => {
    if (mode === 'http-error') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          error: `UPSTREAM_BODY_SECRET authorization=${request.headers.authorization ?? ''}`,
        }),
      )
      return
    }
    if (mode === 'redirect') {
      response.writeHead(302, { Location: `${target.origin}/steal` })
      response.end('REDIRECT_BODY_SECRET')
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(
      `data: ${JSON.stringify({ error: { message: 'STREAM_SECRET upstream' } })}\n\n`,
    )
    response.end()
  })
  const target = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: {"choices":[{"delta":{"content":"should-not-run"}}]}\n\n')
  })
  const apiKey = 'sk-super-secret-value-12345'
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: server.endpoint,
    apiKey,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  const baseRequest = {
    generationId: 'GEN-ERR',
    target: { kind: 'model' as const, id: 'mdl-custom', version: 1 },
    targetName: 'Custom',
    model: {
      id: 'mdl-custom',
      version: 1,
      contextWindow: 8192,
      mimeTypes: ['image/png'],
    },
    body: 'hello',
    history: [],
  }

  await assert.rejects(
    () =>
      adapter.generate(
        {
          ...baseRequest,
          attachments: [
            { id: 'ATT-TEXT', mime: 'text/plain', filename: 'a.txt', bytes: Buffer.from('hi') },
          ],
        },
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'CAPABILITY_UNSUPPORTED')
      return true
    },
  )
  assert.equal(server.requests.length, 0)

  await assert.rejects(
    () => adapter.generate(baseRequest, new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_HTTP_ERROR')
      assert.equal(error.retryable, true)
      const serialized = JSON.stringify({ message: error.message, code: error.code })
      assert.ok(!serialized.includes('UPSTREAM_BODY_SECRET'))
      assert.ok(!serialized.includes(apiKey))
      return true
    },
  )
  assert.equal(server.requests.length, 1, 'HTTP 500 is not replayed automatically')

  mode = 'redirect'
  await assert.rejects(
    () => adapter.generate(baseRequest, new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_REDIRECT_BLOCKED')
      assert.equal(error.retryable, false)
      assert.ok(!error.message.includes(target.origin))
      assert.ok(!error.message.includes('REDIRECT_BODY_SECRET'))
      return true
    },
  )
  assert.equal(target.requests.length, 0, 'redirect target must not be contacted')

  mode = 'stream-error'
  await assert.rejects(
    () => adapter.generate(baseRequest, new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_STREAM_ERROR')
      assert.ok(!error.message.includes('STREAM_SECRET'))
      assert.ok(!error.message.includes(apiKey))
      return true
    },
  )
})

test('OpenAI-compatible adapter supports timeout, external abort and safe retry', async (context) => {
  let mode: 'slow' | 'retry' | 'stream-slow' = 'slow'
  let retryCount = 0
  const server = await startServer(context, async (_request, response) => {
    if (mode === 'slow') {
      await delay(500)
      if (!response.destroyed) writeSse(response, 'late')
      return
    }
    if (mode === 'retry') {
      retryCount += 1
      if (retryCount <= 2) {
        response.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' })
        response.end('{"error":"UPSTREAM_RETRY_SECRET"}')
        return
      }
      writeSse(response, 'retried')
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n')
    await delay(500)
    if (!response.destroyed && !response.writableEnded) {
      response.write('data: {"choices":[{"delta":{"content":"迟到"}}]}\n\n')
      response.end('data: [DONE]\n\n')
    }
  })
  const baseRequest = {
    generationId: 'GEN-TIMEOUT',
    target: { kind: 'model' as const, id: 'mdl-custom', version: 1 },
    targetName: 'Custom',
    model: { id: 'mdl-custom', version: 1, contextWindow: 4096 },
    body: 'hello',
    history: [],
  }

  const slowAdapter = new OpenAICompatibleReplyAdapter({
    endpoint: server.endpoint,
    remoteModel: 'remote-model',
    requestTimeoutMs: 100,
    maxRetries: 0,
  })
  const timeoutStart = Date.now()
  await assert.rejects(
    () => slowAdapter.generate(baseRequest, new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      assert.equal(error.retryable, true)
      assert.notEqual((error as { name?: string }).name, 'AbortError')
      assert.ok(!error.message.includes('late'))
      return true
    },
  )
  assert.ok(Date.now() - timeoutStart < 2_000)

  mode = 'stream-slow'
  const abortController = new AbortController()
  const partial: string[] = []
  await assert.rejects(
    () =>
      slowAdapter.generate(
        { ...baseRequest, generationId: 'GEN-CANCEL' },
        abortController.signal,
        (delta) => {
          partial.push(delta)
          abortController.abort()
        },
      ),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  assert.deepEqual(partial, ['部分'])

  mode = 'retry'
  const retryAdapter = new OpenAICompatibleReplyAdapter({
    endpoint: server.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 2,
    retryDelayMs: 5,
  })
  const deltas: string[] = []
  const result = await retryAdapter.generate(
    { ...baseRequest, generationId: 'GEN-RETRY' },
    new AbortController().signal,
    (delta) => {
      deltas.push(delta)
    },
  )
  assert.equal(result.text, 'retried')
  assert.deepEqual(deltas, ['retried'])
  assert.equal(retryCount, 3)
  assert.ok(!JSON.stringify(result).includes('UPSTREAM_RETRY_SECRET'))
})

test('default worker routes non-fixture turns to local HTTP with history, fresh boundary and anchor context isolation', async (context) => {
  let replyCounter = 0
  const server = await startServer(context, async (_request, response, record) => {
    replyCounter += 1
    const text = `真实回复${replyCounter}`
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': `req-${replyCounter}` })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10 + replyCounter, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } },
      })}\n\n`,
    )
    response.write('data: [DONE]\n\n')
    response.end()
    void record
  })
  const root = makeTempDir('relay-studio-gen-history-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId, apiKey } = await setupProviderModel(app, context, server, {
    code: 'history-model',
    contextWindow: 16_384,
  })
  const target = { kind: 'model', id: modelId, version: 1 }

  const conversationId = await createConversation(app)
  await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'hist-1', body: '第一个问题', target, route: 'reply', projectIds: [] },
  })
  const first = await waitReceiptState(app, conversationId, 'hist-1', ['completed'])
  assert.equal(first.generation.usage.source, 'provider')
  assert.equal(first.generation.usage.inputTokens, 11)
  assert.equal(first.generation.usage.outputTokens, 2)
  assert.equal(first.generation.usage.cachedInputTokens, 1)
  assert.equal(first.generation.usage.contextWindow, 16_384)
  assert.ok(server.requests[0]?.headers.authorization === `Bearer ${apiKey}`)
  assert.equal(server.requests[0]?.body.model, 'history-model')

  await submitInput(app, conversationId, {
    expectedConversationRevision: 1,
    input: { clientId: 'hist-2', body: '第二个问题', target, route: 'reply', projectIds: [] },
  })
  await waitReceiptState(app, conversationId, 'hist-2', ['completed'])
  const secondMessages = server.requests[1]?.body.messages as any[]
  assert.deepEqual(secondMessages, [
    { role: 'user', content: '第一个问题' },
    { role: 'assistant', content: '真实回复1' },
    { role: 'user', content: '第二个问题' },
  ])

  const otherConversationId = await createConversation(app)
  await submitInput(app, otherConversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'other-1', body: '另一会话', target, route: 'reply', projectIds: [] },
  })
  await waitReceiptState(app, otherConversationId, 'other-1', ['completed'])
  const otherMessages = server.requests[2]?.body.messages as any[]
  assert.deepEqual(otherMessages, [{ role: 'user', content: '另一会话' }])
  assert.ok(!JSON.stringify(otherMessages).includes('第一个问题'))

  const freshReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: 2,
    input: {
      clientId: 'hist-3',
      body: '全新话题',
      target,
      route: 'reply',
      projectIds: [],
      context: { mode: 'fresh' },
    },
  })
  await waitReceiptState(app, conversationId, 'hist-3', ['completed'])
  assert.deepEqual(server.requests[3]?.body.messages, [{ role: 'user', content: '全新话题' }])

  await submitInput(app, conversationId, {
    expectedConversationRevision: 3,
    input: { clientId: 'hist-4', body: '延续新话题', target, route: 'reply', projectIds: [] },
  })
  await waitReceiptState(app, conversationId, 'hist-4', ['completed'])
  assert.deepEqual(server.requests[4]?.body.messages, [
    { role: 'user', content: '全新话题' },
    { role: 'assistant', content: '真实回复4' },
    { role: 'user', content: '延续新话题' },
  ])
  assert.ok(!JSON.stringify(server.requests[4]?.body.messages).includes('第一个问题'))
  assert.ok(!JSON.stringify(server.requests[4]?.body.messages).includes('第二个问题'))

  const projection = await getProjection(app, conversationId)
  const anchoredUser = projection.items.find(
    (item: any) => item.sourceType === 'studio_user' && item.body === '第一个问题',
  )
  assert.ok(anchoredUser)
  await submitInput(app, conversationId, {
    expectedConversationRevision: 4,
    input: {
      clientId: 'hist-5',
      body: '锚定追问',
      target,
      route: 'reply',
      projectIds: [],
      context: {
        mode: 'anchor',
        itemId: anchoredUser.id,
        itemRevision: anchoredUser.itemRevision,
      },
    },
  })
  await waitReceiptState(app, conversationId, 'hist-5', ['completed'])
  assert.deepEqual(server.requests[5]?.body.messages, [
    { role: 'user', content: '第一个问题' },
    { role: 'user', content: '锚定追问' },
  ])
  assert.ok(freshReceipt.generationId)
})

test('default worker sends vision input with reasoning, inlines supported text attachments and excludes fixture demo replies', async (context) => {
  const server = await startServer(context, async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"已收到"}}]}\n\n')
    response.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":4}}\n\n',
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
  const root = makeTempDir('relay-studio-gen-vision-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId } = await setupProviderModel(app, context, server, {
    code: 'vision-model',
    contextWindow: 8192,
    vision: true,
    reasoning: true,
  })
  const target = { kind: 'model', id: modelId, version: 1 }

  const conversationId = await createConversation(app)
  const attachment = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)
  assert.equal(attachment.state, 'ready')
  await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'vision-1',
      body: '',
      target,
      reasoningEffort: 'medium',
      route: 'reply',
      projectIds: [],
      attachmentIds: [attachment.id],
    },
  })
  const visionResult = await waitReceiptState(app, conversationId, 'vision-1', ['completed'])
  assert.equal(visionResult.generation.state, 'completed')
  const visionRequest = server.requests[0]?.body
  assert.equal(visionRequest.reasoning_effort, 'medium')
  const content = visionRequest.messages.at(-1).content
  assert.ok(Array.isArray(content))
  assert.equal(content.length, 1)
  assert.equal(content[0].type, 'image_url')
  assert.match(content[0].image_url.url, /^data:image\/png;base64,/)
  const storedAttachment = instance.services.db
    .prepare('SELECT state FROM attachments WHERE id = ?')
    .get(attachment.id) as { state: string }
  assert.equal(storedAttachment.state, 'attached')

  const demoConversationId = await createConversation(app)
  await submitInput(app, demoConversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'demo-1',
      body: '演示问题',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  const demoReceipt = await waitReceiptState(app, demoConversationId, 'demo-1', ['completed'])
  const demoItem = (await getProjection(app, demoConversationId)).items.find(
    (item: any) => item.id === demoReceipt.generation.itemId,
  )
  assert.match(demoItem.body, /通用对话 的回复/)
  await submitInput(app, demoConversationId, {
    expectedConversationRevision: 1,
    input: { clientId: 'demo-2', body: '真实问题', target, route: 'reply', projectIds: [] },
  })
  await waitReceiptState(app, demoConversationId, 'demo-2', ['completed'])
  const mixedMessages = server.requests.at(-1)?.body.messages as any[]
  assert.deepEqual(mixedMessages, [{ role: 'user', content: '真实问题' }])
  assert.ok(!JSON.stringify(mixedMessages).includes('演示问题'))
  assert.ok(!JSON.stringify(mixedMessages).includes('通用对话 的回复'))

  const textFile = await uploadFile(
    app,
    demoConversationId,
    'note.txt',
    'text/plain',
    Buffer.from('INLINE_NOTE_CONTENT_42'),
  )
  const textReceipt = await submitInput(app, demoConversationId, {
    expectedConversationRevision: 2,
    input: {
      clientId: 'demo-3',
      body: '带文本附件',
      target,
      route: 'reply',
      projectIds: [],
      attachmentIds: [textFile.id],
    },
  })
  const textCompleted = await waitReceiptState(app, demoConversationId, 'demo-3', ['completed'])
  assert.equal(textCompleted.generation.state, 'completed')
  assert.equal(server.requests.length, 3, 'supported text attachment reaches upstream inline')
  const textMessages = server.requests[2]?.body.messages as any[]
  const textCurrent = textMessages.at(-1)
  assert.equal(textCurrent.role, 'user')
  assert.equal(typeof textCurrent.content, 'string')
  assert.match(textCurrent.content, /带文本附件/)
  assert.match(textCurrent.content, /INLINE_NOTE_CONTENT_42/)
  assert.match(textCurrent.content, /用户选择的文本\/代码附件/)
  assert.ok(!JSON.stringify(textMessages).includes('演示问题'))
  assert.ok(!JSON.stringify(textMessages).includes('通用对话 的回复'))
  const storedTextUser = (await getProjection(app, demoConversationId)).items.find(
    (item: any) => item.sourceType === 'studio_user' && item.body === '带文本附件',
  )
  assert.ok(storedTextUser)
  assert.ok(!String(storedTextUser.body).includes('INLINE_NOTE_CONTENT_42'))
  assert.ok(textReceipt.generationId)
})

test('mixed conversation history excludes fixture, task, failed/stopped turns and regenerated duplicates; anchor rejects demo records', async (context) => {
  let mode: 'ok' | 'fail' | 'slow' = 'ok'
  const normalReplies = ['REAL_A1_OLD', 'REAL_A1_RETRY', 'REAL_Q2_REPLY']
  let normalReplyIndex = 0
  const server = await startServer(context, async (_request, response) => {
    if (mode === 'fail') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end('{"error":"MIXED_FAIL_SECRET"}')
      return
    }
    if (mode === 'slow') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"STOPPED_PARTIAL"}}]}\n\n')
      await delay(1_000)
      if (!response.destroyed && !response.writableEnded) {
        response.write('data: {"choices":[{"delta":{"content":"LATE_AFTER_STOP"}}]}\n\n')
        response.end('data: [DONE]\n\n')
      }
      return
    }
    const text = normalReplies[normalReplyIndex] ?? 'EXTRA_REPLY'
    normalReplyIndex += 1
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
    response.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\n',
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
  const root = makeTempDir('relay-studio-gen-mixed-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId } = await setupProviderModel(app, context, server, {
    code: 'mixed-model',
    contextWindow: 32_768,
  })
  const target = { kind: 'model', id: modelId, version: 1 }
  const conversationId = await createConversation(app)
  let revision = 0

  const fixtureReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: {
      clientId: 'mixed-fixture',
      body: 'FIXTURE_USER_SECRET',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  revision = fixtureReceipt.conversationRevision
  const fixtureCompleted = await waitReceiptState(app, conversationId, 'mixed-fixture', ['completed'])
  const fixtureProjection = await getProjection(app, conversationId)
  const fixtureUserItem = fixtureProjection.items.find(
    (item: any) => item.sourceType === 'studio_user' && item.body === 'FIXTURE_USER_SECRET',
  )
  const fixtureReplyItem = fixtureProjection.items.find(
    (item: any) => item.id === fixtureCompleted.generation.itemId,
  )
  assert.ok(fixtureUserItem && fixtureReplyItem)
  assert.match(fixtureReplyItem.body, /通用对话 的回复/)
  assert.equal(server.requests.length, 0, 'fixture turn must stay local')

  mode = 'fail'
  const failedReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: { clientId: 'mixed-fail', body: 'FAILED_USER_SECRET', target, route: 'reply', projectIds: [] },
  })
  revision = failedReceipt.conversationRevision
  await waitReceiptState(app, conversationId, 'mixed-fail', ['failed'])

  mode = 'slow'
  const stoppedReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: { clientId: 'mixed-stop', body: 'STOPPED_USER_SECRET', target, route: 'reply', projectIds: [] },
  })
  revision = stoppedReceipt.conversationRevision
  await waitForReplyBody(app, conversationId, stoppedReceipt.generationId, 'STOPPED_PARTIAL')
  const stopResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${stoppedReceipt.generationId}/stop`,
    headers: { 'idempotency-key': key('mixed-stop') },
    payload: { reason: 'stop mixed' },
  })
  assert.ok(stopResponse.statusCode < 400, stopResponse.body)
  await waitReceiptState(app, conversationId, 'mixed-stop', ['stopped'])

  mode = 'ok'
  const q1Receipt = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: { clientId: 'mixed-q1', body: 'REAL_Q1', target, route: 'reply', projectIds: [] },
  })
  revision = q1Receipt.conversationRevision
  const q1Completed = await waitReceiptState(app, conversationId, 'mixed-q1', ['completed'])
  const q1Projection = await getProjection(app, conversationId)
  const q1Item = q1Projection.items.find((item: any) => item.id === q1Completed.generation.itemId)
  assert.equal(q1Item.body, 'REAL_A1_OLD')

  const regenerateResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${q1Completed.generation.id}/regenerate`,
    headers: { 'idempotency-key': key('mixed-regen') },
    payload: {
      expectedConversationRevision: q1Projection.conversation.revision,
      generationRevision: q1Completed.generation.revision,
    },
  })
  const regenerated = dataOf(regenerateResponse)
  revision = regenerated.conversationRevision
  const newGenerationId = regenerated.generation.id as string
  await waitGenerationState(app, conversationId, newGenerationId, ['completed'])
  const regeneratedProjection = await getProjection(app, conversationId)
  const regeneratedItem = regeneratedProjection.items.find(
    (item: any) => item.id === regenerated.generation.itemId,
  )
  assert.equal(regeneratedItem.body, 'REAL_A1_RETRY')

  const repo = createTempGitRepo(root, 'mixed-repo')
  const projectResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'MIX', name: 'Mixed Repo', path: repo, allowedHarnesses: ['PI', 'DSH'] },
  })
  const project = dataOf(projectResponse).project
  const attachResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/projects`,
    headers: { 'idempotency-key': key('mixed-attach') },
    payload: {
      expectedConversationRevision: revision,
      projectIds: [project.id],
      purpose: 'Mixed history isolation test',
    },
  })
  const attached = dataOf(attachResponse)
  revision = attached.conversation.revision
  const pauseResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('mixed-pause') },
    payload: {
      action: 'pause_dispatch',
      expectedConversationRevision: revision,
      reason: 'Keep task turn queued for history filtering test',
    },
  })
  const paused = dataOf(pauseResponse)
  revision = paused.conversation.revision
  const taskResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('mixed-task') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'mixed-task',
        body: 'TASK_ENGINEERING_SECRET',
        target: { kind: 'agent', id: 'ag-qh', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'after_turn',
        projectIds: [project.id],
        context: { mode: 'thread' },
      },
    },
  })
  const taskReceipt = dataOf(taskResponse).receipt
  assert.equal(taskReceipt.route, 'task')
  revision = taskReceipt.conversationRevision

  const q2Receipt = await submitInput(app, conversationId, {
    expectedConversationRevision: revision,
    input: { clientId: 'mixed-q2', body: 'REAL_Q2', target, route: 'reply', projectIds: [] },
  })
  revision = q2Receipt.conversationRevision
  await waitReceiptState(app, conversationId, 'mixed-q2', ['completed'])
  const lastMessages = server.requests.at(-1)?.body.messages as any[]
  assert.deepEqual(lastMessages, [
    { role: 'user', content: 'REAL_Q1' },
    { role: 'assistant', content: 'REAL_A1_RETRY' },
    { role: 'user', content: 'REAL_Q2' },
  ])
  const lastMessagesJson = JSON.stringify(lastMessages)
  for (const forbidden of [
    'FIXTURE_USER_SECRET',
    '通用对话 的回复',
    'FAILED_USER_SECRET',
    'MIXED_FAIL_SECRET',
    'STOPPED_USER_SECRET',
    'STOPPED_PARTIAL',
    'LATE_AFTER_STOP',
    'TASK_ENGINEERING_SECRET',
    'REAL_A1_OLD',
  ]) {
    assert.ok(!lastMessagesJson.includes(forbidden), `later upstream context must not contain ${forbidden}`)
  }
  const allUpstreamMessages = JSON.stringify(server.requests.map((request) => request.body.messages))
  for (const forbidden of [
    'FIXTURE_USER_SECRET',
    '通用对话 的回复',
    'TASK_ENGINEERING_SECRET',
    'REAL_A1_OLD',
  ]) {
    assert.ok(!allUpstreamMessages.includes(forbidden), `no upstream request may contain ${forbidden}`)
  }
  assert.equal(server.requests.length, 5, 'only failed, stopped, first reply, retry and current turn hit upstream')
  assert.equal(revision, taskReceipt.conversationRevision + 1)

  const anchorConversationId = await createConversation(app)
  const anchorFixtureReceipt = await submitInput(app, anchorConversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'anchor-fixture',
      body: 'ANCHOR_DEMO_BASE',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  await waitReceiptState(app, anchorConversationId, 'anchor-fixture', ['completed'])
  const anchorProjection = await getProjection(app, anchorConversationId)
  const anchoredFixtureUser = anchorProjection.items.find(
    (item: any) => item.sourceType === 'studio_user' && item.body === 'ANCHOR_DEMO_BASE',
  )
  const anchoredFixtureReply = anchorProjection.items.find(
    (item: any) => item.sourceType === 'studio_reply',
  )
  assert.ok(anchoredFixtureUser && anchoredFixtureReply)
  const upstreamRequestsBeforeAnchor = server.requests.length

  const anchorReplyReceipt = await submitInput(app, anchorConversationId, {
    expectedConversationRevision: anchorProjection.conversation.revision,
    input: {
      clientId: 'anchor-demo-reply',
      body: 'ANCHOR_DEMO_REPLY_REQUEST',
      target,
      route: 'reply',
      projectIds: [],
      context: {
        mode: 'anchor',
        itemId: anchoredFixtureReply.id,
        itemRevision: anchoredFixtureReply.itemRevision,
      },
    },
  })
  const anchorReplyFailed = await waitReceiptState(
    app,
    anchorConversationId,
    'anchor-demo-reply',
    ['failed'],
  )
  assert.equal(anchorReplyFailed.generation.error.code, 'CONTEXT_UNAVAILABLE')
  assert.equal(server.requests.length, upstreamRequestsBeforeAnchor)

  await submitInput(app, anchorConversationId, {
    expectedConversationRevision: anchorReplyReceipt.conversationRevision,
    input: {
      clientId: 'anchor-demo-user',
      body: 'ANCHOR_DEMO_USER_REQUEST',
      target,
      route: 'reply',
      projectIds: [],
      context: {
        mode: 'anchor',
        itemId: anchoredFixtureUser.id,
        itemRevision: anchoredFixtureUser.itemRevision,
      },
    },
  })
  const anchorUserFailed = await waitReceiptState(
    app,
    anchorConversationId,
    'anchor-demo-user',
    ['failed'],
  )
  assert.equal(anchorUserFailed.generation.error.code, 'CONTEXT_UNAVAILABLE')
  assert.equal(server.requests.length, upstreamRequestsBeforeAnchor)
})

test('default worker failure redaction, redirect rejection, timeout, cancellation and regenerate retry', async (context) => {
  let mode: 'fail' | 'redirect' | 'slow' | 'stream' | 'ok' = 'fail'
  let streamChunkWrites = 0
  const server = await startServer(context, async (_request, response) => {
    if (mode === 'fail') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end('{"error":"API_UPSTREAM_SECRET sk-local-secret"}')
      return
    }
    if (mode === 'redirect') {
      response.writeHead(307, { Location: `${redirectTarget.origin}/redirected` })
      response.end('REDIRECT_SECRET')
      return
    }
    if (mode === 'slow') {
      await delay(500)
      if (!response.destroyed) writeSse(response, 'too-late')
      return
    }
    if (mode === 'stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n')
      await delay(300)
      streamChunkWrites += 1
      if (!response.destroyed && !response.writableEnded) {
        response.write('data: {"choices":[{"delta":{"content":"迟到"}}]}\n\n')
        response.end('data: [DONE]\n\n')
      }
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"重试成功"}}]}\n\n')
    response.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
  const redirectTarget = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: {"choices":[{"delta":{"content":"redirected"}}]}\n\n')
  })
  const root = makeTempDir('relay-studio-gen-failure-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId, apiKey } = await setupProviderModel(app, context, server, {
    code: 'failure-model',
    contextWindow: 8192,
  })
  const target = { kind: 'model', id: modelId, version: 1 }

  const conversationId = await createConversation(app)
  await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'fail-1', body: '失败测试', target, route: 'reply', projectIds: [] },
  })
  const failedData = await waitReceiptState(app, conversationId, 'fail-1', ['failed'])
  assert.equal(failedData.generation.state, 'failed')
  assert.equal(failedData.generation.error.code, 'PROVIDER_HTTP_ERROR')
  const failedSerialized = JSON.stringify(failedData)
  assert.ok(!failedSerialized.includes('API_UPSTREAM_SECRET'))
  assert.ok(!failedSerialized.includes(apiKey))
  assert.ok(!failedSerialized.includes('sk-local-secret'))
  const failedGeneration = failedData.generation

  mode = 'ok'
  const projectionAfterFailure = await getProjection(app, conversationId)
  const regenerate = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${failedGeneration.id}/regenerate`,
    headers: { 'idempotency-key': key('regen') },
    payload: {
      expectedConversationRevision: projectionAfterFailure.conversation.revision,
      generationRevision: failedGeneration.revision,
    },
  })
  const regenerated = dataOf(regenerate)
  assert.equal(regenerated.generation.retryOf, failedGeneration.id)
  const completed = await waitReceiptState(app, conversationId, 'fail-1', ['completed'])
  assert.equal(completed.generation.state, 'completed')
  const projectionAfterRetry = await getProjection(app, conversationId)
  const oldItem = projectionAfterRetry.items.find((item: any) => item.id === failedGeneration.itemId)
  const newItem = projectionAfterRetry.items.find((item: any) => item.id === regenerated.generation.itemId)
  assert.equal(oldItem.payload.state, 'failed')
  assert.equal(newItem.body, '重试成功')
  assert.equal(server.requests.length, 2)

  mode = 'redirect'
  const redirectConversationId = await createConversation(app)
  await submitInput(app, redirectConversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'redirect-1', body: '重定向', target, route: 'reply', projectIds: [] },
  })
  const redirectFailed = await waitReceiptState(app, redirectConversationId, 'redirect-1', ['failed'])
  assert.equal(redirectFailed.generation.error.code, 'PROVIDER_REDIRECT_BLOCKED')
  assert.ok(!JSON.stringify(redirectFailed).includes('REDIRECT_SECRET'))
  assert.ok(!JSON.stringify(redirectFailed).includes(redirectTarget.origin))
  assert.equal(redirectTarget.requests.length, 0)
  const requestsAfterRedirect = server.requests.length

  mode = 'stream'
  const cancelConversationId = await createConversation(app)
  const cancelReceipt = await submitInput(app, cancelConversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'cancel-1', body: '流式取消', target, route: 'reply', projectIds: [] },
  })
  const deadline = Date.now() + 5_000
  let partialBody = ''
  while (Date.now() < deadline) {
    const projection = await getProjection(app, cancelConversationId)
    const item = projection.items.find((entry: any) => entry.id === cancelReceipt.generationId)
    const replyItem = projection.items.find(
      (entry: any) =>
        entry.sourceType === 'studio_reply' && entry.payload?.generationId === cancelReceipt.generationId,
    )
    partialBody = replyItem?.body ?? ''
    if (partialBody === '部分') break
    void item
    await delay(20)
  }
  assert.equal(partialBody, '部分')
  const stopResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${cancelConversationId}/generations/${cancelReceipt.generationId}/stop`,
    headers: { 'idempotency-key': key('stop') },
    payload: { reason: '用户停止' },
  })
  assert.ok(stopResponse.statusCode < 400, stopResponse.body)
  const stopped = await waitReceiptState(app, cancelConversationId, 'cancel-1', ['stopped'])
  assert.equal(stopped.generation.state, 'stopped')
  await delay(350)
  const stoppedProjection = await getProjection(app, cancelConversationId)
  const stoppedReply = stoppedProjection.items.find(
    (entry: any) =>
      entry.sourceType === 'studio_reply' && entry.payload?.generationId === cancelReceipt.generationId,
  )
  assert.equal(stoppedReply.body, '部分')
  assert.equal(stoppedReply.payload.state, 'stopped')
  assert.equal(streamChunkWrites, 1)
  assert.equal(server.requests.length, requestsAfterRedirect + 1)

  const previousTimeout = process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
  process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS = '120'
  context.after(() => {
    if (previousTimeout === undefined) delete process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
    else process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS = previousTimeout
  })
  mode = 'slow'
  const timeoutConversationId = await createConversation(app)
  const timeoutStart = Date.now()
  await submitInput(app, timeoutConversationId, {
    expectedConversationRevision: 0,
    input: { clientId: 'timeout-1', body: '超时测试', target, route: 'reply', projectIds: [] },
  })
  const timedOut = await waitReceiptState(app, timeoutConversationId, 'timeout-1', ['failed'])
  assert.equal(timedOut.generation.error.code, 'PROVIDER_TIMEOUT')
  assert.equal(timedOut.generation.error.retryable, true)
  assert.equal(timedOut.generation.state, 'failed')
  assert.ok(Date.now() - timeoutStart < 2_000)
})

test('default worker forwards custom model reasoning options verbatim', async (context) => {
  const server = await startServer(context, async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"已收到"}}]}\n\n')
    response.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":4}}\n\n',
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
  const root = makeTempDir('relay-studio-gen-custom-reasoning-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { modelId } = await setupProviderModel(app, context, server, {
    code: 'custom-reasoning-model',
    contextWindow: 8192,
    reasoning: true,
    reasoningOptions: ['low', 'high', 'xhigh', 'max'],
    reasoningEffort: 'high',
  })
  const target = { kind: 'model', id: modelId, version: 1 }
  const conversationId = await createConversation(app)

  const accepted = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('custom-reasoning') },
    payload: {
      expectedConversationRevision: 0,
      input: {
        clientId: 'custom-reasoning-1',
        body: '深入分析一下',
        target,
        reasoningEffort: 'XHIGH',
        route: 'reply',
        projectIds: [],
      },
    },
  })
  assert.equal(accepted.statusCode, 202, accepted.body)
  const result = await waitReceiptState(app, conversationId, 'custom-reasoning-1', ['completed'])
  assert.equal(result.generation.state, 'completed')
  assert.equal(server.requests.length, 1)
  assert.equal(server.requests[0]?.body.reasoning_effort, 'xhigh')

  const unsupported = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('custom-reasoning-bad') },
    payload: {
      expectedConversationRevision: result.generation.conversationRevision ?? 1,
      input: {
        clientId: 'custom-reasoning-2',
        body: '不应发送',
        target,
        reasoningEffort: 'medium',
        route: 'reply',
        projectIds: [],
      },
    },
  })
  assert.equal(unsupported.statusCode, 422, unsupported.body)
  assert.equal(unsupported.json().error.code, 'CAPABILITY_UNSUPPORTED')
})

test('worker restart recovery marks leftover streaming generations interrupted and preserves partial output', async (context) => {
  const root = makeTempDir('relay-studio-gen-recovery-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const conversationId = await createConversation(app)
  await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'recover-1',
      body: '恢复测试',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  const completed = await waitReceiptState(app, conversationId, 'recover-1', ['completed'])
  const generationId = completed.generation.id as string
  services.db
    .prepare(
      `UPDATE studio_generations
       SET state = 'streaming', lease_owner = 'DEAD-WORKER', lease_until = ?, ended_at = NULL
       WHERE id = ?`,
    )
    .run(new Date(Date.now() - 60_000).toISOString(), generationId)
  services.db
    .prepare(
      `UPDATE work_conversation_items SET body = '部分输出'
       WHERE source_type = 'studio_reply' AND payload_json LIKE ?`,
    )
    .run(`%${generationId}%`)
  const recoveryWorker = new StudioGenerationWorker({
    db: services.db,
    events: services.events,
    journal: services.studio.journal,
  })
  recoveryWorker.start()
  try {
    const row = services.db
      .prepare('SELECT state, error_json FROM studio_generations WHERE id = ?')
      .get(generationId) as { state: string; error_json: string }
    assert.equal(row.state, 'interrupted')
    const error = JSON.parse(row.error_json)
    assert.equal(error.code, 'INTERRUPTED')
    const projection = await getProjection(app, conversationId)
    const item = projection.items.find(
      (entry: any) =>
        entry.sourceType === 'studio_reply' && entry.payload?.generationId === generationId,
    )
    assert.equal(item.payload.state, 'interrupted')
    assert.equal(item.body, '部分输出')
  } finally {
    await recoveryWorker.close()
  }
})
