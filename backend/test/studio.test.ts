import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RelayDatabase } from '../src/db.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const MODEL_TARGET = { kind: 'model', id: 'mdl-chat', version: 1 } as const
const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const

function idempotencyKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function replyInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: 'studio-client',
    body: '你好',
    target: { ...MODEL_TARGET },
    route: 'reply',
    projectIds: [],
    ...overrides,
  }
}

async function postStudioConversation(
  app: TestApp,
  payload: Record<string, unknown>,
  key: string,
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key },
    payload,
  })
}

async function createStudioConversation(
  app: TestApp,
  payload: Record<string, unknown>,
  key = idempotencyKey('studio-create'),
) {
  const response = await postStudioConversation(app, payload, key)
  assert.equal(response.statusCode, 201, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

async function submitStudioInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  key = idempotencyKey('studio-input'),
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key },
    payload,
  })
}

async function getStudioReceipt(app: TestApp, conversationId: string, clientId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
  })
}

async function waitForReceiptState(
  app: TestApp,
  conversationId: string,
  clientId: string,
  expectedStates: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let latestBody = ''
  while (Date.now() < deadline) {
    const response = await getStudioReceipt(app, conversationId, clientId)
    latestBody = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data.generation && expectedStates.includes(data.generation.state)) {
        return data
      }
    }
    await delay(25)
  }
  assert.fail(
    `Timed out waiting for generation of ${clientId} to enter [${expectedStates.join(', ')}]; latest=${latestBody}`,
  )
}

async function getConversationProjection(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

test('schema v31: user_version is 31 and Studio tables exist', () => {
  const db = new RelayDatabase(':memory:')
  try {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), 31)
    for (const table of [
      'studio_conversations',
      'studio_targets',
      'studio_models',
      'studio_turns',
      'studio_turn_projects',
      'studio_generations',
      'studio_requests',
      'studio_plan_scopes',
      'studio_step_retries',
      'studio_evidence',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
        `${table} exists`,
      )
    }
    assert.ok(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_studio_generations_active_cid'")
        .get(),
      'active-generation unique index exists',
    )
    for (const column of ['cid', 'protocol', 'created_at', 'upgraded_at']) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('studio_conversations') WHERE name = ?").get(column),
        `studio_conversations.${column}`,
      )
    }
  } finally {
    db.close()
  }
})

test('GET /api/v1/studio/capabilities reports protocol 1, reply feature, limits and catalogRevision', async context => {
  const root = makeTempDir('relay-studio-capabilities-')
  const instance = await createTestApp(root)
  context.after(instance.close)

  const response = await instance.app.inject({
    method: 'GET',
    url: '/api/v1/studio/capabilities',
  })
  assert.equal(response.statusCode, 200, response.body)
  const envelope = response.json()
  assert.equal(envelope.ok, true, response.body)
  const data = envelope.data
  assert.equal(data.protocol, 1)
  assert.equal(data.features.reply, true)
  assert.equal(data.features.task, true)
  assert.equal(data.features.attachProjects, true)
  assert.equal(data.features.stop, true)
  assert.equal(data.features.regenerate, true)
  assert.equal(data.features.catalogWrite, true)
  assert.equal(data.features.directEngine, true)
  assert.equal(data.features.turnReasoning, true)
  assert.equal(data.features.visionInput, true)
  assert.equal(data.features.git, true, 'real read-only Git tools remain enabled')
  assert.equal(data.features.fork, true, 'fork now creates real independent worktrees per member')
  assert.equal(data.features.mcpClient, true, 'real controlled MCP client execution is enabled')
  assert.equal(data.features.terminal, true, 'real local terminal executor is enabled')
  assert.equal(data.features.ssh, true, 'real SSH host/session/forward routes are enabled')
  assert.equal(data.features.browser, true, 'real isolated browser executor is enabled')
  assert.deepEqual(data.limits, { projects: 20, body: 40_000, refs: 50, attachments: 20 })
  assert.equal(typeof data.catalogRevision, 'number')
  assert.ok(data.catalogRevision >= 1)
})

