import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Resolve this graph's extensionless Vite imports only while loading it in Node.
const hook = registerHooks({
  resolve(specifier, context, next) {
    const local = specifier.startsWith('.') && !specifier.endsWith('.ts')
    return next(local ? specifier + '.ts' : specifier, context)
  },
})
const { collaborationGraph } = await import('../src/studio/bench/collaborationGraph.ts')
hook.deregister()

function fixture(t, state = 'done') {
  globalThis.document = { documentElement: { lang: 'zh' } }
  t.after(() => { delete globalThis.document })
  const configSnapshot = { planId: 'P', planVersion: 2, stepId: 'S', model: 'model' }
  const step = {
    id: 'S', projectId: 'A', projectCode: 'API', attemptId: 'T2', title: 'Payment', state,
    acceptance: ['Create request', 'Reject duplicate'],
  }
  const attempt = {
    id: 'T2', projectId: 'A', configSnapshot, harness: 'PI', startedAt: '2026-01-01T12:00:00Z',
    outcome: state === 'running' ? 'pending' : state === 'failed' ? 'failed' : 'completed',
  }
  const projection = {
    conversation: { state: 'active' }, attempts: [attempt], activeAttemptIds: state === 'running' ? ['T2'] : [],
    plan: { id: 'P', version: 2, state: 'executing', authorized: true, steps: [step] },
  }
  const decision = {
    stage: 'step_review', mode: 'assist', status: 'completed', ...configSnapshot, attemptId: 'T2',
    quality: { finding: 'supported', checks: [{ kind: 'coverage', passed: true }] },
  }
  const preview = { enabled: true, mode: 'assist', decisions: [] }
  const node = () => collaborationGraph({ projection, preview }).nodes.find((item) => item.id === 'step:S')
  return { projection, step, attempt, decision, preview, node }
}

test('only the current assisted step review annotates the node, preserving its execution state', (t) => {
  const { projection, decision, preview, node } = fixture(t)
  preview.decisions = [decision]
  assert.equal(node().signal.label, '报告有依据')
  assert.equal(node().status, '已完成')
  assert.equal(node().executor, 'PI · model')
  assert.ok(node().details.includes('需求覆盖 · 通过'))
  for (const mismatch of [
    { mode: 'observe' }, { status: 'stale' }, { planId: 'OLD' }, { planVersion: 1 }, { stepId: 'OTHER' }, { attemptId: 'T1' },
  ]) {
    preview.decisions = [{ ...decision, ...mismatch }]
    assert.equal(node().signal, undefined)
  }
  preview.decisions = [{ ...decision, status: 'pending', quality: undefined }]
  assert.equal(node().signal.label, '复核中')
  preview.decisions = [{ ...decision, status: 'fallback', quality: undefined, reason: 'timeout' }]
  assert.match(node().details[0], /请求超时/)
  preview.mode = 'observe'
  assert.equal(node().signal, undefined)
  preview.mode = 'assist'
  projection.plan.state = 'superseded'
  assert.equal(node().signal, undefined)
})

test('delivery findings take precedence only for the matching revision, step and attempt', (t) => {
  const { projection, decision, preview, node } = fixture(t)
  document.documentElement.lang = 'en'
  const evidence = { stepId: 'S', projectId: 'A', attemptId: 'T2' }
  projection.currentDelivery = { id: 'D', revision: 2, state: 'pending', planId: 'P', planVersion: 2, evidence: { steps: [evidence] } }
  const review = {
    stage: 'evidence_review', mode: 'assist', status: 'partial', deliveryId: 'D', revision: '2',
    findings: [
      { stepId: 'S', criterionIndex: 0, finding: 'direct' },
      { stepId: 'S', criterionIndex: 1, finding: 'missing' },
      { stepId: 'OTHER', criterionIndex: 0, finding: 'conflict' },
    ],
  }
  preview.decisions = [decision, review]
  assert.equal(node().signal.label, 'No evidence')
  assert.ok(node().details.includes('#1 · Direct evidence'))
  assert.ok(node().details.includes('#2 · No evidence'))
  assert.doesNotMatch(node().details.join(' '), /Conflict|Step review/)
  review.revision = '1'
  assert.equal(node().signal.label, 'Supported')
  review.revision = '2'
  evidence.attemptId = 'T1'
  assert.equal(node().signal.label, 'Supported')
})

test('stall detection uses the latest progress, output or start time and ignores inactive and blocked steps', (t) => {
  const { projection, step, attempt, preview, node } = fixture(t, 'running')
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:06:59Z') })
  attempt.progressAt = '2026-01-01T12:02:00Z'
  assert.equal(node().signal, undefined)
  t.mock.timers.tick(1000)
  assert.equal(node().signal.label, '停滞 5 分钟')
  attempt.lastOutputAt = '2026-01-01T12:06:59Z'
  assert.equal(node().signal, undefined)
  attempt.lastOutputAt = null
  attempt.progressAt = null
  assert.equal(node().signal.label, '停滞 7 分钟')
  for (const [target, key, value] of [
    [projection, 'activeHoldId', 'hold'], [projection, 'activeAttemptIds', []], [projection.plan, 'state', 'blocked'],
    [projection, 'decisions', [{ blocking: true, projectCode: 'API' }]], [step, 'blockedBy', [{ reason: 'approval' }]],
    [step, 'attemptId', 'T3'], [preview, 'mode', 'observe'], [attempt.configSnapshot, 'stepId', 'OTHER'],
  ]) {
    const previous = target[key]
    target[key] = value
    assert.equal(node().signal, undefined, key)
    target[key] = previous
  }
})

test('a fresh attempt or intervening success clears the failure streak on that step', (t) => {
  const { projection, attempt, node } = fixture(t, 'failed')
  projection.plan.state = 'blocked'
  projection.attempts.push({ ...attempt, id: 'old', configSnapshot: { ...attempt.configSnapshot, planVersion: 1 } })
  assert.equal(node().signal, undefined)
  projection.attempts.push({ ...attempt, id: 'T1' })
  assert.equal(node().signal.label, '连续失败 2 次')
  projection.attempts.splice(1, 0, { ...attempt, id: 'pass', outcome: 'passed' })
  assert.equal(node().signal, undefined)
  projection.attempts.splice(1, 1)
  projection.attempts.unshift({ ...attempt, id: 'T3', outcome: 'pending' })
  assert.equal(node().signal, undefined)
})
