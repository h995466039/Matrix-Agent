// Joint-test runner used by tests/e2e/v5-real-dsh.mjs.
// It receives a manifest with real committed snapshots for the write projects,
// verifies their commits, runs each snapshot's tests, and executes a real
// cross-repo runtime check importing both modules.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const manifestPath = process.argv[2]
if (!manifestPath) {
  console.error('manifest path is required')
  process.exit(2)
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const revision = String(manifest.revision ?? '')
const projects = Array.isArray(manifest.projects) ? manifest.projects : []
const byCode = new Map(projects.map((project) => [project.code, project]))

const checks = []
const check = (name, passed, detail = '') => {
  checks.push({
    name,
    passed: !!passed,
    ...(detail ? { detail: String(detail).slice(0, 400) } : {}),
  })
}

function gitHead(directory) {
  try {
    return execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 15_000,
    }).trim()
  } catch {
    return ''
  }
}

function runNodeTest(directory) {
  const result = spawnSync(process.execPath, ['--test'], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
  const passMatch = /^[ \t]*(?:ℹ|#)[ \t]*pass[ \t]+(\d+)[ \t]*$/im.exec(output)
  const failMatch = /^[ \t]*(?:ℹ|#)[ \t]*fail[ \t]+(\d+)[ \t]*$/im.exec(output)
  const passedCount = Number(passMatch?.[1] ?? 0)
  const failedCount = Number(failMatch?.[1] ?? -1)
  const passed = result.status === 0 && passedCount > 0 && failedCount === 0
  const summary = output
    .split(/\r?\n/)
    .filter((line) => /(?:ℹ|#)\s*(?:tests|pass|fail)\b/.test(line))
    .map((line) => line.trim())
    .slice(0, 6)
    .join(' | ')
  return { passed, summary: summary || `exit=${result.status}` }
}

const orders = byCode.get('ORDERS')
const web = byCode.get('WEB')
check(
  'manifest contains ORDERS and WEB commits',
  !!orders && !!web && projects.length === 2,
  projects.map((project) => project.code).join(', '),
)

if (orders && web) {
  const ordersHead = gitHead(orders.directory)
  const webHead = gitHead(web.directory)
  check(
    'snapshot HEAD matches manifest commits',
    ordersHead === orders.commit && webHead === web.commit,
    `ORDERS ${ordersHead.slice(0, 12)} / WEB ${webHead.slice(0, 12)}`,
  )
  const ordersSource = readFileSync(path.join(orders.directory, 'src', 'orders.js'), 'utf8')
  check(
    'ORDERS implements the idempotency contract',
    ordersSource.includes('idempotencyKey') &&
      ordersSource.includes('ORD-') &&
      ordersSource.includes('duplicate'),
    'src/orders.js',
  )
  const webSource = readFileSync(path.join(web.directory, 'src', 'checkout.js'), 'utf8')
  check(
    'WEB builds an idempotent checkout payload',
    webSource.includes('buildCheckoutPayload') && webSource.includes('idempotencyKey'),
    'src/checkout.js',
  )
  const ordersTests = runNodeTest(orders.directory)
  check('ORDERS snapshot node --test passes', ordersTests.passed, ordersTests.summary)
  const webTests = runNodeTest(web.directory)
  check('WEB snapshot node --test passes', webTests.passed, webTests.summary)

  const crossCheckPath = path.join(path.dirname(manifestPath), 'cross-repo-check.mjs')
  writeFileSync(
    crossCheckPath,
    [
      "import assert from 'node:assert/strict'",
      `import { createOrder } from ${JSON.stringify(pathToFileURL(path.join(orders.directory, 'src', 'orders.js')).href)}`,
      `import { buildCheckoutPayload, summarizeCheckoutResult } from ${JSON.stringify(pathToFileURL(path.join(web.directory, 'src', 'checkout.js')).href)}`,
      'const seen = new Map()',
      "const firstPayload = buildCheckoutPayload('cart-joint', 'key-joint')",
      'const first = createOrder(firstPayload, seen)',
      "assert.deepEqual(first, { ok: true, duplicate: false, orderId: 'ORD-cart-joint', idempotencyKey: 'key-joint' })",
      "assert.equal(summarizeCheckoutResult(first), 'Order ORD-cart-joint created for key key-joint')",
      "const replay = createOrder(buildCheckoutPayload('cart-other', 'key-joint'), seen)",
      'assert.equal(replay.duplicate, true)',
      'assert.equal(replay.orderId, first.orderId)',
      "assert.equal(replay.idempotencyKey, 'key-joint')",
      "assert.equal(summarizeCheckoutResult(replay), 'Order ORD-cart-joint already created for key key-joint')",
      "console.log('cross-repo idempotency contract passed')",
      '',
    ].join('\n'),
    'utf8',
  )
  const crossRun = spawnSync(process.execPath, [crossCheckPath], {
    cwd: path.dirname(manifestPath),
    encoding: 'utf8',
    timeout: 30_000,
  })
  check(
    'ORDERS and WEB satisfy the cross-repo idempotency flow at runtime',
    crossRun.status === 0,
    `${crossRun.stdout ?? ''}${crossRun.stderr ?? ''}`.trim() ||
      `exit=${crossRun.status}${crossRun.error ? ` ${crossRun.error.message}` : ''}`,
  )
}

const passed = checks.every((item) => item.passed)
console.log(JSON.stringify({ revision, checks }))
process.exit(passed ? 0 : 1)
