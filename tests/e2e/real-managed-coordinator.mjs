// Real managed-coordinator end-to-end validation with real PI/DSH CLIs.
//
//   RELAY_REAL_ENGINES=1 node tests/e2e/real-managed-coordinator.mjs
//   RELAY_MANAGED_CASE=research|build|all (default all)
//   RELAY_REPORT_DIR=... (default os.tmpdir()/matrix-agent-audit/real-managed-coordinator)
//
// Uses RELAY_COORDINATOR=on with a real PI coordinator (no tools, JSON PM/1
// protocol) and real PI/DSH repository workers. Raw CLI diagnostics/private
// reasoning are never written to the report; only public summaries, structured
// outbox/evidence and worktree test results are recorded.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  apiFactory, ensureBackend, launchBrowser, makeRepo, makeRoot, ok, removeRoot,
  startRelay, stopRelay,
} from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log('SKIP real-managed-coordinator: set RELAY_REAL_ENGINES=1 to use real coordinator PI and PI/DSH workers')
  process.exit(0)
}

const root = makeRoot('relay-ui')
const reportDir = resolve(process.env.RELAY_REPORT_DIR ??
  join(tmpdir(), 'matrix-agent-audit', 'real-managed-coordinator'))
mkdirSync(reportDir, { recursive: true })
const timeoutMs = Number(process.env.RELAY_REAL_MANAGED_TIMEOUT_MS ?? 1_200_000)
const caseMode = process.env.RELAY_MANAGED_CASE ?? 'all'
if (!process.env.DSH_PERMISSION_MODE) process.env.DSH_PERMISSION_MODE = 'danger-full-access'
const report = {
  at: new Date().toISOString(), root, caseMode,
  command: 'RELAY_REAL_ENGINES=1 node tests/e2e/real-managed-coordinator.mjs',
  coordinatorHarness: 'PI', dshPermissionMode: process.env.DSH_PERMISSION_MODE,
  research: null, build: null, failures: [],
}
let server
let api
let browser
let space
let apiRepo
let webRepo
let apiBase
let webBase

const log = (...args) => console.log(`[real-managed ${new Date().toISOString().slice(11, 19)}]`, ...args)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const CONTRACT = 'POST /orders { items: [{ sku, quantity, unitPrice }], idempotencyKey?: string } -> { id, items, total, status }; errors: ORDER_ITEMS_REQUIRED, ORDER_ITEM_INVALID, IDEMPOTENCY_KEY_INVALID'

