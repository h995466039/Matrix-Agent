import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { FastifyInstance } from 'fastify'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { computeNextRunAt, StudioWorkflowService } from '../src/studio/workflows.js'

// Explicit engine target: workflow tests below exercise the PI fixture's
// read-only/plan markers instead of relying on the old silent fallback from
// the DSH Agent profile to the project's first allowed engine.
const AGENT = { kind: 'engine', id: 'eng-pi', version: 1 } as const
const BOT = { kind: 'bot', id: 'bot-release', version: 1 } as const

let sequence = 0

function key(prefix: string): string {
  sequence += 1
  return `${prefix}-${sequence}-${Math.random().toString(36).slice(2, 8)}`
}

function post(app: FastifyInstance, url: string, payload: unknown, idemKey = key('post')) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idemKey },
    payload: payload as Record<string, unknown>,
  })
}

function patch(app: FastifyInstance, url: string, payload: unknown, idemKey = key('patch')) {
  return app.inject({
    method: 'PATCH',
    url,
    headers: { 'idempotency-key': idemKey },
    payload: payload as Record<string, unknown>,
  })
}

function put(app: FastifyInstance, url: string, payload: unknown, idemKey = key('put')) {
  return app.inject({
    method: 'PUT',
    url,
    headers: { 'idempotency-key': idemKey },
    payload: payload as Record<string, unknown>,
  })
}

function del(app: FastifyInstance, url: string, payload: unknown, idemKey = key('del')) {
  return app.inject({
    method: 'DELETE',
    url,
    headers: { 'idempotency-key': idemKey },
    payload: payload as Record<string, unknown>,
  })
}

async function registerRepo(app: FastifyInstance, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI', 'DSH'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string }
}

async function setupStudio(context: { after: (fn: () => Promise<void> | void) => void }, prefix: string) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const service = new StudioWorkflowService({
    db: instance.services.db,
    events: instance.services.events,
    studio: instance.services.studio,
    conversations: instance.services.conversations,
  })
  const orders = await registerRepo(instance.app, root, 'ORDERS')
  const pay = await registerRepo(instance.app, root, 'PAY')
  const spaceResponse = await instance.app.inject({
    method: 'POST',
    url: '/api/v1/spaces',
    payload: { name: '编排空间', brief: 'Tests', projectIds: [orders.id, pay.id] },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.space as { id: string; name: string; projectIds: string[] }
  const conversationResponse = await post(instance.app, '/api/v1/studio/conversations', {})
  assert.equal(conversationResponse.statusCode, 201, conversationResponse.body)
  const conversationId = conversationResponse.json().data.conversation.id as string
  return {
    root,
    instance,
    app: instance.app,
    services: instance.services,
    service,
    orders,
    pay,
    space,
    conversationId,
  }
}

async function attachConversationProjects(
  app: FastifyInstance,
  conversationId: string,
  projectIds: string[],
  purpose = '工作流只读调查',
): Promise<number> {
  const convo = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  assert.equal(convo.statusCode, 200, convo.body)
  const revision = Number(convo.json().data.conversation.revision)
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/projects`,
    headers: { 'idempotency-key': key('attach') },
    payload: { expectedConversationRevision: revision, projectIds, purpose },
  })
  assert.equal(response.statusCode, 200, response.body)
  return Number(response.json().data.conversation.revision)
}

async function runDetail(app: FastifyInstance, runId: string): Promise<any> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/studio/workflow-runs/${runId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function automationRunDetail(
  app: FastifyInstance,
  automationId: string,
  runId: string,
): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automationId}/runs/${runId}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function waitFor<T>(
  probe: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await probe()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  throw new Error(`Timed out waiting for condition; last=${JSON.stringify(last)}`)
}

function localTimeParts(iso: string, timeZone: string): { hour: number; minute: number; weekday: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(iso))
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return { hour: Number(get('hour')), minute: Number(get('minute')), weekday: get('weekday') }
}

test('studio workflow schema includes preview and scheduler linkage columns', async context => {
  const root = makeTempDir('relay-workflows-schema-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { db } = instance.services
  const expected: Record<string, string[]> = {
    studio_workflows: [
      'id', 'name', 'owner_json', 'space_id', 'project_ids_json', 'steps_json', 'version', 'state',
      'created_at', 'updated_at',
    ],
    studio_workflow_runs: [
      'id', 'workflow_id', 'conversation_id', 'goal', 'space_id', 'space_version', 'definition_version',
      'scope_json', 'workers_json', 'approval', 'execute', 'preview', 'preview_reason', 'state',
      'revision', 'steps_json', 'summary', 'error', 'created_at', 'updated_at', 'started_at', 'ended_at',
    ],
    studio_workflow_run_events: [
      'run_id', 'seq', 'revision', 'kind', 'step_id', 'attempt_id', 'time', 'text',
    ],
    studio_automations: [
      'id', 'name', 'owner_json', 'space_id', 'project_ids_json', 'instruction', 'schedule', 'at_time',
      'weekday', 'rrule', 'dtstart', 'time_zone', 'enabled', 'precheck_json', 'timeout_sec', 'reuse', 'retry_max',
      'retry_backoff_sec', 'version', 'next_run_at', 'last_run_at', 'created_at', 'updated_at',
    ],
    studio_automation_runs: [
      'id', 'automation_id', 'definition_version', 'trigger', 'scheduled_at', 'state',
      'precheck_result_json', 'conversation_id', 'turn_id', 'input_id', 'scheduler_kind',
      'scheduler_generation_id', 'preview', 'reused', 'retry_attempt', 'retry_of_run_id', 'error',
      'started_at', 'ended_at', 'created_at', 'updated_at',
    ],
  }
  for (const [table, columns] of Object.entries(expected)) {
    assert.ok(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      `${table} exists`,
    )
    for (const column of columns) {
      assert.ok(
        db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column),
        `${table}.${column} exists`,
      )
    }
  }
})

test('workflow plans preview without dispatch, require a conversation for execute=true, and validate scope/worker', async context => {
  const { app, services, space, orders, pay, conversationId } = await setupStudio(context, 'relay-workflow-plans-')

  const plannedResponse = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '追踪重复退款，核对订单和支付两端并汇总风险',
    spaceId: space.id,
    spaceVersion: 1,
    scope: { mode: 'selected', projectIds: [orders.id, pay.id] },
    workers: { mode: 'auto' },
    approval: 'before_summary',
    execute: false,
  })
  assert.equal(plannedResponse.statusCode, 202, plannedResponse.body)
  const planned = plannedResponse.json().data
  assert.equal(planned.state, 'previewed')
  assert.equal(planned.preview, true)
  assert.equal(planned.executeRequested, false)
  assert.equal(planned.dispatched, false)
  assert.equal(planned.revision, 1)
  assert.match(planned.previewReason, /预演|调度/)

  const plannedRun = await runDetail(app, planned.runId)
  assert.equal(plannedRun.preview, true)
  assert.equal(plannedRun.executionMode, 'preview')
  assert.equal(plannedRun.previewReason, planned.previewReason)
  assert.equal(plannedRun.state, 'previewed')
  assert.equal(plannedRun.execute, false)
  assert.equal(plannedRun.dispatchCount, 0)
  assert.ok(plannedRun.steps.every((step: any) => step.state === 'pending'))
  assert.ok(plannedRun.steps.every((step: any) => step.attempts.length === 0))
  const gatePlan = plannedRun.steps.find((step: any) => step.stepId === 'GATE')
  assert.equal(gatePlan.state, 'pending')
  assert.equal(gatePlan.gate, true)
  assert.ok(
    plannedRun.steps.every(
      (step: any) => step.owner && step.owner.kind === 'agent' && step.owner.id === 'ag-qh',
    ),
    'preview plan steps must carry the planned target owner for review/import',
  )

  const eventsResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${planned.runId}/events`,
  })
  assert.equal(eventsResponse.statusCode, 200, eventsResponse.body)
  const events = eventsResponse.json().data.items as any[]
  assert.deepEqual(events.map((event) => event.kind), ['planning', 'preview'])
  assert.match(events[1].text, /预演模式/)

  // execute=true requires an existing conversation and must not create fake runs/conversations.
  const runCountBefore = (
    services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_runs').get() as { count: number }
  ).count
  const eventCountBefore = (
    services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_run_events').get() as { count: number }
  ).count
  const conversationCountBefore = (
    services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }
  ).count
  const executeNoConversation = await post(app, '/api/v1/studio/workflow-plans', {
    goal: '请求真实执行但不得新建假会话或运行',
    spaceId: space.id,
    scope: { mode: 'all' },
    workers: { mode: 'target', target: { ...AGENT } },
    approval: 'before_summary',
    execute: true,
  })
  assert.equal(executeNoConversation.statusCode, 400, executeNoConversation.body)
  assert.equal(executeNoConversation.json().error.code, 'VALIDATION_ERROR')
  assert.equal(executeNoConversation.json().error.details.field, 'conversationId')
  assert.equal(
    (services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_runs').get() as { count: number })
      .count,
    runCountBefore,
  )
  assert.equal(
    (
      services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_run_events').get() as {
        count: number
      }
    ).count,
    eventCountBefore,
  )
  assert.equal(
    (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number })
      .count,
    conversationCountBefore,
  )

  // Preview runs reject control actions instead of pretending to pause/stop real work.
  const actionAttempt = await post(app, `/api/v1/studio/workflow-runs/${planned.runId}/actions`, {
    revision: 1,
    action: 'stop',
  })
  assert.equal(actionAttempt.statusCode, 422, actionAttempt.body)
  assert.equal(actionAttempt.json().error.code, 'INVALID_STATE_TRANSITION')

  // Scope / worker / validation failures retain structured errors.
  const badProject = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: 'bad project',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: ['PRJ-NOPE'] },
    workers: { mode: 'auto' },
    approval: 'none',
    execute: false,
  })
  assert.equal(badProject.statusCode, 422, badProject.body)
  assert.equal(badProject.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const missingProjectIds = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: 'missing scope',
    spaceId: space.id,
    scope: { mode: 'selected' },
    workers: { mode: 'auto' },
    approval: 'none',
    execute: false,
  })
  assert.equal(missingProjectIds.statusCode, 400, missingProjectIds.body)

  const badWorker = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: 'bad worker',
    spaceId: space.id,
    scope: { mode: 'all' },
    workers: { mode: 'target', target: { kind: 'bot', id: 'missing', version: 1 } },
    approval: 'none',
    execute: false,
  })
  assert.equal(badWorker.statusCode, 422, badWorker.body)

  const draftPreview = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId: null,
    goal: '先在草稿中预演',
    spaceId: space.id,
    scope: { mode: 'all' },
    workers: { mode: 'auto' },
    approval: 'before_summary',
    execute: false,
  })
  assert.equal(draftPreview.statusCode, 202, draftPreview.body)
  const draftRun = await runDetail(app, draftPreview.json().data.runId)
  assert.equal(draftRun.conversationId, null)
  assert.equal(draftRun.dispatchCount, 0)
  assert.equal(draftRun.preview, true)
  const after = services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }
  assert.equal(after.count, conversationCountBefore)

  // Keep the original API behavior when the conversation field is omitted.
  const autoConversation = await post(app, '/api/v1/studio/workflow-plans', {
    goal: '无会话目标',
    spaceId: space.id,
    scope: { mode: 'all' },
    workers: { mode: 'target', target: { ...BOT } },
    approval: 'none',
    execute: false,
  })
  assert.equal(autoConversation.statusCode, 202, autoConversation.body)
  const autoRun = await runDetail(app, autoConversation.json().data.runId)
  assert.match(autoRun.conversationId, /^CNV-/)
  assert.equal(autoRun.preview, true)
  assert.equal(autoRun.dispatchCount, 0)
})

