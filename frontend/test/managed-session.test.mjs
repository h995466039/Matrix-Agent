import assert from 'node:assert/strict'
import test from 'node:test'
import { canSendManaged, canSendSpace, caseSource, mergeManagedPage, pendingReceipt, reviewedAuthorization } from '../src/state/managedSession.ts'
import { readStationRoute, stationHash } from '../src/state/stationRoute.ts'

const missionId = 'login'
const authorization = { planId: 'plan', planVersion: 3, digest: 'full-approval-digest', authorized: false }
const authorize = { kind: 'authorize', digest: authorization.digest }
const ask = { kind: 'ask', text: 'Is it done?' }
const mission = { id: missionId, managed: true, phase: 'planned', status: 'planned', intent: 'build' }
const plan = { id: authorization.planId, version: authorization.planVersion, missionId, state: 'aligned' }
const snapshot = { mission, plan, managedDigest: authorization.digest }

function page(sequences, hasMore = false, highWater = 200) {
  return { missionId, entries: sequences.map(seq => ({ seq, body: `entry ${seq}` })), highWater, hasMore, authorization }
}

test('space conversation deep links have one unambiguous space and never substitute a mission scope', () => {
  const route = { page: 'coordinator', space: 'commerce & payments' }
  assert.deepEqual(readStationRoute(stationHash(route)), route)
  for (const link of ['#/coordinator', '#/coordinator?space=one&space=two', '#/coordinator?space=one&mission=task']) {
    assert.equal(readStationRoute(link).invalid, true)
  }
})

test('managed task deep links may address only chat, site or delivery on a concrete mission', () => {
  for (const view of ['chat', 'site', 'delivery']) {
    const route = { page: 'missions', mission: 'login', view }
    assert.deepEqual(readStationRoute(stationHash(route)), route)
  }
  for (const link of ['#/missions?mission=login&view=phone', '#/missions?mission=login&view=chat&view=site',
    '#/missions?view=site', '#/now?mission=login&view=site']) {
    assert.equal(readStationRoute(link).invalid, true)
  }
  assert.deepEqual(readStationRoute('#/missions?mission=login'), { page: 'missions', mission: 'login' })
})

test('case links resolve only an exact attempt of a participating project in this mission', () => {
  const item = { missionId, requesterProjectId: 'web', targetProjectId: 'auth' }
  const event = { runId: 'answer', attempt: 2 }
  const turn = { missionId, projectId: 'auth', id: 'answer', attempt: 2 }
  const unrelated = [{ ...turn, missionId: 'other' }, { ...turn, projectId: 'unrelated' }, { ...turn, attempt: 3 }]
  assert.equal(caseSource(item, event, unrelated), undefined)
  assert.equal(caseSource(item, { ...event, attempt: undefined }, [turn]), undefined)
  assert.equal(caseSource(item, event, [...unrelated, turn]), turn)
})

test('space sessions reject cross-scope responses and task commands while allowing new questions after failure', () => {
  const current = { spaceId: missionId, entries: [], highWater: 0, hasMore: false }
  const failed = { ...current, job: { id: 'space-job', state: 'failed' } }
  assert.throws(() => mergeManagedPage(missionId, undefined, current), /Wrong/)
  assert.throws(() => mergeManagedPage(`space:${missionId}`, undefined, page([1])), /Wrong/)
  assert.equal(canSendSpace(authorize, missionId, current), false)
  assert.equal(canSendSpace(ask, 'other', current), false)
  assert.equal(canSendSpace(ask, missionId, { ...current, job: { state: 'running' } }), false)
  assert.equal(canSendSpace(ask, missionId, failed), true)
  assert.equal(canSendSpace({ kind: 'retry', jobId: 'space-job' }, missionId, failed), true)
  assert.equal(canSendSpace({ kind: 'retry', jobId: 'stale' }, missionId, failed), false)
})

