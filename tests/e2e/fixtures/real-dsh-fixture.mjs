import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isolatedEnv, makeRepo } from '../../ui/lib/harness.mjs'

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')

export const CONTRACT_CONTENT =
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

export function writeRepo(repo, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(repo, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

export function seedRealDshRepositories(root) {
  const env = isolatedEnv(root)
  const git = (repo, args) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env }).trim()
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
  return {
    env,
    git,
    repos: { ordersRepo, webRepo, payRepo },
    initialCommits: {
      ORDERS: git(ordersRepo, ['rev-parse', 'HEAD']),
      WEB: git(webRepo, ['rev-parse', 'HEAD']),
      PAY: git(payRepo, ['rev-parse', 'HEAD']),
    },
    paidBefore: PAY_CLIENT,
  }
}

export function findRealDshTuiLauncher(env = process.env) {
  const candidates = [
    env.RELAY_DSH_TUI_LAUNCHER,
    env.APPDATA
      ? join(env.APPDATA, 'npm', 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'bin', 'dsh-tui.js')
      : '',
    join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'bin', 'dsh-tui.js'),
  ].filter(Boolean)
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    throw new Error('Unable to locate the installed dsh-tui launcher. Set RELAY_DSH_TUI_LAUNCHER to its bin/dsh-tui.js.')
  }
  return found
}

export function createRealDshTuiTraceShim(root, env = process.env) {
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const realLauncher = findRealDshTuiLauncher(env)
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
  return { wrapper, traceFile, realLauncher }
}

export const planDraft = {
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

export const planMessage = [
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
