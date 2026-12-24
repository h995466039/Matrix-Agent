// Real DSH 0.3.0-rc.3 verification for Matrix Agent V5 through the dsh-tui 0.20.2 launcher.
// Opt-in because it calls the installed dsh-tui launcher and consumes provider quota:
//   $env:RELAY_REAL_ENGINES = '1'
//   node tests/e2e/v5-real-dsh.mjs
//
// The test puts a transparent dsh-tui.cmd shim in front of the installed launcher so the
// exact argv of every probe/run is recorded (no prompts or credentials are logged), then
// asserts the product really invoked `dsh-tui dsh --profile headless ...`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { isolatedEnv, makeRepo, makeRoot, startRelay, stopRelay, waitFor } from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log('SKIP v5-real-dsh: set RELAY_REAL_ENGINES=1 to run real dsh-tui')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const reportDir = join(repoRoot, 'docs', 'v5-audit', 'real-dsh')
const fixtureRunner = join(here, 'fixtures', 'real-joint-runner.mjs')
mkdirSync(reportDir, { recursive: true })
for (const name of readdirSync(reportDir)) {
  if (/^v5-.*\.log$/.test(name) || name === 'dsh-tui-invocations.jsonl') {
    rmSync(join(reportDir, name), { force: true })
  }
}

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')
const pointMs = Number(process.env.RELAY_REAL_TIMEOUT_MS ?? 360_000)
const executionTimeoutMs = Number(process.env.RELAY_REAL_EXECUTION_TIMEOUT_MS ?? 12 * 60_000)

const CONTRACT_CONTENT =
  '订单创建契约 v1：ORDERS 的 createOrder 接收 { cartId, idempotencyKey }（均为必填字符串）；成功响应 { ok: true, orderId: "ORD-<cartId>", idempotencyKey, duplicate: boolean }，重复 idempotencyKey 返回同一 orderId 且 duplicate: true；PAY 的 src/client.js 必须发送这两个字段并读取这三个响应字段，不得写入文件。'

const ORDERS_INITIAL = `// Initial order helpers: they predate the idempotency contract.
export function validateOrder(order) {
  if (!order || typeof order !== 'object') return { ok: false, reason: 'invalid_order' }
  if (!order.cartId) return { ok: false, reason: 'missing_cart' }
  return { ok: true }
}

export function createOrder(order, existingByKey = new Map()) {
  const validation = validateOrder(order)
  if (!validation.ok) return validation
  const orderId = \`ORD-\${order.cartId}\`
  if (order.idempotencyKey && existingByKey.has(order.idempotencyKey)) {
    return { ok: true, duplicate: true, orderId: existingByKey.get(order.idempotencyKey) }
  }
  if (order.idempotencyKey) existingByKey.set(order.idempotencyKey, orderId)
  return { ok: true, duplicate: false, orderId }
}
`

const ORDERS_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrder, validateOrder } from '../src/orders.js'

test('validateOrder requires cartId and idempotencyKey', () => {
  assert.deepEqual(validateOrder({ cartId: 'cart-1' }), { ok: false, reason: 'missing_idempotency_key' })
  assert.deepEqual(validateOrder({ cartId: 'cart-1', idempotencyKey: 'key-1' }), { ok: true })
})

test('createOrder echoes idempotencyKey and returns ORD-cartId', () => {
  const created = createOrder({ cartId: 'cart-1', idempotencyKey: 'key-1' }, new Map())
  assert.deepEqual(created, { ok: true, duplicate: false, orderId: 'ORD-cart-1', idempotencyKey: 'key-1' })
})

test('createOrder reuses orderId for duplicate idempotencyKey', () => {
  const existing = new Map()
  const first = createOrder({ cartId: 'cart-1', idempotencyKey: 'key-1' }, existing)
  const second = createOrder({ cartId: 'cart-2', idempotencyKey: 'key-1' }, existing)
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(second.orderId, first.orderId)
  assert.equal(second.idempotencyKey, 'key-1')
})
`

const WEB_INITIAL = `export function buildCheckoutPayload(cartId, idempotencyKey) {
  return { cartId }
}

export function summarizeCheckoutResult(result) {
  return result && result.ok ? \`Order created: \${result.orderId}\` : 'Order failed'
}
`

const WEB_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCheckoutPayload, summarizeCheckoutResult } from '../src/checkout.js'

test('checkout payload includes cartId and idempotencyKey', () => {
  assert.deepEqual(buildCheckoutPayload('cart-7', 'key-7'), { cartId: 'cart-7', idempotencyKey: 'key-7' })
})

test('summarizeCheckoutResult reports duplicates clearly', () => {
  assert.equal(
    summarizeCheckoutResult({ ok: true, orderId: 'ORD-cart-7', idempotencyKey: 'key-7', duplicate: true }),
    'Order ORD-cart-7 already created for key key-7',
  )
  assert.equal(
    summarizeCheckoutResult({ ok: true, orderId: 'ORD-cart-7', idempotencyKey: 'key-7', duplicate: false }),
    'Order ORD-cart-7 created for key key-7',
  )
})
`

const PAY_CLIENT = `// Read-only consumer of the ORDERS order creation contract.
export function buildOrderRequest(cartId, idempotencyKey) {
  return { cartId, idempotencyKey }
}

export function parseOrderResponse(response) {
  if (!response || response.ok !== true) return { ok: false, reason: response?.reason ?? 'order_failed' }
  return {
    ok: true,
    orderId: response.orderId,
    idempotencyKey: response.idempotencyKey,
    duplicate: response.duplicate === true,
  }
}
`

const PAY_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOrderRequest, parseOrderResponse } from '../src/client.js'

test('buildOrderRequest sends required fields', () => {
  assert.deepEqual(buildOrderRequest('cart-9', 'key-9'), { cartId: 'cart-9', idempotencyKey: 'key-9' })
})

test('parseOrderResponse keeps idempotency metadata', () => {
  assert.deepEqual(
    parseOrderResponse({ ok: true, orderId: 'ORD-cart-9', idempotencyKey: 'key-9', duplicate: true }),
    { ok: true, orderId: 'ORD-cart-9', idempotencyKey: 'key-9', duplicate: true },
  )
})
`

const PACKAGE_JSON = (name) =>
  `${JSON.stringify({ name, private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`

function writeRepo(repo, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(repo, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

function findRealDshTuiLauncher() {
  const candidates = [
    process.env.RELAY_DSH_TUI_LAUNCHER,
    process.env.APPDATA
      ? join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'bin', 'dsh-tui.js')
      : '',
    join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'bin', 'dsh-tui.js'),
  ].filter(Boolean)
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    throw new Error('Unable to locate the installed dsh-tui launcher. Set RELAY_DSH_TUI_LAUNCHER to its bin/dsh-tui.js.')
  }
  return found
}

function createDshTuiTraceShim(root) {
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const realLauncher = findRealDshTuiLauncher()
  const traceFile = join(root, 'dsh-tui-invocations.jsonl')
  writeFileSync(traceFile, '', 'utf8')
  const shimScript = join(binDir, 'dsh-tui-shim.mjs')
  writeFileSync(
    shimScript,
    [
      "import { spawn } from 'node:child_process'",
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `const trace = ${JSON.stringify(traceFile)}`,
      "appendFileSync(trace, JSON.stringify({ args, cwd: process.cwd(), at: new Date().toISOString() }) + '\\n')",
      `const launcher = ${JSON.stringify(realLauncher)}`,
      "const child = spawn(process.execPath, [launcher, ...args], { stdio: 'inherit', env: process.env })",
      "child.once('error', (error) => { console.error(error.message); process.exit(1) })",
      "child.once('exit', (code, signal) => { process.exit(code ?? (signal ? 1 : 0)) })",
      '',
    ].join('\n'),
    'utf8',
  )
  const wrapper = join(binDir, process.platform === 'win32' ? 'dsh-tui.cmd' : 'dsh-tui')
  const contents =
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${shimScript}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${shimScript}" "$@"\n`
  writeFileSync(wrapper, contents, { mode: 0o755 })
  process.env.RELAY_DSH_COMMAND = wrapper
  return { wrapper, traceFile, realLauncher }
}

