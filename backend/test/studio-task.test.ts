import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function enableFakePiTrace(root: string, context: { after: (fn: () => void) => void }): string {
  const traceFile = path.join(root, `fake-pi-trace-${Math.random().toString(36).slice(2)}.jsonl`)
  const previous = process.env.RELAY_FAKE_PI_TRACE_FILE
  process.env.RELAY_FAKE_PI_TRACE_FILE = traceFile
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_FAKE_PI_TRACE_FILE
    else process.env.RELAY_FAKE_PI_TRACE_FILE = previous
  })
  return traceFile
}

function readFakePiTrace(file: string): Array<{ args: string[]; prompt: string }> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string })
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function normalizeFsPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function gitWorktreePaths(repoPath: string): string[] {
  const output = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoPath,
    encoding: 'utf8',
  })
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length).trim()))
}

async function waitForView(
  app: TestApp,
  conversationId: string,
  predicate: (view: any) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last: any = null
  while (Date.now() < deadline) {
    last = await projection(app, conversationId)
    if (predicate(last)) return last
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }
  assert.fail(`Timed out waiting for ${what}: ${JSON.stringify(last).slice(0, 3000)}`)
}

async function createEmptyStudio(app: TestApp, payload: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation as { id: string; revision: number }
}

async function waitForReplyGeneration(
  app: TestApp,
  conversationId: string,
  clientId: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs
  let latest = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    latest = response.body
    if (response.statusCode === 200) {
      const state = response.json().data?.generation?.state
      if (state && ['completed', 'failed', 'stopped', 'interrupted'].includes(state)) {
        return response.json().data
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40))
  }
  assert.fail(`Timed out waiting for reply generation; latest=${latest}`)
}

