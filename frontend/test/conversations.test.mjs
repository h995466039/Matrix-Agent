import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attemptStateLabel,
  busyForRecipient,
  composerView,
  conversationHash,
  inputCanEdit,
  inputPreviewText,
  inputStateLabel,
  itemAuthorLabel,
  queueInputs,
  recipientLabel,
  requestedActionLabel,
  replyContextNotice,
  requestedActionPreview,
  steerCapability,
  targetAttemptForRecipient,
  unknownInputs,
} from '../src/features/conversations/model.ts'
import { readStationRoute, stationHash } from '../src/state/stationRoute.ts'

function baseView(overrides = {}) {
  return {
    conversation: { id: 'CNV-1', code: 'CNV-1', title: '为什么重复下单', state: 'active', revision: 2 },
    members: [{ id: 'MEM-1', conversationId: 'CNV-1', projectId: 'P1', projectCode: 'WEB', projectName: 'Web', customAgentId: null, displayName: 'Web', roleLabel: 'WEB', state: 'active', createdAt: '1', updatedAt: '1' }],
    phase: 'investigate', phaseLabel: '只读调查', phaseLabelEn: 'Read-only investigation',
    inputs: [], activeHoldId: null, dispatchControl: null, attempts: [], activeAttemptIds: [],
    bindings: [], items: [], itemHighWater: 0, itemsHasMore: false, missions: [], attachments: [], recovery: [],
    unreadBoundary: 0, readAnchor: null,
    capabilities: { canEdit: true, canSend: true, canStop: false, canPause: true, canResume: false, canCancel: true },
    ...overrides,
  }
}

const piDescriptor = {
  harness: 'PI', version: '1.8.0', executableDigest: 'x', protocol: 'pi-rpc-jsonl',
  capabilities: {
    streaming: 'token', publicOutput: 'supported', activity: 'supported', nativeSteer: 'supported',
    nativeFollowUp: 'supported', cooperativeInterrupt: 'supported', continueNativeSession: 'supported',
    toolApprovals: 'unsupported', enforcedReadOnly: 'supported',
    attachments: { input: { afterTurn: { file: 'unverified', image: 'unverified' }, steer: { file: 'unverified', image: 'unverified' } }, output: { file: 'unverified', image: 'unverified' } },
  },
  hostCapabilities: { hostQueue: 'supported', hostStop: 'supported', dispatchPause: 'supported' },
  probe: { state: 'ok', checkedAt: '1' },
}

test('V5 routes: #/ is conversation home, #/conversations/:id round-trips and old routes stay unchanged', () => {
  assert.deepEqual(readStationRoute('#/'), { page: 'conversations' })
  assert.deepEqual(readStationRoute('#/conversations'), { page: 'conversations' })
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc'), { page: 'conversations', conversation: 'CNV-abc' })
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc?view=team'), { page: 'conversations', conversation: 'CNV-abc', conversationView: 'team' })
  assert.equal(readStationRoute('#/conversations/CNV-abc?view=site').invalid, true)
  assert.equal(readStationRoute('#/conversations/CNV-abc?view=team&view=delivery').invalid, true)
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc?surface=collaboration&lens=list&node=step%3AS1'), {
    page: 'conversations', conversation: 'CNV-abc', collabSurface: 'collaboration', collabLens: 'list', collabNode: 'step:S1',
  })
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc?at=42'), {
    page: 'conversations', conversation: 'CNV-abc', conversationAt: '42',
  })
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc?surface=conversation&at=42'), {
    page: 'conversations', conversation: 'CNV-abc', collabSurface: 'conversation', conversationAt: '42',
  })
  assert.deepEqual(readStationRoute('#/conversations/CNV-abc?surface=collaboration&lens=list&at=42'), {
    page: 'conversations', conversation: 'CNV-abc', collabSurface: 'collaboration', collabLens: 'list', conversationAt: '42',
  })
  assert.equal(readStationRoute('#/conversations/CNV-abc?lens=star&at=42').invalid, true)
  assert.equal(readStationRoute('#/conversations/CNV-abc?view=team&at=42').invalid, true)
  assert.equal(readStationRoute('#/conversations/CNV-abc?lens=star').invalid, true)
  assert.equal(readStationRoute('#/conversations/CNV-abc?surface=collaboration&lens=grid').invalid, true)
  assert.deepEqual(stationHash({
    page: 'conversations', conversation: 'CNV-abc', collabSurface: 'collaboration', collabLens: 'swarm', collabNode: 'member:M1',
  }), '#/conversations/CNV-abc?surface=collaboration&lens=swarm&node=member%3AM1')
  assert.equal(stationHash({
    page: 'conversations', conversation: 'CNV-abc', conversationAt: '42',
  }), '#/conversations/CNV-abc?at=42')
  assert.equal(stationHash({
    page: 'conversations', conversation: 'CNV-abc', collabSurface: 'collaboration', collabLens: 'list', conversationAt: '42',
  }), '#/conversations/CNV-abc?surface=collaboration&lens=list&at=42')
  assert.equal(readStationRoute('#/unknown'), undefined)
  assert.deepEqual(readStationRoute('#/now?mission=login'), { page: 'now', mission: 'login' })
  assert.equal(stationHash({ page: 'conversations' }), '#/conversations')
  assert.equal(stationHash({ page: 'conversations', conversation: 'CNV-abc' }), '#/conversations/CNV-abc')
  assert.equal(conversationHash('CNV-abc'), '#/conversations/CNV-abc')
  assert.equal(conversationHash(), '#/')
})

