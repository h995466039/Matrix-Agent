import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TASK_BOARD_COLUMNS,
  activeDispatchForTask,
  activeDispatches,
  buildTaskBoard,
  countUnreadMessages,
  computeRunCounts,
  computeTaskStats,
  dispatchIsActive,
  dispatchStateLabel,
  filterMessages,
  filterTasks,
  findTask,
  formatLabelsInput,
  gateOptionLabel,
  gateOptionValue,
  gateResolutionDisplay,
  gateStateLabel,
  isMessageUnread,
  latestDispatchForTask,
  messageAuthorLabel,
  messageFromKindLabel,
  messageKindLabel,
  messageRecipientLabel,
  messageStateLabel,
  normalizeCollabDispatch,
  normalizeCollabGate,
  normalizeCollabMessage,
  normalizeCollabMessageList,
  normalizeCollabParticipant,
  normalizeCollabRun,
  normalizeCollabRunList,
  normalizeCollabTask,
  normalizeCollabWorker,
  normalizeRunDetail,
  openTaskCount,
  parseLabelsInput,
  participantDisplayName,
  participantRoleLabel,
  replyParentOf,
  runIsClosed,
  runStateLabel,
  runStateTone,
  sessionStateLabel,
  sortGates,
  sortMessagesChronologically,
  sortTasks,
  taskAssistance,
  taskStateCounts,
  taskStateLabel,
  validateOperatorMessageInput,
  workerDisplayName,
  workerLatestDispatch,
} from '../src/studio/collab/collabModel.ts'

function makeParticipant(overrides = {}) {
  return normalizeCollabParticipant({
    sessionId: 'AGS-1',
    role: 'coordinator',
    joinedAt: '2026-12-25T10:00:00.000Z',
    leftAt: null,
    agentId: 'codex',
    state: 'running',
    title: '协调者',
    mode: 'chat',
    model: 'gpt-6-astra',
    worktreePath: '/wt/c',
    ...overrides,
  })
}

function makeTask(overrides = {}) {
  return normalizeCollabTask({
    id: 'CT-1',
    runId: 'RUN-1',
    title: '任务一',
    description: '',
    state: 'todo',
    priority: 0,
    labels: [],
    assigneeSessionId: null,
    createdBy: 'operator',
    sortOrder: 0,
    version: 1,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  })
}

function makeMessage(overrides = {}) {
  return normalizeCollabMessage({
    id: 'CMSG-1',
    runId: 'RUN-1',
    fromKind: 'operator',
    fromSessionId: null,
    toKind: 'coordinator',
    toSessionId: null,
    kind: 'info',
    body: 'hello',
    refs: [],
    hops: 0,
    state: 'delivered',
    createdAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  })
}

function makeDispatch(overrides = {}) {
  return normalizeCollabDispatch({
    id: 'DSP-1',
    runId: 'RUN-1',
    taskId: 'CT-1',
    workerSessionId: 'AGS-W1',
    mode: 'spawn',
    prompt: 'do it',
    state: 'running',
    fenceEpoch: 1,
    keepOpen: false,
    createdAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  })
}

function makeGate(overrides = {}) {
  return normalizeCollabGate({
    id: 'GATE-1',
    runId: 'RUN-1',
    title: '是否继续',
    description: '',
    state: 'open',
    options: ['继续', '停止'],
    createdAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  })
}