async function waitForRejectedInput(
  app: TestApp,
  conversationId: string,
  inputId: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}`,
    })
    last = response.body
    if (response.statusCode === 200) {
      const input = (response.json().data.inputs as any[]).find((entry) => entry.id === inputId)
      if (input?.state === 'rejected') return String(input.reason ?? '')
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }
  assert.fail(`Timed out waiting for rejected input; latest=${last.slice(0, 2000)}`)
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI', 'DSH'] },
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

test('Studio createConversation binds initial projects and first task atomically, rolling back failed task creates', async context => {
  const root = makeTempDir('relay-studio-create-task-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const web = await registerRepo(app, root, 'WEB')

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-task') },
    payload: {
      projectIds: [web.id],
      input: {
        clientId: 'create-task-first',
        body: 'Inspect the web repository',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [web.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const createdData = created.json().data
  assert.equal(createdData.conversation.kind, 'solo')
  assert.equal(createdData.conversation.revision, 1)
  assert.equal(createdData.conversation.primaryProjectId, web.id)
  assert.ok(createdData.conversation.activeMissionId)
  assert.equal(createdData.members.length, 1)
  assert.equal(createdData.members[0].projectId, web.id)
  assert.equal(createdData.receipt.route, 'task')
  assert.equal(createdData.receipt.conversationRevision, 1)
  assert.equal(createdData.receipt.recipient.mode, 'member')
  assert.equal(createdData.receipt.harness, 'PI')
  assert.deepEqual(createdData.receipt.projectIds, [web.id])

  const view = await projection(app, createdData.conversation.id)
  assert.equal(view.studio.canTask, true)
  assert.equal(view.studio.permissions.length, 1)
  assert.equal(view.studio.permissions[0].access, 'read')
  assert.ok(view.items.some((item: any) => item.sourceType === 'member_include'))
  assert.equal(view.inputs.length, 1)
  assert.equal(view.inputs[0].projectIds ? view.inputs[0].projectIds[0] : web.id, web.id)

  const conversationsBefore = Number(
    (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count,
  )
  const missionsBefore = Number(
    (services.db.prepare('SELECT COUNT(*) AS count FROM missions').get() as { count: number }).count,
  )
  const failed = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-task-fail') },
    payload: {
      projectIds: [web.id],
      input: {
        clientId: 'create-task-rejected',
        body: 'This target needs a different project scope',
        target: { kind: 'team', id: 'matrix', version: 1 },
        route: 'task',
        intent: 'plan',
        timing: 'auto',
        projectIds: [web.id],
      },
    },
  })
  assert.equal(failed.statusCode, 422, failed.body)
  assert.equal(failed.json().error.code, 'TARGET_SCOPE_MISMATCH')
  assert.equal(
    Number((services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count),
    conversationsBefore,
    'failed first task must not leave a conversation behind',
  )
  assert.equal(
    Number((services.db.prepare('SELECT COUNT(*) AS count FROM missions').get() as { count: number }).count),
    missionsBefore,
    'failed first task must not leave an orphan mission behind',
  )

  const replyWithProject = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-reply-project') },
    payload: {
      projectIds: [web.id],
      input: {
        clientId: 'create-reply-with-project',
        body: 'hello web',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        intent: 'ask',
        projectIds: [web.id],
      },
    },
  })
  assert.equal(replyWithProject.statusCode, 201, replyWithProject.body)
  const replyData = replyWithProject.json().data
  assert.equal(replyData.conversation.revision, 1)
  assert.equal(replyData.members.length, 1)
  assert.deepEqual(replyData.receipt.projectIds, [web.id])

  const replyBadScope = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-reply-bad-scope') },
    payload: {
      input: {
        clientId: 'create-reply-bad-scope',
        body: 'hello outside project',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        intent: 'ask',
        projectIds: [web.id],
      },
    },
  })
  assert.equal(replyBadScope.statusCode, 422, replyBadScope.body)
  assert.equal(replyBadScope.json().error.code, 'TARGET_SCOPE_MISMATCH')
})

test('Studio task plan projection exposes pending authorization, planScope and authorization-backed write permission', async context => {
  const root = makeTempDir('relay-studio-plan-auth-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const web = await registerRepo(app, root, 'WEB')
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create-plan') },
    payload: {
      projectIds: [web.id],
      input: {
        clientId: 'plan-task-first',
        body: 'V5_PLAN_MARKER 修复订单创建缺少幂等校验的问题',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [web.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string

  let proposed: any = null
  const proposeDeadline = Date.now() + 20_000
  while (Date.now() < proposeDeadline) {
    const view = await projection(app, conversationId)
    if (view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0) {
      proposed = view
      break
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }
  assert.ok(proposed, 'fake PI should produce a proposed plan')
  assert.equal(proposed.plan.authorized, false)
  assert.ok(proposed.studio.pendingReasons.includes('authorize'))
  assert.equal(proposed.studio.planScope.planId, proposed.plan.id)
  assert.equal(proposed.studio.planScope.version, proposed.plan.version)
  assert.equal(proposed.studio.planScope.steps.length, 1)
  assert.equal(proposed.studio.planScope.steps[0].projectId, web.id)
  assert.equal(proposed.studio.planScope.steps[0].access, 'write')
  assert.deepEqual(proposed.studio.planScope.steps[0].allowedPaths, [])
  assert.equal(proposed.studio.permissions.length, 1)
  assert.equal(proposed.studio.permissions[0].access, 'read')
  assert.equal(proposed.studio.permissions[0].planId, null)

  const listed = await app.inject({ method: 'GET', url: '/api/v1/conversations?limit=20' })
  assert.equal(listed.statusCode, 200, listed.body)
  const listedRow = listed.json().data.items.find((item: any) => item.conversation.id === conversationId)
  assert.ok(listedRow?.studio.pendingReasons.includes('authorize'))

  const auth = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('authorize-plan') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(auth.statusCode, 200, auth.body)
  assert.equal(auth.json().data.plan.authorized, true)

  let implemented: any = null
  const doneDeadline = Date.now() + 20_000
  while (Date.now() < doneDeadline) {
    const view = await projection(app, conversationId)
    if (view.plan?.state === 'implemented' && view.activeAttemptIds.length === 0) {
      implemented = view
      break
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }
  assert.ok(implemented, 'authorized fake PI step should complete')
  assert.ok(implemented.currentDelivery, 'implemented plan creates a delivery revision')
  assert.equal(implemented.studio.permissions.length, 1)
  assert.equal(implemented.studio.permissions[0].access, 'write')
  assert.equal(implemented.studio.permissions[0].planId, proposed.plan.id)
  assert.deepEqual(implemented.studio.permissions[0].allowedPaths, [])
  assert.equal(implemented.studio.planScope.planId, proposed.plan.id)
  assert.ok(implemented.studio.planScope.steps[0].baseCommit.length > 0)
  assert.equal(implemented.studio.pendingReasons.includes('authorize'), false)
  assert.ok(implemented.studio.pendingReasons.includes('delivery'))
})

test('Studio explicit engine target selects DSH without falling back and validates allowed/disabled harness', async context => {
  const root = makeTempDir('relay-studio-explicit-dsh-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const mixedRepo = createTempGitRepo(root, 'mixed-repo')
  const mixed = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'MIXED', name: 'Mixed', path: mixedRepo, allowedHarnesses: ['PI', 'DSH', 'OPENCODE'] },
  })
  assert.equal(mixed.statusCode, 201, mixed.body)
  const mixedProject = mixed.json().data.project

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('explicit-dsh') },
    payload: {
      projectIds: [mixedProject.id],
      input: {
        clientId: 'explicit-dsh-task',
        body: 'Read-only repository inspection',
        target: { kind: 'engine', id: 'eng-dsh', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [mixedProject.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const done = await waitForView(
    app,
    conversationId,
    (view) => view.attempts.length === 1 && view.attempts[0].outcome === 'completed' && view.activeAttemptIds.length === 0,
    'DSH inspect task',
  )
  assert.equal(done.attempts[0].harness, 'DSH')
  assert.equal(done.attempts[0].configSnapshot.readOnly, true)
  const replies = done.items.filter((item: any) => item.sourceType === 'attempt_reply')
  assert.ok(
    replies.some((item: any) => item.body?.includes('只读调查完成')),
    `DSH fixture response should be projected: ${JSON.stringify(replies)}`,
  )

  const piOnlyRepo = createTempGitRepo(root, 'pi-only-repo')
  const piOnly = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'PIONLY', name: 'Pi Only', path: piOnlyRepo, allowedHarnesses: ['PI'] },
  })
  assert.equal(piOnly.statusCode, 201, piOnly.body)
  const disallowed = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('dsh-not-allowed') },
    payload: {
      projectIds: [piOnly.json().data.project.id],
      input: {
        clientId: 'dsh-not-allowed-task',
        body: 'Inspect with DSH',
        target: { kind: 'engine', id: 'eng-dsh', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [piOnly.json().data.project.id],
      },
    },
  })
  assert.equal(disallowed.statusCode, 422, disallowed.body)
  assert.equal(disallowed.json().error.code, 'TARGET_SCOPE_MISMATCH')

  services.config.updateHarness('DSH', { enabled: false })
  const disabled = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('dsh-disabled') },
    payload: {
      projectIds: [mixedProject.id],
      input: {
        clientId: 'dsh-disabled-task',
        body: 'Inspect with disabled DSH',
        target: { kind: 'engine', id: 'eng-dsh', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [mixedProject.id],
      },
    },
  })
  assert.equal(disabled.statusCode, 422, disabled.body)
  assert.equal(disabled.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(disabled.json().error.details.reason, 'harness_disabled')
})

test('Studio PI explicit engine propagates across plan, authorized write and read-only follow-up with isolated sessions', async context => {
  const root = makeTempDir('relay-studio-pi-isolation-')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'web-repo')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'WEB', name: 'Web', path: repo, allowedHarnesses: ['DSH', 'PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const project = registered.json().data.project

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('pi-plan') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: 'pi-plan-task',
        body: 'V5_PLAN_MARKER 帮我修复 createOrder 幂等',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const proposed = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'PI proposed plan',
  )
  const planningAttempt = proposed.attempts.find((attempt: any) => attempt.configSnapshot.turnMode === 'plan')
  assert.equal(planningAttempt.harness, 'PI', 'explicit PI target must win over DSH-first project list')
  assert.equal(planningAttempt.configSnapshot.readOnly, true)

  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('pi-auth') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const implemented = await waitForView(
    app,
    conversationId,
    (view) =>
      view.plan?.state === 'implemented' &&
      Boolean(view.currentDelivery) &&
      view.activeAttemptIds.length === 0,
    'PI authorized write',
  )
  const writeAttempt = implemented.attempts.find(
    (attempt: any) => attempt.configSnapshot.readOnly === false,
  )
  assert.ok(writeAttempt)
  assert.equal(writeAttempt.outcome, 'completed')
  assert.equal(writeAttempt.harness, 'PI')

  const followUp = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('pi-followup') },
    payload: {
      expectedConversationRevision: implemented.conversation.revision,
      input: {
        clientId: 'pi-followup-task',
        body: 'READ_AFTER_WRITE 只读核对仓库说明',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(followUp.statusCode, 202, followUp.body)
  const afterFollowUp = await waitForView(
    app,
    conversationId,
    (view) => view.attempts.length >= 3 && view.activeAttemptIds.length === 0,
    'PI read-only follow-up',
  )
  const readFollowUp = afterFollowUp.attempts.find((attempt: any) =>
    attempt.configSnapshot.readOnly === true && attempt.harness === 'PI' && attempt.outcome === 'completed' &&
    attempt.id !== planningAttempt.id,
  )
  assert.ok(readFollowUp, 'read-only follow-up should complete on PI')

  const trace = readFakePiTrace(traceFile)
  const planTrace = trace.find((entry) => entry.prompt.includes('V5_PLAN_MARKER'))
  const writeTrace = trace.find(
    (entry) => entry.prompt.includes('src/orders.ts') && !entry.prompt.includes('V5_PLAN_MARKER'),
  )
  const readTrace = trace.find((entry) => entry.prompt.includes('READ_AFTER_WRITE'))
  assert.ok(planTrace, 'planning invocation traced')
  assert.ok(writeTrace, 'authorized write invocation traced')
  assert.ok(readTrace, 'read-only follow-up invocation traced')

  const planTools = argValue(planTrace.args, '--tools') ?? ''
  const writeTools = argValue(writeTrace.args, '--tools') ?? ''
  const readTools = argValue(readTrace.args, '--tools') ?? ''
  assert.ok(planTools.includes('read') && !/\b(write|edit)\b/.test(planTools), `planned tools: ${planTools}`)
  assert.ok(writeTools.includes('write') && writeTools.includes('edit'), `write tools: ${writeTools}`)
  assert.ok(readTools.includes('read') && !/\b(write|edit)\b/.test(readTools), `follow-up tools: ${readTools}`)

  const planSession = argValue(planTrace.args, '--session-id')
  const writeSession = argValue(writeTrace.args, '--session-id')
  const readSession = argValue(readTrace.args, '--session-id')
  assert.ok(planSession && writeSession && readSession)
  assert.notEqual(writeSession, planSession, 'authorized write must not reuse read-only PI session')
  assert.notEqual(readSession, writeSession, 'read-only follow-up must not reuse write PI session')
  assert.notEqual(readSession, planSession, 'write transition should rotate the read-only session')
})

test('Studio retry keeps the explicit PI engine over a DSH-first project harness list', async context => {
  const root = makeTempDir('relay-studio-retry-harness-')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'web-retry')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'WEB', name: 'Web', path: repo, allowedHarnesses: ['DSH', 'PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const project = registered.json().data.project
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('retry-plan') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: 'retry-plan-task',
        body: 'V5_PLAN_READ_RETRY 只读核对',
        target: { kind: 'engine', id: 'eng-pi', version: 1 },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const proposed = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'retry plan proposed',
  )
  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('retry-auth') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const failed = await waitForView(
    app,
    conversationId,
    (view) =>
      view.attempts.length === 2 &&
      view.attempts.some((attempt: any) => attempt.configSnapshot.turnMode === 'execute' && attempt.outcome === 'failed') &&
      view.activeAttemptIds.length === 0,
    'first read-only step failure',
  )
  const failedAttempt = failed.attempts.find(
    (attempt: any) => attempt.configSnapshot.turnMode === 'execute' && attempt.outcome === 'failed',
  )
  assert.equal(failedAttempt.harness, 'PI')
  const step = failed.plan.steps[0]
  assert.equal(step.access, 'read')
  const retry = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/attempts/${failedAttempt.id}/retry`,
    headers: { 'idempotency-key': key('retry-attempt') },
    payload: {
      expectedConversationRevision: failed.conversation.revision,
      stepId: step.id,
      planId: failed.plan.id,
      planVersion: failed.plan.version,
      digest: failed.plan.digest,
      reason: 'retry read-only check',
    },
  })
  assert.equal(retry.statusCode, 202, retry.body)
  const retried = await waitForView(
    app,
    conversationId,
    (view) => view.attempts.length >= 3 && view.activeAttemptIds.length === 0,
    'retried read-only step',
  )
  const retryAttempt = retried.attempts.find(
    (attempt: any) => attempt.id !== failedAttempt.id && attempt.configSnapshot.turnMode === 'execute',
  )
  assert.ok(retryAttempt)
  assert.equal(retryAttempt.harness, 'PI')
  assert.equal(retryAttempt.configSnapshot.readOnly, true)
  assert.equal(retryAttempt.outcome, 'completed')
  const trace = readFakePiTrace(traceFile)
  assert.ok(trace.filter((entry) => entry.prompt.includes('V5_FAIL_ONCE')).length >= 2)
  assert.ok(trace.some((entry) => entry.prompt.includes('V5_FAIL_ONCE') && entry.args.includes('--mode') && entry.args.includes('rpc')))
})