test('GET /api/v1/studio/targets returns seeded targets, supports kind/q filters and validates conversationId', async context => {
  const root = makeTempDir('relay-studio-targets-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  const all = await app.inject({ method: 'GET', url: '/api/v1/studio/targets' })
  assert.equal(all.statusCode, 200, all.body)
  const allData = all.json().data
  assert.equal(typeof allData.catalogRevision, 'number')
  assert.ok(allData.catalogRevision >= 1)
  assert.equal(allData.nextCursor, null)
  assert.ok(Array.isArray(allData.items))

  const byKey = new Map<string, any>(
    allData.items.map((item: any) => [`${item.kind}:${item.id}`, item]),
  )
  const model = byKey.get('model:mdl-chat')
  const agent = byKey.get('agent:ag-qh')
  const bot = byKey.get('bot:bot-release')
  const team = byKey.get('team:matrix')
  assert.ok(model, 'model target mdl-chat is seeded')
  assert.ok(agent, 'agent target ag-qh is seeded')
  assert.ok(bot, 'bot target bot-release is seeded')
  assert.ok(team, 'team target matrix is seeded')

  assert.equal(model.version, 1)
  assert.equal(model.name, '通用对话')
  assert.deepEqual(model.routes, ['reply'])
  assert.equal(model.defaultModelId, 'mdl-chat')
  assert.ok(model.models.some((entry: any) => entry.id === 'mdl-chat' && entry.version === 1))

  assert.equal(agent.version, 1)
  assert.equal(agent.name, '青禾')
  assert.deepEqual(agent.routes, ['reply', 'task'])
  assert.equal(agent.harness, 'DSH')
  assert.equal(agent.defaultModelId, 'mdl-chat')

  assert.equal(bot.version, 1)
  assert.deepEqual(bot.routes, ['reply'])

  assert.equal(team.version, 1)
  assert.deepEqual(team.routes, ['reply', 'task'])
  assert.deepEqual(team.models, [])

  for (const target of [model, agent, bot, team]) {
    assert.equal(typeof target.bio, 'string')
    assert.ok(target.reason === null || typeof target.reason === 'string')
    assert.ok(Array.isArray(target.bindings))
  }

  const agents = await app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=agent' })
  assert.equal(agents.statusCode, 200, agents.body)
  const agentItems = agents.json().data.items
  assert.equal(agentItems.length, 1)
  assert.equal(agentItems[0].id, 'ag-qh')
  assert.equal(agentItems[0].kind, 'agent')

  const teams = await app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=team' })
  assert.equal(teams.statusCode, 200, teams.body)
  assert.deepEqual(teams.json().data.items.map((item: any) => item.id), ['matrix'])

  const bots = await app.inject({ method: 'GET', url: '/api/v1/studio/targets?kind=bot' })
  assert.equal(bots.statusCode, 200, bots.body)
  assert.deepEqual(bots.json().data.items.map((item: any) => item.id), ['bot-release'])

  const qName = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/targets?q=${encodeURIComponent('发布')}`,
  })
  assert.equal(qName.statusCode, 200, qName.body)
  const qNameIds = qName.json().data.items.map((item: any) => item.id)
  assert.ok(qNameIds.includes('bot-release'))
  assert.ok(!qNameIds.includes('mdl-chat'))

  const qId = await app.inject({ method: 'GET', url: '/api/v1/studio/targets?q=MDL-CHAT' })
  assert.equal(qId.statusCode, 200, qId.body)
  assert.deepEqual(qId.json().data.items.map((item: any) => item.id), ['mdl-chat'])

  const combined = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/targets?kind=model&q=chat',
  })
  assert.equal(combined.statusCode, 200, combined.body)
  assert.deepEqual(combined.json().data.items.map((item: any) => item.id), ['mdl-chat'])

  // Opaque pagination cursor walks the whole catalog without duplicates.
  const total = allData.items.length
  assert.ok(total >= 7, `seeded catalog includes both direct engine targets: ${total}`)
  const piTarget = byKey.get('engine:eng-pi')
  const dshTarget = byKey.get('engine:eng-dsh')
  assert.ok(piTarget, 'engine target eng-pi is seeded')
  assert.ok(dshTarget, 'engine target eng-dsh is seeded')
  assert.equal(piTarget.harness, 'PI')
  assert.equal(dshTarget.harness, 'DSH')
  assert.deepEqual(piTarget.routes, ['reply', 'task'])
  assert.deepEqual(dshTarget.routes, ['reply', 'task'])

  const pagedKeys: string[] = []
  let cursor: string | null = null
  let pageIndex = 0
  do {
    const url = cursor
      ? `/api/v1/studio/targets?limit=2&cursor=${cursor}`
      : '/api/v1/studio/targets?limit=2'
    const page = await app.inject({ method: 'GET', url })
    assert.equal(page.statusCode, 200, page.body)
    const pageData = page.json().data
    if (pageIndex === 0) assert.equal(pageData.nextCursor, '2')
    if (pageIndex === 1) assert.equal(pageData.nextCursor, '4')
    assert.ok(pageData.items.length <= 2)
    pagedKeys.push(...pageData.items.map((item: any) => `${item.kind}:${item.id}`))
    cursor = pageData.nextCursor
    pageIndex += 1
    assert.ok(pageIndex < 10, 'pagination must terminate')
  } while (cursor)
  assert.equal(pagedKeys.length, total)
  assert.equal(new Set(pagedKeys).size, total)

  const missingConversation = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/targets?conversationId=CNV-DOES-NOT-EXIST',
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)
  assert.equal(missingConversation.json().error.code, 'RESOURCE_NOT_FOUND')

  const invalidKind = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/targets?kind=unknown',
  })
  assert.equal(invalidKind.statusCode, 400, invalidKind.body)
  assert.equal(invalidKind.json().error.code, 'VALIDATION_ERROR')

  const unknownQuery = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/targets?unexpected=1',
  })
  assert.equal(unknownQuery.statusCode, 400, unknownQuery.body)
  assert.equal(unknownQuery.json().error.code, 'VALIDATION_ERROR')

  const created = await createStudioConversation(app, {}, 'targets-conversation-key')
  const withConversation = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/targets?conversationId=${encodeURIComponent(created.conversation.id)}`,
  })
  assert.equal(withConversation.statusCode, 200, withConversation.body)
  assert.equal(withConversation.json().data.items.length, total)
  assert.ok(
    withConversation
      .json()
      .data.items.every((item: any) => Array.isArray(item.bindings) && item.bindings.length === 0),
  )
})

