import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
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

function readFakePiTrace(file: string): Array<{
  args: string[]
  prompt: string
  noTools?: boolean
  at?: string
}> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string; noTools?: boolean; at?: string })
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

type TestApp = Awaited<ReturnType<typeof createTestApp>>['app']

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

async function getCollaboration(app: TestApp, conversationId: string, at?: number): Promise<any> {
  const suffix = at === undefined ? '' : `?at=${at}`
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}/collaboration${suffix}`,
  })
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

async function waitForPlan(app: TestApp, conversationId: string, requestedState = 'proposed') {
  return until(async () => {
    const view = await getConversation(app, conversationId)
    return view.plan &&
      view.plan.state === requestedState &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
}

async function authorizePlan(app: TestApp, conversationId: string, view: any) {
  const response = await performAction(app, conversationId, {
    action: 'authorize',
    digest: view.plan.digest,
    planId: view.plan.id,
    planVersion: view.plan.version,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function waitForPendingDelivery(app: TestApp, conversationId: string, revision?: number) {
  return until(async () => {
    const view = await getConversation(app, conversationId)
    return view.currentDelivery &&
      view.currentDelivery.state === 'pending' &&
      (revision === undefined || view.currentDelivery.revision === revision) &&
      view.plan?.state === 'implemented' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
}

test('M4 delivery lifecycle: report binding, immutable acceptance, read-only follow-up and revision continuation', async context => {
  const root = makeTempDir('relay-v5-m4-delivery-')
  const repo = createTempGitRepo(root, 'web')
  const extraRepo = createTempGitRepo(root, 'pay')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo, 'WEB')
  const extra = await registerRepo(app, extraRepo, 'PAY')
  const created = await createConversation(app, {
    projectId: project.id,
    title: 'M4 交付生命周期',
    input: { clientId: 'm4-delivery', body: 'V5_PLAN_MARKER 帮我修一下 createOrder 幂等' },
  })
  const id = created.conversation.id
  const proposed = await waitForPlan(app, id)
  await authorizePlan(app, id, proposed)
  const ready = await waitForPendingDelivery(app, id, 1)
  const delivery = ready.currentDelivery
  assert.equal(ready.deliveries.length, 1)
  assert.equal(ready.deliveryDecisions.length, 0)
  assert.equal(ready.deliveryGate.enabled, true)
  assert.deepEqual(ready.deliveryGate.blockers, [])
  assert.equal(ready.deliveryGate.reportSeq, delivery.reportSeq)
  assert.equal(ready.deliveryGate.actionId, delivery.actionId)
  assert.match(delivery.digest, /^[a-f0-9]{64}$/)
  assert.ok(delivery.reportSeq > 0)
  assert.ok(delivery.actionId)
  assert.equal(delivery.evidence.steps.length, 1)
  assert.equal(delivery.evidence.steps[0].projectCode, 'WEB')
  assert.equal(delivery.evidence.steps[0].acceptanceState, 'accepted')
  assert.ok(delivery.evidence.steps[0].commit)
  assert.ok(delivery.evidence.verification.checks.length >= 1)
  const reportItem = ready.items.find(
    (item: any) =>
      item.sourceType === 'delivery_report' &&
      item.payload?.deliveryRevisionId === delivery.id,
  )
  assert.ok(reportItem)
  assert.equal(reportItem.seq, delivery.reportSeq)
  assert.equal(reportItem.payload.digest, delivery.digest)
  assert.equal(reportItem.payload.actionId, delivery.actionId)

  const baseAccept = {
    action: 'accept_delivery',
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
  }
  for (const [label, patch] of [
    ['digest', { digest: '0'.repeat(64) }],
    ['actionId', { actionId: 'DLACT-stale' }],
    ['reportSeq', { reportSeq: delivery.reportSeq + 1 }],
    ['conversationRevision', { expectedConversationRevision: 0 }],
  ] as const) {
    const conflict = await performAction(app, id, { ...baseAccept, ...patch })
    assert.equal(conflict.statusCode, 409, `${label}: ${conflict.body}`)
    assert.equal(conflict.json().error.code, 'VERSION_CONFLICT', label)
  }
  assert.equal((await getConversation(app, id)).currentDelivery.state, 'pending')

  const acceptedResponse = await performAction(app, id, {
    ...baseAccept,
    expectedConversationRevision: ready.conversation.revision,
    reason: '核对证据后签收',
  })
  assert.equal(acceptedResponse.statusCode, 200, acceptedResponse.body)
  const accepted = acceptedResponse.json().data
  assert.equal(accepted.delivery.state, 'accepted')
  assert.ok(accepted.delivery.acceptedAt)
  assert.equal(accepted.decision.action, 'accepted')
  assert.equal(accepted.conversationView.currentDelivery.state, 'accepted')
  assert.ok(
    accepted.conversationView.deliveryDecisions.some(
      (item: any) => item.action === 'accepted' && item.revisionDigest === delivery.digest,
    ),
  )
  const again = await performAction(app, id, baseAccept)
  assert.equal(again.statusCode, 409, again.body)
  assert.equal(again.json().error.code, 'VERSION_CONFLICT')
  assert.throws(
    () =>
      services.db
        .prepare("UPDATE delivery_revisions SET state = 'pending' WHERE id = ?")
        .run(delivery.id),
    /accepted delivery revisions are immutable/,
  )

  const afterAccept = await getConversation(app, id)
  assert.equal(afterAccept.deliveryFollowup.available, true)
  assert.equal(afterAccept.deliveryFollowup.deliveryRevisionId, delivery.id)
  assert.equal(afterAccept.phase, 'delivery')
  assert.equal(afterAccept.missions.length, 1)
  const attemptsBeforeFollowup = afterAccept.attempts.length
  await postInput(app, id, {
    clientId: 'm4-delivery-followup',
    body: '基于已签收交付解释这次改动和风险',
    requestedAction: 'ask',
  })
  const followed = await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length > attemptsBeforeFollowup &&
      view.activeAttemptIds.length === 0 &&
      view.inputs.some(
        (item: any) =>
          item.clientId === 'm4-delivery-followup' && item.state === 'applied',
      )
      ? view
      : undefined
  })
  const followupAttempt = followed.attempts.find(
    (attempt: any) => attempt.configSnapshot.deliveryFollowup?.revisionId === delivery.id,
  )
  assert.ok(followupAttempt)
  assert.equal(followupAttempt.configSnapshot.readOnly, true)
  assert.equal(followupAttempt.configSnapshot.turnMode, 'answer')
  assert.equal(followupAttempt.configSnapshot.toolMode, 'none')
  const followupReply = followed.items.find(
    (item: any) =>
      item.kind === 'message' &&
      item.sourceType === 'attempt_reply' &&
      item.payload?.attemptId === followupAttempt.id,
  )
  assert.ok(followupReply)
  assert.match(followupReply.body, /已签收交付只读追问：仅使用冻结交付证据。/)
  const followupTrace = readFakePiTrace(traceFile).find(
    (entry) =>
      entry.noTools === true &&
      entry.prompt.startsWith('## Matrix Agent V5 · 已签收交付只读追问'),
  )
  assert.ok(followupTrace)
  assert.equal(followed.deliveries.length, 1)
  assert.equal(followed.currentDelivery.id, delivery.id)
  assert.equal(followed.currentDelivery.state, 'accepted')
  assert.equal(followed.attempts.some((attempt: any) => attempt.configSnapshot.readOnly === false), true)

  const continuedResponse = await performAction(app, id, {
    action: 'continue_revision',
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    reason: '补充下一轮接口兼容性改进',
    expectedConversationRevision: followed.conversation.revision,
  })
  assert.equal(continuedResponse.statusCode, 200, continuedResponse.body)
  const continued = continuedResponse.json().data
  assert.equal(continued.previousDelivery.state, 'accepted')
  assert.equal(continued.previousDelivery.id, delivery.id)
  assert.equal(continued.delivery.state, 'draft')
  assert.equal(continued.delivery.revision, 2)
  assert.notEqual(continued.delivery.missionId, delivery.missionId)
  assert.equal(continued.episode, 2)
  const afterContinue = await getConversation(app, id)
  assert.equal(afterContinue.deliveries.length, 2)
  assert.equal(afterContinue.deliveries[0].state, 'accepted')
  assert.equal(afterContinue.deliveries[1].state, 'draft')
  assert.equal(afterContinue.currentDelivery.id, continued.delivery.id)
  assert.equal(afterContinue.missions.length, 2)
  assert.equal(afterContinue.missions[1].episode, 2)
  assert.equal(afterContinue.conversation.activeMissionId, continued.missionId)

  const includedResponse = await performAction(app, id, {
    action: 'include_project',
    projectId: extra.id,
    purpose: '只读核对支付侧接口兼容性',
    expectedConversationRevision: afterContinue.conversation.revision,
  })
  assert.equal(includedResponse.statusCode, 200, includedResponse.body)
  assert.equal(includedResponse.json().data.conversation.kind, 'team')
  assert.equal(includedResponse.json().data.members.length, 2)
  const afterInclude = await getConversation(app, id)
  assert.equal(afterInclude.conversation.kind, 'team')
  assert.deepEqual(
    afterInclude.members.map((member: any) => member.projectCode).sort(),
    ['PAY', 'WEB'],
  )
  const episodeOne = services.db
    .prepare('SELECT project_ids_json FROM missions WHERE id = ?')
    .get(delivery.missionId) as { project_ids_json: string }
  const episodeTwo = services.db
    .prepare('SELECT project_ids_json FROM missions WHERE id = ?')
    .get(continued.missionId) as { project_ids_json: string }
  assert.deepEqual(JSON.parse(episodeOne.project_ids_json), [project.id])
  assert.deepEqual(JSON.parse(episodeTwo.project_ids_json).sort(), [extra.id, project.id].sort())
  assert.ok(
    afterInclude.items.some(
      (item: any) =>
        item.sourceType === 'member_include' && item.payload?.projectCode === 'PAY',
    ),
  )
  assert.ok(
    afterInclude.replay.snapshots.some((snapshot: any) =>
      snapshot.label.startsWith('project.included:'),
    ),
  )
})

test('M4 joint test: required multi-repo gate, fail/rerun binding, rework and old-attempt isolation', async context => {
  const root = makeTempDir('relay-v5-m4-joint-')
  const traceFile = enableFakePiTrace(root, context)
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const runnerPath = path.join(root, 'joint-runner.mjs')
  const passingRunner = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    'fixtures',
    'fake-joint.mjs',
  )
  const failingRunner = [
    "import { readFileSync } from 'node:fs'",
    "const { revision } = JSON.parse(readFileSync(process.argv[2], 'utf8'))",
    "console.log(JSON.stringify({ revision, checks: [{ name: 'ORDERS checkout', passed: false, detail: 'ORDERS integration failed' }] }))",
    '',
  ].join('\n')
  fs.copyFileSync(passingRunner, runnerPath)
  const instance = await createTestApp(root, {
    integrationRequired: true,
    integrationRunner: runnerPath,
  })
  context.after(instance.close)
  const { app } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, pay.id],
    title: 'M4 三仓联调',
    input: {
      clientId: 'm4-joint',
      body: 'V5_PLAN_THREE 帮我实现三仓协作',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await waitForPlan(app, id)
  await authorizePlan(app, id, proposed)
  const ready = await waitForPendingDelivery(app, id, 1)
  assert.equal(ready.jointTest.required, true)
  assert.equal(ready.jointTest.state, 'not_run')
  assert.equal(ready.jointTest.canRun, true)
  assert.equal(ready.jointTest.ready, true)
  assert.equal(ready.jointTest.history.length, 0)
  assert.deepEqual(
    ready.jointTest.projects.map((project: any) => project.code),
    ['ORDERS', 'WEB'],
  )
  assert.deepEqual(ready.jointTest.blockers, [])
  assert.ok(ready.deliveryGate.blockers.some((item: string) => /联调/.test(item)))
  const blockedAccept = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: ready.currentDelivery.id,
    digest: ready.currentDelivery.digest,
    actionId: ready.currentDelivery.actionId,
    reportSeq: ready.currentDelivery.reportSeq,
  })
  assert.equal(blockedAccept.statusCode, 409, blockedAccept.body)
  assert.equal(blockedAccept.json().error.code, 'ACTION_NOT_READY')
  assert.ok(
    blockedAccept.json().error.details.blockers.some((item: string) => /联调/.test(item)),
  )

  const firstRun = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: ready.currentDelivery.id,
    digest: ready.currentDelivery.digest,
  })
  assert.equal(firstRun.statusCode, 200, firstRun.body)
  const firstAttemptId = firstRun.json().data.attempt.id
  assert.ok(firstRun.json().data.attempt.attempt === 1)
  const passedView = await until(async () => {
    const view = await getConversation(app, id)
    return view.jointTest?.latest?.id === firstAttemptId &&
      view.jointTest.latest.state === 'passed'
      ? view
      : undefined
  })
  assert.equal(passedView.jointTest.state, 'passed')
  assert.equal(passedView.jointTest.history.length, 1)
  assert.match(passedView.jointTest.latest.resultDigest, /^[a-f0-9]{64}$/)
  assert.equal(passedView.jointTest.latest.result.state, 'passed')
  assert.equal(passedView.jointTest.latest.result.checks.length, 2)
  assert.ok(passedView.jointTest.latest.result.checks.every((check: any) => check.passed))
  assert.deepEqual(passedView.deliveryGate.blockers, [])
  assert.equal(passedView.jointTest.canRerun, true)
  const missingPrevious = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: ready.currentDelivery.id,
    digest: ready.currentDelivery.digest,
  })
  assert.equal(missingPrevious.statusCode, 409, missingPrevious.body)
  assert.equal(missingPrevious.json().error.code, 'VERSION_CONFLICT')
  const wrongPrevious = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: ready.currentDelivery.id,
    digest: ready.currentDelivery.digest,
    previousAttemptId: 'JTA-stale',
  })
  assert.equal(wrongPrevious.statusCode, 409, wrongPrevious.body)
  assert.equal(wrongPrevious.json().error.code, 'VERSION_CONFLICT')

  const acceptV1 = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: passedView.currentDelivery.id,
    digest: passedView.currentDelivery.digest,
    actionId: passedView.currentDelivery.actionId,
    reportSeq: passedView.currentDelivery.reportSeq,
  })
  assert.equal(acceptV1.statusCode, 200, acceptV1.body)
  const acceptedV1 = acceptV1.json().data.delivery
  assert.equal(acceptedV1.state, 'accepted')
  assert.equal(acceptedV1.evidence.joint.state, 'passed')
  assert.equal(acceptedV1.evidence.joint.attemptId, firstAttemptId)
  assert.match(acceptedV1.evidence.joint.resultDigest, /^[a-f0-9]{64}$/)

  const continueV1 = await performAction(app, id, {
    action: 'continue_revision',
    deliveryRevisionId: acceptedV1.id,
    digest: acceptedV1.digest,
    reason: '继续完成三仓下一修订',
  })
  assert.equal(continueV1.statusCode, 200, continueV1.body)
  const draftV2 = continueV1.json().data
  assert.equal(draftV2.delivery.state, 'draft')
  assert.equal(draftV2.delivery.revision, 2)
  await postInput(app, id, {
    clientId: 'm4-joint-v2',
    body: 'V5_PLAN_THREE 继续三仓修订',
    requestedAction: 'plan',
  })
  const proposedV2 = await waitForPlan(app, id)
  assert.notEqual(proposedV2.plan.id, proposed.plan.id)
  await authorizePlan(app, id, proposedV2)
  const pendingV2 = await waitForPendingDelivery(app, id, 2)
  assert.notEqual(pendingV2.currentDelivery.id, acceptedV1.id)
  assert.equal(pendingV2.jointTest.history.length, 0)
  assert.equal(pendingV2.jointTest.state, 'not_run')
  assert.ok(
    pendingV2.deliveryGate.blockers.some((item: string) => /联调/.test(item)),
  )

  const webStepId = pendingV2.plan.steps.find((step: any) => step.projectCode === 'WEB').id
  const ordersStepId = pendingV2.plan.steps.find((step: any) => step.projectCode === 'ORDERS').id
  const payStepId = pendingV2.plan.steps.find((step: any) => step.projectCode === 'PAY').id
  const executeAttemptsByStep = (view: any, stepId: string) =>
    view.attempts.filter(
      (attempt: any) =>
        attempt.configSnapshot.turnMode === 'execute' &&
        attempt.configSnapshot.stepId === stepId,
    )
  const latestAttemptByStart = (attempts: any[]) =>
    attempts.reduce(
      (latest, attempt) =>
        !latest || String(attempt.startedAt ?? '') >= String(latest.startedAt ?? '')
          ? attempt
          : latest,
      undefined as any,
    )
  const webAttemptsBefore = executeAttemptsByStep(pendingV2, webStepId).length
  const ordersAttemptsBefore = executeAttemptsByStep(pendingV2, ordersStepId).length
  const payAttemptsBefore = executeAttemptsByStep(pendingV2, payStepId).length
  const oldOrdersAttempt = latestAttemptByStart(executeAttemptsByStep(pendingV2, ordersStepId))
  assert.ok(oldOrdersAttempt?.headCommit)

  const reworkReason = 'D21_REWORK_REASON 订单接口缺少幂等键说明，请返工'
  const rework = await performAction(app, id, {
    action: 'rework',
    deliveryRevisionId: pendingV2.currentDelivery.id,
    digest: pendingV2.currentDelivery.digest,
    stepId: ordersStepId,
    reason: reworkReason,
    expectedConversationRevision: pendingV2.conversation.revision,
  })
  assert.equal(rework.statusCode, 200, rework.body)
  const reworked = rework.json().data
  assert.equal(reworked.delivery.state, 'rework_requested')
  assert.deepEqual(
    [...reworked.affectedStepIds].sort(),
    [ordersStepId, payStepId].sort(),
  )
  const pendingV3 = await waitForPendingDelivery(app, id, 3)
  assert.equal(pendingV3.deliveries.find((item: any) => item.id === pendingV2.currentDelivery.id).state, 'rework_requested')
  assert.equal(pendingV3.currentDelivery.state, 'pending')
  assert.notEqual(pendingV3.currentDelivery.digest, pendingV2.currentDelivery.digest)
  assert.equal(executeAttemptsByStep(pendingV3, webStepId).length, webAttemptsBefore)
  assert.ok(executeAttemptsByStep(pendingV3, ordersStepId).length > ordersAttemptsBefore)
  assert.ok(executeAttemptsByStep(pendingV3, payStepId).length > payAttemptsBefore)
  const newOrdersAttempt = latestAttemptByStart(executeAttemptsByStep(pendingV3, ordersStepId))
  assert.ok(newOrdersAttempt)
  assert.notEqual(newOrdersAttempt.headCommit, oldOrdersAttempt.headCommit)
  const reworkDecision = pendingV3.deliveryDecisions.find(
    (decision: any) =>
      decision.action === 'rework' &&
      decision.deliveryRevisionId === pendingV2.currentDelivery.id &&
      decision.stepId === ordersStepId,
  )
  assert.ok(reworkDecision)
  const newPayAttempt = latestAttemptByStart(executeAttemptsByStep(pendingV3, payStepId))
  assert.ok(newPayAttempt)
  // D21: the user's rework requirement reaches ONLY the latest reworked
  // step/project/delivery revision, not unrelated or downstream steps.
  assert.deepEqual(newOrdersAttempt.configSnapshot.rework, {
    decisionId: reworkDecision.id,
    deliveryRevisionId: pendingV2.currentDelivery.id,
    deliveryRevision: 2,
  })
  assert.equal(newPayAttempt.configSnapshot.rework, undefined)
  const reworkTrace = readFakePiTrace(traceFile).filter((entry) =>
    entry.prompt.includes('D21_REWORK_REASON'),
  )
  assert.equal(reworkTrace.length, 1, `expected one rework prompt, got ${reworkTrace.length}`)
  assert.match(reworkTrace[0]!.prompt, /## 本次返工要求（仅限本步骤）/)
  assert.match(reworkTrace[0]!.prompt, new RegExp(`返工决定：${reworkDecision.id}`))
  assert.match(reworkTrace[0]!.prompt, new RegExp(`v2（${pendingV2.currentDelivery.id}）`))
  assert.match(reworkTrace[0]!.prompt, /D21_REWORK_REASON 订单接口缺少幂等键说明，请返工/)
  assert.match(reworkTrace[0]!.prompt, /必须在本步骤内落实上述返工要求并提交新的可验证变更/)
  assert.ok(
    readFakePiTrace(traceFile).every(
      (entry) => entry.prompt.includes('D21_REWORK_REASON') || !entry.prompt.includes('## 本次返工要求'),
    ),
  )
  assert.equal(pendingV3.jointTest.history.length, 0)
  assert.ok(
    pendingV3.deliveryGate.blockers.some((item: string) => /联调/.test(item)),
  )

  const takeoverTarget = pendingV3.takeoverTargets.find((item: any) => item.projectCode === 'ORDERS')
  assert.ok(takeoverTarget)
  const takeover = await performAction(app, id, {
    action: 'takeover',
    projectId: orders.id,
    expectedImpactRevision: takeoverTarget.currentImpactRevision,
  })
  assert.equal(takeover.statusCode, 200, takeover.body)
  const activeTakeover = takeover.json().data.takeover
  assert.equal(activeTakeover.active, true)
  const blockedByTakeover = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: pendingV3.currentDelivery.id,
    digest: pendingV3.currentDelivery.digest,
  })
  assert.equal(blockedByTakeover.statusCode, 409, blockedByTakeover.body)
  assert.equal(blockedByTakeover.json().error.code, 'ACTION_NOT_READY')
  assert.ok(
    blockedByTakeover.json().error.details.blockers.some((item: string) => /接管/.test(item)),
  )
  const takeoverView = await getConversation(app, id)
  const refreshedTarget = takeoverView.takeoverTargets.find((item: any) => item.projectId === orders.id)
  assert.ok(refreshedTarget?.activeTakeoverId)
  const handback = await performAction(app, id, {
    action: 'handback',
    projectId: orders.id,
    token: activeTakeover.token,
    expectedImpactRevision: refreshedTarget.currentImpactRevision,
  })
  assert.equal(handback.statusCode, 200, handback.body)
  assert.equal(handback.json().data.takeover.active, false)

  fs.writeFileSync(runnerPath, failingRunner, 'utf8')
  const failedRun = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: pendingV3.currentDelivery.id,
    digest: pendingV3.currentDelivery.digest,
  })
  assert.equal(failedRun.statusCode, 200, failedRun.body)
  const failedAttemptId = failedRun.json().data.attempt.id
  const failedView = await until(async () => {
    const view = await getConversation(app, id)
    return view.jointTest?.latest?.id === failedAttemptId &&
      view.jointTest.latest.state === 'failed'
      ? view
      : undefined
  })
  assert.equal(failedView.jointTest.latest.result.state, 'failed')
  assert.deepEqual(failedView.jointTest.latest.failureProjects, ['ORDERS'])
  const blockedAfterFail = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: failedView.currentDelivery.id,
    digest: failedView.currentDelivery.digest,
    actionId: failedView.currentDelivery.actionId,
    reportSeq: failedView.currentDelivery.reportSeq,
  })
  assert.equal(blockedAfterFail.statusCode, 409, blockedAfterFail.body)
  assert.equal(blockedAfterFail.json().error.code, 'ACTION_NOT_READY')
  assert.ok(
    blockedAfterFail.json().error.details.blockers.some((item: string) => /联调未通过/.test(item)),
  )

  fs.copyFileSync(passingRunner, runnerPath)
  const staleWithoutPrevious = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: failedView.currentDelivery.id,
    digest: failedView.currentDelivery.digest,
  })
  assert.equal(staleWithoutPrevious.statusCode, 409, staleWithoutPrevious.body)
  assert.equal(staleWithoutPrevious.json().error.code, 'VERSION_CONFLICT')
  const rerun = await performAction(app, id, {
    action: 'run_joint_test',
    deliveryRevisionId: failedView.currentDelivery.id,
    digest: failedView.currentDelivery.digest,
    previousAttemptId: failedAttemptId,
  })
  assert.equal(rerun.statusCode, 200, rerun.body)
  const rerunAttemptId = rerun.json().data.attempt.id
  const rerunPassed = await until(async () => {
    const view = await getConversation(app, id)
    return view.jointTest?.latest?.id === rerunAttemptId &&
      view.jointTest.latest.state === 'passed'
      ? view
      : undefined
  })
  assert.equal(rerunPassed.jointTest.history.length, 2)
  assert.ok(rerunPassed.jointTest.history.some((attempt: any) => attempt.id === failedAttemptId && attempt.state === 'failed'))
  const acceptV3 = await performAction(app, id, {
    action: 'accept_delivery',
    deliveryRevisionId: rerunPassed.currentDelivery.id,
    digest: rerunPassed.currentDelivery.digest,
    actionId: rerunPassed.currentDelivery.actionId,
    reportSeq: rerunPassed.currentDelivery.reportSeq,
  })
  assert.equal(acceptV3.statusCode, 200, acceptV3.body)
  assert.equal(acceptV3.json().data.delivery.state, 'accepted')
  assert.equal(acceptV3.json().data.delivery.evidence.joint.attemptId, rerunAttemptId)
})

test('M4 takeover: notes, impact CAS and blocking new project steps until handback', async context => {
  const root = makeTempDir('relay-v5-m4-takeover-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, pay.id],
    title: 'M4 接管门禁',
    input: {
      clientId: 'm4-takeover',
      body: 'V5_PLAN_THREE 帮我实现三仓协作',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  const proposed = await waitForPlan(app, id)
  const paused = await performAction(app, id, {
    action: 'pause_dispatch',
    expectedConversationRevision: proposed.conversation.revision,
    reason: '接管前暂缓',
  })
  assert.equal(paused.statusCode, 200, paused.body)
  const holdId = paused.json().data.holdId
  await authorizePlan(app, id, proposed)
  await delay(120)
  const pausedView = await getConversation(app, id)
  assert.equal(pausedView.activeHoldId, holdId)
  assert.equal(
    pausedView.attempts.filter((attempt: any) => attempt.configSnapshot.turnMode === 'execute').length,
    0,
  )
  const target = pausedView.takeoverTargets.find((item: any) => item.projectCode === 'WEB')
  assert.ok(target)
  assert.equal(target.activeTakeoverId, null)
  const takeoverResponse = await performAction(app, id, {
    action: 'takeover',
    projectId: web.id,
    expectedImpactRevision: target.currentImpactRevision,
    expectedConversationRevision: pausedView.conversation.revision,
  })
  assert.equal(takeoverResponse.statusCode, 200, takeoverResponse.body)
  const takeover = takeoverResponse.json().data.takeover
  assert.equal(takeover.projectCode, 'WEB')
  assert.equal(takeover.active, true)
  assert.equal(takeover.blocked, 'hold')
  const duplicate = await performAction(app, id, {
    action: 'takeover',
    projectId: web.id,
    expectedImpactRevision: target.currentImpactRevision,
  })
  assert.equal(duplicate.statusCode, 409, duplicate.body)
  assert.equal(duplicate.json().error.code, 'VERSION_CONFLICT')
  const noteResponse = await performAction(app, id, {
    action: 'project_note',
    projectId: web.id,
    token: takeover.token,
    body: '正在手动修正前端路由，请勿启动该仓库步骤。',
  })
  assert.equal(noteResponse.statusCode, 200, noteResponse.body)
  assert.equal(noteResponse.json().data.takeover.notes.length, 1)
  assert.match(noteResponse.json().data.takeover.notes[0].body, /手动修正前端路由/)

  const resumed = await performAction(app, id, {
    action: 'resume_dispatch',
    holdId,
  })
  assert.equal(resumed.statusCode, 200, resumed.body)
  const partiallyDone = await until(async () => {
    const view = await getConversation(app, id)
    const ordersStep = view.plan?.steps.find((step: any) => step.projectCode === 'ORDERS')
    const payStep = view.plan?.steps.find((step: any) => step.projectCode === 'PAY')
    return ordersStep?.state === 'done' &&
      payStep?.state === 'done' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const webStep = partiallyDone.plan.steps.find((step: any) => step.projectCode === 'WEB')
  assert.equal(webStep.state, 'pending')
  assert.equal(
    partiallyDone.attempts.some(
      (attempt: any) =>
        attempt.projectId === web.id && attempt.configSnapshot.turnMode === 'execute',
    ),
    false,
  )
  const activeTakeover = partiallyDone.takeovers.find(
    (item: any) => item.projectId === web.id && item.active,
  )
  assert.ok(activeTakeover)
  assert.equal(activeTakeover.queuedInputCount, 0)
  assert.deepEqual(activeTakeover.runningAttemptIds, [])
  const staleHandback = await performAction(app, id, {
    action: 'handback',
    projectId: web.id,
    token: activeTakeover.token,
    expectedImpactRevision: target.currentImpactRevision,
  })
  assert.equal(staleHandback.statusCode, 409, staleHandback.body)
  assert.equal(staleHandback.json().error.code, 'VERSION_CONFLICT')
  const freshTarget = partiallyDone.takeoverTargets.find((item: any) => item.projectId === web.id)
  assert.ok(freshTarget)
  const handback = await performAction(app, id, {
    action: 'handback',
    projectId: web.id,
    token: activeTakeover.token,
    expectedImpactRevision: freshTarget.currentImpactRevision,
  })
  assert.equal(handback.statusCode, 200, handback.body)
  assert.equal(handback.json().data.changed, true)
  assert.equal(handback.json().data.takeover.active, false)
  const finished = await waitForPendingDelivery(app, id, 1)
  assert.equal(
    finished.plan.steps.every(
      (step: any) => step.state === 'done' && step.acceptanceState === 'accepted',
    ),
    true,
  )
  assert.ok(
    finished.attempts.some(
      (attempt: any) =>
        attempt.projectId === web.id && attempt.configSnapshot.turnMode === 'execute',
    ),
  )
  assert.equal(
    finished.takeoverTargets.find((item: any) => item.projectId === web.id).activeTakeoverId,
    null,
  )
})

test('M4 decisions and retries: four pending kinds, CAS resolution, failed coordinator and finalization jobs', async context => {
  const root = makeTempDir('relay-v5-m4-decisions-')
  const repo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo, 'WEB')
  const created = await createConversation(app, {
    projectId: project.id,
    title: 'M4 决策与重试',
    input: { clientId: 'm4-decisions', body: '帮我只读调查一下仓库结构' },
  })
  const id = created.conversation.id
  const investigated = await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length === 1 &&
      view.attempts[0].outcome === 'completed' &&
      view.activeAttemptIds.length === 0
      ? view
      : undefined
  })
  const missionId = investigated.missions[0].missionId
  const now = new Date().toISOString()
  const caseId = 'CASE-M4'
  services.db
    .prepare(
      `INSERT INTO conversation_cases(
        id, work_conversation_id, mission_id, purpose, reason, expected_result,
        related_step_ids_json, dependency_refs_json, evidence_refs_json, blocking, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 1, 'sent', ?, ?)`,
    )
    .run(caseId, id, missionId, '前端是否复用旧路由', '存在两条路由定义', '确认路由归属', now, now)
  const messageId = 'MSG-M4'
  services.db
    .prepare(
      `INSERT INTO mission_messages(
        id, mission_id, author_type, author_name, type, topic, body, requires_human, state, created_at
      ) VALUES (?, ?, 'system', 'Relay', 'escalation', ?, ?, 1, 'pending', ?)`,
    )
    .run(messageId, missionId, '需要确认发布窗口', '当前窗口是否允许变更？', now)
  const decisionId = 'DEC-M4'
  services.db
    .prepare(
      `INSERT INTO mission_decisions(
        id, mission_id, category, subject_type, decision, reason, state, created_at
      ) VALUES (?, ?, 'scope', 'api_contract', 'proposed', '接口版本存在分歧', 'needs_human', ?)`,
    )
    .run(decisionId, missionId, now)
  const approvalRunId = 'RUN-M4-APPROVAL'
  const run = investigated.attempts[0]
  services.db
    .prepare(
      `INSERT INTO runs(
        id, mission_id, project_id, task_id, task, task_en, prompt, harness,
        state, phase, phase_en, branch, worktree, started_at, base_commit, created_at, updated_at, attempt
      ) VALUES (?, ?, ?, 'TASK-M4-APPROVAL', '等待审批', 'Awaiting approval', 'approval',
        'PI', 'blocked', '等待审批', 'Awaiting approval', 'main', ?, ?, '0000000000000000000000000000000000000000', ?, ?, 1)`,
    )
    .run(approvalRunId, missionId, project.id, run.worktree, now, now, now)
  const approvalId = 'APR-M4'
  services.db
    .prepare(
      `INSERT INTO approvals(
        id, run_id, mission_id, project_code, requested_by, risk, state, title, title_en,
        requested_action, requested_action_en, rationale, rationale_en, trigger_type, requested_at
      ) VALUES (?, ?, ?, 'WEB', 'PI', 'medium', 'pending', ?, ?, ?, ?, ?, ?, 'approval', ?)`,
    )
    .run(
      approvalId,
      approvalRunId,
      missionId,
      '确认写入范围',
      'Confirm write scope',
      '批准一次写入',
      'Approve one write',
      '需要越过一个门禁',
      'Need to cross a gate',
      now,
    )

  const pending = await getConversation(app, id)
  assert.deepEqual(
    pending.decisions.map((item: any) => item.kind).sort(),
    ['approval', 'case', 'decision', 'message'],
  )
  const staleDecision = await performAction(app, id, {
    action: 'decide',
    kind: 'case',
    targetId: caseId,
    decision: 'accepted',
    resolution: '旧版本决定',
    expectedConversationRevision: pending.conversation.revision + 1,
  })
  assert.equal(staleDecision.statusCode, 409, staleDecision.body)
  assert.equal(staleDecision.json().error.code, 'VERSION_CONFLICT')

  const decideCase = await performAction(app, id, {
    action: 'decide',
    kind: 'case',
    targetId: caseId,
    decision: 'accepted',
    resolution: '复用旧路由并保留兼容层',
  })
  assert.equal(decideCase.statusCode, 200, decideCase.body)
  assert.equal(decideCase.json().data.rejected, false)
  const afterCase = await getConversation(app, id)
  assert.equal(afterCase.cases.find((item: any) => item.id === caseId).state, 'decided')
  assert.ok(
    afterCase.cases
      .find((item: any) => item.id === caseId)
      .events.some((event: any) => event.kind === 'decided'),
  )

  const decideMessage = await performAction(app, id, {
    action: 'decide',
    kind: 'message',
    targetId: messageId,
    decision: 'accepted',
    resolution: '允许在当前发布窗口变更',
    expectedConversationRevision: afterCase.conversation.revision,
  })
  assert.equal(decideMessage.statusCode, 200, decideMessage.body)
  assert.equal(decideMessage.json().data.kind, 'message')
  const messageRow = services.db
    .prepare('SELECT state FROM mission_messages WHERE id = ?')
    .get(messageId) as { state: string }
  assert.equal(messageRow.state, 'resolved')

  const decideMission = await performAction(app, id, {
    action: 'decide',
    kind: 'decision',
    targetId: decisionId,
    decision: 'rejected',
    resolution: '暂不修改接口版本',
  })
  assert.equal(decideMission.statusCode, 200, decideMission.body)
  assert.equal(decideMission.json().data.rejected, true)
  const decisionRow = services.db
    .prepare('SELECT state FROM mission_decisions WHERE id = ?')
    .get(decisionId) as { state: string }
  assert.equal(decisionRow.state, 'rejected')

  const decideApproval = await performAction(app, id, {
    action: 'decide',
    kind: 'approval',
    targetId: approvalId,
    decision: 'approved',
    resolution: '批准写入范围',
  })
  assert.equal(decideApproval.statusCode, 200, decideApproval.body)
  assert.equal(decideApproval.json().data.approval.approval.state, 'approved')
  const approvalRow = services.db
    .prepare('SELECT state FROM approvals WHERE id = ?')
    .get(approvalId) as { state: string }
  assert.equal(approvalRow.state, 'approved')
  const approvalRun = services.db
    .prepare('SELECT state FROM runs WHERE id = ?')
    .get(approvalRunId) as { state: string }
  assert.equal(approvalRun.state, 'waiting')
  assert.equal((await getConversation(app, id)).decisions.length, 0)

  const coordinatorJobId = 'PMJ-M4'
  services.db
    .prepare(
      'INSERT INTO coordinator_sessions(mission_id, roster_json, created_at) VALUES (?, ?, ?)',
    )
    .run(missionId, JSON.stringify([{ id: project.id, code: 'WEB', name: 'WEB' }]), now)
  services.db
    .prepare(
      `INSERT INTO coordinator_jobs(
        id, mission_id, kind, state, question, error, available_at, created_at, updated_at
      ) VALUES (?, ?, 'ask', 'failed', '检查当前阶段', 'temporary coordinator failure', ?, ?, ?)`,
    )
    .run(coordinatorJobId, missionId, now, now, now)
  const finalizationRunId = run.runId
  const finalizationAttempt = 1
  services.db
    .prepare(
      `INSERT INTO run_finalization_jobs(
        run_id, attempt, state, attempts, last_error, next_retry_at, lease_until, started_at, updated_at
      ) VALUES (?, ?, 'failed', 2, 'temporary finalization failure', NULL, NULL, ?, ?)`,
    )
    .run(finalizationRunId, finalizationAttempt, now, now)
  const withJobs = await getConversation(app, id)
  assert.equal(withJobs.retryableJobs.length, 2)
  assert.deepEqual(
    withJobs.retryableJobs.map((job: any) => job.kind).sort(),
    ['coordinator_job', 'run_finalization_job'],
  )
  const retryCoordinator = await performAction(app, id, {
    action: 'retry_job',
    jobId: coordinatorJobId,
    kind: 'coordinator_job',
    expectedConversationRevision: withJobs.conversation.revision,
  })
  assert.equal(retryCoordinator.statusCode, 200, retryCoordinator.body)
  assert.equal(retryCoordinator.json().data.retried, true)
  const coordinatorRow = services.db
    .prepare('SELECT state, error FROM coordinator_jobs WHERE id = ?')
    .get(coordinatorJobId) as { state: string; error: string | null }
  assert.equal(coordinatorRow.state, 'queued')
  assert.equal(coordinatorRow.error, null)
  const retryFinalization = await performAction(app, id, {
    action: 'retry_job',
    jobId: `${finalizationRunId}:${finalizationAttempt}`,
    kind: 'run_finalization_job',
  })
  assert.equal(retryFinalization.statusCode, 200, retryFinalization.body)
  assert.equal(retryFinalization.json().data.retried, true)
  const finalizationRow = services.db
    .prepare('SELECT state FROM run_finalization_jobs WHERE run_id = ? AND attempt = ?')
    .get(finalizationRunId, finalizationAttempt) as { state: string }
  assert.equal(finalizationRow.state, 'completed')
  const afterRetries = await getConversation(app, id)
  assert.equal(
    afterRetries.retryableJobs.some((job: any) => job.id === coordinatorJobId),
    false,
  )
  assert.equal(
    afterRetries.retryableJobs.some((job: any) => job.kind === 'run_finalization_job'),
    false,
  )
  await new Promise((resolveWait) => setTimeout(resolveWait, 450))
  const retriedCoordinator = services.db
    .prepare('SELECT state, error FROM coordinator_jobs WHERE id = ?')
    .get(coordinatorJobId) as { state: string; error: string | null }
  assert.equal(retriedCoordinator.state, 'queued', 'disabled coordinator runtime must not claim queued work')
  assert.equal(retriedCoordinator.error, null)
  assert.ok(
    afterRetries.items.filter((item: any) => item.sourceType === 'job_retry').length >= 2,
  )
})

test('M4 replay: exact and partial snapshots, bounds, read-only capabilities and no future leakage', async context => {
  const root = makeTempDir('relay-v5-m4-replay-')
  const repo = createTempGitRepo(root, 'web')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo, 'WEB')
  const created = await createConversation(app, {
    projectId: project.id,
    title: 'M4 历史回放',
    input: { clientId: 'm4-replay', body: 'V5_PLAN_MARKER 帮我修一下 createOrder 幂等' },
  })
  const id = created.conversation.id
  const proposed = await waitForPlan(app, id)
  assert.ok(proposed.replay.snapshots.length >= 1)
  const proposedCursor = proposed.replay.latestCursor
  assert.ok(proposedCursor && proposedCursor > 0)
  await authorizePlan(app, id, proposed)
  const ready = await waitForPendingDelivery(app, id, 1)
  assert.ok(ready.replay.latestCursor > proposedCursor)
  const liveCollab = await getCollaboration(app, id)
  assert.equal(liveCollab.mode, 'live')
  assert.equal(liveCollab.coverage, 'complete')
  assert.equal(liveCollab.cursor, null)
  assert.equal(liveCollab.projection.currentDelivery.state, 'pending')

  const exact = await getCollaboration(app, id, proposedCursor)
  assert.equal(exact.mode, 'replay')
  assert.equal(exact.coverage, 'complete')
  assert.equal(exact.cursor, proposedCursor)
  assert.equal(exact.projection.replay.mode, 'replay')
  assert.equal(exact.projection.replay.cursor, proposedCursor)
  assert.equal(exact.projection.replay.coverage, 'complete')
  assert.equal(exact.projection.plan.authorized, false)
  assert.equal(exact.projection.currentDelivery, null)
  assert.equal(exact.projection.capabilities.canEdit, false)
  assert.equal(exact.projection.capabilities.canSend, false)
  assert.equal(exact.projection.capabilities.canStop, false)
  assert.equal(exact.projection.capabilities.canPause, false)
  assert.equal(exact.projection.capabilities.canResume, false)
  assert.equal(exact.projection.capabilities.canCancel, false)
  assert.match(exact.projection.capabilities.reason, /历史回放.*只读/)

  const outOfRange = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${id}/collaboration?at=${ready.replay.latestCursor + 50}`,
  })
  assert.equal(outOfRange.statusCode, 409, outOfRange.body)
  assert.equal(outOfRange.json().error.code, 'REPLAY_CURSOR_OUT_OF_RANGE')
  const zero = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${id}/collaboration?at=0`,
  })
  assert.equal(zero.statusCode, 400, zero.body)

  const latest = ready.replay.latestCursor
  const gapCursor = latest + 2
  const latestSnapshot = services.db
    .prepare(
      `SELECT projection_json FROM conversation_collaboration_snapshots
       WHERE work_conversation_id = ? AND cursor = ?`,
    )
    .get(id, latest) as { projection_json: string }
  assert.ok(latestSnapshot)
  services.db
    .prepare(
      `INSERT INTO conversation_collaboration_snapshots(
        id, work_conversation_id, cursor, label, as_of, projection_json, complete, created_at
      ) VALUES (?, ?, ?, 'manual.gap', ?, ?, 1, ?)`,
    )
    .run(
      'SNAP-M4-GAP',
      id,
      gapCursor,
      new Date().toISOString(),
      latestSnapshot.projection_json,
      new Date().toISOString(),
    )
  const partial = await getCollaboration(app, id, latest + 1)
  assert.equal(partial.mode, 'replay')
  assert.equal(partial.coverage, 'partial')
  assert.equal(partial.cursor, latest + 1)
  assert.equal(partial.projection.replay.coverage, 'partial')
  assert.equal(partial.projection.replay.cursor, latest + 1)
  assert.match(partial.projection.replay.unavailableReason, /记录不完整/)
  assert.equal(partial.projection.capabilities.canSend, false)
  const gapExact = await getCollaboration(app, id, gapCursor)
  assert.equal(gapExact.coverage, 'complete')
  assert.equal(gapExact.projection.replay.coverage, 'complete')

  const empty = await createConversation(app, {
    projectId: project.id,
    title: 'M4 无快照',
  })
  const noSnapshot = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${empty.conversation.id}/collaboration?at=1`,
  })
  assert.equal(noSnapshot.statusCode, 409, noSnapshot.body)
  assert.equal(noSnapshot.json().error.code, 'REPLAY_UNAVAILABLE')
  const emptyLive = await getCollaboration(app, empty.conversation.id)
  assert.equal(emptyLive.mode, 'live')
  assert.equal(emptyLive.projection.replay.snapshots.length, 0)
})