test('workflow plan execute=true dispatches a real scheduler run and waits at before_summary approval gate', async context => {
  const { app, services, space, orders, pay, conversationId } = await setupStudio(
    context,
    'relay-workflow-plan-execute-gate-',
  )
  await attachConversationProjects(app, conversationId, [orders.id, pay.id])

  const planBody = {
    conversationId,
    goal: '追踪重复退款，核对订单和支付两端并汇总风险',
    spaceId: space.id,
    spaceVersion: 1,
    scope: { mode: 'selected', projectIds: [orders.id, pay.id] },
    workers: { mode: 'target', target: { ...AGENT } },
    approval: 'before_summary',
    execute: true,
  }
  const plannedResponse = await post(app, '/api/v1/studio/workflow-plans', planBody)
  assert.equal(plannedResponse.statusCode, 202, plannedResponse.body)
  const created = plannedResponse.json().data
  assert.match(created.runId, /^WF-R-/)
  assert.equal(created.preview, false)
  assert.equal(created.previewReason, null)
  assert.equal(created.executeRequested, true)
  assert.equal(created.dispatched, true)
  assert.equal(created.executionMode, 'scheduler')
  assert.equal(created.revision, 1)
  assert.equal(created.state, 'queued')

  const initial = await runDetail(app, created.runId)
  assert.equal(initial.preview, false)
  assert.equal(initial.execute, true)
  assert.equal(initial.executionMode, 'scheduler')
  assert.equal(initial.workflowId, null)
  assert.equal(initial.approval, 'before_summary')
  assert.equal(initial.conversationId, conversationId)
  assert.deepEqual(
    initial.steps.map((step: any) => step.stepId),
    ['S1', 'S2', 'S3', 'GATE', 'SUM'],
  )
  const initialS1 = initial.steps.find((step: any) => step.stepId === 'S1')
  assert.equal(initialS1.state, 'queued')
  assert.equal(initialS1.attempts.length, 1)
  assert.equal(initialS1.attempts[0].dispatch.route, 'task')
  assert.match(initialS1.attempts[0].dispatch.inputId, /^INP-/)
  assert.match(initialS1.attempts[0].dispatch.turnId, /^TURN-/)
  assert.ok(initial.steps.find((step: any) => step.stepId === 'GATE').gate)
  for (const stepId of ['S2', 'S3', 'GATE', 'SUM']) {
    const step = initial.steps.find((item: any) => item.stepId === stepId)
    assert.equal(step.state, 'pending')
    assert.equal(step.attempts.length, 0)
  }

  const waiting = await waitFor(
    () => runDetail(app, created.runId),
    (detail) =>
      detail.state === 'waiting_decision' &&
      ['S1', 'S2', 'S3'].every(
        (stepId) => detail.steps.find((step: any) => step.stepId === stepId)?.state === 'completed',
      ) &&
      detail.steps.find((step: any) => step.stepId === 'GATE')?.state === 'waiting_decision',
  )
  for (const stepId of ['S1', 'S2', 'S3']) {
    const step = waiting.steps.find((item: any) => item.stepId === stepId)
    assert.equal(step.attempts.length, 1)
    assert.equal(step.attempts[0].state, 'completed')
    assert.match(String(step.output), /只读调查完成/)
    assert.match(step.attempts[0].schedulerAttemptId ?? '', /^ATT-/)
    const realAttempt = services.db
      .prepare('SELECT id FROM run_attempts WHERE id = ?')
      .get(step.attempts[0].schedulerAttemptId) as { id: string } | undefined
    assert.ok(realAttempt)
  }
  const gate = waiting.steps.find((item: any) => item.stepId === 'GATE')
  assert.equal(gate.attempts.length, 1)
  assert.equal(gate.attempts[0].state, 'waiting_decision')
  assert.equal(gate.attempts[0].output, null)
  const sumBeforeDecision = waiting.steps.find((item: any) => item.stepId === 'SUM')
  assert.equal(sumBeforeDecision.state, 'pending')
  assert.equal(sumBeforeDecision.attempts.length, 0, 'before_summary gate must never be auto-approved')
  assert.equal(waiting.state, 'waiting_decision')

  const approveResponse = await post(app, `/api/v1/studio/workflow-runs/${created.runId}/actions`, {
    revision: waiting.revision,
    action: 'approve',
    stepId: 'GATE',
    attemptId: gate.attempts[0].attemptId,
    reason: '同意汇总',
  })
  assert.equal(approveResponse.statusCode, 200, approveResponse.body)
  assert.ok(['queued', 'running'].includes(approveResponse.json().data.state))

  const completed = await waitFor(
    () => runDetail(app, created.runId),
    (detail) => detail.state === 'completed' && detail.steps.every((step: any) => step.state === 'completed'),
  )
  const gateAfter = completed.steps.find((item: any) => item.stepId === 'GATE')
  assert.equal(gateAfter.output.decision, 'approved')
  const sumAfter = completed.steps.find((item: any) => item.stepId === 'SUM')
  assert.match(String(sumAfter.output), /只读调查完成/)
  assert.ok(sumAfter.attempts[0].dispatch?.inputId)
  assert.match(String(completed.summary), /汇总结果与建议/)

  const events = (
    await app.inject({
      method: 'GET',
      url: `/api/v1/studio/workflow-runs/${created.runId}/events?after=0&limit=100`,
    })
  ).json().data.items as any[]
  assert.ok(events.some((event) => event.kind === 'planning'))
  assert.ok(events.some((event) => event.kind === 'dispatch' && event.stepId === 'S1'))
  assert.ok(events.some((event) => event.kind === 'gate' && event.stepId === 'GATE'))
  assert.ok(events.some((event) => event.kind === 'result' && event.stepId === 'S1'))
  assert.ok(events.some((event) => event.kind === 'approve' && event.stepId === 'GATE'))
  assert.ok(events.some((event) => event.kind === 'dispatch' && event.stepId === 'SUM'))

  // Reject path: the gate blocks the summary and terminates without fake completion.
  const secondResponse = await post(app, '/api/v1/studio/workflow-plans', planBody)
  assert.equal(secondResponse.statusCode, 202, secondResponse.body)
  const secondRunId = secondResponse.json().data.runId as string
  const secondWaiting = await waitFor(
    () => runDetail(app, secondRunId),
    (detail) =>
      detail.state === 'waiting_decision' &&
      detail.steps.find((step: any) => step.stepId === 'GATE')?.state === 'waiting_decision',
  )
  const secondGate = secondWaiting.steps.find((step: any) => step.stepId === 'GATE')
  const rejectResponse = await post(app, `/api/v1/studio/workflow-runs/${secondRunId}/actions`, {
    revision: secondWaiting.revision,
    action: 'reject',
    stepId: 'GATE',
    attemptId: secondGate.attempts[0].attemptId,
    reason: '证据不足',
  })
  assert.equal(rejectResponse.statusCode, 200, rejectResponse.body)
  assert.equal(rejectResponse.json().data.state, 'stopped')
  const rejectedRun = await runDetail(app, secondRunId)
  assert.equal(rejectedRun.state, 'stopped')
  assert.equal(rejectedRun.error, '证据不足')
  assert.equal(rejectedRun.steps.find((step: any) => step.stepId === 'GATE').state, 'rejected')
  const rejectedSum = rejectedRun.steps.find((step: any) => step.stepId === 'SUM')
  assert.equal(rejectedSum.state, 'stopped')
  assert.equal(rejectedSum.attempts.length, 0)
})

test('workflow plan execute=true with DSH engine runs all deterministic steps to real completion', async context => {
  const { app, services, space, orders, conversationId } = await setupStudio(
    context,
    'relay-workflow-plan-execute-dsh-',
  )
  await attachConversationProjects(app, conversationId, [orders.id])
  const dsh = { kind: 'engine', id: 'eng-dsh', version: 1 } as const
  const response = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '只读核对订单模块并给出结论',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'target', target: { ...dsh } },
    approval: 'none',
    execute: true,
  })
  assert.equal(response.statusCode, 202, response.body)
  const created = response.json().data
  assert.equal(created.preview, false)
  assert.equal(created.dispatched, true)
  assert.ok(['queued', 'running'].includes(created.state))

  const completed = await waitFor(
    () => runDetail(app, created.runId),
    (detail) => detail.state === 'completed' && detail.steps.every((step: any) => step.state === 'completed'),
  )
  assert.deepEqual(
    completed.steps.map((step: any) => step.stepId),
    ['S1', 'S2', 'SUM'],
  )
  assert.ok(
    completed.steps.every(
      (step: any) => typeof step.output === 'string' && step.output.trim().length > 0,
    ),
    JSON.stringify(completed.steps.map((step: any) => step.output)),
  )
  assert.ok(completed.endedAt)
  assert.match(String(completed.summary), /汇总结果与建议/)

  const s1 = completed.steps.find((step: any) => step.stepId === 'S1')
  const schedulerAttemptId = s1.attempts[0].schedulerAttemptId as string
  const attempt = services.db
    .prepare('SELECT harness, config_snapshot_json FROM run_attempts WHERE id = ?')
    .get(schedulerAttemptId) as { harness: string; config_snapshot_json: string } | undefined
  assert.ok(attempt)
  assert.equal(attempt.harness, 'DSH')
  assert.equal(JSON.parse(attempt.config_snapshot_json).readOnly, true)
})

test('workflow plan execute=true rejects invalid scope/membership/route/fixture targets before creating runs and fails honestly on dispatch failure', async context => {
  const { app, services, root, space, orders, conversationId } = await setupStudio(
    context,
    'relay-workflow-plan-execute-invalid-',
  )
  const web = await registerRepo(app, root, 'WEB')
  const countRuns = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_runs').get() as {
        count: number | bigint
      }).count,
    )
  const countEvents = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_run_events').get() as {
        count: number | bigint
      }).count,
    )
  const runsBefore = countRuns()
  const eventsBefore = countEvents()

  // Conversation has no project membership yet: reject before creating a run.
  const missingMembership = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '缺少会话项目关联',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'target', target: { ...AGENT } },
    approval: 'none',
    execute: true,
  })
  assert.equal(missingMembership.statusCode, 422, missingMembership.body)
  assert.equal(missingMembership.json().error.code, 'TARGET_SCOPE_MISMATCH')
  assert.deepEqual(missingMembership.json().error.details.missingProjects, [orders.id])

  // Project outside the space is rejected by space scope validation.
  const outsideSpace = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '空间外项目',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [web.id] },
    workers: { mode: 'target', target: { ...AGENT } },
    approval: 'none',
    execute: true,
  })
  assert.equal(outsideSpace.statusCode, 422, outsideSpace.body)
  assert.equal(outsideSpace.json().error.code, 'TARGET_SCOPE_MISMATCH')

  // Fixture reply targets cannot count as real execution and must not create a run.
  const fixtureTarget = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: 'fixture 目标',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'target', target: { ...BOT } },
    approval: 'none',
    execute: true,
  })
  assert.equal(fixtureTarget.statusCode, 422, fixtureTarget.body)
  assert.equal(fixtureTarget.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.match(fixtureTarget.json().error.message, /该执行者没有可用于工作流的模型/)

  // Targets with no scheduler-executable route fail before run creation.
  services.db
    .prepare('UPDATE studio_targets SET config_json = ? WHERE kind = ? AND id = ?')
    .run(JSON.stringify({ routes: [] }), 'bot', 'bot-release')
  const unsupportedRoute = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '不支持的路线',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'target', target: { ...BOT } },
    approval: 'none',
    execute: true,
  })
  assert.equal(unsupportedRoute.statusCode, 422, unsupportedRoute.body)
  assert.equal(unsupportedRoute.json().error.code, 'ROUTE_UNSUPPORTED')
  assert.equal(countRuns(), runsBefore)
  assert.equal(countEvents(), eventsBefore)

  // Valid scope, but the real scheduler refuses the harness: the run is created
  // and honestly marked failed with no completed step or fabricated output.
  await attachConversationProjects(app, conversationId, [orders.id])
  const patchProject = await patch(app, `/api/v1/projects/${orders.id}`, {
    allowedHarnesses: ['DSH'],
  })
  assert.equal(patchProject.statusCode, 200, patchProject.body)
  const dispatchFailure = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '真实派发失败不伪造成功',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'target', target: { ...AGENT } },
    approval: 'none',
    execute: true,
  })
  assert.equal(dispatchFailure.statusCode, 202, dispatchFailure.body)
  const failedCreated = dispatchFailure.json().data
  assert.match(failedCreated.runId, /^WF-R-/)
  assert.equal(failedCreated.preview, false)
  assert.equal(failedCreated.dispatched, false)
  assert.equal(failedCreated.state, 'failed')
  assert.equal(countRuns(), runsBefore + 1)
  const failedRun = await runDetail(app, failedCreated.runId)
  assert.equal(failedRun.state, 'failed')
  assert.equal(failedRun.summary, null)
  assert.match(String(failedRun.error), /不允许使用引擎 PI|PI/)
  const failedS1 = failedRun.steps.find((step: any) => step.stepId === 'S1')
  assert.equal(failedS1.state, 'failed')
  assert.equal(failedS1.attempts.length, 1)
  assert.equal(failedS1.attempts[0].state, 'failed')
  assert.equal(failedS1.attempts[0].dispatch, undefined)
  assert.equal(failedS1.output, null)
  assert.equal(failedRun.steps.find((step: any) => step.stepId === 'SUM').state, 'skipped')
  assert.ok(failedRun.steps.every((step: any) => step.state !== 'completed'))
})

test('workflow definitions validate DAG and support versioned CRUD', async context => {
  const { app, services, space, orders, pay, conversationId } = await setupStudio(context, 'relay-workflows-crud-')

  const baseStep = {
    id: 'A',
    title: '调查',
    owner: { ...AGENT },
    projectId: orders.id,
    output: '发现',
    dependsOn: [],
    gate: false,
  }
  const cases: Array<{ name: string; steps: any[] }> = [
    { name: 'empty', steps: [] },
    {
      name: 'cycle',
      steps: [
        { ...baseStep, id: 'A', dependsOn: ['B'] },
        { ...baseStep, id: 'B', dependsOn: ['A'] },
      ],
    },
    { name: 'self', steps: [{ ...baseStep, id: 'A', dependsOn: ['A'] }] },
    { name: 'missing', steps: [{ ...baseStep, id: 'A', dependsOn: ['NOPE'] }] },
    { name: 'duplicate', steps: [{ ...baseStep }, { ...baseStep }] },
  ]
  for (const entry of cases) {
    const response = await post(app, '/api/v1/studio/workflows', {
      name: `invalid-${entry.name}`,
      owner: { ...AGENT },
      projectIds: [orders.id],
      steps: entry.steps,
    })
    assert.equal(response.statusCode, 422, `${entry.name}: ${response.body}`)
    assert.equal(response.json().error.code, 'WORKFLOW_GRAPH_INVALID', entry.name)
  }

  const steps = [
    { ...baseStep, id: 'INV', title: '调查订单', output: '订单调查结果' },
    { ...baseStep, id: 'FIX', title: '回放支付', projectId: pay.id, dependsOn: ['INV'], output: '支付调查结果' },
    { ...baseStep, id: 'GATE', title: '人工审批', projectId: pay.id, dependsOn: ['FIX'], output: '审批意见', gate: true },
  ]
  const createdResponse = await post(app, '/api/v1/studio/workflows', {
    name: '退款排查',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id, pay.id],
    goal: '追踪重复退款',
    steps,
  })
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data.item
  assert.match(created.id, /^WF-/)
  assert.equal(created.version, 1)
  assert.equal(created.state, 'ready')
  assert.equal(created.steps.length, 3)
  assert.equal(created.steps[2].gate, true)
  assert.deepEqual(created.steps[2].dependsOn, ['FIX'])

  const listResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/workflows' })
  assert.equal(listResponse.statusCode, 200, listResponse.body)
  assert.ok(listResponse.json().data.items.some((item: any) => item.id === created.id))

  const getResponse = await app.inject({ method: 'GET', url: `/api/v1/studio/workflows/${created.id}` })
  assert.equal(getResponse.statusCode, 200, getResponse.body)
  const staleUpdate = await patch(app, `/api/v1/studio/workflows/${created.id}`, {
    expectedVersion: 9,
    name: '旧版本',
  })
  assert.equal(staleUpdate.statusCode, 409, staleUpdate.body)
  assert.equal(staleUpdate.json().error.code, 'VERSION_CONFLICT')

  const updatedResponse = await patch(app, `/api/v1/studio/workflows/${created.id}`, {
    expectedVersion: 1,
    name: '退款排查 v2',
    steps,
  })
  assert.equal(updatedResponse.statusCode, 200, updatedResponse.body)
  assert.equal(updatedResponse.json().data.item.version, 2)

  const putResponse = await put(app, `/api/v1/studio/workflows/${created.id}`, {
    expectedVersion: 2,
    name: '退款排查 v3',
  })
  assert.equal(putResponse.statusCode, 200, putResponse.body)
  assert.equal(putResponse.json().data.item.version, 3)

  const staleRun = await post(app, `/api/v1/studio/workflows/${created.id}/runs`, {
    expectedVersion: 2,
    conversationId,
  })
  assert.equal(staleRun.statusCode, 409, staleRun.body)
  assert.equal(staleRun.json().error.code, 'VERSION_CONFLICT')

  // Missing conversation project members are explained; scope is not auto-expanded.
  const missingMember = await post(app, `/api/v1/studio/workflows/${created.id}/runs`, {
    expectedVersion: 3,
    conversationId,
  })
  assert.equal(missingMember.statusCode, 422, missingMember.body)
  assert.equal(missingMember.json().error.code, 'TARGET_SCOPE_MISMATCH')
  assert.match(missingMember.json().error.message, /未关联|项目/)
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_runs').get().count, 0)

  // Even after authorizing only one project, a run requiring another project is rejected.
  await attachConversationProjects(app, conversationId, [orders.id])
  const partialScope = await post(app, `/api/v1/studio/workflows/${created.id}/runs`, {
    expectedVersion: 3,
    conversationId,
  })
  assert.equal(partialScope.statusCode, 422, partialScope.body)
  assert.equal(partialScope.json().error.code, 'TARGET_SCOPE_MISMATCH')
  const partialMembers = services.db
    .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
    .all(conversationId) as Array<{ project_id: string }>
  assert.deepEqual(
    partialMembers.map((member) => member.project_id),
    [orders.id],
  )
  assert.equal(
    services.db.prepare('SELECT COUNT(*) AS count FROM studio_workflow_runs').get().count,
    0,
  )

  // A workflow definition cannot declare steps outside its own declared project scope.
  const outsideDeclaredScope = await post(app, '/api/v1/studio/workflows', {
    name: '越权定义',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    steps: [
      {
        ...baseStep,
        id: 'OUT',
        projectId: pay.id,
        owner: { ...AGENT },
        output: '不应通过',
        dependsOn: [],
        gate: false,
      },
    ],
  })
  assert.equal(outsideDeclaredScope.statusCode, 422, outsideDeclaredScope.body)
  assert.equal(outsideDeclaredScope.json().error.code, 'TARGET_SCOPE_MISMATCH')
})

