import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DesktopNotificationTracker,
  collectActiveTasks,
  desktopNotificationsEnabled,
  toolApprovalNotice,
} from '../src/studio/shell/desktopActivity.ts'

const at = '2026-12-24T10:00:00.000Z'

function generation(overrides = {}) {
  return {
    id: 'GEN-1',
    turnId: 'TURN-1',
    itemId: 'ITEM-1',
    retryOf: null,
    revision: 1,
    state: 'streaming',
    startedAt: at,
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

function attempt(overrides = {}) {
  return {
    id: 'ATT-1',
    runId: 'RUN-1',
    attemptNo: 1,
    conversationId: 'CNV-1',
    memberId: 'MEM-1',
    projectId: 'PRJ-1',
    bindingId: 'BND-1',
    harness: 'PI',
    protocol: 'pi-rpc-jsonl',
    engineVersion: '1.0.0',
    configSnapshot: {},
    worktree: '',
    baseCommit: '',
    headCommit: null,
    outcome: 'pending',
    recoveryState: 'none',
    recoveryReviewState: 'none',
    recoveryRevision: 0,
    leaseOwner: null,
    leaseUntil: null,
    generation: 1,
    pid: null,
    startedAt: at,
    endedAt: null,
    lastHeartbeatAt: null,
    progressAt: null,
    lastOutputAt: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

function projection(overrides = {}) {
  const { studio: studioOverrides, ...rest } = overrides
  return {
    conversation: {
      id: 'CNV-1',
      title: '修复登录续期',
      ...(overrides.conversation ?? {}),
    },
    studio: {
      activeGeneration: null,
      latestGeneration: null,
      pendingReasons: [],
      permissions: [],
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
    capabilities: { canEdit: true, canStop: true, canPause: true, canResume: true, canCancel: true, canSend: true },
    ...rest,
  }
}

function toolApproval(overrides = {}) {
  return {
    callId: 'CALL-1',
    conversationId: 'CNV-2',
    conversationTitle: '后台会话',
    tool: 'studio_write_file',
    name: 'write_file',
    title: '写入 README.md',
    category: 'edit',
    state: 'awaiting_approval',
    permissionMode: 'ask',
    approvalRequired: true,
    summary: '更新 README 使用说明',
    argsPreview: '{"path":"README.md"}',
    generationId: 'GEN-1',
    createdAt: at,
    expiresAt: null,
    ...overrides,
  }
}

function listedConversation(overrides = {}) {
  return {
    conversation: { id: 'CNV-LIST', title: '后台会话', ...(overrides.conversation ?? {}) },
    primaryProjectId: null,
    primaryProjectCode: null,
    memberCount: 0,
    pendingInputCount: 0,
    activeAttemptCount: 0,
    lastItemPreview: null,
    activeHoldId: null,
    ...overrides,
  }
}

test('collectActiveTasks reports running generations, attempts and queued sends', () => {
  const idle = collectActiveTasks({ projections: {}, conversations: [] })
  assert.equal(idle.busy, false)
  assert.equal(idle.count, 0)

  const streaming = projection({
    studio: { activeGeneration: generation({ state: 'streaming' }) },
  })
  const running = collectActiveTasks({
    projections: { 'CNV-1': streaming },
    conversations: [],
  })
  assert.equal(running.busy, true)
  assert.equal(running.items.length, 1)
  assert.equal(running.items[0].kind, 'generation')
  assert.equal(running.items[0].title, '修复登录续期')
  assert.match(running.items[0].label, /生成/)

  const tasks = projection({
    attempts: [attempt({ id: 'ATT-1', outcome: 'pending' })],
    activeAttemptIds: ['ATT-1'],
  })
  const attempts = collectActiveTasks({
    projections: { 'CNV-1': tasks },
    conversations: [],
  })
  assert.equal(attempts.busy, true)
  assert.equal(attempts.items.length, 1)
  assert.equal(attempts.items[0].kind, 'attempt')
  assert.match(attempts.items[0].label, /工程任务/)

  const done = projection({
    studio: { latestGeneration: generation({ state: 'completed' }) },
    attempts: [attempt({ outcome: 'completed' })],
    activeAttemptIds: [],
  })
  assert.equal(
    collectActiveTasks({ projections: { 'CNV-1': done }, conversations: [] }).busy,
    false,
  )

  const summaryOnly = collectActiveTasks({
    projections: {},
    conversations: [listedConversation({ activeAttemptCount: 2, studio: { activeGenerationId: 'GEN-9', pendingReasons: [] } })],
  })
  assert.equal(summaryOnly.busy, true)
  assert.equal(summaryOnly.count, 2)
  assert.deepEqual(summaryOnly.items.map((item) => item.kind).sort(), ['attempt', 'generation'])

  const sending = collectActiveTasks({ projections: {}, conversations: [], sending: true })
  assert.equal(sending.busy, true)
  assert.equal(sending.items[0].kind, 'send')
})

test('notification tracker baselines first observations and emits completion/failure once', () => {
  const tracker = new DesktopNotificationTracker()
  const streaming = projection({
    studio: { activeGeneration: generation({ id: 'GEN-1', state: 'streaming' }) },
  })
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': streaming } }), [])
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': streaming } }), [])

  const completed = projection({
    studio: { latestGeneration: generation({ id: 'GEN-1', state: 'completed' }) },
  })
  const notices = tracker.sync({ projections: { 'CNV-1': completed } })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'generation-completed')
  assert.equal(notices[0].id, 'generation-completed:CNV-1:GEN-1')
  assert.match(notices[0].title, /生成完成/)
  assert.match(notices[0].title, /修复登录续期/)
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': completed } }), [])

  // A second generation that fails from a running state notifies once with its error.
  const runningAgain = projection({
    studio: { activeGeneration: generation({ id: 'GEN-2', state: 'queued' }) },
  })
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': runningAgain } }), [])
  const failed = projection({
    studio: {
      latestGeneration: generation({
        id: 'GEN-2',
        state: 'failed',
        error: { code: 'PROVIDER_ERROR', message: '上游超时', retryable: true },
      }),
    },
  })
  const failedNotices = tracker.sync({ projections: { 'CNV-1': failed } })
  assert.equal(failedNotices.length, 1)
  assert.equal(failedNotices[0].kind, 'generation-failed')
  assert.match(failedNotices[0].body, /上游超时/)
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': failed } }), [])

  // An already-finished generation at launch never notifies.
  const fresh = new DesktopNotificationTracker()
  assert.deepEqual(fresh.sync({ projections: { 'CNV-1': completed } }), [])
})

test('notification tracker reports engineering attempt completion and failure once', () => {
  const tracker = new DesktopNotificationTracker()
  const idle = projection()
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': idle } }), [])

  const running = projection({
    attempts: [attempt({ id: 'ATT-1' })],
    activeAttemptIds: ['ATT-1'],
  })
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': running } }), [])

  const failed = projection({
    attempts: [attempt({ id: 'ATT-1', outcome: 'failed', attemptNo: 2, harness: 'DSH' })],
    activeAttemptIds: [],
  })
  const failedNotices = tracker.sync({ projections: { 'CNV-1': failed } })
  assert.equal(failedNotices.length, 1)
  assert.equal(failedNotices[0].kind, 'attempt-failed')
  assert.match(failedNotices[0].title, /工程任务失败/)
  assert.match(failedNotices[0].body, /尝试 #2/)
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': failed } }), [])

  // A stale activeAttemptIds entry for a finished attempt must not re-notify or mark busy.
  const staleActiveIds = {
    ...failed,
    activeAttemptIds: ['ATT-1'],
  }
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': staleActiveIds } }), [])
  const staleTasks = collectActiveTasks({ projections: { 'CNV-1': staleActiveIds }, conversations: [] })
  assert.equal(staleTasks.busy, false)

  const secondRunning = projection({
    attempts: [attempt({ id: 'ATT-2', outcome: 'pending' })],
    activeAttemptIds: ['ATT-2'],
  })
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': secondRunning } }), [])
  const secondDone = projection({
    attempts: [attempt({ id: 'ATT-2', outcome: 'completed' })],
    activeAttemptIds: [],
  })
  const doneNotices = tracker.sync({ projections: { 'CNV-1': secondDone } })
  assert.equal(doneNotices.length, 1)
  assert.equal(doneNotices[0].kind, 'attempt-completed')
  assert.match(doneNotices[0].title, /工程任务完成/)
})

test('notification tracker reports new approvals and decisions without repeating polls', () => {
  const tracker = new DesktopNotificationTracker()
  const base = projection({
    studio: { pendingReasons: ['decision'] },
    decisions: [
      { id: 'DEC-1', kind: 'decision', targetId: 'DEC-1', title: '选择续期方案', state: 'pending' },
    ],
  })
  // Existing pending work at launch is a baseline, not a notification.
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': base } }), [])

  const withApproval = projection({
    studio: { pendingReasons: ['authorize', 'decision'] },
    decisions: [
      { id: 'DEC-1', kind: 'decision', targetId: 'DEC-1', title: '选择续期方案', state: 'pending' },
    ],
  })
  const approvals = tracker.sync({ projections: { 'CNV-1': withApproval } })
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].kind, 'approval')
  assert.match(approvals[0].title, /授权/)
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': withApproval } }), [])

  const resolved = projection({
    studio: { pendingReasons: [] },
    decisions: [
      { id: 'DEC-1', kind: 'decision', targetId: 'DEC-1', title: '选择续期方案', state: 'resolved' },
    ],
  })
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': resolved } }), [])

  const newDecision = projection({
    studio: { pendingReasons: ['decision'] },
    decisions: [
      { id: 'DEC-1', kind: 'decision', targetId: 'DEC-1', title: '选择续期方案', state: 'resolved' },
      { id: 'DEC-2', kind: 'decision', targetId: 'DEC-2', title: '确认部署窗口', state: 'pending' },
    ],
  })
  const decisions = tracker.sync({ projections: { 'CNV-1': newDecision } })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].kind, 'decision')
  assert.match(decisions[0].body, /确认部署窗口/)
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': newDecision } }), [])

  // Removing and later re-adding the same pending item is a new request.
  assert.deepEqual(tracker.sync({ projections: { 'CNV-1': resolved } }), [])
  const reopened = tracker.sync({ projections: { 'CNV-1': newDecision } })
  assert.equal(reopened.length, 1)
  assert.equal(reopened[0].kind, 'decision')
})

test('notification tracker uses conversation list titles for unloaded metadata', () => {
  const tracker = new DesktopNotificationTracker()
  const conversations = [listedConversation({ conversation: { id: 'CNV-1', title: '列表标题' } })]
  tracker.sync({
    projections: { 'CNV-1': projection({ studio: { activeGeneration: generation({ state: 'streaming' }) } }) },
    conversations,
  })
  const notices = tracker.sync({
    projections: {
      'CNV-1': projection({
        conversation: { id: 'CNV-1', title: '' },
        studio: { latestGeneration: generation({ state: 'completed' }) },
      }),
    },
    conversations,
  })
  assert.equal(notices.length, 1)
  assert.match(notices[0].title, /列表标题/)
})

test('notification preference defaults on and respects a stored off switch', () => {
  assert.equal(desktopNotificationsEnabled(), true)
  const previous = globalThis.window
  try {
    globalThis.window = {
      localStorage: {
        getItem: (key) => (key === 'relay.desktop.notifications' ? '0' : null),
      },
    }
    assert.equal(desktopNotificationsEnabled(), false)
    globalThis.window = {
      localStorage: {
        getItem: (key) => (key === 'matrix.studio.notifications' ? 'false' : null),
      },
    }
    assert.equal(desktopNotificationsEnabled(), false)
    globalThis.window = {
      localStorage: {
        getItem: () => {
          throw new Error('storage unavailable')
        },
      },
    }
    assert.equal(desktopNotificationsEnabled(), true)
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
})

test('notification tracker baselines pending tool approvals and emits new ones once', () => {
  const tracker = new DesktopNotificationTracker()
  const existing = toolApproval({
    callId: 'CALL-EXISTING',
    conversationId: 'CNV-1',
    conversationTitle: '已打开会话',
  })

  // Existing tests that omit pendingToolCalls keep the old behavior and do
  // not consume the first approval snapshot.
  assert.deepEqual(tracker.sync({ projections: {} }), [])

  // The first snapshot containing pending tool calls is only a baseline.
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [existing] }), [])
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [existing] }), [])

  const fresh = toolApproval({
    callId: 'CALL-2',
    conversationId: 'CNV-2',
    conversationTitle: '后台重构',
    title: '写入 README.md',
    summary: '更新 README 使用说明',
  })
  const notices = tracker.sync({ projections: {}, pendingToolCalls: [existing, fresh] })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'tool-approval')
  assert.equal(notices[0].id, 'tool-approval:CNV-2:CALL-2')
  assert.equal(notices[0].conversationId, 'CNV-2')
  assert.equal(notices[0].title, 'AI 工具等待批准 · 后台重构')
  assert.equal(notices[0].body, '写入 README.md：更新 README 使用说明')

  // Already-notified pending calls never repeat on subsequent syncs.
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [existing, fresh] }), [])
  // Omitting pendingToolCalls again leaves the approval baseline untouched.
  assert.deepEqual(tracker.sync({ projections: {} }), [])
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [existing, fresh] }), [])

  // Removed calls leave the baseline; a different newly pending call notifies.
  const next = toolApproval({
    callId: 'CALL-3',
    conversationId: 'CNV-3',
    conversationTitle: '发布检查',
    title: '执行测试',
    summary: '运行 npm test',
  })
  const afterRemoval = tracker.sync({ projections: {}, pendingToolCalls: [next] })
  assert.equal(afterRemoval.length, 1)
  assert.equal(afterRemoval[0].kind, 'tool-approval')
  assert.equal(afterRemoval[0].id, 'tool-approval:CNV-3:CALL-3')
  assert.equal(afterRemoval[0].title, 'AI 工具等待批准 · 发布检查')
  assert.equal(afterRemoval[0].body, '执行测试：运行 npm test')
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [next] }), [])

  // An empty first snapshot is a valid baseline; the next new approval notifies.
  const emptyFirst = new DesktopNotificationTracker()
  assert.deepEqual(emptyFirst.sync({ projections: {}, pendingToolCalls: [] }), [])
  const firstNew = emptyFirst.sync({ projections: {}, pendingToolCalls: [next] })
  assert.equal(firstNew.length, 1)
  assert.equal(firstNew[0].id, 'tool-approval:CNV-3:CALL-3')

  // reset() re-establishes the baseline.
  tracker.reset()
  assert.deepEqual(tracker.sync({ projections: {}, pendingToolCalls: [next] }), [])
})

