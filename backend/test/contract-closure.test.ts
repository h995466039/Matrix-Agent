import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

type App = Awaited<ReturnType<typeof createTestApp>>['app']
type Services = Awaited<ReturnType<typeof createTestApp>>['services']
type TestContext = { after(fn: () => void | Promise<void>): void }
type Project = { id: string; code: string; path: string }
type PlanStep = {
  id: string
  projectId: string
  projectCode: string
  title: string
  description: string
  state: string
  acceptanceState?: string
  blockedBy?: Array<{ reason: string; sourceId?: string | null; resolveWhen?: string }>
}
type Attempt = {
  id: string
  projectId: string
  outcome: string
  configSnapshot: Record<string, unknown>
}
type ConversationView = {
  plan: {
    id: string
    version: number
    state: string
    digest: string
    steps: PlanStep[]
  } | null
  attempts: Attempt[]
  activeAttemptIds: string[]
  missions: Array<{ missionId: string }>
}
type InterfaceRow = {
  id: string
  mission_id: string
  plan_id: string
  state: string
  version: number
  contract_content: string
  contract_checksum: string
  delivered_attempt_id: string | null
  delivered_at: string | null
  delivery_evidence: string
  verified_attempt_id: string | null
  verified_at: string | null
}
type VerificationRow = {
  id: string
  mission_id: string
  plan_id: string
  scope: string
  subject: string
  state: string
  checks_json: string
  summary: string
}
type JournalRow = {
  source_type: string
  source_id: string | null
  payload_json: string
}
type ThreeRepoPlanContext = {
  app: App
  services: Services
  conversationId: string
  orders: Project
  web: Project
  pay: Project
  proposed: ConversationView & { plan: NonNullable<ConversationView['plan']> }
  missionId: string
  interfaceRow: InterfaceRow
  ordersStep: PlanStep
  webStep: PlanStep
  payStep: PlanStep
}

async function registerRepo(app: App, repo: string, code: string): Promise<Project> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: code, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as Project
}

async function createConversation(app: App, payload: Record<string, unknown>, key: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data
}

async function getConversation(app: App, conversationId: string): Promise<ConversationView> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data as ConversationView
}

async function performAction(
  app: App,
  conversationId: string,
  payload: Record<string, unknown>,
  key: string,
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key },
    payload,
  })
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function parseChecks(value: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is Record<string, unknown> =>
            !!item && typeof item === 'object' && !Array.isArray(item),
        )
      : []
  } catch {
    return []
  }
}

async function setupThreeRepoPlan(
  context: TestContext,
  prefix: string,
): Promise<ThreeRepoPlanContext> {
  const root = makeTempDir(prefix)
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(
    app,
    {
      projectIds: [orders.id, web.id, pay.id],
      title: '契约闭合测试',
      input: {
        clientId: `${prefix}-plan`,
        body: 'V5_PLAN_THREE 帮我实现三仓协作',
        requestedAction: 'plan',
      },
    },
    `${prefix}-create`,
  )
  const conversationId = created.conversation.id as string
  const proposed = await until(async () => {
    const view = await getConversation(app, conversationId)
    return view.plan?.state === 'proposed' && !view.activeAttemptIds.length
      ? (view as ConversationView & { plan: NonNullable<ConversationView['plan']> })
      : undefined
  })
  const missionId = proposed.missions[0]?.missionId
  assert.ok(missionId, 'expected the conversation to be linked to a mission')
  const ordersStep = proposed.plan.steps.find((step) => step.projectCode === 'ORDERS')
  const webStep = proposed.plan.steps.find((step) => step.projectCode === 'WEB')
  const payStep = proposed.plan.steps.find((step) => step.projectCode === 'PAY')
  assert.ok(ordersStep && webStep && payStep)
  const interfaceRow = services.db
    .prepare(
      `SELECT id, mission_id, plan_id, state, version, contract_content, contract_checksum,
              delivered_attempt_id, delivered_at, delivery_evidence, verified_attempt_id, verified_at
       FROM mission_interfaces WHERE plan_id = ?`,
    )
    .get(proposed.plan.id) as InterfaceRow | undefined
  assert.ok(interfaceRow, 'expected a cross-repository contract')
  return {
    app,
    services,
    conversationId,
    orders,
    web,
    pay,
    proposed,
    missionId,
    interfaceRow,
    ordersStep,
    webStep,
    payStep,
  }
}

