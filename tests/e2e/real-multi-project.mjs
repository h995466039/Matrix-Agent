// Real multi-repository collaboration test (PI + DSH, no fake harnesses).
//
//   RELAY_REAL_ENGINES=1 node tests/e2e/real-multi-project.mjs
// Optional:
//   RELAY_REAL_MULTI_CASE=research|build|all (default all)
//   RELAY_REAL_KEEP=1 (keep temporary data/repos/worktrees for inspection)
//   RELAY_REPORT_DIR=... (default os.tmpdir()/matrix-agent-audit/real-multi-project)
//
// This script launches the real installed PI/DSH CLIs through the isolated
// backend. It never injects fake commands. Raw CLI protocol/diagnostic output
// is not copied into the report; only public summaries/evidence are recorded.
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
  console.log('SKIP real-multi-project: set RELAY_REAL_ENGINES=1 to use real PI/DSH CLIs')
  process.exit(0)
}

const root = makeRoot('relay-ui')
const reportDir = resolve(process.env.RELAY_REPORT_DIR ??
  join(tmpdir(), 'matrix-agent-audit', 'real-multi-project'))
mkdirSync(reportDir, { recursive: true })
const timeoutMs = Number(process.env.RELAY_REAL_MULTI_TIMEOUT_MS ?? 600_000)
const caseMode = process.env.RELAY_REAL_MULTI_CASE ?? 'all'
// On this Windows host the DSH local sandbox's workspace-write ACL grant fails
// with Win32 error 5 when spawned from an isolated test backend. The headless
// profile supports DSH_PERMISSION_MODE; use an explicit full-access mode so the
// real DSH worker can run the repository test command in its own worktree.
if (!process.env.DSH_PERMISSION_MODE) process.env.DSH_PERMISSION_MODE = 'danger-full-access'
const report = {
  at: new Date().toISOString(), root, caseMode,
  command: 'RELAY_REAL_ENGINES=1 node tests/e2e/real-multi-project.mjs',
  dshPermissionMode: process.env.DSH_PERMISSION_MODE,
  research: null, build: null, failures: [],
}
let server
let browser
let api
let space
let apiRepo
let webRepo

const log = (...args) => console.log(`[real-multi ${new Date().toISOString().slice(11, 19)}]`, ...args)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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

async function pollMission(id, label, predicate, timeout = timeoutMs) {
  const started = Date.now()
  let last = ''
  while (Date.now() - started < timeout) {
    const s = await api('GET', `/missions/${id}/collaboration`)
    if (!s.ok) throw new Error(`${label}: snapshot failed ${JSON.stringify(s.body)}`)
    const snap = s.data
    const signature = JSON.stringify({
      phase: snap.mission.phase, status: snap.mission.status,
      plan: snap.plan?.state, steps: snap.steps?.map(step => `${step.projectCode}:${step.state}/${step.acceptanceState}`),
      runs: snap.turns?.map(run => `${run.projectCode}:${run.turnKind}:${run.state}:${run.attempt}`),
      verify: snap.verifications?.map(v => `${v.scope}:${v.state}`),
      delivery: snap.delivery?.state,
      analysis: snap.mission.analysis?.state,
    })
    if (signature !== last) {
      last = signature
      log(label, signature.slice(0, 900))
    }
    if (predicate(snap)) return { snap, timedOut: false }
    if (['canceled'].includes(snap.mission.phase)) return { snap, stopped: 'canceled' }
    await sleep(1500)
  }
  const final = ok(await api('GET', `/missions/${id}/collaboration`), 'final snapshot')
  return { snap: final, timedOut: true }
}

