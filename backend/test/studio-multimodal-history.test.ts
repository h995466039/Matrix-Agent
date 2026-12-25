import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fetchProviderModels } from '../src/studio/provider-runtime.js'
import { createTestApp, makeTempDir } from './helper.js'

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

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function imageBytes(marker: number): Buffer {
  return Buffer.concat([PNG_1X1, Buffer.from([marker & 0xff])])
}

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString('base64')}`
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

function installEnvCredential(
  context: { after: (fn: () => unknown) => void },
  endpointUrl: string,
  keyValue: string,
): string {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`.toUpperCase()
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
    protocol?: 'openai-compatible' | 'openai-responses'
    contextWindow?: number
    vision?: boolean
    reasoning?: boolean
  },
): Promise<{ modelId: string; target: Record<string, unknown>; apiKey: string }> {
  const apiKey = `sk-local-test-${Math.random().toString(36).slice(2)}`
  const credentialRef = installEnvCredential(context, server.endpoint, apiKey)
  const provider = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/providers',
      headers: { 'idempotency-key': key('provider') },
      payload: {
        name: `本地供应商 ${options.code}`,
        protocol: options.protocol ?? 'openai-compatible',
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
        name: options.code,
        contextWindow: options.contextWindow ?? 8192,
        vision: options.vision ?? false,
        reasoning: options.reasoning ?? false,
      },
    }),
  ).item
  return {
    modelId: model.id as string,
    target: { kind: 'model', id: model.id, version: 1 },
    apiKey,
  }
}

async function createConversation(app: TestApp): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: {},
  })
  return dataOf(response).conversation.id as string
}

async function uploadFile(
  app: TestApp,
  conversationId: string,
  filename: string,
  mime: string,
  bytes: Buffer,
): Promise<any> {
  const boundary = '----studio-multimodal-boundary'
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

async function submitInputRaw(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('input') },
    payload,
  })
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
    await delay(25)
  }
  assert.fail(`Timed out waiting for ${states.join('/')}; last=${last}`)
}

async function runTurn(
  app: TestApp,
  conversationId: string,
  expectedConversationRevision: number,
  input: Record<string, unknown>,
  states = ['completed'],
): Promise<{ receipt: any; done: any; clientId: string }> {
  const clientId = typeof input.clientId === 'string' ? input.clientId : key('client')
  const response = await submitInputRaw(app, conversationId, {
    expectedConversationRevision,
    input: { ...input, clientId },
  })
  const data = dataOf(response)
  const receipt = data.receipt
  const done = await waitReceiptState(app, conversationId, clientId, states)
  return { receipt, done, clientId }
}

