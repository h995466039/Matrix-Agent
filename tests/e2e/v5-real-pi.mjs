// Real PI 1.8.0 verification for Matrix Agent V5 (A01/A02/A04/A06).
// Opt-in because it calls the installed PI CLI and consumes provider quota:
//   RELAY_REAL_ENGINES=1 node tests/e2e/v5-real-pi.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeRepo, makeRoot, startRelay, stopRelay, waitFor } from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log('SKIP v5-real-pi: set RELAY_REAL_ENGINES=1 to run real PI 1.8.0')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const reportDir = join(here, '..', '..', 'docs', 'v5-audit', 'real-pi')
mkdirSync(reportDir, { recursive: true })

const root = makeRoot('relay-v5-real-pi')
const repo = makeRepo(root, 'v5-orders')
mkdirSync(join(repo, 'src'), { recursive: true })
for (let index = 1; index <= 10; index += 1) {
  const lines = [`// module ${index}: order processing helper`]
  for (let line = 1; line <= 24; line += 1) lines.push(`export const module${index}Line${line} = ${index * line}`)
  writeFileSync(join(repo, 'src', `module-${index}.js`), `${lines.join('\n')}\n`, 'utf8')
}
writeFileSync(
  join(repo, 'src', 'orders.js'),
  [
    '// Order creation helpers',
    'export function validateOrder(order) {',
    '  if (!order || typeof order !== "object") return { ok: false, reason: "invalid_order" }',
    '  if (!order.cartId) return { ok: false, reason: "missing_cart" }',
    '  return { ok: true }',
    '}',
    '',
    'export function createOrder(order, existingByKey = new Map()) {',
    '  const validation = validateOrder(order)',
    '  if (!validation.ok) return validation',
    '  if (order.idempotencyKey && existingByKey.has(order.idempotencyKey)) {',
    '    return { ok: true, duplicate: true, orderId: existingByKey.get(order.idempotencyKey) }',
    '  }',
    '  const orderId = `ORD-${order.cartId}`',
    '  if (order.idempotencyKey) existingByKey.set(order.idempotencyKey, orderId)',
    '  return { ok: true, duplicate: false, orderId }',
    '}',
    '',
  ].join('\n'),
  'utf8',
)
writeFileSync(join(repo, 'README.md'), '# V5 Orders Fixture\n\nOrder service fixture for read-only investigation.\n', 'utf8')
execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' })
execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'v5 real pi fixture'], { stdio: 'ignore' })
const sourceBefore = readFileSync(join(repo, 'src', 'orders.js'), 'utf8')

const server = await startRelay({ root, fakeHarnesses: false })
const token = server.token
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function request(method, path, body, headers = {}) {
  const response = await fetch(`${server.apiUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = text }
  return { status: response.status, ok: payload?.ok === true, body: payload, data: payload?.data }
}

const ask = async (method, path, body, what, headers = {}) => {
  const reply = await request(method, path, body, headers)
  if (!reply.ok) throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body).slice(0, 600)}`)
  return reply.data
}
const timeoutMs = Number(process.env.RELAY_REAL_TIMEOUT_MS ?? 240_000)
const report = {
  startedAt: new Date().toISOString(),
  piVersion: null,
  harness: null,
  scenarios: {},
  attempts: [],
  hostLogs: [],
  sourceClean: false,
  failures: [],
}