function compactRun(run) {
  return {
    id: run.id, runId: run.runId, projectCode: run.projectCode, harness: run.harness,
    turnKind: run.turnKind, state: run.state, attempt: run.attempt,
    blockedReason: run.blockedReason ?? null,
    summary: run.result?.summary ?? run.result ?? null,
    evidence: run.evidence ? {
      filesTouched: run.evidence.filesTouched, testsPassed: run.evidence.testsPassed,
      testsFailed: run.evidence.testsFailed, commit: run.evidence.commit?.sha ?? null,
    } : undefined,
  }
}

function compactSnapshot(snap) {
  return {
    mission: {
      id: snap.mission.id, name: snap.mission.name, phase: snap.mission.phase, status: snap.mission.status,
      planId: snap.plan?.id ?? null, planVersion: snap.plan?.version ?? null, planState: snap.plan?.state ?? null,
      analysis: snap.mission.analysis ? {
        state: snap.mission.analysis.state, reason: snap.mission.analysis.reason ?? null,
        plan: snap.mission.analysis.plan ?? null,
        reports: snap.mission.analysis.reports?.map(r => ({
          projectCode: r.projectCode, state: r.state, involved: r.involved,
          confidence: r.confidence, summary: r.summary, scope: r.scope,
          steps: r.steps, interfaces: r.interfaces, relations: r.relations,
        })),
      } : null,
    },
    plan: snap.plan ? { id: snap.plan.id, version: snap.plan.version, state: snap.plan.state, summary: snap.plan.summary } : null,
    steps: snap.steps?.map(step => ({
      id: step.id, projectCode: step.projectCode, title: step.title, state: step.state,
      acceptanceState: step.acceptanceState, acceptanceNote: step.acceptanceNote ?? null,
      acceptance: step.acceptance, acceptanceChecks: step.acceptanceChecks,
      dependsOn: step.dependsOn, runId: step.runId, acceptedBy: step.acceptedBy, acceptedAt: step.acceptedAt,
    })),
    interfaces: snap.interfaces?.map(item => ({
      id: item.id, from: item.fromProjectCode, to: item.toProjectCode, topic: item.topic,
      state: item.state, contractChecksum: item.contractChecksum, version: item.version,
      contractContent: item.contractContent,
    })),
    verifications: snap.verifications?.map(v => ({
      scope: v.scope, subject: v.subject, state: v.state, summary: v.summary, checks: v.checks,
    })),
    delivery: snap.delivery ? { state: snap.delivery.state, revision: snap.delivery.revision } : null,
    actions: snap.actions?.map(a => ({ id: a.id, kind: a.kind, enabled: a.enabled, reason: a.reason })),
    turns: snap.turns?.map(compactRun),
    deliveries: snap.delivery ? true : false,
    pendingQuestions: snap.pendingQuestions?.map(q => ({
      id: q.id, body: q.body, projectCode: q.projectCode, toProjectCode: q.toProjectCode,
      requiresHuman: q.requiresHuman, state: q.state,
    })) ?? [],
  }
}

async function captureRunFailure(snap) {
  const failures = []
  for (const turn of snap.turns ?? []) {
    if (!['failed', 'blocked', 'canceled'].includes(turn.state)) continue
    const detail = await api('GET', `/runs/${turn.id}`).catch(() => null)
    failures.push({ turn: compactRun(turn), detail: detail?.data?.run ? compactRun(detail.data.run) : null })
  }
  return failures
}

