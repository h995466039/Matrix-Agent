// Headed Chrome verification of the complete V5 team flow through real UI,
// real backend, and the installed dsh-tui launcher.
//   $env:RELAY_REAL_ENGINES = '1'
//   $env:PLAYWRIGHT_CHANNEL = 'chrome'
//   node tests/e2e/v5-real-dsh-browser.mjs
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { launchBrowser, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'
import {
  CONTRACT_CONTENT,
  createRealDshTuiTraceShim,
  planMessage,
  seedRealDshRepositories,
  sha256Hex,
} from './fixtures/real-dsh-fixture.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log('SKIP v5-real-dsh-browser: set RELAY_REAL_ENGINES=1 to run headed Chrome and real dsh-tui')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const reportDir = join(repoRoot, 'docs', 'v5-audit', 'real-dsh-browser')
const fixtureRunner = join(here, 'fixtures', 'real-joint-runner.mjs')
mkdirSync(reportDir, { recursive: true })
for (const name of readdirSync(reportDir)) {
  if (/^(report\.json|ui-actions\.json|dsh-tui-invocations\.jsonl|.+\.png|.+\.log)$/.test(name)) {
    rmSync(join(reportDir, name), { force: true })
  }
}

delete process.env.DSH_PERMISSION_MODE
delete process.env.RELAY_DSH_PERMISSION_MODE
delete process.env.RELAY_PI_COMMAND
delete process.env.RELAY_OPENCODE_COMMAND
process.env.PLAYWRIGHT_CHANNEL ||= 'chrome'

const stageTimeoutMs = Number(process.env.RELAY_REAL_TIMEOUT_MS ?? 600_000)
const executionTimeoutMs = Number(process.env.RELAY_REAL_EXECUTION_TIMEOUT_MS ?? 900_000)
const root = makeRoot('relay-v5-real-dsh-browser')
const { git, initialCommits, paidBefore, repos } = seedRealDshRepositories(root)
const runnerPath = join(root, 'real-joint-runner.mjs')
cpSync(fixtureRunner, runnerPath)

const traceShim = createRealDshTuiTraceShim(root)
process.env.RELAY_DSH_COMMAND = traceShim.wrapper
writeFileSync(join(root, 'empty.gitconfig'), '', 'utf8')
process.env.GIT_CONFIG_GLOBAL = join(root, 'empty.gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'

const runCalls = () =>
  existsSync(traceShim.traceFile)
    ? readFileSync(traceShim.traceFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.args[0] === 'dsh' && entry.args.includes('--json'))
    : []

const argValue = (args, flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

const sourceStatus = (repo) => git(repo, ['status', '--porcelain'])
const sourceHead = (repo) => git(repo, ['rev-parse', 'HEAD'])
const sourceState = () => ({
  ORDERS: { clean: sourceStatus(repos.ordersRepo) === '', head: sourceHead(repos.ordersRepo) },
  WEB: { clean: sourceStatus(repos.webRepo) === '', head: sourceHead(repos.webRepo) },
  PAY: { clean: sourceStatus(repos.payRepo) === '', head: sourceHead(repos.payRepo) },
})
const assertSourcesUnchanged = (state, label) => {
  for (const code of ['ORDERS', 'WEB', 'PAY']) {
    assert.equal(state[code].clean, true, `${code} source repository is clean ${label}`)
    assert.equal(state[code].head, initialCommits[code], `${code} source HEAD is unchanged ${label}`)
  }
  assert.equal(readFileSync(join(repos.payRepo, 'src', 'client.js'), 'utf8'), paidBefore, `PAY source stays read-only ${label}`)
}

const report = {
  startedAt: new Date().toISOString(),
  transport: 'dsh-tui',
  engine: 'real installed dsh-tui',
  browserMode: 'headed',
  browserChannel: process.env.PLAYWRIGHT_CHANNEL,
  permissionMode: {
    authorizedWriteDefault: 'danger-full-access',
    overrideEnvironmentSet: false,
    readOnlyMode: 'read-only',
    approvalPolicy: 'never',
  },
  sources: { initialCommits },
  coordinator: null,
  plan: null,
  execution: null,
  jointTest: null,
  acceptance: null,
  restart: null,
  trace: { totalInvocations: 0, runCalls: [] },
  screenshots: [],
  pageErrors: [],
  failures: [],
  passed: false,
}

const uiActions = []
let conversationId = null
const mark = (step, details = {}) => {
  uiActions.push({ at: new Date().toISOString(), kind: 'ui', step, ...details })
}

let server = null
let browser = null
let page = null

async function callApi(method, path, body, headers = {}) {
  const response = await fetch(`${server.apiUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    payload = text
  }
  return { status: response.status, ok: payload?.ok === true, body: payload, data: payload?.data }
}

const ask = async (method, path, body, what) => {
  const reply = await callApi(method, path, body)
  if (!reply.ok) throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body).slice(0, 1200)}`)
  return reply.data
}

async function projectionFor(id, predicate, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const view = await ask('GET', `/conversations/${id}`, undefined, `poll ${what}`)
    last = view
    if (predicate(view)) return view
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  throw new Error(`Timed out waiting for ${what}; last=${JSON.stringify(last).slice(0, 1400)}`)
}

function queryDb(sql, ...params) {
  const db = new DatabaseSync(join(root, 'data', 'relay.db'), { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

async function screenshot(name) {
  const file = `${name}.png`
  await page.screenshot({ path: join(reportDir, file), fullPage: true })
  report.screenshots.push(file)
  mark('screenshot', { file })
}

try {
  server = await startRelay({
    root,
    fakeHarnesses: false,
    jointRunner: runnerPath,
    logFile: join(root, 'relay-browser.log'),
  })
  const registered = {}
  for (const [code, name, repo] of [
    ['ORDERS', 'Orders', repos.ordersRepo],
    ['WEB', 'Web', repos.webRepo],
    ['PAY', 'Pay', repos.payRepo],
  ]) {
    registered[code] = (
      await ask(
        'POST',
        '/projects',
        { code, name, path: repo, allowedHarnesses: ['DSH'] },
        `register ${code}`,
      )
    ).project
  }
  mark('projects-registered', { codes: Object.keys(registered) })

  const harnesses = await ask('GET', '/harnesses?force=1', undefined, 'probe harnesses')
  const harness = harnesses.items.find((item) => item.harness === 'DSH')
  assert.equal(harness?.probe?.state, 'ok', `real DSH probe must succeed: ${harness?.probe?.reason ?? ''}`)
  assert.match(harness.version, /^dsh-tui 0\.20\.2 \/ DSH 0\.3\.0-rc\.3/)
  report.engineVersion = harness.version
  mark('dsh-probed', { version: harness.version })

  browser = await launchBrowser(true)
  report.browserVersion = await browser.version()
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    reducedMotion: 'reduce',
  })
  page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.setDefaultNavigationTimeout(60_000)
  page.on('pageerror', (error) => report.pageErrors.push(String(error)))
  page.on('response', (response) => {
    const request = response.request()
    const method = request.method()
    if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') return
    const pathname = new URL(response.url()).pathname
    if (!pathname.startsWith('/api/v1/conversations')) return
    let action = null
    try {
      const body = request.postDataJSON()
      if (body && typeof body.action === 'string') action = body.action
    } catch {
      action = null
    }
    uiActions.push({
      at: new Date().toISOString(),
      kind: 'http',
      method,
      path: conversationId ? pathname.replace(conversationId, ':conversationId') : pathname,
      action,
      status: response.status(),
    })
  })

  await page.goto(`${server.baseUrl}/#/`)
  await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  mark('home-opened')
  await page.getByLabel('选择仓库').selectOption({ label: 'ORDERS · Orders' })
  await page.getByRole('checkbox', { name: /WEB/ }).check()
  await page.getByRole('checkbox', { name: /PAY/ }).check()
  await page.getByText('团队会话 · 3 个仓库').waitFor()
  await page.getByLabel('会话目标').fill(planMessage)
  mark('three-repositories-selected')
  await screenshot('01-home-three-repos')

  await page.getByRole('button', { name: '开始会话' }).click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  conversationId = new URL(page.url()).hash.split('/').pop().split('?')[0]
  mark('team-conversation-created', { conversationId })

  await page.getByRole('tab', { name: /协作/ }).click()
  const strip = page.locator('.v5-coordinator-strip')
  await strip.waitFor({ timeout: stageTimeoutMs })
  await page.locator('.v5-coordinator-strip[data-phase="investigating"]').waitFor({ timeout: stageTimeoutMs })
  const selectedCards = page.locator('.v5-coordinator-project[data-kind="selected"]')
  assert.equal(await selectedCards.count(), 3, 'coordinator status shows three selected repositories')
  const investigatingText = await strip.innerText()
  for (const code of ['ORDERS', 'WEB', 'PAY']) assert.match(investigatingText, new RegExp(code))
  assert.match(investigatingText, /逐仓只读调查/)
  assert.equal(await page.locator('.v5-coordinator-project[data-kind="excluded"]').count(), 0)
  mark('coordinator-investigating', { selected: 3, excluded: 0 })
  await screenshot('02-coordinator-investigating')

  await page.locator('.v5-coordinator-strip[data-phase="awaiting_authorization"]').waitFor({
    timeout: stageTimeoutMs,
  })
  const awaitingText = await strip.innerText()
  assert.match(awaitingText, /等待显式授权/)
  assert.match(awaitingText, /纳入\s*3/)
  assert.match(awaitingText, /暂不纳入\s*0/)
  assert.equal(await selectedCards.count(), 3)
  assert.equal(await page.locator('.v5-coordinator-project[data-kind="excluded"]').count(), 0)

  const planView = await projectionFor(
    conversationId,
    (view) =>
      view.coordinator?.phase === 'awaiting_authorization' &&
      view.plan?.state === 'proposed' &&
      view.activeAttemptIds.length === 0,
    'auto-coordinated three-repository plan awaiting authorization',
    stageTimeoutMs,
  )
  const plan = planView.plan
  assert.equal(plan.authorized, false, 'plan is not authorized before explicit user action')
  assert.deepEqual(
    planView.coordinator.selected.map((item) => item.projectCode).sort(),
    ['ORDERS', 'PAY', 'WEB'],
  )
  assert.equal(planView.coordinator.excluded.length, 0)
  for (const item of planView.coordinator.selected) {
    assert.equal(item.status, 'completed')
    assert.ok(item.reason.length > 0)
    assert.ok(item.focus.length > 0)
    assert.ok(item.attemptId)
    assert.ok(item.summary.length > 0)
    assert.ok(item.evidenceSeqs.length > 0)
  }
  assert.equal(plan.steps.length, 3)
  const ordersStep = plan.steps.find((step) => step.projectCode === 'ORDERS')
  const webStep = plan.steps.find((step) => step.projectCode === 'WEB')
  const payStep = plan.steps.find((step) => step.projectCode === 'PAY')
  assert.ok(ordersStep && webStep && payStep)
  assert.equal(ordersStep.access, 'write')
  assert.equal(webStep.access, 'write')
  assert.equal(payStep.access, 'read')
  assert.deepEqual(payStep.dependsOn, [ordersStep.id])

  const investigateAttempts = planView.attempts.filter(
    (attempt) => attempt.configSnapshot?.turnMode === 'investigate',
  )
  const planAttempts = planView.attempts.filter((attempt) => attempt.configSnapshot?.turnMode === 'plan')
  assert.equal(investigateAttempts.length, 3)
  assert.equal(planAttempts.length, 1)
  assert.equal(investigateAttempts.every((attempt) => attempt.configSnapshot?.readOnly === true), true)
  assert.equal(planAttempts[0].configSnapshot.readOnly, true)
  assert.equal(
    planView.attempts.some((attempt) => attempt.configSnapshot?.turnMode === 'execute'),
    false,
    'no execute attempt exists before authorization',
  )

  const preAuthSources = sourceState()
  assertSourcesUnchanged(preAuthSources, 'before authorization')
  const preAuthCalls = runCalls()
  assert.equal(
    preAuthCalls.length,
    1 + investigateAttempts.length + planAttempts.length,
    'coordinator route, repo investigations and plan drafting each called dsh-tui once',
  )
  assert.equal(
    preAuthCalls.every(
      (entry) =>
        argValue(entry.args, '--profile') === 'headless' &&
        argValue(entry.args, '--permission-mode') === 'read-only' &&
        argValue(entry.args, '--approval-policy') === 'never',
    ),
    true,
  )
  report.coordinator = {
    id: planView.coordinator.id,
    phase: planView.coordinator.phase,
    state: planView.coordinator.state,
    summary: planView.coordinator.summary,
    selected: planView.coordinator.selected,
    excluded: planView.coordinator.excluded,
    jobs: planView.coordinator.jobs,
  }
  report.plan = {
    id: plan.id,
    version: plan.version,
    digest: plan.digest,
    authorizedBeforeClick: plan.authorized,
    steps: plan.steps.map((step) => ({
      id: step.id,
      projectCode: step.projectCode,
      access: step.access,
      title: step.title,
      dependsOn: step.dependsOn,
    })),
    contracts: planView.items
      .find((item) => item.kind === 'plan' && item.sourceId === plan.id)
      ?.payload?.contracts,
  }
  const planContract = report.plan.contracts?.find((contract) => contract.topic === 'order-idempotency')
  assert.ok(planContract)
  assert.equal(planContract.checksum, sha256Hex(CONTRACT_CONTENT))
  assert.equal(planContract.version, 1)
  report.sources.beforeAuthorization = preAuthSources
  mark('plan-awaiting-authorization', { planId: plan.id, digest: plan.digest })
  await screenshot('03-coordinator-awaiting-authorization')

  await page.getByRole('tab', { name: /星图/ }).click()
  await page.locator('.v5-star-viewport').waitFor()
  assert.equal(await page.locator('.v5-star-node[data-kind="member"]').count(), 3)
  assert.equal(await page.locator('.v5-star-node[data-kind="step"]').count(), 3)
  const starText = await page.locator('.v5-star-viewport').innerText()
  for (const code of ['ORDERS', 'WEB', 'PAY']) assert.match(starText, new RegExp(code))
  await screenshot('04-star-coordinator')

  await page.getByRole('tab', { name: '蜂群' }).click()
  await page.locator('.v5-swarm-view').waitFor()
  assert.equal(await page.locator('.v5-swarm-card').count(), 3)
  const swarmCoordinator = page.locator('.v5-swarm-coordinator')
  await swarmCoordinator.waitFor()
  const swarmText = await swarmCoordinator.innerText()
  assert.match(swarmText, /自动协调/)
  assert.match(swarmText, /等待显式授权/)
  for (const code of ['ORDERS', 'WEB', 'PAY']) assert.match(swarmText, new RegExp(code))
  await screenshot('05-swarm-coordinator')

  await page.getByRole('tab', { name: '对话' }).click()
  const planCard = page.locator('.v5-plan-card').first()
  await planCard.waitFor()
  assert.equal(await planCard.locator('.v5-plan-steps > li').count(), 3)
  await planCard.getByText('实现订单创建幂等契约').waitFor()
  await planCard.getByText('改造结算请求与结果摘要').waitFor()
  await planCard.getByText('只读核对订单契约消费实现').waitFor()

  await planCard.getByRole('button', { name: '确认并授权计划 v1' }).click()
  mark('authorize-clicked', { planId: plan.id })
  try {
    await page.locator('.v5-coordinator-strip[data-phase="executing"]').waitFor({ timeout: 30_000 })
    await page.getByRole('tab', { name: /协作/ }).click()
    await screenshot('06-authorized-executing')
    await page.getByRole('tab', { name: '对话' }).click()
  } catch (error) {
    if (error?.name !== 'TimeoutError') throw error
  }

  const pendingCard = page.locator('.v5-delivery-card[data-state="pending"]')
  await pendingCard.waitFor({ timeout: executionTimeoutMs })
  const ready = await projectionFor(
    conversationId,
    (view) =>
      view.currentDelivery?.state === 'pending' &&
      view.currentDelivery?.revision === 1 &&
      view.plan?.state === 'implemented' &&
      view.activeAttemptIds.length === 0,
    'authorized writes, PAY read-only verification and pending delivery',
    executionTimeoutMs,
  )
  const delivery = ready.currentDelivery
  const executeAttempts = ready.attempts.filter(
    (attempt) => attempt.configSnapshot?.turnMode === 'execute',
  )
  assert.equal(executeAttempts.length, 3)
  const ordersExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === ordersStep.id)
  const webExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === webStep.id)
  const payExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === payStep.id)
  assert.ok(ordersExecute && webExecute && payExecute)
  assert.equal(ordersExecute.configSnapshot.readOnly, false)
  assert.equal(webExecute.configSnapshot.readOnly, false)
  assert.equal(payExecute.configSnapshot.readOnly, true)
  assert.ok(ordersExecute.headCommit && ordersExecute.headCommit !== ordersExecute.baseCommit)
  assert.ok(webExecute.headCommit && webExecute.headCommit !== webExecute.baseCommit)
  assert.equal(payExecute.headCommit, null)
  assert.equal(payExecute.baseCommit, initialCommits.PAY)
  assert.equal(ready.attempts.every((attempt) => attempt.harness === 'DSH' && attempt.outcome === 'completed'), true)

  const afterExecutionSources = sourceState()
  assertSourcesUnchanged(afterExecutionSources, 'after authorized execution')
  const allCalls = runCalls()
  const writeCalls = allCalls.filter((entry) => argValue(entry.args, '--permission-mode') !== 'read-only')
  const readOnlyCalls = allCalls.filter(
    (entry) => argValue(entry.args, '--permission-mode') === 'read-only',
  )
  assert.equal(process.env.DSH_PERMISSION_MODE, undefined)
  assert.equal(allCalls.length, 8, 'route, 3 investigations, plan, 2 writes and PAY verification')
  assert.equal(writeCalls.length, 2)
  assert.equal(readOnlyCalls.length, 6)
  assert.equal(
    writeCalls.every(
      (entry) =>
        argValue(entry.args, '--profile') === 'headless' &&
        argValue(entry.args, '--permission-mode') === 'danger-full-access' &&
        argValue(entry.args, '--approval-policy') === 'never',
    ),
    true,
    'authorized writes use product-default danger-full-access',
  )
  assert.equal(
    readOnlyCalls.every(
      (entry) =>
        argValue(entry.args, '--profile') === 'headless' &&
        argValue(entry.args, '--permission-mode') === 'read-only' &&
        argValue(entry.args, '--approval-policy') === 'never',
    ),
    true,
  )

  const worktreeStatus = {}
  for (const [code, attempt, expectedFile] of [
    ['ORDERS', ordersExecute, 'src/orders.js'],
    ['WEB', webExecute, 'src/checkout.js'],
  ]) {
    assert.ok(existsSync(join(attempt.worktree, '.git')))
    assert.equal(git(attempt.worktree, ['rev-parse', 'HEAD']), attempt.headCommit)
    assert.equal(git(attempt.worktree, ['status', '--porcelain']), '')
    const changed = git(attempt.worktree, [
      'diff',
      '--name-only',
      attempt.baseCommit,
      attempt.headCommit,
    ])
      .split(/\r?\n/)
      .filter(Boolean)
    assert.ok(changed.includes(expectedFile), `${code} commit includes ${expectedFile}`)
    worktreeStatus[code] = {
      worktree: attempt.worktree,
      baseCommit: attempt.baseCommit,
      headCommit: attempt.headCommit,
      changedFiles: changed,
    }
  }
  assert.equal(git(payExecute.worktree, ['rev-parse', 'HEAD']), initialCommits.PAY)
  assert.equal(git(payExecute.worktree, ['status', '--porcelain']), '')
  worktreeStatus.PAY = {
    worktree: payExecute.worktree,
    headCommit: initialCommits.PAY,
    changedFiles: [],
  }

  const evidenceByCode = Object.fromEntries(
    delivery.evidence.steps.map((step) => [step.projectCode, step]),
  )
  assert.equal(delivery.evidence.steps.length, 3)
  assert.equal(evidenceByCode.ORDERS.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.WEB.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.PAY.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.ORDERS.attemptId, ordersExecute.id)
  assert.equal(evidenceByCode.WEB.attemptId, webExecute.id)
  assert.equal(evidenceByCode.PAY.attemptId, payExecute.id)
  assert.equal(evidenceByCode.ORDERS.commit, ordersExecute.headCommit)
  assert.equal(evidenceByCode.WEB.commit, webExecute.headCommit)
  assert.equal(evidenceByCode.PAY.commit, null)
  assert.equal(evidenceByCode.ORDERS.tests.at(-1).failed, 0)
  assert.equal(evidenceByCode.ORDERS.tests.at(-1).passed, 3)
  assert.equal(evidenceByCode.WEB.tests.at(-1).failed, 0)
  assert.equal(evidenceByCode.WEB.tests.at(-1).passed, 2)
  assert.equal(delivery.evidence.verification.failed, 0)
  assert.equal(delivery.evidence.contracts.length, 1)
  const verifiedContract = delivery.evidence.contracts[0]
  assert.equal(verifiedContract.state, 'verified')
  assert.equal(verifiedContract.checksum, sha256Hex(CONTRACT_CONTENT))
  assert.equal(verifiedContract.deliveredAttemptId, ordersExecute.id)
  assert.equal(verifiedContract.verifiedAttemptId, payExecute.id)
  const contractRow = queryDb(
    'SELECT state, delivered_attempt_id, verified_attempt_id, delivery_evidence FROM mission_interfaces WHERE plan_id = ?',
    plan.id,
  )[0]
  assert.equal(contractRow.state, 'verified')
  assert.equal(contractRow.delivered_attempt_id, ordersExecute.id)
  assert.equal(contractRow.verified_attempt_id, payExecute.id)
  assert.ok(contractRow.delivery_evidence.trim().length > 0)

  report.sources.afterExecution = afterExecutionSources
  report.execution = {
    deliveryId: delivery.id,
    deliveryState: delivery.state,
    deliveryDigest: delivery.digest,
    attempts: executeAttempts.map((attempt) => ({
      id: attempt.id,
      stepId: attempt.configSnapshot.stepId,
      projectId: attempt.projectId,
      readOnly: attempt.configSnapshot.readOnly,
      baseCommit: attempt.baseCommit,
      headCommit: attempt.headCommit,
      outcome: attempt.outcome,
    })),
    steps: delivery.evidence.steps.map((step) => ({
      projectCode: step.projectCode,
      access: step.access,
      attemptId: step.attemptId,
      commit: step.commit,
      files: step.files,
      tests: step.tests.map((test) => ({
        passed: test.passed,
        failed: test.failed,
        total: test.total,
      })),
      acceptanceState: step.acceptanceState,
    })),
    verification: delivery.evidence.verification,
    contract: {
      state: contractRow.state,
      deliveredAttemptId: contractRow.delivered_attempt_id,
      verifiedAttemptId: contractRow.verified_attempt_id,
      checksum: verifiedContract.checksum,
    },
    worktrees: worktreeStatus,
    writeInvocations: writeCalls.map((entry) => entry.args),
    readOnlyInvocationCount: readOnlyCalls.length,
  }
  mark('pending-delivery-ready', { deliveryId: delivery.id })
  await screenshot('06-delivery-pending')

  await pendingCard.getByText('交付修订 v1', { exact: true }).waitFor()
  const jointButton = pendingCard.getByRole('button', { name: '运行联调' })
  await jointButton.waitFor()
  assert.equal(await jointButton.isEnabled(), true)
  await jointButton.click()
  mark('joint-test-clicked')
  await pendingCard.locator('.v5-joint-latest[data-state="passed"]').waitFor({ timeout: 180_000 })
  const jointView = await projectionFor(
    conversationId,
    (view) =>
      view.jointTest?.latest?.state === 'passed' &&
      view.activeAttemptIds.length === 0 &&
      view.deliveryGate?.blockers?.length === 0,
    'real joint test passed',
    180_000,
  )
  const jointLatest = jointView.jointTest.latest
  assert.equal(jointLatest.state, 'passed')
  assert.ok(jointLatest.result.checks.length >= 6)
  assert.equal(jointLatest.result.checks.every((check) => check.passed), true)
  assert.match(jointLatest.resultDigest, /^[a-f0-9]{64}$/)
  report.jointTest = {
    attemptId: jointLatest.id,
    state: jointLatest.state,
    resultDigest: jointLatest.resultDigest,
    projects: jointView.jointTest.projects,
    checks: jointLatest.result.checks,
  }
  mark('joint-test-passed', { attemptId: jointLatest.id })
  await screenshot('07-joint-test-passed')

  await pendingCard.getByRole('button', { name: '签收交付' }).click()
  const acceptDialog = page.getByRole('dialog', { name: '签收交付 v1' })
  await acceptDialog.waitFor()
  const acceptReason = '真机 Chrome 核对真实 DSH 三仓写入、PAY 契约与联调证据后签收'
  await acceptDialog.getByLabel('签收说明').fill(acceptReason)
  mark('acceptance-dialog-filled')
  await acceptDialog.getByRole('button', { name: '确认签收' }).click()
  await acceptDialog.waitFor({ state: 'detached' })
  const acceptedCard = page.locator('.v5-delivery-card[data-state="accepted"]').first()
  await acceptedCard.waitFor({ timeout: 30_000 })
  const acceptedText = await acceptedCard.innerText()
  assert.match(acceptedText, /签收/)
  assert.match(acceptedText, new RegExp(acceptReason.slice(0, 8)))
  const acceptedView = await projectionFor(
    conversationId,
    (view) =>
      view.currentDelivery?.state === 'accepted' &&
      view.deliveryDecisions?.some((decision) => decision.action === 'accepted') &&
      view.coordinator?.phase === 'done',
    'delivery signed off',
    60_000,
  )
  const acceptedDelivery = acceptedView.currentDelivery
  const acceptedDecision = acceptedView.deliveryDecisions.find(
    (decision) => decision.action === 'accepted',
  )
  assert.ok(acceptedDecision)
  assert.equal(acceptedDecision.reason, acceptReason)
  assert.equal(acceptedDelivery.evidence.joint.state, 'passed')
  assert.equal(acceptedDelivery.evidence.joint.attemptId, jointLatest.id)
  assert.equal(acceptedDelivery.evidence.contracts[0].state, 'verified')
  const deliveryRow = queryDb(
    'SELECT state, digest, accepted_at FROM delivery_revisions WHERE id = ?',
    delivery.id,
  )[0]
  assert.equal(deliveryRow.state, 'accepted')
  assert.equal(deliveryRow.digest, delivery.digest)
  assert.ok(deliveryRow.accepted_at)
  const decisionRows = queryDb(
    'SELECT action, reason, revision_digest FROM delivery_decisions WHERE delivery_revision_id = ?',
    delivery.id,
  )
  assert.equal(decisionRows.length, 1)
  assert.equal(decisionRows[0].action, 'accepted')
  assert.equal(decisionRows[0].reason, acceptReason)
  assert.equal(decisionRows[0].revision_digest, delivery.digest)
  const afterAcceptanceSources = sourceState()
  assertSourcesUnchanged(afterAcceptanceSources, 'after sign-off')
  report.sources.afterAcceptance = afterAcceptanceSources
  report.acceptance = {
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
    acceptedAt: deliveryRow.accepted_at,
    reason: acceptedDecision.reason,
    decisionCount: decisionRows.length,
    contractState: acceptedDelivery.evidence.contracts[0].state,
    jointAttemptId: acceptedDelivery.evidence.joint.attemptId,
    jointResultDigest: acceptedDelivery.evidence.joint.resultDigest,
  }
  mark('delivery-accepted', { deliveryId: delivery.id })
  await screenshot('08-delivery-accepted')

  const callsBeforeRestart = runCalls().length
  await stopRelay(server.child)
  server = await startRelay({
    root,
    fakeHarnesses: false,
    jointRunner: runnerPath,
    logFile: join(root, 'relay-browser-restart.log'),
  })
  mark('backend-restarted')
  await page.goto(`${server.baseUrl}/#/conversations/${conversationId}`)
  await page.reload()
  const restartedCard = page.locator('.v5-delivery-card[data-state="accepted"]').first()
  await restartedCard.waitFor({ timeout: 60_000 })
  const restartedCardText = await restartedCard.innerText()
  assert.match(restartedCardText, /签收/)
  assert.match(restartedCardText, new RegExp(acceptReason.slice(0, 8)))

  await page.getByRole('tab', { name: /协作/ }).click()
  await page.locator('.v5-coordinator-strip[data-phase="done"]').waitFor({ timeout: 30_000 })
  const restartedStripText = await page.locator('.v5-coordinator-strip').innerText()
  assert.match(restartedStripText, /协作已完成/)
  assert.match(restartedStripText, /纳入\s*3/)
  assert.match(restartedStripText, /暂不纳入\s*0/)
  await page.getByRole('tab', { name: '对话' }).click()
  await page.locator('.v5-delivery-card[data-state="accepted"]').first().waitFor()

  const restarted = await projectionFor(
    conversationId,
    (view) =>
      view.currentDelivery?.state === 'accepted' &&
      view.plan?.authorized === true &&
      view.coordinator?.phase === 'done',
    'restart recovery',
    60_000,
  )
  assert.equal(restarted.plan.authorized, true)
  assert.equal(restarted.plan.state, 'implemented')
  assert.equal(restarted.currentDelivery.id, delivery.id)
  assert.equal(restarted.currentDelivery.state, 'accepted')
  assert.equal(restarted.currentDelivery.digest, delivery.digest)
  assert.equal(restarted.deliveryDecisions.length, 1)
  assert.equal(restarted.deliveryDecisions[0].reason, acceptReason)
  assert.equal(restarted.jointTest.history.length, 1)
  assert.equal(restarted.jointTest.history[0].state, 'passed')
  assert.equal(restarted.coordinator.selected.length, 3)
  assert.equal(restarted.coordinator.excluded.length, 0)
  assert.equal(restarted.attempts.length, ready.attempts.length)
  assert.equal(restarted.attempts.every((attempt) => attempt.outcome === 'completed'), true)
  const restartedContractRow = queryDb(
    'SELECT state, delivered_attempt_id, verified_attempt_id FROM mission_interfaces WHERE plan_id = ?',
    plan.id,
  )[0]
  assert.equal(restartedContractRow.state, 'verified')
  assert.equal(restartedContractRow.delivered_attempt_id, ordersExecute.id)
  assert.equal(restartedContractRow.verified_attempt_id, payExecute.id)
  const afterRestartSources = sourceState()
  assertSourcesUnchanged(afterRestartSources, 'after backend restart')
  assert.equal(runCalls().length, callsBeforeRestart, 'restart did not replay or add DSH invocations')
  report.sources.afterRestart = afterRestartSources
  report.restart = {
    planAuthorized: restarted.plan.authorized,
    planState: restarted.plan.state,
    deliveryId: restarted.currentDelivery.id,
    deliveryState: restarted.currentDelivery.state,
    deliveryDigest: restarted.currentDelivery.digest,
    decisionCount: restarted.deliveryDecisions.length,
    jointAttemptId: restarted.jointTest.history[0].id,
    jointState: restarted.jointTest.history[0].state,
    contractState: restartedContractRow.state,
    coordinatorPhase: restarted.coordinator.phase,
    selected: restarted.coordinator.selected.map((item) => item.projectCode),
    attempts: restarted.attempts.length,
    sourceRepositoriesClean: true,
  }
  mark('restart-recovery-verified')
  await screenshot('09-after-restart')

  const finalRunCalls = runCalls()
  report.trace = {
    totalInvocations: readFileSync(traceShim.traceFile, 'utf8').split(/\r?\n/).filter(Boolean).length,
    runCalls: finalRunCalls.map((entry) => ({
      args: entry.args,
      cwd: entry.cwd,
      at: entry.at,
    })),
    writeCalls: finalRunCalls.filter(
      (entry) => argValue(entry.args, '--permission-mode') !== 'read-only',
    ).length,
    readOnlyCalls: finalRunCalls.filter(
      (entry) => argValue(entry.args, '--permission-mode') === 'read-only',
    ).length,
  }
  assert.equal(report.pageErrors.length, 0, `page errors: ${report.pageErrors.join(' | ')}`)
  report.finishedAt = new Date().toISOString()
  report.passed = true
  writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(
    join(reportDir, 'ui-actions.json'),
    `${JSON.stringify({ conversationId, screenshots: report.screenshots, actions: uiActions }, null, 2)}\n`,
    'utf8',
  )
  cpSync(traceShim.traceFile, join(reportDir, 'dsh-tui-invocations.jsonl'))
  console.log(
    'REAL DSH HEADED CHROME PASS',
    JSON.stringify({
      version: harness.version,
      browser: report.browserVersion,
      selected: report.restart.selected,
      attempts: report.restart.attempts,
      delivery: report.restart.deliveryId,
      jointChecks: report.jointTest.checks.length,
      writeCalls: report.trace.writeCalls,
      readOnlyCalls: report.trace.readOnlyCalls,
    }),
  )
} catch (error) {
  report.failures.push(error instanceof Error ? error.stack ?? error.message : String(error))
  report.finishedAt = new Date().toISOString()
  report.pageErrors = report.pageErrors ?? []
  try {
    if (page) {
      await page.screenshot({ path: join(reportDir, 'failure.png'), fullPage: true })
      report.screenshots.push('failure.png')
    }
  } catch {
    // Best-effort failure evidence.
  }
  try {
    report.trace = {
      totalInvocations: existsSync(traceShim.traceFile)
        ? readFileSync(traceShim.traceFile, 'utf8').split(/\r?\n/).filter(Boolean).length
        : 0,
      runCalls: runCalls().map((entry) => ({ args: entry.args, cwd: entry.cwd, at: entry.at })),
    }
    report.sources.final = sourceState()
  } catch {
    // Best-effort diagnostics.
  }
  writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(
    join(reportDir, 'ui-actions.json'),
    `${JSON.stringify({ conversationId, screenshots: report.screenshots, actions: uiActions }, null, 2)}\n`,
    'utf8',
  )
  if (existsSync(traceShim.traceFile)) {
    cpSync(traceShim.traceFile, join(reportDir, 'dsh-tui-invocations.jsonl'))
  }
  console.error('REAL DSH HEADED CHROME FAIL', error)
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (server?.child) await stopRelay(server.child).catch(() => undefined)
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  } catch {
    // Best-effort scratch cleanup.
  }
}