test('System One suggestions only apply in the same assisting room and with the current eligible assignee', () => {
  const task = makeTask({ version: 4 })
  const worker = { ...makeParticipant({ role: 'worker', state: 'idle' }), available: true }
  const assignment = {
    id: 'SOA-1', taskId: task.id, status: 'completed', sessionId: worker.sessionId, candidates: [worker],
  }
  const data = {
    runId: task.runId, mode: 'assist', agents: [worker], assignments: [assignment], reviews: [], alerts: [],
  }
  const expected = {
    taskId: task.id, taskVersion: task.version, recipientSessionId: worker.sessionId, recommendationId: assignment.id,
  }
  const info = (options = {}) => taskAssistance(task, { ...data, ...options }, null)
  assert.deepEqual(info().suggestion, expected)
  assert.deepEqual(info({ assignments: [{ ...assignment, status: 'fallback' }] }).suggestion, expected)
  assert.equal(info({ mode: 'off' }), null)
  assert.equal(info({ mode: 'observe' }), null)
  assert.equal(info({ runId: 'RUN-2' }), null)
  assert.equal(info({ agents: [{ ...worker, available: false }] }).suggestion, null)
  assert.equal(info({ assignments: [{ ...assignment, status: 'pending' }] }).suggestion, null)
  assert.equal(info({ assignments: [{ ...assignment, sessionId: null }] }).suggestion, null)
  assert.equal(taskAssistance(task, data, makeDispatch()).suggestion, null)
  assert.equal(taskAssistance(makeTask({ state: 'done' }), data, null).suggestion, null)
  assert.equal(taskAssistance(makeTask({ state: 'canceled' }), data, null), null)
  const assigned = taskAssistance(makeTask({ assigneeSessionId: 'AGS-2' }), data, null)
  assert.equal(assigned.suggestion, null)
  assert.equal(assigned.hasCandidates, false)
})

test('System One associates reviews and execution warnings by task even when tasks share a worker', () => {
  const task = makeTask({ state: 'blocked' })
  const review = { taskId: task.id, messageId: 'CMSG-1', finding: 'conflict' }
  const alert = { taskId: task.id, dispatchId: 'DSP-1', kind: 'repeated_failure', sessionId: 'AGS-1', count: 2 }
  const data = {
    runId: task.runId, mode: 'assist', agents: [], assignments: [],
    reviews: [{ ...review, taskId: 'CT-2' }, review],
    alerts: [{ ...alert, taskId: 'CT-3' }, alert, { ...alert, taskId: null }],
  }
  const result = taskAssistance(task, data, null)
  assert.equal(result.review, review)
  assert.deepEqual(result.alerts, [alert])
  const retry = taskAssistance(task, data, makeDispatch({ id: 'DSP-retry' }))
  assert.equal(retry.review, null)
  assert.deepEqual(retry.alerts, [])
})

test('run/task/message/dispatch/gate normalizers follow the camelCase wire contract', () => {
  const run = normalizeCollabRun({
    id: 'RUN-1',
    spaceId: 'SPC-1',
    title: '多仓联调',
    goal: '修复重试',
    state: 'active',
    coordinatorSessionId: 'AGS-C',
    createdBy: 'operator',
    policy: { maxParticipants: 8 },
    version: 2,
    createdAt: 't1',
    updatedAt: 't2',
    closedAt: null,
    participantCount: 3,
    taskStats: { todo: 2, done: 1 },
    activeWorkers: 1,
  })
  assert.equal(run.id, 'RUN-1')
  assert.equal(run.spaceId, 'SPC-1')
  assert.deepEqual(run.policy, { maxParticipants: 8 })
  assert.equal(run.participantCount, 3)
  assert.deepEqual(run.taskStats, { todo: 2, done: 1 })
  assert.equal(run.activeWorkers, 1)

  const list = normalizeCollabRunList({ items: [run], nextCursor: '30' })
  assert.equal(list.items.length, 1)
  assert.equal(list.nextCursor, '30')

  const task = makeTask({ labels: ['api', 'tests'], priority: 2, assigneeSessionId: 'AGS-1' })
  assert.deepEqual(task.labels, ['api', 'tests'])
  assert.equal(task.priority, 2)
  assert.equal(task.assigneeSessionId, 'AGS-1')
  assert.equal(task.version, 1)

  const message = makeMessage({
    fromKind: 'session',
    fromSessionId: 'AGS-1',
    toKind: 'session',
    toSessionId: 'AGS-2',
    kind: 'ask',
    replyToMessageId: 'CMSG-0',
    hops: 2,
    state: 'queued',
    refs: [{ kind: 'task', id: 'CT-1' }],
  })
  assert.equal(message.replyToMessageId, 'CMSG-0')
  assert.equal(message.hops, 2)
  assert.equal(message.refs.length, 1)
  assert.equal(message.state, 'queued')

  const dispatch = normalizeCollabDispatch({
    id: 'DSP-9',
    runId: 'RUN-1',
    taskId: 'CT-1',
    workerSessionId: 'AGS-W',
    mode: 'spawn',
    state: 'settled',
    fenceEpoch: 3,
    keepOpen: 1,
    error: { reason: 'timeout' },
    settledAt: 't3',
  })
  assert.equal(dispatch.fenceEpoch, 3)
  assert.equal(dispatch.keepOpen, true)
  assert.equal(dispatch.error, 'timeout')
  assert.equal(dispatch.settledAt, 't3')

  const gate = normalizeCollabGate({
    id: 'GATE-9',
    runId: 'RUN-1',
    title: '确认',
    state: 'resolved',
    options: ['a', { label: 'B', value: 'b' }],
    resolution: { resolution: 'a', note: 'ok', by: 'operator', at: 't4' },
    resolvedBy: 'operator',
    resolvedAt: 't4',
  })
  assert.equal(gate.state, 'resolved')
  assert.equal(gate.options.length, 2)
  assert.equal(gateResolutionDisplay(gate).resolution, 'a')

  const messageList = normalizeCollabMessageList({ items: [message], nextCursor: null })
  assert.equal(messageList.items.length, 1)
  assert.equal(messageList.nextCursor, null)

  assert.equal(normalizeCollabParticipant({ sessionId: 'S', role: 'worker', leftAt: 'x', session: { agentId: 'pi', state: 'exited', title: 'W' } }).active, false)
})