function chatServer(
  context: { after: (fn: () => unknown) => void },
  replies: string[] = [],
): Promise<LocalServer> {
  let counter = 0
  return startServer(context, async (_request, response, record) => {
    assert.equal(record.path, '/v1/chat/completions')
    const index = counter
    counter += 1
    const text = replies[index] ?? `回复${counter}`
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    )
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 21, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } },
      })}\n\n`,
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
}

function responsesServer(
  context: { after: (fn: () => unknown) => void },
  replies: string[] = [],
): Promise<LocalServer> {
  let counter = 0
  return startServer(context, (_request, response, record) => {
    assert.equal(record.path, '/v1/responses')
    const index = counter
    counter += 1
    const text = replies[index] ?? `回复${counter}`
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify({
        id: `resp_local_${counter}`,
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text }],
          },
        ],
        usage: { input_tokens: 21, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } },
      }),
    )
  })
}

test('Chat Completions multi-turn history carries prior user images for vision models', async (context) => {
  const server = await chatServer(context, ['第一轮回复', '第二轮回复'])
  const root = makeTempDir('relay-multimodal-chat-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-chat',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)
  const image = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)

  const first = await runTurn(app, conversationId, 0, {
    body: '第一轮看图',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image.id],
  })
  assert.equal(first.done.generation.state, 'completed')
  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '第二轮追问',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  assert.equal(second.done.generation.usage.source, 'provider')
  assert.equal(second.done.generation.usage.inputTokens, 21)
  assert.equal(server.requests.length, 2)

  const expectedUrl = dataUrl('image/png', PNG_1X1)
  assert.deepEqual(server.requests[1]?.body.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '第一轮看图' },
        { type: 'image_url', image_url: { url: expectedUrl } },
      ],
    },
    { role: 'assistant', content: '第一轮回复' },
    { role: 'user', content: '第二轮追问' },
  ])
})

test('Responses multi-turn history carries prior user images for vision models', async (context) => {
  const server = await responsesServer(context, ['第一轮回复', '第二轮回复'])
  const root = makeTempDir('relay-multimodal-responses-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-responses',
    protocol: 'openai-responses',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)
  const image = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)

  const first = await runTurn(app, conversationId, 0, {
    body: '第一轮看图',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image.id],
  })
  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '第二轮追问',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  assert.equal(second.done.generation.usage.inputTokens, 21)
  assert.equal(server.requests.length, 2)

  const expectedUrl = dataUrl('image/png', PNG_1X1)
  assert.deepEqual(server.requests[1]?.body.input, [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: '第一轮看图' },
        { type: 'input_image', image_url: expectedUrl },
      ],
    },
    {
      role: 'assistant',
      content: [{ type: 'output_text', text: '第一轮回复' }],
    },
    { role: 'user', content: [{ type: 'input_text', text: '第二轮追问' }] },
  ])
})

test('image-only prior turn is sent as image history for vision follow-ups and anchor context', async (context) => {
  const server = await chatServer(context, ['图片回复1', '追问回复2', '锚定回复3'])
  const root = makeTempDir('relay-multimodal-image-only-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-image-only',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)
  const image = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)
  const expectedUrl = dataUrl('image/png', PNG_1X1)

  const first = await runTurn(app, conversationId, 0, {
    body: '',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image.id],
  })
  assert.equal(first.done.generation.state, 'completed')
  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '这张图是什么',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  assert.deepEqual(server.requests[1]?.body.messages, [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: expectedUrl } }] },
    { role: 'assistant', content: '图片回复1' },
    { role: 'user', content: '这张图是什么' },
  ])

  const userItem = services.db
    .prepare('SELECT item_revision FROM work_conversation_items WHERE id = ?')
    .get(first.receipt.userItemId) as { item_revision: number }
  const anchor = await runTurn(app, conversationId, second.receipt.conversationRevision, {
    body: '锚定这张图',
    target,
    route: 'reply',
    projectIds: [],
    context: {
      mode: 'anchor',
      itemId: first.receipt.userItemId,
      itemRevision: Number(userItem.item_revision),
    },
  })
  assert.equal(anchor.done.generation.state, 'completed')
  assert.deepEqual(server.requests[2]?.body.messages, [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: expectedUrl } }] },
    { role: 'user', content: '锚定这张图' },
  ])
})

test('text-only models keep history text-only, skip image-only turns and ignore old images', async (context) => {
  const server = await chatServer(context)
  const root = makeTempDir('relay-multimodal-text-only-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const vision = await setupProviderModel(app, context, server, {
    code: 'vision-source',
    vision: true,
    contextWindow: 32_768,
  })
  const textOnly = await setupProviderModel(app, context, server, {
    code: 'text-only-target',
    vision: false,
    contextWindow: 32_768,
  })

  const conversationId = await createConversation(app)
  const image = await uploadFile(app, conversationId, 'old.png', 'image/png', PNG_1X1)
  const first = await runTurn(app, conversationId, 0, {
    body: '带图问题',
    target: vision.target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image.id],
  })
  assert.equal(first.done.generation.state, 'completed')
  // Make the old image unusable; a text-only model must not touch or fail on it.
  const stored = services.db
    .prepare('SELECT storage_key FROM attachments WHERE id = ?')
    .get(image.id) as { storage_key: string }
  fs.rmSync(path.join(root, 'data', stored.storage_key), { force: true })
  services.db
    .prepare('UPDATE attachments SET expires_at = ? WHERE id = ?')
    .run('2000-01-01T00:00:00.000Z', image.id)

  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '文本追问',
    target: textOnly.target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  assert.deepEqual(server.requests[1]?.body.messages, [
    { role: 'user', content: '带图问题' },
    { role: 'assistant', content: '回复1' },
    { role: 'user', content: '文本追问' },
  ])
  assert.ok(!JSON.stringify(server.requests[1]?.body).includes('data:image/png'))

  const imageOnlyConversationId = await createConversation(app)
  const imageOnly = await uploadFile(
    app,
    imageOnlyConversationId,
    'only.png',
    'image/png',
    PNG_1X1,
  )
  const imageOnlyFirst = await runTurn(app, imageOnlyConversationId, 0, {
    body: '',
    target: vision.target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [imageOnly.id],
  })
  assert.equal(imageOnlyFirst.done.generation.state, 'completed')
  const imageOnlySecond = await runTurn(
    app,
    imageOnlyConversationId,
    imageOnlyFirst.receipt.conversationRevision,
    {
      body: '仅文本追问',
      target: textOnly.target,
      route: 'reply',
      projectIds: [],
    },
  )
  assert.equal(imageOnlySecond.done.generation.state, 'completed')
  assert.deepEqual(server.requests[3]?.body.messages, [
    { role: 'user', content: '仅文本追问' },
  ])
  assert.ok(!JSON.stringify(server.requests[3]?.body).includes('data:image/png'))
})

test('expired or missing historical images are skipped while prior text history remains', async (context) => {
  const server = await chatServer(context, ['第一轮回复', '第二轮回复'])
  const root = makeTempDir('relay-multimodal-expired-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-expired',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)
  const expired = await uploadFile(app, conversationId, 'expired.png', 'image/png', PNG_1X1)
  const missing = await uploadFile(
    app,
    conversationId,
    'missing.png',
    'image/png',
    imageBytes(2),
  )
  const first = await runTurn(app, conversationId, 0, {
    body: '带旧图的问题',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [expired.id, missing.id],
  })
  assert.equal(first.done.generation.state, 'completed')

  services.db
    .prepare('UPDATE attachments SET expires_at = ? WHERE id = ?')
    .run('2000-01-01T00:00:00.000Z', expired.id)
  const missingRow = services.db
    .prepare('SELECT storage_key FROM attachments WHERE id = ?')
    .get(missing.id) as { storage_key: string }
  fs.rmSync(path.join(root, 'data', missingRow.storage_key), { force: true })

  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '仍要追问',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  assert.deepEqual(server.requests[1]?.body.messages, [
    { role: 'user', content: '带旧图的问题' },
    { role: 'assistant', content: '第一轮回复' },
    { role: 'user', content: '仍要追问' },
  ])
})

test('historical image caps keep four images per turn and the eight most recent images total', async (context) => {
  const server = await chatServer(context)
  const root = makeTempDir('relay-multimodal-caps-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-caps',
    vision: true,
    contextWindow: 100_000,
  })
  const conversationId = await createConversation(app)
  const uploadMarker = (marker: number) =>
    uploadFile(app, conversationId, `pixel-${marker}.png`, 'image/png', imageBytes(marker))
  const markers1 = [1, 2, 3, 4]
  const markers2 = [5, 6, 7, 8]
  const markers3 = [9, 10, 11, 12, 13]
  const ids1: string[] = []
  const ids2: string[] = []
  const ids3: string[] = []
  for (const marker of markers1) ids1.push((await uploadMarker(marker)).id)
  for (const marker of markers2) ids2.push((await uploadMarker(marker)).id)
  for (const marker of markers3) ids3.push((await uploadMarker(marker)).id)

  const first = await runTurn(app, conversationId, 0, {
    body: 'CAP_T1',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: ids1,
  })
  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: 'CAP_T2',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: ids2,
  })
  const third = await runTurn(app, conversationId, second.receipt.conversationRevision, {
    body: 'CAP_T3',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: ids3,
  })
  const fourth = await runTurn(app, conversationId, third.receipt.conversationRevision, {
    body: 'CAP_T4',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(fourth.done.generation.state, 'completed')

  const messages = server.requests[3]?.body.messages as any[]
  assert.equal(messages.length, 7)
  assert.deepEqual(messages[0], { role: 'user', content: 'CAP_T1' })
  assert.equal(messages[1].role, 'assistant')
  assert.deepEqual(messages[6], { role: 'user', content: 'CAP_T4' })

  for (const [messageIndex, expectedMarkers] of [
    [2, markers2],
    [4, markers3.slice(0, 4)],
  ] as const) {
    const message = messages[messageIndex]
    assert.equal(message.role, 'user')
    assert.ok(Array.isArray(message.content))
    assert.equal(message.content[0].type, 'text')
    const imageParts = message.content.filter((part: any) => part.type === 'image_url')
    assert.equal(imageParts.length, 4)
    assert.deepEqual(
      imageParts.map((part: any) => part.image_url.url),
      expectedMarkers.map((marker) => dataUrl('image/png', imageBytes(marker))),
    )
  }
})

test('context trimming counts history image tokens and keeps user/assistant alignment', async (context) => {
  const server = await chatServer(context)
  const root = makeTempDir('relay-multimodal-trim-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'vision-trim',
    vision: true,
    contextWindow: 3072,
  })
  const conversationId = await createConversation(app)
  const image1 = await uploadFile(app, conversationId, 'trim1.png', 'image/png', imageBytes(1))
  const image2 = await uploadFile(app, conversationId, 'trim2.png', 'image/png', imageBytes(2))

  const first = await runTurn(app, conversationId, 0, {
    body: 'TRIM_T1',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image1.id],
  })
  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: 'TRIM_T2',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [image2.id],
  })
  const third = await runTurn(app, conversationId, second.receipt.conversationRevision, {
    body: 'TRIM_CURRENT',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(third.done.generation.state, 'completed')
  const messages = server.requests[2]?.body.messages as any[]
  assert.deepEqual(messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'TRIM_T2' },
        { type: 'image_url', image_url: { url: dataUrl('image/png', imageBytes(2)) } },
      ],
    },
    { role: 'assistant', content: '回复2' },
    { role: 'user', content: 'TRIM_CURRENT' },
  ])
  const serialized = JSON.stringify(messages)
  assert.ok(!serialized.includes('TRIM_T1'))
  assert.ok(!serialized.includes('回复1'))
})

test('custom HTTP models inline mixed text and image attachments and keep prior attachment text out of history', async (context) => {
  const server = await chatServer(context, ['混合回复', '追问回复'])
  const root = makeTempDir('relay-multimodal-mixed-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'mixed-custom',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)
  const textAttachment = await uploadFile(
    app,
    conversationId,
    'notes.py',
    'text/plain',
    Buffer.from('TEXT_ATTACH_SECRET_987\nprint("ok")\n', 'utf8'),
  )
  const image = await uploadFile(app, conversationId, 'pixel.png', 'image/png', PNG_1X1)
  const expectedUrl = dataUrl('image/png', PNG_1X1)

  const first = await runTurn(app, conversationId, 0, {
    body: '请结合附件回答',
    target,
    route: 'reply',
    projectIds: [],
    attachmentIds: [textAttachment.id, image.id],
  })
  assert.equal(first.done.generation.state, 'completed')
  const firstMessages = server.requests[0]?.body.messages as any[]
  const firstCurrent = firstMessages.at(-1)
  assert.equal(firstCurrent.role, 'user')
  assert.ok(Array.isArray(firstCurrent.content))
  assert.equal(firstCurrent.content.length, 2)
  assert.equal(firstCurrent.content[0].type, 'text')
  assert.match(firstCurrent.content[0].text, /请结合附件回答/)
  assert.match(firstCurrent.content[0].text, /用户选择的文本\/代码附件/)
  assert.match(firstCurrent.content[0].text, /TEXT_ATTACH_SECRET_987/)
  assert.match(firstCurrent.content[0].text, /filename="notes\.py"/)
  assert.match(firstCurrent.content[0].text, /云端/)
  assert.deepEqual(firstCurrent.content[1], {
    type: 'image_url',
    image_url: { url: expectedUrl },
  })
  const storedUser = instance.services.db
    .prepare(
      "SELECT body FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'studio_user' ORDER BY seq DESC LIMIT 1",
    )
    .get(conversationId) as { body: string }
  assert.equal(storedUser.body, '请结合附件回答')
  assert.ok(!storedUser.body.includes('TEXT_ATTACH_SECRET_987'))

  const second = await runTurn(app, conversationId, first.receipt.conversationRevision, {
    body: '继续回答',
    target,
    route: 'reply',
    projectIds: [],
  })
  assert.equal(second.done.generation.state, 'completed')
  const secondMessages = server.requests[1]?.body.messages as any[]
  assert.deepEqual(secondMessages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '请结合附件回答' },
        { type: 'image_url', image_url: { url: expectedUrl } },
      ],
    },
    { role: 'assistant', content: '混合回复' },
    { role: 'user', content: '继续回答' },
  ])
  const followUp = JSON.stringify(secondMessages)
  assert.ok(!followUp.includes('TEXT_ATTACH_SECRET_987'))
  assert.ok(!followUp.includes('用户选择的文本/代码附件'))
})

test('custom HTTP models reject executable, oversized, binary and unsupported text attachments clearly', async (context) => {
  const server = await chatServer(context)
  const root = makeTempDir('relay-multimodal-reject-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { target } = await setupProviderModel(app, context, server, {
    code: 'reject-custom',
    vision: true,
    contextWindow: 32_768,
  })
  const conversationId = await createConversation(app)

  const pdf = await uploadFile(
    app,
    conversationId,
    'doc.pdf',
    'application/pdf',
    Buffer.from('%PDF-1.4\n'),
  )
  const pdfResponse = await submitInputRaw(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: key('pdf'),
      body: '看文档',
      target,
      route: 'reply',
      projectIds: [],
      attachmentIds: [pdf.id],
    },
  })
  assert.equal(pdfResponse.statusCode, 422, pdfResponse.body)
  assert.equal(pdfResponse.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const huge = await uploadFile(
    app,
    conversationId,
    'huge.txt',
    'text/plain',
    Buffer.alloc(128 * 1024 + 1, 0x61),
  )
  const hugeResponse = await submitInputRaw(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: key('huge'),
      body: '看大文本',
      target,
      route: 'reply',
      projectIds: [],
      attachmentIds: [huge.id],
    },
  })
  assert.equal(hugeResponse.statusCode, 422, hugeResponse.body)
  assert.equal(hugeResponse.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const executable = await uploadFile(
    app,
    conversationId,
    'note.txt',
    'text/plain',
    Buffer.from('hello', 'utf8'),
  )
  services.db
    .prepare('UPDATE attachments SET filename = ? WHERE id = ?')
    .run('evil.exe', executable.id)
  const executableResponse = await submitInputRaw(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: key('exe'),
      body: '看可执行附件',
      target,
      route: 'reply',
      projectIds: [],
      attachmentIds: [executable.id],
    },
  })
  assert.equal(executableResponse.statusCode, 422, executableResponse.body)
  assert.equal(executableResponse.json().error.code, 'ATTACHMENT_INVALID')

  const binary = await uploadFile(
    app,
    conversationId,
    'binary.txt',
    'text/plain',
    Buffer.from('initially valid text', 'utf8'),
  )
  const binaryRow = services.db
    .prepare('SELECT storage_key FROM attachments WHERE id = ?')
    .get(binary.id) as { storage_key: string }
  fs.writeFileSync(path.join(root, 'data', binaryRow.storage_key), Buffer.from([0x61, 0x00, 0x62]))
  const binaryClient = key('binary')
  const binarySubmit = await submitInputRaw(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: binaryClient,
      body: '看二进制文本',
      target,
      route: 'reply',
      projectIds: [],
      attachmentIds: [binary.id],
    },
  })
  const binaryData = dataOf(binarySubmit)
  assert.ok(binaryData.receipt.generationId)
  const binaryFailed = await waitReceiptState(app, conversationId, binaryClient, ['failed'])
  assert.equal(binaryFailed.generation.state, 'failed')
  assert.equal(binaryFailed.generation.error.code, 'ATTACHMENT_INVALID')
  assert.equal(server.requests.length, 0)
})

test('provider model capability detection supports metadata shapes and conservative vision heuristics', async (context) => {
  const models = [
    { id: 'explicit-vision-true', vision: true },
    { id: 'explicit-vision-false', vision: false },
    { id: 'explicit-supports-images', supports_images: true },
    { id: 'explicit-supports-images-camel', supportsImages: true },
    { id: 'explicit-arch-image', architecture: { input_modalities: ['text', 'image'] } },
    { id: 'explicit-arch-text', architecture: { input_modalities: ['text'] } },
    { id: 'explicit-modalities-image', modalities: ['text', 'image'] },
    { id: 'explicit-modalities-text', modalities: ['text'] },
    { id: 'explicit-modalities-object-image', modalities: { input: ['text', 'image'] } },
    { id: 'explicit-modalities-object-text', modalities: { input: ['text'] } },
    { id: 'explicit-cap-image-true', capabilities: { input: { image: true } } },
    { id: 'explicit-cap-image-false', capabilities: { input: { image: false } } },
    { id: 'explicit-input-image-true', input: { image: true } },
    { id: 'explicit-input-image-false', input: { image: false } },
    { id: 'opencode-go/gemini-4-argon' },
    { id: 'openai/gpt-5.6-sol' },
    { id: 'auto/gpt-6.3-astra' },
    { id: 'claude-haiku-5-5' },
    { id: 'gpt-4o-model' },
    { id: 'openai/gpt-4' },
    { id: 'opencode-go/deepseek-v4.1-flash' },
    { id: 'deepseek/deepseek-v4-pro' },
    { id: 'gpt-5-explicit-false', name: 'GPT-5.6 Sol', vision: false },
    {
      id: 'anthropic/claude-haiku-5-5-explicit-false',
      name: 'Claude Haiku 5.5',
      capabilities: { input: { image: false } },
    },
    {
      id: 'gemini-text-only-explicit',
      name: 'Gemini Pro',
      modalities: ['text'],
    },
    {
      id: 'supports-images-explicit-false-vs-gpt',
      name: 'GPT-5.6 Sol',
      supports_images: false,
    },
  ]
  const server = await startServer(context, (_request, response, record) => {
    assert.equal(record.path, '/v1/models')
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: models }))
  })
  const entries = await fetchProviderModels(server.endpoint)
  const visionByCode = new Map(entries.map((entry) => [entry.code, entry.capabilities.vision]))
  const expectations: Array<[string, boolean]> = [
    ['explicit-vision-true', true],
    ['explicit-vision-false', false],
    ['explicit-supports-images', true],
    ['explicit-supports-images-camel', true],
    ['explicit-arch-image', true],
    ['explicit-arch-text', false],
    ['explicit-modalities-image', true],
    ['explicit-modalities-text', false],
    ['explicit-modalities-object-image', true],
    ['explicit-modalities-object-text', false],
    ['explicit-cap-image-true', true],
    ['explicit-cap-image-false', false],
    ['explicit-input-image-true', true],
    ['explicit-input-image-false', false],
    ['opencode-go/gemini-4-argon', true],
    ['openai/gpt-5.6-sol', true],
    ['auto/gpt-6.3-astra', true],
    ['claude-haiku-5-5', true],
    ['gpt-4o-model', true],
    ['openai/gpt-4', false],
    ['opencode-go/deepseek-v4.1-flash', false],
    ['deepseek/deepseek-v4-pro', false],
    ['gpt-5-explicit-false', false],
    ['anthropic/claude-haiku-5-5-explicit-false', false],
    ['gemini-text-only-explicit', false],
    ['supports-images-explicit-false-vs-gpt', false],
  ]
  for (const [code, expected] of expectations) {
    assert.equal(visionByCode.get(code), expected, `vision capability for ${code}`)
  }
})
