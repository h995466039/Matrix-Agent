import assert from 'node:assert/strict'
import test from 'node:test'
import type { FastifyInstance } from 'fastify'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { computeNextRunAt, StudioWorkflowService } from '../src/studio/workflows.js'

const AGENT = { kind: 'agent', id: 'ag-qh', version: 1 } as const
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
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string }
}

async function setupStudio(context: { after: (fn: () => Promise<void> | void) => void }, prefix: string) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const service = new StudioWorkflowService({ db: instance.services.db, events: instance.services.events })
  const orders = await registerRepo(instance.app, root, 'ORDERS')
  const pay = await registerRepo(instance.app, root, 'PAY')
  const spaceResponse = await instance.app.inject({
    method: 'POST',
    url: '/api/v1/spaces',
    payload: { name: '编排空间', brief: 'Tests', projectIds: [orders.id, pay.id] },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.space as { id: string; projectIds: string[] }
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

async function runDetail(app: FastifyInstance, runId: string): Promise<any> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/studio/workflow-runs/${runId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

function mutateRunSteps(
  services: { db: { prepare: (sql: string) => any } },
  runId: string,
  mutate: (steps: any[]) => void,
): void {
  const row = services.db.prepare('SELECT steps_json FROM studio_workflow_runs WHERE id = ?').get(runId) as {
    steps_json: string
  }
  const steps = JSON.parse(row.steps_json) as any[]
  mutate(steps)
  services.db.prepare('UPDATE studio_workflow_runs SET steps_json = ? WHERE id = ?').run(JSON.stringify(steps), runId)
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

test('workflow schema creates P1 tables and required columns', async context => {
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
      'scope_json', 'workers_json', 'approval', 'execute', 'state', 'revision', 'steps_json', 'summary',
      'error', 'created_at', 'updated_at', 'started_at', 'ended_at',
    ],
    studio_workflow_run_events: [
      'run_id', 'seq', 'revision', 'kind', 'step_id', 'attempt_id', 'time', 'text',
    ],
    studio_automations: [
      'id', 'name', 'owner_json', 'space_id', 'project_ids_json', 'instruction', 'schedule', 'at_time',
      'weekday', 'time_zone', 'enabled', 'precheck_json', 'timeout_sec', 'reuse', 'version',
      'next_run_at', 'last_run_at', 'created_at', 'updated_at',
    ],
    studio_automation_runs: [
      'id', 'automation_id', 'definition_version', 'trigger', 'scheduled_at', 'state',
      'precheck_result_json', 'conversation_id', 'turn_id', 'reused', 'error', 'started_at',
      'ended_at', 'created_at', 'updated_at',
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

test('workflow plans: planned run has zero dispatch, execute dispatches or parks at gate, approve/reject work', async context => {
  const setup = await setupStudio(context, 'relay-workflow-plans-')
  const { app, space, orders, pay, conversationId } = setup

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
  assert.match(planned.runId, /^WF-/)
  assert.equal(planned.revision, 1)
  assert.equal(planned.state, 'planned')

  const plannedRun = await runDetail(app, planned.runId)
  assert.equal(plannedRun.runId, planned.runId)
  assert.equal(plannedRun.state, 'planned')
  assert.equal(plannedRun.revision, 1)
  assert.equal(plannedRun.conversationId, conversationId)
  assert.equal(plannedRun.dispatchCount, 0)
  assert.equal(plannedRun.workflowId, null)
  const stepIds = plannedRun.steps.map((step: any) => step.stepId)
  assert.ok(stepIds.includes('S1'))
  assert.ok(stepIds.includes('S2'))
  assert.ok(stepIds.includes('S3'))
  assert.ok(stepIds.includes('GATE'))
  assert.ok(stepIds.includes('SUM'))
  assert.ok(plannedRun.steps.every((step: any) => step.state === 'pending'))
  assert.ok(plannedRun.steps.every((step: any) => Array.isArray(step.attempts) && step.attempts.length === 0))
  const gatePlan = plannedRun.steps.find((step: any) => step.stepId === 'GATE')
  assert.equal(gatePlan.gate, true)
  assert.deepEqual(gatePlan.dependsOn, ['S2', 'S3'])
  const sumPlan = plannedRun.steps.find((step: any) => step.stepId === 'SUM')
  assert.deepEqual(sumPlan.dependsOn, ['GATE'])

  const eventsResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${planned.runId}/events`,
  })
  assert.equal(eventsResponse.statusCode, 200, eventsResponse.body)
  const eventsData = eventsResponse.json().data
  assert.equal(eventsData.items[0].seq, 1)
  assert.equal(eventsData.items[0].kind, 'planning')
  assert.equal(eventsData.items[0].revision, 1)
  assert.equal(eventsData.items[0].runId, planned.runId)
  assert.equal(typeof eventsData.items[0].time, 'string')
  assert.equal(eventsData.nextAfter, eventsData.items[eventsData.items.length - 1].seq)

  // Scope / worker / validation failures.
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
  assert.equal(missingProjectIds.json().error.code, 'VALIDATION_ERROR')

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
  assert.equal(badWorker.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const missingConversation = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId: 'CNV-DOES-NOT-EXIST',
    goal: 'x',
    spaceId: space.id,
    scope: { mode: 'all' },
    workers: { mode: 'auto' },
    approval: 'none',
    execute: false,
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)

  // Omitting conversationId creates an empty Studio conversation first.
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
  assert.ok(autoRun.steps.every((step: any) => step.workerId === 'bot-release'))

  // execute=true with before_summary parks at the gate so approve/reject are actionable.
  const gateResponse = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '追踪重复退款',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id, pay.id] },
    workers: { mode: 'auto' },
    approval: 'before_summary',
    execute: true,
  })
  assert.equal(gateResponse.statusCode, 202, gateResponse.body)
  assert.equal(gateResponse.json().data.state, 'waiting_decision')
  const gateRunId = gateResponse.json().data.runId as string
  const gateRun = await runDetail(app, gateRunId)
  assert.equal(gateRun.state, 'waiting_decision')
  assert.ok(gateRun.dispatchCount >= 4)
  const gateStep = gateRun.steps.find((step: any) => step.stepId === 'GATE')
  assert.equal(gateStep.state, 'waiting_decision')
  assert.equal(gateStep.attempts.length, 1)
  const gateAttemptId = gateStep.attempts[0].attemptId as string
  assert.ok(gateRun.steps.filter((step: any) => ['S1', 'S2', 'S3'].includes(step.stepId)).every((step: any) => step.state === 'completed'))
  assert.equal(gateRun.steps.find((step: any) => step.stepId === 'SUM').state, 'pending')

  const approveMissingAttempt = await post(app, `/api/v1/studio/workflow-runs/${gateRunId}/actions`, {
    revision: 1,
    action: 'approve',
    stepId: 'GATE',
  })
  assert.equal(approveMissingAttempt.statusCode, 400, approveMissingAttempt.body)
  assert.equal(approveMissingAttempt.json().error.code, 'VALIDATION_ERROR')

  const approveStaleAttempt = await post(app, `/api/v1/studio/workflow-runs/${gateRunId}/actions`, {
    revision: 1,
    action: 'approve',
    stepId: 'GATE',
    attemptId: 'ATT-STALE',
  })
  assert.equal(approveStaleAttempt.statusCode, 409, approveStaleAttempt.body)
  assert.equal(approveStaleAttempt.json().error.code, 'ATTEMPT_STALE')

  const approved = await post(app, `/api/v1/studio/workflow-runs/${gateRunId}/actions`, {
    revision: 1,
    action: 'approve',
    stepId: 'GATE',
    attemptId: gateAttemptId,
    reason: '同意按现有证据出简报',
  })
  assert.equal(approved.statusCode, 200, approved.body)
  assert.deepEqual(approved.json().data, { runId: gateRunId, revision: 2, state: 'running' })
  const afterApprove = await runDetail(app, gateRunId)
  assert.equal(afterApprove.revision, 2)
  assert.equal(afterApprove.state, 'running')
  const approvedGate = afterApprove.steps.find((step: any) => step.stepId === 'GATE')
  assert.equal(approvedGate.state, 'completed')
  assert.equal(approvedGate.output.decision, 'approved')
  const sumStep = afterApprove.steps.find((step: any) => step.stepId === 'SUM')
  assert.equal(sumStep.state, 'running')
  assert.equal(sumStep.attempts.length, 1)
  const approveEvents = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/workflow-runs/${gateRunId}/events?after=1` })
  ).json().data.items as any[]
  assert.ok(approveEvents.some((event) => event.kind === 'approve' && event.stepId === 'GATE'))
  assert.ok(approveEvents.some((event) => event.kind === 'dispatch' && event.stepId === 'SUM'))

  const staleRevision = await post(app, `/api/v1/studio/workflow-runs/${gateRunId}/actions`, {
    revision: 1,
    action: 'stop',
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'VERSION_CONFLICT')

  // Reject terminates the run and preserves completed outputs.
  const rejectPlanResponse = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '退回复核',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id, pay.id] },
    workers: { mode: 'auto' },
    approval: 'before_summary',
    execute: true,
  })
  assert.equal(rejectPlanResponse.statusCode, 202, rejectPlanResponse.body)
  const rejectRunId = rejectPlanResponse.json().data.runId as string
  const rejectRun = await runDetail(app, rejectRunId)
  const rejectGate = rejectRun.steps.find((step: any) => step.stepId === 'GATE')
  const rejected = await post(app, `/api/v1/studio/workflow-runs/${rejectRunId}/actions`, {
    revision: 1,
    action: 'reject',
    stepId: 'GATE',
    attemptId: rejectGate.attempts[0].attemptId,
    reason: '证据不足',
  })
  assert.equal(rejected.statusCode, 200, rejected.body)
  assert.equal(rejected.json().data.revision, 2)
  assert.equal(rejected.json().data.state, 'stopped')
  const afterReject = await runDetail(app, rejectRunId)
  assert.equal(afterReject.state, 'stopped')
  assert.equal(afterReject.error, '证据不足')
  assert.equal(afterReject.steps.find((step: any) => step.stepId === 'GATE').state, 'rejected')
  assert.equal(afterReject.steps.find((step: any) => step.stepId === 'SUM').state, 'pending')
  assert.ok(
    afterReject.steps
      .filter((step: any) => ['S1', 'S2', 'S3'].includes(step.stepId))
      .every((step: any) => step.state === 'completed' && step.output),
  )

  // execute=true without a gate starts the root step immediately.
  const runningResponse = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '直接执行',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'agent' },
    approval: 'none',
    execute: true,
  })
  assert.equal(runningResponse.statusCode, 202, runningResponse.body)
  assert.equal(runningResponse.json().data.state, 'running')
  const runningRun = await runDetail(app, runningResponse.json().data.runId)
  assert.equal(runningRun.state, 'running')
  const root = runningRun.steps.find((step: any) => step.stepId === 'S1')
  assert.equal(root.state, 'running')
  assert.equal(root.attempts.length, 1)
  assert.equal(root.attempts[0].state, 'running')
  assert.equal(runningRun.steps.find((step: any) => step.stepId === 'SUM').dependsOn.length > 0, true)
})