test('manual workflow run dispatches real read-only tasks, keeps human gates and locks definition while active', async context => {
  const { app, services, space, orders, pay, conversationId } = await setupStudio(context, 'relay-workflow-run-')
  await attachConversationProjects(app, conversationId, [orders.id, pay.id])

  const steps = [
    {
      id: 'INV',
      title: '调查订单',
      owner: { ...AGENT },
      projectId: orders.id,
      output: '订单调查结论',
      dependsOn: [],
      gate: false,
    },
    {
      id: 'GATE',
      title: '人工审批',
      owner: { ...AGENT },
      projectId: pay.id,
      output: '审批意见',
      dependsOn: ['INV'],
      gate: true,
    },
    {
      id: 'FIX',
      title: '调查支付',
      owner: { ...AGENT },
      projectId: pay.id,
      output: '支付调查结论',
      dependsOn: ['GATE'],
      gate: false,
    },
  ]
  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: '真实受控编排',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id, pay.id],
    goal: '两端只读核对',
    steps,
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item

  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runData = runResponse.json().data
  assert.match(runData.runId, /^WF-R-/)
  assert.equal(runData.preview, false)
  assert.equal(runData.executionMode, 'scheduler')
  assert.equal(runData.revision, 1)
  assert.ok(['queued', 'running'].includes(runData.state), runData.state)
  assert.equal(runData.steps[0].state, 'queued')
  const initialDispatch = runData.steps[0].attempts[0].dispatch
  assert.ok(initialDispatch)
  assert.equal(initialDispatch.route, 'task')
  assert.match(initialDispatch.inputId, /^INP-/)
  assert.match(initialDispatch.turnId, /^TURN-/)

  // Definition is locked while the run is active (queued/waiting).
  const lockedUpdate = await patch(app, `/api/v1/studio/workflows/${definition.id}`, {
    expectedVersion: definition.version,
    name: '不应写入',
  })
  assert.equal(lockedUpdate.statusCode, 409, lockedUpdate.body)
  assert.equal(lockedUpdate.json().error.code, 'RESOURCE_IN_USE')

  const waiting = await waitFor(
    () => runDetail(app, runData.runId),
    (detail) =>
      detail.state === 'waiting_decision' &&
      detail.steps.find((step: any) => step.stepId === 'INV').state === 'completed',
  )
  const inv = waiting.steps.find((step: any) => step.stepId === 'INV')
  assert.equal(inv.attempts.length, 1)
  assert.equal(inv.attempts[0].state, 'completed')
  assert.match(String(inv.output), /只读调查完成/)
  assert.equal(waiting.steps.find((step: any) => step.stepId === 'GATE').state, 'waiting_decision')
  const fixBefore = waiting.steps.find((step: any) => step.stepId === 'FIX')
  assert.equal(fixBefore.state, 'pending')
  assert.equal(fixBefore.attempts.length, 0)

  // The INV output is backed by a real scheduler attempt reply in the conversation.
  assert.match(inv.attempts[0].schedulerAttemptId ?? '', /^ATT-/)
  const realAttempt = services.db
    .prepare('SELECT id FROM run_attempts WHERE id = ?')
    .get(inv.attempts[0].schedulerAttemptId) as { id: string } | undefined
  assert.ok(realAttempt)
  const realReply = services.db
    .prepare(
      `SELECT body FROM work_conversation_items
       WHERE work_conversation_id = ? AND source_type = 'attempt_reply' AND source_id = ?
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(conversationId, realAttempt!.id) as { body: string | null } | undefined
  assert.match(String(realReply?.body ?? ''), /只读调查完成/)

  const gate = waiting.steps.find((step: any) => step.stepId === 'GATE')
  const approveResponse = await post(app, `/api/v1/studio/workflow-runs/${runData.runId}/actions`, {
    revision: waiting.revision,
    action: 'approve',
    stepId: 'GATE',
    attemptId: gate.attempts[0].attemptId,
    reason: '同意继续只读调查',
  })
  assert.equal(approveResponse.statusCode, 200, approveResponse.body)
  const approved = approveResponse.json().data
  assert.equal(approved.state, 'queued')
  assert.equal(approved.revision, waiting.revision + 1)

  const completed = await waitFor(
    () => runDetail(app, runData.runId),
    (detail) => detail.state === 'completed' && detail.steps.every((step: any) => step.state === 'completed'),
  )
  const gateAfter = completed.steps.find((step: any) => step.stepId === 'GATE')
  assert.deepEqual(gateAfter.output.decision, 'approved')
  const fixAfter = completed.steps.find((step: any) => step.stepId === 'FIX')
  assert.match(String(fixAfter.output), /只读调查完成/)
  assert.match(String(completed.summary), /调查支付|支付调查结论/)
  assert.ok(completed.endedAt)

  const events = (
    await app.inject({
      method: 'GET',
      url: `/api/v1/studio/workflow-runs/${runData.runId}/events?after=0&limit=100`,
    })
  ).json().data.items as any[]
  assert.ok(events.some((event) => event.kind === 'dispatch' && event.stepId === 'INV'))
  assert.ok(events.some((event) => event.kind === 'result' && event.stepId === 'INV'))
  assert.ok(events.some((event) => event.kind === 'gate' && event.stepId === 'GATE'))
  assert.ok(events.some((event) => event.kind === 'approve' && event.stepId === 'GATE'))
  assert.ok(events.some((event) => event.kind === 'dispatch' && event.stepId === 'FIX'))

  // Reject path: gate decision terminates downstream without fabricating work.
  const secondRun = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(secondRun.statusCode, 202, secondRun.body)
  const secondRunId = secondRun.json().data.runId as string
  const secondWaiting = await waitFor(
    () => runDetail(app, secondRunId),
    (detail) =>
      detail.state === 'waiting_decision' &&
      detail.steps.find((step: any) => step.stepId === 'INV').state === 'completed',
  )
  const secondGate = secondWaiting.steps.find((step: any) => step.stepId === 'GATE')
  const rejected = await post(app, `/api/v1/studio/workflow-runs/${secondRunId}/actions`, {
    revision: secondWaiting.revision,
    action: 'reject',
    stepId: 'GATE',
    attemptId: secondGate.attempts[0].attemptId,
    reason: '证据不足',
  })
  assert.equal(rejected.statusCode, 200, rejected.body)
  assert.equal(rejected.json().data.state, 'stopped')
  const afterReject = await runDetail(app, secondRunId)
  assert.equal(afterReject.state, 'stopped')
  assert.equal(afterReject.error, '证据不足')
  assert.equal(afterReject.steps.find((step: any) => step.stepId === 'GATE').state, 'rejected')
  assert.equal(afterReject.steps.find((step: any) => step.stepId === 'FIX').state, 'stopped')
  assert.equal(afterReject.steps.find((step: any) => step.stepId === 'FIX').attempts.length, 0)

  // After completion the definition unlocks for versioned editing.
  const unlocked = await patch(app, `/api/v1/studio/workflows/${definition.id}`, {
    expectedVersion: definition.version,
    name: '真实受控编排 v2',
  })
  assert.equal(unlocked.statusCode, 200, unlocked.body)
  assert.equal(unlocked.json().data.item.version, definition.version + 1)
})

test('manual workflow failure is recorded from the real attempt and retry creates a new scheduler input', async context => {
  const { app, orders, space, conversationId } = await setupStudio(context, 'relay-workflow-retry-')
  await attachConversationProjects(app, conversationId, [orders.id])

  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: '失败与重试',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    goal: '验证失败路径',
    steps: [
      {
        id: 'FAIL',
        title: 'V5_FAIL 调查失败',
        owner: { ...AGENT },
        projectId: orders.id,
        output: '预期失败',
        dependsOn: [],
        gate: false,
      },
      {
        id: 'NEXT',
        title: '后续调查',
        owner: { ...AGENT },
        projectId: orders.id,
        output: '后续输出',
        dependsOn: ['FAIL'],
        gate: false,
      },
    ],
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item

  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runId = runResponse.json().data.runId as string

  const failed = await waitFor(
    () => runDetail(app, runId),
    (detail) => detail.state === 'failed',
  )
  const failedStep = failed.steps.find((step: any) => step.stepId === 'FAIL')
  assert.equal(failedStep.state, 'failed')
  assert.equal(failedStep.attempts.length, 1)
  assert.equal(failedStep.attempts[0].state, 'failed')
  assert.ok(failedStep.attempts[0].dispatch?.inputId)
  assert.ok(failed.endedAt)
  const nextStep = failed.steps.find((step: any) => step.stepId === 'NEXT')
  assert.equal(nextStep.state, 'skipped')
  assert.equal(nextStep.attempts.length, 0)

  const firstInputId = failedStep.attempts[0].dispatch.inputId as string
  const retried = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: failed.revision,
    action: 'retry',
    stepId: 'FAIL',
    attemptId: failedStep.attempts[0].attemptId,
    message: '再次尝试',
  })
  assert.equal(retried.statusCode, 200, retried.body)
  assert.equal(retried.json().data.state, 'queued')
  const failedAgain = await waitFor(
    () => runDetail(app, runId),
    (detail) => detail.state === 'failed' && detail.steps.find((step: any) => step.stepId === 'FAIL').attempts.length === 2,
  )
  const retriedStep = failedAgain.steps.find((step: any) => step.stepId === 'FAIL')
  assert.equal(retriedStep.attempts[1].state, 'failed')
  assert.notEqual(retriedStep.attempts[1].dispatch?.inputId, firstInputId)
  assert.ok(retriedStep.attempts[1].messages.some((entry: any) => entry.text.includes('再次尝试')))
})

test('automations CRUD validates schedule/timezone/target/scope and recomputes nextRunAt', async context => {
  const { app, services, space, orders, pay } = await setupStudio(context, 'relay-automations-crud-')

  const createPayload = {
    name: '工作日回归简报',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '汇总最近一次订单回归的失败用例',
    schedule: 'weekdays',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    timeout: 60,
    reuse: true,
  }
  const createdResponse = await post(app, '/api/v1/studio/automations', createPayload)
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data.item
  assert.match(created.id, /^AU-/)
  assert.equal(created.version, 1)
  assert.equal(created.nextRunAt !== null, true)
  const local = localTimeParts(created.nextRunAt, 'Asia/Shanghai')
  assert.equal(local.hour, 9)
  assert.equal(local.minute, 30)
  assert.ok(!['Sat', 'Sun'].includes(local.weekday))

  const manual = await post(app, '/api/v1/studio/automations', { ...createPayload, schedule: 'manual' })
  assert.equal(manual.statusCode, 201, manual.body)
  assert.equal(manual.json().data.item.nextRunAt, null)

  const weeklyMissing = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    schedule: 'weekly',
  })
  assert.equal(weeklyMissing.statusCode, 400, weeklyMissing.body)

  const weekly = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    schedule: 'weekly',
    weekday: 7,
    at: '10:00',
  })
  assert.equal(weekly.statusCode, 201, weekly.body)
  assert.equal(weekly.json().data.item.weekday, 7)
  assert.equal(localTimeParts(weekly.json().data.item.nextRunAt, 'Asia/Shanghai').weekday, 'Sun')

  const badZone = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    timeZone: 'Mars/Olympus',
  })
  assert.equal(badZone.statusCode, 400, badZone.body)

  const badOwner = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    owner: { kind: 'bot', id: 'bot-release', version: 99 },
  })
  assert.equal(badOwner.statusCode, 422, badOwner.body)

  const badProject = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    projectIds: [pay.id, 'PRJ-NOPE'],
  })
  assert.equal(badProject.statusCode, 422, badProject.body)

  const stalePatch = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 9,
    enabled: false,
  })
  assert.equal(stalePatch.statusCode, 409, stalePatch.body)

  const disabled = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 1,
    enabled: false,
  })
  assert.equal(disabled.statusCode, 200, disabled.body)
  assert.equal(disabled.json().data.item.version, 2)
  assert.equal(disabled.json().data.item.nextRunAt, null)

  // A disabled automation cannot be run formally through the API and leaves no fake run.
  const disabledFormal = await post(app, `/api/v1/studio/automations/${created.id}/runs`, {
    expectedVersion: 2,
    dryRun: false,
    now: '2026-12-23T01:30:00.000Z',
  })
  assert.equal(disabledFormal.statusCode, 422, disabledFormal.body)
  assert.equal(disabledFormal.json().error.code, 'INVALID_STATE_TRANSITION')
  assert.match(disabledFormal.json().error.message, /已停用/)
  assert.equal(
    Number(
      (
        services.db
          .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
          .get(created.id) as { count: number | bigint }
      ).count,
    ),
    0,
  )

  const reenabled = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 2,
    enabled: true,
    schedule: 'daily',
    at: '10:15',
  })
  assert.equal(reenabled.statusCode, 200, reenabled.body)
  const reenabledItem = reenabled.json().data.item
  assert.equal(reenabledItem.version, 3)
  const reenabledLocal = localTimeParts(reenabledItem.nextRunAt, 'Asia/Shanghai')
  assert.equal(reenabledLocal.hour, 10)
  assert.equal(reenabledLocal.minute, 15)

  const dl = await del(app, `/api/v1/studio/automations/${created.id}`, { expectedVersion: 2 })
  assert.equal(dl.statusCode, 409, dl.body)
  const deleted = await del(app, `/api/v1/studio/automations/${created.id}`, { expectedVersion: 3 })
  assert.equal(deleted.statusCode, 200, deleted.body)
  const afterDelete = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${created.id}`,
  })
  assert.equal(afterDelete.statusCode, 404, afterDelete.body)
})

