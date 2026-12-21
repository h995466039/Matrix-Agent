import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RelayDatabase } from '../src/db.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function until<T>(condition: () => T | Promise<T>, timeout = 20_000): Promise<T> {
  const deadline = Date.now() + timeout
  let last: unknown
  while (Date.now() < deadline) {
    last = await condition()
    if (last) return last as T
    await delay(40)
  }
  assert.fail(`Condition not met before deadline; last=${String(last)}`)
}

type TestApp = Awaited<ReturnType<typeof createTestApp>>['app']

function enableFakePiTrace(
  root: string,
  context: { after(fn: () => void): void },
): string {
  const traceFile = path.join(root, `fake-pi-trace-${Math.random().toString(36).slice(2)}.jsonl`)
  const previous = process.env.RELAY_FAKE_PI_TRACE_FILE
  process.env.RELAY_FAKE_PI_TRACE_FILE = traceFile
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_FAKE_PI_TRACE_FILE
    else process.env.RELAY_FAKE_PI_TRACE_FILE = previous
  })
  return traceFile
}

async function registerRepo(app: TestApp, repo: string, code: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: code, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string; path: string }
}

async function createConversation(
  app: TestApp,
  payload: Record<string, unknown>,
  key = `create-${Math.random().toString(36).slice(2)}`,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data
}

async function postInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  key = `input-${Math.random().toString(36).slice(2)}`,
) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(response.statusCode, 202, response.body)
  return response.json().data
}

async function getConversation(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function performAction(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  key = `action-${Math.random().toString(36).slice(2)}`,
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key },
    payload,
  })
}

test('auto coordinator selects only needed repos and publishes exclusion reasons without investigating excluded repos', async context => {
  const root = makeTempDir('relay-auto-route-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const idleRepo = createTempGitRepo(root, 'idle')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const idle = await registerRepo(app, idleRepo, 'IDLE')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, idle.id],
    title: '自动选仓范围',
    input: { clientId: 'auto-route-goal', body: '请调查订单与前端现状', requestedAction: 'ask' },
  })
  const id = created.conversation.id
  const done = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator &&
      view.coordinator.state === 'completed' &&
      view.coordinator.phase === 'done' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })

  assert.deepEqual(
    done.coordinator.selected.map((item: { projectCode: string }) => item.projectCode),
    ['ORDERS', 'WEB'],
  )
  for (const item of done.coordinator.selected) {
    assert.equal(item.status, 'completed')
    assert.ok(item.reason.length > 0)
    assert.ok(item.focus.length > 0)
    assert.match(item.summary, /调查/)
    assert.ok(item.evidenceSeqs.length > 0)
  }
  assert.equal(done.coordinator.excluded.length, 1)
  assert.equal(done.coordinator.excluded[0].projectCode, 'IDLE')
  assert.match(done.coordinator.excluded[0].reason, /暂不纳入只读调查/)
  assert.equal(done.coordinator.jobs.some((job: { projectCode: string; kind: string }) =>
    job.kind === 'investigate' && job.projectCode === 'IDLE'), false)
  const investigations = done.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  )
  assert.equal(investigations.length, 2)
  assert.equal(investigations.some((attempt: { projectId: string }) => attempt.projectId === idle.id), false)
  assert.ok(investigations.every((attempt: { configSnapshot: Record<string, unknown> }) =>
    attempt.configSnapshot.readOnly === true))
  assert.equal(done.attempts.some(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'execute',
  ), false)
  assert.equal(done.plan, null)
  const report = done.items.find(
    (item: { sourceType: string; body: string }) => item.sourceType === 'coordinator_report',
  )
  assert.ok(report)
  assert.match(report.body, /暂不纳入/)
  assert.match(report.body, /IDLE/)
})