test('normalizeRunDetail hydrates participants, open gates, task summary and unread fallback', () => {
  const detail = normalizeRunDetail({
    run: { id: 'RUN-1', spaceId: 'SPC-1', title: '联调', state: 'active' },
    participants: [
      { runId: 'RUN-1', sessionId: 'AGS-C', role: 'coordinator', joinedAt: 't1', leftAt: null, agentId: 'codex', state: 'running', title: 'Coordinator', mode: 'chat' },
      { runId: 'RUN-1', sessionId: 'AGS-W', role: 'worker', joinedAt: 't2', leftAt: 't3', agentId: 'claude', state: 'stopped', title: 'Worker', mode: 'terminal' },
    ],
    tasks: [
      { id: 'CT-1', runId: 'RUN-1', title: 'A', state: 'todo', sortOrder: 1 },
      { id: 'CT-2', runId: 'RUN-1', title: 'B', state: 'done', sortOrder: 2 },
    ],
    dispatches: [{ id: 'DSP-1', runId: 'RUN-1', state: 'running', mode: 'session' }],
    gates: [
      { id: 'GATE-1', runId: 'RUN-1', title: 'open gate', state: 'open' },
      { id: 'GATE-2', runId: 'RUN-1', title: 'done gate', state: 'resolved' },
    ],
    openGates: [{ id: 'GATE-1', runId: 'RUN-1', title: 'open gate', state: 'open' }],
    unreadCount: 4,
    taskSummary: { todo: 1, done: 1 },
  })
  assert.equal(detail.run.id, 'RUN-1')
  assert.equal(detail.participants.length, 2)
  assert.equal(detail.participants[0].active, true)
  assert.equal(detail.participants[0].session.agentId, 'codex')
  assert.equal(detail.participants[1].active, false)
  assert.equal(detail.tasks.length, 2)
  assert.deepEqual(detail.taskSummary, { todo: 1, done: 1 })
  assert.equal(detail.dispatches.length, 1)
  assert.equal(detail.gates.length, 2)
  assert.equal(detail.openGates.length, 1)
  assert.equal(detail.openGates[0].state, 'open')
  assert.equal(detail.unreadCount, 4)

  const fallback = normalizeRunDetail({
    run: { id: 'RUN-2', spaceId: 'SPC-2', title: '空', state: 'open' },
    tasks: [
      { id: 'T1', runId: 'RUN-2', title: 't1', state: 'blocked' },
      { id: 'T2', runId: 'RUN-2', title: 't2', state: 'blocked' },
      { id: 'T3', runId: 'RUN-2', title: 't3', state: 'done' },
    ],
    gates: [{ id: 'G1', runId: 'RUN-2', title: 'g', state: 'resolved' }],
  })
  assert.equal(fallback.openGates.length, 0)
  assert.equal(fallback.taskSummary.blocked, 2)
  assert.equal(fallback.taskSummary.done, 1)
  assert.equal(fallback.unreadCount, 0)
})

