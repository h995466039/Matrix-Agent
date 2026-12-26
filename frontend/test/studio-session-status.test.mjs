import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_STATUSES,
  SESSION_STATUS_META,
  deriveSessionStatus,
  hasActiveGeneration,
  pendingApprovalCountsById,
  sessionStatusInfo,
  sessionStatusMeta,
} from '../src/studio/shell/sessionStatus.ts'

function generation(state, overrides = {}) {
  return {
    id: `GEN-${state}`,
    turnId: 'TURN-1',
    itemId: 'ITEM-1',
    retryOf: null,
    revision: 1,
    state,
    startedAt: '2026-12-24T10:00:00.000Z',
    endedAt: null,
    usage: {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      generationMs: null,
      contextWindow: null,
      source: 'unknown',
    },
    error: null,
    ...overrides,
  }
}

function projection(overrides = {}) {
  const { studio: studioOverrides, conversation: conversationOverrides, ...rest } = overrides
  return {
    conversation: {
      id: 'CNV-1',
      code: 'CNV-1',
      title: '修复登录续期',
      titleEn: 'Fix session refresh',
      spaceId: null,
      primaryProjectId: null,
      kind: 'solo',
      state: 'active',
      revision: 1,
      activeMissionId: null,
      createdAt: '2026-12-24T10:00:00.000Z',
      updatedAt: '2026-12-24T10:00:00.000Z',
      archivedAt: null,
      canceledAt: null,
      ...(conversationOverrides ?? {}),
    },
    studio: {
      protocol: 1,
      activeGeneration: null,
      latestGeneration: null,
      latestTurnId: null,
      canReply: true,
      canTask: false,
      canAttachProjects: false,
      canRegenerate: true,
      canStopGeneration: false,
      pendingReasons: [],
      permissions: [],
      planScope: null,
      ...(studioOverrides ?? {}),
    },
    members: [],
    phase: 'direct-answer',
    phaseLabel: '回复',
    phaseLabelEn: 'Answer',
    inputs: [],
    activeHoldId: null,
    dispatchControl: null,
    attempts: [],
    activeAttemptIds: [],
    bindings: [],
    items: [],
    itemHighWater: 0,
    itemsHasMore: false,
    missions: [],
    attachments: [],
    recovery: [],
    decisions: [],
    cases: [],
    unreadBoundary: 0,
    readAnchor: null,
    capabilities: {
      canEdit: true,
      canStop: true,
      canPause: true,
      canResume: true,
      canCancel: true,
      canSend: true,
    },
    ...rest,
  }
}

test('status metadata covers every status with unique labels and ordered priority', () => {
  assert.deepEqual([...SESSION_STATUSES], ['idle', 'running', 'approval', 'failed', 'paused'])
  assert.equal(new Set(SESSION_STATUSES.map((status) => status)).size, SESSION_STATUSES.length)
  assert.equal(new Set(SESSION_STATUSES.map((status) => SESSION_STATUS_META[status].label)).size, 5)

  for (const status of SESSION_STATUSES) {
    const meta = SESSION_STATUS_META[status]
    assert.equal(meta.status, status)
    assert.ok(meta.label.length > 0)
    assert.ok(meta.tone.length > 0)
    assert.equal(typeof meta.priority, 'number')
    assert.equal(typeof meta.visible, 'boolean')
    assert.equal(sessionStatusMeta(status), meta)
  }

  // Attention priority follows the derivation order.
  assert.ok(SESSION_STATUS_META.approval.priority > SESSION_STATUS_META.running.priority)
  assert.ok(SESSION_STATUS_META.running.priority > SESSION_STATUS_META.failed.priority)
  assert.ok(SESSION_STATUS_META.failed.priority > SESSION_STATUS_META.paused.priority)
  assert.ok(SESSION_STATUS_META.paused.priority > SESSION_STATUS_META.idle.priority)

  assert.equal(SESSION_STATUS_META.running.label, '运行中')
  assert.equal(SESSION_STATUS_META.approval.label, '待审批')
  assert.equal(SESSION_STATUS_META.failed.label, '失败')
  assert.equal(SESSION_STATUS_META.paused.label, '已暂停')
  assert.equal(SESSION_STATUS_META.idle.label, '空闲')
  assert.equal(SESSION_STATUS_META.idle.visible, false)
  for (const status of ['running', 'approval', 'failed', 'paused']) {
    assert.equal(SESSION_STATUS_META[status].visible, true)
  }
})

test('null, undefined and empty draft-like projections are idle', () => {
  assert.equal(deriveSessionStatus(null), 'idle')
  assert.equal(deriveSessionStatus(undefined), 'idle')
  assert.equal(deriveSessionStatus(null, 0), 'idle')
  assert.equal(deriveSessionStatus(projection()), 'idle')
  assert.equal(deriveSessionStatus(projection({ studio: undefined })), 'idle')
  assert.equal(sessionStatusInfo(null).status, 'idle')
  assert.equal(sessionStatusInfo(undefined).label, '空闲')
  assert.equal(sessionStatusInfo(null).tone, 'neutral')
})

