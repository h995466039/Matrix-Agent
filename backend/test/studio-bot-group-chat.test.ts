import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

async function write(
  app: TestApp,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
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

async function createBot(app: TestApp, payload: Record<string, unknown>): Promise<any> {
  const response = await write(app, 'POST', '/api/v1/studio/profiles', {
    kind: 'bot',
    modelId: 'mdl-chat',
    template: 'blank',
    tools: ['files'],
    enabled: true,
    ...payload,
  })
  return dataOf(response).item
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    const value = await fn()
    last = value
    if (value) return value as T
    await delay(35)
  }
  assert.fail(`Timed out waiting for condition; last=${JSON.stringify(last)}`)
}

function writeSse(response: http.ServerResponse, text: string): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  response.write(
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\n`,
  )
  response.write('data: [DONE]\n\n')
  response.end()
}

test('Bot group rooms validate distinct members, persist rooms, and expose summaries', async context => {
  const root = makeTempDir('relay-studio-group-crud-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const alpha = await createBot(app, { name: 'Alpha', bio: 'Alpha bot', instructions: 'ALPHA_ROLE' })
  const beta = await createBot(app, { name: 'Beta', bio: 'Beta bot', instructions: 'BETA_ROLE' })
  const gamma = await createBot(app, { name: 'Gamma', bio: 'Gamma bot' })

  const created = dataOf(
    await write(app, 'POST', '/api/v1/studio/groups', {
      name: '发布协作群',
      memberIds: [alpha.id, beta.id],
    }),
  ).item
  assert.equal(created.name, '发布协作群')
  assert.equal(created.version, 1)
  assert.deepEqual(
    created.members.map((member: any) => member.name),
    ['Alpha', 'Beta'],
  )
  assert.ok(created.members.every((member: any) => member.enabled && member.target?.kind === 'bot'))

  const groupId = created.conversationId as string
  const listed = dataOf(await read(app, '/api/v1/studio/groups')).items
  assert.ok(listed.some((item: any) => item.conversationId === groupId))

  const conversations = dataOf(await read(app, '/api/v1/conversations?limit=20')).items
  const summary = conversations.find((item: any) => item.conversation.id === groupId)
  assert.ok(summary, 'empty group room appears in conversation list')
  assert.equal(summary.studio.group.name, '发布协作群')
  assert.deepEqual(summary.studio.group.memberNames, ['Alpha', 'Beta'])

  // Orca requires distinct Bot names inside one group room.
  services.db.prepare('UPDATE studio_profiles SET name = ? WHERE id = ?').run('Alpha', gamma.id)
  const duplicate = await write(app, 'POST', '/api/v1/studio/groups', {
    name: '重名群',
    memberIds: [alpha.id, gamma.id],
  })
  assert.equal(duplicate.statusCode, 422, duplicate.body)
  assert.equal(duplicate.json().error.code, 'VALIDATION_ERROR')
  assert.equal(duplicate.json().error.details.reason, 'GROUP_NAME_CONFLICT')

  const notBot = await write(app, 'POST', '/api/v1/studio/groups', {
    memberIds: ['ag-qh'],
  })
  assert.equal(notBot.statusCode, 422, notBot.body)
  assert.equal(notBot.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const patched = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/groups/${groupId}`, {
      expectedVersion: 1,
      name: '发布协作群 2',
      memberIds: [alpha.id, beta.id],
    }),
  ).item
  assert.equal(patched.version, 2)
  assert.equal(patched.name, '发布协作群 2')

  const stale = await write(app, 'PATCH', `/api/v1/studio/groups/${groupId}`, {
    expectedVersion: 1,
    name: '过期',
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  const removed = dataOf(
    await write(app, 'DELETE', `/api/v1/studio/groups/${groupId}`, { expectedVersion: 2 }),
  )
  assert.equal(removed.removed, true)
  const missing = await read(app, `/api/v1/studio/groups/${groupId}`)
  assert.equal(missing.statusCode, 404, missing.body)
})