test('POST /api/v1/studio/conversations without input creates revision 0 solo conversation and requires Idempotency-Key', async context => {
  const root = makeTempDir('relay-studio-create-empty-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  const missingKey = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    payload: {},
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const invalidKey = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': 'invalid key with spaces' },
    payload: {},
  })
  assert.equal(invalidKey.statusCode, 400, invalidKey.body)
  assert.equal(invalidKey.json().error.code, 'VALIDATION_ERROR')

  const createdResponse = await postStudioConversation(app, {}, 'create-empty-key')
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data
  assert.equal(created.conversation.kind, 'solo')
  assert.equal(created.conversation.primaryProjectId, null)
  assert.equal(created.conversation.activeMissionId, null)
  assert.equal(created.conversation.spaceId, null)
  assert.equal(created.conversation.state, 'active')
  assert.equal(created.conversation.revision, 0)
  assert.equal(typeof created.conversation.id, 'string')
  assert.ok(created.conversation.id)
  assert.deepEqual(created.members, [])
  assert.equal(created.receipt, null)

  const unknownProject = await postStudioConversation(
    app,
    { projectIds: ['PRJ-any'] },
    'create-projects-unknown-key',
  )
  assert.equal(unknownProject.statusCode, 404, unknownProject.body)
  assert.equal(unknownProject.json().error.code, 'RESOURCE_NOT_FOUND')

  const disabledSpace = await postStudioConversation(
    app,
    { space: { id: 'SPC-any', version: 1 } },
    'create-space-disabled-key',
  )
  assert.equal(disabledSpace.statusCode, 422, disabledSpace.body)
  assert.equal(disabledSpace.json().error.code, 'STUDIO_FEATURE_DISABLED')
  assert.equal(disabledSpace.json().error.details.feature, 'spaceBinding')
})