async function setup() {
  ensureBackend()
  server = await startRelay({ root, fakeHarnesses: false })
  api = apiFactory(server)
  const apiPath = makeRepo(root, 'order-api')
  const webPath = makeRepo(root, 'storefront-web')
  const apiBase = writeBaseline(apiPath, apiFiles)
  const webBase = writeBaseline(webPath, webFiles)
  apiRepo = ok(await api('POST', '/projects', {
    code: 'API', name: '订单接口服务', path: apiPath, allowedHarnesses: ['PI'],
    autoCrossReview: false, policy: 'Owns the Order API contract and service.',
  }), 'register API').project
  webRepo = ok(await api('POST', '/projects', {
    code: 'WEB', name: '商城网页端', path: webPath, allowedHarnesses: ['DSH'],
    autoCrossReview: false, policy: 'Owns the storefront checkout client and consumes the Order API.',
  }), 'register WEB').project
  const created = ok(await api('POST', '/spaces', {
    name: '订单协作空间', brief: 'API and WEB collaborate on the order checkout flow.',
    projectIds: [apiRepo.id, webRepo.id],
  }), 'create space').space
  space = created
  report.setup = {
    spaceId: space.id, api: { id: apiRepo.id, path: apiPath, base: apiBase, harness: 'PI' },
    web: { id: webRepo.id, path: webPath, base: webBase, harness: 'DSH' },
  }
  const harnesses = ok(await api('GET', '/config'), 'config').config.harnesses
  report.harnesses = harnesses.map(h => ({ harness: h.harness, command: h.resolvedCommand ?? h.endpoint, enabled: h.enabled }))
  log('setup complete', report.setup.spaceId, report.harnesses.map(h => `${h.harness}=${h.command}`).join(', '))
}