test('auto coordinator restores its goal input when engine capacity is temporarily busy', async context => {
  const root = makeTempDir('relay-auto-busy-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  let busyRemaining = 1
  let busyObserved = false
  const originalRunCoordinator = services.runs.runCoordinator.bind(services.runs)
  services.runs.runCoordinator = async (harness, invoke) => {
    if (busyRemaining > 0) {
      busyRemaining -= 1
      busyObserved = true
      return undefined
    }
    return originalRunCoordinator(harness, invoke)
  }
  context.after(() => {
    services.runs.runCoordinator = originalRunCoordinator
  })

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '协调员容量等待',
    input: {
      clientId: 'auto-busy-goal',
      body: 'V5_PLAN_MARKER 实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const requeued = await until(async () => {
    if (!busyObserved) return undefined
    const view = await getConversation(app, id)
    const goal = view.inputs.find(
      (input: { clientId: string }) => input.clientId === 'auto-busy-goal',
    )
    const job = view.coordinator?.jobs.find(
      (entry: { kind: string }) => entry.kind === 'route',
    )
    return goal?.state === 'queued' && job?.state === 'queued' ? view : undefined
  }, 5_000)
  const requeuedGoal = requeued.inputs.find(
    (input: { clientId: string }) => input.clientId === 'auto-busy-goal',
  )
  const requeuedMessage = requeued.items
    .filter(
      (item: { sourceType: string; sourceId: string }) =>
        item.sourceType === 'user_input' && item.sourceId === requeuedGoal.id,
    )
    .at(-1)
  assert.equal(requeuedMessage?.payload?.status, 'queued')

  const ready = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const completedGoal = ready.inputs.find(
    (input: { clientId: string }) => input.clientId === 'auto-busy-goal',
  )
  assert.equal(completedGoal.state, 'applied')
  assert.equal(
    ready.coordinator.jobs.find(
      (job: { kind: string }) => job.kind === 'route',
    ).state,
    'completed',
  )
  assert.equal(ready.plan.steps.length, 1)
  assert.equal(ready.plan.steps[0].projectCode, 'WEB')
})

test('auto coordinator retries only the failed repository investigation and preserves completed evidence', async context => {
  const root = makeTempDir('relay-auto-retry-')
  enableFakePiTrace(root, context)
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '单仓调查失败重试',
    input: {
      clientId: 'auto-retry-goal',
      body: 'V5_PLAN_MARKER V5_FLAKY_WEB 只做方案并实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const failed = await until(async () => {
    const view = await getConversation(app, id)
    if (!view.coordinator || view.activeAttemptIds.length > 0) return undefined
    const webJob = view.coordinator.jobs.find(
      (job: { kind: string; projectCode: string }) =>
        job.kind === 'investigate' && job.projectCode === 'WEB',
    )
    const ordersJob = view.coordinator.jobs.find(
      (job: { kind: string; projectCode: string }) =>
        job.kind === 'investigate' && job.projectCode === 'ORDERS',
    )
    return webJob?.state === 'failed' && ordersJob?.state === 'completed' ? view : undefined
  })

  assert.equal(failed.coordinator.phase, 'investigating')
  assert.equal(failed.plan, null)
  assert.match(failed.coordinator.error, /只读调查/)
  const ordersBefore = failed.coordinator.selected.find(
    (item: { projectCode: string }) => item.projectCode === 'ORDERS',
  )
  const webBefore = failed.coordinator.selected.find(
    (item: { projectCode: string }) => item.projectCode === 'WEB',
  )
  assert.equal(ordersBefore.status, 'completed')
  assert.equal(webBefore.status, 'failed')
  assert.ok(ordersBefore.summary.length > 0)
  assert.ok(ordersBefore.evidenceSeqs.length > 0)
  const failedWebJob = failed.coordinator.jobs.find(
    (job: { kind: string; projectCode: string; state: string }) =>
      job.kind === 'investigate' && job.projectCode === 'WEB' && job.state === 'failed',
  )
  assert.ok(failedWebJob.retryable)
  const failedWebAttempt = failed.attempts.find(
    (attempt: { outcome: string; projectId: string; configSnapshot: Record<string, unknown> }) =>
      attempt.outcome === 'failed' &&
      attempt.projectId === web.id &&
      attempt.configSnapshot.turnMode === 'investigate',
  )
  assert.ok(failedWebAttempt)
  assert.equal(failed.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  ).length, 2)
  assert.equal(failed.attempts.some(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'execute',
  ), false)

  const retried = await performAction(app, id, {
    action: 'retry_job',
    jobId: failedWebJob.id,
    kind: 'v5_coordinator_job',
  })
  assert.equal(retried.statusCode, 200, retried.body)

  const ready = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const ordersAfter = ready.coordinator.selected.find(
    (item: { projectCode: string }) => item.projectCode === 'ORDERS',
  )
  const webAfter = ready.coordinator.selected.find(
    (item: { projectCode: string }) => item.projectCode === 'WEB',
  )
  assert.equal(ordersAfter.attemptId, ordersBefore.attemptId)
  assert.equal(ordersAfter.summary, ordersBefore.summary)
  assert.deepEqual(ordersAfter.evidenceSeqs, ordersBefore.evidenceSeqs)
  assert.equal(webAfter.status, 'completed')
  assert.notEqual(webAfter.attemptId, webBefore.attemptId)
  assert.notEqual(webAfter.attemptId, failedWebAttempt.id)
  assert.ok(webAfter.evidenceSeqs.length > 0)
  const investigateAttempts = ready.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  )
  assert.equal(investigateAttempts.length, 3)
  assert.equal(investigateAttempts.filter(
    (attempt: { projectId: string }) => attempt.projectId === orders.id,
  ).length, 1)
  assert.equal(investigateAttempts.filter(
    (attempt: { projectId: string; outcome: string }) =>
      attempt.projectId === web.id && attempt.outcome === 'completed',
  ).length, 1)
  assert.equal(ready.attempts.some(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'execute',
  ), false)
  assert.equal(ready.plan.steps.length, 1)
  assert.equal(ready.plan.steps[0].projectCode, 'WEB')
  assert.equal(ready.plan.authorized, false)
})