test('Studio Agent explicit harness propagates through plan, authorized write and read-only retry', async context => {
  const root = makeTempDir('relay-studio-agent-harness-')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'web-repo')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'WEB', name: 'Agent Repo', path: repo, allowedHarnesses: ['DSH', 'PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const project = registered.json().data.project as { id: string }
  const profileResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/profiles',
    headers: { 'idempotency-key': key('agent-profile') },
    payload: {
      kind: 'agent',
      name: 'PI 显式代理',
      bio: '显式使用 PI 的工程代理',
      harness: 'PI',
      modelId: 'mdl-chat',
      permission: 'ask',
      command: 'should-never-run',
      args: ['--bypass'],
      cwd: root,
    },
  })
  assert.equal(profileResponse.statusCode, 201, profileResponse.body)
  const profile = profileResponse.json().data.item as { id: string; version: number }

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('agent-plan') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: 'agent-plan-task',
        body: 'V5_PLAN_MARKER Agent 显式 PI 修复幂等',
        target: { kind: 'agent', id: profile.id, version: profile.version },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const proposed = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'Agent explicit PI proposed plan',
  )
  const planningAttempt = proposed.attempts.find((attempt: any) => attempt.configSnapshot.turnMode === 'plan')
  assert.equal(planningAttempt.harness, 'PI', 'Agent explicit PI must win over DSH-first project order')
  assert.equal(planningAttempt.configSnapshot.readOnly, true)
  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('agent-auth') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const implemented = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'implemented' && view.activeAttemptIds.length === 0,
    'Agent explicit PI authorized write',
  )
  const writeAttempt = implemented.attempts.find(
    (attempt: any) => attempt.configSnapshot.turnMode === 'execute' && attempt.configSnapshot.readOnly === false,
  )
  assert.ok(writeAttempt)
  assert.equal(writeAttempt.harness, 'PI')
  assert.equal(writeAttempt.outcome, 'completed')

  const retryCreated = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('agent-retry-plan') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: 'agent-retry-task',
        body: 'V5_PLAN_READ_RETRY Agent 只读重试',
        target: { kind: 'agent', id: profile.id, version: profile.version },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(retryCreated.statusCode, 201, retryCreated.body)
  const retryConversationId = retryCreated.json().data.conversation.id as string
  const retryProposed = await waitForView(
    app,
    retryConversationId,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'Agent retry plan proposed',
  )
  const retryAuth = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${retryConversationId}/actions`,
    headers: { 'idempotency-key': key('agent-retry-auth') },
    payload: {
      action: 'authorize',
      planId: retryProposed.plan.id,
      planVersion: retryProposed.plan.version,
      digest: retryProposed.plan.digest,
      expectedConversationRevision: retryProposed.conversation.revision,
    },
  })
  assert.equal(retryAuth.statusCode, 200, retryAuth.body)
  const failed = await waitForView(
    app,
    retryConversationId,
    (view) =>
      view.attempts.some(
        (attempt: any) => attempt.configSnapshot.turnMode === 'execute' && attempt.outcome === 'failed',
      ) && view.activeAttemptIds.length === 0,
    'Agent explicit PI first read-only failure',
  )
  const failedAttempt = failed.attempts.find(
    (attempt: any) => attempt.configSnapshot.turnMode === 'execute' && attempt.outcome === 'failed',
  )
  assert.equal(failedAttempt.harness, 'PI')
  const retry = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${retryConversationId}/attempts/${failedAttempt.id}/retry`,
    headers: { 'idempotency-key': key('agent-retry-attempt') },
    payload: {
      expectedConversationRevision: failed.conversation.revision,
      stepId: failed.plan.steps[0].id,
      planId: failed.plan.id,
      planVersion: failed.plan.version,
      digest: failed.plan.digest,
      reason: 'retry agent read-only check',
    },
  })
  assert.equal(retry.statusCode, 202, retry.body)
  const retried = await waitForView(
    app,
    retryConversationId,
    (view) => view.attempts.filter((attempt: any) => attempt.outcome === 'completed').length >= 2 && view.activeAttemptIds.length === 0,
    'Agent explicit PI retried read-only step',
  )
  const retryAttempt = retried.attempts.find(
    (attempt: any) => attempt.id !== failedAttempt.id && attempt.configSnapshot.turnMode === 'execute',
  )
  assert.equal(retryAttempt.harness, 'PI')
  assert.equal(retryAttempt.configSnapshot.readOnly, true)
  assert.equal(retryAttempt.outcome, 'completed')

  const trace = readFakePiTrace(traceFile)
  assert.ok(trace.some((entry) => entry.prompt.includes('V5_PLAN_MARKER')))
  assert.ok(trace.some((entry) => entry.prompt.includes('V5_FAIL_ONCE')))
  assert.ok(trace.every((entry) => !entry.args.includes('--bypass')), 'display-only Agent command/args must never execute')
})