test('tool approval notices sanitize whitespace and truncate long bodies', () => {
  const long = toolApprovalNotice(
    toolApproval({
      callId: 'CALL-LONG',
      conversationTitle: '很长\n会话\t标题',
      title: '写入文件',
      summary: `第一行\n${'a'.repeat(400)}`,
    }),
  )
  assert.equal(long.id, 'tool-approval:CNV-2:CALL-LONG')
  assert.equal(long.title, 'AI 工具等待批准 · 很长 会话 标题')
  assert.equal(long.title.includes('\n'), false)
  assert.ok(long.body.length <= 180)
  assert.ok(long.body.endsWith('…'))
  assert.equal(long.body.includes('\n'), false)

  const bare = toolApprovalNotice(
    toolApproval({
      callId: 'CALL-BARE',
      title: '',
      tool: 'studio_create_space',
      name: 'create_space',
      summary: '',
    }),
  )
  assert.equal(bare.title, 'AI 工具等待批准 · 后台会话')
  assert.equal(bare.body, 'studio_create_space')
})

test('notifyHuman uses bridge.notify, then granted browser Notification, otherwise stays silent', async () => {
  const { notifyHuman } = await import('../src/desktop.ts')
  const previousWindow = globalThis.window
  const previousNotification = globalThis.Notification
  try {
    const calls = []
    globalThis.window = {
      relayDesktop: {
        isDesktop: true,
        notify: (title, body) => calls.push([title, body]),
      },
    }
    assert.equal(notifyHuman('完成', '详情'), true)
    assert.deepEqual(calls, [['完成', '详情']])

    globalThis.window = {}
    delete globalThis.Notification
    assert.equal(notifyHuman('完成', '详情'), false)

    class DeniedNotification {
      static permission = 'denied'
    }
    globalThis.Notification = DeniedNotification
    assert.equal(notifyHuman('完成', '详情'), false)

    const created = []
    class GrantedNotification {
      static permission = 'granted'
      constructor(title, options) {
        this.title = title
        this.options = options
        this.listeners = {}
        created.push(this)
      }
      addEventListener(type, listener) {
        this.listeners[type] = listener
      }
      close() {}
    }
    globalThis.Notification = GrantedNotification
    let activated = 0
    assert.equal(notifyHuman('完成', '详情', () => { activated += 1 }), true)
    assert.equal(created.length, 1)
    assert.equal(created[0].title, '完成')
    created[0].listeners.click()
    assert.equal(activated, 1)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousNotification === undefined) delete globalThis.Notification
    else globalThis.Notification = previousNotification
  }
})
