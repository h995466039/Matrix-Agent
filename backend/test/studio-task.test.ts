import assert from 'node:assert/strict'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function createEmptyStudio(app: TestApp) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: {},
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation as { id: string; revision: number }
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string }
}

async function projection(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function attach(app: TestApp, conversationId: string, projectIds: string[], expectedConversationRevision: number) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/projects`,
    headers: { 'idempotency-key': key('attach') },
    payload: { expectedConversationRevision, projectIds, purpose: 'Investigate order and payment flows' },
  })
}

test('Studio attachProjects links projects atomically, creates Mission/members and bumps revision', async context => {
  const root = makeTempDir('relay-studio-projects-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const created = await createEmptyStudio(app)
  assert.equal(created.revision, 0)

  const bad = await attach(app, created.id, [orders.id, 'PRJ-NOPE'], 0)
  assert.equal(bad.statusCode, 404, bad.body)
  assert.equal(
    Number((services.db.prepare('SELECT COUNT(*) AS count FROM work_conversation_members WHERE work_conversation_id = ?').get(created.id) as { count: number }).count),
    0,
  )

  const stale = await attach(app, created.id, [orders.id], 9)
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  const first = await attach(app, created.id, [orders.id], 0)
  assert.equal(first.statusCode, 200, first.body)
  const firstData = first.json().data
  assert.equal(firstData.conversation.kind, 'solo')
  assert.equal(firstData.conversation.revision, 1)
  assert.equal(firstData.conversation.primaryProjectId, orders.id)
  assert.ok(firstData.conversation.activeMissionId)
  assert.deepEqual(firstData.addedProjectIds, [orders.id])
  assert.equal(firstData.members.length, 1)
  assert.equal(firstData.members[0].projectId, orders.id)

  const second = await attach(app, created.id, [orders.id, pay.id], 1)
  assert.equal(second.statusCode, 200, second.body)
  const secondData = second.json().data
  assert.equal(secondData.conversation.kind, 'team')
  assert.equal(secondData.conversation.revision, 2)
  assert.deepEqual(secondData.addedProjectIds, [pay.id])
  assert.equal(secondData.members.length, 2)
  assert.equal(secondData.conversation.primaryProjectId, orders.id)

  const duplicate = await attach(app, created.id, [orders.id, pay.id], 2)
  assert.equal(duplicate.statusCode, 200, duplicate.body)
  assert.deepEqual(duplicate.json().data.addedProjectIds, [])
  assert.equal(duplicate.json().data.conversation.revision, 2)

  const view = await projection(app, created.id)
  assert.equal(view.studio.canTask, true)
  assert.equal(view.studio.canAttachProjects, true)
  assert.equal(view.studio.permissions.length, 2)
  assert.ok(view.studio.permissions.every((entry: any) => entry.access === 'read'))
  assert.ok(view.items.some((item: any) => item.sourceType === 'member_include'))
})

test('Studio task route bridges to V5 queue with target resolution, context estimate and restricted queue edits', async context => {
  const root = makeTempDir('relay-studio-task-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const orders = await registerRepo(app, root, 'ORDERS')
  const pay = await registerRepo(app, root, 'PAY')
  const created = await createEmptyStudio(app)
  const attached = await attach(app, created.id, [orders.id, pay.id], 0)
  assert.equal(attached.statusCode, 200, attached.body)
  let revision = attached.json().data.conversation.revision as number

  const paused = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${created.id}/actions`,
    headers: { 'idempotency-key': key('pause') },
    payload: { action: 'pause_dispatch', expectedConversationRevision: revision, reason: 'Test hold' },
  })
  assert.equal(paused.statusCode, 200, paused.body)
  revision = paused.json().data.conversation.revision as number

  const estimate = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/context/estimate`,
    payload: {
      input: {
        body: 'Check the order retry path',
        target: { kind: 'agent', id: 'ag-qh', version: 1 },
        projectIds: [orders.id],
        route: 'task',
        intent: 'inspect',
      },
    },
  })
  assert.equal(estimate.statusCode, 200, estimate.body)
  const estimateData = estimate.json().data
  assert.equal(estimateData.usage.source, 'estimate')
  assert.ok(estimateData.usage.inputTokens > 0)
  assert.equal(estimateData.usage.outputTokens, null)
  assert.equal(estimateData.reservedOutputTokens, 1024)
  assert.ok(Array.isArray(estimateData.includedItemIds))

  const ask = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('ask') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-ask',
        body: 'Fix it without investigation',
        target: { kind: 'agent', id: 'ag-qh', version: 1 },
        route: 'task',
        intent: 'ask',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(ask.statusCode, 422, ask.body)
  assert.equal(ask.json().error.code, 'EVIDENCE_ONLY_UNSUPPORTED')

  const teamOne = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('team-one') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-team-one',
        body: 'Plan one repo',
        target: { kind: 'team', id: 'matrix', version: 1 },
        route: 'task',
        intent: 'plan',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(teamOne.statusCode, 422, teamOne.body)
  assert.equal(teamOne.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const wrongScope = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('wrong-scope') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-scope',
        body: 'Investigate repo',
        target: { kind: 'agent', id: 'ag-qh', version: 1 },
        route: 'task',
        intent: 'inspect',
        projectIds: ['PRJ-NOPE'],
      },
    },
  })
  assert.equal(wrongScope.statusCode, 422, wrongScope.body)
  assert.equal(wrongScope.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const steerNoTarget = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('steer-bad') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-steer-bad',
        body: 'Steer without target',
        target: { kind: 'agent', id: 'ag-qh', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'steer',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(steerNoTarget.statusCode, 400, steerNoTarget.body)

  const taskBody = {
    expectedConversationRevision: revision,
    input: {
      clientId: 'task-client-1',
      body: 'Investigate the order retry path',
      target: { kind: 'agent', id: 'ag-qh', version: 1 },
      route: 'task',
      intent: 'inspect',
      timing: 'after_turn',
      projectIds: [orders.id],
      context: { mode: 'thread' },
      refs: [{ kind: 'project', projectId: orders.id }],
    },
  }
  const task = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('task') },
    payload: taskBody,
  })
  assert.equal(task.statusCode, 202, task.body)
  const receipt = task.json().data.receipt
  assert.equal(receipt.route, 'task')
  assert.equal(receipt.intent, 'inspect')
  assert.equal(receipt.conversationRevision, revision + 1)
  assert.equal(receipt.target.kind, 'agent')
  assert.equal(receipt.recipient.mode, 'member')
  assert.ok(receipt.inputId)
  assert.equal(receipt.state, 'queued')
  assert.equal(receipt.effectiveTiming, 'after_turn')
  revision = receipt.conversationRevision

  const replay = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('task-replay') },
    payload: taskBody,
  })
  assert.equal(replay.statusCode, 202, replay.body)
  assert.equal(replay.json().data.receipt.inputId, receipt.inputId)
  assert.equal(replay.json().data.receipt.turnId, receipt.turnId)

  const conflict = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('task-conflict') },
    payload: { ...taskBody, expectedConversationRevision: revision, input: { ...taskBody.input, body: 'Different body' } },
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'CLIENT_ID_CONFLICT')

  const view = await projection(app, created.id)
  assert.equal(view.conversation.revision, revision)
  assert.equal(view.inputs.length, 1)
  assert.equal(view.inputs[0].id, receipt.inputId)
  assert.equal(view.inputs[0].state, 'queued')
  assert.equal(view.inputs[0].requestedAction, 'investigate')
  assert.equal(view.inputs[0].resolvedRecipient, receipt.recipient.memberId)
  const userItem = view.items.find((item: any) => item.sourceId === receipt.inputId)
  assert.ok(userItem)
  assert.equal(userItem.sourceType, 'user_input')
  assert.equal(userItem.payload.studio.turnId, receipt.turnId)
  assert.equal(userItem.payload.studio.target.id, 'ag-qh')

  const turn = services.db
    .prepare('SELECT route, intent, input_id, target_kind, target_id FROM studio_turns WHERE id = ?')
    .get(receipt.turnId) as { route: string; intent: string; input_id: string; target_kind: string; target_id: string }
  assert.equal(turn.route, 'task')
  assert.equal(turn.intent, 'inspect')
  assert.equal(turn.input_id, receipt.inputId)
  assert.equal(turn.target_kind, 'agent')
  assert.equal(turn.target_id, 'ag-qh')
  const turnProjects = services.db
    .prepare('SELECT project_id, member_id, position FROM studio_turn_projects WHERE turn_id = ?')
    .all(receipt.turnId) as Array<{ project_id: string; member_id: string | null; position: number }>
  assert.deepEqual(turnProjects.map((row) => row.project_id), [orders.id])
  assert.equal(turnProjects[0]!.member_id, receipt.recipient.memberId)

  const patchBody = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${receipt.inputId}`,
    headers: { 'idempotency-key': key('patch-body') },
    payload: { revision: 1, body: 'Investigate only the retry path' },
  })
  assert.equal(patchBody.statusCode, 200, patchBody.body)
  assert.equal(patchBody.json().data.input.body, 'Investigate only the retry path')

  const patchForbidden = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${receipt.inputId}`,
    headers: { 'idempotency-key': key('patch-forbidden') },
    payload: { revision: 2, recipient: { mode: 'coordinator' } },
  })
  assert.equal(patchForbidden.statusCode, 400, patchForbidden.body)
  assert.equal(patchForbidden.json().error.code, 'VALIDATION_ERROR')

  const remove = await app.inject({
    method: 'DELETE',
    url: `/api/v1/inputs/${receipt.inputId}`,
    headers: { 'idempotency-key': key('delete-input') },
    payload: { revision: 2 },
  })
  assert.equal(remove.statusCode, 200, remove.body)
  assert.equal(remove.json().data.input.state, 'canceled')

  const teamTask = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('team') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-team',
        body: 'Plan the two-repo investigation',
        target: { kind: 'team', id: 'matrix', version: 1 },
        route: 'task',
        intent: 'plan',
        timing: 'auto',
        projectIds: [orders.id, pay.id],
      },
    },
  })
  assert.equal(teamTask.statusCode, 202, teamTask.body)
  const teamReceipt = teamTask.json().data.receipt
  assert.equal(teamReceipt.route, 'task')
  assert.equal(teamReceipt.recipient.mode, 'coordinator')
  assert.equal(teamReceipt.conversationRevision, revision + 1)
  revision = teamReceipt.conversationRevision

  const engineTask = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/inputs`,
    headers: { 'idempotency-key': key('engine') },
    payload: {
      expectedConversationRevision: revision,
      input: {
        clientId: 'task-engine',
        body: 'Inspect payment repository with Pi',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [pay.id],
      },
    },
  })
  assert.equal(engineTask.statusCode, 202, engineTask.body)
  const engineReceipt = engineTask.json().data.receipt
  assert.equal(engineReceipt.target.kind, 'engine')
  assert.equal(engineReceipt.recipient.mode, 'member')
  assert.equal(engineReceipt.harness, 'PI')
})