test('workflow definitions validate DAG, support CRUD/version lock, dispatch runs and expose run lists', async context => {
  const { app, space, orders, pay, conversationId } = await setupStudio(context, 'relay-workflows-crud-')

  const baseStep = {
    id: 'A',
    title: '调查',
    owner: { ...AGENT },
    projectId: orders.id,
    output: '发现',
    dependsOn: [],
    gate: false,
  }
  const cases: Array<{ name: string; steps: any[]; reason?: string }> = [
    { name: 'empty', steps: [] },
    { name: 'cycle', steps: [
      { ...baseStep, id: 'A', dependsOn: ['B'] },
      { ...baseStep, id: 'B', dependsOn: ['A'] },
    ] },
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
  assert.equal(created.name, '退款排查')
  assert.equal(created.goal, '追踪重复退款')
  assert.equal(created.steps.length, 3)
  assert.equal(created.steps[2].gate, true)
  assert.deepEqual(created.steps[2].dependsOn, ['FIX'])

  const listResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/workflows' })
  assert.equal(listResponse.statusCode, 200, listResponse.body)
  const listData = listResponse.json().data
  assert.equal(listData.nextCursor, null)
  assert.ok(listData.items.some((item: any) => item.id === created.id))

  const getResponse = await app.inject({ method: 'GET', url: `/api/v1/studio/workflows/${created.id}` })
  assert.equal(getResponse.statusCode, 200, getResponse.body)
  assert.equal(getResponse.json().data.item.id, created.id)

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
  const updated = updatedResponse.json().data.item
  assert.equal(updated.version, 2)
  assert.equal(updated.name, '退款排查 v2')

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

  const runResponse = await post(app, `/api/v1/studio/workflows/${created.id}/runs`, {
    expectedVersion: 3,
    conversationId,
  })
  assert.equal(runResponse.statusCode, 202, runResponse.body)
  const runData = runResponse.json().data
  assert.match(runData.runId, /^WF-R-/)
  assert.equal(runData.revision, 1)
  assert.equal(runData.state, 'running')
  assert.equal(runData.steps.length, 3)
  assert.equal(runData.steps[0].stepId, 'INV')
  assert.equal(runData.steps[0].state, 'running')
  assert.equal(runData.steps[0].attempts.length, 1)
  assert.equal(runData.steps[1].state, 'pending')

  const detail = await runDetail(app, runData.runId)
  assert.equal(detail.runId, runData.runId)
  assert.equal(detail.workflowId, created.id)
  assert.equal(detail.definitionVersion, 3)
  assert.equal(detail.conversationId, conversationId)
  assert.equal(detail.state, 'running')
  assert.equal(detail.workflowId, created.id)

  const workflowRuns = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflows/${created.id}/runs`,
  })
  assert.equal(workflowRuns.statusCode, 200, workflowRuns.body)
  assert.equal(workflowRuns.json().data.nextCursor, null)
  assert.ok(workflowRuns.json().data.items.some((item: any) => item.runId === runData.runId))

  const nestedDetail = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflows/${created.id}/runs/${runData.runId}`,
  })
  assert.equal(nestedDetail.statusCode, 200, nestedDetail.body)
  assert.equal(nestedDetail.json().data.runId, runData.runId)

  // In-flight run locks the definition.
  const lockedUpdate = await patch(app, `/api/v1/studio/workflows/${created.id}`, {
    expectedVersion: 3,
    name: '不应写入',
  })
  assert.equal(lockedUpdate.statusCode, 409, lockedUpdate.body)
  assert.equal(lockedUpdate.json().error.code, 'RESOURCE_IN_USE')

  const paused = await post(app, `/api/v1/studio/workflow-runs/${runData.runId}/actions`, {
    revision: 1,
    action: 'pause',
    reason: '等待确认范围',
  })
  assert.equal(paused.statusCode, 200, paused.body)
  assert.deepEqual(paused.json().data, { runId: runData.runId, revision: 2, state: 'paused' })

  const resumed = await post(app, `/api/v1/studio/workflow-runs/${runData.runId}/actions`, {
    revision: 2,
    action: 'resume',
  })
  assert.equal(resumed.statusCode, 200, resumed.body)
  assert.equal(resumed.json().data.state, 'running')
  assert.equal(resumed.json().data.revision, 3)

  const stopped = await post(app, `/api/v1/studio/workflow-runs/${runData.runId}/actions`, {
    revision: 3,
    action: 'stop',
    reason: '重新确认范围',
  })
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.equal(stopped.json().data.state, 'stopped')
  assert.equal(stopped.json().data.revision, 4)

  const stoppedRun = await runDetail(app, runData.runId)
  assert.equal(stoppedRun.state, 'stopped')
  assert.equal(stoppedRun.steps[0].state, 'stopped')
  assert.equal(stoppedRun.steps[0].attempts[0].state, 'stopped')
  assert.equal(stoppedRun.steps[2].state, 'pending')

  const unlockedUpdate = await patch(app, `/api/v1/studio/workflows/${created.id}`, {
    expectedVersion: 3,
    name: '退款排查 v4',
  })
  assert.equal(unlockedUpdate.statusCode, 200, unlockedUpdate.body)
  assert.equal(unlockedUpdate.json().data.item.version, 4)
})