const apiFiles = {
  'package.json': JSON.stringify({ name: 'order-api', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'src/orders.js': `export function validateOrder(input) {
  if (!input || !Array.isArray(input.items) || input.items.length === 0) throw new Error('ORDER_ITEMS_REQUIRED')
  for (const item of input.items) {
    if (!item || typeof item.sku !== 'string' || !item.sku || !Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new Error('ORDER_ITEM_INVALID')
    }
  }
  return true
}

export class OrderService {
  constructor() {
    this.orders = []
  }

  createOrder(input) {
    validateOrder(input)
    const order = {
      id: \`ORD-\${this.orders.length + 1}\`,
      items: input.items.map(item => ({ sku: item.sku, quantity: item.quantity, unitPrice: item.unitPrice ?? 0 })),
      total: input.items.reduce((sum, item) => sum + (item.unitPrice ?? 0) * item.quantity, 0),
      status: 'created',
    }
    this.orders.push(order)
    return { ...order }
  }

  listOrders() {
    return this.orders.map(order => ({ ...order }))
  }
}
`,
  'test/orders.test.js': `import test from 'node:test'
import assert from 'node:assert/strict'
import { OrderService, validateOrder } from '../src/orders.js'

test('creates an order with total and status', () => {
  const service = new OrderService()
  const order = service.createOrder({ items: [{ sku: 'tea', quantity: 2, unitPrice: 5 }] })
  assert.equal(order.id, 'ORD-1')
  assert.equal(order.total, 10)
  assert.equal(order.status, 'created')
  assert.equal(service.listOrders().length, 1)
})

test('validates order payloads', () => {
  assert.throws(() => validateOrder({ items: [] }), /ORDER_ITEMS_REQUIRED/)
  assert.throws(() => validateOrder({ items: [{ sku: '', quantity: 1 }] }), /ORDER_ITEM_INVALID/)
  assert.equal(validateOrder({ items: [{ sku: 'tea', quantity: 1, unitPrice: 3 }] }), true)
})
`,
  'docs/API_CONTRACT.md': `# Order API contract

Current interface:

\`\`\`text
POST /orders { items: [{ sku, quantity, unitPrice }] } -> { id, items, total, status }
errors: ORDER_ITEMS_REQUIRED, ORDER_ITEM_INVALID
\`\`\`

Planned change: optional idempotency key support, with the shared contract in the task brief.
`,
}

const webFiles = {
  'package.json': JSON.stringify({ name: 'storefront-web', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'src/checkout.js': `export function buildOrderRequest(cart, idempotencyKey) {
  return {
    items: cart.map(item => ({ sku: item.sku, quantity: item.quantity, unitPrice: item.price })),
  }
}

export async function submitCheckout(api, cart, options = {}) {
  const request = buildOrderRequest(cart, options.idempotencyKey)
  const order = await api.createOrder(request)
  return { order, request }
}
`,
  'test/checkout.test.js': `import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOrderRequest, submitCheckout } from '../src/checkout.js'

test('builds an order request from cart items', () => {
  assert.deepEqual(buildOrderRequest([{ sku: 'tea', quantity: 2, price: 5 }]), {
    items: [{ sku: 'tea', quantity: 2, unitPrice: 5 }],
  })
})

test('submits checkout and returns the created order', async () => {
  let received
  const api = { createOrder: async request => { received = request; return { id: 'ORD-1', status: 'created' } } }
  const result = await submitCheckout(api, [{ sku: 'tea', quantity: 1, price: 5 }])
  assert.equal(received.items[0].sku, 'tea')
  assert.equal(result.order.id, 'ORD-1')
  assert.equal(result.request.items.length, 1)
})
`,
  'docs/API_CONTRACT.md': `# Storefront checkout flow

\`src/checkout.js\` builds order requests for the Order API and submits them.

Current interface:

\`\`\`text
POST /orders { items: [{ sku, quantity, unitPrice }] } -> { id, items, total, status }
\`\`\`

Planned change: send an optional idempotencyKey for retry-safe order creation (see task brief).
`,
}

function writeBaseline(repo, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(repo, name, '..'), { recursive: true })
    writeFileSync(join(repo, name), content, 'utf8')
  }
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' })
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'baseline: checkout order flow'], {
    stdio: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

async function command(missionId, key, body) {
  const response = await fetch(`${server.apiUrl}/conversations/${missionId}/commands`, {
    method: 'POST',
    headers: {
      accept: 'application/json', 'content-type': 'application/json', 'idempotency-key': key,
      ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = text }
  return { status: response.status, ok: response.ok && payload?.ok === true, body: payload, data: payload?.data }
}

async function readSession(missionId) {
  return ok(await api('GET', `/missions/${missionId}/coordinator`), 'managed session')
}

async function snapshot(missionId) {
  return ok(await api('GET', `/missions/${missionId}/collaboration`), 'collaboration snapshot')
}

function coordinatorEntries(entries) {
  return entries.filter(entry => entry.actor === 'coordinator' || entry.state === 'route' || entry.state === 'ask' ||
    entry.state === 'report' || entry.state === 'error' || entry.actor === 'operator' && entry.state === 'ask')
    .map(entry => ({
      seq: entry.seq, actor: entry.actor, state: entry.state, kind: entry.kind,
      createdAt: entry.createdAt, body: entry.body, sourceId: entry.sourceId ?? null,
      evidenceSeqs: entry.evidenceSeqs ?? [],
      recommendations: entry.recommendations ?? undefined,
      topic: entry.topic ?? undefined,
    }))
}

async function conversationEntries(missionId) {
  const page = ok(await api('GET', `/missions/${missionId}/conversation?limit=200`), 'mission conversation')
  return page.entries ?? []
}

async function captureFailure(snap, session) {
  const failures = []
  for (const turn of snap.turns ?? []) {
    if (!['failed', 'blocked', 'canceled'].includes(turn.state)) continue
    const detail = await api('GET', `/runs/${turn.id}`).catch(() => null)
    failures.push({
      turn: {
        id: turn.id, projectCode: turn.projectCode, harness: turn.harness, turnKind: turn.turnKind,
        state: turn.state, blockedReason: turn.blockedReason ?? null, summary: turn.result?.summary ?? null,
      },
      detail: detail?.data?.run ? {
        id: detail.data.run.id, state: detail.data.run.state,
        result: detail.data.run.result?.summary ?? null,
        blockedReason: detail.data.run.blockedReason ?? null,
      } : null,
    })
  }
  return { sessionJob: session?.job ?? null, entries: coordinatorEntries(session?.entries ?? []), failures }
}

async function setup() {
  ensureBackend()
  server = await startRelay({ root, fakeHarnesses: false, coordinator: true })
  api = apiFactory(server)
  const apiPath = makeRepo(root, 'order-api')
  const webPath = makeRepo(root, 'storefront-web')
  apiBase = writeBaseline(apiPath, apiFiles)
  webBase = writeBaseline(webPath, webFiles)
  apiRepo = ok(await api('POST', '/projects', {
    code: 'API', name: '订单接口服务', path: apiPath, allowedHarnesses: ['PI'],
    autoCrossReview: false, policy: 'Owns the Order API contract and service.',
  }), 'register API').project
  webRepo = ok(await api('POST', '/projects', {
    code: 'WEB', name: '商城网页端', path: webPath, allowedHarnesses: ['DSH'],
    autoCrossReview: false, policy: 'Owns the storefront checkout client and consumes the Order API.',
  }), 'register WEB').project
  space = ok(await api('POST', '/spaces', {
    name: '托管协调空间', brief: 'Real coordinator across API and WEB.',
    projectIds: [apiRepo.id, webRepo.id],
    coordinator: {
      enabled: true, harness: 'PI',
      instructions: '只输出协议要求的 JSON。先选最少必要项目；汇报必须引用本次 facts 中真实存在的 seq，只说明已经记录的事实、等待项、下一步与交付缺口。',
    },
  }), 'create space').space
  report.setup = {
    spaceId: space.id, api: { id: apiRepo.id, path: apiPath, base: apiBase, harness: 'PI' },
    web: { id: webRepo.id, path: webPath, base: webBase, harness: 'DSH' },
  }
  const harnesses = ok(await api('GET', '/config'), 'config').config.harnesses
  report.harnesses = harnesses.map(h => ({ harness: h.harness, command: h.resolvedCommand ?? h.endpoint, enabled: h.enabled }))
  log('setup complete', space.id)
}

async function watchCoordinator(missionId, label, predicate, timeout = timeoutMs) {
  const started = Date.now()
  let last = ''
  let lastJob = ''
  let session
  let snap = await snapshot(missionId)
  while (Date.now() - started < timeout) {
    session = await readSession(missionId)
    snap = await snapshot(missionId)
    const job = session.job ? `${session.job.kind}:${session.job.state}` : ''
    if (job !== lastJob) {
      lastJob = job
      if (job) log(label, 'coordinator job', job, session.job?.error ?? '')
    }
    if (session.job?.state === 'failed') {
      return { done: false, failed: true, session, snap, reason: session.job.error ?? 'coordinator job failed' }
    }
    const signature = JSON.stringify({
      phase: snap.mission.phase, status: snap.mission.status,
      selected: session.selectedProjects,
      plan: snap.plan?.state, steps: snap.steps?.map(step => `${step.projectCode}:${step.state}/${step.acceptanceState}`),
      runs: [...(snap.turns ?? [])].map(run => `${run.turnKind}:${run.projectCode}:${run.state}`).sort(),
      verify: snap.verifications?.map(v => `${v.scope}:${v.state}`).sort(),
      delivery: snap.delivery?.state, accept: snap.actions?.find(a => a.kind === 'accept_delivery')?.enabled ?? false,
      auth: session.authorization?.authorized, reported: session.highWater,
      entries: session.entries?.filter(e => e.kind === 'message' && (e.actor === 'coordinator' || ['route', 'ask', 'report'].includes(e.state))).length,
    })
    if (signature !== last) {
      last = signature
      log(label, signature)
    }
    if (predicate({ session, snap })) return { done: true, failed: false, session, snap }
    await sleep(1500)
  }
  return { done: false, timedOut: true, session, snap, reason: 'timeout' }
}

async function screenshot(label, hash) {
  try {
    browser ??= await launchBrowser(false)
    const context = await browser.newContext({ baseURL: server.baseUrl, viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(25_000)
    await page.goto(`/${hash}`)
    await page.locator('.wr-root').waitFor()
    await page.waitForTimeout(1500)
    const path = join(reportDir, `${label}.png`)
    await page.screenshot({ path, animations: 'disabled' })
    const excerpt = (await page.locator('body').innerText()).slice(0, 1600)
    await context.close()
    return { path, excerpt }
  } catch (error) {
    report.failures.push(`screenshot ${label}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

async function runResearch() {
  const brief = `Read-only research only in the API repository (order-api): inspect src/orders.js validateOrder, list the current validation rules and error codes, and note what idempotencyKey validation would need. Do not modify code. The WEB storefront repository is not needed for this question.`
  const mission = ok(await api('POST', `/spaces/${space.id}/tasks`, {
    name: '托管调研：订单校验错误码', brief, intent: 'research', managed: true, owner: 'Operator',
  }), 'create managed research task').mission
  log('managed research created', mission.id)
  const routed = await watchCoordinator(mission.id, 'managed-research',
    ({ session, snap }) => (session.selectedProjects?.length ?? 0) > 0 && !session.job &&
      (snap.mission.phase === 'completed' || snap.mission.status === 'blocked' || snap.mission.phase === 'canceled') ||
      snap.mission.analysis?.state === 'complete' && snap.mission.phase === 'completed')
  const entries = await conversationEntries(mission.id)
  const routeEntry = entries.find(entry => entry.state === 'route')
  const reports = routed.snap.mission.analysis?.reports ?? []
  const structured = {
    missionId: mission.id,
    brief,
    coordinator: {
      selectedProjects: routed.session.selectedProjects,
      routeEntry: routeEntry ? { seq: routeEntry.seq, body: routeEntry.body } : null,
      reports: coordinatorEntries(routed.session.entries ?? []).filter(entry => entry.actor === 'coordinator'),
      job: routed.session.job ?? null,
    },
    mission: {
      phase: routed.snap.mission.phase, status: routed.snap.mission.status,
      analysis: routed.snap.mission.analysis ? {
        state: routed.snap.mission.analysis.state,
        reports: reports.map(reportItem => ({
          projectCode: reportItem.projectCode, state: reportItem.state, involved: reportItem.involved,
          summary: reportItem.summary, scope: reportItem.scope, steps: reportItem.steps?.length,
        })),
      } : null,
    },
    turns: routed.snap.turns?.map(turn => ({ id: turn.id, projectCode: turn.projectCode, harness: turn.harness, turnKind: turn.turnKind, state: turn.state })),
    timedOut: routed.timedOut ?? false,
  }
  report.research = structured
  log('managed research result', {
    selected: routed.session.selectedProjects, phase: routed.snap.mission.phase,
    route: routeEntry?.body, reports: reports.map(r => `${r.projectCode}:${r.state}`),
  })
  if (!routed.done) {
    structured.failure = await captureFailure(routed.snap, routed.session)
    throw new Error(`Managed research ${routed.reason ?? 'failed'}: selected=${routed.session.selectedProjects?.join(',')}`)
  }
  assert.deepEqual([...routed.session.selectedProjects].sort(), ['API'], 'real coordinator narrows read-only research to the relevant API repository')
  assert.ok(routeEntry?.body?.includes('API'), 'coordinator route entry recorded')
  assert.equal(routed.snap.mission.phase, 'completed')
  assert.equal(routed.snap.mission.analysis.state, 'complete')
  assert.deepEqual(reports.map(r => r.projectCode), ['API'])
  assert.ok(reports[0].summary.length > 10)
  assert.ok(routed.snap.turns.every(turn => turn.turnKind === 'analysis' && turn.harness === 'PI'))
  const shot = await screenshot('managed-research', `#/missions?mission=${mission.id}`)
  if (shot) structured.screenshot = shot
  return structured
}

async function runBuild() {
  const brief = `Add optional idempotencyKey support for order creation across API and WEB without breaking existing callers. Both repositories are involved: API owns src/orders.js (OrderService.createOrder) and docs/API_CONTRACT.md; WEB owns src/checkout.js (buildOrderRequest/submitCheckout) and tests.
Use this exact interface contract in analysis.interfaces.contract for topic "order-create": ${CONTRACT}
API requirements (OrderService in src/orders.js):
- createOrder accepts optional idempotencyKey. When omitted (undefined/null), existing behavior must stay unchanged and remain valid.
- When provided, the key must be a non-empty string after trimming; otherwise throw new Error('IDEMPOTENCY_KEY_INVALID').
- Repeated calls with the same trimmed key must return the original order without creating or appending a duplicate order. Response shape stays { id, items, total, status }.
WEB requirements (src/checkout.js):
- buildOrderRequest(cart, idempotencyKey) includes idempotencyKey in the returned request when supplied (trimmed, non-empty), and omits it when not supplied.
- submitCheckout(api, cart, options = {}) uses options.idempotencyKey when provided, otherwise generates a non-empty idempotency key, and sends that same key in the createOrder request. Return shape stays { order, request }.
- Keep existing test behaviors and add tests for idempotency in both repositories. Update API docs/API_CONTRACT.md.
Keep the plan small: one executable step per repository (combining implementation, tests, and docs), with clear acceptance criteria. Run the repository test suite before finishing.`
  const mission = ok(await api('POST', `/spaces/${space.id}/tasks`, {
    name: '托管开发：下单幂等支持', brief, intent: 'build', managed: true, owner: 'Operator',
  }), 'create managed build task').mission
  log('managed build created', mission.id)
  const routed = await watchCoordinator(mission.id, 'managed-route',
    ({ session }) => (session.selectedProjects?.length ?? 0) > 0 && !session.job || session.job?.state === 'failed')
  report.build = {
    missionId: mission.id,
    route: {
      selectedProjects: routed.session.selectedProjects,
      entries: coordinatorEntries(routed.session.entries ?? []),
      snapshot: { mission: routed.snap.mission.phase, status: routed.snap.mission.status, turns: routed.snap.turns?.map(t => `${t.turnKind}:${t.projectCode}:${t.state}`) },
    },
  }
  log('managed route result', {
    selected: routed.session.selectedProjects,
    route: coordinatorEntries(routed.session.entries ?? []).find(entry => entry.state === 'route')?.body,
    job: routed.session.job,
  })
  if (!routed.done || routed.failed) {
    report.build.route.failure = await captureFailure(routed.snap, routed.session)
    throw new Error(`Coordinator routing failed: ${routed.reason ?? routed.session.job?.error ?? 'unknown'}`)
  }
  assert.deepEqual([...routed.session.selectedProjects].sort(), ['API', 'WEB'], 'real coordinator selects both involved repositories')
  const routeEntry = coordinatorEntries(routed.session.entries ?? []).find(entry => entry.state === 'route')
  assert.ok(routeEntry?.body?.trim(), 'route summary persisted')

  // Wait for real analysis + plan alignment.
  const aligned = await watchCoordinator(mission.id, 'managed-plan',
    ({ session, snap }) => (snap.plan?.state === 'aligned' && !session.job) ||
      snap.mission.status === 'blocked' || snap.mission.phase === 'canceled' ||
      ['retry_failed', 'resume_analysis', 'retry_answers'].some(kind => snap.actions?.some(a => a.kind === kind)))
  report.build.plan = {
    aligned: aligned.done,
    failure: aligned.done ? undefined : await captureFailure(aligned.snap, aligned.session),
    plan: aligned.snap.plan ? {
      id: aligned.snap.plan.id, version: aligned.snap.plan.version, state: aligned.snap.plan.state, summary: aligned.snap.plan.summary,
    } : null,
    steps: aligned.snap.steps?.map(step => ({ id: step.id, code: step.projectCode, title: step.title, dependsOn: step.dependsOn })),
    interfaces: aligned.snap.interfaces?.map(item => ({
      id: item.id, from: item.fromProjectCode, to: item.toProjectCode, topic: item.topic,
      state: item.state, checksum: item.contractChecksum, contract: item.contractContent,
    })),
    coordinatorReports: coordinatorEntries(aligned.session.entries ?? []).filter(entry => entry.actor === 'coordinator'),
  }
  log('managed plan result', {
    phase: aligned.snap.mission.phase, plan: aligned.snap.plan?.state,
    steps: aligned.snap.steps?.map(s => `${s.projectCode}:${s.title}`),
    failure: report.build.plan.failure,
  })
  if (!aligned.done) throw new Error(`Managed plan alignment failed: ${aligned.reason ?? aligned.snap.mission.phase}`)
  assert.equal(aligned.snap.plan.state, 'aligned')
  assert.deepEqual(aligned.snap.steps.map(s => s.projectCode).sort(), ['API', 'WEB'])
  assert.ok(aligned.snap.interfaces.every(item => item.contractChecksum), 'real analysis produced interface contract')
  assert.ok(aligned.session.authorization?.digest, 'authorization digest exposed for current aligned plan')
  assert.equal(aligned.session.authorization.authorized, false, 'implementation is not authorized before explicit approval')
  assert.ok(!aligned.snap.turns.some(turn => turn.turnKind === 'work'), 'no work dispatched before authorization')

  // Real coordinator ask (no tool, JSON report only): must answer from recorded facts and dispatch no work.
  const askText = '请说明当前计划由哪些项目负责、关键接口契约是什么，以及下一步需要我授权什么。'
  const ask = await command(mission.id, `real-managed-ask-${mission.id}`, { kind: 'ask', text: askText })
  assert.equal(ask.status, 200, `ask command accepted: ${JSON.stringify(ask.body)}`)
  const asked = await watchCoordinator(mission.id, 'managed-ask',
    ({ session }) => !session.job && session.entries?.some(entry => entry.state === 'ask' && entry.actor === 'coordinator'),
    300_000)
  const askEntry = coordinatorEntries(asked.session.entries ?? []).filter(entry => entry.state === 'ask').at(-1)
  report.build.ask = {
    question: askText,
    entryCount: coordinatorEntries(asked.session.entries ?? []).filter(entry => entry.state === 'ask').length,
    reply: askEntry?.body ?? null,
    evidenceSeqs: askEntry?.evidenceSeqs ?? [],
    workRuns: asked.snap.turns?.filter(turn => turn.turnKind === 'work').length ?? 0,
    failure: asked.done ? undefined : await captureFailure(asked.snap, asked.session),
  }
  log('managed ask result', { done: asked.done, reply: askEntry?.body?.slice(0, 160), workRuns: report.build.ask.workRuns, failure: report.build.ask.failure })
  if (!asked.done) throw new Error(`Coordinator ask failed: ${asked.reason ?? asked.session.job?.error ?? 'unknown'}`)
  assert.ok(askEntry?.body?.trim(), 'real coordinator returned a public ask answer')
  assert.ok(askEntry.evidenceSeqs?.length, 'ask answer cites valid evidence records')
  assert.equal(asked.snap.turns.filter(turn => turn.turnKind === 'work').length, 0, 'ask does not dispatch implementation')
  assert.equal(asked.session.authorization?.digest, aligned.session.authorization.digest, 'ask keeps plan authorization digest stable')

  // Explicit authorization uses the digest from the current aligned plan.
  const authorize = await command(mission.id, `real-managed-authorize-${mission.id}`, {
    kind: 'authorize', digest: asked.session.authorization.digest,
  })
  assert.equal(authorize.status, 200, `authorize command accepted: ${JSON.stringify(authorize.body)}`)
  report.build.authorize = { status: authorize.status, authorized: authorize.data?.authorization?.authorized ?? null }
  const executing = await watchCoordinator(mission.id, 'managed-run',
    ({ session, snap }) => {
      const accept = snap.actions?.find(action => action.kind === 'accept_delivery')
      return (snap.delivery?.state === 'accepted') ||
        (snap.delivery?.state === 'pending' && accept?.enabled && !session.job) ||
        snap.mission.phase === 'canceled' || snap.mission.status === 'blocked' ||
        session.job?.state === 'failed'
    })
  const coordinatorSession = executing.session
  const deliveryReport = await api('GET', `/missions/${mission.id}/delivery-report`)
  const deliveryBody = deliveryReport.ok ? deliveryReport.data : null
  report.build.execution = {
    done: executing.done,
    failure: executing.done ? undefined : await captureFailure(executing.snap, executing.session),
    phase: executing.snap.mission.phase, status: executing.snap.mission.status,
    steps: executing.snap.steps?.map(step => ({
      id: step.id, code: step.projectCode, title: step.title, state: step.state,
      acceptance: step.acceptanceState, runId: step.runId,
      checks: step.acceptanceChecks?.map(check => ({ label: check.label, state: check.state, required: check.required })),
    })),
    verifications: executing.snap.verifications?.map(v => ({ scope: v.scope, subject: v.subject, state: v.state })),
    delivery: executing.snap.delivery ? { state: executing.snap.delivery.state, revision: executing.snap.delivery.revision } : null,
    coordinatorEntries: coordinatorEntries(coordinatorSession.entries ?? []),
    coordinatorJob: coordinatorSession.job ?? null,
    deliveryReport: deliveryBody ? {
      state: deliveryBody.state, revision: deliveryBody.revision,
      report: deliveryBody.report ? {
        seq: deliveryBody.report.seq, body: deliveryBody.report.body, evidenceSeqs: deliveryBody.report.evidenceSeqs,
      } : null,
      matrix: deliveryBody.matrix?.map(item => ({ id: item.id, title: item.title, state: item.state })),
      requirements: deliveryBody.requirements?.map(item => ({ text: item.text, conclusion: item.conclusion })),
      acceptAction: deliveryBody.actions?.find(action => action.kind === 'accept_delivery') ?? null,
    } : null,
    runs: executing.snap.turns?.map(turn => ({
      id: turn.id, code: turn.projectCode, harness: turn.harness, kind: turn.turnKind, state: turn.state,
    })),
  }
  log('managed execution result', {
    done: executing.done, phase: executing.snap.mission.phase, status: executing.snap.mission.status,
    delivery: executing.snap.delivery?.state, job: coordinatorSession.job ?? null,
    acceptAction: deliveryBody?.actions?.find(action => action.kind === 'accept_delivery'),
    report: deliveryBody?.report ? {
      seq: deliveryBody.report.seq, evidenceSeqs: deliveryBody.report.evidenceSeqs,
      body: deliveryBody.report.body?.slice(0, 220),
    } : null,
    failure: report.build.execution.failure,
  })
  if (!executing.done) throw new Error(`Managed execution failed: ${executing.reason ?? executing.snap.mission.phase}`)
  if (executing.snap.delivery?.state !== 'pending' && executing.snap.delivery?.state !== 'accepted') {
    throw new Error(`Managed execution ended without pending delivery: phase=${executing.snap.mission.phase} status=${executing.snap.mission.status}`)
  }
  assert.ok(executing.snap.steps.every(step => step.state === 'done' && step.acceptanceState === 'accepted'), 'all real steps accepted')
  assert.ok(executing.snap.verifications?.filter(v => v.scope === 'repo').every(v => v.state === 'passed'))
  assert.ok(executing.snap.verifications?.filter(v => v.scope === 'interface').every(v => v.state === 'passed'))
  assert.ok(deliveryBody?.report, 'coordinator reported on the exact pending delivery revision')
  assert.ok(deliveryBody.report.evidenceSeqs.length > 0, 'coordinator report cites real evidence records')
  assert.ok(deliveryBody.report.body.includes(deliveryBody.revision) || deliveryBody.report.seq > 0)
  const accept = deliveryBody.actions?.find(action => action.kind === 'accept_delivery')
  assert.ok(accept?.enabled, `managed accept_delivery action enabled by coordinator report: ${JSON.stringify(accept)}`)
  assert.ok(accept.id.includes(deliveryBody.revision), 'managed accept action binds delivery revision')
  const reportEntry = coordinatorEntries(coordinatorSession.entries ?? []).filter(entry => entry.state === 'report').at(-1)

  // Independent worktree tests.
  const worktreeChecks = []
  for (const step of executing.snap.steps) {
    if (!step.runId) continue
    const detail = ok(await api('GET', `/runs/${step.runId}`), `run ${step.runId}`).run
    const worktree = detail.worktree
    const check = {
      code: step.projectCode, runId: step.runId, harness: detail.harness,
      commit: detail.evidence?.commit?.sha ?? null,
      filesTouched: detail.evidence?.filesTouched ?? 0,
    }
    if (worktree && existsSync(worktree)) {
      const test = spawnSync(process.execPath, ['--test'], { cwd: worktree, encoding: 'utf8', timeout: 120_000 })
      check.independentTest = { exitCode: test.status, stdoutTail: (test.stdout ?? '').trim().split('\n').slice(-8) }
      check.changedFiles = execFileSync('git', ['-C', worktree, 'diff', '--name-only', 'HEAD~1..HEAD'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
      assert.equal(test.status, 0, `${step.projectCode} generated tests pass`)
    }
    worktreeChecks.push(check)
  }
  report.build.worktrees = worktreeChecks

  // Sign off using the coordinator-bound action.
  const signed = await api('POST', `/missions/${mission.id}/actions/${accept.id}`, { kind: 'accept_delivery' })
  assert.ok(signed.ok, `managed delivery sign-off: ${JSON.stringify(signed.body)}`)
  const accepted = await watchCoordinator(mission.id, 'managed-signoff',
    ({ snap }) => snap.delivery?.state === 'accepted', 60_000)
  const finalReport = await api('GET', `/missions/${mission.id}/delivery-report`)
  report.build.acceptance = {
    accepted: accepted.snap.delivery?.state === 'accepted',
    actionLog: validatedActionLog(accepted.snap.actionLog),
    deliveryReport: finalReport.ok ? {
      state: finalReport.data.state,
      reportSeq: finalReport.data.report?.seq ?? null,
      reportEvidenceSeqs: finalReport.data.report?.evidenceSeqs ?? [],
      reportBody: finalReport.data.report?.body ?? null,
    } : null,
    coordinatorEntries: coordinatorEntries(accepted.session.entries ?? []),
  }
  log('managed signoff', report.build.acceptance)
  if (!accepted.done) throw new Error('Managed delivery did not reach accepted')
  assert.equal(accepted.snap.delivery.state, 'accepted')
  assert.ok(finalReport.ok && finalReport.data.report?.body, 'accepted delivery keeps its coordinator report evidence')
  for (const repo of [apiRepo, webRepo]) {
    const status = execFileSync('git', ['-C', repo.path, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(status, '', `${repo.code} source repository remains clean after managed sign-off`)
  }
  const shot = await screenshot('managed-delivery-accepted', `#/deliveries?mission=${mission.id}`)
  if (shot) report.build.screenshot = shot
  return report.build
}

function validatedActionLog(logEntries) {
  return (logEntries ?? []).map(entry => ({ kind: entry.kind, status: entry.status, reason: entry.reason ?? null }))
}

try {
  await setup()
  if (caseMode === 'research' || caseMode === 'all') {
    try {
      await runResearch()
    } catch (error) {
      report.failures.push(`research: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      console.error('MANAGED RESEARCH FAILED', error)
      if (caseMode === 'research') throw error
    }
  }
  if (caseMode === 'build' || caseMode === 'all') {
    try {
      await runBuild()
    } catch (error) {
      report.failures.push(`build: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      console.error('MANAGED BUILD FAILED', error)
    }
  }
  report.status = report.failures.length ? 'FAIL' : 'PASS'
  writeFileSync(join(reportDir, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({
    status: report.status,
    research: report.research && {
      missionId: report.research.missionId,
      selected: report.research.coordinator?.selectedProjects,
      route: report.research.coordinator?.routeEntry?.body?.slice(0, 160),
      reports: report.research.mission?.analysis?.reports?.map(r => `${r.projectCode}:${r.state}`),
    },
    build: report.build && {
      missionId: report.build.missionId,
      routed: report.build.route?.selectedProjects,
      routeSummary: report.build.route?.entries?.find(e => e.state === 'route')?.body?.slice(0, 200),
      plan: report.build.plan?.plan,
      ask: { reply: report.build.ask?.reply?.slice(0, 200), evidenceSeqs: report.build.ask?.evidenceSeqs, workRuns: report.build.ask?.workRuns },
      execution: { phase: report.build.execution?.phase, delivery: report.build.execution?.delivery, coordinatorReport: report.build.execution?.deliveryReport?.report },
      acceptance: report.build.acceptance,
      worktrees: report.build.worktrees?.map(c => `${c.code}:${c.harness}:test=${c.independentTest?.exitCode}`),
    },
    failures: report.failures.map(f => f.split('\n')[0]),
  }, null, 2))
  if (report.failures.length) process.exitCode = 1
} finally {
  await browser?.close()
  if (server?.child) await stopRelay(server.child)
  if (process.env.RELAY_REAL_KEEP === '1') console.log(`kept: ${root}`)
  else removeRoot(root)
}
