import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRecoveryAction } from '../src/collaboration/build-recovery.js'

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    mission: {
      intent: 'build',
      phase: 'implementing',
      status: 'watching',
      dispatchHold: undefined,
      ...overrides,
    },
    steps: [],
    plan: { id: 'plan-1', state: 'aligned' },
    turns: [],
    escalations: [],
    pendingQuestions: [],
    assignment: undefined,
    verifications: [],
    decisions: [],
  }
}

test('build recovery only offers a safe continuation for idle unfinished work', () => {
  const action = buildRecoveryAction({
    ...snapshot(),
    steps: [{ projectCode: 'API', state: 'pending', acceptanceState: 'pending' }],
  } as never)
  assert.equal(action?.kind, 'continue_mission')
  assert.equal(action?.enabled, true)
})

test('build recovery refuses to bypass human gates', () => {
  const action = buildRecoveryAction({
    ...snapshot(),
    steps: [{ projectCode: 'API', state: 'pending', acceptanceState: 'pending' }],
    pendingQuestions: [{ state: 'pending' }],
  } as never)
  assert.equal(action, undefined)
})

test('build recovery lists only steps whose dependencies are done or explicitly waived', () => {
  const steps = [
    { id: 'api', projectCode: 'API', state: 'done', acceptanceState: 'accepted' },
    { id: 'docs', projectCode: 'DOCS', state: 'canceled', acceptanceState: 'waived' },
    { id: 'web', projectCode: 'WEB', state: 'pending', dependsOn: ['api', 'docs'] },
    { id: 'cli', projectCode: 'CLI', state: 'ready', dependsOn: ['web'] },
  ]
  const action = buildRecoveryAction({ ...snapshot(), steps } as never)
  assert.match(action?.reason ?? '', /WEB/)
  assert.doesNotMatch(action?.reason ?? '', /CLI/)
  assert.equal(buildRecoveryAction({ ...snapshot(), steps: steps.slice(1) } as never), undefined)
  assert.equal(buildRecoveryAction({ ...snapshot(), steps: [] } as never), undefined)
})

test('continuation is unavailable during holds, reviews, unconfirmed assignments or unfinished finalization', () => {
  const current = snapshot({ phase: 'verifying' })
  const steps = [{ projectCode: 'WEB', state: 'done', acceptanceState: 'accepted' }]
  for (const blocker of [
    { mission: { ...current.mission, dispatchHold: { id: 'hold' } } },
    { mission: { ...current.mission, activeRuns: 1 } },
    { escalations: [{ state: 'pending' }] },
    { decisions: [{ state: 'needs_human' }] },
    { assignment: { confirmation: { state: 'bound' } } },
    { assignment: { startedAt: '2025-01-01', confirmation: { state: 'invalidated' } } },
    { turns: [{ state: 'completed', turnState: 'review' }] },
    { turns: [{ state: 'completed', finalization: { state: 'retrying' } }] },
    { verifications: [{ planId: 'plan-1', scope: 'interface', state: 'needs_human' }] },
  ]) {
    assert.equal(buildRecoveryAction({ ...current, steps, ...blocker } as never), undefined, JSON.stringify(blocker))
  }
})

test('verification recovery calls out a missing repository report', () => {
  const action = buildRecoveryAction({
    ...snapshot({ phase: 'verifying' }),
    steps: [{ projectCode: 'API', state: 'done', acceptanceState: 'accepted' }, { projectCode: 'WEB', state: 'done', acceptanceState: 'accepted' }],
    verifications: [{ planId: 'plan-1', scope: 'repo', subject: 'API', state: 'passed' }],
  } as never)
  assert.equal(action?.kind, 'continue_mission')
  assert.match(action?.reason ?? '', /WEB/)
})

test('verification recovery does not turn a failed report into an automatic retry', () => {
  const action = buildRecoveryAction({
    ...snapshot({ phase: 'verifying' }),
    steps: [{ projectCode: 'API', state: 'done', acceptanceState: 'accepted' }],
    verifications: [{ planId: 'plan-1', scope: 'repo', subject: 'API', state: 'failed' }],
  } as never)
  assert.equal(action, undefined)
})