async function runResearch() {
  const brief = `Read-only research across API and WEB. Trace the checkout -> order creation flow: WEB src/checkout.js (buildOrderRequest/submitCheckout) and API src/orders.js (OrderService.createOrder). Report the current interface shape, validation rules and tests, the duplicate-order risk, and the exact files/change needed to add optional idempotencyKey support. Do not modify code.
Use this exact interface contract in analysis.interfaces.contract for topic "order-create": ${CONTRACT}`
  const mission = ok(await api('POST', `/spaces/${space.id}/tasks`, {
    name: '调研下单幂等风险', brief, intent: 'research', owner: 'Operator',
  }), 'create research task').mission
  log('research created', mission.id)
  const { snap, timedOut } = await pollMission(mission.id, 'research',
    s => s.mission.phase === 'completed' && s.mission.analysis?.state === 'complete', timeoutMs)
  const structured = {
    id: mission.id,
    timedOut,
    snapshot: compactSnapshot(snap),
    runs: snap.turns?.map(compactRun),
  }
  report.research = structured
  log('research done', { phase: snap.mission.phase, timedOut, reports: snap.mission.analysis?.reports?.map(r => `${r.projectCode}:${r.state}:involved=${r.involved}`) })
  if (timedOut) throw new Error(`Research task timed out in phase ${snap.mission.phase}/${snap.mission.analysis?.state}`)
  assert.equal(snap.mission.phase, 'completed', 'research task completes')
  assert.equal(snap.mission.analysis.state, 'complete', 'analysis complete')
  assert.deepEqual(snap.mission.analysis.reports.map(r => r.projectCode).sort(), ['API', 'WEB'])
  for (const reportItem of snap.mission.analysis.reports) {
    assert.equal(reportItem.state, 'reported')
    assert.ok(reportItem.summary.trim().length > 20, `${reportItem.projectCode} produced a real summary`)
  }
  const harnessByCode = Object.fromEntries(snap.turns.filter(t => t.turnKind === 'analysis').map(t => [t.projectCode, t.harness]))
  assert.equal(harnessByCode.API, 'PI')
  assert.equal(harnessByCode.WEB, 'DSH')
  assert.ok(snap.turns.every(t => t.turnKind === 'analysis'), 'research is read-only')
  assert.ok(!snap.plan && !snap.steps.length)
  for (const repo of [apiRepo, webRepo]) {
    const status = execFileSync('git', ['-C', repo.path, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(status, '', `${repo.code} source repository remains clean after research`)
  }
  return structured
}

async function runBuild() {
  const brief = `Add idempotency-key support for order creation across API and WEB without breaking existing callers.
Use this exact interface contract in analysis.interfaces.contract for topic "order-create": ${CONTRACT}
API requirements (OrderService in src/orders.js):
- createOrder accepts optional idempotencyKey. When omitted (undefined/null), existing behavior must stay unchanged and remain valid.
- When provided, the key must be a non-empty string after trimming; otherwise throw new Error('IDEMPOTENCY_KEY_INVALID').
- Repeated calls with the same trimmed key must return the original order without creating or appending a duplicate order. Response shape stays { id, items, total, status }.
WEB requirements (src/checkout.js):
- buildOrderRequest(cart, idempotencyKey) includes idempotencyKey in the returned request when supplied (trimmed, non-empty), and omits it when not supplied.
- submitCheckout(api, cart, options = {}) uses options.idempotencyKey when provided, otherwise generates a non-empty idempotency key, and sends that same key in the createOrder request. Return shape stays { order, request }.
- Keep existing test behaviors and add tests for idempotency in both repositories. Update API docs/API_CONTRACT.md.
Keep the plan small: one executable step per repository (combining implementation, tests, and docs), with clear acceptance criteria.
Run the repository test suite before finishing.`
  const mission = ok(await api('POST', `/spaces/${space.id}/tasks`, {
    name: '实现下单幂等支持', brief, intent: 'build', owner: 'Operator',
  }), 'create build task').mission
  log('build task created', mission.id)
  const aligned = await pollMission(mission.id, 'build-align',
    s => s.plan?.state === 'aligned' || s.mission.status === 'blocked' || s.mission.phase === 'canceled' ||
      s.plan?.state === 'conflict' || s.actions?.some(a => ['retry_failed', 'resume_analysis', 'retry_answers'].includes(a.kind)), timeoutMs)
  const planReport = {
    missionId: mission.id,
    alignedSnapshot: compactSnapshot(aligned.snap),
    runs: aligned.snap.turns?.map(compactRun),
  }
  report.build = {
    missionId: mission.id, plan: planReport,
    execution: null, acceptance: null,
  }
  log('build align result', {
    phase: aligned.snap.mission.phase, plan: aligned.snap.plan?.state, timedOut: aligned.timedOut,
    steps: aligned.snap.steps?.map(s => `${s.projectCode}:${s.title}:${s.state}`),
    interfaces: aligned.snap.interfaces?.map(i => `${i.from}<->${i.to}:${i.state}:${i.contractChecksum?.slice(0, 8)}`),
    pendingQuestions: aligned.snap.pendingQuestions?.length,
  })
  if (aligned.timedOut) throw new Error(`Build plan alignment timed out in phase ${aligned.snap.mission.phase}/${aligned.snap.plan?.state}`)
  if (aligned.snap.mission.status === 'blocked' || aligned.snap.plan?.state !== 'aligned') {
    report.build.planFailures = await captureRunFailure(aligned.snap)
    throw new Error(`Plan blocked/escalated: ${aligned.snap.mission.phase} plan=${aligned.snap.plan?.state} questions=${aligned.snap.pendingQuestions?.length}`)
  }
  assert.equal(aligned.snap.plan.state, 'aligned', 'plan aligned after real analysis/alignment')
  assert.deepEqual(aligned.snap.steps.map(s => s.projectCode).sort(), ['API', 'WEB'])
  assert.ok(aligned.snap.interfaces.every(item => item.contractChecksum), 'real engines produced interface contracts')
  assert.ok(!aligned.snap.turns.some(t => t.turnKind === 'work'), 'implementation waits for human confirmation')
  const startAction = aligned.snap.actions.find(a => ['start_implementation', 'approve_plan'].includes(a.kind) && a.enabled)
  assert.ok(startAction, `start action exists in ${aligned.snap.actions.map(a => a.kind).join(',')}`)
  log('starting implementation via', startAction.kind, startAction.id)
  const started = await api('POST', `/missions/${mission.id}/actions/${startAction.id}`, {
    kind: startAction.kind, expectedPlanId: aligned.snap.plan.id, expectedPlanVersion: aligned.snap.plan.version,
  })
  assert.ok(started.ok, `start implementation accepted: ${JSON.stringify(started.body)}`)

  const executed = await pollMission(mission.id, 'build-run',
    s => s.delivery?.state === 'pending' || s.mission.phase === 'completed' || s.mission.status === 'blocked' ||
      s.mission.phase === 'canceled' || s.actions?.some(a => ['retry_failed', 'resume_analysis', 'continue_mission'].includes(a.kind)), timeoutMs)
  report.build.execution = {
    snapshot: compactSnapshot(executed.snap),
    runs: executed.snap.turns?.filter(t => t.turnKind === 'work' || t.turnKind === 'verify').map(compactRun),
  }
  log('build execution result', {
    phase: executed.snap.mission.phase, status: executed.snap.mission.status, delivery: executed.snap.delivery?.state,
    timedOut: executed.timedOut,
    steps: executed.snap.steps?.map(s => `${s.projectCode}:${s.state}/${s.acceptanceState}`),
    verify: executed.snap.verifications?.map(v => `${v.scope}:${v.subject}:${v.state}`),
    questions: executed.snap.pendingQuestions?.length,
  })
  if (executed.timedOut) {
    report.build.failures = await captureRunFailure(executed.snap)
    throw new Error(`Build execution timed out in phase ${executed.snap.mission.phase}/${executed.snap.delivery?.state}`)
  }
  if (executed.snap.delivery?.state !== 'pending') {
    report.build.failures = await captureRunFailure(executed.snap)
    throw new Error(`Build did not reach pending delivery: phase=${executed.snap.mission.phase} status=${executed.snap.mission.status} questions=${executed.snap.pendingQuestions?.length}`)
  }
  assert.equal(executed.snap.mission.phase, 'completed')
  assert.ok(executed.snap.steps.every(step => step.state === 'done' && step.acceptanceState === 'accepted'), 'all real steps auto-accepted with evidence')
  assert.ok(executed.snap.verifications.filter(v => v.scope === 'repo').every(v => v.state === 'passed'), 'repo verification reports passed')
  assert.ok(executed.snap.verifications.filter(v => v.scope === 'interface').every(v => v.state === 'passed'), 'interface verification passed')

  // Independently run the real generated tests in each accepted worktree.
  const worktreeChecks = []
  for (const step of executed.snap.steps) {
    const runId = step.runId
    if (!runId) continue
    const detail = ok(await api('GET', `/runs/${runId}`), `run ${runId}`).run
    const worktree = detail.worktree
    const check = {
      projectCode: step.projectCode, runId, harness: detail.harness, commit: detail.evidence?.commit?.sha ?? null,
      filesTouched: detail.evidence?.filesTouched ?? 0, testsPassed: detail.evidence?.testsPassed ?? 0,
      testsFailed: detail.evidence?.testsFailed ?? 0, worktree,
    }
    if (worktree && existsSync(worktree)) {
      const test = spawnSync(process.execPath, ['--test'], { cwd: worktree, encoding: 'utf8', timeout: 120_000 })
      check.independentTest = { exitCode: test.status, stdoutTail: (test.stdout ?? '').trim().split('\n').slice(-8), stderrTail: (test.stderr ?? '').trim().split('\n').slice(-5) }
      const files = execFileSync('git', ['-C', worktree, 'diff', '--name-only', 'HEAD~1..HEAD'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
      check.changedFiles = files
      check.hasIdempotencyCode = files.some(file => {
        const path = join(worktree, file)
        return existsSync(path) && readFileSync(path, 'utf8').includes('idempotencyKey')
      })
      assert.equal(test.status, 0, `${step.projectCode} generated tests pass in accepted worktree`)
    }
    worktreeChecks.push(check)
  }
  report.build.worktreeChecks = worktreeChecks
  log('independent worktree tests', worktreeChecks.map(c => `${c.projectCode}:${c.independentTest?.exitCode}:changed=${c.changedFiles?.length}`))

  const acceptAction = executed.snap.actions.find(a => a.kind === 'accept_delivery' && a.enabled)
  assert.ok(acceptAction, `accept_delivery action enabled: ${executed.snap.actions.map(a => `${a.kind}:${a.enabled}`).join(',')}`)
  const accepted = await api('POST', `/missions/${mission.id}/actions/${acceptAction.id}`, { kind: 'accept_delivery' })
  assert.ok(accepted.ok, `accept delivery: ${JSON.stringify(accepted.body)}`)
  const final = await pollMission(mission.id, 'build-signoff',
    s => s.delivery?.state === 'accepted', 60_000)
  report.build.acceptance = {
    snapshot: compactSnapshot(final.snap),
    actionLog: final.snap.actionLog?.map(a => ({ kind: a.kind, status: a.status })),
  }
  assert.equal(final.snap.delivery.state, 'accepted')
  // Acceptance records the decision and must not merge/push into source repos.
  for (const repo of [apiRepo, webRepo]) {
    const status = execFileSync('git', ['-C', repo.path, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(status, '', `${repo.code} source checkout unchanged by sign-off`)
  }
  return report.build
}

async function screenshot(label, hash) {
  try {
    browser ??= await launchBrowser(false)
    const context = await browser.newContext({ baseURL: server.baseUrl, viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(25_000)
    await page.goto(`/${hash}`)
    await page.locator('.wr-root').waitFor()
    await page.waitForTimeout(1200)
    // Prefer the task workspace if the requested deep link does not show content.
    const path = join(reportDir, `${label}.png`)
    await page.screenshot({ path, animations: 'disabled' })
    const excerpt = (await page.locator('body').innerText()).slice(0, 1200)
    await context.close()
    return { path, excerpt }
  } catch (error) {
    report.failures.push(`screenshot ${label}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

try {
  await setup()
  if (caseMode === 'research' || caseMode === 'all') {
    try {
      const research = await runResearch()
      const shot = await screenshot('research', `#/missions?mission=${research.id}`)
      if (shot) research.screenshot = shot
    } catch (error) {
      report.failures.push(`research: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      console.error('RESEARCH FAILED', error)
      if (caseMode === 'research') throw error
    }
  }
  if (caseMode === 'build' || caseMode === 'all') {
    try {
      const build = await runBuild()
      if (browser || true) {
        // Reuse one browser for both real-world screenshots.
        const shot = await screenshot('delivery-accepted', `#/deliveries?mission=${build.missionId}`)
        if (shot) build.screenshot = shot
      }
    } catch (error) {
      report.failures.push(`build: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      console.error('BUILD FAILED', error)
    }
  }
  report.status = report.failures.length ? 'FAIL' : 'PASS'
  writeFileSync(join(reportDir, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({
    status: report.status,
    research: report.research && {
      id: report.research.id, timedOut: report.research.timedOut,
      reports: report.research.snapshot.mission.analysis?.reports?.map(r => ({ code: r.projectCode, state: r.state, involved: r.involved, interfaces: r.interfaces?.length, steps: r.steps?.length })),
    },
    build: report.build && {
      missionId: report.build.missionId,
      plan: report.build.plan?.alignedSnapshot?.plan,
      steps: report.build.execution?.snapshot?.steps?.map(s => ({ code: s.projectCode, state: s.state, acceptance: s.acceptanceState, checks: s.acceptanceChecks?.map(c => `${c.label}:${c.state}:${c.required}`) })),
      verifications: report.build.execution?.snapshot?.verifications?.map(v => `${v.scope}:${v.state}`),
      delivery: report.build.acceptance?.snapshot?.delivery?.state,
      worktrees: report.build.worktreeChecks?.map(c => ({ code: c.projectCode, harness: c.harness, test: c.independentTest?.exitCode, files: c.changedFiles })),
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