test('restart marks an in-flight coordinator plan job failed without replay, preserves evidence, and allows explicit retry', async context => {
  const root = makeTempDir('relay-auto-restart-')
  enableFakePiTrace(root, context)
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const first = await createTestApp(root)
  const { app: firstApp, services: firstServices } = first
  const orders = await registerRepo(firstApp, ordersRepo, 'ORDERS')
  const web = await registerRepo(firstApp, webRepo, 'WEB')

  const created = await createConversation(firstApp, {
    projectIds: [orders.id, web.id],
    title: '方案中断恢复',
    input: {
      clientId: 'auto-restart-goal',
      body: 'V5_PLAN_MARKER V5_SLEEP_ONCE 只做方案',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const running = await until(async () => {
    const view = await getConversation(firstApp, id)
    if (!view.coordinator || view.activeAttemptIds.length === 0) return undefined
    const planJob = view.coordinator.jobs.find(
      (job: { kind: string }) => job.kind === 'plan',
    )
    return view.coordinator.phase === 'drafting_plan' && planJob?.state === 'running' ? view : undefined
  })
  const attemptsBeforeCrash = running.attempts.length
  const investigationsBeforeCrash = running.coordinator.selected.map(
    (item: { projectCode: string; attemptId: string; summary: string; evidenceSeqs: number[] }) => ({
      projectCode: item.projectCode,
      attemptId: item.attemptId,
      summary: item.summary,
      evidenceSeqs: item.evidenceSeqs,
    }),
  )
  const planJobId = running.coordinator.jobs.find(
    (job: { kind: string }) => job.kind === 'plan',
  ).id
  const stateId = running.coordinator.id
  assert.equal(running.plan, null)

  await first.close()
  const crashDb = new RelayDatabase(path.join(root, 'data', 'relay.db'))
  try {
    const crashNow = '2026-12-21T04:00:00.000Z'
    crashDb
      .prepare(
        `UPDATE conversation_coordinator_jobs
         SET state = 'running', error = '', lease_owner = 'dead-worker',
             lease_until = '2099-01-01T00:00:00.000Z', lease_token = 'dead-lease', updated_at = ?
         WHERE id = ?`,
      )
      .run(crashNow, planJobId)
    crashDb
      .prepare(
        `UPDATE conversation_coordinator_states
         SET state = 'active', phase = 'drafting_plan', plan_input_id = NULL, plan_id = NULL,
             error = '', updated_at = ?
         WHERE id = ?`,
      )
      .run(crashNow, stateId)
  } finally {
    crashDb.close()
  }
  assert.ok(firstServices)

  const second = await createTestApp(root)
  context.after(second.close)
  const { app, services } = second
  const recovered = await until(async () => {
    const view = await getConversation(app, id)
    const planJob = view.coordinator?.jobs.find(
      (job: { id: string }) => job.id === planJobId,
    )
    return planJob?.state === 'failed' && /服务重启/.test(planJob.error) ? view : undefined
  })

  assert.equal(recovered.coordinator.state, 'failed')
  assert.equal(recovered.coordinator.phase, 'failed')
  assert.match(recovered.coordinator.error, /服务重启/)
  assert.match(recovered.coordinator.error, /未自动重放/)
  assert.equal(recovered.plan, null)
  assert.equal(recovered.attempts.length, attemptsBeforeCrash)
  assert.equal(recovered.coordinator.jobs.find(
    (job: { id: string }) => job.id === planJobId,
  ).retryable, true)
  assert.deepEqual(
    recovered.coordinator.selected.map(
      (item: { projectCode: string; attemptId: string; summary: string; evidenceSeqs: number[] }) => ({
        projectCode: item.projectCode,
        attemptId: item.attemptId,
        summary: item.summary,
        evidenceSeqs: item.evidenceSeqs,
      }),
    ),
    investigationsBeforeCrash,
  )
  assert.ok(recovered.items.some(
    (item: { sourceType: string; body: string }) =>
      item.sourceType === 'coordinator_failure' && /服务重启/.test(item.body),
  ))
  await delay(300)
  const stillStopped = await getConversation(app, id)
  assert.equal(stillStopped.attempts.length, attemptsBeforeCrash)
  assert.equal(stillStopped.plan, null)
  assert.equal(
    (services.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_coordinator_jobs
         WHERE state_id = ? AND state IN ('queued','running')`,
      )
      .get(stateId) as { count: number }).count,
    0,
  )

  const retried = await performAction(app, id, {
    action: 'retry_job',
    jobId: planJobId,
    kind: 'v5_coordinator_job',
  })
  assert.equal(retried.statusCode, 200, retried.body)
  const ready = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  assert.equal(ready.plan.steps.length, 1)
  assert.equal(ready.plan.steps[0].projectCode, 'WEB')
  assert.equal(ready.attempts.length, attemptsBeforeCrash + 1)
  assert.equal(ready.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  ).length, 2)
  assert.equal(ready.coordinator.selected.every(
    (item: { attemptId: string }, index: number) =>
      item.attemptId === investigationsBeforeCrash[index].attemptId,
  ), true)
})

test('accepted-delivery read-only follow-up with auto recipient stays tool-free and does not start a new coordinator workflow', async context => {
  const root = makeTempDir('relay-auto-delivery-followup-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '签收后只读追问',
    input: {
      clientId: 'auto-followup-goal',
      body: 'V5_PLAN_MARKER 实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const coordinatorId = proposed.coordinator.id
  const goalInputId = proposed.coordinator.goalInputId
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const ready = await until(async () => {
    const view = await getConversation(app, id)
    return view.currentDelivery?.state === 'pending' &&
      view.plan?.state === 'implemented' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const delivery = ready.currentDelivery
  const accepted = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
    expectedConversationRevision: ready.conversation.revision,
    reason: '核对证据后签收',
  })
  assert.equal(accepted.statusCode, 200, accepted.body)
  const acceptedView = await getConversation(app, id)
  assert.equal(acceptedView.currentDelivery.state, 'accepted')
  const attemptsBefore = acceptedView.attempts.length
  const attemptIdsBefore = new Set(
    acceptedView.attempts.map((attempt: { id: string }) => attempt.id),
  )
  const investigateBefore = acceptedView.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  ).length

  await postInput(app, id, {
    clientId: 'auto-followup-ask',
    body: '请基于冻结交付证据解释本次改动与风险',
    requestedAction: 'ask',
  })
  const followed = await until(async () => {
    const view = await getConversation(app, id)
    const input = view.inputs.find(
      (item: { clientId: string }) => item.clientId === 'auto-followup-ask',
    )
    return view.attempts.length === attemptsBefore + 1 &&
      view.activeAttemptIds.length === 0 &&
      input?.state === 'applied'
      ? view
      : undefined
  })
  const newAttempts = followed.attempts.filter(
    (attempt: { id: string }) => !attemptIdsBefore.has(attempt.id),
  )
  assert.equal(newAttempts.length, 1)
  const followupAttempt = newAttempts[0]
  assert.equal(followupAttempt.projectId, orders.id)
  assert.equal(followupAttempt.configSnapshot.turnMode, 'answer')
  assert.equal(followupAttempt.configSnapshot.toolMode, 'none')
  assert.equal(followupAttempt.configSnapshot.readOnly, true)
  assert.equal(followupAttempt.configSnapshot.deliveryFollowup?.revisionId, delivery.id)
  assert.equal(followed.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) =>
      attempt.configSnapshot.turnMode === 'investigate',
  ).length, investigateBefore)
  assert.equal(followed.coordinator.id, coordinatorId)
  assert.equal(followed.coordinator.goalInputId, goalInputId)
  assert.equal(followed.coordinator.phase, 'done')
  assert.equal(
    (services.db
      .prepare('SELECT COUNT(*) AS count FROM conversation_coordinator_states WHERE work_conversation_id = ?')
      .get(id) as { count: number }).count,
    1,
  )
  const reply = followed.items.find(
    (item: { sourceType: string; payload?: Record<string, unknown> }) =>
      item.sourceType === 'attempt_reply' && item.payload?.attemptId === followupAttempt.id,
  )
  assert.ok(reply)
  assert.match(reply.body, /已签收交付只读追问：仅使用冻结交付证据/)
  assert.equal(followed.currentDelivery.id, delivery.id)
  assert.equal(followed.currentDelivery.state, 'accepted')
})

test('a second coordinator goal waits for the active delivery to be accepted, then runs automatically', async context => {
  const root = makeTempDir('relay-auto-queued-handoff-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '顺序协调目标',
    input: {
      clientId: 'auto-queued-first',
      body: 'V5_PLAN_MARKER 实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const firstCoordinatorId = proposed.coordinator.id
  const attemptsBeforeQueue = proposed.attempts.length
  const queuedGoal = await postInput(app, id, {
    clientId: 'auto-queued-second',
    body: '请调查订单与前端现状并汇报',
    requestedAction: 'ask',
  })
  assert.equal(queuedGoal.input.state, 'queued')
  assert.equal(queuedGoal.input.effectiveTiming, 'after_turn')
  assert.equal(queuedGoal.receipt.effectiveTiming, 'after_turn')

  const waitingStates = services.db
    .prepare(
      `SELECT id, state, phase FROM conversation_coordinator_states
       WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(id) as Array<{ id: string; state: string; phase: string }>
  assert.equal(waitingStates.length, 2)
  assert.equal(waitingStates[0].id, firstCoordinatorId)
  assert.equal(waitingStates[0].state, 'active')
  assert.equal(waitingStates[1].state, 'waiting')
  assert.equal(waitingStates[1].phase, 'routing')
  const secondCoordinatorId = waitingStates[1].id
  const waitingJob = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_jobs
       WHERE state_id = ? AND kind = 'route'`,
    )
    .get(secondCoordinatorId) as { state: string }
  assert.equal(waitingJob.state, 'queued')
  const editedWaitingGoal = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queuedGoal.input.id}`,
    payload: {
      revision: queuedGoal.input.revision,
      body: '编辑后的排队目标：核对订单与前端现状并汇报',
    },
  })
  assert.equal(editedWaitingGoal.statusCode, 200, editedWaitingGoal.body)
  assert.equal(
    editedWaitingGoal.json().data.input.body,
    '编辑后的排队目标：核对订单与前端现状并汇报',
  )
  assert.equal(editedWaitingGoal.json().data.input.state, 'queued')
  assert.equal(editedWaitingGoal.json().data.input.recipient.mode, 'auto')
  const editedWaitingState = services.db
    .prepare('SELECT state, phase, goal_body FROM conversation_coordinator_states WHERE id = ?')
    .get(secondCoordinatorId) as { state: string; phase: string; goal_body: string }
  assert.equal(editedWaitingState.state, 'waiting')
  assert.equal(editedWaitingState.phase, 'routing')
  assert.equal(editedWaitingState.goal_body, '编辑后的排队目标：核对订单与前端现状并汇报')
  const editedWaitingJob = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_jobs
       WHERE state_id = ? AND kind = 'route'`,
    )
    .get(secondCoordinatorId) as { state: string }
  assert.equal(editedWaitingJob.state, 'queued')
  await delay(250)
  const stillHeld = await getConversation(app, id)
  assert.equal(stillHeld.coordinator.id, firstCoordinatorId)
  assert.equal(stillHeld.attempts.length, attemptsBeforeQueue)
  assert.equal(stillHeld.inputs.find(
    (input: { id: string }) => input.id === queuedGoal.input.id,
  ).state, 'queued')

  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const ready = await until(async () => {
    const view = await getConversation(app, id)
    return view.currentDelivery?.state === 'pending' &&
      view.plan?.state === 'implemented' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const heldDuringDelivery = services.db
    .prepare('SELECT state FROM conversation_coordinator_states WHERE id = ?')
    .get(secondCoordinatorId) as { state: string }
  assert.equal(heldDuringDelivery.state, 'waiting')
  const delivery = ready.currentDelivery
  const accepted = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
    expectedConversationRevision: ready.conversation.revision,
    reason: '核对证据后签收，进入下一目标',
  })
  assert.equal(accepted.statusCode, 200, accepted.body)

  const completed = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.id === secondCoordinatorId &&
      view.coordinator.state === 'completed' &&
      view.coordinator.phase === 'done' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  assert.equal(completed.currentDelivery.state, 'accepted')
  assert.deepEqual(
    completed.coordinator.selected.map((item: { projectCode: string }) => item.projectCode),
    ['ORDERS', 'WEB'],
  )
  assert.equal(completed.inputs.find(
    (input: { id: string }) => input.id === queuedGoal.input.id,
  ).state, 'applied')
  assert.equal(completed.attempts.length, attemptsBeforeQueue + 3)
  const finalStates = services.db
    .prepare(
      `SELECT id, state FROM conversation_coordinator_states
       WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(id) as Array<{ id: string; state: string }>
  assert.deepEqual(
    finalStates.map((state) => ({ id: state.id, state: state.state })),
    [
      { id: firstCoordinatorId, state: 'completed' },
      { id: secondCoordinatorId, state: 'completed' },
    ],
  )
})

test('an explicit new plan goal supersedes an unapproved coordinator plan instead of waiting for sign-off', async context => {
  const root = makeTempDir('relay-auto-supersede-plan-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '替代未授权方案',
    input: {
      clientId: 'auto-supersede-first',
      body: 'V5_PLAN_MARKER 先为 WEB 增加幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const first = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const replacementGoal = await postInput(app, id, {
    clientId: 'auto-supersede-second',
    body: 'V5_PLAN_MARKER 调整方案后再为 WEB 增加幂等校验',
    requestedAction: 'plan',
  })
  assert.equal(replacementGoal.input.effectiveTiming, 'immediate')
  const replaced = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator &&
      view.coordinator.id !== first.coordinator.id &&
      view.coordinator.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.plan.id !== first.plan.id &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  assert.equal(replaced.coordinator.goalInputId, replacementGoal.input.id)
  assert.deepEqual(
    replaced.coordinator.selected.map((item: { projectCode: string }) => item.projectCode),
    ['ORDERS', 'WEB'],
  )
  const previousState = services.db
    .prepare('SELECT state, error FROM conversation_coordinator_states WHERE id = ?')
    .get(first.coordinator.id) as { state: string; error: string }
  assert.equal(previousState.state, 'canceled')
  assert.match(previousState.error, /新的方案目标/)
  const supersededItem = replaced.items.find(
    (item: { sourceType: string }) => item.sourceType === 'coordinator_superseded',
  )
  assert.ok(supersededItem)
  assert.equal(supersededItem.payload.supersededBy, replaced.coordinator.id)
})

test('converting a queued coordinator goal to a member and canceling the conversation close every coordinator workflow', async context => {
  const root = makeTempDir('relay-auto-cancel-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '取消协调工作流',
    input: {
      clientId: 'auto-cancel-first',
      body: 'V5_PLAN_MARKER 实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const firstCoordinatorId = proposed.coordinator.id
  const queuedGoal = await postInput(app, id, {
    clientId: 'auto-cancel-convert',
    body: '改为发给具体成员的问题',
    requestedAction: 'ask',
  })
  const paused = await performAction(app, id, { action: 'pause_dispatch', reason: '验证取消' })
  assert.equal(paused.statusCode, 200, paused.body)
  const pausedView = await getConversation(app, id)
  const member = pausedView.members.find(
    (item: { projectCode: string }) => item.projectCode === 'WEB',
  )
  assert.ok(member)
  const converted = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queuedGoal.input.id}`,
    payload: {
      revision: queuedGoal.input.revision,
      recipient: { mode: 'member', memberId: member.id },
    },
  })
  assert.equal(converted.statusCode, 200, converted.body)
  assert.equal(converted.json().data.input.recipient.mode, 'member')
  assert.equal(converted.json().data.input.resolvedRecipient, member.id)
  const convertedState = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_states
       WHERE goal_input_id = ?`,
    )
    .get(queuedGoal.input.id) as { state: string }
  assert.equal(convertedState.state, 'canceled')
  const convertedJobs = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_jobs
       WHERE work_conversation_id = ? AND state_id IN (
         SELECT id FROM conversation_coordinator_states WHERE goal_input_id = ?
       )`,
    )
    .all(id, queuedGoal.input.id) as Array<{ state: string }>
  assert.equal(convertedJobs.length, 1)
  assert.equal(convertedJobs[0].state, 'canceled')
  const firstStillActive = services.db
    .prepare('SELECT state FROM conversation_coordinator_states WHERE id = ?')
    .get(firstCoordinatorId) as { state: string }
  assert.equal(firstStillActive.state, 'active')
  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queuedGoal.input.id}`,
    payload: {
      revision: converted.json().data.input.revision,
      body: '恢复自动协调后的目标',
      recipient: { mode: 'auto' },
    },
  })
  assert.equal(restored.statusCode, 200, restored.body)
  assert.equal(restored.json().data.input.recipient.mode, 'auto')
  assert.equal(restored.json().data.input.resolvedRecipient, null)
  assert.equal(restored.json().data.input.state, 'queued')
  const restoredState = services.db
    .prepare(
      `SELECT state, phase, plan_id, error FROM conversation_coordinator_states
       WHERE goal_input_id = ?`,
    )
    .get(queuedGoal.input.id) as { state: string; phase: string; plan_id: string | null; error: string }
  assert.equal(restoredState.state, 'waiting')
  assert.equal(restoredState.phase, 'routing')
  assert.equal(restoredState.plan_id, null)
  assert.equal(restoredState.error, '')
  const restoredJobs = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_jobs
       WHERE state_id IN (
         SELECT id FROM conversation_coordinator_states WHERE goal_input_id = ?
       ) ORDER BY created_at ASC, rowid ASC`,
    )
    .all(queuedGoal.input.id) as Array<{ state: string }>
  assert.equal(restoredJobs.length, 1)
  assert.equal(restoredJobs[0].state, 'queued')

  const thirdGoal = await postInput(app, id, {
    clientId: 'auto-cancel-waiting',
    body: '等待中被取消的调查目标',
    requestedAction: 'ask',
  })
  assert.equal(thirdGoal.input.state, 'queued')
  const beforeCancel = await getConversation(app, id)
  const attemptsBeforeCancel = beforeCancel.attempts.length
  const canceled = await performAction(app, id, {
    action: 'cancel',
    confirm: true,
    expectedConversationRevision: beforeCancel.conversation.revision,
    reason: '取消全部协调工作',
  })
  assert.equal(canceled.statusCode, 200, canceled.body)
  const states = services.db
    .prepare(
      `SELECT state FROM conversation_coordinator_states
       WHERE work_conversation_id = ?`,
    )
    .all(id) as Array<{ state: string }>
  assert.equal(states.length, 3)
  assert.equal(states.every((state) => state.state === 'canceled'), true)
  assert.equal(
    (services.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_coordinator_jobs
         WHERE work_conversation_id = ? AND state IN ('queued','running')`,
      )
      .get(id) as { count: number }).count,
    0,
  )
  const canceledGoal = services.db
    .prepare('SELECT state, reason FROM user_input_queue WHERE id = ?')
    .get(thirdGoal.input.id) as { state: string; reason: string }
  assert.equal(canceledGoal.state, 'canceled')
  assert.match(canceledGoal.reason, /会话已取消/)
  await delay(250)
  const afterCancel = await getConversation(app, id)
  assert.equal(afterCancel.attempts.length, attemptsBeforeCancel)
  assert.equal(afterCancel.coordinator.state, 'canceled')
})