test('Studio first reply input yields receipt, completed generation, projection, list summary, items and persisted item.updated events', async context => {
  const root = makeTempDir('relay-studio-first-reply-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const clientId = 'client-first-001'
  const body = '请解释幂等回调。'
  const createResponse = await postStudioConversation(
    app,
    {
      input: {
        clientId,
        body,
        target: { ...MODEL_TARGET },
        route: 'reply',
        projectIds: [],
      },
    },
    'create-first-reply-key',
  )
  assert.equal(createResponse.statusCode, 201, createResponse.body)
  const created = createResponse.json().data
  const conversationId = created.conversation.id as string
  assert.equal(created.conversation.revision, 1, createResponse.body)
  assert.equal(created.conversation.kind, 'solo')
  assert.equal(created.conversation.primaryProjectId, null)
  assert.equal(created.conversation.activeMissionId, null)
  assert.deepEqual(created.members, [])

  const receipt = created.receipt
  assert.ok(receipt, createResponse.body)
  assert.equal(receipt.conversationId, conversationId)
  assert.equal(receipt.conversationRevision, 1)
  assert.equal(receipt.clientId, clientId)
  assert.ok(receipt.turnId)
  assert.ok(receipt.generationId)
  assert.ok(receipt.userItemId)
  assert.equal(receipt.userSeq, 1)
  assert.deepEqual(receipt.target, { kind: 'model', id: 'mdl-chat', version: 1 })
  assert.deepEqual(receipt.projectIds, [])
  assert.equal(receipt.modelId, 'mdl-chat')
  assert.equal(receipt.modelVersion, 1)
  assert.equal(receipt.route, 'reply')
  assert.equal(receipt.intent, 'ask')
  assert.equal(receipt.state, 'queued')
  assert.equal(receipt.effectiveTiming, 'immediate')
  assert.equal(typeof receipt.acceptedAt, 'string')

  const missingReceipt = await getStudioReceipt(app, conversationId, 'client-does-not-exist')
  assert.equal(missingReceipt.statusCode, 404, missingReceipt.body)
  assert.equal(missingReceipt.json().error.code, 'RESOURCE_NOT_FOUND')

  const receiptData = await waitForReceiptState(app, conversationId, clientId, ['completed'])
  assert.equal(receiptData.receipt.turnId, receipt.turnId)
  assert.equal(receiptData.receipt.generationId, receipt.generationId)
  assert.equal(receiptData.receipt.state, 'queued')
  assert.equal(receiptData.input, null)
  const generation = receiptData.generation
  assert.equal(generation.id, receipt.generationId)
  assert.equal(generation.turnId, receipt.turnId)
  assert.equal(generation.retryOf, null)
  assert.equal(generation.state, 'completed')
  assert.ok(generation.itemId)
  assert.ok(generation.revision >= 1)
  assert.ok(generation.startedAt)
  assert.ok(generation.endedAt)
  assert.equal(generation.error, null)
  assert.equal(generation.usage.source, 'estimate')
  assert.ok(generation.usage.outputTokens > 0)

  const projection = await getConversationProjection(app, conversationId)
  assert.equal(projection.conversation.revision, 1)
  assert.equal(projection.phase, 'direct-answer')
  assert.equal(projection.phaseLabel, '直接对话')
  assert.equal(projection.phaseLabelEn, 'Direct answer')
  const studio = projection.studio
  assert.ok(studio, 'projection includes studio block')
  assert.equal(studio.protocol, 1)
  assert.equal(studio.latestTurnId, receipt.turnId)
  assert.equal(studio.activeGeneration, null)
  assert.ok(studio.latestGeneration)
  assert.equal(studio.latestGeneration.id, generation.id)
  assert.equal(studio.latestGeneration.state, 'completed')
  assert.equal(studio.canReply, true)
  assert.equal(studio.canTask, false)
  assert.equal(studio.canAttachProjects, true)
  assert.deepEqual(studio.permissions, [])
  assert.equal(studio.canRegenerate, true)
  assert.equal(studio.canStopGeneration, false)
  assert.deepEqual(studio.pendingReasons, [])
  assert.deepEqual(studio.permissions, [])
  assert.equal(studio.planScope, null)

  const timeline = projection.items as any[]
  const userItem = timeline.find((item) => item.id === receipt.userItemId)
  const replyItem = timeline.find((item) => item.id === generation.itemId)
  assert.ok(userItem, 'studio_user item exists in projection timeline')
  assert.equal(userItem.sourceType, 'studio_user')
  assert.equal(userItem.body, body)
  assert.equal(userItem.authorRef, 'user:local')
  assert.equal(userItem.payload.turnId, receipt.turnId)
  assert.equal(userItem.payload.clientId, clientId)
  assert.equal(userItem.payload.route, 'reply')
  assert.equal(userItem.payload.intent, 'ask')
  assert.deepEqual(userItem.payload.target, { kind: 'model', id: 'mdl-chat', version: 1 })
  assert.equal(userItem.payload.targetName, '通用对话')
  assert.equal(userItem.payload.modelId, 'mdl-chat')

  assert.ok(replyItem, 'studio_reply item exists in projection timeline')
  assert.equal(replyItem.sourceType, 'studio_reply')
  assert.equal(replyItem.sourceId, generation.id)
  assert.equal(replyItem.authorRef, 'target:model:mdl-chat')
  assert.equal(replyItem.body, `通用对话 的回复：${body}`)
  assert.equal(replyItem.payload.turnId, receipt.turnId)
  assert.equal(replyItem.payload.generationId, generation.id)
  assert.equal(replyItem.payload.targetName, '通用对话')
  assert.equal(replyItem.payload.modelId, 'mdl-chat')
  assert.equal(replyItem.payload.state, 'completed')

  const listResponse = await app.inject({ method: 'GET', url: '/api/v1/conversations' })
  assert.equal(listResponse.statusCode, 200, listResponse.body)
  const listData = listResponse.json().data
  const listed = listData.items.find((item: any) => item.conversation.id === conversationId)
  assert.ok(listed, 'Studio conversation appears in GET /api/v1/conversations')
  assert.equal(listed.conversation.revision, 1)
  assert.ok(listed.studio, 'list item includes studio summary')
  assert.equal(listed.studio.lastTargetName, '通用对话')
  assert.deepEqual(listed.studio.projectCodes, [])
  assert.equal(listed.studio.activeGenerationId, null)
  assert.deepEqual(listed.studio.pendingReasons, [])

  const itemsResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}/items?after=0`,
  })
  assert.equal(itemsResponse.statusCode, 200, itemsResponse.body)
  const itemsData = itemsResponse.json().data
  assert.equal(itemsData.conversationId, conversationId)
  assert.equal(itemsData.items.length, 2)
  assert.equal(itemsData.highWater, 2)
  assert.equal(itemsData.hasMore, false)
  assert.deepEqual(
    itemsData.items.map((item: any) => item.sourceType),
    ['studio_user', 'studio_reply'],
  )
  assert.equal(itemsData.items[0].id, receipt.userItemId)
  assert.equal(itemsData.items[0].body, body)
  assert.equal(itemsData.items[1].id, generation.itemId)
  assert.equal(itemsData.items[1].body, `通用对话 的回复：${body}`)

  const afterUser = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}/items?after=1`,
  })
  assert.equal(afterUser.statusCode, 200, afterUser.body)
  assert.deepEqual(
    afterUser.json().data.items.map((item: any) => item.id),
    [generation.itemId],
  )

  const itemDetail = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/items/${generation.itemId}`,
  })
  assert.equal(itemDetail.statusCode, 200, itemDetail.body)
  assert.equal(itemDetail.json().data.item.id, generation.itemId)
  assert.equal(itemDetail.json().data.item.payload.state, 'completed')

  const persisted = services.db
    .prepare('SELECT event_type, payload_json FROM sse_events WHERE conversation_id = ? ORDER BY seq ASC')
    .all(conversationId) as Array<{ event_type: string; payload_json: string }>
  assert.ok(persisted.length >= 4, `persisted sse events: ${persisted.length}`)
  assert.ok(persisted.some((row) => row.event_type === 'conversation.updated'))
  const itemUpdated = persisted.filter((row) => row.event_type === 'item.updated')
  assert.ok(itemUpdated.length >= 4, `persisted item.updated events: ${itemUpdated.length}`)
  const parsedItemEvents = itemUpdated.map(
    (row) => JSON.parse(row.payload_json) as { conversationId: string; item: any },
  )
  assert.ok(parsedItemEvents.every((event) => event.conversationId === conversationId))
  assert.ok(
    parsedItemEvents.some(
      (event) => event.item.id === receipt.userItemId && event.item.sourceType === 'studio_user',
    ),
  )
  assert.ok(
    parsedItemEvents.some(
      (event) =>
        event.item.id === generation.itemId &&
        event.item.payload.state === 'completed' &&
        event.item.body === `通用对话 的回复：${body}`,
    ),
  )
  assert.ok(
    parsedItemEvents.every(
      (event) => event.item.id === receipt.userItemId || event.item.id === generation.itemId,
    ),
  )
})

test('Studio create Idempotency-Key replays the original response and rejects reuse with a different body', async context => {
  const root = makeTempDir('relay-studio-idempotency-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const key = 'studio-idem-key-001'
  const payload = {
    title: '幂等会话',
    input: {
      clientId: 'idem-client-001',
      body: '幂等问题',
      target: { ...MODEL_TARGET },
      route: 'reply',
      projectIds: [],
    },
  }

  const first = await postStudioConversation(app, payload, key)
  assert.equal(first.statusCode, 201, first.body)
  const firstData = first.json().data
  assert.ok(firstData.receipt)
  assert.ok(firstData.receipt.turnId)
  assert.ok(firstData.receipt.generationId)

  const replay = await postStudioConversation(app, payload, key)
  assert.equal(replay.statusCode, 201, replay.body)
  const replayData = replay.json().data
  assert.equal(replayData.conversation.id, firstData.conversation.id)
  assert.equal(replayData.receipt.turnId, firstData.receipt.turnId)
  assert.equal(replayData.receipt.generationId, firstData.receipt.generationId)
  assert.equal(replayData.receipt.userItemId, firstData.receipt.userItemId)
  assert.deepEqual(replayData, firstData)

  const conversationCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM work_conversations')
    .get() as { count: number }
  assert.equal(Number(conversationCount.count), 1)
  const turnCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_turns')
    .get() as { count: number }
  assert.equal(Number(turnCount.count), 1)
  const generationCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_generations')
    .get() as { count: number }
  assert.equal(Number(generationCount.count), 1)
  const requestCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_requests WHERE key = ?')
    .get(key) as { count: number }
  assert.equal(Number(requestCount.count), 1)

  const conflict = await postStudioConversation(
    app,
    { ...payload, title: '不同标题' },
    key,
  )
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const conversationCountAfter = services.db
    .prepare('SELECT COUNT(*) AS count FROM work_conversations')
    .get() as { count: number }
  assert.equal(Number(conversationCountAfter.count), 1)
})

test('Studio inputs enforce revision CAS, clientId replay/conflict and GENERATION_BUSY', async context => {
  const root = makeTempDir('relay-studio-inputs-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const created = await createStudioConversation(app, {}, 'inputs-create-key')
  const conversationId = created.conversation.id as string
  assert.equal(created.conversation.revision, 0)

  const firstInput = replyInput({ clientId: 'inputs-client-1', body: '第一问：你好' })

  const staleRevision = await submitStudioInput(
    app,
    conversationId,
    { expectedConversationRevision: 7, input: firstInput },
    'inputs-stale-rev-key',
  )
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  const staleError = staleRevision.json().error
  assert.equal(staleError.code, 'VERSION_CONFLICT')
  assert.equal(staleError.details.currentRevision, 0)
  assert.equal(staleError.details.expectedRevision, 7)

  const acceptedResponse = await submitStudioInput(
    app,
    conversationId,
    { expectedConversationRevision: 0, input: firstInput },
    'inputs-first-key',
  )
  assert.equal(acceptedResponse.statusCode, 202, acceptedResponse.body)
  const firstReceipt = acceptedResponse.json().data.receipt
  assert.equal(firstReceipt.conversationRevision, 1)
  assert.equal(firstReceipt.state, 'queued')
  assert.equal(firstReceipt.clientId, 'inputs-client-1')
  assert.ok(firstReceipt.turnId)
  assert.ok(firstReceipt.generationId)

  // Same HTTP Idempotency-Key + same body replays the original response before CAS checks.
  const httpReplay = await submitStudioInput(
    app,
    conversationId,
    { expectedConversationRevision: 0, input: firstInput },
    'inputs-first-key',
  )
  assert.equal(httpReplay.statusCode, 202, httpReplay.body)
  assert.equal(httpReplay.json().data.receipt.turnId, firstReceipt.turnId)
  assert.equal(httpReplay.json().data.receipt.generationId, firstReceipt.generationId)

  const httpKeyConflict = await submitStudioInput(
    app,
    conversationId,
    { expectedConversationRevision: 0, input: { ...firstInput, body: '换了正文' } },
    'inputs-first-key',
  )
  assert.equal(httpKeyConflict.statusCode, 409, httpKeyConflict.body)
  assert.equal(httpKeyConflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  await waitForReceiptState(app, conversationId, 'inputs-client-1', ['completed'])
  const afterFirst = await getConversationProjection(app, conversationId)
  assert.equal(afterFirst.conversation.revision, 1)

  // Same clientId + same content returns the original receipt even with a new Idempotency-Key.
  const clientReplay = await submitStudioInput(
    app,
    conversationId,
    { expectedConversationRevision: 1, input: firstInput },
    'inputs-client-replay-key',
  )
  assert.equal(clientReplay.statusCode, 202, clientReplay.body)
  const replayedReceipt = clientReplay.json().data.receipt
  assert.equal(replayedReceipt.turnId, firstReceipt.turnId)
  assert.equal(replayedReceipt.generationId, firstReceipt.generationId)
  assert.equal(replayedReceipt.userItemId, firstReceipt.userItemId)
  assert.equal(replayedReceipt.conversationRevision, 1)

  const clientConflict = await submitStudioInput(
    app,
    conversationId,
    {
      expectedConversationRevision: 1,
      input: { ...firstInput, body: '同一 clientId 的不同内容' },
    },
    'inputs-client-conflict-key',
  )
  assert.equal(clientConflict.statusCode, 409, clientConflict.body)
  assert.equal(clientConflict.json().error.code, 'CLIENT_ID_CONFLICT')

  const turnCount = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_turns WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(turnCount.count), 1)

  const secondResponse = await submitStudioInput(
    app,
    conversationId,
    {
      expectedConversationRevision: 1,
      input: replyInput({ clientId: 'inputs-client-2', body: '第二问：继续' }),
    },
    'inputs-second-key',
  )
  assert.equal(secondResponse.statusCode, 202, secondResponse.body)
  const secondReceipt = secondResponse.json().data.receipt
  assert.equal(secondReceipt.conversationRevision, 2)
  assert.notEqual(secondReceipt.turnId, firstReceipt.turnId)
  assert.notEqual(secondReceipt.generationId, firstReceipt.generationId)
  await waitForReceiptState(app, conversationId, 'inputs-client-2', ['completed'])

  const longBody = `长回复：${'甲'.repeat(2000)}`
  const longResponse = await submitStudioInput(
    app,
    conversationId,
    {
      expectedConversationRevision: 2,
      input: replyInput({ clientId: 'inputs-client-long', body: longBody }),
    },
    'inputs-long-key',
  )
  assert.equal(longResponse.statusCode, 202, longResponse.body)
  const longReceipt = longResponse.json().data.receipt
  assert.equal(longReceipt.conversationRevision, 3)
  assert.equal(longReceipt.state, 'queued')

  const busyResponse = await submitStudioInput(
    app,
    conversationId,
    {
      expectedConversationRevision: 3,
      input: replyInput({ clientId: 'inputs-client-busy', body: '并发插队' }),
    },
    'inputs-busy-key',
  )
  assert.equal(busyResponse.statusCode, 409, busyResponse.body)
  const busyError = busyResponse.json().error
  assert.equal(busyError.code, 'GENERATION_BUSY')
  assert.equal(busyError.details.conversationId, conversationId)
  assert.equal(busyError.details.activeGenerationId, longReceipt.generationId)

  const busyTurn = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_turns WHERE cid = ? AND client_id = ?')
    .get(conversationId, 'inputs-client-busy') as { count: number }
  assert.equal(Number(busyTurn.count), 0)

  const stopResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${longReceipt.generationId}/stop`,
    headers: { 'idempotency-key': 'inputs-stop-long-key' },
    payload: { reason: '测试结束清理' },
  })
  assert.equal(stopResponse.statusCode, 202, stopResponse.body)
  const stopped = await waitForReceiptState(app, conversationId, 'inputs-client-long', ['stopped'])
  assert.equal(stopped.generation.id, longReceipt.generationId)
})

