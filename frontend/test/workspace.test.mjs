import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeMissionRuns, resolveRunTarget } from '../src/state/workspace.ts'
import { applyRunEvent } from '../src/state/runUpdates.ts'
import { readStationRoute, stationHash } from '../src/state/stationRoute.ts'
import { recordDispatch } from '../src/state/flightRecorder.ts'

const first = { id: 'run', missionId: 'mission', attempt: 1, state: 'failed', evidence: { testsFailed: 1 } }
const retry = { ...first, attempt: 2, state: 'running', evidence: { testsFailed: 0 } }
const snapshot = turn => ({ mission: { id: first.missionId }, turns: [turn] })

test('orbit history retains dispatch changes only, with a 30-frame memory bound', () => {
  const state = { coverage: 'complete', generatedAt: 'now', runs: [retry], resources: { engines: [], locks: [] } }
  const initial = recordDispatch([], state)
  assert.equal(recordDispatch(initial, { ...state, generatedAt: 'later' }), initial)
  assert.equal(recordDispatch(initial, { ...state, coverage: 'partial', runs: [] }), initial)
  assert.equal(recordDispatch(initial, { ...state, runs: [first] }).length, 2)
  assert.equal('evidence' in initial[0].runs[0], false)
  let frames = initial
  for (let attempt = 3; attempt <= 40; attempt++) frames = recordDispatch(frames, { ...state, runs: [{ ...retry, attempt }] })
  assert.equal(frames.length, 30)
  assert.equal(frames[0].runs[0].attempt, 11)
})

test('links restore exact attempts, never draft text or ambiguous run ids', () => {
  const target = { page: 'now', space: 'space1', run: 'run1', attempt: 2 }
  assert.deepEqual(readStationRoute(stationHash({ ...target, draft: 'private' })), target)
  assert.equal(readStationRoute('#/now?run=id&attempt=-1').invalid, true)
  assert.equal(readStationRoute('#/unknown'), undefined)
})

test('version links and focused requests restore identity without including message text', () => {
  const route = { page: 'blueprint', space: 's1', brief: 'b1', briefRevision: 2, proposalRevision: 4, package: 'cart & checkout' }
  for (const kind of ['approval', 'decision', 'escalation', 'delivery']) {
    const target = { ...route, inbox: { kind, id: 'item' } }
    const hash = stationHash({ ...target, inbox: { ...target.inbox, title: 'private' } })
    assert.deepEqual(readStationRoute(hash), target)
    assert.ok(!hash.includes('private'))
  }
  const delivery = { page: 'deliveries', mission: 'checkout', deliveryRevision: 'a123', inbox: 'all' }
  assert.deepEqual(readStationRoute(stationHash(delivery)), delivery)
  for (const hash of ['#/now?inbox=approval', '#/now?inbox=unknown&request=id', '#/now?inbox=all&request=id',
    '#/blueprint?brief=b1', '#/blueprint?space=s1&brief=b1&briefRevision=0', '#/blueprint?space=s1&brief=b1&proposalRevision=',
    '#/blueprint?space=s1&brief=b1&proposalRevision=1&proposalRevision=2', '#/blueprint?space=s1&package=cart',
    '#/deliveries?deliveryRevision=old', '#/deliveries?mission=msn&deliveryRevision=']) {
    assert.equal(readStationRoute(hash).invalid, true, hash)
  }
})

test('a newer attempt wins regardless of which snapshot arrives first', () => {
  assert.deepEqual(mergeMissionRuns(snapshot(first), [retry]), [retry])
  assert.deepEqual(mergeMissionRuns(snapshot(retry), [first]), [retry])
  assert.deepEqual(mergeMissionRuns(snapshot(first), [{ ...retry, attempt: 1 }]), [first])
  assert.deepEqual(mergeMissionRuns(snapshot(first), [{ ...retry, missionId: 'other' }]), [first])
})

test('pinning an evidence tab retains only the exact selected run across route changes', () => {
  const link = { id: first.id, missionId: first.missionId, projectId: 'project', attempt: 1 }
  const selected = { ...first, projectId: link.projectId, capabilities: ['guide'] }
  assert.equal(resolveRunTarget(link, selected), selected)
  assert.equal(resolveRunTarget(link), link)
  for (const patch of [{ attempt: 2 }, { attempt: undefined }, { id: 'other' }, { missionId: 'other' }, { projectId: 'other' }]) {
    assert.equal(resolveRunTarget(link, { ...selected, ...patch }), link)
  }
})

test('partial run events cannot mix attempts or reuse old evidence', () => {
  const update = (run, attempt) => applyRunEvent([run], 'run.updated', { runId: run.id, patch: { attempt, state: 'waiting' } })[0]
  assert.equal(update(retry, 1), retry)
  assert.equal(update(first, 2), first)
  assert.equal(update(retry, 2).state, 'waiting')
})
