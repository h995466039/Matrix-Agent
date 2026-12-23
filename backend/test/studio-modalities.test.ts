import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { OpenAICompatibleReplyAdapter } from '../src/studio/reply-adapter.js'
import { createTestApp, makeTempDir } from './helper.js'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function createStudioConversation(app: any) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': `create-${Math.random().toString(36).slice(2)}` },
    payload: {},
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation.id as string
}

async function uploadPng(app: any, conversationId: string) {
  const boundary = '----studio-test-boundary'
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="conversationId"\r\n\r\n${conversationId}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pixel.png"\r\nContent-Type: image/png\r\n\r\n`),
    PNG_1X1,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/attachments',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'idempotency-key': `upload-${Math.random().toString(36).slice(2)}`,
    },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.attachment as { id: string; state: string; mime: string }
}

async function waitReceipt(app: any, conversationId: string, clientId: string) {
  const deadline = Date.now() + 10_000
  let last = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    last = response.body
    if (response.statusCode === 200) {
      const generation = response.json().data.generation
      if (generation && ['completed', 'stopped', 'failed'].includes(generation.state)) {
        return response.json().data
      }
    }
    await delay(25)
  }
  assert.fail(`Timed out waiting for generation: ${last}`)
}

test('Studio reasoning effort is frozen per turn and rejected when unsupported', async context => {
  const root = makeTempDir('relay-studio-reasoning-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const conversationId = await createStudioConversation(app)

  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': 'reasoning-1' },
    payload: {
      expectedConversationRevision: 0,
      input: {
        clientId: 'reason-1',
        body: 'Explain the retry path',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        reasoningEffort: 'medium',
        route: 'reply',
        projectIds: [],
      },
    },
  })
  assert.equal(response.statusCode, 202, response.body)
  const receipt = response.json().data.receipt
  assert.equal(receipt.reasoningEffort, 'medium')
  await waitReceipt(app, conversationId, 'reason-1')

  const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
  const item = detail.json().data.items.find((entry: any) => entry.sourceType === 'studio_user')
  assert.equal(item.payload.intent, 'ask')
  const turn = instance.services.db
    .prepare('SELECT target_snapshot_json FROM studio_turns WHERE cid = ? AND client_id = ?')
    .get(conversationId, 'reason-1') as { target_snapshot_json: string }
  const snapshot = JSON.parse(turn.target_snapshot_json)
  assert.equal(snapshot.reasoningEffort, 'medium')
  assert.equal(snapshot.modelId, 'mdl-chat')

  const bad = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': 'reasoning-bad' },
    payload: {
      expectedConversationRevision: 1,
      input: {
        clientId: 'reason-2',
        body: 'Explain more',
        target: { kind: 'team', id: 'matrix', version: 1 },
        reasoningEffort: 'high',
        route: 'reply',
        projectIds: [],
      },
    },
  })
  assert.equal(bad.statusCode, 422, bad.body)
  assert.equal(bad.json().error.code, 'CAPABILITY_UNSUPPORTED')
})

test('Studio image input supports pure-image vision models and rejects text-only models', async context => {
  const root = makeTempDir('relay-studio-vision-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const conversationId = await createStudioConversation(app)
  const attachment = await uploadPng(app, conversationId)
  assert.equal(attachment.state, 'ready')
  assert.equal(attachment.mime, 'image/png')

  const textOnly = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': 'image-text-model' },
    payload: {
      expectedConversationRevision: 0,
      input: {
        clientId: 'image-1',
        body: 'Describe this image',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        projectIds: [],
        attachmentIds: [attachment.id],
      },
    },
  })
  assert.equal(textOnly.statusCode, 422, textOnly.body)
  assert.equal(textOnly.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const pureImage = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': 'image-vision-model' },
    payload: {
      expectedConversationRevision: 0,
      input: {
        clientId: 'image-2',
        body: '',
        target: { kind: 'model', id: 'mdl-vision', version: 1 },
        route: 'reply',
        projectIds: [],
        attachmentIds: [attachment.id],
      },
    },
  })
  assert.equal(pureImage.statusCode, 202, pureImage.body)
  const receipt = pureImage.json().data.receipt
  assert.equal(receipt.modelId, 'mdl-vision')
  const completed = await waitReceipt(app, conversationId, 'image-2')
  assert.equal(completed.generation.state, 'completed')

  const attachmentRow = instance.services.db
    .prepare('SELECT state, item_id FROM attachments WHERE id = ?')
    .get(attachment.id) as { state: string; item_id: string | null }
  assert.equal(attachmentRow.state, 'attached')
  assert.equal(attachmentRow.item_id, receipt.userItemId)
})

test('OpenAI-compatible ReplyAdapter maps SSE deltas and usage without exposing credentials', async context => {
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.headers.authorization, 'Bearer test-key')
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n')
    response.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n')
    response.write(
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
    )
    response.write('data: [DONE]\n\n')
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'test-key',
    remoteModel: 'fixture-chat',
  })
  const chunks: string[] = []
  const result = await adapter.generate(
    {
      generationId: 'GEN-1',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      targetName: 'Test',
      model: { id: 'mdl-chat', version: 1, contextWindow: 131072 },
      body: 'Say hello',
      history: [],
    },
    new AbortController().signal,
    (text) => {
      chunks.push(text)
    },
  )
  assert.deepEqual(chunks, ['Hel', 'lo'])
  assert.equal(result.text, 'Hello')
  assert.equal(result.usage.source, 'provider')
  assert.equal(result.usage.inputTokens, 12)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.cachedInputTokens, 4)
  assert.equal(result.usage.contextWindow, 131072)
  assert.ok((result.usage.generationMs ?? 0) > 0)
})
