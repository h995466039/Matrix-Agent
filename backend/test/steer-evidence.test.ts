import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function until<T>(condition: () => T | Promise<T>, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout
  let last: unknown
  while (Date.now() < deadline) {
    last = await condition()
    if (last) return last as T
    await delay(40)
  }
  assert.fail(`Condition not met before deadline; last=${String(last)}`)
}

async function registerRepo(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  repo: string,
  code = 'WEB',
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: code, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string; path: string }
}

async function createConversation(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': `create-${Math.random().toString(36).slice(2)}` },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data
}

async function postInput(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': `input-${Math.random().toString(36).slice(2)}` },
    payload,
  })
  assert.equal(response.statusCode, 202, response.body)
  return response.json().data
}

async function getConversation(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function startBusyInvestigation(
  context: Parameters<typeof test>[1] & { after: (fn: () => void) => void },
  prefix: string,
) {
  const root = makeTempDir(`relay-v5-${prefix}-`)
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const project = await registerRepo(instance.app, repo)
  const created = await createConversation(instance.app, {
    projectId: project.id,
    input: { clientId: `${prefix}-first`, body: 'V5_STEER 持续调查' },
  })
  const conversationId = created.conversation.id as string
  const activeAttemptId = await until(async () => {
    const view = await getConversation(instance.app, conversationId)
    return view.activeAttemptIds[0] as string | undefined
  })
  return { app: instance.app, conversationId, activeAttemptId }
}

function inputMessageItem(
  view: Awaited<ReturnType<typeof getConversation>>,
  inputId: string,
) {
  return view.items.find(
    (item: { sourceType: string; sourceId: string | null }) =>
      item.sourceType === 'user_input' && item.sourceId === inputId,
  ) as
    | {
        sourceType: string
        sourceId: string | null
        payload: Record<string, unknown>
      }
    | undefined
}

test('native steer adoption: Pi user message evidence marks the input applied', async context => {
  const { app, conversationId, activeAttemptId } = await startBusyInvestigation(context, 'steer-applied')
  const steer = await postInput(app, conversationId, {
    clientId: 'steer-applied-input',
    body: '插话：请补充核对 src/orders.ts',
    timing: 'steer',
    targetAttemptId: activeAttemptId,
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  const appliedView = await until(async () => {
    const view = await getConversation(app, conversationId)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'applied' ? view : undefined
  })
  const row = appliedView.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.equal(row.state, 'applied')
  assert.equal(row.deliveryMethod, 'native_steer')
  assert.equal(row.deliveredAttemptId, activeAttemptId)
  assert.ok(row.deliveredAt)
  assert.ok(row.appliedAt)
  const item = inputMessageItem(appliedView, steer.input.id)
  assert.ok(item)
  assert.equal(item.payload.status, 'applied')
  const evidence = item.payload.adoptionEvidence as Record<string, unknown>
  assert.equal(evidence.protocol, 'pi-rpc-jsonl')
  assert.ok(['message_start', 'message_end'].includes(String(evidence.recordType)))
  assert.ok(typeof evidence.observedAt === 'string' && evidence.observedAt.length > 0)
  await until(async () => {
    const view = await getConversation(app, conversationId)
    return view.attempts[0]?.outcome === 'completed' && view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
})

test('native steer adoption: tool and assistant events without a user message converge to unknown', async context => {
  const { app, conversationId, activeAttemptId } = await startBusyInvestigation(context, 'steer-unrelated')
  const steer = await postInput(app, conversationId, {
    clientId: 'steer-unrelated-input',
    body: 'V5_STEER_UNRELATED 仅工具活动不代表采用',
    timing: 'steer',
    targetAttemptId: activeAttemptId,
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  await until(async () => {
    const view = await getConversation(app, conversationId)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'delivered' ? row : undefined
  })
  const finalView = await until(async () => {
    const view = await getConversation(app, conversationId)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'unknown' && view.activeAttemptIds.length === 0 ? view : undefined
  })
  const row = finalView.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.equal(row.state, 'unknown')
  assert.equal(row.deliveryMethod, 'native_steer')
  assert.equal(row.deliveredAttemptId, activeAttemptId)
  assert.ok(row.deliveredAt)
  assert.equal(row.appliedAt, null)
  assert.match(row.reason, /未知/)
  const item = inputMessageItem(finalView, steer.input.id)
  assert.ok(item)
  assert.equal(item.payload.status, 'unknown')
  assert.equal(item.payload.adoptionEvidence, undefined)
  assert.equal(finalView.attempts[0]?.outcome, 'completed')
  assert.ok(
    finalView.items.some(
      (entry: { sourceType: string; payload: Record<string, unknown> }) =>
        entry.sourceType === 'attempt_activity' || entry.sourceType === 'attempt_reply',
    ),
    'the fixture should have produced ordinary tool or assistant activity',
  )
})

test('native steer adoption: evidence observed before the steer ack is applied after delivery', async context => {
  const { app, conversationId, activeAttemptId } = await startBusyInvestigation(context, 'steer-fast')
  const steer = await postInput(app, conversationId, {
    clientId: 'steer-fast-input',
    body: 'V5_STEER_FAST_ADOPT 立即采用插话',
    timing: 'steer',
    targetAttemptId: activeAttemptId,
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  const appliedView = await until(async () => {
    const view = await getConversation(app, conversationId)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'applied' ? view : undefined
  })
  const row = appliedView.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.equal(row.state, 'applied')
  assert.equal(row.deliveryMethod, 'native_steer')
  assert.equal(row.deliveredAttemptId, activeAttemptId)
  assert.ok(row.deliveredAt)
  assert.ok(row.appliedAt)
  const item = inputMessageItem(appliedView, steer.input.id)
  assert.ok(item)
  assert.equal(item.payload.status, 'applied')
  const evidence = item.payload.adoptionEvidence as Record<string, unknown>
  assert.equal(evidence.protocol, 'pi-rpc-jsonl')
  assert.ok(['message_start', 'message_end'].includes(String(evidence.recordType)))
  await until(async () => {
    const view = await getConversation(app, conversationId)
    return view.attempts[0]?.outcome === 'completed' && view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
})