test('coordinator pagination preserves known history, suppresses replay and is independent of global sequence holes', () => {
  const recent = page([12, 80], true)
  const earlier = mergeManagedPage(missionId, recent, page([1, 5, 12]), true)
  assert.equal(earlier.hasMore, false)
  const current = mergeManagedPage(missionId, earlier, page([80, 141], true))
  assert.deepEqual(current.entries.map(entry => entry.seq), [1, 5, 12, 80, 141])
  assert.equal(current.hasMore, false)
  const active = mergeManagedPage(missionId, current, { ...page([80, 141], true), job: { id: 'job', state: 'running' } })
  assert.equal(active.entries, current.entries)
  assert.equal(active.job.id, 'job')
  const disconnected = mergeManagedPage(missionId, active, page([180, 190], true))
  assert.equal(disconnected.hasMore, true)
  assert.deepEqual(disconnected.entries.map(entry => entry.seq), [180, 190])
})

test('a response from an old mission, stale watermark or stalled cursor never replaces the managed session', () => {
  const current = page([90])
  assert.throws(() => mergeManagedPage('other', undefined, current), /Wrong/)
  assert.throws(() => mergeManagedPage(missionId, current, { ...current, missionId: 'other' }), /Wrong/)
  assert.throws(() => mergeManagedPage(missionId, current, page([20], false, 50)), /Stale/)
  assert.throws(() => mergeManagedPage(missionId, current, page([90], true), true), /stalled/)
})

test('authorization binds the entire digest, mission and exact aligned plan, and blocks dispatch on hold', () => {
  const current = page([1])
  assert.equal(canSendManaged(authorize, snapshot, current), true)
  for (const changed of [null, { ...snapshot, managedDigest: undefined }, { ...snapshot, managedDigest: `${authorization.digest}-edited` },
    { ...snapshot, mission: { ...mission, managed: false } }, { ...snapshot, mission: { ...mission, intent: 'review' } },
    { ...snapshot, mission: { ...mission, id: 'other' } }, { ...snapshot, plan: { ...plan, missionId: 'other' } },
    { ...snapshot, plan: { ...plan, id: 'updated' } }, { ...snapshot, plan: { ...plan, state: 'aligning' } },
    { ...snapshot, plan: { ...plan, version: 4 } }]) {
    assert.equal(reviewedAuthorization(changed, current), undefined)
    assert.equal(canSendManaged(authorize, changed, current), false)
  }
  assert.equal(canSendManaged({ ...authorize, digest: 'short' }, snapshot, current), false)
  assert.equal(canSendManaged(authorize, snapshot, { ...current, authorization: { ...authorization, authorized: true } }), false)
  assert.equal(canSendManaged(authorize, snapshot, { ...current, decisions: [{ id: 'pending' }] }), false)
  assert.equal(canSendManaged(authorize, { ...snapshot, mission: { ...mission, dispatchHold: { id: 'hold' } } }, current), false)
  assert.equal(canSendManaged(authorize, { ...snapshot, mission: { ...mission, status: 'completed' } }, current), false)
  for (const phase of ['implementing', 'verifying', 'reworking']) {
    const started = { ...snapshot, mission: { ...mission, phase } }
    assert.equal(canSendManaged(authorize, started, current), false)
    assert.equal(canSendManaged(authorize, started, { ...current, authorization: { ...authorization, renewal: true } }), true)
  }
})

test('a pending or failed turn blocks both ask and authorization; only the named failed job can be retried', () => {
  const retry = { kind: 'retry', jobId: 'job' }
  for (const state of ['queued', 'running', 'failed']) {
    const session = { ...page([1]), job: { id: 'job', state } }
    assert.equal(canSendManaged(ask, snapshot, session), false)
    assert.equal(canSendManaged(authorize, snapshot, session), false)
    assert.equal(canSendManaged(retry, snapshot, session), state === 'failed')
    assert.equal(canSendManaged({ ...retry, jobId: 'other' }, snapshot, session), false)
  }
  assert.equal(canSendManaged(ask, { ...snapshot, mission: { ...mission, phase: 'canceled' } }, page([1])), false)
  assert.equal(canSendManaged(ask, { ...snapshot, mission: { ...mission, phase: 'completed' } }, page([1])), true)
  assert.equal(canSendManaged({ ...ask, text: '   ' }, snapshot, page([1])), false)
  assert.equal(canSendManaged({ ...ask, text: 'a'.repeat(4001) }, snapshot, page([1])), false)
})