test('Studio conversation can switch targets and keeps historical target snapshots in the timeline', async context => {
  const root = makeTempDir('relay-studio-switch-target-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const firstBody = '先问模型'
  const createResponse = await postStudioConversation(
    app,
    {
      input: {
        clientId: 'switch-client-1',
        body: firstBody,
        target: { ...MODEL_TARGET },
        route: 'reply',
        projectIds: [],
      },
    },
    'switch-create-key',
  )
  assert.equal(createResponse.statusCode, 201, createResponse.body)
  const created = createResponse.json().data
  const conversationId = created.conversation.id as string
  const firstReceipt = created.receipt
  await waitForReceiptState(app, conversationId, 'switch-client-1', ['completed'])

  const secondBody = '再问代理'
  const secondResponse = await submitStudioInput(
    app,
    conversationId,
    {
      expectedConversationRevision: 1,
      input: {
        clientId: 'switch-client-2',
        body: secondBody,
        target: { ...AGENT_TARGET },
        route: 'reply',
        projectIds: [],
      },
    },
    'switch-second-key',
  )
  assert.equal(secondResponse.statusCode, 202, secondResponse.body)
  const secondReceipt = secondResponse.json().data.receipt
  assert.equal(secondReceipt.conversationRevision, 2)
  assert.deepEqual(secondReceipt.target, { kind: 'agent', id: 'ag-qh', version: 1 })
  assert.equal(secondReceipt.modelId, 'mdl-chat')
  assert.equal(secondReceipt.modelVersion, 1)
  assert.equal(secondReceipt.harness, 'DSH')

  const secondData = await waitForReceiptState(app, conversationId, 'switch-client-2', ['completed'])
  const secondGeneration = secondData.generation

  const projection = await getConversationProjection(app, conversationId)
  assert.equal(projection.studio.latestTurnId, secondReceipt.turnId)
  assert.equal(projection.studio.latestGeneration.id, secondGeneration.id)
  assert.equal(projection.studio.latestGeneration.state, 'completed')

  const items = projection.items as any[]
  assert.deepEqual(
    items.map((item) => item.sourceType),
    ['studio_user', 'studio_reply', 'studio_user', 'studio_reply'],
  )
  const userItems = items.filter((item) => item.sourceType === 'studio_user')
  const replyItems = items.filter((item) => item.sourceType === 'studio_reply')
  assert.equal(userItems.length, 2)
  assert.equal(replyItems.length, 2)

  const firstUser = userItems.find((item) => item.payload.turnId === firstReceipt.turnId)
  const secondUser = userItems.find((item) => item.payload.turnId === secondReceipt.turnId)
  assert.ok(firstUser)
  assert.ok(secondUser)
  assert.deepEqual(firstUser.payload.target, { kind: 'model', id: 'mdl-chat', version: 1 })
  assert.equal(firstUser.payload.targetName, '通用对话')
  assert.equal(firstUser.payload.modelId, 'mdl-chat')
  assert.equal(firstUser.body, firstBody)
  assert.deepEqual(secondUser.payload.target, { kind: 'agent', id: 'ag-qh', version: 1 })
  assert.equal(secondUser.payload.targetName, '青禾')
  assert.equal(secondUser.payload.modelId, 'mdl-chat')
  assert.equal(secondUser.body, secondBody)

  const firstReply = replyItems.find((item) => item.sourceId === firstReceipt.generationId)
  const secondReply = replyItems.find((item) => item.sourceId === secondReceipt.generationId)
  assert.ok(firstReply)
  assert.ok(secondReply)
  assert.equal(firstReply.authorRef, 'target:model:mdl-chat')
  assert.equal(firstReply.body, `通用对话 的回复：${firstBody}`)
  assert.equal(firstReply.payload.targetName, '通用对话')
  assert.equal(firstReply.payload.modelId, 'mdl-chat')
  assert.equal(secondReply.authorRef, 'target:agent:ag-qh')
  assert.equal(secondReply.body, `青禾 的回复：${secondBody}`)
  assert.equal(secondReply.payload.targetName, '青禾')
  assert.equal(secondReply.payload.modelId, 'mdl-chat')

  const turns = services.db
    .prepare(
      `SELECT id, target_kind, target_id, target_version, target_snapshot_json
       FROM studio_turns WHERE cid = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(conversationId) as Array<{
    id: string
    target_kind: string
    target_id: string
    target_version: number
    target_snapshot_json: string
  }>
  assert.equal(turns.length, 2)
  const snapshots = turns.map((turn) => JSON.parse(turn.target_snapshot_json) as any)
  assert.equal(snapshots[0].kind, 'model')
  assert.equal(snapshots[0].id, 'mdl-chat')
  assert.equal(snapshots[0].name, '通用对话')
  assert.equal(snapshots[0].modelId, 'mdl-chat')
  assert.equal(snapshots[0].body, firstBody)
  assert.equal(snapshots[1].kind, 'agent')
  assert.equal(snapshots[1].id, 'ag-qh')
  assert.equal(snapshots[1].name, '青禾')
  assert.equal(snapshots[1].harness, 'DSH')
  assert.equal(snapshots[1].modelId, 'mdl-chat')
  assert.equal(snapshots[1].body, secondBody)
})

test('Studio stopGeneration stops a generation and regenerate retries the same turn while preserving the old answer item', async context => {
  const root = makeTempDir('relay-studio-stop-regenerate-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  const clientId = 'stop-client-001'
  const body = `请详细回答：${'长'.repeat(700)}`
  const createResponse = await postStudioConversation(
    app,
    {
      input: {
        clientId,
        body,
        target: { ...MODEL_TARGET },
        route: 'reply',
        projectIds: [],
      },
    },
    'stop-create-key',
  )
  assert.equal(createResponse.statusCode, 201, createResponse.body)
  const created = createResponse.json().data
  const conversationId = created.conversation.id as string
  const receipt = created.receipt
  const originalGenerationId = receipt.generationId as string
  const originalTurnId = receipt.turnId as string
  assert.equal(receipt.conversationRevision, 1)
  assert.equal(receipt.state, 'queued')

  const stopResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${originalGenerationId}/stop`,
    headers: { 'idempotency-key': 'stop-key-001' },
    payload: { reason: '用户停止' },
  })
  assert.equal(stopResponse.statusCode, 202, stopResponse.body)
  const stopData = stopResponse.json().data
  assert.equal(stopData.alreadyTerminal, false, stopResponse.body)
  assert.equal(stopData.generation.id, originalGenerationId)
  assert.ok(
    ['stopping', 'stopped'].includes(stopData.generation.state),
    `unexpected stop state: ${stopResponse.body}`,
  )

  const stoppedReceipt = await waitForReceiptState(app, conversationId, clientId, ['stopped'])
  const stoppedGeneration = stoppedReceipt.generation
  assert.equal(stoppedGeneration.id, originalGenerationId)
  assert.equal(stoppedGeneration.turnId, originalTurnId)
  assert.equal(stoppedGeneration.retryOf, null)
  assert.equal(stoppedGeneration.state, 'stopped')
  assert.ok(stoppedGeneration.endedAt)
  assert.equal(stoppedReceipt.receipt.turnId, originalTurnId)
  assert.equal(stoppedReceipt.receipt.generationId, originalGenerationId)
  const originalItemId = stoppedGeneration.itemId as string
  assert.ok(originalItemId)

  const afterStop = await getConversationProjection(app, conversationId)
  assert.equal(afterStop.conversation.revision, 1)
  assert.equal(afterStop.studio.activeGeneration, null)
  assert.equal(afterStop.studio.latestGeneration.id, originalGenerationId)
  assert.equal(afterStop.studio.latestGeneration.state, 'stopped')
  assert.equal(afterStop.studio.canRegenerate, true)
  assert.equal(afterStop.studio.canStopGeneration, false)

  const regenResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/generations/${originalGenerationId}/regenerate`,
    headers: { 'idempotency-key': 'regen-key-001' },
    payload: {
      expectedConversationRevision: afterStop.conversation.revision,
      generationRevision: stoppedGeneration.revision,
    },
  })
  assert.equal(regenResponse.statusCode, 202, regenResponse.body)
  const regen = regenResponse.json().data
  const newGeneration = regen.generation
  assert.notEqual(newGeneration.id, originalGenerationId)
  assert.equal(newGeneration.turnId, originalTurnId)
  assert.equal(newGeneration.retryOf, originalGenerationId)
  assert.notEqual(newGeneration.itemId, originalItemId)
  assert.equal(newGeneration.state, 'queued')
  assert.equal(newGeneration.revision, 0)
  assert.equal(regen.conversationRevision, 2)

  const regenerated = await waitForReceiptState(app, conversationId, clientId, ['completed'])
  const regeneratedGeneration = regenerated.generation
  assert.equal(regeneratedGeneration.id, newGeneration.id)
  assert.equal(regeneratedGeneration.turnId, originalTurnId)
  assert.equal(regeneratedGeneration.retryOf, originalGenerationId)
  assert.equal(regeneratedGeneration.state, 'completed')
  assert.ok(regeneratedGeneration.endedAt)
  assert.equal(regeneratedGeneration.error, null)
  assert.equal(regeneratedGeneration.usage.source, 'estimate')
  assert.ok(regeneratedGeneration.usage.outputTokens > 0)

  const oldItemResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/items/${originalItemId}`,
  })
  assert.equal(oldItemResponse.statusCode, 200, oldItemResponse.body)
  const oldItem = oldItemResponse.json().data.item
  assert.equal(oldItem.id, originalItemId)
  assert.equal(oldItem.sourceType, 'studio_reply')
  assert.equal(oldItem.payload.generationId, originalGenerationId)
  assert.equal(oldItem.payload.turnId, originalTurnId)
  assert.equal(oldItem.payload.state, 'stopped')

  const newItemResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/items/${newGeneration.itemId}`,
  })
  assert.equal(newItemResponse.statusCode, 200, newItemResponse.body)
  const newItem = newItemResponse.json().data.item
  assert.equal(newItem.id, newGeneration.itemId)
  assert.equal(newItem.sourceType, 'studio_reply')
  assert.equal(newItem.payload.generationId, newGeneration.id)
  assert.equal(newItem.payload.retryOf, originalGenerationId)
  assert.equal(newItem.payload.state, 'completed')
  assert.equal(newItem.body, `通用对话 的回复：${body}`)

  const finalProjection = await getConversationProjection(app, conversationId)
  assert.equal(finalProjection.conversation.revision, 2)
  assert.equal(finalProjection.studio.latestTurnId, originalTurnId)
  assert.equal(finalProjection.studio.latestGeneration.id, newGeneration.id)
  assert.equal(finalProjection.studio.latestGeneration.retryOf, originalGenerationId)
  assert.equal(finalProjection.studio.latestGeneration.state, 'completed')
  assert.equal(finalProjection.studio.activeGeneration, null)
  assert.equal(finalProjection.studio.canRegenerate, true)
  const replyItems = (finalProjection.items as any[]).filter(
    (item) => item.sourceType === 'studio_reply',
  )
  assert.equal(replyItems.length, 2)
  assert.deepEqual(
    replyItems.map((item) => item.id),
    [originalItemId, newGeneration.itemId],
  )
  const userItems = (finalProjection.items as any[]).filter(
    (item) => item.sourceType === 'studio_user',
  )
  assert.equal(userItems.length, 1)
  assert.equal(userItems[0].payload.turnId, originalTurnId)
})

test('Cross-protocol guards reject legacy writes on Studio conversations and Studio endpoints on legacy conversations', async context => {
  const root = makeTempDir('relay-studio-cross-protocol-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const projectResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'WEB', name: 'WEB', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const project = projectResponse.json().data.project

  const legacyResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': 'legacy-create-key' },
    payload: { projectId: project.id, title: '旧版会话' },
  })
  assert.equal(legacyResponse.statusCode, 201, legacyResponse.body)
  const legacyData = legacyResponse.json().data
  const legacyId = legacyData.conversation.id as string
  assert.equal(legacyData.conversation.primaryProjectId, project.id)
  assert.equal(legacyData.conversation.kind, 'solo')
  assert.equal(legacyData.receipt, null)
  const legacyStudioBridge = services.db
    .prepare('SELECT 1 AS ok FROM studio_conversations WHERE cid = ?')
    .get(legacyId)
  assert.equal(legacyStudioBridge, undefined)

  const studioReceiptsOnLegacy = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${legacyId}/receipts?clientId=legacy-client`,
  })
  assert.equal(studioReceiptsOnLegacy.statusCode, 409, studioReceiptsOnLegacy.body)
  assert.equal(studioReceiptsOnLegacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const studioInputsOnLegacy = await submitStudioInput(
    app,
    legacyId,
    {
      expectedConversationRevision: 0,
      input: replyInput({ clientId: 'legacy-studio-client', body: '不应写入旧会话' }),
    },
    'legacy-studio-input-key',
  )
  assert.equal(studioInputsOnLegacy.statusCode, 409, studioInputsOnLegacy.body)
  assert.equal(studioInputsOnLegacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const studioTargetsOnLegacy = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/targets?conversationId=${encodeURIComponent(legacyId)}`,
  })
  assert.equal(studioTargetsOnLegacy.statusCode, 409, studioTargetsOnLegacy.body)
  assert.equal(studioTargetsOnLegacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const studioItemOnLegacy = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${legacyId}/items/ITM-NOPE`,
  })
  assert.equal(studioItemOnLegacy.statusCode, 409, studioItemOnLegacy.body)
  assert.equal(studioItemOnLegacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const studioCreated = await createStudioConversation(app, {}, 'cross-studio-create-key')
  const studioId = studioCreated.conversation.id as string

  const legacyInputOnStudio = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${studioId}/inputs`,
    payload: { clientId: 'legacy-on-studio', body: '不应写入 Studio 会话' },
  })
  assert.equal(legacyInputOnStudio.statusCode, 409, legacyInputOnStudio.body)
  const legacyInputError = legacyInputOnStudio.json().error
  assert.equal(legacyInputError.code, 'STUDIO_PROTOCOL_REQUIRED')
  assert.equal(legacyInputError.details.conversationId, studioId)
  assert.equal(legacyInputError.details.operation, 'POST inputs')
  assert.equal(legacyInputError.details.protocol, 1)

  const legacyActionOnStudio = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${studioId}/actions`,
    headers: { 'idempotency-key': 'legacy-action-on-studio-key' },
    payload: { action: 'include_project', projectId: 'PRJ-NOPE', purpose: '旧接口绕行', expectedConversationRevision: 0 },
  })
  assert.equal(legacyActionOnStudio.statusCode, 409, legacyActionOnStudio.body)
  assert.equal(legacyActionOnStudio.json().error.code, 'STUDIO_PROTOCOL_REQUIRED')

  const queuedInputs = services.db
    .prepare('SELECT COUNT(*) AS count FROM user_input_queue WHERE work_conversation_id = ?')
    .get(studioId) as { count: number }
  assert.equal(Number(queuedInputs.count), 0)
})