test('composer timing is honest: unsupported steer blocks without silently downgrading, busy default is after_turn', () => {
  const idle = baseView()
  const idleSteer = composerView({
    busy: false, conversationState: 'active', requestedRecipient: { mode: 'auto' }, requestedAction: 'ask',
    requestedTiming: 'steer', steer: { supported: false, reason: '当前没有正在执行的尝试。' }, body: '查一下', submitting: false,
  }, 'zh')
  assert.equal(idleSteer.canSubmit, false)
  assert.match(idleSteer.blockedReason, /本轮结束后/)

  const busy = baseView({
    activeAttemptIds: ['ATT-1'],
    attempts: [{ id: 'ATT-1', runId: 'RUN-1', attemptNo: 1, conversationId: 'CNV-1', memberId: 'MEM-1', projectId: 'P1', bindingId: 'BND-1', harness: 'PI', protocol: 'pi-rpc-jsonl', engineVersion: '1.8.0', configSnapshot: {}, worktree: '', baseCommit: '', headCommit: null, outcome: 'pending', recoveryState: 'none', recoveryReviewState: 'none', recoveryRevision: 0, leaseOwner: null, leaseUntil: null, generation: 1, pid: null, startedAt: '1', endedAt: null, lastHeartbeatAt: null, progressAt: null, lastOutputAt: null, createdAt: '1', updatedAt: '1' }],
  })
  const steer = steerCapability(busy, [piDescriptor])
  assert.equal(steer.supported, true)
  const queued = composerView({
    busy: true, conversationState: 'active', requestedRecipient: { mode: 'auto' }, requestedAction: 'investigate',
    requestedTiming: 'auto', steer, body: '补充问题', submitting: false,
  }, 'zh')
  assert.equal(queued.effectiveTiming, 'after_turn')
  assert.equal(queued.timingLabel, '本轮结束后')
  assert.equal(queued.sendLabel, '本轮结束后发送')
  assert.equal(queued.canSubmit, true)

  const steered = composerView({
    busy: true, conversationState: 'active', requestedRecipient: { mode: 'auto' }, requestedAction: 'ask',
    requestedTiming: 'steer', steer, body: '插话', submitting: false,
  }, 'zh')
  assert.equal(steered.effectiveTiming, 'steer')
  assert.equal(steered.sendLabel, '立即插话')
  assert.equal(steered.canSubmit, true)

  const unsupported = steerCapability(busy, [{ ...piDescriptor, capabilities: { ...piDescriptor.capabilities, nativeSteer: 'unsupported' } }])
  assert.equal(unsupported.supported, false)
  assert.match(unsupported.reason, /本轮结束后/)
  const blocked = composerView({
    busy: true, conversationState: 'active', requestedRecipient: { mode: 'auto' }, requestedAction: 'ask',
    requestedTiming: 'steer', steer: unsupported, body: '插话', submitting: false,
  }, 'zh')
  assert.equal(blocked.canSubmit, false)
  assert.match(blocked.blockedReason, /不支持/)
  assert.equal(blocked.effectiveTiming, 'steer')

  const canceled = composerView({
    busy: false, conversationState: 'canceled', requestedRecipient: { mode: 'auto' }, requestedAction: 'ask',
    requestedTiming: 'auto', steer: { supported: false, reason: '' }, body: '还能发吗', submitting: false,
  }, 'en')
  assert.equal(canceled.canSubmit, false)
  assert.match(canceled.blockedReason, /read-only/)
})