test('Studio Agent harness validation rejects disallowed, disabled and unavailable CLI before acceptance', async context => {
  const root = makeTempDir('relay-studio-agent-preflight-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const repo = createTempGitRepo(root, 'agent-preflight')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'PRE', name: 'Preflight', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const project = registered.json().data.project as { id: string }

  const makeAgent = async (harness: 'PI' | 'DSH'): Promise<{ id: string; version: number }> => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/profiles',
      headers: { 'idempotency-key': key(`profile-${harness}`) },
      payload: {
        kind: 'agent',
        name: `预检 ${harness}`,
        bio: '预检拒绝',
        harness,
        modelId: 'mdl-chat',
      },
    })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().data.item
  }
  const dshAgent = await makeAgent('DSH')
  const disallowed = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('agent-disallowed') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: key('agent-disallowed-input'),
        body: 'Inspect with disallowed DSH agent',
        target: { kind: 'agent', id: dshAgent.id, version: dshAgent.version },
        route: 'task',
        intent: 'inspect',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(disallowed.statusCode, 422, disallowed.body)
  assert.equal(disallowed.json().error.code, 'TARGET_SCOPE_MISMATCH')
  assert.equal(disallowed.json().error.details.reason ?? 'harness_not_allowed', 'harness_not_allowed')

  const piAgent = await makeAgent('PI')
  services.config.updateHarness('PI', { enabled: false })
  const disabled = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('agent-disabled') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: key('agent-disabled-input'),
        body: 'Inspect with disabled PI agent',
        target: { kind: 'agent', id: piAgent.id, version: piAgent.version },
        route: 'task',
        intent: 'inspect',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(disabled.statusCode, 422, disabled.body)
  assert.equal(disabled.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(disabled.json().error.details.reason, 'harness_disabled')
  const conversations = await app.inject({ method: 'GET', url: '/api/v1/conversations?limit=20' })
  assert.equal(conversations.statusCode, 200, conversations.body)
  assert.equal(conversations.json().data.items.length, 0, 'pre-submit rejections must not enqueue or create conversations')
})