test('workflow run actions: message, retry, pause/resume/stop and event pagination', async context => {
  const { app, services, space, orders, conversationId } = await setupStudio(context, 'relay-workflow-actions-')
  const planResponse = await post(app, '/api/v1/studio/workflow-plans', {
    conversationId,
    goal: '动作验证',
    spaceId: space.id,
    scope: { mode: 'selected', projectIds: [orders.id] },
    workers: { mode: 'auto' },
    approval: 'none',
    execute: true,
  })
  assert.equal(planResponse.statusCode, 202, planResponse.body)
  const runId = planResponse.json().data.runId as string
  const initial = await runDetail(app, runId)
  const step = initial.steps.find((candidate: any) => candidate.stepId === 'S1')
  const firstAttemptId = step.attempts[0].attemptId as string

  // Simulate the worker asking a question.
  mutateRunSteps(services, runId, (steps) => {
    const target = steps.find((candidate) => candidate.stepId === 'S1')
    target.state = 'waiting_reply'
    target.attempts[0].state = 'waiting_reply'
  })

  const missingStep = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 1,
    action: 'message',
    attemptId: firstAttemptId,
    message: '补充',
  })
  assert.equal(missingStep.statusCode, 400, missingStep.body)
  assert.equal(missingStep.json().error.code, 'VALIDATION_ERROR')

  const missingAttempt = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 1,
    action: 'message',
    stepId: 'S1',
    message: '补充',
  })
  assert.equal(missingAttempt.statusCode, 400, missingAttempt.body)

  const staleAttempt = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 1,
    action: 'message',
    stepId: 'S1',
    attemptId: 'ATT-STALE',
    message: '补充',
  })
  assert.equal(staleAttempt.statusCode, 409, staleAttempt.body)
  assert.equal(staleAttempt.json().error.code, 'ATTEMPT_STALE')

  const messageResponse = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 1,
    action: 'message',
    stepId: 'S1',
    attemptId: firstAttemptId,
    message: '只用模拟网关',
  })
  assert.equal(messageResponse.statusCode, 200, messageResponse.body)
  assert.deepEqual(messageResponse.json().data, { runId, revision: 2, state: 'running' })
  const afterMessage = await runDetail(app, runId)
  const messagedStep = afterMessage.steps.find((candidate: any) => candidate.stepId === 'S1')
  assert.equal(messagedStep.state, 'running')
  assert.equal(messagedStep.attempts[0].state, 'running')
  assert.ok(messagedStep.attempts[0].messages.some((entry: any) => entry.text === '只用模拟网关'))

  const retryRunning = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 2,
    action: 'retry',
    stepId: 'S1',
    attemptId: firstAttemptId,
  })
  assert.equal(retryRunning.statusCode, 422, retryRunning.body)
  assert.equal(retryRunning.json().error.code, 'INVALID_STATE_TRANSITION')

  // Simulate the first attempt failing, then retry it inside the same run.
  mutateRunSteps(services, runId, (steps) => {
    const target = steps.find((candidate) => candidate.stepId === 'S1')
    target.state = 'failed'
    target.error = 'timeout'
    target.attempts[0].state = 'failed'
    target.attempts[0].error = 'timeout'
  })
  const retryResponse = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 2,
    action: 'retry',
    stepId: 'S1',
    attemptId: firstAttemptId,
    message: '沿用原请求号，记录两次响应',
  })
  assert.equal(retryResponse.statusCode, 200, retryResponse.body)
  assert.deepEqual(retryResponse.json().data, { runId, revision: 3, state: 'running' })
  const afterRetry = await runDetail(app, runId)
  const retriedStep = afterRetry.steps.find((candidate: any) => candidate.stepId === 'S1')
  assert.equal(retriedStep.state, 'running')
  assert.equal(retriedStep.attempts.length, 2)
  assert.equal(retriedStep.attempts[0].attemptId, firstAttemptId)
  assert.equal(retriedStep.attempts[0].state, 'failed')
  assert.equal(retriedStep.attempts[1].state, 'running')
  assert.notEqual(retriedStep.attempts[1].attemptId, firstAttemptId)
  assert.ok(retriedStep.attempts[1].messages.some((entry: any) => entry.text.includes('沿用原请求号')))
  const secondAttemptId = retriedStep.attempts[1].attemptId as string

  // Old attempt is stale once a new attempt exists.
  mutateRunSteps(services, runId, (steps) => {
    const target = steps.find((candidate) => candidate.stepId === 'S1')
    target.state = 'failed'
    target.attempts[1].state = 'failed'
  })
  const retryOldAttempt = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 3,
    action: 'retry',
    stepId: 'S1',
    attemptId: firstAttemptId,
  })
  assert.equal(retryOldAttempt.statusCode, 409, retryOldAttempt.body)
  assert.equal(retryOldAttempt.json().error.code, 'ATTEMPT_STALE')

  const retrySecond = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 3,
    action: 'retry',
    stepId: 'S1',
    attemptId: secondAttemptId,
  })
  assert.equal(retrySecond.statusCode, 200, retrySecond.body)
  assert.deepEqual(retrySecond.json().data, { runId, revision: 4, state: 'running' })

  const paused = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 4,
    action: 'pause',
  })
  assert.equal(paused.statusCode, 200, paused.body)
  assert.equal(paused.json().data.state, 'paused')
  assert.equal(paused.json().data.revision, 5)

  const resumeWhileNotPaused = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 5,
    action: 'pause',
  })
  assert.equal(resumeWhileNotPaused.statusCode, 422, resumeWhileNotPaused.body)
  assert.equal(resumeWhileNotPaused.json().error.code, 'INVALID_STATE_TRANSITION')

  const resumed = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 5,
    action: 'resume',
  })
  assert.equal(resumed.statusCode, 200, resumed.body)
  assert.equal(resumed.json().data.state, 'running')
  assert.equal(resumed.json().data.revision, 6)

  const stopped = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 6,
    action: 'stop',
    reason: '重新确认范围',
  })
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.equal(stopped.json().data.state, 'stopped')
  assert.equal(stopped.json().data.revision, 7)

  const afterStop = await post(app, `/api/v1/studio/workflow-runs/${runId}/actions`, {
    revision: 7,
    action: 'pause',
  })
  assert.equal(afterStop.statusCode, 422, afterStop.body)
  assert.equal(afterStop.json().error.code, 'INVALID_STATE_TRANSITION')

  // Event pagination walks all events without duplicates.
  const all = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${runId}/events?after=0&limit=500`,
  })
  assert.equal(all.statusCode, 200, all.body)
  const allEvents = all.json().data.items as any[]
  assert.ok(allEvents.length >= 8)
  assert.deepEqual(
    allEvents.map((event) => event.seq),
    allEvents.map((_, index) => index + 1),
  )
  assert.ok(allEvents.some((event) => event.kind === 'message'))
  assert.ok(allEvents.some((event) => event.kind === 'retry'))
  assert.ok(allEvents.some((event) => event.kind === 'pause'))
  assert.ok(allEvents.some((event) => event.kind === 'resume'))
  assert.ok(allEvents.some((event) => event.kind === 'stop'))

  const collected: any[] = []
  let cursor = 0
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/workflow-runs/${runId}/events?after=${cursor}&limit=2`,
    })
    assert.equal(page.statusCode, 200, page.body)
    const data = page.json().data
    if (data.items.length === 0) break
    assert.ok(data.items.length <= 2)
    collected.push(...data.items)
    assert.ok(data.nextAfter >= cursor)
    cursor = data.nextAfter
  }
  assert.deepEqual(
    collected.map((event) => event.seq),
    allEvents.map((event) => event.seq),
  )

  const badAfter = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${runId}/events?after=-1`,
  })
  assert.equal(badAfter.statusCode, 400, badAfter.body)
  const badLimit = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${runId}/events?limit=999`,
  })
  assert.equal(badLimit.statusCode, 400, badLimit.body)
  const unknownQuery = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/workflow-runs/${runId}/events?unexpected=1`,
  })
  assert.equal(unknownQuery.statusCode, 400, unknownQuery.body)
  assert.equal(unknownQuery.json().error.code, 'VALIDATION_ERROR')
})

test('automations CRUD validates schedule/timezone/target/scope and recomputes nextRunAt', async context => {
  const { app, space, orders, pay } = await setupStudio(context, 'relay-automations-crud-')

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
  assert.equal(created.enabled, true)
  assert.equal(created.reuse, true)
  assert.equal(created.timeout, 60)
  assert.equal(created.weekday, null)
  assert.equal(created.lastRunAt, null)
  assert.equal(typeof created.nextRunAt, 'string')
  const local = localTimeParts(created.nextRunAt, 'Asia/Shanghai')
  assert.equal(local.hour, 9)
  assert.equal(local.minute, 30)
  assert.ok(!['Sat', 'Sun'].includes(local.weekday))

  const manualResponse = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '手动任务',
    schedule: 'manual',
  })
  assert.equal(manualResponse.statusCode, 201, manualResponse.body)
  assert.equal(manualResponse.json().data.item.nextRunAt, null)

  const disabledResponse = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '停用任务',
    schedule: 'daily',
    enabled: false,
  })
  assert.equal(disabledResponse.statusCode, 201, disabledResponse.body)
  assert.equal(disabledResponse.json().data.item.nextRunAt, null)

  const weeklyMissing = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '周任务',
    schedule: 'weekly',
  })
  assert.equal(weeklyMissing.statusCode, 400, weeklyMissing.body)
  assert.equal(weeklyMissing.json().error.code, 'VALIDATION_ERROR')

  const weeklyResponse = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '周日任务',
    schedule: 'weekly',
    weekday: 7,
    at: '10:00',
    enabled: true,
  })
  assert.equal(weeklyResponse.statusCode, 201, weeklyResponse.body)
  const weekly = weeklyResponse.json().data.item
  assert.equal(weekly.weekday, 7)
  assert.equal(localTimeParts(weekly.nextRunAt, 'Asia/Shanghai').weekday, 'Sun')

  const badZone = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '坏时区',
    timeZone: 'Mars/Olympus',
  })
  assert.equal(badZone.statusCode, 400, badZone.body)
  assert.equal(badZone.json().error.code, 'VALIDATION_ERROR')

  const badOwner = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '坏目标',
    owner: { kind: 'bot', id: 'bot-release', version: 99 },
  })
  assert.equal(badOwner.statusCode, 422, badOwner.body)
  assert.equal(badOwner.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const badProject = await post(app, '/api/v1/studio/automations', {
    ...createPayload,
    name: '越界项目',
    projectIds: [pay.id, 'PRJ-NOPE'],
  })
  assert.equal(badProject.statusCode, 422, badProject.body)
  assert.equal(badProject.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const listResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/automations' })
  assert.equal(listResponse.statusCode, 200, listResponse.body)
  assert.equal(listResponse.json().data.nextCursor, null)
  assert.ok(listResponse.json().data.items.some((item: any) => item.id === created.id))

  const getResponse = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${created.id}` })
  assert.equal(getResponse.statusCode, 200, getResponse.body)
  assert.equal(getResponse.json().data.item.id, created.id)

  const stalePatch = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 9,
    enabled: false,
  })
  assert.equal(stalePatch.statusCode, 409, stalePatch.body)
  assert.equal(stalePatch.json().error.code, 'VERSION_CONFLICT')

  const disabled = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 1,
    enabled: false,
  })
  assert.equal(disabled.statusCode, 200, disabled.body)
  const disabledItem = disabled.json().data.item
  assert.equal(disabledItem.version, 2)
  assert.equal(disabledItem.enabled, false)
  assert.equal(disabledItem.nextRunAt, null)

  const reenabled = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 2,
    enabled: true,
    schedule: 'daily',
    at: '10:15',
  })
  assert.equal(reenabled.statusCode, 200, reenabled.body)
  const reenabledItem = reenabled.json().data.item
  assert.equal(reenabledItem.version, 3)
  assert.equal(reenabledItem.nextRunAt !== null, true)
  const reenabledLocal = localTimeParts(reenabledItem.nextRunAt, 'Asia/Shanghai')
  assert.equal(reenabledLocal.hour, 10)
  assert.equal(reenabledLocal.minute, 15)

  const weeklyWithoutDay = await patch(app, `/api/v1/studio/automations/${created.id}`, {
    expectedVersion: 3,
    schedule: 'weekly',
  })
  assert.equal(weeklyWithoutDay.statusCode, 400, weeklyWithoutDay.body)
  assert.equal(weeklyWithoutDay.json().error.code, 'VALIDATION_ERROR')

  const badDelete = await del(app, `/api/v1/studio/automations/${created.id}`, { expectedVersion: 2 })
  assert.equal(badDelete.statusCode, 409, badDelete.body)
  assert.equal(badDelete.json().error.code, 'VERSION_CONFLICT')

  const deleted = await del(app, `/api/v1/studio/automations/${created.id}`, { expectedVersion: 3 })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.removed, true)

  const afterDelete = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${created.id}` })
  assert.equal(afterDelete.statusCode, 404, afterDelete.body)
  assert.equal(afterDelete.json().error.code, 'RESOURCE_NOT_FOUND')
})

test('automation runs: preview skips precheck, precheck failure skips, success creates and reuses conversations, duplicate scheduledAt dedupes', async context => {
  const { app, services, space, orders, pay } = await setupStudio(context, 'relay-automation-runs-')
  const countConversations = () =>
    Number(
      (services.db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as { count: number }).count,
    )
  const initialConversations = countConversations()

  // Automation with failing precheck: dryRun preview skips precheck, formal run is skipped_precheck.
  const failingResponse = await post(app, '/api/v1/studio/automations', {
    name: '预检失败任务',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '执行失败预检',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'echo fail', timeout: 10 },
    reuse: true,
  })
  assert.equal(failingResponse.statusCode, 201, failingResponse.body)
  const failing = failingResponse.json().data.item

  const previewResponse = await post(app, `/api/v1/studio/automations/${failing.id}/runs`, {
    expectedVersion: 1,
    dryRun: true,
    now: '2026-12-23T01:30:00.000Z',
  })
  assert.equal(previewResponse.statusCode, 202, previewResponse.body)
  const preview = previewResponse.json().data
  assert.match(preview.runId, /^AR-/)
  assert.equal(preview.state, 'previewed')
  assert.equal(preview.conversationId, null)
  assert.equal(preview.turnId, null)
  assert.equal(preview.precheckResult, null)
  assert.equal(preview.reused, false)
  assert.equal(preview.scheduledAt, '2026-12-23T01:30:00.000Z')
  assert.equal(countConversations(), initialConversations)
  const afterPreview = await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${failing.id}` })
  assert.equal(afterPreview.json().data.item.lastRunAt, null)

  const failResponse = await post(app, `/api/v1/studio/automations/${failing.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:31:00.000Z',
  })
  assert.equal(failResponse.statusCode, 202, failResponse.body)
  const failedRun = failResponse.json().data
  assert.equal(failedRun.state, 'skipped_precheck')
  assert.deepEqual(failedRun.precheckResult, { exitCode: 1, timedOut: false, durationMs: 0 })
  assert.equal(failedRun.conversationId, null)
  assert.equal(failedRun.turnId, null)
  assert.equal(failedRun.trigger, 'manual')
  assert.equal(failedRun.definitionVersion, 1)
  assert.ok(failedRun.error)
  assert.equal(countConversations(), initialConversations)

  // Same automationId + scheduledAt dedupes instead of creating another row.
  const duplicateFail = await post(app, `/api/v1/studio/automations/${failing.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-23T01:31:00.000Z',
  })
  assert.equal(duplicateFail.statusCode, 202, duplicateFail.body)
  assert.equal(duplicateFail.json().data.runId, failedRun.runId)
  const failingRuns = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${failing.id}/runs`,
  })
  assert.equal(failingRuns.statusCode, 200, failingRuns.body)
  assert.equal(
    failingRuns.json().data.items.filter((run: any) => run.scheduledAt === '2026-12-23T01:31:00.000Z').length,
    1,
  )
  const failingDetail = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${failing.id}/runs/${failedRun.runId}`,
  })
  assert.equal(failingDetail.statusCode, 200, failingDetail.body)
  assert.equal(failingDetail.json().data.state, 'skipped_precheck')
  assert.equal(failingDetail.json().data.precheckResult.exitCode, 1)

  // Automation with passing precheck: new conversation, then reuse with matching previous run.
  const successAutomationResponse = await post(app, '/api/v1/studio/automations', {
    name: '订单回归简报',
    owner: { ...BOT },
    spaceId: space.id,
    projectIds: [orders.id],
    instruction: '汇总最近一次订单回归的失败用例',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    precheck: { command: 'echo ok' },
    reuse: true,
  })
  assert.equal(successAutomationResponse.statusCode, 201, successAutomationResponse.body)
  const automation = successAutomationResponse.json().data.item

  const invalidPrevious = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    previousRunId: 'AR-NOPE',
    now: '2026-12-24T01:30:00.000Z',
  })
  assert.equal(invalidPrevious.statusCode, 404, invalidPrevious.body)

  const firstRunResponse = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-24T01:30:00.000Z',
  })
  assert.equal(firstRunResponse.statusCode, 202, firstRunResponse.body)
  const firstRun = firstRunResponse.json().data
  assert.equal(firstRun.state, 'completed')
  assert.deepEqual(firstRun.precheckResult, { exitCode: 0, timedOut: false, durationMs: 0 })
  assert.match(firstRun.conversationId, /^CNV-/)
  assert.match(firstRun.turnId, /^TURN-/)
  assert.equal(firstRun.reused, false)
  assert.equal(firstRun.error, null)
  assert.equal(countConversations(), initialConversations + 1)

  const conversationResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${firstRun.conversationId}`,
  })
  assert.equal(conversationResponse.statusCode, 200, conversationResponse.body)
  const projection = conversationResponse.json().data
  assert.equal(projection.conversation.state, 'active')
  assert.equal(projection.conversation.revision, 0)
  assert.equal(projection.conversation.title, '订单回归简报 run')
  assert.equal(projection.members.length, 1)
  assert.equal(projection.members[0].projectId, orders.id)
  assert.ok(projection.items.some((item: any) => item.sourceType === 'automation' && item.body === automation.instruction))

  const automationAfterFirst = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automation.id}`,
  })
  assert.equal(automationAfterFirst.json().data.item.lastRunAt, '2026-12-24T01:30:00.000Z')

  const secondRunResponse = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    previousRunId: firstRun.runId,
    now: '2026-12-25T01:30:00.000Z',
  })
  assert.equal(secondRunResponse.statusCode, 202, secondRunResponse.body)
  const secondRun = secondRunResponse.json().data
  assert.equal(secondRun.state, 'completed')
  assert.equal(secondRun.reused, true)
  assert.equal(secondRun.conversationId, firstRun.conversationId)
  assert.notEqual(secondRun.turnId, firstRun.turnId)
  assert.equal(countConversations(), initialConversations + 1)

  const itemCount = Number(
    (
      services.db
        .prepare('SELECT COUNT(*) AS count FROM work_conversation_items WHERE work_conversation_id = ?')
        .get(firstRun.conversationId) as { count: number }
    ).count,
  )
  assert.equal(itemCount, 2)

  // Third run without previousRunId also reuses the latest completed conversation.
  const thirdRunResponse = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-26T01:30:00.000Z',
  })
  assert.equal(thirdRunResponse.statusCode, 202, thirdRunResponse.body)
  const thirdRun = thirdRunResponse.json().data
  assert.equal(thirdRun.reused, true)
  assert.equal(thirdRun.conversationId, firstRun.conversationId)

  // Changing projects invalidates reuse and creates a fresh conversation.
  const patchedResponse = await patch(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 1,
    projectIds: [orders.id, pay.id],
  })
  assert.equal(patchedResponse.statusCode, 200, patchedResponse.body)
  assert.equal(patchedResponse.json().data.item.version, 2)

  const fourthRunResponse = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 2,
    dryRun: false,
    previousRunId: thirdRun.runId,
    now: '2026-12-27T01:30:00.000Z',
  })
  assert.equal(fourthRunResponse.statusCode, 202, fourthRunResponse.body)
  const fourthRun = fourthRunResponse.json().data
  assert.equal(fourthRun.state, 'completed')
  assert.equal(fourthRun.reused, false)
  assert.notEqual(fourthRun.conversationId, firstRun.conversationId)
  assert.equal(countConversations(), initialConversations + 2)
  const multiConversation = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${fourthRun.conversationId}`,
  })
  assert.equal(multiConversation.statusCode, 200, multiConversation.body)
  const multiProjection = multiConversation.json().data
  assert.equal(multiProjection.members.length, 2)
  assert.equal(multiProjection.conversation.kind, 'team')
  assert.deepEqual(
    multiProjection.members.map((member: any) => member.projectId).sort(),
    [orders.id, pay.id].sort(),
  )

  const runsList = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automation.id}/runs`,
  })
  assert.equal(runsList.statusCode, 200, runsList.body)
  assert.equal(runsList.json().data.items.length, 4)
  assert.equal(runsList.json().data.nextCursor, null)

  const staleFormal = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-28T01:30:00.000Z',
  })
  assert.equal(staleFormal.statusCode, 409, staleFormal.body)
  assert.equal(staleFormal.json().error.code, 'VERSION_CONFLICT')
})