test('custom RRULE automations validate rules, persist normalized schedules and recompute nextRunAt', async context => {
  const { app, space, orders } = await setupStudio(context, 'relay-automations-custom-')
  const basePayload = {
    name: '每月对账与工作日汇总',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '按自定义 RRULE 执行',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    timeout: 60,
  }
  const createdResponse = await post(app, '/api/v1/studio/automations', {
    ...basePayload,
    schedule: 'custom',
    rrule: 'rrule:freq=weekly;byday=mo,we,fr;byhour=9;byminute=30',
    dtstart: '2026-12-21T00:00:00.000Z',
  })
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const created = createdResponse.json().data.item
  assert.equal(created.schedule, 'custom')
  assert.equal(created.rrule, 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=30')
  assert.equal(created.at, '09:30')
  assert.equal(created.weekday, null)
  assert.equal(created.dtstart, '2026-12-21T00:00:00.000Z')
  assert.ok(created.nextRunAt)
  const nextLocal = localTimeParts(created.nextRunAt, 'Asia/Shanghai')
  assert.equal(nextLocal.hour, 9)
  assert.equal(nextLocal.minute, 30)
  assert.ok(['Mon', 'Wed', 'Fri'].includes(nextLocal.weekday))

  const invalidCases: Array<Record<string, unknown>> = [
    { schedule: 'custom' },
    { schedule: 'custom', rrule: 'FREQ=SECONDLY' },
    { schedule: 'custom', rrule: 'BYHOUR=9' },
    { schedule: 'custom', rrule: 'FREQ=DAILY;COUNT=2;UNTIL=20270101T000000Z' },
    { schedule: 'custom', rrule: 'FREQ=DAILY;BYDAY=XX' },
    { schedule: 'custom', rrule: 'FREQ=DAILY', dtstart: 'not-a-date' },
    { schedule: 'weekdays', at: 'bad-time' },
  ]
  for (const invalid of invalidCases) {
    const response = await post(app, '/api/v1/studio/automations', {
      ...basePayload,
      ...(invalid.schedule === 'weekdays' ? { schedule: 'weekdays' } : {}),
      ...invalid,
    } as Record<string, unknown>, key('custom-invalid'))
    assert.equal(response.statusCode, 400, `${JSON.stringify(invalid)} -> ${response.body}`)
  }

  const updatedResponse = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 1,
    rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=15',
  })
  assert.equal(updatedResponse.statusCode, 200, updatedResponse.body)
  const updated = updatedResponse.json().data.item
  assert.equal(updated.rrule, 'FREQ=DAILY;BYHOUR=10;BYMINUTE=15')
  assert.equal(updated.at, '10:15')
  assert.notEqual(updated.dtstart, created.dtstart)
  const updatedLocal = localTimeParts(updated.nextRunAt, 'Asia/Shanghai')
  assert.equal(updatedLocal.hour, 10)
  assert.equal(updatedLocal.minute, 15)

  const legacyResponse = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 2,
    schedule: 'daily',
    at: '11:45',
  })
  assert.equal(legacyResponse.statusCode, 200, legacyResponse.body)
  const legacy = legacyResponse.json().data.item
  assert.equal(legacy.schedule, 'daily')
  assert.equal(legacy.rrule, null)
  assert.equal(legacy.dtstart, null)
  assert.equal(legacy.at, '11:45')
  const legacyLocal = localTimeParts(legacy.nextRunAt, 'Asia/Shanghai')
  assert.equal(legacyLocal.hour, 11)
  assert.equal(legacyLocal.minute, 45)
})

test('automation runs: previews never execute, real precheck gates formal runs, formal runs use the real scheduler and reuse conversations', async context => {
  const { app, services, space, orders, pay } = await setupStudio(context, 'relay-automation-runs-')
  const countConversations = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count,
    )
  const initialConversations = countConversations()

  const precheckResponse = await post(app, '/api/v1/studio/automations', {
    name: '预检任务',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '执行预检',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    precheck: { command: 'echo ok' },
    reuse: true,
  })
  assert.equal(precheckResponse.statusCode, 201, precheckResponse.body)
  const precheckAutomation = precheckResponse.json().data.item

  const previewResponse = await post(app, `/api/v1/studio/automations/${precheckAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: true,
    now: '2026-12-23T01:30:00.000Z',
  })
  assert.equal(previewResponse.statusCode, 202, previewResponse.body)
  const preview = previewResponse.json().data
  assert.equal(preview.state, 'previewed')
  assert.equal(preview.preview, true)
  assert.equal(preview.conversationId, null)
  assert.equal(preview.turnId, null)
  assert.equal(preview.inputId, null)
  assert.equal(preview.generationId, null)
  assert.equal(preview.precheckResult, null)
  assert.equal(countConversations(), initialConversations)

  const precheckFormal = await post(app, `/api/v1/studio/automations/${precheckAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:31:00.000Z',
  })
  assert.equal(precheckFormal.statusCode, 202, precheckFormal.body)
  const precheckRun = precheckFormal.json().data
  // The real precheck passes, then the fixture BOT target fails the formal run.
  assert.equal(precheckRun.state, 'failed')
  assert.equal(precheckRun.preview, false)
  assert.equal(precheckRun.precheckResult.exitCode, 0)
  assert.equal(precheckRun.precheckResult.timedOut, false)
  assert.ok(precheckRun.precheckResult.durationMs >= 0)
  assert.match(precheckRun.precheckResult.stdout, /ok/)
  assert.match(precheckRun.error, /该执行者没有可用于工作流的模型/)
  assert.equal(precheckRun.conversationId, null)
  assert.equal(countConversations(), initialConversations)

  const duplicatePrecheck = await post(app, `/api/v1/studio/automations/${precheckAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:31:00.000Z',
  })
  assert.equal(duplicatePrecheck.statusCode, 202, duplicatePrecheck.body)
  assert.equal(duplicatePrecheck.json().data.runId, precheckRun.runId)
  assert.equal(duplicatePrecheck.json().data.precheckResult.exitCode, 0)

  // Fixture reply targets are demo templates and must never count as real success.
  const fixtureAutomationResponse = await post(app, '/api/v1/studio/automations', {
    name: 'fixture 演示任务',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '汇总最近一次订单回归的失败用例',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    reuse: true,
  })
  assert.equal(fixtureAutomationResponse.statusCode, 201, fixtureAutomationResponse.body)
  const fixtureAutomation = fixtureAutomationResponse.json().data.item
  const fixtureFormal = await post(app, `/api/v1/studio/automations/${fixtureAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-24T01:30:00.000Z',
  })
  assert.equal(fixtureFormal.statusCode, 202, fixtureFormal.body)
  const fixtureRun = fixtureFormal.json().data
  assert.equal(fixtureRun.state, 'failed')
  assert.equal(fixtureRun.preview, false)
  assert.match(fixtureRun.error, /该执行者没有可用于工作流的模型/)
  assert.equal(fixtureRun.conversationId, null)
  assert.equal(fixtureRun.generationId, null)
  assert.equal(countConversations(), initialConversations)

  // Agent owner uses the real controlled read-only task scheduler.
  const agentAutomationResponse = await post(app, '/api/v1/studio/automations', {
    name: '订单真实调查',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单重复退款路径',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    reuse: true,
  })
  assert.equal(agentAutomationResponse.statusCode, 201, agentAutomationResponse.body)
  const agentAutomation = agentAutomationResponse.json().data.item
  const firstResponse = await post(app, `/api/v1/studio/automations/${agentAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-24T02:30:00.000Z',
  })
  assert.equal(firstResponse.statusCode, 202, firstResponse.body)
  const first = firstResponse.json().data
  assert.equal(first.state, 'queued')
  assert.equal(first.preview, false)
  assert.equal(first.schedulerKind, 'task')
  assert.match(first.inputId, /^INP-/)
  assert.equal(first.generationId, null)
  assert.match(first.conversationId, /^CNV-/)
  assert.match(first.turnId, /^TURN-/)
  assert.equal(first.reused, false)
  assert.equal(countConversations(), initialConversations + 1)

  const firstDone = await waitFor(
    () => automationRunDetail(app, agentAutomation.id, first.runId),
    (run) => run.state === 'completed',
  )
  assert.equal(firstDone.error, null)
  assert.ok(firstDone.endedAt)
  const conversationItems = services.db
    .prepare(
      `SELECT source_type, body FROM work_conversation_items
       WHERE work_conversation_id = ? ORDER BY seq ASC`,
    )
    .all(firstDone.conversationId) as Array<{ source_type: string; body: string }>
  assert.ok(conversationItems.some((item) => item.source_type === 'automation' && item.body.includes('定时任务')))
  assert.ok(
    conversationItems.some(
      (item) => item.source_type === 'user_input' && item.body === agentAutomation.instruction,
    ),
  )
  const attemptReply = services.db
    .prepare(
      `SELECT body FROM work_conversation_items
       WHERE work_conversation_id = ? AND source_type = 'attempt_reply'
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(firstDone.conversationId) as { body: string | null } | undefined
  assert.match(String(attemptReply?.body ?? ''), /只读调查完成/)

  const secondResponse = await post(app, `/api/v1/studio/automations/${agentAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    previousRunId: first.runId,
    now: '2026-12-25T01:30:00.000Z',
  })
  assert.equal(secondResponse.statusCode, 202, secondResponse.body)
  const second = secondResponse.json().data
  assert.equal(second.state, 'queued')
  assert.equal(second.reused, true)
  assert.equal(second.conversationId, firstDone.conversationId)
  assert.notEqual(second.turnId, firstDone.turnId)
  const secondDone = await waitFor(
    () => automationRunDetail(app, agentAutomation.id, second.runId),
    (run) => run.state === 'completed',
  )
  assert.equal(secondDone.conversationId, firstDone.conversationId)
  assert.equal(countConversations(), initialConversations + 1)

  // Changing scope (space binding removed) invalidates reuse and opens a fresh conversation.
  const patched = await patch(app, `/api/v1/studio/automations/${agentAutomation.id}`, {
    expectedVersion: 1,
    spaceId: null,
  })
  assert.equal(patched.statusCode, 200, patched.body)
  const thirdResponse = await post(app, `/api/v1/studio/automations/${agentAutomation.id}/runs`, {
    expectedVersion: 2,
    dryRun: false,
    previousRunId: second.runId,
    now: '2026-12-26T01:30:00.000Z',
  })
  assert.equal(thirdResponse.statusCode, 202, thirdResponse.body)
  const third = thirdResponse.json().data
  assert.equal(third.state, 'queued')
  assert.equal(third.reused, false)
  assert.notEqual(third.conversationId, firstDone.conversationId)
  assert.equal(countConversations(), initialConversations + 2)

  // Agent task route refuses multi-project scope instead of widening authorization.
  const multiProject = await post(app, '/api/v1/studio/automations', {
    name: '多项目越权',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id, pay.id],
    instruction: '同时调查两个项目',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
  })
  assert.equal(multiProject.statusCode, 201, multiProject.body)
  const multiRun = await post(
    app,
    `/api/v1/studio/automations/${multiProject.json().data.item.id}/runs`,
    { expectedVersion: 1, dryRun: false, now: '2026-12-24T03:30:00.000Z' },
  )
  assert.equal(multiRun.statusCode, 202, multiRun.body)
  assert.equal(multiRun.json().data.state, 'failed')
  assert.match(multiRun.json().data.error, /一次只支持一个项目/)
  assert.equal(countConversations(), initialConversations + 2)
})

test('automation timeout_sec stops queued work and records failure; delete rejects active runs and cleans run history', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-automation-timeout-')
  const created = await post(app, '/api/v1/studio/automations', {
    name: '超时任务',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: 'V5_SLOW_5000 只读调查订单超时场景',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    timeout: 1,
    reuse: false,
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  assert.equal(automation.timeout, 1)
  const started = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: new Date().toISOString(),
  })
  assert.equal(started.statusCode, 202, started.body)
  const run = started.json().data
  assert.equal(run.state, 'queued')
  assert.equal(run.schedulerKind, 'task')
  assert.match(run.inputId ?? '', /^INP-/)
  assert.match(run.conversationId ?? '', /^CNV-/)

  const activeDelete = await del(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 1,
  })
  assert.equal(activeDelete.statusCode, 409, activeDelete.body)
  assert.equal(activeDelete.json().error.code, 'RESOURCE_IN_USE')
  assert.ok((activeDelete.json().error.details.activeRunIds as string[]).includes(run.runId))
  assert.ok(services.db.prepare('SELECT 1 AS ok FROM studio_automations WHERE id = ?').get(automation.id))
  assert.ok(services.db.prepare('SELECT 1 AS ok FROM studio_automation_runs WHERE id = ?').get(run.runId))

  const timedOut = await waitFor(
    () => automationRunDetail(app, automation.id, run.runId),
    (detail) => detail.state === 'failed',
    10_000,
  )
  assert.equal(timedOut.state, 'failed')
  assert.match(timedOut.error ?? '', /执行超时/)
  assert.match(timedOut.error ?? '', /1 秒/)
  assert.match(timedOut.error ?? '', /不会记为成功/)
  assert.ok(timedOut.endedAt)
  assert.equal(timedOut.conversationId, run.conversationId)

  const stopped = await waitFor(
    () => {
      const input = services.db
        .prepare('SELECT state FROM user_input_queue WHERE id = ?')
        .get(run.inputId) as { state: string } | undefined
      const pending = Number(
        (
          services.db
            .prepare(
              "SELECT COUNT(*) AS count FROM run_attempts WHERE work_conversation_id = ? AND outcome = 'pending'",
            )
            .get(run.conversationId) as { count: number | bigint }
        ).count,
      )
      const conversation = services.db
        .prepare('SELECT state FROM work_conversations WHERE id = ?')
        .get(run.conversationId) as { state: string } | undefined
      return { inputState: input?.state ?? null, pending, conversationState: conversation?.state ?? null }
    },
    (state) => state.pending === 0 && state.inputState !== 'accepted' && state.inputState !== 'queued',
    5_000,
  )
  assert.equal(stopped.pending, 0)
  assert.ok(
    stopped.conversationState === 'paused' || stopped.inputState === 'canceled',
    `expected timeout to pause the conversation or cancel the queued input: ${JSON.stringify(stopped)}`,
  )

  const runRow = services.db
    .prepare('SELECT state, error FROM studio_automation_runs WHERE id = ?')
    .get(run.runId) as { state: string; error: string | null }
  assert.equal(runRow.state, 'failed')
  assert.match(runRow.error ?? '', /执行超时/)

  const deleted = await del(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 1,
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(
    Number(
      (
        services.db
          .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
          .get(automation.id) as { count: number | bigint }
      ).count,
    ),
    0,
  )
})

test('workflow reply steps using fixture template models are rejected and never marked successful', async context => {
  const { app, services, space, orders, conversationId } = await setupStudio(context, 'relay-workflow-fixture-')
  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: 'fixture 回复步骤',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    goal: '不应把夹具模板当真实成功',
    steps: [
      {
        id: 'REPLY',
        title: '模板回复',
        owner: { ...BOT },
        projectId: orders.id,
        output: '演示结果',
        dependsOn: [],
        gate: false,
      },
    ],
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item
  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const run = await runDetail(app, runResponse.json().data.runId)
  assert.equal(run.state, 'failed')
  const step = run.steps[0]
  assert.equal(step.state, 'failed')
  assert.match(step.error, /该执行者没有可用于工作流的模型/)
  assert.equal(step.output, null)
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_generations WHERE cid = ?')
        .get(conversationId) as { count: number }).count,
    ),
    0,
  )
})

test('single-step failed workflow accepts explicit retry, rejects stale revision, and idempotent replay adds no attempt', async context => {
  const { app, space, orders, conversationId } = await setupStudio(context, 'relay-workflow-single-retry-')
  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: '单步失败手动重试',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    goal: '验证终态单步失败的手动重试边界',
    steps: [
      {
        id: 'FAIL',
        title: '单步失败',
        owner: { ...BOT },
        projectId: orders.id,
        output: '预期本次失败',
        dependsOn: [],
        gate: false,
      },
    ],
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item
  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runId = runResponse.json().data.runId as string
  const failed = await runDetail(app, runId)
  assert.equal(failed.state, 'failed')
  const first = failed.steps[0]
  assert.equal(first.state, 'failed')
  assert.equal(first.attempts.length, 1)

  // Stale revision must conflict and never create a duplicate attempt.
  const stale = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: failed.revision - 1,
    action: 'retry',
    stepId: 'FAIL',
    attemptId: first.attempts[0].attemptId,
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  assert.equal((await runDetail(app, runId)).steps[0].attempts.length, 1)

  // Terminal failed runs still allow an explicit manual retry of their failed step.
  const retryBody = {
    revision: failed.revision,
    action: 'retry',
    stepId: 'FAIL',
    attemptId: first.attempts[0].attemptId,
    message: '再次尝试',
  }
  const retryKey = key('retry-single')
  const retried = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, retryBody, retryKey)
  assert.equal(retried.statusCode, 200, retried.body)
  assert.equal(retried.json().data.state, 'failed')
  const afterRetry = await runDetail(app, runId)
  assert.equal(afterRetry.state, 'failed')
  assert.equal(afterRetry.steps[0].attempts.length, 2)
  assert.equal(afterRetry.steps[0].attempts[1].state, 'failed')
  assert.ok(afterRetry.steps[0].attempts[1].messages.some((entry: any) => entry.text === '再次尝试'))

  // Replaying the same idempotent request returns the cached result without adding attempt 3.
  const replay = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, retryBody, retryKey)
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(replay.json().data, retried.json().data)
  assert.equal((await runDetail(app, runId)).steps[0].attempts.length, 2)

  // Old revision with a fresh key still conflicts and does not add an attempt.
  const staleAgain = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, retryBody)
  assert.equal(staleAgain.statusCode, 409, staleAgain.body)
  assert.equal((await runDetail(app, runId)).steps[0].attempts.length, 2)
  const events = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/workflow-runs/${runId}/events?after=0&limit=100` })
  ).json().data.items as any[]
  assert.equal(events.filter((event) => event.kind === 'retry').length, 1)
})