test('task board helpers group, sort, filter and compute stats', () => {
  assert.deepEqual(
    TASK_BOARD_COLUMNS.map((column) => column.state),
    ['todo', 'in_progress', 'blocked', 'review', 'done'],
  )
  const tasks = [
    makeTask({ id: 'CT-a', title: 'A', state: 'in_progress', sortOrder: 2, priority: 0 }),
    makeTask({ id: 'CT-b', title: 'B', state: 'todo', sortOrder: 1, priority: 0 }),
    makeTask({ id: 'CT-c', title: 'C', state: 'in_progress', sortOrder: 1, priority: 2 }),
    makeTask({ id: 'CT-d', title: 'D', state: 'blocked', sortOrder: 3, priority: 1, assigneeSessionId: 'AGS-W' }),
    makeTask({ id: 'CT-e', title: 'E', state: 'review', sortOrder: 4, labels: ['api'] }),
    makeTask({ id: 'CT-f', title: 'F', state: 'done', sortOrder: 5 }),
    makeTask({ id: 'CT-g', title: 'G', state: 'done', sortOrder: 6 }),
    makeTask({ id: 'CT-h', title: 'H', state: 'canceled', sortOrder: 7 }),
  ]
  assert.deepEqual(
    sortTasks(tasks).map((task) => task.id),
    ['CT-c', 'CT-b', 'CT-a', 'CT-d', 'CT-e', 'CT-f', 'CT-g', 'CT-h'],
  )
  const board = buildTaskBoard(tasks)
  assert.equal(board.length, 6)
  assert.deepEqual(board.map((column) => column.count), [1, 2, 1, 1, 2, 1])
  assert.deepEqual(board[1].tasks.map((task) => task.id), ['CT-c', 'CT-a'])
  assert.equal(board[5].state, 'canceled')
  assert.deepEqual(board[5].tasks.map((task) => task.id), ['CT-h'])
  assert.equal(
    buildTaskBoard(tasks.filter((task) => task.state !== 'canceled')).length,
    5,
  )

  assert.deepEqual(taskStateCounts(tasks), {
    in_progress: 2,
    todo: 1,
    blocked: 1,
    review: 1,
    done: 2,
    canceled: 1,
  })
  const stats = computeTaskStats(tasks)
  assert.equal(stats.total, 8)
  assert.equal(stats.open, 5)
  assert.equal(stats.done, 2)
  assert.equal(stats.canceled, 1)
  assert.equal(stats.donePercent, 29)
  assert.equal(openTaskCount(tasks), 5)
  assert.equal(computeTaskStats([]).donePercent, 0)

  assert.deepEqual(filterTasks(tasks, { state: 'in_progress' }).map((task) => task.id), ['CT-a', 'CT-c'])
  assert.deepEqual(filterTasks(tasks, { assignee: 'AGS-W' }).map((task) => task.id), ['CT-d'])
  assert.deepEqual(filterTasks(tasks, { search: 'api' }).map((task) => task.id), ['CT-e'])
  assert.deepEqual(parseLabelsInput(' api, tests，api\n回归 '), ['api', 'tests', '回归'])
  assert.equal(formatLabelsInput(['api', 'tests']), 'api, tests')
})

