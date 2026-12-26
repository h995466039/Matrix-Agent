import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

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
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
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

async function registerRepo(app: TestApp, root: string, code: string) {
  const repoPath = createTempGitRepo(root, code.toLowerCase())
  const response = await write(app, 'POST', '/api/v1/projects', {
    code,
    name: `${code} Repo`,
    path: repoPath,
    allowedHarnesses: ['PI'],
  })
  return dataOf(response).project as { id: string; code: string; name: string; path: string }
}

test('Spaces support manual Bot/Agent coordinator and Bot/Agent repository owners', async context => {
  const root = makeTempDir('relay-studio-space-targets-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const exchangeRoot = path.join(root, 'exchange-root')

  const coordinatorBot = dataOf(
    await write(app, 'POST', '/api/v1/studio/profiles', {
      kind: 'bot',
      name: 'Coordinator Bot',
      bio: '跨仓协调员',
      modelId: 'mdl-chat',
      template: 'blank',
      tools: ['files'],
      instructions: 'COORDINATOR_ROLE_INSTRUCTIONS',
    }),
  ).item
  const ordersBot = dataOf(
    await write(app, 'POST', '/api/v1/studio/profiles', {
      kind: 'bot',
      name: 'Orders Bot',
      bio: '订单仓库负责人',
      modelId: 'mdl-chat',
      template: 'blank',
      tools: ['files'],
      instructions: 'ORDERS_OWNER_ROLE_INSTRUCTIONS',
    }),
  ).item
  const coordinatorKey = { kind: 'bot', id: coordinatorBot.id, version: 1 }
  const ordersBotKey = { kind: 'bot', id: ordersBot.id, version: 1 }
  const engineKey = { kind: 'engine', id: 'eng-pi', version: 1 }

  const space = dataOf(
    await write(app, 'POST', '/api/v1/studio/spaces', {
      name: '多仓协作空间',
      exchangeParentDir: exchangeRoot,
      coordinator: coordinatorKey,
      members: [
        { projectId: orders.id, target: ordersBotKey, treeMode: 'base' },
        { projectId: pay.id, target: engineKey, treeMode: 'base' },
      ],
    }),
  ).item
  assert.equal(space.coordinator.kind, 'bot')
  assert.equal(space.coordinator.id, coordinatorBot.id)
  assert.equal(space.members.find((member: any) => member.projectId === orders.id).target.kind, 'bot')

  const badCoordinator = await write(app, 'POST', '/api/v1/studio/spaces', {
    name: '非法协调员',
    exchangeParentDir: path.join(root, 'exchange-bad'),
    coordinator: { kind: 'model', id: 'mdl-chat', version: 1 },
    members: [{ projectId: orders.id, target: engineKey, treeMode: 'base' }],
  })
  assert.equal(badCoordinator.statusCode, 422, badCoordinator.body)
  assert.equal(badCoordinator.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const conversation = dataOf(
    await write(app, 'POST', '/api/v1/studio/conversations', {}),
  ).conversation
  const bound = dataOf(
    await write(app, 'PUT', `/api/v1/studio/conversations/${conversation.id}/space`, {
      expectedConversationRevision: 0,
      space: { id: space.id, version: space.version },
    }),
  )
  assert.equal(bound.conversation.kind, 'team')
  const ordersMember = bound.members.find((member: any) => member.projectId === orders.id)
  assert.equal(ordersMember.displayName, 'Orders Bot')
  assert.deepEqual(ordersMember.target, ordersBotKey)
  const payMember = bound.members.find((member: any) => member.projectId === pay.id)
  assert.equal(payMember.displayName, 'Pi')
  assert.deepEqual(payMember.target, engineKey)

  const bindingRow = services.db
    .prepare('SELECT coordinator_json FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(conversation.id) as { coordinator_json: string }
  assert.deepEqual(JSON.parse(bindingRow.coordinator_json), coordinatorKey)

  const projection = dataOf(
    await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversation.id}` }),
  )
  assert.equal(projection.coordinatorInfo.kind, 'bot')
  assert.equal(projection.coordinatorInfo.id, coordinatorBot.id)
  assert.equal(projection.coordinatorInfo.name, 'Coordinator Bot')
  assert.equal(projection.coordinatorInfo.builtin, false)

  // A real multi-repository team task uses the selected Bot coordinator
  // (fixture route reply) and dispatches repo work to the assigned owners.
  const task = await write(app, 'POST', `/api/v1/studio/conversations/${conversation.id}/inputs`, {
    expectedConversationRevision: bound.conversation.revision,
    input: {
      clientId: 'space-team-task-1',
      body: '请评估订单与支付两个仓库的现状',
      target: { kind: 'team', id: 'matrix', version: 1 },
      route: 'task',
      intent: 'inspect',
      timing: 'auto',
      projectIds: [orders.id, pay.id],
    },
  })
  assert.equal(task.statusCode, 202, task.body)
  assert.equal(task.json().data.receipt.recipient.mode, 'coordinator')

  const done = await (async () => {
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const current = dataOf(
        await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversation.id}` }),
      )
      if (
        current.coordinator?.state === 'completed' &&
        current.coordinator.phase === 'done' &&
        current.activeAttemptIds.length === 0
      ) {
        return current
      }
      await delay(40)
    }
    assert.fail('Timed out waiting for custom coordinator workflow to complete')
  })()
  assert.deepEqual(
    done.coordinator.selected.map((item: any) => item.projectCode).sort(),
    ['ORDERS', 'PAY'],
  )
  assert.equal(done.coordinator.coordinator.id, coordinatorBot.id)
  assert.match(done.coordinator.coordinator.name, /Coordinator Bot/)
  const reports = done.items.filter((item: any) => item.sourceType === 'coordinator_report')
  assert.equal(reports.length, 1)
  const ownerPrompts = done.items.filter(
    (item: any) =>
      item.sourceType === 'user_input' &&
      typeof item.body === 'string' &&
      item.body.includes('ORDERS_OWNER_ROLE_INSTRUCTIONS'),
  )
  assert.ok(ownerPrompts.length >= 1, 'Bot repository owner instructions are injected into dispatched input')
  assert.ok(ownerPrompts.every((item: any) => item.body.includes('Orders Bot')))

  // Clearing the coordinator returns the space to built-in Matrix.
  const cleared = dataOf(
    await write(app, 'PATCH', `/api/v1/studio/spaces/${space.id}`, {
      expectedVersion: space.version,
      coordinator: null,
    }),
  ).item
  assert.equal(cleared.coordinator, null)
})
