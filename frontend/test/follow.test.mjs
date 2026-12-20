import test from 'node:test'
import assert from 'node:assert/strict'
import {
  followKey, followTargetFromRun, memberBand, memberStatus, nextFollowAttempt, sameFollowAttempt,
} from '../src/components/warroom/followModel.ts'

const run = (overrides = {}) => ({
  id: 'RUN-A', attempt: 1, projectId: 'P-API', projectCode: 'API', startedAt: '2026-12-19T10:00:00.000Z',
  harness: 'PI', state: 'running', turnKind: 'work', ...overrides,
})

test('following keeps an exact attempt and offers a newer attempt without switching into it', () => {
  const target = followTargetFromRun(run({ attempt: 2, id: 'RUN-A' }))
  assert.equal(followKey(target), 'RUN-A:2')
  assert.equal(sameFollowAttempt(target, run({ attempt: 2 })), true)
  assert.equal(sameFollowAttempt(target, run({ attempt: 3 })), false)
  const runs = [run({ attempt: 3, startedAt: '2026-12-19T10:05:00.000Z' }),
    run({ attempt: 2, startedAt: '2026-12-19T10:01:00.000Z' }),
    run({ id: 'RUN-B', projectCode: 'WEB', attempt: 1, startedAt: '2026-12-19T10:02:00.000Z' })]
  const newer = nextFollowAttempt(target, runs)
  assert.equal(newer?.id, 'RUN-A')
  assert.equal(newer?.attempt, 3)
  assert.equal(target.attempt, 2, 'detecting attempt 3 must not mutate the followed attempt')
  assert.equal(nextFollowAttempt(target, runs.filter(item => item.projectCode === 'WEB')), undefined)
})

test('a newer run for the same project is detected by identity and start time', () => {
  const target = followTargetFromRun(run({ id: 'RUN-A', attempt: 1, startedAt: '2026-12-19T10:00:00.000Z' }))
  const newer = nextFollowAttempt(target, [
    run({ id: 'RUN-OLD', attempt: 1, startedAt: '2026-12-19T09:00:00.000Z' }),
    run({ id: 'RUN-B', attempt: 1, startedAt: '2026-12-19T10:30:00.000Z' }),
    run({ id: 'RUN-C', attempt: 1, startedAt: '2026-12-19T11:00:00.000Z' }),
  ])
  assert.equal(newer?.id, 'RUN-B', 'the earliest newer attempt is offered')
  assert.equal(followKey(followTargetFromRun(newer)), 'RUN-B:1')
})

test('member band exposes at most five desktop members and counts the overflow', () => {
  assert.deepEqual(memberBand(['API', 'WEB', 'AUTH']), { visible: ['API', 'WEB', 'AUTH'], hidden: [] })
  const twelve = Array.from({ length: 12 }, (_, index) => `P${index + 1}`)
  const band = memberBand([...twelve, 'p1'])
  assert.equal(band.visible.length, 5)
  assert.equal(band.hidden.length, 7)
  assert.equal(new Set([...band.visible, ...band.hidden]).size, 12)
})

test('member status uses evidence: takeover, running, queued and accepted steps are distinct', () => {
  assert.equal(memberStatus({ locale: 'zh', takeover: true, turn: run(), stepCount: 1, acceptedSteps: 1 }).label, '已接管')
  assert.equal(memberStatus({ locale: 'zh', takeover: false, turn: run(), stepCount: 2, acceptedSteps: 0 }).tone, 'live')
  assert.equal(memberStatus({ locale: 'zh', takeover: false, turn: run({ state: 'queued' }), stepCount: 2, acceptedSteps: 0 }).label, '排队中')
  assert.equal(memberStatus({ locale: 'zh', takeover: false, turn: run({ state: 'completed' }), stepCount: 2, acceptedSteps: 2 }).tone, 'verified')
  assert.equal(memberStatus({ locale: 'zh', takeover: false, turn: undefined, stepCount: 0, acceptedSteps: 0 }).label, '尚未派发')
  assert.equal(memberStatus({ locale: 'en', takeover: false, turn: run({ state: 'failed' }), stepCount: 0, acceptedSteps: 0 }).tone, 'failed')
})