test('default resident runtime: scheduling is on by default, can be disabled, manual workflows advance without page polling, and close clears timers', async context => {
  const previous = process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
    else process.env.RELAY_STUDIO_RUNTIME_TICK_MS = previous
  })

  const { app, instance, services, space, orders, conversationId } = await setupStudio(
    context,
    'relay-workflow-runtime-default-',
  )
  const runtimeResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/automations/runtime' })
  assert.equal(runtimeResponse.statusCode, 200, runtimeResponse.body)
  const runtime = runtimeResponse.json().data.runtime
  assert.equal(runtime.scheduleEnabled, true)
  assert.equal(runtime.activation, 'setting')
  assert.equal(runtime.schedulerRunning, true)
  assert.equal(runtime.manualAdvanceEnabled, true)
  assert.equal(runtime.advanceTimerRunning, true)
  assert.equal(runtime.envVar, 'RELAY_STUDIO_RUNTIME_TICK_MS')
  assert.equal(runtime.residentDaemon.running, false)
  assert.match(runtime.note, /按周期触发/)

  // The persisted toggle disables the resident scheduler explicitly.
  const disableResponse = await patch(app, '/api/v1/studio/automations/runtime', { scheduleEnabled: false })
  assert.equal(disableResponse.statusCode, 200, disableResponse.body)
  const disabledRuntime = disableResponse.json().data.runtime
  assert.equal(disabledRuntime.scheduleEnabled, false)
  assert.equal(disabledRuntime.activation, 'disabled')
  assert.equal(disabledRuntime.schedulerRunning, false)

  // A due scheduled rule must not be dispatched while the scheduler is disabled.
  // A due scheduled rule must not be dispatched while opt-in is absent.
  const automationResponse = await post(app, '/api/v1/studio/automations', {
    name: '默认不派发',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '定时调查订单',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
  })
  assert.equal(automationResponse.statusCode, 201, automationResponse.body)
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run('2020-01-01T00:00:00.000Z', automationResponse.json().data.item.id)

  // Manually submitted automation runs also advance in the background without page reads.
  const manualAutomationRun = await post(
    app,
    `/api/v1/studio/automations/${automationResponse.json().data.item.id}/runs`,
    { expectedVersion: 1, dryRun: false, now: '2026-12-24T05:30:00.000Z' },
  )
  assert.equal(manualAutomationRun.statusCode, 202, manualAutomationRun.body)
  assert.equal(manualAutomationRun.json().data.state, 'queued')
  const manualRunId = manualAutomationRun.json().data.runId as string
  await waitFor(
    async () =>
      services.db
        .prepare('SELECT state FROM studio_automation_runs WHERE id = ?')
        .get(manualRunId) as { state: string },
    (row) => row.state === 'completed',
    15_000,
  )

  await attachConversationProjects(app, conversationId, [orders.id])
  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: '后台推进',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    goal: '页面关闭也能推进',
    steps: [
      {
        id: 'ONE',
        title: '第一步只读调查',
        owner: { ...AGENT },
        projectId: orders.id,
        output: '结论一',
        dependsOn: [],
        gate: false,
      },
      {
        id: 'TWO',
        title: '第二步只读调查',
        owner: { ...AGENT },
        projectId: orders.id,
        output: '结论二',
        dependsOn: ['ONE'],
        gate: false,
      },
    ],
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item
  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runId = runResponse.json().data.runId as string

  // Do not call the run detail API here; only the runtime advancement loop may progress it.
  const completedRow = await waitFor(
    async () =>
      services.db
        .prepare('SELECT state, steps_json FROM studio_workflow_runs WHERE id = ?')
        .get(runId) as { state: string; steps_json: string },
    (row) => row.state === 'completed',
    20_000,
  )
  const steps = JSON.parse(completedRow.steps_json) as Array<{ stepId: string; state: string; output: string }>
  assert.ok(steps.every((step) => step.state === 'completed'))
  assert.match(steps[0]!.output, /只读调查完成/)
  assert.match(steps[1]!.output, /只读调查完成/)

  // Give the always-on advancement loop time to run; it must not trigger due rules.
  await new Promise((resolve) => setTimeout(resolve, 900))
  const automationRuns = services.db
    .prepare('SELECT trigger, state FROM studio_automation_runs')
    .all() as Array<{ trigger: string; state: string }>
  assert.equal(automationRuns.length, 1)
  assert.equal(automationRuns[0]!.trigger, 'manual')
  assert.equal(automationRuns[0]!.state, 'completed')

  const service = (instance.app as unknown as { studioWorkflowService: StudioWorkflowService }).studioWorkflowService
  assert.equal(service.runtimeStatus().advanceTimerRunning, true)
  await instance.close()
  const closed = service.runtimeStatus()
  assert.equal(closed.advanceTimerRunning, false)
  assert.equal(closed.schedulerRunning, false)
})

test('opt-in env runtime triggers due automation automatically during app runtime and exposes real status', async context => {
  const previous = process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  process.env.RELAY_STUDIO_RUNTIME_TICK_MS = '150'
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
    else process.env.RELAY_STUDIO_RUNTIME_TICK_MS = previous
  })

  const { app, services, space, orders } = await setupStudio(context, 'relay-workflow-runtime-optin-')
  const runtimeResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/automations/runtime' })
  assert.equal(runtimeResponse.statusCode, 200, runtimeResponse.body)
  const runtime = runtimeResponse.json().data.runtime
  assert.equal(runtime.scheduleEnabled, true)
  assert.equal(runtime.scheduleIntervalMs, 150)
  assert.equal(runtime.activation, 'env-opt-in')
  assert.equal(runtime.schedulerRunning, true)
  assert.equal(runtime.advanceTimerRunning, true)
  assert.equal(runtime.configuredValue, '150')

  const automationResponse = await post(app, '/api/v1/studio/automations', {
    name: '运行时自动触发',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '定时只读调查订单',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    reuse: false,
  })
  assert.equal(automationResponse.statusCode, 201, automationResponse.body)
  const automation = automationResponse.json().data.item
  const dueAt = new Date(Date.now() - 60_000).toISOString()
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, automation.id)

  const triggered = await waitFor(
    async () =>
      services.db
        .prepare('SELECT * FROM studio_automation_runs WHERE automation_id = ?')
        .all(automation.id) as Array<{ id: string; trigger: string; scheduled_at: string; state: string }>,
    (rows) => rows.length >= 1,
    10_000,
  )
  assert.equal(triggered.length, 1)
  assert.equal(triggered[0]!.trigger, 'scheduled')
  assert.equal(triggered[0]!.scheduled_at, dueAt)
  assert.notEqual(triggered[0]!.state, 'completed')
  const completed = await waitFor(
    () => automationRunDetail(app, automation.id, triggered[0]!.id),
    (run) => run.state === 'completed',
    15_000,
  )
  assert.equal(completed.trigger, 'scheduled')

  const updated = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.notEqual(updated.json().data.item.nextRunAt, dueAt)
})

