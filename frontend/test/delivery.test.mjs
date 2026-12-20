import assert from 'node:assert/strict'
import test from 'node:test'
import { deliveryTotals, downstreamReviews, matchesDeliveryReport } from '../src/components/warroom/deliveryModel.ts'

test('coordinator sign-off uses the exact task, revision and opaque server action associated with the current report', () => {
  const action = { id: 'server-action', kind: 'accept_delivery', enabled: true }
  const evidence = { revision: 'receipt' }
  const snapshot = { mission: { id: 'commerce', managed: true }, delivery: { state: 'pending' }, deliveryEvidence: evidence, actions: [action] }
  const report = { missionId: 'commerce', state: 'pending', revision: 'receipt', evidence, actions: [action], report: { seq: 104 } }
  assert.equal(matchesDeliveryReport(snapshot, report), true)
  for (const mismatch of [{ missionId: 'other' }, { state: 'accepted' }, { revision: 'updated' }, { report: undefined },
    { actions: [{ ...action, id: 'older' }] }, { actions: [{ ...action, enabled: false }] }, { evidence: { revision: 'outdated' } }]) {
    assert.equal(matchesDeliveryReport(snapshot, { ...report, ...mismatch }), false)
  }
})

test('Rework shows every completed downstream step once and never lists waivers', () => {
  const steps = [
    { id: 'source', state: 'done', dependsOn: [] },
    { id: 'intermediate', state: 'done', dependsOn: ['source'] },
    { id: 'other', state: 'done', dependsOn: [] },
    { id: 'waived', state: 'canceled', dependsOn: ['source'] },
    { id: 'indirect', state: 'done', dependsOn: ['intermediate', 'waived'] },
    { id: 'shared', state: 'done', dependsOn: ['intermediate', 'source'] },
  ]
  assert.deepEqual(downstreamReviews(steps, 'source').map(step => step.id), ['intermediate', 'indirect', 'shared'])
  assert.deepEqual(downstreamReviews(steps, ''), [])
})

test('Delivery totals use signed attempts, not a newer turn or a partial snapshot', () => {
  const bound = { runId: 'work', attempt: 1, tests: { passed: 4, failed: 0 }, artifacts: [{ id: 'patch' }] }
  const current = [{ id: 'work', attempt: 2, evidence: { testsPassed: 0, testsFailed: 12, artifacts: [] } }]
  assert.deepEqual(deliveryTotals({ steps: [bound, bound, { runId: 'other', attempt: 2, artifacts: [], tests: { passed: 3, failed: 1 } }] }, current),
    { passed: 7, failed: 1, artifacts: 1 })
  assert.deepEqual(deliveryTotals(undefined, current), { passed: 0, failed: 12, artifacts: 0 })
})