test('dispatch helper chooses active/latest dispatch per task and worker', () => {
  const dispatches = [
    makeDispatch({ id: 'DSP-old', state: 'settled', createdAt: '2026-12-25T10:00:00.000Z' }),
    makeDispatch({ id: 'DSP-active', state: 'running', createdAt: '2026-12-25T10:05:00.000Z' }),
    makeDispatch({ id: 'DSP-queued', state: 'queued', createdAt: '2026-12-25T10:06:00.000Z' }),
    makeDispatch({ id: 'DSP-other', taskId: 'CT-2', state: 'settled', createdAt: '2026-12-25T10:07:00.000Z' }),
  ]
  assert.equal(activeDispatches(dispatches).length, 2)
  assert.deepEqual(activeDispatches(dispatches).map((item) => item.id), ['DSP-active', 'DSP-queued'])
  assert.equal(activeDispatchForTask(dispatches, 'CT-1').id, 'DSP-queued')
  assert.equal(latestDispatchForTask(dispatches, 'CT-1').id, 'DSP-queued')
  assert.equal(latestDispatchForTask(dispatches, 'CT-2').id, 'DSP-other')
  assert.equal(latestDispatchForTask(dispatches, 'none'), null)
  assert.equal(dispatchIsActive('settled'), false)
  assert.equal(dispatchIsActive('starting'), true)
  assert.equal(dispatchStateLabel('abandoned'), '已放弃')

  const worker = normalizeCollabWorker({
    sessionId: 'AGS-W1',
    runId: 'RUN-1',
    role: 'worker',
    agentId: 'claude',
    title: '修复 Worker',
    state: 'running',
    mode: 'chat',
    latestOutputSummary: '最近输出摘要',
    currentDispatch: { id: 'DSP-run', runId: 'RUN-1', state: 'running', mode: 'spawn', fenceEpoch: 2 },
  })
  assert.equal(worker.latestOutput, '最近输出摘要')
  assert.equal(worker.currentDispatch.fenceEpoch, 2)
  assert.equal(workerLatestDispatch(worker, dispatches).id, 'DSP-run')

  const idleWorker = normalizeCollabWorker({ sessionId: 'AGS-W2', role: 'worker', agentId: 'codex', state: 'idle', title: '' })
  assert.equal(workerLatestDispatch(idleWorker, dispatches), null)
  assert.equal(workerDisplayName(idleWorker), 'codex · AGS-W2')
  assert.equal(workerDisplayName(worker), '修复 Worker')
})