test('repeated concurrent ticks dedupe scheduled automations and never double-submit work', async context => {
  const previous = process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
    else process.env.RELAY_STUDIO_RUNTIME_TICK_MS = previous
  })
  const { app, instance, services, space, orders } = await setupStudio(context, 'relay-workflow-tick-dedupe-')
  const automationResponse = await post(app, '/api/v1/studio/automations', {
    name: '并发 tick 去重',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
  })
  assert.equal(automationResponse.statusCode, 201, automationResponse.body)
  const automation = automationResponse.json().data.item
  const dueAt = '2026-12-23T01:30:00.000Z'
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, automation.id)
  const service = (instance.app as unknown as { studioWorkflowService: StudioWorkflowService }).studioWorkflowService
  const [first, second] = await Promise.all([
    service.tick(new Date(dueAt)),
    service.tick(new Date(dueAt)),
  ])
  assert.equal(first.processed + second.processed, 1)
  assert.equal(first.runs.length + second.runs.length, 1)
  const rows = services.db
    .prepare('SELECT * FROM studio_automation_runs WHERE automation_id = ?')
    .all(automation.id) as Array<{ id: string; scheduled_at: string; state: string }>
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.scheduled_at, dueAt)
  const third = await service.tick(new Date(dueAt))
  assert.equal(third.processed, 0)
  assert.equal(third.runs.length, 0)
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
        .get(automation.id) as { count: number }).count,
    ),
    1,
  )
  const after = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  assert.equal(after.statusCode, 200, after.body)
  assert.equal(after.json().data.item.nextRunAt, '2026-12-24T01:30:00.000Z')
})