function withSlow(description: string, slowMs: number): string {
  return /V5_SLOW_\d+/.test(description)
    ? description.replace(/V5_SLOW_\d+/, `V5_SLOW_${slowMs}`)
    : `${description} V5_SLOW_${slowMs}`
}

function updateStepDescription(context: ThreeRepoPlanContext, stepId: string, description: string) {
  const result = context.services.db
    .prepare('UPDATE mission_steps SET description = ?, updated_at = ? WHERE id = ? AND plan_id = ?')
    .run(description, new Date().toISOString(), stepId, context.proposed.plan.id)
  assert.equal(Number(result.changes), 1)
}

async function authorizeCurrentPlan(context: ThreeRepoPlanContext, key: string) {
  const current = await getConversation(context.app, context.conversationId)
  assert.ok(current.plan)
  const response = await performAction(
    context.app,
    context.conversationId,
    {
      action: 'authorize',
      digest: current.plan.digest,
      planId: current.plan.id,
      planVersion: current.plan.version,
    },
    key,
  )
  assert.equal(response.statusCode, 200, response.body)
  return current
}

function readInterface(context: ThreeRepoPlanContext): InterfaceRow {
  const row = context.services.db
    .prepare(
      `SELECT id, mission_id, plan_id, state, version, contract_content, contract_checksum,
              delivered_attempt_id, delivered_at, delivery_evidence, verified_attempt_id, verified_at
       FROM mission_interfaces WHERE id = ? AND plan_id = ?`,
    )
    .get(context.interfaceRow.id, context.proposed.plan.id) as InterfaceRow | undefined
  assert.ok(row)
  return row
}