test('computeNextRunAt and tick schedule due automations deterministically', async context => {
  // Helper-level timezone and weekday checks.
  assert.equal(
    computeNextRunAt(
      { schedule: 'weekdays', at: '09:30', timeZone: 'Asia/Shanghai', enabled: true },
      new Date('2026-12-25T02:00:00.000Z'), // Friday 10:00 in Shanghai
    ),
    '2026-12-28T01:30:00.000Z', // Monday 09:30 in Shanghai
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
      new Date('2026-12-23T01:20:00.000Z'), // 09:20 local
    ),
    '2026-12-23T02:15:00.000Z', // 10:15 local
  )
  assert.equal(
    computeNextRunAt(
      { schedule: 'daily', at: '09:30', timeZone: 'Asia/Shanghai', enabled: false },
      new Date('2026-12-23T00:00:00.000Z'),
    ),
    null,
  )

  const { app, services, space, orders } = await setupStudio(context, 'relay-automation-tick-')
  const createResponse = await post(app, '/api/v1/studio/automations', {
    name: '定时回归',
    owner: { ...BOT },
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

  const ticker = new StudioWorkflowService({ db: services.db, events: services.events })
  const firstTick = ticker.tick(new Date(dueAt))
  assert.equal(firstTick.processed, 1)
  assert.equal(firstTick.runs.length, 1)
  assert.equal(firstTick.runs[0].trigger, 'scheduled')
  assert.equal(firstTick.runs[0].state, 'completed')
  assert.equal(firstTick.runs[0].scheduledAt, dueAt)
  assert.match(firstTick.runs[0].conversationId ?? '', /^CNV-/)

  const afterFirst = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  ).json().data.item
  assert.equal(afterFirst.nextRunAt, '2026-12-24T01:30:00.000Z')
  assert.equal(afterFirst.lastRunAt, dueAt)
  assert.equal(afterFirst.version, 1)

  const secondTick = ticker.tick(new Date(dueAt))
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
  const thirdTick = ticker.tick(new Date(nextDue))
  assert.equal(thirdTick.processed, 1)
  assert.equal(thirdTick.runs[0].scheduledAt, nextDue)
  const afterThird = (
    await app.inject({ method: 'GET', url: `/api/v1/studio/automations/${automation.id}` })
  ).json().data.item
  assert.equal(afterThird.nextRunAt, '2026-12-25T01:30:00.000Z')
  assert.equal(afterThird.lastRunAt, nextDue)

  const allRuns = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/automations/${automation.id}/runs`,
  })
  assert.equal(allRuns.json().data.items.length, 2)
  assert.ok(allRuns.json().data.items.every((run: any) => run.trigger === 'scheduled' && run.state === 'completed'))
})