function argValue(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function describeView(view) {
  if (!view) return null
  return {
    state: view.conversation?.state,
    revision: view.conversation?.revision,
    coordinator: view.coordinator
      ? {
          id: view.coordinator.id,
          state: view.coordinator.state,
          phase: view.coordinator.phase,
          summary: view.coordinator.summary,
          error: view.coordinator.error,
          selected: view.coordinator.selected.map((item) => ({
            projectCode: item.projectCode,
            status: item.status,
            reason: item.reason,
            focus: item.focus,
            attemptId: item.attemptId,
            evidenceSeqs: item.evidenceSeqs,
            summary: String(item.summary ?? '').slice(0, 500),
          })),
          excluded: view.coordinator.excluded.map((item) => ({
            projectCode: item.projectCode,
            reason: item.reason,
          })),
          jobs: view.coordinator.jobs.map((job) => ({
            id: job.id,
            kind: job.kind,
            projectCode: job.projectCode,
            state: job.state,
            error: job.error,
            retryable: job.retryable,
          })),
        }
      : null,
    plan: view.plan
      ? {
          id: view.plan.id,
          state: view.plan.state,
          version: view.plan.version,
          authorized: view.plan.authorized,
          steps: (view.plan.steps ?? []).map((step) => ({
            id: step.id,
            projectCode: step.projectCode,
            access: step.access,
            state: step.state,
            acceptanceState: step.acceptanceState,
            acceptanceNote: step.acceptanceNote,
            dependsOn: step.dependsOn,
            attemptId: step.attemptId,
          })),
        }
      : null,
    activeAttemptIds: view.activeAttemptIds,
    attempts: (view.attempts ?? []).map((attempt) => ({
      id: attempt.id,
      outcome: attempt.outcome,
      harness: attempt.harness,
      protocol: attempt.protocol,
      turnMode: attempt.configSnapshot?.turnMode,
      stepId: attempt.configSnapshot?.stepId,
      contextMode: attempt.configSnapshot?.contextMode,
      readOnly: attempt.configSnapshot?.readOnly,
    })),
    delivery: view.currentDelivery
      ? {
          id: view.currentDelivery.id,
          revision: view.currentDelivery.revision,
          state: view.currentDelivery.state,
          digest: view.currentDelivery.digest,
        }
      : null,
    lastItems: (view.items ?? []).slice(-8).map((item) => ({
      kind: item.kind,
      sourceType: item.sourceType,
      body: String(item.body ?? '').slice(0, 800),
    })),
  }
}

const root = makeRoot('relay-v5-real-dsh')
const gitEnv = isolatedEnv(root)
const git = (repo, args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: gitEnv }).trim()
const sourceStatus = (repo) => git(repo, ['status', '--porcelain'])
const sourceHead = (repo) => git(repo, ['rev-parse', 'HEAD'])
const ordersRepo = makeRepo(root, 'orders')
const webRepo = makeRepo(root, 'web')
const payRepo = makeRepo(root, 'pay')
writeRepo(ordersRepo, {
  'package.json': PACKAGE_JSON('orders-service'),
  'src/orders.js': ORDERS_INITIAL,
  'test/orders.test.js': ORDERS_TEST,
  'README.md': '# ORDERS\n\nOrder creation service fixture for the V5 real dsh-tui verification.\n',
})
writeRepo(webRepo, {
  'package.json': PACKAGE_JSON('web-checkout'),
  'src/checkout.js': WEB_INITIAL,
  'test/checkout.test.js': WEB_TEST,
  'README.md': '# WEB\n\nCheckout UI fixture for the V5 real dsh-tui verification.\n',
})
writeRepo(payRepo, {
  'package.json': PACKAGE_JSON('pay-client'),
  'src/client.js': PAY_CLIENT,
  'test/client.test.js': PAY_TEST,
  'README.md': '# PAY\n\nRead-only contract consumer fixture for the V5 real dsh-tui verification.\n',
})
for (const repo of [ordersRepo, webRepo, payRepo]) {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'v5 real dsh fixture'])
}
const initialCommits = {
  ORDERS: sourceHead(ordersRepo),
  WEB: sourceHead(webRepo),
  PAY: sourceHead(payRepo),
}
const paidBefore = readFileSync(join(payRepo, 'src', 'client.js'), 'utf8')