test('Studio read-only Agent plans are downgraded to read-only and cannot execute writes after authorization', async context => {
  const root = makeTempDir('relay-studio-agent-readonly-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'readonly-agent-repo')
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'WEB', name: 'Read Only', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(registered.statusCode, 201, registered.body)
  const project = registered.json().data.project as { id: string }
  const profileResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/profiles',
    headers: { 'idempotency-key': key('readonly-profile') },
    payload: {
      kind: 'agent',
      name: '只读代理',
      bio: '只读核对',
      harness: 'PI',
      modelId: 'mdl-chat',
      permission: 'read',
    },
  })
  assert.equal(profileResponse.statusCode, 201, profileResponse.body)
  const profile = profileResponse.json().data.item as { id: string; version: number }
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('readonly-plan') },
    payload: {
      projectIds: [project.id],
      input: {
        clientId: 'readonly-agent-task',
        body: 'V5_PLAN_MARKER 只读代理尝试写步骤',
        target: { kind: 'agent', id: profile.id, version: profile.version },
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [project.id],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const proposed = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'read-only agent proposed plan',
  )
  assert.ok(proposed.plan.steps.length > 0)
  assert.ok(proposed.plan.steps.every((step: any) => step.access === 'read'))
  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key('readonly-auth') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const done = await waitForView(
    app,
    conversationId,
    (view) => view.plan?.state === 'implemented' && view.activeAttemptIds.length === 0,
    'read-only agent authorized step',
  )
  const executeAttempts = done.attempts.filter((attempt: any) => attempt.configSnapshot.turnMode === 'execute')
  assert.ok(executeAttempts.length > 0)
  for (const attempt of executeAttempts) {
    assert.equal(attempt.configSnapshot.readOnly, true)
    assert.equal(attempt.configSnapshot.access, 'read')
    assert.equal(attempt.outcome, 'completed')
    assert.ok(!fs.existsSync(path.join(attempt.worktree, 'v5-change.txt')))
    assert.ok(!fs.existsSync(path.join(repo, 'v5-change.txt')))
  }
  assert.ok(done.studio.permissions.every((permission: any) => permission.access === 'read'))
})