test('an uncertain retry uses the same receipt; changed payloads and new questions use fresh keys', () => {
  const pending = pendingReceipt(ask)
  assert.equal(pendingReceipt(ask, pending), pending)
  assert.notEqual(pendingReceipt({ ...ask, text: 'Other' }, pending).key, pending.key)
  assert.notEqual(pendingReceipt(ask).key, pending.key)
  const creation = { kind: 'create', text: 'Map the accounts feature', intent: 'research' }
  const submitted = pendingReceipt(creation)
  assert.equal(pendingReceipt(creation, submitted), submitted)
  assert.notEqual(pendingReceipt({ ...creation, intent: 'build' }, submitted).key, submitted.key)
})

test('coordinator decisions require a ready matching digest, an idle job and a non-empty response up to 2000 characters', () => {
  const decide = { kind: 'decide', id: 'revision', decision: 'answer', text: 'Use UTC' }
  const decision = { id: decide.id, ready: true, budget: null }
  const session = { ...page([1]), decisions: [decision] }
  assert.equal(canSendManaged(decide, snapshot, session), true)
  assert.equal(canSendSpace(decide, 'one', { spaceId: 'one' }), false)
  assert.equal(canSendManaged({ ...decide, id: 'stale' }, snapshot, session), false)
  assert.equal(canSendManaged({ ...decide, text: '   ' }, snapshot, session), false)
  assert.equal(canSendManaged({ ...decide, text: 'x'.repeat(2001) }, snapshot, session), false)
  assert.equal(canSendManaged(decide, snapshot, { ...session, decisions: [{ ...decision, ready: false }] }), false)
  for (const state of ['queued', 'running', 'failed']) {
    assert.equal(canSendManaged(decide, snapshot, { ...session, job: { state } }), false)
  }
  for (const budget of [null, 'turn', 'round']) {
    const pending = { ...session, decisions: [{ ...decision, budget }] }
    assert.equal(canSendManaged(decide, snapshot, pending), budget === null)
    assert.equal(canSendManaged({ ...decide, decision: 'approve' }, snapshot, pending), !!budget)
    assert.equal(canSendManaged({ ...decide, decision: 'reject' }, snapshot, pending), true)
  }
})

test('takeover commands bind one active project revision and its opaque token without URL or text leakage', () => {
  const takeover = {
    projectId: 'web', projectCode: 'WEB', executor: 'Engineer · PI', running: [], queued: ['RUN-1'],
    dependencies: ['AUTH'], revision: 'a'.repeat(64),
  }
  const session = { ...page([1]), takeovers: [takeover] }
  const start = { kind: 'takeover', projectId: 'web', revision: takeover.revision }
  const token = '11111111-1111-4111-8111-111111111111'
  const active = { ...session, takeovers: [{ ...takeover, active: { token, startedAt: '2026-12-19T00:00:00.000Z', notes: 0, changed: false } }] }
  const note = { kind: 'project_note', projectId: 'web', token, text: '公共说明' }
  const handback = { kind: 'handback', projectId: 'web', token, revision: takeover.revision }
  assert.equal(canSendManaged(start, snapshot, session), true)
  assert.equal(canSendManaged(start, snapshot, active), false)
  assert.equal(canSendManaged({ ...start, projectId: 'api' }, snapshot, session), false)
  assert.equal(canSendManaged({ ...start, revision: 'b'.repeat(64) }, snapshot, session), false)
  assert.equal(canSendManaged({ kind: 'project_note', projectId: 'web', token: 'stale', text: 'x' }, snapshot, active), false)
  assert.equal(canSendManaged({ ...note, text: '   ' }, snapshot, active), false)
  assert.equal(canSendManaged({ ...note, text: 'x'.repeat(2001) }, snapshot, active), false)
  assert.equal(canSendManaged(note, snapshot, active), true)
  assert.equal(canSendManaged(handback, snapshot, active), true)
  assert.equal(canSendManaged({ ...handback, revision: 'b'.repeat(64) }, snapshot, active), false)
  assert.equal(canSendManaged(handback, snapshot, active), true)
  assert.equal(canSendManaged(ask, snapshot, active), false)
  assert.equal(canSendManaged(ask, snapshot, session), true)
  assert.equal(canSendManaged(handback, { ...snapshot, mission: { ...mission, phase: 'canceled' } }, active), false)
  assert.equal(canSendManaged(note, snapshot, { ...active, job: { id: 'job', state: 'running' } }), true)
})