test('message helpers filter, label, resolve replies and highlight unread rows', () => {
  const participants = [
    makeParticipant({ sessionId: 'AGS-C', role: 'coordinator', title: '协调者' }),
    makeParticipant({ sessionId: 'AGS-W', role: 'worker', title: '支付 Worker', agentId: 'claude' }),
  ]
  const messages = [
    makeMessage({ id: 'M1', fromKind: 'operator', fromSessionId: null, toKind: 'coordinator', body: '请检查回调', kind: 'info', state: 'delivered', createdAt: '2026-12-25T10:00:01.000Z' }),
    makeMessage({ id: 'M2', fromKind: 'session', fromSessionId: 'AGS-W', toKind: 'session', toSessionId: 'AGS-C', body: '需要确认重试上限', kind: 'ask', state: 'delivered', createdAt: '2026-12-25T10:00:03.000Z' }),
    makeMessage({ id: 'M3', fromKind: 'system', fromSessionId: null, toKind: 'coordinator', body: 'Worker 已结算', kind: 'result', state: 'delivered', createdAt: '2026-12-25T10:00:02.000Z', replyToMessageId: 'M1' }),
    makeMessage({ id: 'M4', fromKind: 'session', fromSessionId: 'AGS-C', toKind: 'broadcast', body: '广播：同步进度', kind: 'info', state: 'queued', createdAt: '2026-12-25T10:00:04.000Z' }),
  ]

  assert.deepEqual(sortMessagesChronologically(messages).map((message) => message.id), ['M1', 'M3', 'M2', 'M4'])
  assert.equal(isMessageUnread(messages[0]), false)
  assert.equal(isMessageUnread(messages[1]), true)
  assert.equal(isMessageUnread(messages[2]), true)
  assert.equal(isMessageUnread(makeMessage({ fromKind: 'session', state: 'delivered', readAt: 't' })), false)
  assert.equal(isMessageUnread(makeMessage({ fromKind: 'session', state: 'replied' })), false)
  assert.equal(isMessageUnread(makeMessage({ fromKind: 'session', state: 'queued' })), true)
  assert.equal(countUnreadMessages(messages), 3)

  assert.equal(messageAuthorLabel(messages[0], participants), '操作员')
  assert.equal(messageAuthorLabel(messages[1], participants), '支付 Worker · AGS-W')
  assert.equal(messageAuthorLabel(messages[2], participants), '系统')
  assert.equal(messageAuthorLabel(makeMessage({ fromKind: 'session', fromSessionId: 'UNKNOWN' }), participants), 'UNKNOWN')
  assert.equal(messageRecipientLabel(messages[0], participants, 'AGS-C'), '@coordinator · 协调者 · AGS-C')
  assert.equal(messageRecipientLabel(messages[0], participants), '@coordinator · 共享收件箱')
  assert.equal(messageRecipientLabel(makeMessage({ toKind: 'coordinator', toSessionId: null }), participants), '@coordinator · 共享收件箱')
  assert.equal(messageRecipientLabel(messages[1], participants), '@session · 协调者 · AGS-C')
  assert.equal(messageRecipientLabel(messages[3], participants), '@broadcast · 广播')
  assert.equal(participantDisplayName('AGS-W', participants), '支付 Worker · AGS-W')
  assert.equal(participantDisplayName('missing', participants), 'missing')
  assert.equal(replyParentOf(messages[2], messages).id, 'M1')
  assert.equal(replyParentOf(messages[0], messages), null)

  assert.deepEqual(filterMessages(messages, { search: '重试' }, participants).map((m) => m.id), ['M2'])
  assert.deepEqual(filterMessages(messages, { kind: 'ask' }, participants).map((m) => m.id), ['M2'])
  assert.deepEqual(filterMessages(messages, { fromKind: 'system' }, participants).map((m) => m.id), ['M3'])
  assert.deepEqual(filterMessages(messages, { unreadOnly: true }, participants).map((m) => m.id), ['M2', 'M3', 'M4'])
  assert.deepEqual(filterMessages(messages, { search: '支付 Worker' }, participants).map((m) => m.id), ['M2'])
  assert.equal(messageKindLabel('handoff'), '交接')
  assert.equal(messageFromKindLabel('operator'), '操作员')
  assert.equal(messageStateLabel('queued'), '排队中')
  assert.equal(participantRoleLabel('coordinator'), '协调者')
  assert.equal(runStateLabel('paused'), '已暂停')
  assert.equal(runStateTone('paused'), 'warn')
  assert.equal(taskStateLabel('review'), '待复核')
  assert.equal(gateStateLabel('open'), '待裁决')
  assert.equal(sessionStateLabel('idle'), '空闲')
  assert.equal(runIsClosed('canceled'), true)
  assert.equal(runIsClosed('paused'), false)

  assert.match(validateOperatorMessageInput({ body: '   ', kind: 'info', toKind: 'coordinator' }), /不能为空/)
  assert.match(validateOperatorMessageInput({ body: 'x'.repeat(16001), kind: 'info', toKind: 'coordinator' }), /16000/)
  assert.match(validateOperatorMessageInput({ body: 'hi', kind: 'info', toKind: 'session' }), /目标参与者/)
  assert.match(validateOperatorMessageInput({ body: 'hi', kind: 'reply', toKind: 'coordinator' }), /回复消息/)
  assert.equal(validateOperatorMessageInput({ body: 'hi', kind: 'info', toKind: 'coordinator' }), null)
  assert.equal(validateOperatorMessageInput({ body: 'hi', kind: 'reply', toKind: 'coordinator', replyTo: 'M1' }), null)
})