try {
  const harnesses = await ask('GET', '/harnesses?force=1', undefined, 'get harness descriptors')
  report.harness = harnesses.items.find((item) => item.harness === 'PI')
  report.piVersion = report.harness?.version ?? null
  assert.equal(report.harness?.probe?.state, 'ok', `real PI RPC handshake must succeed: ${report.harness?.probe?.reason ?? ''}`)
  const project = (await ask('POST', '/projects', {
    code: 'ORDERS', name: 'Orders', path: repo, allowedHarnesses: ['PI'],
  }, 'register project')).project

  // A01: single-repository read-only investigation with real tools.
  const created = await ask('POST', '/conversations', {
    projectId: project.id,
    input: {
      clientId: 'real-a01',
      body: '请只读调查 src/orders.js 中的 createOrder 函数：解释它如何处理 idempotencyKey，并给出准确的文件路径与行号。不要修改任何文件。',
      requestedAction: 'investigate',
    },
  }, 'create conversation', { 'idempotency-key': `real-create-${Date.now()}` })
  const conversationId = created.conversation.id
  const t0 = Date.now()
  const a01 = await waitFor(async () => {
    const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll A01')
    const attempt = view.attempts[0]
    return attempt && attempt.outcome !== 'pending' ? view : null
  }, 'A01 attempt settled', timeoutMs, 500)
  const a01Attempt = a01.attempts[0]
  assert.equal(a01Attempt.outcome, 'completed', `A01 outcome: ${a01Attempt.outcome}`)
  const a01Reply = a01.items.filter((item) => item.sourceType === 'attempt_reply').at(-1)
  assert.ok(a01Reply?.body?.includes('orders.js'), 'A01 reply cites orders.js')
  assert.ok(a01.items.some((item) => item.kind === 'activity'), 'A01 has real tool activity')
  assert.equal(readFileSync(join(repo, 'src', 'orders.js'), 'utf8'), sourceBefore)
  report.scenarios.A01 = {
    conversationId,
    elapsedMs: Date.now() - t0,
    attemptId: a01Attempt.id,
    outcome: a01Attempt.outcome,
    bindingId: a01Attempt.bindingId,
    worktree: a01Attempt.worktree,
    activities: a01.items.filter((item) => item.kind === 'activity').map((item) => item.body),
    replyExcerpt: a01Reply.body.slice(0, 1200),
  }
  console.log('REAL A01 PASS', report.scenarios.A01.elapsedMs, 'ms', a01Attempt.id)

  // A02: follow-up continues the same logical binding and native PI session.
  const t1 = Date.now()
  await ask('POST', `/conversations/${conversationId}/inputs`, {
    clientId: 'real-a02',
    body: '继续上一问：这个函数在什么情况下会返回 duplicate: true？请再次指出依据行号。',
  }, 'A02 follow-up')
  const a02 = await waitFor(async () => {
    const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll A02')
    return view.attempts.length === 2 && view.attempts[0]?.outcome !== 'pending' && !view.activeAttemptIds.length ? view : null
  }, 'A02 settled', timeoutMs, 500)
  const secondAttempt = a02.attempts.find((attempt) => attempt.id !== a01Attempt.id)
  assert.ok(secondAttempt)
  assert.equal(secondAttempt.outcome, 'completed')
  assert.equal(secondAttempt.bindingId, a01Attempt.bindingId)
  assert.equal(secondAttempt.configSnapshot.contextMode, 'native', 'follow-up reuses the native PI session binding')
  const a02Reply = a02.items.filter((item) => item.sourceType === 'attempt_reply' && item.sourceId === secondAttempt.id).at(-1)
  assert.ok(a02Reply?.body)
  report.scenarios.A02 = {
    elapsedMs: Date.now() - t1,
    attemptId: secondAttempt.id,
    contextMode: secondAttempt.configSnapshot.contextMode,
    bindingId: secondAttempt.bindingId,
    replyExcerpt: a02Reply.body.slice(0, 1200),
  }
  console.log('REAL A02 PASS', report.scenarios.A02.elapsedMs, 'ms', secondAttempt.id)

  // A04 + A06: busy queue edit/withdraw, stop-current-run hold, resume, pause, cancel.
  const t2 = Date.now()
  await ask('POST', `/conversations/${conversationId}/inputs`, {
    clientId: 'real-a04-long',
    body: '请只读逐一读取 src/module-1.js 到 src/module-10.js（每个文件都实际读取），列出每个文件第一行和最后一行。不要修改代码。',
    requestedAction: 'investigate',
  }, 'A04 long investigation')
  const activeView = await waitFor(async () => {
    const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll active')
    return view.activeAttemptIds.length === 1 ? view : null
  }, 'long attempt active', 60_000, 100)
  const queued = await ask('POST', `/conversations/${conversationId}/inputs`, {
    clientId: 'real-a04-queued',
    body: '排队问题：稍后请简述 README.md 的目的。',
  }, 'A04 queue while busy')
  assert.equal(queued.receipt.effectiveTiming, 'after_turn')
  const edited = await ask('PATCH', `/inputs/${queued.input.id}`, {
    revision: queued.input.revision,
    body: '已编辑的排队问题：稍后请简述 README.md 的目的。',
  }, 'A04 edit queued')
  assert.equal(edited.input.revision, queued.input.revision + 1)
  const withdrawTarget = await ask('POST', `/conversations/${conversationId}/inputs`, {
    clientId: 'real-a04-withdraw',
    body: '这条排队消息会被撤回。',
  }, 'A04 queue withdraw target')
  assert.equal(withdrawTarget.receipt.effectiveTiming, 'after_turn')
  const withdrawn = await ask('DELETE', `/inputs/${withdrawTarget.input.id}`, {
    revision: withdrawTarget.input.revision,
  }, 'A04 withdraw queued')
  assert.equal(withdrawn.input.state, 'canceled')
  report.scenarios.A04 = {
    elapsedMs: Date.now() - t2,
    activeAttemptId: activeView.activeAttemptIds[0],
    queuedEffectiveTiming: queued.receipt.effectiveTiming,
    editedRevision: edited.input.revision,
    withdrawnState: withdrawn.input.state,
  }
  console.log('REAL A04 PASS', activeView.activeAttemptIds[0])

  // stop_current_run must persist a hold first and stop the exact active attempt.
  const controlView = await ask('GET', `/conversations/${conversationId}`, undefined, 'control view')
  const stopTarget = controlView.activeAttemptIds[0]
  if (stopTarget) {
    const stop = await ask('POST', `/conversations/${conversationId}/actions`, {
      action: 'stop_current_run',
      attemptIds: [stopTarget],
      expectedConversationRevision: controlView.conversation.revision,
      reason: '真实 PI 测试：停止本轮',
    }, 'A06 stop current run', { 'idempotency-key': `real-stop-${Date.now()}` })
    assert.ok(stop.holdId)
    assert.equal(stop.conversation.state, 'paused')
    const stopped = await waitFor(async () => {
      const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll stop')
      const attempt = view.attempts.find((entry) => entry.id === stopTarget)
      return attempt?.outcome !== 'pending' ? view : null
    }, 'A06 stopped attempt terminal', 60_000, 250)
    const stoppedAttempt = stopped.attempts.find((entry) => entry.id === stopTarget)
    assert.equal(stoppedAttempt.outcome, 'canceled')
    const receipt = stopped.items.find((item) => item.sourceKey === `control:${stop.holdId}`)
    assert.equal(receipt.payload.receipts[0].state, 'terminated')
    assert.equal(stopped.activeHoldId, stop.holdId)
    assert.equal(stopped.inputs.find((entry) => entry.id === queued.input.id).state, 'queued')
    report.scenarios.A06_stop = {
      attemptId: stopTarget,
      outcome: stoppedAttempt.outcome,
      holdId: stop.holdId,
      receipt: receipt.payload.receipts[0],
      preservedQueuedInput: queued.input.id,
    }
    console.log('REAL A06 stop PASS', stopTarget, stoppedAttempt.outcome)

    // Resume dispatches the preserved queued input; then pause does not kill it, cancel does.
    const resumed = await ask('POST', `/conversations/${conversationId}/actions`, {
      action: 'resume_dispatch',
      holdId: stop.holdId,
      expectedConversationRevision: stopped.conversation.revision,
    }, 'A06 resume', { 'idempotency-key': `real-resume-${Date.now()}` })
    assert.equal(resumed.conversation.state, 'active')
    const nextActive = await waitFor(async () => {
      const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll resumed')
      return view.activeAttemptIds.length === 1 ? view : null
    }, 'queued input dispatched', 60_000, 150)
    const resumeAttemptId = nextActive.activeAttemptIds[0]
    const paused = await ask('POST', `/conversations/${conversationId}/actions`, {
      action: 'pause_dispatch',
      expectedConversationRevision: nextActive.conversation.revision,
      reason: '真实 PI 测试：暂缓后续',
    }, 'A06 pause', { 'idempotency-key': `real-pause-${Date.now()}` })
    assert.equal(paused.conversation.state, 'paused')
    const afterPause = await ask('GET', `/conversations/${conversationId}`, undefined, 'after pause')
    assert.equal(afterPause.attempts.find((entry) => entry.id === resumeAttemptId)?.outcome, 'pending')
    const queuedWhilePaused = await ask('POST', `/conversations/${conversationId}/inputs`, {
      clientId: 'real-a06-paused-queue',
      body: '暂缓期间仍可入队的一条消息。',
    }, 'A06 queue while paused')
    assert.equal(queuedWhilePaused.input.state, 'queued')
    const cancel = await ask('POST', `/conversations/${conversationId}/actions`, {
      action: 'cancel',
      confirm: true,
      expectedConversationRevision: afterPause.conversation.revision,
      reason: '真实 PI 测试：取消会话',
    }, 'A06 cancel', { 'idempotency-key': `real-cancel-${Date.now()}` })
    assert.equal(cancel.conversation.state, 'canceled')
    const canceledView = await waitFor(async () => {
      const view = await ask('GET', `/conversations/${conversationId}`, undefined, 'poll cancel')
      const attempt = view.attempts.find((entry) => entry.id === resumeAttemptId)
      return attempt?.outcome !== 'pending' ? view : null
    }, 'canceled attempt terminal', 60_000, 250)
    assert.equal(canceledView.attempts.find((entry) => entry.id === resumeAttemptId)?.outcome, 'canceled')
    assert.equal(canceledView.inputs.find((entry) => entry.id === queuedWhilePaused.input.id).state, 'canceled')
    const readOnlyInput = await request('POST', `/conversations/${conversationId}/inputs`, {
      clientId: 'real-after-cancel',
      body: '不应被接受。',
    })
    assert.equal(readOnlyInput.status, 409)
    report.scenarios.A06_full = {
      resumeAttemptId,
      pauseHoldId: paused.holdId,
      canceledAttemptOutcome: canceledView.attempts.find((entry) => entry.id === resumeAttemptId)?.outcome,
      queuedWhilePausedState: canceledView.inputs.find((entry) => entry.id === queuedWhilePaused.input.id).state,
      canceledConversationState: canceledView.conversation.state,
    }
    console.log('REAL A06 pause/resume/cancel PASS', resumeAttemptId)
  }

  const finalView = await ask('GET', `/conversations/${conversationId}`, undefined, 'final view')
  report.attempts = finalView.attempts.map((attempt) => ({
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
  }))
  report.sourceClean = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim() === ''
  assert.equal(report.sourceClean, true, 'source repository stays clean')
  // Copy host diagnostic logs generated by the V5 runner.
  const logsDir = join(root, 'data', 'logs')
  if (existsSync(logsDir)) {
    for (const name of readdirSync(logsDir).filter((file) => file.startsWith('v5-'))) {
      const target = join(reportDir, name)
      cpSync(join(logsDir, name), target)
      report.hostLogs.push({ file: name, bytes: readFileSync(target).length })
    }
  }
  report.finishedAt = new Date().toISOString()
  report.passed = true
  writeFileSync(join(reportDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log('REAL V5 PI PASS', JSON.stringify({ attempts: report.attempts.length, sourceClean: report.sourceClean }))
} catch (error) {
  report.failures.push(error instanceof Error ? error.stack ?? error.message : String(error))
  report.finishedAt = new Date().toISOString()
  report.passed = false
  try { writeFileSync(join(reportDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8') } catch { /* ignore */ }
  console.error('REAL V5 PI FAIL', error)
  process.exitCode = 1
} finally {
  await stopRelay(server.child)
  try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }) } catch { /* best effort */ }
}
