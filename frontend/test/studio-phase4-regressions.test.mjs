import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDecideAction,
  decisionChoices,
} from '../src/studio/views/decisionActions.ts'
import {
  profileRequestBlockReason,
  profileRequestSemanticsNote,
} from '../src/studio/pages/settings/profileRequestPolicy.ts'
import {
  automationActiveRunsNotice,
  automationFormalRunBlockReason,
  isAutomationRunActive,
} from '../src/studio/pages/automationUi.ts'

test('approval decisions render approve/reject choices and send decision + resolution', () => {
  const choices = decisionChoices('approval')
  assert.deepEqual(choices.map((choice) => choice.decision), ['approved', 'rejected'])
  assert.deepEqual(choices.map((choice) => choice.label), ['批准', '拒绝'])

  const approved = buildDecideAction({
    kind: 'approval',
    targetId: 'APR-1',
    resolution: '同意按计划执行',
    expectedConversationRevision: 4,
    decision: 'approved',
  })
  assert.equal(approved.ok, true)
  assert.deepEqual(approved.body, {
    action: 'decide',
    kind: 'approval',
    targetId: 'APR-1',
    decision: 'approved',
    resolution: '同意按计划执行',
    expectedConversationRevision: 4,
  })

  const rejected = buildDecideAction({
    kind: 'approval',
    targetId: 'APR-1',
    resolution: '拒绝：缺少回滚步骤',
    expectedConversationRevision: 4,
    decision: 'rejected',
  })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.body.decision, 'rejected')

  const missingDecision = buildDecideAction({
    kind: 'approval',
    targetId: 'APR-1',
    resolution: '说明',
    expectedConversationRevision: 4,
  })
  assert.equal(missingDecision.ok, false)
  assert.match(missingDecision.reason, /批准或拒绝/)

  const missingResolution = buildDecideAction({
    kind: 'approval',
    targetId: 'APR-1',
    resolution: '   ',
    expectedConversationRevision: 4,
    decision: 'approved',
  })
  assert.equal(missingResolution.ok, false)
  assert.match(missingResolution.reason, /审批说明/)
})

test('non-approval decisions keep the existing resolution-only decide payload', () => {
  for (const kind of ['case', 'message', 'decision']) {
    const choices = decisionChoices(kind)
    assert.equal(choices.length, 1)
    assert.equal(choices[0].decision, undefined)
    assert.equal(choices[0].label, '提交决定')
    const built = buildDecideAction({
      kind,
      targetId: `TGT-${kind}`,
      resolution: '已核对并接受',
      expectedConversationRevision: 2,
    })
    assert.equal(built.ok, true)
    assert.deepEqual(built.body, {
      action: 'decide',
      kind,
      targetId: `TGT-${kind}`,
      resolution: '已核对并接受',
      expectedConversationRevision: 2,
    })
    assert.equal('decision' in built.body, false)
  }
  const empty = buildDecideAction({
    kind: 'case',
    targetId: 'CASE-1',
    resolution: '',
    expectedConversationRevision: 1,
  })
  assert.equal(empty.ok, false)
})

test('profile request policy disables disabled profiles and out-of-scope bot projects', () => {
  assert.equal(
    profileRequestBlockReason(
      { kind: 'bot', enabled: true, projectIds: ['PRJ-1'] },
      { state: 'pending', projectId: 'PRJ-1' },
    ),
    null,
  )
  assert.match(
    profileRequestBlockReason(
      { kind: 'bot', enabled: false, projectIds: ['PRJ-1'] },
      { state: 'pending', projectId: 'PRJ-1' },
    ) ?? '',
    /角色已停用/,
  )
  assert.match(
    profileRequestBlockReason(
      { kind: 'bot', enabled: true, projectIds: ['PRJ-1'] },
      { state: 'pending', projectId: 'PRJ-2' },
    ) ?? '',
    /不在该 Bot 允许访问的项目范围内/,
  )
  assert.match(
    profileRequestBlockReason(
      { kind: 'agent', enabled: true },
      { state: 'answered' },
    ) ?? '',
    /已处理/,
  )
  assert.match(
    profileRequestSemanticsNote({ kind: 'agent', enabled: true, permission: 'read' }),
    /只读权限不会因此获得工程写权限/,
  )
})

test('automation UI blocks formal runs for disabled tasks and flags active runs', () => {
  assert.equal(
    automationFormalRunBlockReason({ automationsEnabled: true, itemEnabled: true }),
    null,
  )
  assert.match(
    automationFormalRunBlockReason({ automationsEnabled: true, itemEnabled: false }) ?? '',
    /任务已停用/,
  )
  assert.match(
    automationFormalRunBlockReason({ automationsEnabled: false, itemEnabled: true }) ?? '',
    /未开启自动化功能/,
  )
  assert.equal(isAutomationRunActive('queued'), true)
  assert.equal(isAutomationRunActive('running'), true)
  assert.equal(isAutomationRunActive('dispatching'), true)
  assert.equal(isAutomationRunActive('completed'), false)
  assert.equal(isAutomationRunActive('failed'), false)
  assert.equal(automationActiveRunsNotice(0), null)
  assert.match(automationActiveRunsNotice(2) ?? '', /2 条活动运行/)
})