test('withdrawing a queued coordinator goal cancels only its own waiting workflow', async context => {
  const root = makeTempDir('relay-auto-withdraw-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')

  const created = await createConversation(app, {
    projectIds: [orders.id, web.id],
    title: '撤回排队协调目标',
    input: {
      clientId: 'auto-withdraw-first',
      body: 'V5_PLAN_MARKER 实现 WEB 幂等校验',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await getConversation(app, id)
    return view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const queuedGoal = await postInput(app, id, {
    clientId: 'auto-withdraw-second',
    body: '撤回这个未来的目标和协调状态',
    requestedAction: 'ask',
  })
  const secondState = services.db
    .prepare(
      `SELECT id, state FROM conversation_coordinator_states
       WHERE goal_input_id = ?`,
    )
    .get(queuedGoal.input.id) as { id: string; state: string }
  assert.equal(secondState.state, 'waiting')
  const withdrawn = await app.inject({
    method: 'DELETE',
    url: `/api/v1/inputs/${queuedGoal.input.id}`,
    payload: { revision: queuedGoal.input.revision },
  })
  assert.equal(withdrawn.statusCode, 200, withdrawn.body)
  assert.equal(withdrawn.json().data.input.state, 'canceled')
  const stateAfter = services.db
    .prepare('SELECT state FROM conversation_coordinator_states WHERE id = ?')
    .get(secondState.id) as { state: string }
  assert.equal(stateAfter.state, 'canceled')
  const jobAfter = services.db
    .prepare('SELECT state FROM conversation_coordinator_jobs WHERE state_id = ?')
    .get(secondState.id) as { state: string }
  assert.equal(jobAfter.state, 'canceled')
  const firstAfter = services.db
    .prepare('SELECT state FROM conversation_coordinator_states WHERE id = ?')
    .get(proposed.coordinator.id) as { state: string }
  assert.equal(firstAfter.state, 'active')
  const viewAfter = await getConversation(app, id)
  assert.equal(viewAfter.coordinator.id, proposed.coordinator.id)
  assert.equal(viewAfter.coordinator.phase, 'awaiting_authorization')
  assert.equal(viewAfter.coordinator.state, 'active')
})