test('computeNextRunAt and tick schedule due automations with the real scheduler', async context => {
  assert.equal(
    computeNextRunAt(
      { schedule: 'weekdays', at: '09:30', timeZone: 'Asia/Shanghai', enabled: true },
      new Date('2026-12-25T02:00:00.000Z'),
    ),
    '2026-12-28T01:30:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      { schedule: 'weekly', at: '09:30', weekday: 0, timeZone: 'Asia/Shanghai', enabled: true },
      new Date('2026-12-23T00:00:00.000Z'),
    ),
    '2026-12-27T01:30:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      { schedule: 'hourly', at: '00:15', timeZone: 'Asia/Shanghai', enabled: true },
      new Date('2026-12-23T01:20:00.000Z'),
    ),
    '2026-12-23T02:15:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      { schedule: 'daily', at: '09:30', timeZone: 'Asia/Shanghai', enabled: false },
      new Date('2026-12-23T00:00:00.000Z'),
    ),
    null,
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:30',
        rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=30',
        dtstart: '2026-12-21T00:00:00.000Z',
        timeZone: 'Asia/Shanghai',
        enabled: true,
      },
      new Date('2026-12-25T02:00:00.000Z'),
    ),
    '2026-12-28T01:30:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=MONTHLY;BYMONTHDAY=31;BYHOUR=9;BYMINUTE=0',
        dtstart: '2026-01-31T00:00:00.000Z',
        timeZone: 'Asia/Shanghai',
        enabled: true,
      },
      new Date('2026-01-31T10:00:00.000Z'),
    ),
    '2026-03-31T01:00:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '00:15',
        rrule: 'FREQ=HOURLY;INTERVAL=2;BYMINUTE=15',
        dtstart: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-01T00:20:00.000Z'),
    ),
    '2026-01-01T02:15:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=DAILY;BYHOUR=9,18;BYMINUTE=0,30',
        dtstart: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-01T10:00:00.000Z'),
    ),
    '2026-01-01T18:00:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:30',
        rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
        dtstart: '2026-03-01T00:00:00.000Z',
        timeZone: 'America/New_York',
        enabled: true,
      },
      new Date('2026-03-07T15:00:00.000Z'),
    ),
    '2026-03-08T13:30:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=DAILY;COUNT=2;BYHOUR=9;BYMINUTE=0',
        dtstart: '2026-01-01T09:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-01T09:00:00.000Z'),
    ),
    '2026-01-02T09:00:00.000Z',
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=DAILY;COUNT=2;BYHOUR=9;BYMINUTE=0',
        dtstart: '2026-01-01T09:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-02T09:00:00.000Z'),
    ),
    null,
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=DAILY;UNTIL=20260103T000000Z;BYHOUR=9;BYMINUTE=0',
        dtstart: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-02T10:00:00.000Z'),
    ),
    null,
  )
  assert.equal(
    computeNextRunAt(
      {
        schedule: 'custom',
        at: '09:00',
        rrule: 'FREQ=SECONDLY',
        dtstart: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        enabled: true,
      },
      new Date('2026-01-01T00:00:00.000Z'),
    ),
    null,
  )

  const { app, services, space, orders } = await setupStudio(context, 'relay-automation-tick-')
  const createResponse = await post(app, '/api/v1/studio/automations', {
    name: '定时回归',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '每日回归',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    reuse: false,
  })
  assert.equal(createResponse.statusCode, 201, createResponse.body)
  const automation = createResponse.json().data.item
  const dueAt = '2026-12-23T01:30:00.000Z'
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, automation.id)

  const ticker = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
  })
  const firstTick = await ticker.tick(new Date(dueAt))
  assert.equal(firstTick.processed, 1)
  assert.equal(firstTick.runs.length, 1)
  assert.equal(firstTick.runs[0].trigger, 'scheduled')
  assert.equal(firstTick.runs[0].state, 'queued')
  assert.equal(firstTick.runs[0].schedulerKind, 'task')
  assert.equal(firstTick.runs[0].scheduledAt, dueAt)
  assert.match(firstTick.runs[0].conversationId ?? '', /^CNV-/)

  const firstRunId = firstTick.runs[0].runId
  const firstRun = await waitFor(
    () => automationRunDetail(app, automation.id, firstRunId),
    (run) => run.state === 'completed',
  )
  assert.equal(firstRun.state, 'completed')

  const afterFirst = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  ).json().data.item
  assert.equal(afterFirst.nextRunAt, '2026-12-24T01:30:00.000Z')
  assert.equal(afterFirst.lastRunAt, dueAt)
  assert.equal(afterFirst.version, 1)

  const secondTick = await ticker.tick(new Date(dueAt))
  assert.equal(secondTick.processed, 0)
  assert.equal(secondTick.runs.length, 0)
  const runCountAfterSecond = Number(
    (
      services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
        .get(automation.id) as { count: number }
    ).count,
  )
  assert.equal(runCountAfterSecond, 1)

  const nextDue = '2026-12-24T01:30:00.000Z'
  const thirdTick = await ticker.tick(new Date(nextDue))
  assert.equal(thirdTick.processed, 1)
  assert.equal(thirdTick.runs[0].scheduledAt, nextDue)
  await waitFor(
    () => automationRunDetail(app, automation.id, thirdTick.runs[0].runId),
    (run) => run.state === 'completed',
  )
  const afterThird = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  ).json().data.item
  assert.equal(afterThird.nextRunAt, '2026-12-25T01:30:00.000Z')
  assert.equal(afterThird.lastRunAt, nextDue)

  const allRuns = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automation.id}/runs`,
  })
  assert.equal(allRuns.statusCode, 200, allRuns.body)
  const items = allRuns.json().data.items as any[]
  assert.equal(items.length, 2)
  assert.ok(items.every((run) => run.trigger === 'scheduled' && run.state === 'completed'))
})

test('manual workflow step with engine owner uses the explicit target harness instead of project order fallback', async context => {
  const { app, services, space, orders, conversationId } = await setupStudio(
    context,
    'relay-workflow-engine-target-',
  )
  await attachConversationProjects(app, conversationId, [orders.id])
  const patchResponse = await patch(app, `/api/v1/projects/${orders.id}`, {
    allowedHarnesses: ['PI', 'DSH'],
  })
  assert.equal(patchResponse.statusCode, 200, patchResponse.body)

  const engineOwner = { kind: 'engine', id: 'eng-dsh', version: 1 } as const
  const definitionResponse = await post(app, '/api/v1/studio/workflows', {
    name: 'DSH explicit workflow',
    owner: { ...engineOwner },
    spaceId: space.id,
    projectIds: [orders.id],
    goal: 'read-only DSH check',
    steps: [
      {
        id: 'DSH-INV',
        title: 'DSH readonly check',
        owner: { ...engineOwner },
        projectId: orders.id,
        output: 'DSH finding',
        dependsOn: [],
        gate: false,
      },
    ],
  })
  assert.equal(definitionResponse.statusCode, 201, definitionResponse.body)
  const definition = definitionResponse.json().data.item
  const runResponse = await post(app, `/api/v1/studio/workflows/${definition.id}/runs`, {
    expectedVersion: definition.version,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runId = runResponse.json().data.runId as string
  const completed = await waitFor(
    () => runDetail(app, runId),
    (detail) => detail.state === 'completed' && detail.steps.every((step: any) => step.state === 'completed'),
  )
  const step = completed.steps[0]
  const schedulerAttemptId = step.attempts[0].schedulerAttemptId as string
  const attempt = services.db
    .prepare('SELECT harness, config_snapshot_json FROM run_attempts WHERE id = ?')
    .get(schedulerAttemptId) as { harness: string; config_snapshot_json: string } | undefined
  assert.ok(attempt)
  assert.equal(attempt.harness, 'DSH')
  assert.equal(JSON.parse(attempt.config_snapshot_json).readOnly, true)
})

test('automation precheck executes in the first project root, never on preview, and passing precheck proceeds to the formal run', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-pass-')
  const ordersRoot = fs.realpathSync.native(
    (services.db.prepare('SELECT path FROM projects WHERE id = ?').get(orders.id) as { path: string }).path,
  )
  const marker = path.join(ordersRoot, 'precheck-marker.txt')
  const created = await post(app, '/api/v1/studio/automations', {
    name: '预检通过',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: {
      command: 'node -e "require(\'fs\').appendFileSync(\'precheck-marker.txt\', \'x\')"',
      timeout: 30,
    },
    reuse: false,
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item

  const preview = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: true,
    now: '2026-12-23T01:30:00.000Z',
  })
  assert.equal(preview.statusCode, 202, preview.body)
  assert.equal(preview.json().data.state, 'previewed')
  assert.equal(preview.json().data.precheckResult, null)
  assert.equal(fs.existsSync(marker), false, 'preview must never execute the precheck command')

  const formal = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:31:00.000Z',
  })
  assert.equal(formal.statusCode, 202, formal.body)
  const run = formal.json().data
  assert.equal(run.state, 'queued')
  assert.equal(run.precheckResult.exitCode, 0)
  assert.equal(run.precheckResult.timedOut, false)
  assert.ok(run.precheckResult.durationMs >= 0)
  assert.equal(run.precheckResult.cwd, ordersRoot)
  assert.match(run.precheckResult.command, /appendFileSync/)
  assert.equal(typeof run.precheckResult.stdout, 'string')
  assert.equal(typeof run.precheckResult.stderr, 'string')
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x')
  assert.match(run.conversationId ?? '', /^CNV-/)

  const completed = await waitFor(
    () => automationRunDetail(app, automation.id, run.runId),
    (detail) => detail.state === 'completed',
  )
  assert.equal(completed.precheckResult.exitCode, 0)
  assert.equal(completed.precheckResult.cwd, ordersRoot)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x', 'precheck must run exactly once per formal run')
  const after = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  assert.equal(after.statusCode, 200, after.body)
  assert.equal(after.json().data.item.lastRunAt, '2026-12-23T01:31:00.000Z')
})

test('failing automation precheck records precheck_failed without creating a conversation; missing project or path fails clearly', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-fail-')
  const countConversations = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count,
    )
  const initialConversations = countConversations()

  const created = await post(app, '/api/v1/studio/automations', {
    name: '预检失败',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(3)"' },
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  const failed = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:32:00.000Z',
  })
  assert.equal(failed.statusCode, 202, failed.body)
  const run = failed.json().data
  assert.equal(run.state, 'precheck_failed')
  assert.equal(run.precheckResult.exitCode, 3)
  assert.equal(run.precheckResult.timedOut, false)
  assert.match(run.error, /预检失败/)
  assert.match(run.error, /3/)
  assert.equal(run.conversationId, null)
  assert.equal(run.turnId, null)
  assert.equal(run.inputId, null)
  assert.equal(countConversations(), initialConversations)
  const stored = services.db
    .prepare('SELECT state, precheck_result_json, error FROM studio_automation_runs WHERE id = ?')
    .get(run.runId) as { state: string; precheck_result_json: string; error: string }
  assert.equal(stored.state, 'precheck_failed')
  assert.equal(JSON.parse(stored.precheck_result_json).exitCode, 3)
  assert.match(stored.error, /预检失败/)
  const after = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  assert.equal(after.json().data.item.lastRunAt, '2026-12-23T01:32:00.000Z')

  // No project: precheck must fail explicitly instead of running in an arbitrary cwd.
  const noProject = await post(app, '/api/v1/studio/automations', {
    name: '无项目预检',
    owner: { ...AGENT },
    spaceId: null,
    projectIds: [],
    instruction: '只读调查',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(0)"' },
  })
  assert.equal(noProject.statusCode, 201, noProject.body)
  const noProjectRun = await post(app, `/api/v1/studio/automations/${noProject.json().data.item.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:33:00.000Z',
  })
  assert.equal(noProjectRun.statusCode, 202, noProjectRun.body)
  const noProjectData = noProjectRun.json().data
  assert.equal(noProjectData.state, 'precheck_failed')
  assert.equal(noProjectData.precheckResult.exitCode, null)
  assert.equal(noProjectData.precheckResult.cwd, null)
  assert.match(noProjectData.error, /项目|工作目录/)
  assert.equal(noProjectData.conversationId, null)
  assert.equal(countConversations(), initialConversations)

  // Missing project path: precheck fails clearly instead of spawning.
  const ordersRoot = fs.realpathSync.native(
    (services.db.prepare('SELECT path FROM projects WHERE id = ?').get(orders.id) as { path: string }).path,
  )
  services.db
    .prepare('UPDATE projects SET path = ? WHERE id = ?')
    .run(path.join(ordersRoot, 'missing-dir'), orders.id)
  const missingPath = await post(app, '/api/v1/studio/automations', {
    name: '路径缺失预检',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(0)"' },
  })
  assert.equal(missingPath.statusCode, 201, missingPath.body)
  const missingPathRun = await post(app, `/api/v1/studio/automations/${missingPath.json().data.item.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:34:00.000Z',
  })
  assert.equal(missingPathRun.statusCode, 202, missingPathRun.body)
  const missingPathData = missingPathRun.json().data
  assert.equal(missingPathData.state, 'precheck_failed')
  assert.equal(missingPathData.precheckResult.exitCode, null)
  assert.match(missingPathData.error, /不存在|不可用/)
  assert.equal(countConversations(), initialConversations)
})

test('automation precheck timeout kills the process tree and records precheck_failed', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-timeout-')
  const ordersRoot = fs.realpathSync.native(
    (services.db.prepare('SELECT path FROM projects WHERE id = ?').get(orders.id) as { path: string }).path,
  )
  const lateMarker = path.join(ordersRoot, 'late-marker.txt')
  const created = await post(app, '/api/v1/studio/automations', {
    name: '预检超时',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: {
      command:
        'node -e "setTimeout(() => { require(\'fs\').writeFileSync(\'late-marker.txt\', \'late\') }, 2500)"',
      timeout: 1,
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  const startedAt = Date.now()
  const timedOut = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:35:00.000Z',
  })
  assert.equal(timedOut.statusCode, 202, timedOut.body)
  const run = timedOut.json().data
  assert.equal(run.state, 'precheck_failed')
  assert.equal(run.precheckResult.timedOut, true)
  assert.equal(run.precheckResult.exitCode, null)
  assert.ok(run.precheckResult.durationMs >= 700, `durationMs=${run.precheckResult.durationMs}`)
  assert.ok(Date.now() - startedAt < 10_000)
  assert.match(run.error, /预检失败/)
  assert.match(run.error, /1 秒/)
  assert.equal(run.conversationId, null)
  // The timed-out child would write this marker at ~2.5s if the tree survived.
  await new Promise((resolve) => setTimeout(resolve, 2200))
  assert.equal(fs.existsSync(lateMarker), false, 'timed-out precheck process tree must be killed')
})

test('duplicate manual automation runs with the same now dedupe and execute precheck only once', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-dedupe-')
  const ordersRoot = fs.realpathSync.native(
    (services.db.prepare('SELECT path FROM projects WHERE id = ?').get(orders.id) as { path: string }).path,
  )
  const marker = path.join(ordersRoot, 'dedupe-marker.txt')
  const created = await post(app, '/api/v1/studio/automations', {
    name: '预检去重',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: {
      command: 'node -e "setTimeout(() => require(\'fs\').appendFileSync(\'dedupe-marker.txt\', \'x\'), 400)"',
      timeout: 30,
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  const payload = {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T02:30:00.000Z',
  }
  const [first, second] = await Promise.all([
    post(app, `/api/v1/studio/automations/${automation.id}/runs`, payload),
    post(app, `/api/v1/studio/automations/${automation.id}/runs`, payload),
  ])
  assert.equal(first.statusCode, 202, first.body)
  assert.equal(second.statusCode, 202, second.body)
  const runId = first.json().data.runId as string
  assert.equal(second.json().data.runId, runId)
  const completed = await waitFor(
    () => automationRunDetail(app, automation.id, runId),
    (detail) => detail.state === 'completed',
  )
  assert.equal(completed.precheckResult.exitCode, 0)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x', 'precheck must not execute twice for the same scheduled_at')
  const replay = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, payload)
  assert.equal(replay.statusCode, 202, replay.body)
  assert.equal(replay.json().data.runId, runId)
  assert.equal(replay.json().data.precheckResult.exitCode, 0)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'x')
})

test('scheduled tick runs automation precheck and updates next_run_at/last_run_at for pass and failure', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-tick-')
  const countConversations = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count,
    )
  const passing = await post(app, '/api/v1/studio/automations', {
    name: '定时预检通过',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '定时只读调查订单',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'echo scheduled-ok' },
    reuse: false,
  })
  assert.equal(passing.statusCode, 201, passing.body)
  const passingAutomation = passing.json().data.item
  const dueAt = '2026-12-23T01:30:00.000Z'
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, passingAutomation.id)
  const ticker = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
  })
  const firstTick = await ticker.tick(new Date(dueAt))
  assert.equal(firstTick.processed, 1)
  assert.equal(firstTick.runs.length, 1)
  const scheduledRun = firstTick.runs[0]!
  assert.equal(scheduledRun.trigger, 'scheduled')
  assert.equal(scheduledRun.scheduledAt, dueAt)
  assert.equal(scheduledRun.state, 'queued')
  assert.equal(scheduledRun.precheckResult?.exitCode, 0)
  assert.match(scheduledRun.precheckResult?.stdout ?? '', /scheduled-ok/)
  const completed = await waitFor(
    () => automationRunDetail(app, passingAutomation.id, scheduledRun.runId),
    (run) => run.state === 'completed',
  )
  assert.equal(completed.precheckResult.exitCode, 0)
  const afterPass = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${passingAutomation.id}` })
  assert.equal(afterPass.statusCode, 200, afterPass.body)
  assert.equal(afterPass.json().data.item.nextRunAt, '2026-12-24T01:30:00.000Z')
  assert.equal(afterPass.json().data.item.lastRunAt, dueAt)

  const conversationsBeforeFailure = countConversations()
  const failing = await post(app, '/api/v1/studio/automations', {
    name: '定时预检失败',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '定时只读调查订单',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(2)"' },
    reuse: false,
  })
  assert.equal(failing.statusCode, 201, failing.body)
  const failingAutomation = failing.json().data.item
  const dueAt2 = '2026-12-23T01:30:00.000Z'
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt2, failingAutomation.id)
  const secondTick = await ticker.tick(new Date(dueAt2))
  assert.equal(secondTick.processed, 1)
  const failedRun = secondTick.runs[0]!
  assert.equal(failedRun.trigger, 'scheduled')
  assert.equal(failedRun.state, 'precheck_failed')
  assert.equal(failedRun.precheckResult?.exitCode, 2)
  assert.match(failedRun.error ?? '', /预检失败/)
  assert.equal(failedRun.conversationId, null)
  assert.equal(countConversations(), conversationsBeforeFailure)
  const afterFail = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${failingAutomation.id}` })
  assert.equal(afterFail.statusCode, 200, afterFail.body)
  assert.equal(afterFail.json().data.item.nextRunAt, '2026-12-24T01:30:00.000Z')
  assert.equal(afterFail.json().data.item.lastRunAt, dueAt2)
})

test('automation precheck env is sanitized so control-plane and provider secrets never leak into output', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-precheck-env-')
  const canaries = {
    RELAY_AUTH_TOKEN: 'canary-relay-auth-token-9f3a',
    MATRIX_STUDIO_KEY_TEST: 'canary-studio-key-7c2b',
    TEST_API_KEY: 'canary-api-key-4d1e',
  }
  const previous = new Map<string, string | undefined>()
  for (const [name, value] of Object.entries(canaries)) {
    previous.set(name, process.env[name])
    process.env[name] = value
  }
  context.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const created = await post(app, '/api/v1/studio/automations', {
    name: '预检环境脱敏',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: {
      command:
        'node -e "console.log(\'A=\' + String(process.env.RELAY_AUTH_TOKEN) + \' B=\' + String(process.env.MATRIX_STUDIO_KEY_TEST) + \' C=\' + String(process.env.TEST_API_KEY))"',
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  const response = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T03:30:00.000Z',
  })
  assert.equal(response.statusCode, 202, response.body)
  const run = response.json().data
  assert.equal(run.state, 'queued')
  assert.equal(run.precheckResult.exitCode, 0)
  const stdout = String(run.precheckResult.stdout ?? '')
  assert.match(stdout, /A=undefined/)
  assert.match(stdout, /B=undefined/)
  assert.match(stdout, /C=undefined/)
  for (const value of Object.values(canaries)) {
    assert.equal(stdout.includes(value), false, `precheck output leaked ${value}`)
    assert.equal(String(run.precheckResult.stderr ?? '').includes(value), false)
  }
  await waitFor(
    () => automationRunDetail(app, automation.id, run.runId),
    (detail) => detail.state === 'completed',
  )
})

test('automation retry settings validate/persist, precheck failure schedules a deduped retry, and failure events are emitted', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-automation-retry-')
  const ordersRoot = fs.realpathSync.native(
    (services.db.prepare('SELECT path FROM projects WHERE id = ?').get(orders.id) as { path: string }).path,
  )
  const flagPath = path.join(ordersRoot, 'retry-flag.txt')
  const precheckCommand = `node -e "process.exit(require('fs').existsSync('retry-flag.txt') ? 0 : 2)"`
  const failureEvents = () =>
    services.db
      .prepare("SELECT payload_json FROM sse_events WHERE event_type = 'studio.automation.failed' ORDER BY seq ASC")
      .all() as Array<{ payload_json: string }>

  const basePayload = {
    name: '预检失败自动重试',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: precheckCommand },
    reuse: false,
  }
  const invalidMax = await post(app, '/api/v1/studio/automations', {
    ...basePayload,
    retryMax: 6,
  })
  assert.equal(invalidMax.statusCode, 400, invalidMax.body)
  const invalidBackoffLow = await post(app, '/api/v1/studio/automations', {
    ...basePayload,
    retryMax: 1,
    retryBackoffSec: 0,
  })
  assert.equal(invalidBackoffLow.statusCode, 400, invalidBackoffLow.body)
  const invalidBackoffHigh = await post(app, '/api/v1/studio/automations', {
    ...basePayload,
    retryMax: 1,
    retryBackoffSec: 3601,
  })
  assert.equal(invalidBackoffHigh.statusCode, 400, invalidBackoffHigh.body)

  const created = await post(app, '/api/v1/studio/automations', {
    ...basePayload,
    retryMax: 1,
    retryBackoffSec: 30,
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  assert.equal(automation.retryMax, 1)
  assert.equal(automation.retryBackoffSec, 30)
  const detail = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  assert.equal(detail.statusCode, 200, detail.body)
  assert.equal(detail.json().data.item.retryMax, 1)
  assert.equal(detail.json().data.item.retryBackoffSec, 30)
  const listed = await app.inject({ method: 'GET', url: '/api/v1/studio/automations' })
  assert.equal(listed.statusCode, 200, listed.body)
  const listedItem = (listed.json().data.items as any[]).find((item) => item.id === automation.id)
  assert.equal(listedItem.retryMax, 1)
  assert.equal(listedItem.retryBackoffSec, 30)

  const patched = await patch(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 1,
    retryBackoffSec: 45,
  })
  assert.equal(patched.statusCode, 200, patched.body)
  assert.equal(patched.json().data.item.version, 2)
  assert.equal(patched.json().data.item.retryMax, 1)
  assert.equal(patched.json().data.item.retryBackoffSec, 45)
  const badPatch = await patch(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 2,
    retryMax: -1,
  })
  assert.equal(badPatch.statusCode, 400, badPatch.body)

  const firstResponse = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 2,
    dryRun: false,
    now: '2026-12-23T01:00:00.000Z',
  })
  assert.equal(firstResponse.statusCode, 202, firstResponse.body)
  const firstRun = firstResponse.json().data
  assert.equal(firstRun.state, 'precheck_failed')
  assert.equal(firstRun.retryAttempt, 0)
  assert.equal(firstRun.retryOfRunId, null)
  assert.match(firstRun.error ?? '', /预检失败/)

  const rowsAfterFailure = services.db
    .prepare('SELECT * FROM studio_automation_runs WHERE automation_id = ? ORDER BY rowid ASC')
    .all(automation.id) as any[]
  assert.equal(rowsAfterFailure.length, 2)
  const retryRow = rowsAfterFailure[1]
  assert.equal(retryRow.trigger, 'retry')
  assert.equal(retryRow.state, 'retry_scheduled')
  assert.equal(Number(retryRow.retry_attempt), 1)
  assert.equal(retryRow.retry_of_run_id, firstRun.runId)
  assert.equal(retryRow.scheduled_at, '2026-12-23T01:00:45.000Z')
  assert.equal(retryRow.preview, 0)

  const eventsAfterFailure = failureEvents()
  assert.equal(eventsAfterFailure.length, 1)
  const failurePayload = JSON.parse(eventsAfterFailure[0]!.payload_json) as Record<string, any>
  assert.equal(failurePayload.automationId, automation.id)
  assert.equal(failurePayload.automationName, '预检失败自动重试')
  assert.equal(failurePayload.runId, firstRun.runId)
  assert.equal(failurePayload.state, 'precheck_failed')
  assert.match(String(failurePayload.error), /预检失败/)
  assert.equal(failurePayload.retryAttempt, 0)
  assert.equal(failurePayload.retryMax, 1)
  assert.equal(failurePayload.retryBackoffSec, 45)
  assert.equal(failurePayload.retryScheduled, true)
  assert.equal(failurePayload.retryRunId, retryRow.id)
  assert.equal(failurePayload.retryScheduledAt, '2026-12-23T01:00:45.000Z')

  const runsList = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automation.id}/runs`,
  })
  assert.equal(runsList.statusCode, 200, runsList.body)
  const listedRetry = (runsList.json().data.items as any[]).find((run) => run.runId === retryRow.id)
  assert.equal(listedRetry.state, 'retry_scheduled')
  assert.equal(listedRetry.retryAttempt, 1)
  assert.equal(listedRetry.retryOfRunId, firstRun.runId)

  const ticker = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
  })
  // Not due yet: no retry is executed or duplicated.
  const earlyTick = await ticker.tick(new Date('2026-12-23T01:00:44.000Z'))
  assert.equal(earlyTick.processed, 0)
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
        .get(automation.id) as { count: number | bigint }).count,
    ),
    2,
  )

  // Make the real precheck pass, then let the scheduler run the due retry.
  fs.writeFileSync(flagPath, 'ok', 'utf8')
  const dueTick = await ticker.tick(new Date('2026-12-23T01:00:45.000Z'))
  assert.equal(dueTick.processed, 1)
  assert.equal(dueTick.runs.length, 1)
  assert.equal(dueTick.runs[0]!.runId, retryRow.id)
  assert.equal(dueTick.runs[0]!.trigger, 'retry')
  assert.equal(dueTick.runs[0]!.retryAttempt, 1)
  assert.equal(dueTick.runs[0]!.retryOfRunId, firstRun.runId)
  assert.equal(dueTick.runs[0]!.state, 'queued')
  assert.equal(dueTick.runs[0]!.precheckResult?.exitCode, 0)
  assert.match(dueTick.runs[0]!.conversationId ?? '', /^CNV-/)

  const completedRetry = await waitFor(
    () => automationRunDetail(app, automation.id, retryRow.id),
    (run) => run.state === 'completed',
  )
  assert.equal(completedRetry.retryAttempt, 1)
  assert.equal(completedRetry.retryOfRunId, firstRun.runId)
  assert.equal(completedRetry.precheckResult?.exitCode, 0)
  assert.equal(failureEvents().length, 1, 'a successful retry must not emit another failure event')
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
        .get(automation.id) as { count: number | bigint }).count,
    ),
    2,
  )

  // Fixture reply target fails honestly and emits a real failed event with no retry scheduled.
  const botAutomation = await post(app, '/api/v1/studio/automations', {
    name: 'fixture 失败事件',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
  })
  assert.equal(botAutomation.statusCode, 201, botAutomation.body)
  const botRun = await post(app, `/api/v1/studio/automations/${botAutomation.json().data.item.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:10:00.000Z',
  })
  assert.equal(botRun.statusCode, 202, botRun.body)
  assert.equal(botRun.json().data.state, 'failed')
  const allEvents = failureEvents()
  assert.equal(allEvents.length, 2)
  const botFailure = JSON.parse(allEvents[1]!.payload_json) as Record<string, any>
  assert.equal(botFailure.state, 'failed')
  assert.equal(botFailure.runId, botRun.json().data.runId)
  assert.equal(botFailure.retryScheduled, false)
  assert.equal(botFailure.retryReason, 'retry_disabled')
  assert.match(String(botFailure.error), /该执行者没有可用于工作流的模型/)
})

test('automation retries stop at retryMax and pending retries are canceled when the automation is disabled', async context => {
  const { app, services, space, orders } = await setupStudio(context, 'relay-automation-retry-limit-')
  const failureEvents = () =>
    services.db
      .prepare("SELECT payload_json FROM sse_events WHERE event_type = 'studio.automation.failed' ORDER BY seq ASC")
      .all() as Array<{ payload_json: string }>

  const exhausted = await post(app, '/api/v1/studio/automations', {
    name: '重试耗尽',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(2)"' },
    retryMax: 1,
    retryBackoffSec: 20,
  })
  assert.equal(exhausted.statusCode, 201, exhausted.body)
  const exhaustedAutomation = exhausted.json().data.item
  const first = await post(app, `/api/v1/studio/automations/${exhaustedAutomation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T02:00:00.000Z',
  })
  assert.equal(first.statusCode, 202, first.body)
  const firstRun = first.json().data
  assert.equal(firstRun.state, 'precheck_failed')
  const retryRow = services.db
    .prepare(
      "SELECT * FROM studio_automation_runs WHERE automation_id = ? AND state = 'retry_scheduled'",
    )
    .get(exhaustedAutomation.id) as any
  assert.ok(retryRow)
  assert.equal(retryRow.scheduled_at, '2026-12-23T02:00:20.000Z')

  const ticker = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
  })
  const dueTick = await ticker.tick(new Date('2026-12-23T02:00:20.000Z'))
  assert.equal(dueTick.processed, 1)
  const retryRun = dueTick.runs[0]!
  assert.equal(retryRun.runId, retryRow.id)
  assert.equal(retryRun.trigger, 'retry')
  assert.equal(retryRun.retryAttempt, 1)
  assert.equal(retryRun.state, 'precheck_failed')
  assert.match(retryRun.error ?? '', /预检失败/)

  const exhaustedRows = services.db
    .prepare('SELECT * FROM studio_automation_runs WHERE automation_id = ? ORDER BY rowid ASC')
    .all(exhaustedAutomation.id) as any[]
  assert.equal(exhaustedRows.length, 2)
  assert.equal(
    exhaustedRows.filter((row) => row.state === 'retry_scheduled').length,
    0,
    'retryMax=1 must not schedule another retry after retry attempt 1 fails',
  )
  const eventsAfterExhausted = failureEvents()
  assert.equal(eventsAfterExhausted.length, 2)
  const exhaustedPayload = JSON.parse(eventsAfterExhausted[1]!.payload_json) as Record<string, any>
  assert.equal(exhaustedPayload.runId, retryRow.id)
  assert.equal(exhaustedPayload.retryAttempt, 1)
  assert.equal(exhaustedPayload.retryScheduled, false)
  assert.equal(exhaustedPayload.retryReason, 'retry_exhausted')
  const noMore = await ticker.tick(new Date('2026-12-23T02:01:00.000Z'))
  assert.equal(noMore.processed, 0)

  const disabledCandidate = await post(app, '/api/v1/studio/automations', {
    name: '停用取消重试',
    owner: { ...AGENT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '只读调查订单',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'node -e "process.exit(2)"' },
    retryMax: 2,
    retryBackoffSec: 300,
  })
  assert.equal(disabledCandidate.statusCode, 201, disabledCandidate.body)
  const candidate = disabledCandidate.json().data.item
  const pendingFailure = await post(app, `/api/v1/studio/automations/${candidate.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T03:00:00.000Z',
  })
  assert.equal(pendingFailure.statusCode, 202, pendingFailure.body)
  assert.equal(pendingFailure.json().data.state, 'precheck_failed')
  const pendingRetry = services.db
    .prepare(
      "SELECT * FROM studio_automation_runs WHERE automation_id = ? AND state = 'retry_scheduled'",
    )
    .get(candidate.id) as any
  assert.ok(pendingRetry)
  assert.equal(pendingRetry.scheduled_at, '2026-12-23T03:05:00.000Z')

  // Scheduled retries are active work: delete must refuse until canceled/completed.
  const activeDelete = await del(app, `/api/v1/studio/automations/${candidate.id}`, {
    expectedVersion: 1,
  })
  assert.equal(activeDelete.statusCode, 409, activeDelete.body)
  assert.equal(activeDelete.json().error.code, 'RESOURCE_IN_USE')
  assert.ok((activeDelete.json().error.details.activeRunIds as string[]).includes(pendingRetry.id))

  const disabled = await patch(app, `/api/v1/studio/automations/${candidate.id}`, {
    expectedVersion: 1,
    enabled: false,
  })
  assert.equal(disabled.statusCode, 200, disabled.body)
  const canceledRetry = services.db
    .prepare('SELECT state, error FROM studio_automation_runs WHERE id = ?')
    .get(pendingRetry.id) as { state: string; error: string | null }
  assert.equal(canceledRetry.state, 'canceled')
  assert.match(canceledRetry.error ?? '', /已停用/)

  // The scheduler must not execute a retry for a disabled automation.
  const disabledTick = await ticker.tick(new Date('2026-12-23T03:05:00.000Z'))
  assert.equal(disabledTick.processed, 0)
  const candidateRows = services.db
    .prepare('SELECT state, trigger FROM studio_automation_runs WHERE automation_id = ? ORDER BY rowid ASC')
    .all(candidate.id) as Array<{ state: string; trigger: string }>
  assert.equal(candidateRows.length, 2)
  assert.equal(candidateRows.filter((row) => row.trigger === 'retry').length, 1)
  assert.equal(candidateRows.some((row) => row.state === 'retry_scheduled'), false)

  const deleted = await del(app, `/api/v1/studio/automations/${candidate.id}`, {
    expectedVersion: 2,
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(
    Number(
      (services.db
        .prepare('SELECT COUNT(*) AS count FROM studio_automation_runs WHERE automation_id = ?')
        .get(candidate.id) as { count: number | bigint }).count,
    ),
    0,
  )
})

test('automation runtime counts pending retries and supports idempotent single-retry cancellation', async context => {
  const { app, services, space, orders } = await setupStudio(
    context,
    'relay-automation-cancel-retry-',
  )

  async function createPendingRetry(name: string, now: string) {
    const created = await post(app, '/api/v1/studio/automations', {
      name,
      owner: { ...AGENT },
      spaceId: space.id,
      projectIds: [orders.id],
      instruction: '只读检查项目状态',
      schedule: 'manual',
      at: '09:30',
      timeZone: 'Asia/Shanghai',
      enabled: true,
      precheck: { command: 'node -e "process.exit(2)"' },
      retryMax: 1,
      retryBackoffSec: 300,
    })
    assert.equal(created.statusCode, 201, created.body)
    const automation = created.json().data.item as { id: string }
    const run = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
      expectedVersion: 1,
      dryRun: false,
      now,
    })
    assert.equal(run.statusCode, 202, run.body)
    const parentRun = run.json().data as { runId: string; state: string }
    assert.equal(parentRun.state, 'precheck_failed')
    const retry = services.db
      .prepare(
        "SELECT id, state FROM studio_automation_runs WHERE automation_id = ? AND state = 'retry_scheduled'",
      )
      .get(automation.id) as { id: string; state: string } | undefined
    assert.ok(retry, 'a failed formal run should schedule its configured retry')
    return { automationId: automation.id, parentRunId: parentRun.runId, retryId: retry.id }
  }

  const first = await createPendingRetry('取消第一条重试', '2026-12-23T04:00:00.000Z')
  const second = await createPendingRetry('保留第二条重试', '2026-12-23T04:10:00.000Z')

  const runtimeBefore = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/automations/runtime',
  })
  assert.equal(runtimeBefore.statusCode, 200, runtimeBefore.body)
  const before = runtimeBefore.json().data.runtime as {
    pendingRetryTasks: number
    pendingRetryRuns: number
  }
  assert.equal(before.pendingRetryTasks, 2)
  assert.equal(before.pendingRetryRuns, 2)

  const cancelKey = key('cancel-retry')
  const cancelUrl =
    `/api/v1/studio/automations/${first.automationId}/runs/${first.retryId}/cancel-retry`
  const canceled = await post(app, cancelUrl, {}, cancelKey)
  assert.equal(canceled.statusCode, 200, canceled.body)
  assert.equal(canceled.json().data.run.runId, first.retryId)
  assert.equal(canceled.json().data.run.state, 'canceled')
  assert.match(canceled.json().data.run.error ?? '', /用户已取消自动重试/)
  assert.ok(canceled.json().data.run.endedAt)

  const replayed = await post(app, cancelUrl, {}, cancelKey)
  assert.equal(replayed.statusCode, 200, replayed.body)
  assert.equal(replayed.json().data.run.state, 'canceled')
  assert.equal(replayed.json().data.run.endedAt, canceled.json().data.run.endedAt)

  const firstRows = services.db
    .prepare('SELECT id, state FROM studio_automation_runs WHERE automation_id = ? ORDER BY rowid ASC')
    .all(first.automationId) as Array<{ id: string; state: string }>
  assert.equal(firstRows.find((row) => row.id === first.parentRunId)?.state, 'precheck_failed')
  assert.equal(firstRows.find((row) => row.id === first.retryId)?.state, 'canceled')
  const secondRetry = services.db
    .prepare('SELECT state FROM studio_automation_runs WHERE id = ?')
    .get(second.retryId) as { state: string }
  assert.equal(secondRetry.state, 'retry_scheduled')

  const runtimeAfter = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/automations/runtime',
  })
  assert.equal(runtimeAfter.statusCode, 200, runtimeAfter.body)
  const after = runtimeAfter.json().data.runtime as {
    pendingRetryTasks: number
    pendingRetryRuns: number
  }
  assert.equal(after.pendingRetryTasks, 1)
  assert.equal(after.pendingRetryRuns, 1)

  const invalid = await post(
    app,
    `/api/v1/studio/automations/${first.automationId}/runs/${first.parentRunId}/cancel-retry`,
    {},
  )
  assert.equal(invalid.statusCode, 409, invalid.body)
  assert.equal(invalid.json().error.code, 'INVALID_STATE_TRANSITION')
  assert.equal(invalid.json().error.details.state, 'precheck_failed')
})

test('workflow plans use Studio space ids, freeze previews and require a current binding to execute', async context => {
  const { app, services, root, space, orders, pay, conversationId } = await setupStudio(
    context,
    'relay-workflow-studio-space-',
  )
  const created = await post(app, '/api/v1/studio/spaces', {
    name: space.name,
    exchangeParentDir: path.join(root, 'studio-exchange'),
    members: [orders, pay].map(({ id }) => ({ projectId: id, target: AGENT, treeMode: 'base' })),
  })
  assert.equal(created.statusCode, 201, created.body)
  const studio = created.json().data.item
  assert.notEqual(studio.id, space.id)
  assert.equal(studio.name, space.name)
  const plan = (overrides: Record<string, unknown> = {}) => post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '预演两项目编排',
    spaceId: studio.id,
    spaceVersion: studio.version,
    scope: { mode: 'all' },
    workers: { mode: 'auto' },
    approval: 'before_summary',
    execute: false,
    ...overrides,
  })
  const result = await plan()
  assert.equal(result.statusCode, 202, result.body)
  const preview = result.json().data
  assert.equal(preview.state, 'previewed')
  assert.equal(preview.dispatched, false)
  const web = await registerRepo(app, root, 'WEB')
  const outside = await plan({ scope: { mode: 'selected', projectIds: [web.id] } })
  assert.equal(outside.statusCode, 422, outside.body)
  assert.equal(outside.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const updated = await patch(app, `/api/v1/studio/spaces/${studio.id}`, {
    expectedVersion: studio.version,
    name: '新版空间',
  })
  assert.equal(updated.statusCode, 200, updated.body)
  const frozen = await runDetail(app, preview.runId)
  assert.equal(frozen.spaceId, studio.id)
  assert.equal(frozen.spaceVersion, studio.version)
  assert.deepEqual(frozen.scope.projectIds, [orders.id, pay.id])
  assert.equal(frozen.dispatchCount, 0)
  const stale = await plan()
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  const unbound = await plan({ execute: true, spaceVersion: updated.json().data.item.version })
  assert.equal(unbound.statusCode, 422, unbound.body)
  assert.match(unbound.json().error.message, /绑定/)
  const runs = services.db.prepare('SELECT id FROM studio_workflow_runs').all() as Array<{ id: string }>
  assert.deepEqual(runs.map((run) => run.id), [preview.runId])
})