test('Studio space treeMode=space task execution uses the persisted space worktree and fails clearly when it is missing', async context => {
  const root = makeTempDir('relay-studio-space-worktree-task-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const ORDERS_ENGINE = { kind: 'engine', id: 'eng-pi', version: 1 } as const
  const orders = await registerRepo(app, root, 'ORDERS')
  const projectInfo = services.db
    .prepare('SELECT path, worktree_root FROM projects WHERE id = ?')
    .get(orders.id) as { path: string; worktree_root: string }
  const projectHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: orders.path,
    encoding: 'utf8',
  }).trim()

  const spaceResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    headers: { 'idempotency-key': key('task-space-create') },
    payload: {
      name: '任务独立工作树空间',
      exchangeParentDir: path.join(root, 'exchange-root'),
      members: [{ projectId: orders.id, target: ORDERS_ENGINE, treeMode: 'space' }],
    },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.item
  const spaceMember = space.members[0]
  assert.equal(spaceMember.treeMode, 'space')
  assert.ok(spaceMember.worktree?.worktreePath)
  const spaceWorktree = spaceMember.worktree
  assert.equal(spaceWorktree.baseCommit, projectHead)
  assert.equal(fs.existsSync(path.join(spaceWorktree.worktreePath, '.git')), true)

  const conversation = await createEmptyStudio(app)
  const bound = await app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${conversation.id}/space`,
    headers: { 'idempotency-key': key('task-space-bind') },
    payload: {
      expectedConversationRevision: 0,
      space: { id: space.id, version: space.version },
    },
  })
  assert.equal(bound.statusCode, 200, bound.body)
  assert.equal(bound.json().data.conversation.revision, 1)

  const task = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/inputs`,
    headers: { 'idempotency-key': key('task-space-input') },
    payload: {
      expectedConversationRevision: 1,
      input: {
        clientId: 'space-worktree-task-1',
        body: 'Inspect the repository inside the space worktree',
        target: ORDERS_ENGINE,
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(task.statusCode, 202, task.body)
  const view = await waitForView(
    app,
    conversation.id,
    (current) =>
      current.attempts.length === 1 &&
      current.attempts[0].outcome === 'completed' &&
      current.activeAttemptIds.length === 0,
    'space worktree task',
  )
  const attempt = view.attempts[0]
  assert.equal(attempt.harness, 'PI')
  assert.equal(attempt.worktree, spaceWorktree.worktreePath)
  assert.equal(attempt.baseCommit, spaceWorktree.baseCommit)

  const run = services.db
    .prepare('SELECT worktree, branch, base_commit FROM runs WHERE work_conversation_id = ?')
    .get(conversation.id) as { worktree: string; branch: string; base_commit: string }
  assert.equal(run.worktree, spaceWorktree.worktreePath)
  assert.equal(run.branch, spaceWorktree.branch)
  assert.equal(run.base_commit, spaceWorktree.baseCommit)

  const binding = services.db
    .prepare(
      `SELECT worktree_path, branch, base_commit FROM harness_bindings
       WHERE work_conversation_id = ? AND state = 'active'`,
    )
    .get(conversation.id) as { worktree_path: string; branch: string; base_commit: string }
  assert.equal(binding.worktree_path, spaceWorktree.worktreePath)
  assert.equal(binding.branch, spaceWorktree.branch)
  assert.equal(binding.base_commit, spaceWorktree.baseCommit)

  const worktreeList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: projectInfo.path,
    encoding: 'utf8',
  })
  assert.ok(
    gitWorktreePaths(projectInfo.path).some(
      (entry) => normalizeFsPath(entry) === normalizeFsPath(spaceWorktree.worktreePath),
    ),
  )
  assert.ok(worktreeList.includes(`branch refs/heads/${spaceWorktree.branch}`))
  const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)'], {
    cwd: projectInfo.path,
    encoding: 'utf8',
  })
  assert.equal(refs.includes('refs/heads/matrix/v5/'), false)
  assert.equal(
    gitWorktreePaths(projectInfo.path).length,
    2,
    'only the main worktree plus the space worktree should exist',
  )

  // Removing the space worktree must fail clearly instead of falling back to
  // the project root or creating an unrelated per-binding worktree.
  fs.rmSync(spaceWorktree.worktreePath, { recursive: true, force: true })
  const missingTask = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/inputs`,
    headers: { 'idempotency-key': key('task-space-missing') },
    payload: {
      expectedConversationRevision: view.conversation.revision,
      input: {
        clientId: 'space-worktree-task-missing',
        body: 'This task must not run after the space worktree disappears',
        target: ORDERS_ENGINE,
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(missingTask.statusCode, 202, missingTask.body)
  const missingReceipt = missingTask.json().data.receipt
  const reason = await waitForRejectedInput(app, conversation.id, missingReceipt.inputId)
  assert.match(reason, /工作树/)
  assert.match(reason, /缺失|无效/)
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM runs WHERE work_conversation_id = ?')
        .get(conversation.id) as { count: number | bigint }).count,
    ),
    1,
    'no new run may be created after the space worktree is missing',
  )
})

test('Studio forked conversation task execution uses the fork worktree instead of source worktrees', async context => {
  const root = makeTempDir('relay-studio-fork-worktree-task-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const ORDERS_ENGINE = { kind: 'engine', id: 'eng-pi', version: 1 } as const
  const MODEL_CHAT = { kind: 'model', id: 'mdl-chat', version: 1 } as const
  const orders = await registerRepo(app, root, 'ORDERS')
  const projectInfo = services.db
    .prepare('SELECT path, worktree_root FROM projects WHERE id = ?')
    .get(orders.id) as { path: string; worktree_root: string }
  const spaceResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    headers: { 'idempotency-key': key('fork-wt-space') },
    payload: {
      name: '派生来源空间',
      exchangeParentDir: path.join(root, 'exchange-root'),
      members: [{ projectId: orders.id, target: ORDERS_ENGINE, treeMode: 'space' }],
    },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.item
  const spaceWorktree = space.members[0].worktree
  assert.ok(spaceWorktree?.worktreePath)

  const source = await createEmptyStudio(app, { projectIds: [orders.id] })
  const reply = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${source.id}/inputs`,
    headers: { 'idempotency-key': key('fork-src-reply') },
    payload: {
      expectedConversationRevision: 0,
      input: {
        clientId: 'fork-worktree-src-reply',
        body: '准备派生任务',
        target: MODEL_CHAT,
        route: 'reply',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(reply.statusCode, 202, reply.body)
  const completed = await waitForReplyGeneration(app, source.id, 'fork-worktree-src-reply')
  assert.equal(completed.generation.state, 'completed')
  const replyRevision = Number(
    (services.db
      .prepare('SELECT revision FROM work_conversations WHERE id = ?')
      .get(source.id) as { revision: number | bigint }).revision,
  )
  const bound = await app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${source.id}/space`,
    headers: { 'idempotency-key': key('fork-wt-bind') },
    payload: {
      expectedConversationRevision: replyRevision,
      space: { id: space.id, version: space.version },
    },
  })
  assert.equal(bound.statusCode, 200, bound.body)
  const sourceRevision = Number(
    (services.db
      .prepare('SELECT revision FROM work_conversations WHERE id = ?')
      .get(source.id) as { revision: number | bigint }).revision,
  )
  assert.equal(sourceRevision, replyRevision + 1)
  const maxSeq = Number(
    (services.db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?',
      )
      .get(source.id) as { seq: number | bigint }).seq,
  )
  assert.ok(maxSeq >= 2)

  const forkResponse = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${source.id}/forks`,
    headers: { 'idempotency-key': key('fork-wt-real') },
    payload: { expectedConversationRevision: sourceRevision, throughSeq: maxSeq },
  })
  assert.equal(forkResponse.statusCode, 201, forkResponse.body)
  const fork = forkResponse.json().data
  const forkId = fork.conversation.id as string
  assert.equal(fork.conversation.spaceId, space.id)
  assert.equal(fork.worktrees.length, 1)
  const forkWorktree = fork.worktrees[0]
  assert.match(forkWorktree.branch, /^matrix\/fork\//)
  assert.ok(forkWorktree.branch.startsWith(`matrix/fork/${forkId.toLowerCase()}/`))
  assert.equal(fs.existsSync(path.join(forkWorktree.worktreePath, '.git')), true)
  assert.equal(forkWorktree.memberId, fork.members[0].id)
  assert.notEqual(normalizeFsPath(forkWorktree.worktreePath), normalizeFsPath(spaceWorktree.worktreePath))
  assert.notEqual(forkWorktree.branch, spaceWorktree.branch)

  const task = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${forkId}/inputs`,
    headers: { 'idempotency-key': key('fork-worktree-task') },
    payload: {
      expectedConversationRevision: fork.conversation.revision,
      input: {
        clientId: 'fork-worktree-task-1',
        body: 'Inspect the repository from the fork worktree',
        target: ORDERS_ENGINE,
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(task.statusCode, 202, task.body)
  const view = await waitForView(
    app,
    forkId,
    (current) =>
      current.attempts.length === 1 &&
      current.attempts[0].outcome === 'completed' &&
      current.activeAttemptIds.length === 0,
    'fork worktree task',
  )
  const attempt = view.attempts[0]
  assert.equal(attempt.harness, 'PI')
  assert.equal(attempt.worktree, forkWorktree.worktreePath)
  assert.equal(attempt.baseCommit, forkWorktree.baseCommit)
  assert.notEqual(attempt.worktree, projectInfo.path)
  assert.notEqual(
    normalizeFsPath(attempt.worktree),
    normalizeFsPath(spaceWorktree.worktreePath),
  )

  const forkRun = services.db
    .prepare('SELECT worktree, branch FROM runs WHERE work_conversation_id = ?')
    .get(forkId) as { worktree: string; branch: string }
  assert.equal(forkRun.worktree, forkWorktree.worktreePath)
  assert.equal(forkRun.branch, forkWorktree.branch)
  const forkBinding = services.db
    .prepare(
      `SELECT worktree_path, branch FROM harness_bindings
       WHERE work_conversation_id = ? AND state = 'active'`,
    )
    .get(forkId) as { worktree_path: string; branch: string }
  assert.equal(forkBinding.worktree_path, forkWorktree.worktreePath)
  assert.equal(forkBinding.branch, forkWorktree.branch)

  // The source conversation remains untouched and never receives task runs.
  const sourceRuns = Number(
    (services.db
      .prepare('SELECT COUNT(*) AS count FROM runs WHERE work_conversation_id = ?')
      .get(source.id) as { count: number | bigint }).count,
  )
  assert.equal(sourceRuns, 0)
  const sourceBindings = Number(
    (services.db
      .prepare('SELECT COUNT(*) AS count FROM harness_bindings WHERE work_conversation_id = ?')
      .get(source.id) as { count: number | bigint }).count,
  )
  assert.equal(sourceBindings, 0)
  const worktreeList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: projectInfo.path,
    encoding: 'utf8',
  })
  assert.ok(
    gitWorktreePaths(projectInfo.path).some(
      (entry) => normalizeFsPath(entry) === normalizeFsPath(forkWorktree.worktreePath),
    ),
  )
  assert.ok(
    gitWorktreePaths(projectInfo.path).some(
      (entry) => normalizeFsPath(entry) === normalizeFsPath(spaceWorktree.worktreePath),
    ),
  )
  assert.ok(worktreeList.includes(`branch refs/heads/${forkWorktree.branch}`))
  assert.ok(worktreeList.includes(`branch refs/heads/${spaceWorktree.branch}`))
  assert.equal(
    gitWorktreePaths(projectInfo.path).length,
    3,
    'main worktree, source space worktree and fork worktree should exist',
  )
})

test('Studio space treeMode=space authorized plan execution also runs inside the space worktree', async context => {
  const root = makeTempDir('relay-studio-space-worktree-plan-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const ORDERS_ENGINE = { kind: 'engine', id: 'eng-pi', version: 1 } as const
  const orders = await registerRepo(app, root, 'WEB')
  const projectHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: orders.path,
    encoding: 'utf8',
  }).trim()

  const spaceResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    headers: { 'idempotency-key': key('plan-space-create') },
    payload: {
      name: '方案独立工作树空间',
      exchangeParentDir: path.join(root, 'exchange-root'),
      members: [{ projectId: orders.id, target: ORDERS_ENGINE, treeMode: 'space' }],
    },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.item
  const spaceWorktree = space.members[0].worktree
  assert.ok(spaceWorktree?.worktreePath)
  assert.equal(spaceWorktree.baseCommit, projectHead)

  const conversation = await createEmptyStudio(app)
  const bound = await app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${conversation.id}/space`,
    headers: { 'idempotency-key': key('plan-space-bind') },
    payload: {
      expectedConversationRevision: 0,
      space: { id: space.id, version: space.version },
    },
  })
  assert.equal(bound.statusCode, 200, bound.body)

  const task = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/inputs`,
    headers: { 'idempotency-key': key('plan-space-input') },
    payload: {
      expectedConversationRevision: 1,
      input: {
        clientId: 'space-worktree-plan',
        body: 'V5_PLAN_MARKER 修复订单幂等并验证空间工作树',
        target: ORDERS_ENGINE,
        route: 'task',
        intent: 'auto',
        timing: 'auto',
        projectIds: [orders.id],
      },
    },
  })
  assert.equal(task.statusCode, 202, task.body)
  const proposed = await waitForView(
    app,
    conversation.id,
    (view) => view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0,
    'space worktree proposed plan',
  )
  assert.ok(proposed.attempts.length >= 1)
  assert.ok(proposed.attempts.every((attempt: any) => attempt.worktree === spaceWorktree.worktreePath))

  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversation.id}/actions`,
    headers: { 'idempotency-key': key('plan-space-auth') },
    payload: {
      action: 'authorize',
      planId: proposed.plan.id,
      planVersion: proposed.plan.version,
      digest: proposed.plan.digest,
      expectedConversationRevision: proposed.conversation.revision,
    },
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const implemented = await waitForView(
    app,
    conversation.id,
    (view) =>
      view.plan?.state === 'implemented' &&
      view.activeAttemptIds.length === 0,
    'space worktree implemented plan',
  )
  const executeAttempt = implemented.attempts.find(
    (attempt: any) => attempt.configSnapshot?.turnMode === 'execute',
  )
  assert.ok(executeAttempt, 'authorized execute attempt should exist')
  assert.equal(executeAttempt.outcome, 'completed')
  assert.equal(executeAttempt.worktree, spaceWorktree.worktreePath)
  assert.equal(executeAttempt.baseCommit, spaceWorktree.baseCommit)
  const runs = services.db
    .prepare('SELECT worktree, branch FROM runs WHERE work_conversation_id = ?')
    .all(conversation.id) as Array<{ worktree: string; branch: string }>
  assert.ok(runs.length >= 2)
  assert.ok(runs.every((run) => run.worktree === spaceWorktree.worktreePath))
  assert.ok(runs.every((run) => run.branch === spaceWorktree.branch))
})