const traceShim = createDshTuiTraceShim(root)
const runnerPath = join(root, 'real-joint-runner.mjs')
cpSync(fixtureRunner, runnerPath)
delete process.env.DSH_PERMISSION_MODE
writeFileSync(join(root, 'empty.gitconfig'), '', 'utf8')
process.env.GIT_CONFIG_GLOBAL = join(root, 'empty.gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'

const planDraft = {
  summary: 'ORDERS 与 WEB 完成幂等订单改造，PAY 只读核对跨仓契约',
  steps: [
    {
      key: 'orders-api',
      projectCode: 'ORDERS',
      access: 'write',
      dependsOn: [],
      title: '实现订单创建幂等契约',
      description:
        '在隔离工作树中修改 src/orders.js，满足 test/orders.test.js 的全部断言：validateOrder 缺少 cartId 或 idempotencyKey 时返回 { ok: false, reason: "missing_cart" } 或 { ok: false, reason: "missing_idempotency_key" }；createOrder 成功时返回 { ok: true, duplicate, orderId: `ORD-${cartId}`, idempotencyKey }，重复 idempotencyKey 复用同一 orderId 且 duplicate 为 true。修改完成后运行 npm test，确保 3 条测试全部通过。不要修改 test/orders.test.js。最后按提示词模板附上 v5-contract-delivery 报告，证据写明真实修改的文件与 npm test 结果。',
      acceptance: [
        'src/orders.js 满足 test/orders.test.js 全部断言',
        'npm test 真实通过（3 条测试）',
        '按模板提交 v5-contract-delivery 报告与真实证据',
      ],
    },
    {
      key: 'web-checkout',
      projectCode: 'WEB',
      access: 'write',
      dependsOn: [],
      title: '改造结算请求与结果摘要',
      description:
        '在隔离工作树中修改 src/checkout.js，满足 test/checkout.test.js 的全部断言：buildCheckoutPayload(cartId, idempotencyKey) 返回 { cartId, idempotencyKey }；summarizeCheckoutResult(result) 在 result.duplicate === true 时返回 `Order ${result.orderId} already created for key ${result.idempotencyKey}`，否则 result.ok 时返回 `Order ${result.orderId} created for key ${result.idempotencyKey}`，失败时返回 "Order failed"。修改完成后运行 npm test，确保 2 条测试全部通过。不要修改 test/checkout.test.js。',
      acceptance: [
        'src/checkout.js 满足 test/checkout.test.js 全部断言',
        'npm test 真实通过（2 条测试）',
      ],
    },
    {
      key: 'pay-verify',
      projectCode: 'PAY',
      access: 'read',
      dependsOn: ['orders-api'],
      title: '只读核对订单契约消费实现',
      description:
        '本步骤只读：只使用读取/搜索工具检查 PAY 仓库的 src/client.js 与 test/client.test.js，核对 buildOrderRequest 是否发送 cartId 与 idempotencyKey，parseOrderResponse 是否读取响应中的 orderId、idempotencyKey、duplicate。禁止修改、创建或提交任何文件，也不要运行会写入文件的命令。最后按提示词模板附上 v5-contract-verification 报告，证据写明实际读取的文件路径、行号与核对结论。',
      acceptance: [
        'src/client.js 与契约逐项一致',
        '只读核对证据包含实际文件路径与行号',
        '按模板提交 v5-contract-verification 报告',
      ],
    },
  ],
  contracts: [
    {
      topic: 'order-idempotency',
      providerProjectCode: 'ORDERS',
      consumerProjectCode: 'PAY',
      providerStepKey: 'orders-api',
      consumerStepKey: 'pay-verify',
      content: CONTRACT_CONTENT,
    },
  ],
}

const planMessage = [
  '本任务是 ORDERS、WEB、PAY 三仓联动任务，完成它必须同时核对三仓，不得遗漏或排除任何仓库。',
  '选仓时必须选中 ORDERS、WEB、PAY：由 ORDERS 实现订单幂等契约，由 WEB 改造结算请求与结果摘要，由 PAY 只读核对跨仓消费契约。',
  '请先逐仓只用只读工具调查：ORDERS 读取 src/orders.js、test/orders.test.js 与 package.json；WEB 读取 src/checkout.js、test/checkout.test.js 与 package.json；PAY 读取 src/client.js、test/client.test.js 与 package.json。不要修改任何文件。',
  '',
  '调查完成后，请综合三仓事实起草方案，在公开回复末尾**原样附加**下面这个 ```json v5-plan 代码块（步骤 key、projectCode、access、dependsOn 以及 contracts 的 content 必须一字不差，不要增删或改写字段）：',
  '',
  '```json v5-plan',
  JSON.stringify(planDraft, null, 2),
  '```',
  '',
  '只输出一个 v5-plan 代码块；不要修改任何文件，也不要运行会写入文件的命令。',
].join('\n')

let server = await startRelay({ root, fakeHarnesses: false, jointRunner: runnerPath })
const traceEntries = () =>
  existsSync(traceShim.traceFile)
    ? readFileSync(traceShim.traceFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
const runCalls = () => traceEntries().filter((entry) => entry.args[0] === 'dsh' && entry.args.includes('--json'))

async function request(method, path, body, headers = {}) {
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

const ask = async (method, path, body, what, headers = {}) => {
  const reply = await request(method, path, body, headers)
  if (!reply.ok) {
    throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body).slice(0, 1200)}`)
  }
  return reply.data
}

const performAction = (conversationId, payload, key = `real-dsh-action-${Date.now()}-${Math.random()}`) =>
  request('POST', `/conversations/${conversationId}/actions`, payload, { 'idempotency-key': key })

function queryDb(sql, ...params) {
  const db = new DatabaseSync(join(root, 'data', 'relay.db'), { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

const sourceState = () => ({
  ORDERS: { clean: sourceStatus(ordersRepo) === '', head: sourceHead(ordersRepo) },
  WEB: { clean: sourceStatus(webRepo) === '', head: sourceHead(webRepo) },
  PAY: { clean: sourceStatus(payRepo) === '', head: sourceHead(payRepo) },
})

const report = {
  startedAt: new Date().toISOString(),
  transport: 'dsh-tui',
  command: traceShim.wrapper,
  realLauncherPath: traceShim.realLauncher,
  permissionModeForWriteAttempts: 'workspace-write',
  permissionModeSource: 'product default (DSH_PERMISSION_MODE unset; see docs/DSH_RUNTIME.md)',
  launcherVersion: null,
  runtimeVersion: null,
  harness: null,
  probeEvidence: null,
  scenarios: {},
  attempts: [],
  trace: { totalInvocations: 0, runCalls: [] },
  sources: { initialCommits },
  worktrees: {},
  hostLogs: [],
  failures: [],
  passed: false,
}

try {
  // 1. Probe through dsh-tui: launcher version, runtime version, help flags.
  const harnesses = await ask('GET', '/harnesses?force=1', undefined, 'probe harnesses')
  const harness = harnesses.items.find((item) => item.harness === 'DSH')
  report.harness = harness
  report.launcherVersion = harness?.version?.split(' / ')[0] ?? null
  report.runtimeVersion = harness?.version?.split(' / ')[1]?.replace(/^DSH\s+/, '') ?? null
  assert.equal(harness?.probe?.state, 'ok', `real DSH probe must succeed: ${harness?.probe?.reason ?? ''}`)
  assert.equal(harness.protocol, 'dsh-headless-json')
  assert.match(harness.version, /^dsh-tui 0\.20\.2 \/ DSH 0\.3\.0-rc\.3/)
  assert.equal(harness.capabilities.enforcedReadOnly, 'supported')
  assert.equal(harness.capabilities.continueNativeSession, 'supported')
  assert.equal(harness.capabilities.nativeSteer, 'unsupported')
  const probeEvidence = JSON.parse(readFileSync(harness.probe.evidenceRef, 'utf8'))
  report.probeEvidence = {
    transport: probeEvidence.transport,
    launcherVersion: probeEvidence.launcherVersion,
    runtimeVersion: probeEvidence.runtimeVersion,
    protocol: probeEvidence.protocol,
    protocolVerified: probeEvidence.protocolVerified,
    checks: probeEvidence.checks,
  }
  assert.equal(probeEvidence.transport, 'dsh-tui')
  assert.match(probeEvidence.launcherVersion, /dsh-tui 0\.20\.2/)
  assert.equal(probeEvidence.runtimeVersion, '0.3.0-rc.3')
  assert.equal(probeEvidence.protocolVerified, true)
  report.scenarios.probe = {
    version: harness.version,
    protocol: harness.protocol,
    capabilities: harness.capabilities,
    evidence: report.probeEvidence,
  }
  console.log('REAL DSH probe PASS', harness.version)

  const orders = (
    await ask('POST', '/projects', { code: 'ORDERS', name: 'Orders', path: ordersRepo, allowedHarnesses: ['DSH'] }, 'register ORDERS')
  ).project
  const web = (
    await ask('POST', '/projects', { code: 'WEB', name: 'Web', path: webRepo, allowedHarnesses: ['DSH'] }, 'register WEB')
  ).project
  const pay = (
    await ask('POST', '/projects', { code: 'PAY', name: 'Pay', path: payRepo, allowedHarnesses: ['DSH'] }, 'register PAY')
  ).project

  // 2. A01: real read-only investigation in an isolated worktree.
  const a01Created = await ask(
    'POST',
    '/conversations',
    {
      projectId: orders.id,
      title: '真实 DSH 只读调查',
      input: {
        clientId: 'real-dsh-a01',
        body: '请只读调查 src/orders.js 与 test/orders.test.js：当前 validateOrder 与 createOrder 相对于测试期望还缺少哪些行为？请给出准确文件路径与行号，不要修改任何文件。',
        requestedAction: 'investigate',
      },
    },
    'create A01 conversation',
    { 'idempotency-key': `real-dsh-a01-${Date.now()}` },
  )
  const a01ConversationId = a01Created.conversation.id
  const t0 = Date.now()
  const a01View = await waitFor(
    async () => {
      const view = await ask('GET', `/conversations/${a01ConversationId}`, undefined, 'poll A01')
      return view.attempts.length >= 1 && view.activeAttemptIds.length === 0 ? view : null
    },
    'A01 read-only attempt settled',
    pointMs,
    1000,
  )
  const a01Attempt = a01View.attempts[0]
  assert.equal(a01Attempt.outcome, 'completed', `A01 outcome ${a01Attempt.outcome}: ${JSON.stringify(describeView(a01View))}`)
  assert.equal(a01Attempt.harness, 'DSH')
  assert.equal(a01Attempt.protocol, 'dsh-headless-json')
  assert.match(a01Attempt.engineVersion, /^dsh-tui 0\.20\.2 \/ DSH 0\.3\.0-rc\.3/)
  assert.equal(a01Attempt.configSnapshot.readOnly, true)
  const a01Reply = a01View.items.filter((item) => item.sourceType === 'attempt_reply' && item.sourceId === a01Attempt.id).at(-1)
  assert.ok(a01Reply?.body?.includes('orders.js'), 'A01 reply cites orders.js')
  assert.ok(a01View.items.some((item) => item.kind === 'activity' && item.payload?.attemptId === a01Attempt.id), 'A01 has real DSH tool activity')
  assert.equal(sourceStatus(ordersRepo), '', 'ORDERS source repo stays clean after A01')
  const a01Binding = a01View.bindings.find((binding) => binding.id === a01Attempt.bindingId)
  assert.equal(a01Binding?.harness, 'DSH')
  assert.match(a01Binding?.nativeSessionId ?? '', /^session-/)
  const firstRunCall = runCalls()[0]
  assert.ok(firstRunCall, 'A01 produced a dsh-tui passthrough invocation')
  assert.equal(firstRunCall.args[0], 'dsh', 'dsh-tui receives the dsh subcommand')
  assert.deepEqual(firstRunCall.args.slice(1, 3), ['--profile', 'headless'])
  assert.equal(argValue(firstRunCall.args, '--permission-mode'), 'read-only')
  assert.equal(argValue(firstRunCall.args, '--approval-policy'), 'never')
  assert.equal(firstRunCall.args.includes('--session-id'), false)
  assert.deepEqual(firstRunCall.args.slice(-2), ['--json', '-'])
  report.scenarios.A01 = {
    conversationId: a01ConversationId,
    elapsedMs: Date.now() - t0,
    attemptId: a01Attempt.id,
    outcome: a01Attempt.outcome,
    bindingId: a01Attempt.bindingId,
    nativeSessionId: a01Binding.nativeSessionId,
    worktree: a01Attempt.worktree,
    activities: a01View.items
      .filter((item) => item.kind === 'activity' && item.payload?.attemptId === a01Attempt.id)
      .map((item) => item.body),
    replyExcerpt: a01Reply.body.slice(0, 1400),
    invocationArgs: firstRunCall.args,
  }
  console.log('REAL DSH A01 PASS', report.scenarios.A01.elapsedMs, 'ms', a01Attempt.id)

  // 3. A02: follow-up continues the same binding and real native DSH session.
  const t1 = Date.now()
  await ask(
    'POST',
    `/conversations/${a01ConversationId}/inputs`,
    {
      clientId: 'real-dsh-a02',
      body: '继续上一问：基于你刚读到的 src/orders.js，validateOrder 目前是否校验 idempotencyKey？请只回答这一点并引用具体文件与行号，不要修改任何文件。',
      requestedAction: 'investigate',
    },
    'A02 follow-up',
    { 'idempotency-key': `real-dsh-a02-${Date.now()}` },
  )
  const a02View = await waitFor(
    async () => {
      const view = await ask('GET', `/conversations/${a01ConversationId}`, undefined, 'poll A02')
      return view.attempts.length === 2 && view.activeAttemptIds.length === 0 && view.attempts.every((attempt) => attempt.outcome !== 'pending')
        ? view
        : null
    },
    'A02 native follow-up settled',
    pointMs,
    1000,
  )
  const a02Attempt = a02View.attempts.find((attempt) => attempt.id !== a01Attempt.id)
  assert.ok(a02Attempt)
  assert.equal(a02Attempt.outcome, 'completed')
  assert.equal(a02Attempt.harness, 'DSH')
  assert.equal(a02Attempt.bindingId, a01Attempt.bindingId)
  assert.equal(a02Attempt.configSnapshot.contextMode, 'native', 'follow-up reuses the native DSH session binding')
  assert.equal(a02Attempt.configSnapshot.readOnly, true)
  const a02Reply = a02View.items.filter((item) => item.sourceType === 'attempt_reply' && item.sourceId === a02Attempt.id).at(-1)
  assert.match(a02Reply?.body ?? '', /idempotencyKey/i)
  assert.ok(/orders\.js|validateOrder|行/.test(a02Reply?.body ?? ''), 'A02 reply cites the file or lines')
  const callsAfterA02 = runCalls()
  assert.equal(callsAfterA02.length, 2)
  const secondRunCall = callsAfterA02[1]
  assert.equal(secondRunCall.args[0], 'dsh')
  assert.equal(argValue(secondRunCall.args, '--permission-mode'), 'read-only')
  assert.equal(argValue(secondRunCall.args, '--approval-policy'), 'never')
  assert.equal(argValue(secondRunCall.args, '--session-id'), a01Binding.nativeSessionId)
  assert.equal(secondRunCall.args.includes('--permission-mode'), true)
  assert.equal(sourceStatus(ordersRepo), '', 'ORDERS source repo stays clean after A02')
  report.scenarios.A02 = {
    elapsedMs: Date.now() - t1,
    attemptId: a02Attempt.id,
    bindingId: a02Attempt.bindingId,
    contextMode: a02Attempt.configSnapshot.contextMode,
    nativeSessionId: argValue(secondRunCall.args, '--session-id'),
    invocationArgs: secondRunCall.args,
    replyExcerpt: a02Reply.body.slice(0, 1400),
  }
  console.log('REAL DSH A02 PASS', report.scenarios.A02.elapsedMs, 'ms native session', report.scenarios.A02.nativeSessionId)

  // 4. Team conversation: read-only plan, then explicit authorization before any writes.
  const t2 = Date.now()
  const teamCreated = await ask(
    'POST',
    '/conversations',
    {
      projectIds: [orders.id, web.id, pay.id],
      title: '真实 DSH 三仓授权写入与签收',
      input: {
        clientId: 'real-dsh-team-plan',
        body: planMessage,
        requestedAction: 'plan',
      },
    },
    'create team conversation',
    { 'idempotency-key': `real-dsh-team-${Date.now()}` },
  )
  const teamId = teamCreated.conversation.id
  let planView
  try {
    planView = await waitFor(
      async () => {
        const view = await ask('GET', `/conversations/${teamId}`, undefined, 'poll team plan')
        const rejected = view.items.find((item) => item.sourceType === 'plan_rejected')
        if (rejected) throw new Error(`DSH plan rejected: ${rejected.body}`)
        return view.coordinator?.phase === 'awaiting_authorization' &&
          view.plan?.state === 'proposed' &&
          view.activeAttemptIds.length === 0
          ? view
          : null
      },
      'real DSH three-repo coordinator plan proposed',
      pointMs,
      1200,
    )
  } catch (error) {
    const diagnostic = await ask('GET', `/conversations/${teamId}`, undefined, 'plan diagnostics').catch(() => null)
    report.scenarios.teamPlanFailure = describeView(diagnostic)
    throw error
  }
  const plan = planView.plan
  assert.equal(plan.authorized, false)
  assert.ok(planView.coordinator, 'auto coordinator projection exists')
  assert.equal(planView.coordinator.phase, 'awaiting_authorization')
  assert.deepEqual(
    planView.coordinator.selected.map((item) => item.projectCode).sort(),
    ['ORDERS', 'PAY', 'WEB'],
    'coordinator selected all three repositories required by the goal',
  )
  assert.equal(planView.coordinator.excluded.length, 0)
  for (const item of planView.coordinator.selected) {
    assert.equal(item.status, 'completed')
    assert.ok(item.reason.length > 0, `${item.projectCode} has an inclusion reason`)
    assert.ok(item.focus.length > 0, `${item.projectCode} has an investigation focus`)
    assert.ok(item.attemptId, `${item.projectCode} has a completed read-only investigation attempt`)
    assert.ok(item.summary.length > 0, `${item.projectCode} investigation has a public summary`)
    assert.ok(item.evidenceSeqs.length > 0, `${item.projectCode} investigation has evidence refs`)
  }
  assert.equal(
    planView.coordinator.jobs.some((job) => job.kind === 'route' && job.state === 'completed'),
    true,
    'coordinator route job completed',
  )
  assert.equal(
    planView.coordinator.jobs.filter((job) => job.kind === 'investigate' && job.state === 'completed').length,
    3,
    'one completed investigation job per selected repository',
  )
  assert.equal(
    planView.coordinator.jobs.some((job) => job.kind === 'plan' && job.state === 'completed'),
    true,
    'coordinator plan drafting job completed',
  )
  const planningAttempts = planView.attempts.filter((attempt) => attempt.configSnapshot?.turnMode !== 'execute')
  const investigateAttempts = planningAttempts.filter(
    (attempt) => attempt.configSnapshot?.turnMode === 'investigate',
  )
  const planAttempts = planningAttempts.filter((attempt) => attempt.configSnapshot?.turnMode === 'plan')
  assert.equal(investigateAttempts.length, 3, 'three per-repository read-only investigation attempts')
  assert.equal(planAttempts.length, 1, 'one read-only plan drafting attempt')
  assert.equal(
    investigateAttempts.every((attempt) => attempt.configSnapshot?.readOnly === true),
    true,
    'all repository investigations are read-only',
  )
  assert.equal(planAttempts[0].configSnapshot.readOnly, true, 'plan drafting is read-only')
  assert.equal(plan.steps.length, 3, `unexpected DSH plan: ${JSON.stringify(plan.steps)}`)
  const ordersStep = plan.steps.find((step) => step.projectCode === 'ORDERS')
  const webStep = plan.steps.find((step) => step.projectCode === 'WEB')
  const payStep = plan.steps.find((step) => step.projectCode === 'PAY')
  assert.ok(ordersStep && webStep && payStep)
  assert.equal(ordersStep.access, 'write')
  assert.deepEqual(ordersStep.dependsOn, [])
  assert.equal(webStep.access, 'write')
  assert.deepEqual(webStep.dependsOn, [])
  assert.equal(payStep.access, 'read')
  assert.deepEqual(payStep.dependsOn, [ordersStep.id], 'PAY read-only verification depends on ORDERS delivery')

  const planItem = planView.items.find((item) => item.kind === 'plan' && item.sourceId === plan.id)
  assert.ok(planItem, 'plan item exists in the timeline')
  const journalContract = planItem.payload.contracts?.find((contract) => contract.topic === 'order-idempotency')
  assert.ok(journalContract, 'plan item freezes the order-idempotency contract')
  assert.equal(journalContract.providerCode, 'ORDERS')
  assert.equal(journalContract.consumerCode, 'PAY')
  assert.equal(journalContract.providerStepId, ordersStep.id)
  assert.equal(journalContract.consumerStepId, payStep.id)
  assert.equal(journalContract.content, CONTRACT_CONTENT)
  assert.equal(journalContract.checksum, sha256Hex(CONTRACT_CONTENT))
  assert.equal(journalContract.version, 1)

  const interfaceRowsBefore = queryDb(
    'SELECT id, state, version, contract_checksum, contract_content, provider_step_id, consumer_step_id, delivered_attempt_id, verified_attempt_id FROM mission_interfaces WHERE plan_id = ?',
    plan.id,
  )
  assert.equal(interfaceRowsBefore.length, 1)
  const contractRow = interfaceRowsBefore[0]
  assert.equal(contractRow.state, 'proposed')
  assert.equal(Number(contractRow.version), 1)
  assert.equal(contractRow.contract_content, CONTRACT_CONTENT)
  assert.equal(contractRow.contract_checksum, sha256Hex(CONTRACT_CONTENT))
  assert.equal(contractRow.provider_step_id, ordersStep.id)
  assert.equal(contractRow.consumer_step_id, payStep.id)
  assert.equal(contractRow.delivered_attempt_id, null)
  assert.equal(contractRow.verified_attempt_id, null)

  const stateBeforeAuth = sourceState()
  assert.equal(stateBeforeAuth.ORDERS.clean, true, 'ORDERS source repo clean before authorization')
  assert.equal(stateBeforeAuth.WEB.clean, true, 'WEB source repo clean before authorization')
  assert.equal(stateBeforeAuth.PAY.clean, true, 'PAY source repo clean before authorization')
  assert.equal(
    planView.attempts.filter((attempt) => attempt.configSnapshot?.turnMode === 'execute').length,
    0,
    'no write attempt exists before authorization',
  )
  const callsBeforeAuth = runCalls()
  assert.equal(
    callsBeforeAuth.length,
    2 + 1 + investigateAttempts.length + planAttempts.length,
    'A01, A02, coordinator route, three investigations and plan drafting each made one real dsh-tui run call',
  )
  assert.equal(callsBeforeAuth.every((entry) => argValue(entry.args, '--permission-mode') === 'read-only'), true)
  assert.equal(callsBeforeAuth.every((entry) => argValue(entry.args, '--approval-policy') === 'never'), true)
  report.scenarios.teamPlan = {
    conversationId: teamId,
    elapsedMs: Date.now() - t2,
    planId: plan.id,
    version: plan.version,
    digest: plan.digest,
    summary: plan.summary,
    steps: plan.steps.map((step) => ({
      id: step.id,
      projectCode: step.projectCode,
      access: step.access,
      title: step.title,
      dependsOn: step.dependsOn,
    })),
    contract: {
      id: contractRow.id,
      topic: journalContract.topic,
      version: journalContract.version,
      checksum: journalContract.checksum,
      providerCode: journalContract.providerCode,
      consumerCode: journalContract.consumerCode,
      stateBeforeAuthorization: contractRow.state,
    },
    sourceCleanBeforeAuthorization: stateBeforeAuth,
    executeAttemptsBeforeAuthorization: 0,
    selectedRepositories: planView.coordinator.selected.map((item) => ({
      projectCode: item.projectCode,
      reason: item.reason,
      focus: item.focus,
      attemptId: item.attemptId,
      evidenceSeqs: item.evidenceSeqs,
    })),
    excludedRepositories: planView.coordinator.excluded,
    planReplyExcerpt: String(
      planView.items.filter((item) => item.sourceType === 'attempt_reply').at(-1)?.body ?? '',
    ).slice(0, 1200),
    invocationArgs: callsBeforeAuth.at(-1).args,
  }
  report.sources.beforeAuthorization = stateBeforeAuth
  console.log(
    'REAL DSH auto-coordinated plan PASS',
    plan.id,
    'selected',
    planView.coordinator.selected.map((item) => item.projectCode).join(','),
    'steps',
    plan.steps.length,
    'contract',
    journalContract.checksum.slice(0, 12),
  )

  // 5. Authorization binds the exact plan digest; stale digests are rejected.
  const staleAuth = await performAction(
    teamId,
    { action: 'authorize', digest: '0'.repeat(64), planId: plan.id, planVersion: plan.version },
    `real-dsh-stale-auth-${Date.now()}`,
  )
  assert.equal(staleAuth.status, 409, JSON.stringify(staleAuth.body))
  assert.equal(staleAuth.body?.error?.code, 'VERSION_CONFLICT')
  const authReply = await performAction(
    teamId,
    {
      action: 'authorize',
      digest: plan.digest,
      planId: plan.id,
      planVersion: plan.version,
      expectedConversationRevision: planView.conversation.revision,
    },
    `real-dsh-auth-${Date.now()}`,
  )
  assert.equal(authReply.status, 200, JSON.stringify(authReply.body))
  const authorization = authReply.data.authorization
  assert.equal(authReply.data.plan.authorized, true)
  assert.equal(authorization.digest, plan.digest)
  assert.equal(authReply.data.conversation.state, 'active')
  report.scenarios.authorization = {
    authorizationId: authorization.id,
    planId: authorization.planId,
    planVersion: authorization.planVersion,
    digest: authorization.digest,
    staleDigestStatus: staleAuth.status,
    staleDigestCode: staleAuth.body?.error?.code,
  }
  console.log('REAL DSH authorization PASS', authorization.id)

  // 6. Real authorized writes (ORDERS + WEB) and read-only contract verification (PAY).
  const t3 = Date.now()
  let ready
  try {
    ready = await waitFor(
      async () => {
        const view = await ask('GET', `/conversations/${teamId}`, undefined, 'poll three-repo execution')
        return view.currentDelivery?.state === 'pending' &&
          view.currentDelivery?.revision === 1 &&
          view.plan?.state === 'implemented' &&
          view.activeAttemptIds.length === 0
          ? view
          : null
      },
      'real DSH authorized execution and pending delivery',
      executionTimeoutMs,
      1500,
    )
  } catch (error) {
    const diagnostic = await ask('GET', `/conversations/${teamId}`, undefined, 'execution diagnostics').catch(() => null)
    report.scenarios.executionFailure = describeView(diagnostic)
    throw error
  }

  const teamAttempts = ready.attempts
  report.scenarios.executionView = describeView(ready)
  assert.ok(teamAttempts.every((attempt) => attempt.harness === 'DSH'), 'all attempts used DSH')
  assert.ok(teamAttempts.every((attempt) => attempt.outcome === 'completed'), 'all DSH attempts completed')
  assert.ok(teamAttempts.every((attempt) => attempt.protocol === 'dsh-headless-json'))
  const executeAttempts = teamAttempts.filter((attempt) => attempt.configSnapshot?.turnMode === 'execute')
  assert.equal(executeAttempts.length, 3, 'one execute attempt per authorized step')
  const ordersExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === ordersStep.id)
  const webExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === webStep.id)
  const payExecute = executeAttempts.find((attempt) => attempt.configSnapshot.stepId === payStep.id)
  assert.ok(ordersExecute && webExecute && payExecute)
  assert.equal(ordersExecute.configSnapshot.readOnly, false)
  assert.equal(webExecute.configSnapshot.readOnly, false)
  assert.equal(payExecute.configSnapshot.readOnly, true)
  assert.ok(ordersExecute.headCommit, 'ORDERS write attempt committed a real checkpoint')
  assert.ok(webExecute.headCommit, 'WEB write attempt committed a real checkpoint')
  assert.notEqual(ordersExecute.headCommit, ordersExecute.baseCommit, 'ORDERS head moved past base')
  assert.notEqual(webExecute.headCommit, webExecute.baseCommit, 'WEB head moved past base')
  assert.equal(payExecute.headCommit, null, 'PAY read-only attempt created no commit')
  assert.equal(payExecute.baseCommit, initialCommits.PAY, 'PAY read-only attempt stayed on the source baseline')

  const allCalls = runCalls()
  const writeCalls = allCalls.filter((entry) => argValue(entry.args, '--permission-mode') !== 'read-only')
  const readOnlyCalls = allCalls.filter((entry) => argValue(entry.args, '--permission-mode') === 'read-only')
  assert.equal(allCalls.length, writeCalls.length + readOnlyCalls.length)
  assert.equal(
    allCalls.length,
    2 + 1 + investigateAttempts.length + planAttempts.length + executeAttempts.length,
    'A01, A02, coordinator work, and authorized execution each produced one or more real dsh-tui run calls',
  )
  assert.equal(writeCalls.length, 2, 'ORDERS and WEB writes ran with an explicit writable permission preset')
  assert.equal(
    readOnlyCalls.length,
    2 + 1 + investigateAttempts.length + planAttempts.length + 1,
    'A01, A02, coordinator work and PAY verification ran with read-only mode',
  )
  assert.equal(process.env.DSH_PERMISSION_MODE, undefined, 'real DSH test did not inject a write permission override')
  assert.equal(
    writeCalls.every(
      (entry) =>
        argValue(entry.args, '--permission-mode') === 'workspace-write' &&
        argValue(entry.args, '--approval-policy') === 'never',
    ),
    true,
    'authorized writes default to workspace-write and use approval-policy never',
  )
  assert.equal(
    readOnlyCalls.every((entry) => argValue(entry.args, '--permission-mode') === 'read-only' && argValue(entry.args, '--approval-policy') === 'never'),
    true,
  )
  assert.equal(
    allCalls.every((entry) => entry.args[0] === 'dsh' && entry.args.includes('--profile') && entry.args.includes('headless')),
    true,
    'every run used the dsh-tui dsh headless passthrough',
  )

  const worktreeStatus = {}
  for (const [label, attempt, expectedFile] of [
    ['ORDERS', ordersExecute, 'src/orders.js'],
    ['WEB', webExecute, 'src/checkout.js'],
  ]) {
    assert.ok(existsSync(join(attempt.worktree, '.git')), `${label} worktree exists`)
    const wtHead = git(attempt.worktree, ['rev-parse', 'HEAD'])
    assert.equal(wtHead, attempt.headCommit, `${label} worktree HEAD equals attempt headCommit`)
    assert.equal(git(attempt.worktree, ['status', '--porcelain']), '', `${label} worktree committed clean`)
    const changed = git(attempt.worktree, ['diff', '--name-only', attempt.baseCommit, attempt.headCommit]).split(/\r?\n/).filter(Boolean)
    assert.ok(changed.includes(expectedFile), `${label} commit contains ${expectedFile}: ${changed.join(', ')}`)
    worktreeStatus[label] = {
      worktree: attempt.worktree,
      baseCommit: attempt.baseCommit,
      headCommit: attempt.headCommit,
      changedFiles: changed,
    }
  }
  assert.ok(existsSync(join(payExecute.worktree, '.git')), 'PAY read-only worktree exists')
  assert.equal(git(payExecute.worktree, ['rev-parse', 'HEAD']), initialCommits.PAY, 'PAY worktree unchanged')
  assert.equal(git(payExecute.worktree, ['status', '--porcelain']), '', 'PAY worktree clean')
  worktreeStatus.PAY = {
    worktree: payExecute.worktree,
    headCommit: initialCommits.PAY,
    changedFiles: [],
  }

  const delivery = ready.currentDelivery
  assert.equal(delivery.revision, 1)
  assert.equal(ready.deliveries.length, 1)
  assert.match(delivery.digest, /^[a-f0-9]{64}$/)
  assert.ok(delivery.reportSeq > 0)
  assert.ok(delivery.actionId)
  assert.equal(delivery.evidence.steps.length, 3)
  const evidenceByCode = Object.fromEntries(delivery.evidence.steps.map((step) => [step.projectCode, step]))
  assert.equal(evidenceByCode.ORDERS.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.WEB.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.PAY.acceptanceState, 'accepted')
  assert.equal(evidenceByCode.ORDERS.attemptId, ordersExecute.id)
  assert.equal(evidenceByCode.WEB.attemptId, webExecute.id)
  assert.equal(evidenceByCode.PAY.attemptId, payExecute.id)
  assert.equal(evidenceByCode.ORDERS.commit, ordersExecute.headCommit)
  assert.equal(evidenceByCode.WEB.commit, webExecute.headCommit)
  assert.equal(evidenceByCode.PAY.access, 'read')
  assert.equal(evidenceByCode.PAY.commit, null)
  assert.ok(evidenceByCode.ORDERS.files.some((file) => file.path === 'src/orders.js'), 'ORDERS diff evidence includes src/orders.js')
  assert.ok(evidenceByCode.WEB.files.some((file) => file.path === 'src/checkout.js'), 'WEB diff evidence includes src/checkout.js')
  assert.ok(evidenceByCode.ORDERS.tests.length >= 1, 'ORDERS recorded real test evidence from npm test')
  assert.equal(evidenceByCode.ORDERS.tests.at(-1).failed, 0)
  assert.equal(evidenceByCode.ORDERS.tests.at(-1).passed, 3)
  assert.ok(evidenceByCode.WEB.tests.length >= 1, 'WEB recorded real test evidence from npm test')
  assert.equal(evidenceByCode.WEB.tests.at(-1).failed, 0)
  assert.equal(evidenceByCode.WEB.tests.at(-1).passed, 2)
  assert.equal(delivery.evidence.verification.failed, 0, JSON.stringify(delivery.evidence.verification.checks))
  assert.equal(delivery.evidence.contracts.length, 1)
  const deliveryContract = delivery.evidence.contracts[0]
  assert.equal(deliveryContract.state, 'verified')
  assert.equal(deliveryContract.version, 1)
  assert.equal(deliveryContract.checksum, sha256Hex(CONTRACT_CONTENT))
  assert.equal(deliveryContract.providerStepId, ordersStep.id)
  assert.equal(deliveryContract.consumerStepId, payStep.id)
  assert.equal(deliveryContract.deliveredAttemptId, ordersExecute.id)
  assert.equal(deliveryContract.verifiedAttemptId, payExecute.id)
  assert.match(deliveryContract.deliveryEvidence, /orders\.js|npm test/i)

  const interfaceRowsAfter = queryDb(
    'SELECT id, state, version, delivered_attempt_id, delivered_at, delivery_evidence, verified_attempt_id, verified_at FROM mission_interfaces WHERE plan_id = ?',
    plan.id,
  )
  const verifiedRow = interfaceRowsAfter[0]
  assert.equal(verifiedRow.state, 'verified')
  assert.equal(verifiedRow.delivered_attempt_id, ordersExecute.id)
  assert.equal(verifiedRow.verified_attempt_id, payExecute.id)
  assert.ok(verifiedRow.delivered_at && verifiedRow.verified_at)
  assert.ok(verifiedRow.delivery_evidence.trim().length > 0)

  const beforeAuthState = report.sources.beforeAuthorization
  const afterAcceptPreview = sourceState()
  assert.equal(afterAcceptPreview.ORDERS.head, beforeAuthState.ORDERS.head, 'ORDERS source repo HEAD unchanged')
  assert.equal(afterAcceptPreview.WEB.head, beforeAuthState.WEB.head, 'WEB source repo HEAD unchanged')
  assert.equal(afterAcceptPreview.PAY.head, beforeAuthState.PAY.head, 'PAY source repo HEAD unchanged')
  assert.equal(afterAcceptPreview.ORDERS.clean && afterAcceptPreview.WEB.clean && afterAcceptPreview.PAY.clean, true)
  assert.equal(readFileSync(join(payRepo, 'src', 'client.js'), 'utf8'), paidBefore, 'PAY source file unchanged')

  report.scenarios.execution = {
    elapsedMs: Date.now() - t3,
    attempts: executeAttempts.map((attempt) => {
      const projectCode =
        attempt.configSnapshot.stepId === ordersStep.id
          ? 'ORDERS'
          : attempt.configSnapshot.stepId === webStep.id
            ? 'WEB'
            : 'PAY'
      return {
        id: attempt.id,
        stepId: attempt.configSnapshot.stepId,
        projectCode,
        contextMode: attempt.configSnapshot.contextMode,
        readOnly: attempt.configSnapshot.readOnly,
        bindingId: attempt.bindingId,
        baseCommit: attempt.baseCommit,
        headCommit: attempt.headCommit,
        worktree: attempt.worktree,
        outcome: attempt.outcome,
      }
    }),
    steps: delivery.evidence.steps.map((step) => ({
      projectCode: step.projectCode,
      access: step.access,
      title: step.title,
      acceptanceState: step.acceptanceState,
      acceptanceNote: step.acceptanceNote,
      attemptId: step.attemptId,
      commit: step.commit,
      files: step.files,
      tests: step.tests.map((test) => ({ passed: test.passed, failed: test.failed, total: test.total })),
    })),
    contract: {
      state: verifiedRow.state,
      deliveredAttemptId: verifiedRow.delivered_attempt_id,
      verifiedAttemptId: verifiedRow.verified_attempt_id,
      deliveryEvidence: verifiedRow.delivery_evidence.slice(0, 1200),
    },
    verification: delivery.evidence.verification,
    writeInvocations: writeCalls.map((entry) => entry.args),
    readOnlyInvocations: readOnlyCalls.length,
    worktrees: worktreeStatus,
    sourceReposAfterExecution: afterAcceptPreview,
  }
  report.worktrees = worktreeStatus
  console.log(
    'REAL DSH three-repo execution PASS',
    report.scenarios.execution.elapsedMs,
    'ms',
    'ORDERS',
    ordersExecute.headCommit.slice(0, 8),
    'WEB',
    webExecute.headCommit.slice(0, 8),
    'contract',
    verifiedRow.state,
  )

  // 7. Real joint test against committed snapshots, then immutable acceptance.
  assert.equal(ready.jointTest?.required, true)
  assert.deepEqual(ready.jointTest.projects.map((project) => project.code), ['ORDERS', 'WEB'])
  assert.equal(ready.jointTest.state, 'not_run')
  assert.equal(ready.jointTest.canRun, true)
  assert.deepEqual(ready.jointTest.blockers, [])
  const blockedAccept = await performAction(
    teamId,
    {
      action: 'accept_delivery',
      deliveryRevisionId: delivery.id,
      digest: delivery.digest,
      actionId: delivery.actionId,
      reportSeq: delivery.reportSeq,
      expectedConversationRevision: ready.conversation.revision,
    },
    `real-dsh-blocked-accept-${Date.now()}`,
  )
  assert.equal(blockedAccept.status, 409, JSON.stringify(blockedAccept.body))
  assert.equal(blockedAccept.body?.error?.code, 'ACTION_NOT_READY')
  assert.ok(blockedAccept.body?.error?.details?.blockers?.some((item) => /联调/.test(item)))

  const jointStart = Date.now()
  const jointReply = await performAction(
    teamId,
    { action: 'run_joint_test', deliveryRevisionId: delivery.id, digest: delivery.digest },
    `real-dsh-joint-${Date.now()}`,
  )
  assert.equal(jointReply.status, 200, JSON.stringify(jointReply.body))
  const jointAttemptId = jointReply.data.attempt.id
  const jointView = await waitFor(
    async () => {
      const view = await ask('GET', `/conversations/${teamId}`, undefined, 'poll joint test')
      return view.jointTest?.latest?.id === jointAttemptId && view.jointTest.latest.state !== 'queued' && view.jointTest.latest.state !== 'running'
        ? view
        : null
    },
    'real joint test attempt settled',
    180_000,
    750,
  )
  const jointLatest = jointView.jointTest.latest
  assert.equal(jointLatest.state, 'passed', JSON.stringify(jointLatest))
  assert.equal(jointLatest.result.state, 'passed')
  assert.ok(jointLatest.result.checks.length >= 6, 'joint runner executed commit, source, test and cross-repo checks')
  assert.ok(jointLatest.result.checks.every((check) => check.passed))
  assert.match(jointLatest.resultDigest, /^[a-f0-9]{64}$/)
  assert.equal(jointView.jointTest.history.length, 1)
  assert.deepEqual(jointView.deliveryGate.blockers, [])
  report.scenarios.jointTest = {
    elapsedMs: Date.now() - jointStart,
    attemptId: jointAttemptId,
    state: jointLatest.state,
    revision: jointLatest.revision,
    manifestDigest: jointLatest.manifestDigest,
    runnerDigest: jointLatest.runnerDigest,
    resultDigest: jointLatest.resultDigest,
    projects: jointView.jointTest.projects,
    checks: jointLatest.result.checks,
  }
  console.log('REAL DSH joint test PASS', jointAttemptId, jointLatest.result.checks.length, 'checks')

  const acceptBase = {
    action: 'accept_delivery',
    deliveryRevisionId: delivery.id,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
  }
  for (const [label, patch] of [
    ['digest', { digest: 'f'.repeat(64) }],
    ['actionId', { actionId: 'DLACT-stale-dsh' }],
    ['reportSeq', { reportSeq: delivery.reportSeq + 1 }],
    ['conversationRevision', { expectedConversationRevision: 0 }],
  ]) {
    const conflict = await performAction(
      teamId,
      { ...acceptBase, ...patch },
      `real-dsh-conflict-${label}-${Date.now()}`,
    )
    assert.equal(conflict.status, 409, `${label}: ${JSON.stringify(conflict.body)}`)
    assert.equal(conflict.body?.error?.code, 'VERSION_CONFLICT', label)
  }
  assert.equal((await ask('GET', `/conversations/${teamId}`, undefined, 'pending after conflicts')).currentDelivery.state, 'pending')

  const acceptedReply = await performAction(
    teamId,
    {
      ...acceptBase,
      expectedConversationRevision: jointView.conversation.revision,
      reason: '真实 DSH 三仓写入、契约核对与联调证据齐全，签收',
    },
    `real-dsh-accept-${Date.now()}`,
  )
  assert.equal(acceptedReply.status, 200, JSON.stringify(acceptedReply.body))
  const acceptedData = acceptedReply.data
  const acceptedDelivery = acceptedData.delivery
  assert.equal(acceptedDelivery.state, 'accepted')
  assert.ok(acceptedDelivery.acceptedAt)
  assert.equal(acceptedData.decision.action, 'accepted')
  assert.equal(acceptedData.conversationView.currentDelivery.state, 'accepted')
  assert.equal(acceptedDelivery.evidence.joint.state, 'passed')
  assert.equal(acceptedDelivery.evidence.joint.attemptId, jointAttemptId)
  assert.equal(acceptedDelivery.evidence.joint.resultDigest, jointLatest.resultDigest)
  assert.equal(acceptedDelivery.evidence.contracts[0].state, 'verified')
  assert.ok(
    acceptedData.conversationView.deliveryDecisions.some(
      (decision) => decision.action === 'accepted' && decision.revisionDigest === delivery.digest,
    ),
  )
  const repeatAccept = await performAction(teamId, acceptBase, `real-dsh-repeat-accept-${Date.now()}`)
  assert.equal(repeatAccept.status, 409, JSON.stringify(repeatAccept.body))
  assert.equal(repeatAccept.body?.error?.code, 'VERSION_CONFLICT')
  const acceptedDbRow = queryDb(
    'SELECT id, state, digest, accepted_at FROM delivery_revisions WHERE id = ?',
    delivery.id,
  )[0]
  assert.equal(acceptedDbRow.state, 'accepted')
  assert.equal(acceptedDbRow.digest, delivery.digest)
  const decisionRows = queryDb(
    'SELECT action, delivery_revision_id, revision_digest FROM delivery_decisions WHERE delivery_revision_id = ?',
    delivery.id,
  )
  assert.equal(decisionRows.length, 1)
  assert.equal(decisionRows[0].action, 'accepted')
  assert.equal(decisionRows[0].revision_digest, delivery.digest)
  report.scenarios.acceptance = {
    deliveryRevisionId: delivery.id,
    revision: delivery.revision,
    digest: delivery.digest,
    actionId: delivery.actionId,
    reportSeq: delivery.reportSeq,
    acceptedAt: acceptedDelivery.acceptedAt,
    jointAttemptId: acceptedDelivery.evidence.joint.attemptId,
    jointResultDigest: acceptedDelivery.evidence.joint.resultDigest,
    contractState: acceptedDelivery.evidence.contracts[0].state,
    conflictChecks: ['digest', 'actionId', 'reportSeq', 'conversationRevision'],
    repeatAcceptStatus: repeatAccept.status,
    decisions: decisionRows,
  }
  report.sources.afterAcceptance = sourceState()
  console.log('REAL DSH acceptance PASS', delivery.id, acceptedDelivery.acceptedAt)

  // 8. Restart the backend and confirm evidence, acceptance and native session survive.
  await stopRelay(server.child)
  server = await startRelay({ root, fakeHarnesses: false, jointRunner: runnerPath })
  const restartedTeam = await ask('GET', `/conversations/${teamId}`, undefined, 'restarted team view')
  assert.equal(restartedTeam.attempts.length, teamAttempts.length)
  assert.ok(restartedTeam.attempts.every((attempt) => attempt.outcome === 'completed'))
  assert.equal(restartedTeam.plan?.authorized, true)
  assert.equal(restartedTeam.currentDelivery?.id, delivery.id)
  assert.equal(restartedTeam.currentDelivery?.state, 'accepted')
  assert.equal(restartedTeam.currentDelivery?.digest, delivery.digest)
  assert.equal(restartedTeam.currentDelivery?.actionId, delivery.actionId)
  assert.equal(restartedTeam.currentDelivery?.reportSeq, delivery.reportSeq)
  assert.equal(restartedTeam.deliveryDecisions.length, 1)
  assert.equal(restartedTeam.deliveryDecisions[0].action, 'accepted')
  assert.equal(restartedTeam.deliveries.length, 1)
  assert.equal(restartedTeam.jointTest?.history?.length, 1)
  assert.equal(restartedTeam.jointTest.history[0].id, jointAttemptId)
  assert.equal(restartedTeam.jointTest.history[0].state, 'passed')
  assert.equal(restartedTeam.jointTest.history[0].resultDigest, jointLatest.resultDigest)
  const restartedContract = queryDb(
    'SELECT state, delivered_attempt_id, verified_attempt_id FROM mission_interfaces WHERE plan_id = ?',
    plan.id,
  )[0]
  assert.equal(restartedContract.state, 'verified')
  assert.equal(restartedContract.delivered_attempt_id, ordersExecute.id)
  assert.equal(restartedContract.verified_attempt_id, payExecute.id)
  const restartedA01 = await ask('GET', `/conversations/${a01ConversationId}`, undefined, 'restarted A01 view')
  assert.equal(restartedA01.attempts.length, 2)
  assert.ok(restartedA01.attempts.every((attempt) => attempt.outcome === 'completed'))
  const restartedBinding = restartedA01.bindings.find((binding) => binding.id === a01Attempt.bindingId)
  assert.equal(restartedBinding?.nativeSessionId, a01Binding.nativeSessionId)
  assert.equal(restartedBinding?.harness, 'DSH')
  const afterRestartSources = sourceState()
  assert.equal(afterRestartSources.ORDERS.clean && afterRestartSources.WEB.clean && afterRestartSources.PAY.clean, true)
  assert.equal(afterRestartSources.ORDERS.head, initialCommits.ORDERS)
  assert.equal(afterRestartSources.WEB.head, initialCommits.WEB)
  assert.equal(afterRestartSources.PAY.head, initialCommits.PAY)
  report.sources.afterRestart = afterRestartSources
  report.scenarios.restart = {
    attempts: restartedTeam.attempts.length,
    attemptsAllCompleted: true,
    planAuthorized: restartedTeam.plan.authorized,
    deliveryId: restartedTeam.currentDelivery.id,
    deliveryState: restartedTeam.currentDelivery.state,
    deliveryDigest: restartedTeam.currentDelivery.digest,
    decisions: restartedTeam.deliveryDecisions.length,
    jointAttemptId: restartedTeam.jointTest.history[0].id,
    jointResultDigest: restartedTeam.jointTest.history[0].resultDigest,
    contractState: restartedContract.state,
    nativeSessionId: restartedBinding.nativeSessionId,
    a01Attempts: restartedA01.attempts.length,
    sourcesClean: true,
  }
  console.log('REAL DSH restart recovery PASS', restartedTeam.currentDelivery.id)

  report.attempts = [
    ...a02View.attempts.map((attempt) => ({
      conversation: 'A01/A02',
      id: attempt.id,
      runId: attempt.runId,
      harness: attempt.harness,
      protocol: attempt.protocol,
      engineVersion: attempt.engineVersion,
      outcome: attempt.outcome,
      recoveryState: attempt.recoveryState,
      bindingId: attempt.bindingId,
      startedAt: attempt.startedAt,
      endedAt: attempt.endedAt,
      worktree: attempt.worktree,
      contextMode: attempt.configSnapshot?.contextMode ?? null,
      readOnly: attempt.configSnapshot?.readOnly ?? null,
      turnMode: attempt.configSnapshot?.turnMode ?? null,
    })),
    ...ready.attempts.map((attempt) => ({
      conversation: 'team',
      id: attempt.id,
      runId: attempt.runId,
      harness: attempt.harness,
      protocol: attempt.protocol,
      engineVersion: attempt.engineVersion,
      outcome: attempt.outcome,
      recoveryState: attempt.recoveryState,
      bindingId: attempt.bindingId,
      startedAt: attempt.startedAt,
      endedAt: attempt.endedAt,
      worktree: attempt.worktree,
      contextMode: attempt.configSnapshot?.contextMode ?? null,
      readOnly: attempt.configSnapshot?.readOnly ?? null,
      turnMode: attempt.configSnapshot?.turnMode ?? null,
      stepId: attempt.configSnapshot?.stepId ?? null,
      baseCommit: attempt.baseCommit,
      headCommit: attempt.headCommit,
    })),
  ]
  report.trace = {
    totalInvocations: traceEntries().length,
    runCalls: runCalls().map((entry) => ({
      args: entry.args,
      cwd: entry.cwd,
      at: entry.at,
    })),
  }
  const hostLogsDir = join(root, 'data', 'logs')
  if (existsSync(hostLogsDir)) {
    for (const name of readdirSync(hostLogsDir).filter((file) => /^v5-.*\.log$/.test(file))) {
      const target = join(reportDir, name)
      cpSync(join(hostLogsDir, name), target)
      report.hostLogs.push({ file: name, bytes: readFileSync(target).length })
    }
  }
  cpSync(traceShim.traceFile, join(reportDir, 'dsh-tui-invocations.jsonl'))
  report.finishedAt = new Date().toISOString()
  report.passed = true
  writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(
    'REAL V5 DSH-TUI PASS',
    JSON.stringify({
      version: harness.version,
      attempts: report.attempts.length,
      sourcesClean: true,
      delivery: delivery.id,
      joint: jointAttemptId,
    }),
  )
} catch (error) {
  report.failures.push(error instanceof Error ? error.stack ?? error.message : String(error))
  report.finishedAt = new Date().toISOString()
  report.passed = false
  try {
    report.trace = {
      totalInvocations: traceEntries().length,
      runCalls: runCalls().map((entry) => entry.args),
    }
    report.sources.final = sourceState()
  } catch {
    // Diagnostics are best effort.
  }
  try {
    writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    cpSync(traceShim.traceFile, join(reportDir, 'dsh-tui-invocations.jsonl'))
  } catch {
    // Best effort.
  }
  console.error('REAL V5 DSH FAIL', error)
  process.exitCode = 1
} finally {
  await stopRelay(server.child)
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  } catch {
    // Best effort scratch cleanup.
  }
}