test('queue projection distinguishes accepted/queued/delivered/applied/unknown and editability', () => {
  const inputs = [
    { id: 'I1', conversationId: 'CNV-1', clientId: 'c1', author: 'user', body: '第一条'.repeat(30), attachmentIds: [], recipient: { mode: 'auto' }, requestedAction: 'ask', requestedTiming: 'auto', effectiveTiming: 'after_turn', contextRefs: [], expectedRevision: {}, state: 'queued', reason: '', revision: 2, deliveryStage: 'idle', deliveryMethod: null, deliveryGeneration: 0, handoffStartedAt: null, deliveredAttemptId: null, retryOf: null, createdAt: '1', updatedAt: '1', deliveredAt: null, appliedAt: null, settledAt: null },
    { id: 'I2', conversationId: 'CNV-1', clientId: 'c2', author: 'user', body: '已送入', attachmentIds: [], recipient: { mode: 'member', memberId: 'MEM-1' }, requestedAction: 'ask', requestedTiming: 'steer', effectiveTiming: 'steer', contextRefs: [], expectedRevision: {}, state: 'delivered', reason: '', revision: 3, deliveryStage: 'idle', deliveryMethod: 'native_steer', deliveryGeneration: 1, handoffStartedAt: null, deliveredAttemptId: 'ATT-1', retryOf: null, createdAt: '2', updatedAt: '2', deliveredAt: '2', appliedAt: null, settledAt: null },
    { id: 'I3', conversationId: 'CNV-1', clientId: 'c3', author: 'user', body: '未知', attachmentIds: [], recipient: { mode: 'auto' }, requestedAction: 'ask', requestedTiming: 'auto', effectiveTiming: 'after_turn', contextRefs: [], expectedRevision: {}, state: 'unknown', reason: '交接响应丢失', revision: 4, deliveryStage: 'idle', deliveryMethod: 'native_steer', deliveryGeneration: 1, handoffStartedAt: null, deliveredAttemptId: 'ATT-1', retryOf: null, createdAt: '3', updatedAt: '3', deliveredAt: null, appliedAt: null, settledAt: null },
    { id: 'I4', conversationId: 'CNV-1', clientId: 'c4', author: 'user', body: '已应用', attachmentIds: [], recipient: { mode: 'auto' }, requestedAction: 'ask', requestedTiming: 'auto', effectiveTiming: 'immediate', contextRefs: [], expectedRevision: {}, state: 'applied', reason: '', revision: 2, deliveryStage: 'idle', deliveryMethod: 'host_attempt', deliveryGeneration: 1, handoffStartedAt: null, deliveredAttemptId: 'ATT-0', retryOf: null, createdAt: '4', updatedAt: '4', deliveredAt: '4', appliedAt: '4', settledAt: null },
  ]
  const view = baseView({ inputs })
  assert.deepEqual(queueInputs(view).map((entry) => entry.id), ['I1', 'I2', 'I3'])
  assert.deepEqual(unknownInputs(view).map((entry) => entry.id), ['I3'])
  assert.equal(inputCanEdit(view, inputs[0]), true)
  assert.equal(inputCanEdit(view, inputs[1]), false)
  assert.equal(inputCanEdit(view, inputs[2]), false)
  assert.equal(inputCanEdit({ ...view, conversation: { ...view.conversation, state: 'canceled' } }, inputs[0]), false)
  assert.equal(inputStateLabel('delivered', 'zh'), '已送入当前任务')
  assert.equal(inputStateLabel('applied', 'zh'), '已进入工作')
  assert.equal(inputStateLabel('unknown', 'zh'), '结果未知')
  assert.equal(inputPreviewText(inputs[0], 12).endsWith('…'), true)
  assert.equal(recipientLabel({ mode: 'member', memberId: 'MEM-1' }, view.members, 'zh'), 'WEB')
  assert.equal(recipientLabel({ mode: 'auto' }, view.members, 'en'), 'Auto')
  assert.equal(attemptStateLabel('canceled', 'zh'), '已停止')
  assert.match(requestedActionPreview('message', 'zh'), /不自动创建执行回合/)
  assert.equal(requestedActionLabel('plan', 'zh'), '只做方案')
  assert.match(requestedActionPreview('plan', 'en'), /without replacing the current plan/)
  const planOnly = composerView({
    busy: false, conversationState: 'active', requestedRecipient: { mode: 'auto' }, requestedAction: 'plan',
    requestedTiming: 'auto', steer: { supported: false, reason: '' }, body: '整理方案', submitting: false,
  }, 'zh')
  assert.equal(planOnly.sendLabel, '生成方案草案')
})