test('Bot group message routes direct mentions sequentially and keeps one user post', async context => {
  const root = makeTempDir('relay-studio-group-mentions-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  const alpha = await createBot(app, { name: 'Alpha', bio: 'Alpha bot', instructions: 'ALPHA_ROLE' })
  const beta = await createBot(app, { name: 'Beta', bio: 'Beta bot', instructions: 'BETA_ROLE' })
  const room = dataOf(
    await write(app, 'POST', '/api/v1/studio/groups', {
      memberIds: [alpha.id, beta.id],
    }),
  ).item
  const roomId = room.conversationId as string

  const first = await write(app, 'POST', `/api/v1/studio/conversations/${roomId}/inputs`, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'group-first',
      body: '@Beta 请检查支付回调',
      target: { kind: 'bot', id: alpha.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.equal(first.statusCode, 202, first.body)
  const firstReceipt = first.json().data.receipt
  assert.equal(firstReceipt.target.id, beta.id, 'mentioned Bot receives the post even if picker target differs')
  assert.deepEqual(firstReceipt.group, { roomId, memberIds: [beta.id] })

  const firstDone = await waitFor(async () => {
    const projection = dataOf(await read(app, `/api/v1/conversations/${roomId}`))
    const reply = projection.items.find(
      (item: any) => item.sourceType === 'studio_reply' && item.sourceId === firstReceipt.generationId,
    )
    return reply?.payload?.state === 'completed' ? projection : null
  })
  assert.ok(firstDone.studio.group)

  const second = await write(app, 'POST', `/api/v1/studio/conversations/${roomId}/inputs`, {
    expectedConversationRevision: firstReceipt.conversationRevision,
    input: {
      clientId: 'group-second',
      body: '@Alpha @Beta 一起评估风险',
      target: { kind: 'bot', id: alpha.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.equal(second.statusCode, 202, second.body)
  const secondReceipt = second.json().data.receipt
  assert.equal(secondReceipt.target.id, alpha.id)
  assert.deepEqual(secondReceipt.group.memberIds, [alpha.id, beta.id])

  const multiDone = await waitFor(async () => {
    const projection = dataOf(await read(app, `/api/v1/conversations/${roomId}`))
    const replies = projection.items.filter(
      (item: any) => item.sourceType === 'studio_reply' && item.payload?.state === 'completed',
    )
    const userItems = projection.items.filter(
      (item: any) => item.sourceType === 'studio_user',
    )
    return replies.length >= 3 && userItems.length === 2 ? projection : null
  })
  const replies = multiDone.items.filter(
    (item: any) => item.sourceType === 'studio_reply' && item.payload?.state === 'completed',
  )
  assert.deepEqual(
    replies.slice(-2).map((item: any) => item.authorRef),
    [`target:bot:${alpha.id}`, `target:bot:${beta.id}`],
  )
  assert.equal(
    multiDone.items.some((item: any) => item.payload?.hidden === true),
    true,
    'sequenced follow-up uses a hidden group trigger item',
  )
})

test('Bot replies hand off to another group member through @mentions', async context => {
  const root = makeTempDir('relay-studio-group-handoff-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  let replyCount = 0
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      replyCount += 1
      if (replyCount === 1) writeSse(response, '初步分析完成，交给 @Beta 继续验证。')
      else writeSse(response, 'Beta 已完成验证，没有发现阻塞问题。')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  context.after(
    () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const provider = dataOf(
    await write(app, 'POST', '/api/v1/studio/providers', {
      name: 'Group Handoff Provider',
      protocol: 'openai-compatible',
      endpoint: `http://127.0.0.1:${address.port}/v1`,
    }),
  ).item
  const model = dataOf(
    await write(app, 'POST', '/api/v1/studio/models', {
      providerId: provider.id,
      code: 'group-handoff',
      name: 'Group Handoff Model',
      contextWindow: 8192,
      vision: false,
      reasoning: false,
    }),
  ).item

  const alpha = await createBot(app, {
    name: 'Alpha',
    bio: 'Alpha bot',
    instructions: 'ALPHA_HANDOFF_ROLE',
    modelId: model.id,
  })
  const beta = await createBot(app, {
    name: 'Beta',
    bio: 'Beta bot',
    instructions: 'BETA_HANDOFF_ROLE',
    modelId: model.id,
  })
  const room = dataOf(
    await write(app, 'POST', '/api/v1/studio/groups', {
      memberIds: [alpha.id, beta.id],
    }),
  ).item
  const roomId = room.conversationId as string

  const submitted = await write(app, 'POST', `/api/v1/studio/conversations/${roomId}/inputs`, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'group-handoff-1',
      body: '@Alpha 先做初步分析',
      target: { kind: 'bot', id: alpha.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  assert.equal(submitted.statusCode, 202, submitted.body)

  const done = await waitFor(async () => {
    const projection = dataOf(await read(app, `/api/v1/conversations/${roomId}`))
    const replies = projection.items.filter(
      (item: any) => item.sourceType === 'studio_reply' && item.payload?.state === 'completed',
    )
    return replies.length >= 2 && !projection.studio.activeGeneration ? projection : null
  })
  const replies = done.items.filter(
    (item: any) => item.sourceType === 'studio_reply' && item.payload?.state === 'completed',
  )
  assert.equal(replies.length, 2, 'one handoff hop only; Beta reply does not mention another member')
  assert.equal(replies[0].authorRef, `target:bot:${alpha.id}`)
  assert.equal(replies[1].authorRef, `target:bot:${beta.id}`)
  assert.match(replies[1].body, /Beta 已完成验证/)
  assert.equal(replyCount, 2)
})