test('pending tool approvals win over every other state', () => {
  assert.equal(deriveSessionStatus(null, 1), 'approval')
  assert.equal(deriveSessionStatus(undefined, 2), 'approval')
  assert.equal(deriveSessionStatus(projection(), 1), 'approval')

  const running = projection({
    studio: { activeGeneration: generation('streaming'), latestGeneration: generation('streaming') },
  })
  const failed = projection({
    studio: { activeGeneration: null, latestGeneration: generation('failed') },
  })
  const paused = projection({ conversation: { state: 'paused' }, activeHoldId: 'HOLD-1' })

  assert.equal(deriveSessionStatus(running, 1), 'approval')
  assert.equal(deriveSessionStatus(failed, 3), 'approval')
  assert.equal(deriveSessionStatus(paused, 1), 'approval')
  assert.equal(sessionStatusInfo(running, 1).label, '待审批')
  assert.equal(sessionStatusInfo(running, 1).tone, 'warn')

  // Non-positive or invalid counts never trigger approval.
  assert.equal(deriveSessionStatus(projection(), 0), 'idle')
  assert.equal(deriveSessionStatus(projection(), -1), 'idle')
  assert.equal(deriveSessionStatus(projection(), Number.NaN), 'idle')
  assert.equal(deriveSessionStatus(projection(), Number.POSITIVE_INFINITY), 'idle')
})

test('queued, streaming or stopping generations are running (active or latest)', () => {
  for (const state of ['queued', 'streaming', 'stopping']) {
    const activeOnly = projection({
      studio: { activeGeneration: generation(state), latestGeneration: null },
    })
    assert.equal(deriveSessionStatus(activeOnly), 'running', `active ${state}`)
    assert.equal(hasActiveGeneration(activeOnly), true)

    const latestOnly = projection({
      studio: { activeGeneration: null, latestGeneration: generation(state) },
    })
    assert.equal(deriveSessionStatus(latestOnly), 'running', `latest ${state}`)
    assert.equal(hasActiveGeneration(latestOnly), true)
  }

  // Running beats a stale failed latest generation or a paused conversation.
  const activeRecovering = projection({
    studio: {
      activeGeneration: generation('streaming'),
      latestGeneration: generation('failed'),
    },
    activeHoldId: 'HOLD-1',
  })
  assert.equal(deriveSessionStatus(activeRecovering), 'running')
  assert.equal(sessionStatusInfo(activeRecovering).label, '运行中')
  assert.equal(sessionStatusInfo(activeRecovering).tone, 'info')
})

test('failed, interrupted and unknown latest generations are failed', () => {
  for (const state of ['failed', 'interrupted', 'unknown']) {
    const failed = projection({
      studio: { activeGeneration: null, latestGeneration: generation(state) },
    })
    assert.equal(deriveSessionStatus(failed), 'failed', `latest ${state}`)
    assert.equal(sessionStatusInfo(failed).label, '失败')
    assert.equal(sessionStatusInfo(failed).tone, 'danger')
  }

  // Failed outranks paused/hold, completed and stopped do not count as failed.
  const failedAndPaused = projection({
    conversation: { state: 'paused' },
    activeHoldId: 'HOLD-1',
    studio: { activeGeneration: null, latestGeneration: generation('failed') },
  })
  assert.equal(deriveSessionStatus(failedAndPaused), 'failed')

  for (const state of ['completed', 'stopped']) {
    const done = projection({
      studio: { activeGeneration: null, latestGeneration: generation(state) },
    })
    assert.equal(deriveSessionStatus(done), 'idle', `latest ${state}`)
  }

  // Orphaned failed active generation with no latest record still surfaces failure.
  const orphanFailed = projection({
    studio: { activeGeneration: generation('failed'), latestGeneration: null },
  })
  assert.equal(deriveSessionStatus(orphanFailed), 'failed')
})

test('paused conversation state, dispatch hold or active hold are paused', () => {
  const pausedConversation = projection({ conversation: { state: 'paused' } })
  assert.equal(deriveSessionStatus(pausedConversation), 'paused')
  assert.equal(sessionStatusInfo(pausedConversation).label, '已暂停')
  assert.equal(sessionStatusInfo(pausedConversation).tone, 'muted')

  const activeHold = projection({ activeHoldId: 'HOLD-1' })
  assert.equal(deriveSessionStatus(activeHold), 'paused')

  const dispatchHold = projection({
    dispatchControl: {
      id: 'CTL-1',
      conversationId: 'CNV-1',
      action: 'hold',
      targetHoldId: 'HOLD-1',
      reason: '等待确认',
      actor: 'operator',
      createdAt: '2026-12-24T10:00:00.000Z',
    },
  })
  assert.equal(deriveSessionStatus(dispatchHold), 'paused')

  // A resume control without an active hold is not paused.
  const resumed = projection({
    dispatchControl: {
      id: 'CTL-2',
      conversationId: 'CNV-1',
      action: 'resume',
      targetHoldId: null,
      reason: '恢复',
      actor: 'operator',
      createdAt: '2026-12-24T10:00:00.000Z',
    },
  })
  assert.equal(deriveSessionStatus(resumed), 'idle')

  // Completed latest generation plus paused conversation falls through to paused.
  const doneThenPaused = projection({
    conversation: { state: 'paused' },
    studio: { activeGeneration: null, latestGeneration: generation('completed') },
  })
  assert.equal(deriveSessionStatus(doneThenPaused), 'paused')
})

test('pending approval counts are grouped by conversation id', () => {
  const counts = pendingApprovalCountsById([
    { conversationId: 'CNV-1', callId: 'A' },
    { conversationId: 'CNV-1', callId: 'B' },
    { conversationId: ' CNV-2 ', callId: 'C' },
    { conversationId: '', callId: 'D' },
    { conversationId: null, callId: 'E' },
    {},
  ])
  assert.deepEqual(counts, { 'CNV-1': 2, 'CNV-2': 1 })
  assert.deepEqual(pendingApprovalCountsById(null), {})
  assert.deepEqual(pendingApprovalCountsById(undefined), {})
})