test('multi-repo composer targets the selected member attempt instead of the first global attempt', () => {
  const members = [
    ...baseView().members,
    { id: 'MEM-2', conversationId: 'CNV-1', projectId: 'P2', projectCode: 'PAY', projectName: 'Pay', customAgentId: null, displayName: 'Pay', roleLabel: 'PAY', state: 'active', createdAt: '1', updatedAt: '1' },
  ]
  const attempt = (id, memberId, projectId, outcome = 'pending') => ({
    id, runId: `RUN-${id}`, attemptNo: 1, conversationId: 'CNV-1', memberId, projectId, bindingId: null,
    harness: 'PI', protocol: 'pi-rpc-jsonl', engineVersion: '1.8.0', configSnapshot: {}, worktree: '', baseCommit: '',
    headCommit: null, outcome, recoveryState: 'none', recoveryReviewState: 'none', recoveryRevision: 0,
    leaseOwner: null, leaseUntil: null, generation: 1, pid: null, startedAt: '1', endedAt: null,
    lastHeartbeatAt: null, progressAt: null, lastOutputAt: null, createdAt: '1', updatedAt: '1',
  })
  const view = baseView({
    members,
    attempts: [attempt('ATT-1', 'MEM-1', 'P1'), attempt('ATT-2', 'MEM-2', 'P2')],
    activeAttemptIds: ['ATT-1', 'ATT-2'],
  })
  assert.equal(targetAttemptForRecipient(view, { mode: 'member', memberId: 'MEM-2' })?.id, 'ATT-2')
  assert.equal(busyForRecipient(view, { mode: 'member', memberId: 'MEM-2' }), true)
  assert.equal(steerCapability(view, [piDescriptor], { mode: 'auto' }).supported, false)
  assert.match(steerCapability(view, [piDescriptor], { mode: 'auto' }).reason, /选择具体成员/)
  assert.equal(steerCapability(view, [piDescriptor], { mode: 'member', memberId: 'MEM-2' }).supported, true)

  const onlyFirstBusy = baseView({
    members,
    attempts: [attempt('ATT-1', 'MEM-1', 'P1')],
    activeAttemptIds: ['ATT-1'],
  })
  assert.equal(busyForRecipient(onlyFirstBusy, { mode: 'member', memberId: 'MEM-2' }), false)
  assert.equal(steerCapability(onlyFirstBusy, [piDescriptor], { mode: 'member', memberId: 'MEM-2' }).supported, false)
  assert.match(steerCapability(onlyFirstBusy, [piDescriptor], { mode: 'member', memberId: 'MEM-2' }).reason, /可直接发送/)
})

test('reply context markers and member attribution are explicit', () => {
  const members = baseView().members
  assert.equal(replyContextNotice({ sourceType: 'attempt_reply', payload: { contextMode: 'rebuilt', contextNotice: '上下文由 Matrix 重建' } }, 'zh'), '上下文由 Matrix 重建')
  assert.equal(replyContextNotice({ sourceType: 'attempt_reply', payload: { contextMode: 'native' } }, 'en'), 'Native session continued')
  assert.equal(replyContextNotice({ sourceType: 'user_input', payload: {} }, 'zh'), null)
  assert.equal(itemAuthorLabel({ authorRef: 'member:MEM-1', payload: {} }, members, 'zh'), 'WEB')
  assert.equal(itemAuthorLabel({ authorRef: 'user', payload: {} }, members, 'zh'), '你')
  assert.equal(itemAuthorLabel({ authorRef: 'system', payload: {} }, members, 'en'), 'Matrix')
})