function latestVerification(context: ThreeRepoPlanContext): VerificationRow | undefined {
  return context.services.db
    .prepare(
      `SELECT id, mission_id, plan_id, scope, subject, state, checks_json, summary
       FROM mission_verifications
       WHERE mission_id = ? AND plan_id = ? AND scope = 'interface' AND subject = ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(context.missionId, context.proposed.plan.id, context.interfaceRow.id) as
    | VerificationRow
    | undefined
}

function journalRows(context: ThreeRepoPlanContext, sourceType: string): JournalRow[] {
  return context.services.db
    .prepare(
      `SELECT source_type, source_id, payload_json
       FROM work_conversation_items
       WHERE work_conversation_id = ? AND source_type = ?
       ORDER BY seq ASC`,
    )
    .all(context.conversationId, sourceType) as JournalRow[]
}

function attemptFailureRecords(context: ThreeRepoPlanContext, attemptId: string) {
  const rows = context.services.db
    .prepare(
      `SELECT source_type, payload_json
       FROM work_conversation_items
       WHERE work_conversation_id = ?
         AND source_type IN (
           'contract_delivery_rejected',
           'contract_verification_rejected',
           'plan_step_failed',
           'attempt_failure'
         )
       ORDER BY seq ASC`,
    )
    .all(context.conversationId) as Array<{ source_type: string; payload_json: string }>
  return rows
    .map((row) => ({
      sourceType: row.source_type,
      payload: parseJsonObject(row.payload_json),
    }))
    .filter((row) => row.payload.attemptId === attemptId)
}

function executeAttemptForStep(view: ConversationView, stepId: string): Attempt | undefined {
  return view.attempts.find(
    (attempt) =>
      attempt.configSnapshot?.turnMode === 'execute' && attempt.configSnapshot?.stepId === stepId,
  )
}

function executeAttemptsForProject(view: ConversationView, projectId: string): Attempt[] {
  return view.attempts.filter(
    (attempt) =>
      attempt.projectId === projectId && attempt.configSnapshot?.turnMode === 'execute',
  )
}

function updateInterfaceRevision(context: ThreeRepoPlanContext, content: string) {
  const checksum = sha256Hex(content)
  const result = context.services.db
    .prepare(
      `UPDATE mission_interfaces
       SET version = 2, contract_content = ?, contract_checksum = ?, updated_at = ?
       WHERE id = ? AND plan_id = ?`,
    )
    .run(content, checksum, new Date().toISOString(), context.interfaceRow.id, context.proposed.plan.id)
  assert.equal(Number(result.changes), 1)
  return checksum
}

for (const variant of [
  {
    name: 'missing report',
    marker: 'V5_CONTRACT_MISSING',
    journalReason: 'missing_delivery_report',
  },
  {
    name: 'failed report',
    marker: 'V5_CONTRACT_FAIL',
    journalReason: 'invalid_delivery_report_or_state',
  },
  {
    name: 'wrong revision',
    marker: 'V5_CONTRACT_BAD_REVISION',
    journalReason: 'invalid_delivery_report_or_state',
  },
] as const) {
  test(`contract closure: provider ${variant.name} returns ORDERS to rework and keeps PAY blocked`, async (context) => {
    const planContext = await setupThreeRepoPlan(
      context,
      `relay-v5-contract-provider-${variant.marker.toLowerCase()}-`,
    )
    updateStepDescription(
      planContext,
      planContext.ordersStep.id,
      `${withSlow(planContext.ordersStep.description, 50)} ${variant.marker}`,
    )
    await authorizeCurrentPlan(planContext, `authorize-provider-${variant.marker}`)
    const blocked = await until(async () => {
      const view = await getConversation(planContext.app, planContext.conversationId)
      const ordersStep = view.plan?.steps.find((step) => step.id === planContext.ordersStep.id)
      const webStep = view.plan?.steps.find((step) => step.id === planContext.webStep.id)
      return view.plan?.state === 'blocked' &&
        !view.activeAttemptIds.length &&
        ordersStep?.state === 'done' &&
        ordersStep?.acceptanceState === 'rework' &&
        webStep?.state === 'done'
        ? view
        : undefined
    })
    assert.ok(blocked.plan)
    assert.equal(blocked.plan.state, 'blocked')
    const ordersStep = blocked.plan.steps.find((step) => step.id === planContext.ordersStep.id)
    const webStep = blocked.plan.steps.find((step) => step.id === planContext.webStep.id)
    assert.equal(ordersStep?.state, 'done')
    assert.equal(ordersStep?.acceptanceState, 'rework')
    assert.equal(webStep?.state, 'done')
    assert.equal(webStep?.acceptanceState, 'accepted')

    const contract = readInterface(planContext)
    assert.equal(contract.state, 'proposed')
    assert.equal(contract.version, 1)
    assert.equal(contract.delivered_attempt_id, null)
    assert.equal(contract.delivered_at, null)
    assert.equal(contract.delivery_evidence, '')
    assert.equal(executeAttemptsForProject(blocked, planContext.pay.id).length, 0)

    const rejected = journalRows(planContext, 'contract_delivery_rejected')
    assert.equal(rejected.length, 1)
    const payload = parseJsonObject(rejected[0]!.payload_json)
    assert.equal(payload.interfaceId, planContext.interfaceRow.id)
    assert.equal(payload.stepId, planContext.ordersStep.id)
    assert.equal(payload.reason, variant.journalReason)
    assert.equal(journalRows(planContext, 'contract_delivery').length, 0)

    const verification = latestVerification(planContext)
    assert.notEqual(verification?.state, 'passed')
    assert.ok(
      rejected.length > 0 || verification?.state === 'failed',
      'provider rejection must leave a failed verification or explicit rejection record',
    )
  })
}

for (const variant of [
  {
    name: 'missing report',
    marker: 'V5_CONTRACT_MISSING',
    journalReason: 'missing_or_invalid_report',
  },
  {
    name: 'failed report',
    marker: 'V5_CONTRACT_FAIL',
    journalReason: 'verification_failed',
  },
  {
    name: 'wrong revision',
    marker: 'V5_CONTRACT_BAD_REVISION',
    journalReason: 'missing_or_invalid_report',
  },
] as const) {
  test(`contract closure: consumer ${variant.name} returns PAY to rework while the contract stays delivered`, async (context) => {
    const planContext = await setupThreeRepoPlan(
      context,
      `relay-v5-contract-consumer-${variant.marker.toLowerCase()}-`,
    )
    updateStepDescription(
      planContext,
      planContext.payStep.id,
      `${planContext.payStep.description} ${variant.marker}`,
    )
    await authorizeCurrentPlan(planContext, `authorize-consumer-${variant.marker}`)
    const blocked = await until(async () => {
      const view = await getConversation(planContext.app, planContext.conversationId)
      const ordersStep = view.plan?.steps.find((step) => step.id === planContext.ordersStep.id)
      const payStep = view.plan?.steps.find((step) => step.id === planContext.payStep.id)
      return view.plan?.state === 'blocked' &&
        !view.activeAttemptIds.length &&
        ordersStep?.state === 'done' &&
        ordersStep?.acceptanceState === 'accepted' &&
        payStep?.state === 'done' &&
        payStep?.acceptanceState === 'rework'
        ? view
        : undefined
    })
    assert.ok(blocked.plan)
    assert.equal(blocked.plan.state, 'blocked')
    const ordersStep = blocked.plan.steps.find((step) => step.id === planContext.ordersStep.id)
    const payStep = blocked.plan.steps.find((step) => step.id === planContext.payStep.id)
    assert.equal(ordersStep?.state, 'done')
    assert.equal(ordersStep?.acceptanceState, 'accepted')
    assert.equal(payStep?.state, 'done')
    assert.equal(payStep?.acceptanceState, 'rework')

    const contract = readInterface(planContext)
    assert.equal(contract.state, 'delivered')
    assert.equal(contract.version, 1)
    assert.ok(contract.delivered_attempt_id)
    assert.equal(contract.verified_attempt_id, null)
    assert.equal(contract.verified_at, null)

    const delivery = journalRows(planContext, 'contract_delivery')
    assert.equal(delivery.length, 1)
    assert.equal(parseJsonObject(delivery[0]!.payload_json).interfaceId, planContext.interfaceRow.id)
    const rejected = journalRows(planContext, 'contract_verification_rejected')
    assert.equal(rejected.length, 1)
    const payload = parseJsonObject(rejected[0]!.payload_json)
    assert.equal(payload.interfaceId, planContext.interfaceRow.id)
    assert.equal(payload.stepId, planContext.payStep.id)
    assert.equal(payload.reason, variant.journalReason)
    assert.equal(journalRows(planContext, 'contract_verification').length, 0)

    const verification = latestVerification(planContext)
    assert.ok(verification, 'consumer rejection must persist a verification record')
    assert.equal(verification.state, 'failed')
    assert.equal(verification.plan_id, planContext.proposed.plan.id)
    assert.equal(verification.subject, planContext.interfaceRow.id)
    assert.ok(verification.summary.trim().length > 0)
    assert.ok(parseChecks(verification.checks_json).some((check) => check.state === 'failed'))
  })
}

test('contract closure: frozen contract never releases PAY and creates no PAY attempt', async (context) => {
  const planContext = await setupThreeRepoPlan(context, 'relay-v5-contract-frozen-')
  const now = new Date().toISOString()
  planContext.services.db
    .prepare("UPDATE mission_interfaces SET state = 'frozen', updated_at = ? WHERE id = ? AND plan_id = ?")
    .run(now, planContext.interfaceRow.id, planContext.proposed.plan.id)
  const markAccepted = planContext.services.db.prepare(
    `UPDATE mission_steps
     SET state = 'done', progress = 100, acceptance_state = 'accepted',
         acceptance_note = ?, accepted_at = ?, accepted_by = 'contract-closure-test', updated_at = ?
     WHERE id = ? AND plan_id = ?`,
  )
  for (const step of [planContext.ordersStep, planContext.webStep]) {
    markAccepted.run('precondition satisfied', now, now, step.id, planContext.proposed.plan.id)
  }

  await authorizeCurrentPlan(planContext, 'authorize-frozen')
  const blocked = await until(async () => {
    const view = await getConversation(planContext.app, planContext.conversationId)
    const payStep = view.plan?.steps.find((step) => step.id === planContext.payStep.id)
    return view.plan?.state === 'blocked' &&
      !view.activeAttemptIds.length &&
      payStep?.blockedBy?.some((blocker) => blocker.reason.includes('frozen'))
      ? view
      : undefined
  })
  assert.ok(blocked.plan)
  assert.equal(blocked.plan.state, 'blocked')
  const payStep = blocked.plan.steps.find((step) => step.id === planContext.payStep.id)
  assert.equal(payStep?.state, 'pending')
  assert.ok(
    payStep?.blockedBy?.some(
      (blocker) => blocker.sourceId === planContext.interfaceRow.id && blocker.reason.includes('frozen'),
    ),
  )
  assert.equal(executeAttemptsForProject(blocked, planContext.pay.id).length, 0)
  assert.equal(readInterface(planContext).state, 'frozen')
})

test('contract closure: provider revision change during execution fails the stale attempt without overwriting v2', async (context) => {
  const planContext = await setupThreeRepoPlan(context, 'relay-v5-contract-provider-race-')
  updateStepDescription(
    planContext,
    planContext.ordersStep.id,
    withSlow(planContext.ordersStep.description, 700),
  )
  updateStepDescription(
    planContext,
    planContext.webStep.id,
    withSlow(planContext.webStep.description, 700),
  )
  await authorizeCurrentPlan(planContext, 'authorize-provider-race')
  const inFlight = await until(async () => {
    const view = await getConversation(planContext.app, planContext.conversationId)
    const ordersAttempt = executeAttemptForStep(view, planContext.ordersStep.id)
    const webAttempt = executeAttemptForStep(view, planContext.webStep.id)
    return ordersAttempt?.outcome === 'pending' && webAttempt?.outcome === 'pending'
      ? ordersAttempt
      : undefined
  })

  const newContent = 'POST /orders returns orderId, idempotencyKey and settlement status (v2).'
  const newChecksum = updateInterfaceRevision(planContext, newContent)
  const blocked = await until(async () => {
    const view = await getConversation(planContext.app, planContext.conversationId)
    const ordersStep = view.plan?.steps.find((step) => step.id === planContext.ordersStep.id)
    const failureRecorded = attemptFailureRecords(planContext, inFlight.id).some(
      (row) => row.sourceType === 'attempt_failure' && row.payload.outcome === 'failed',
    )
    return view.plan?.state === 'blocked' &&
      !view.activeAttemptIds.length &&
      ordersStep?.state === 'failed' &&
      failureRecorded
      ? view
      : undefined
  })
  assert.ok(blocked.plan)
  assert.equal(blocked.plan.state, 'blocked')
  const ordersStep = blocked.plan.steps.find((step) => step.id === planContext.ordersStep.id)
  const webStep = blocked.plan.steps.find((step) => step.id === planContext.webStep.id)
  assert.equal(ordersStep?.state, 'failed')
  assert.equal(ordersStep?.acceptanceState, 'rework')

  const contract = readInterface(planContext)
  assert.equal(contract.version, 2)
  assert.equal(contract.contract_content, newContent)
  assert.equal(contract.contract_checksum, newChecksum)
  assert.equal(contract.state, 'proposed')
  assert.equal(contract.delivered_attempt_id, null)
  assert.equal(contract.delivered_at, null)
  assert.equal(contract.delivery_evidence, '')
  assert.equal(executeAttemptsForProject(blocked, planContext.pay.id).length, 0)

  assert.equal(journalRows(planContext, 'contract_delivery').length, 0)
  const failures = attemptFailureRecords(planContext, inFlight.id)
  assert.ok(failures.length > 0, 'stale provider attempt must leave a failure record')
  const contractFailure = failures.find((row) => row.sourceType === 'contract_delivery_rejected')
  if (contractFailure) {
    assert.equal(contractFailure.payload.interfaceId, planContext.interfaceRow.id)
    assert.equal(contractFailure.payload.reason, 'stale_revision')
    assert.equal(contractFailure.payload.currentVersion, 2)
    assert.equal(contractFailure.payload.currentChecksum, newChecksum)
  } else {
    const planFailure = failures.find(
      (row) => row.sourceType === 'plan_step_failed' && row.payload.outcome === 'failed',
    )
    assert.ok(planFailure, 'stale provider attempt must record the failed plan projection')
    assert.match(String(planFailure.payload.reason), /冻结|契约|修订/)
  }
  assert.ok(
    failures.some((row) => row.sourceType === 'attempt_failure' && row.payload.outcome === 'failed'),
    JSON.stringify({ attemptId: inFlight.id, failures }),
  )

  const staleAttempt = blocked.attempts.find((attempt) => attempt.id === inFlight.id)
  assert.ok(staleAttempt)
  assert.equal(
    staleAttempt.outcome,
    'failed',
    'stale provider attempt must settle as failed instead of completed',
  )
  assert.equal(
    webStep?.state,
    'done',
    'a contract revision must not invalidate an unrelated in-flight WEB step',
  )
  assert.equal(webStep?.acceptanceState, 'accepted')
})

test('contract closure: consumer revision change during verification fails the stale attempt without verifying v2', async (context) => {
  const planContext = await setupThreeRepoPlan(context, 'relay-v5-contract-consumer-race-')
  updateStepDescription(
    planContext,
    planContext.ordersStep.id,
    withSlow(planContext.ordersStep.description, 50),
  )
  updateStepDescription(
    planContext,
    planContext.webStep.id,
    withSlow(planContext.webStep.description, 50),
  )
  updateStepDescription(
    planContext,
    planContext.payStep.id,
    withSlow(planContext.payStep.description, 700),
  )
  await authorizeCurrentPlan(planContext, 'authorize-consumer-race')
  const inFlight = await until(async () => {
    const view = await getConversation(planContext.app, planContext.conversationId)
    const attempt = executeAttemptForStep(view, planContext.payStep.id)
    const webStep = view.plan?.steps.find((step) => step.id === planContext.webStep.id)
    return attempt?.outcome === 'pending' &&
      webStep?.state === 'done' &&
      webStep?.acceptanceState === 'accepted'
      ? attempt
      : undefined
  })
  const deliveredBeforeRevision = readInterface(planContext)
  assert.equal(deliveredBeforeRevision.state, 'delivered')
  assert.equal(deliveredBeforeRevision.version, 1)

  const newContent = 'POST /orders returns orderId, idempotencyKey and settlement status (v2).'
  const newChecksum = updateInterfaceRevision(planContext, newContent)
  const blocked = await until(async () => {
    const view = await getConversation(planContext.app, planContext.conversationId)
    const payStep = view.plan?.steps.find((step) => step.id === planContext.payStep.id)
    const webStep = view.plan?.steps.find((step) => step.id === planContext.webStep.id)
    const failureRecorded = attemptFailureRecords(planContext, inFlight.id).some(
      (row) => row.sourceType === 'attempt_failure' && row.payload.outcome === 'failed',
    )
    return view.plan?.state === 'blocked' &&
      !view.activeAttemptIds.length &&
      payStep?.state === 'failed' &&
      webStep?.state === 'done' &&
      failureRecorded
      ? view
      : undefined
  })
  assert.ok(blocked.plan)
  assert.equal(blocked.plan.state, 'blocked')
  const ordersStep = blocked.plan.steps.find((step) => step.id === planContext.ordersStep.id)
  const payStep = blocked.plan.steps.find((step) => step.id === planContext.payStep.id)
  assert.equal(ordersStep?.state, 'done')
  assert.equal(ordersStep?.acceptanceState, 'accepted')
  assert.equal(payStep?.state, 'failed')
  assert.equal(payStep?.acceptanceState, 'rework')

  const contract = readInterface(planContext)
  assert.equal(contract.version, 2)
  assert.equal(contract.contract_content, newContent)
  assert.equal(contract.contract_checksum, newChecksum)
  assert.equal(contract.state, 'delivered')
  assert.equal(contract.verified_attempt_id, null)
  assert.equal(contract.verified_at, null)

  assert.equal(journalRows(planContext, 'contract_verification').length, 0)
  const failures = attemptFailureRecords(planContext, inFlight.id)
  assert.ok(failures.length > 0, 'stale consumer attempt must leave a failure record')
  const contractFailure = failures.find((row) => row.sourceType === 'contract_verification_rejected')
  if (contractFailure) {
    assert.equal(contractFailure.payload.interfaceId, planContext.interfaceRow.id)
    assert.equal(contractFailure.payload.reason, 'stale_revision')
    assert.equal(contractFailure.payload.currentVersion, 2)
    assert.equal(contractFailure.payload.currentChecksum, newChecksum)
    const verification = latestVerification(planContext)
    assert.ok(verification, 'stale consumer verification must persist a failed record')
    assert.equal(verification.state, 'failed')
    assert.equal(verification.plan_id, planContext.proposed.plan.id)
    assert.equal(verification.subject, planContext.interfaceRow.id)
    assert.ok(parseChecks(verification.checks_json).some((check) => check.state === 'failed'))
  } else {
    const planFailure = failures.find(
      (row) => row.sourceType === 'plan_step_failed' && row.payload.outcome === 'failed',
    )
    assert.ok(planFailure, 'stale consumer attempt must record the failed plan projection')
    assert.match(String(planFailure.payload.reason), /冻结|契约|修订/)
  }
  assert.ok(
    failures.some((row) => row.sourceType === 'attempt_failure' && row.payload.outcome === 'failed'),
    JSON.stringify({ attemptId: inFlight.id, failures }),
  )

  const staleAttempt = blocked.attempts.find((attempt) => attempt.id === inFlight.id)
  assert.ok(staleAttempt)
  assert.equal(
    staleAttempt.outcome,
    'failed',
    'stale consumer attempt must settle as failed instead of completed',
  )
})