test('gate helpers display resolutions, options and open gates first', () => {
  const openOld = makeGate({ id: 'G-open-old', state: 'open', createdAt: '2026-12-25T10:00:00.000Z' })
  const openNew = makeGate({ id: 'G-open-new', state: 'open', createdAt: '2026-12-25T11:00:00.000Z' })
  const resolved = makeGate({
    id: 'G-done',
    state: 'resolved',
    resolvedAt: '2026-12-25T12:00:00.000Z',
    resolvedBy: 'operator',
    resolution: { resolution: '继续', note: '观察指标', by: 'operator', at: '2026-12-25T12:00:00.000Z' },
  })
  assert.deepEqual(
    sortGates([resolved, openNew, openOld]).map((gate) => gate.id),
    ['G-open-old', 'G-open-new', 'G-done'],
  )
  const display = gateResolutionDisplay(resolved)
  assert.equal(display.resolution, '继续')
  assert.equal(display.note, '观察指标')
  assert.equal(display.label, '继续 · 观察指标')
  assert.equal(gateResolutionDisplay(makeGate({ resolution: '字符串结果' })).resolution, '字符串结果')
  assert.equal(gateResolutionDisplay(makeGate({ resolution: null })), null)
  assert.equal(gateOptionLabel('继续'), '继续')
  assert.equal(gateOptionLabel({ label: '接受', value: 'accept' }), '接受')
  assert.equal(gateOptionValue({ label: '接受', value: 'accept' }), 'accept')
  assert.equal(gateOptionValue({ id: 'x' }), 'x')
  assert.equal(findTask([makeTask({ id: 'CT-1' })], 'CT-1').id, 'CT-1')
  assert.equal(findTask([makeTask({ id: 'CT-1' })], 'missing'), null)
})

test('computeRunCounts summarizes participants, tasks, dispatches, gates and unread', () => {
  const detail = normalizeRunDetail({
    run: { id: 'RUN-1', spaceId: 'SPC-1', title: '联调', state: 'active' },
    participants: [
      { sessionId: 'AGS-C', role: 'coordinator', joinedAt: 't1', leftAt: null, state: 'running' },
      { sessionId: 'AGS-W', role: 'worker', joinedAt: 't2', leftAt: null, state: 'idle' },
      { sessionId: 'AGS-X', role: 'observer', joinedAt: 't3', leftAt: 't4', state: 'stopped' },
    ],
    tasks: [
      { id: 'CT-1', runId: 'RUN-1', title: 'A', state: 'todo' },
      { id: 'CT-2', runId: 'RUN-1', title: 'B', state: 'in_progress' },
      { id: 'CT-3', runId: 'RUN-1', title: 'C', state: 'blocked' },
      { id: 'CT-4', runId: 'RUN-1', title: 'D', state: 'done' },
    ],
    dispatches: [
      { id: 'DSP-1', runId: 'RUN-1', state: 'running', mode: 'spawn' },
      { id: 'DSP-2', runId: 'RUN-1', state: 'settled', mode: 'spawn' },
    ],
    gates: [
      { id: 'G1', runId: 'RUN-1', title: 'g1', state: 'open' },
      { id: 'G2', runId: 'RUN-1', title: 'g2', state: 'resolved' },
    ],
    unreadCount: 2,
  })
  const counts = computeRunCounts(detail)
  assert.deepEqual(counts, {
    participantTotal: 3,
    participantActive: 2,
    taskTotal: 4,
    openTasks: 3,
    doneTasks: 1,
    blockedTasks: 1,
    activeDispatches: 1,
    openGates: 1,
    unread: 2,
  })
  const liveCounts = computeRunCounts(detail, [
    makeMessage({ fromKind: 'operator', state: 'delivered', readAt: null }),
    makeMessage({ fromKind: 'session', state: 'delivered', readAt: null }),
    makeMessage({ fromKind: 'session', state: 'delivered', readAt: 't' }),
  ])
  assert.equal(liveCounts.unread, 1)
})
