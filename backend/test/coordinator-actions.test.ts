import assert from 'node:assert/strict'
import test from 'node:test'
import {
  alignProposal, nextActionState, parseCoordinatorTurnResult, type CoordinatorTurnExpectation,
} from '../src/coordinator-runtime/actions.js'

const expected: CoordinatorTurnExpectation = {
  missionId: 'MSN-1', inputSeq: 12, goalRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64),
  facts: [3, 4, 5], allowedKinds: ['request_plan_change', 'request_user_decision', 'advance_steps'],
}

function response(overrides: object = {}) {
  return JSON.stringify({
    version: 'PM/2', missionId: 'MSN-1', inputSeq: 12, goalRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64),
    summary: '旧报告后出现了新的范围变化，提议重新确认。',
    findings: [{ statement: '新增了移动端范围。', evidenceRefs: [4] }],
    actions: [{ proposalId: 'p1', kind: 'request_plan_change', subjectId: 'PLN-1', expectedRevision: 'b'.repeat(64),
      reason: '范围超出原计划。', evidenceRefs: [4, 5], expectedOutcome: '用户确认新的计划版本' }],
    questions: [],
    evidenceRefs: [3, 4],
    ...overrides,
  })
}

test('advisory PM/2 proposals validate version, watermark, allowed kinds and cited facts', () => {
  const parsed = parseCoordinatorTurnResult(response(), expected)
  assert.equal(parsed.version, 'PM/2')
  assert.equal(parsed.actions.length, 1)
  assert.equal(parsed.actions[0]!.state, 'proposed')
  assert.match(parsed.actions[0]!.commandId, /^CMD-[a-f0-9]{20}$/)
  assert.equal(alignProposal(parsed.actions[0]!, [{ kind: 'request_plan_change', subjectId: 'PLN-1',
    expectedRevision: 'b'.repeat(64) }]).alignment, 'matches_scheduler')
  assert.equal(alignProposal(parsed.actions[0]!, []).alignment, 'differs_from_scheduler')
  assert.equal(alignProposal(parsed.actions[0]!, [{ kind: 'request_plan_change', subjectId: 'PLN-1',
    expectedRevision: 'b'.repeat(64), applied: true }]).alignment, 'already_applied')
  for (const invalid of [
    response({ inputSeq: 11 }),
    response({ missionId: 'OTHER' }),
    response({ goalRevision: 'c'.repeat(64) }),
    response({ planRevision: 'd'.repeat(64) }),
    response({ evidenceRefs: [99] }),
    response({ findings: [{ statement: 'x', evidenceRefs: [99] }] }),
    response({ actions: [{ proposalId: 'p1', kind: 'request_plan_change', subjectId: 'PLN-1', expectedRevision: 'b'.repeat(64),
      reason: 'x', evidenceRefs: [99], expectedOutcome: 'y' }] }),
    response({ actions: [{ proposalId: 'p1', kind: 'delete_database', subjectId: 'PLN-1', expectedRevision: 'b'.repeat(64),
      reason: 'x', evidenceRefs: [4], expectedOutcome: 'y' }] }),
    response({ actions: [
      { proposalId: 'dup', kind: 'request_plan_change', subjectId: 'PLN-1', expectedRevision: 'b'.repeat(64),
        reason: 'x', evidenceRefs: [4], expectedOutcome: 'y' },
      { proposalId: 'dup', kind: 'advance_steps', subjectId: 'STP-1', expectedRevision: 'b'.repeat(64),
        reason: 'x', evidenceRefs: [4], expectedOutcome: 'y' },
    ] }),
    response({ actions: [{ proposalId: 'p1', kind: 'request_plan_change', subjectId: 'PLN-1', expectedRevision: 'b'.repeat(64),
      reason: 'x', evidenceRefs: [4], expectedOutcome: 'y', command: 'rm -rf' }] }),
    'not json',
  ]) {
    assert.throws(() => parseCoordinatorTurnResult(invalid, expected))
  }
  const restricted = parseCoordinatorTurnResult(response({ actions: [] }), { ...expected, allowedKinds: ['request_user_decision'] })
  assert.deepEqual(restricted.actions, [])
  assert.throws(() => parseCoordinatorTurnResult(response(), { ...expected, allowedKinds: ['request_user_decision'] }), /不允许的行动类型/)
})

test('action state machine only advances through recorded proposal outcomes', () => {
  assert.equal(nextActionState('proposed', 'accept'), 'accepted')
  assert.equal(nextActionState('accepted', 'dispatch'), 'dispatched')
  assert.equal(nextActionState('dispatched', 'observe'), 'observed')
  assert.equal(nextActionState('proposed', 'refuse'), 'refused')
  assert.equal(nextActionState('dispatched', 'lose'), 'unknown')
  assert.equal(nextActionState('dispatched', 'fail'), 'failed')
  for (const [state, event] of [['accepted', 'accept'], ['dispatched', 'accept'], ['refused', 'accept'],
    ['observed', 'dispatch'], ['proposed', 'dispatch']] as const) {
    assert.throws(() => nextActionState(state, event))
  }
})
