import assert from 'node:assert/strict'
import test from 'node:test'
import {
  agentCapabilitySummary,
  agentDisplayName,
  agentEffortLabel,
  agentModeLabel,
  agentSessionTitle,
  agentStateLabel,
  agentStateTone,
  authStateLabel,
  buildAgentSessionsQuery,
  canRestartAgentSession,
  canSendAgentMessage,
  canStopAgentSession,
  filterAgentSessions,
  isAgentActive,
  isAgentTerminal,
  mergeAgentTimeline,
  mergeMessageLists,
  messagesFromEvents,
  normalizeAgentEventsResponse,
  normalizeAgentMessage,
  normalizeAgentProfileList,
  normalizeAgentRuntime,
  normalizeAgentRuntimeList,
  normalizeAgentSession,
  normalizeAgentSessionList,
  normalizeAgentTerminalSnapshot,
  queuedOutgoingMessages,
  runRoleLabel,
  runtimeModelIds,
  runtimeStatus,
  runtimeSupportsChatMode,
  sessionNeedsAttention,
  timelineSourceLabel,
} from '../src/studio/agents/agentModel.ts'

function makeSession(overrides = {}) {
  return {
    id: 'AGS-1',
    spaceId: 'SPC-1',
    projectId: 'PRJ-1',
    worktreePath: '/wt/api-agent-1',
    worktreeId: 'WT-1',
    conversationId: null,
    agentId: 'codex',
    profileId: null,
    mode: 'chat',
    title: '修复支付回调',
    state: 'idle',
    externalSessionId: null,
    model: 'gpt-6-astra',
    effort: 'high',
    pid: 1234,
    launchArgv: ['codex'],
    envKeys: ['MATRIX_AGENT_TOKEN'],
    capabilities: {},
    lastActivityAt: '2026-12-25T11:55:00.000Z',
    lastReadSeq: 0,
    createdAt: '2026-12-25T11:00:00.000Z',
    updatedAt: '2026-12-25T11:55:00.000Z',
    endedAt: null,
    exitCode: null,
    error: null,
    unread: false,
    needsAttention: false,
    runId: null,
    role: null,
    agentName: null,
    ...overrides,
  }
}

test('normalizeAgentRuntime handles string models, missing CLIs, remediation and error objects', () => {
  const runtime = normalizeAgentRuntime({
    agentId: 'codex',
    displayName: 'Codex',
    source: 'builtin',
    installed: true,
    executablePath: '/usr/local/bin/codex',
    version: '1.2.3',
    authState: 'ready',
    capabilities: {
      chatModes: ['structured', 'pty'],
      terminal: true,
      resume: true,
      models: true,
      streaming: true,
      attachments: false,
      supportedArgs: ['--model', '--effort'],
    },
    models: ['gpt-6-astra', 'gpt-6-mini'],
    defaultModel: 'gpt-6-astra',
    enabled: true,
    error: { code: 'PROBE_WARN', message: 'slow probe' },
    remediation: null,
    detectedAt: '2026-12-25T11:00:00.000Z',
    updatedAt: '2026-12-25T11:00:00.000Z',
  })
  assert.equal(runtime.agentId, 'codex')
  assert.equal(runtime.installed, true)
  assert.deepEqual(runtime.models, [{ id: 'gpt-6-astra' }, { id: 'gpt-6-mini' }])
  assert.deepEqual(runtimeModelIds(runtime), ['gpt-6-astra', 'gpt-6-mini'])
  assert.equal(runtime.capabilities.models, true)
  assert.equal(runtime.error, 'slow probe')
  assert.deepEqual(agentCapabilitySummary(runtime), ['结构化 Chat', 'PTY Chat', '终端', '可恢复'])
  assert.equal(runtimeStatus(runtime).available, true)
  assert.equal(runtimeStatus(runtime).label, '探测异常')
  assert.equal(runtimeSupportsChatMode(runtime, 'terminal'), true)
  assert.equal(runtimeSupportsChatMode(runtime, 'chat'), true)

  const missing = normalizeAgentRuntime({
    agent_id: 'gemini',
    display_name: 'Gemini CLI',
    installed: false,
    auth_state: 'unknown',
    capabilities: {},
    models: [],
    enabled: true,
    remediation: { hint: '请安装 Gemini CLI', command: 'npm i -g @google/gemini-cli' },
  })
  assert.equal(missing.agentId, 'gemini')
  assert.equal(missing.installed, false)
  assert.equal(missing.displayName, 'Gemini CLI')
  assert.equal(missing.models.length, 0)
  assert.equal(missing.capabilities.terminal, true)
  assert.equal(missing.capabilities.resume, false)
  assert.match(missing.remediation, /请安装 Gemini CLI/)
  assert.match(missing.remediation, /npm i -g/)
  const missingStatus = runtimeStatus(missing)
  assert.equal(missingStatus.available, false)
  assert.equal(missingStatus.label, '未安装')

  const needsLogin = normalizeAgentRuntime({
    agentId: 'claude',
    installed: true,
    authState: 'needs_login',
    enabled: true,
    capabilities: { chatModes: ['pty'], terminal: false },
    remediation: null,
  })
  assert.equal(runtimeStatus(needsLogin).label, '需要登录')
  assert.equal(runtimeSupportsChatMode(needsLogin, 'chat'), true)
  assert.equal(runtimeSupportsChatMode(needsLogin, 'terminal'), false)
  assert.match(needsLogin.remediation ?? '', /登录/)
  assert.equal(authStateLabel('ready'), '已就绪')
  assert.equal(authStateLabel('needs_login'), '需要登录')

  const disabled = normalizeAgentRuntime({ agentId: 'pi', installed: true, enabled: false })
  assert.equal(runtimeStatus(disabled).available, false)
  assert.equal(runtimeStatus(disabled).label, '已停用')

  const list = normalizeAgentRuntimeList({
    items: [runtime, missing],
    refreshedAt: '2026-12-25T12:00:00.000Z',
  })
  assert.equal(list.items.length, 2)
  assert.equal(list.refreshedAt, '2026-12-25T12:00:00.000Z')
  assert.equal(normalizeAgentRuntimeList(null).items.length, 0)
})

test('agent session normalizers tolerate wrapped/snake_case payloads and error objects', () => {
  const session = normalizeAgentSession({
    id: 'AGS-2',
    space_id: 'SPC-9',
    project_id: 'PRJ-9',
    worktree_path: '/wt/agent-2',
    worktree_id: 'WT-2',
    agent_id: 'claude',
    mode: 'terminal',
    title: '',
    state: 'failed',
    effort: 'medium',
    launch_argv_json: ['claude'],
    error_json: { code: 'EXIT', message: 'process crashed' },
    last_activity_at: '2026-12-25T11:00:00.000Z',
    created_at: '2026-12-25T10:00:00.000Z',
    updated_at: '2026-12-25T11:00:00.000Z',
    run_id: 'RUN-1',
    role: 'worker',
  })
  assert.equal(session.id, 'AGS-2')
  assert.equal(session.spaceId, 'SPC-9')
  assert.equal(session.projectId, 'PRJ-9')
  assert.equal(session.worktreePath, '/wt/agent-2')
  assert.equal(session.worktreeId, 'WT-2')
  assert.equal(session.agentId, 'claude')
  assert.equal(session.mode, 'terminal')
  assert.equal(session.effort, 'medium')
  assert.equal(session.error, 'process crashed')
  assert.equal(session.runId, 'RUN-1')
  assert.equal(session.role, 'worker')
  assert.equal(session.createdAt, '2026-12-25T10:00:00.000Z')
  assert.equal(sessionNeedsAttention(session), true)

  const active = makeSession({ state: 'idle' })
  assert.equal(sessionNeedsAttention(active), false)
  assert.equal(sessionNeedsAttention(makeSession({ unread: true })), true)
  assert.equal(sessionNeedsAttention(makeSession({ state: 'unknown' })), true)

  const list = normalizeAgentSessionList({
    items: [makeSession(), makeSession({ id: 'AGS-3', state: 'running' })],
    nextCursor: 'cursor-2',
  })
  assert.equal(list.items.length, 2)
  assert.equal(list.nextCursor, 'cursor-2')
  assert.equal(normalizeAgentSessionList({ items: [] }).nextCursor, null)

  const profileList = normalizeAgentProfileList({ items: [{ id: 'PRF-1', agentId: 'codex', label: '默认', is_default: true }] })
  assert.equal(profileList[0].id, 'PRF-1')
  assert.equal(profileList[0].isDefault, true)
  assert.deepEqual(profileList[0].envRefs, [])
})

test('session state helpers, display names and filters behave consistently', () => {
  assert.equal(agentStateLabel('running'), '运行中')
  assert.equal(agentStateLabel('idle'), '空闲')
  assert.equal(agentStateLabel('failed'), '失败')
  assert.equal(agentStateLabel('stopped'), '已停止')
  assert.equal(agentStateTone('running'), 'ok')
  assert.equal(agentStateTone('failed'), 'danger')
  assert.equal(isAgentActive('starting'), true)
  assert.equal(isAgentActive('idle'), true)
  assert.equal(isAgentActive('exited'), false)
  assert.equal(isAgentTerminal('failed'), true)
  assert.equal(isAgentTerminal('running'), false)
  assert.equal(canSendAgentMessage('idle'), true)
  assert.equal(canSendAgentMessage('running'), true)
  assert.equal(canSendAgentMessage('failed'), false)
  assert.equal(canSendAgentMessage(makeSession({ state: 'stopped' })), false)
  assert.equal(canStopAgentSession('running'), true)
  assert.equal(canStopAgentSession('stopped'), false)
  assert.equal(canRestartAgentSession('failed'), true)
  assert.equal(canRestartAgentSession('starting'), false)
  assert.equal(agentModeLabel('terminal'), '终端')
  assert.equal(agentModeLabel('chat'), 'Chat')
  assert.equal(agentEffortLabel('high'), '高')
  assert.equal(agentEffortLabel(null), '默认')
  assert.equal(runRoleLabel('coordinator'), '协调者')
  assert.equal(runRoleLabel(null), '独立会话')
  assert.equal(agentDisplayName(makeSession({ agentId: 'codex' }), [normalizeAgentRuntime({ agentId: 'codex', displayName: 'Codex CLI', installed: true })]), 'Codex CLI')
  assert.equal(agentDisplayName(makeSession({ agentId: 'codex', agentName: 'Custom Codex' })), 'Custom Codex')
  assert.equal(agentSessionTitle(makeSession({ title: '' })), 'codex · AGS-1')
  assert.equal(agentSessionTitle(makeSession({ title: '测试' })), '测试')
})

test('session filters and query builder support search, agent, state, space and attention ordering', () => {
  const sessions = [
    makeSession({ id: 'AGS-old', state: 'running', updatedAt: '2026-12-25T10:00:00.000Z', lastActivityAt: null, title: '旧会话' }),
    makeSession({ id: 'AGS-idle', state: 'idle', updatedAt: '2026-12-25T09:00:00.000Z', lastActivityAt: null, title: '等待回调修复' }),
    makeSession({ id: 'AGS-failed', state: 'failed', updatedAt: '2026-12-25T08:00:00.000Z', lastActivityAt: null, title: '失败会话', agentId: 'claude', spaceId: 'SPC-2' }),
    makeSession({ id: 'AGS-new', state: 'running', updatedAt: '2026-12-25T11:00:00.000Z', lastActivityAt: null, title: '最新会话' }),
  ]
  assert.deepEqual(
    filterAgentSessions(sessions, {}).map((session) => session.id),
    ['AGS-failed', 'AGS-new', 'AGS-old', 'AGS-idle'],
  )
  assert.deepEqual(
    filterAgentSessions(sessions, { state: 'running' }).map((session) => session.id),
    ['AGS-new', 'AGS-old'],
  )
  assert.deepEqual(
    filterAgentSessions(sessions, { agentId: 'claude' }).map((session) => session.id),
    ['AGS-failed'],
  )
  assert.deepEqual(
    filterAgentSessions(sessions, { spaceId: 'SPC-2' }).map((session) => session.id),
    ['AGS-failed'],
  )
  assert.deepEqual(
    filterAgentSessions(sessions, { q: '回调' }).map((session) => session.id),
    ['AGS-idle'],
  )
  assert.equal(
    buildAgentSessionsQuery({ q: '支付 回调', agentId: 'codex', state: 'running', spaceId: 'SPC-1', projectId: 'PRJ-1', runId: 'RUN-1' }, 25),
    '?q=%E6%94%AF%E4%BB%98+%E5%9B%9E%E8%B0%83&agentId=codex&state=running&spaceId=SPC-1&projectId=PRJ-1&runId=RUN-1&limit=25',
  )
  assert.equal(
    buildAgentSessionsQuery({ q: '旧会话' }, 80, 'cursor/page=='),
    '?q=%E6%97%A7%E4%BC%9A%E8%AF%9D&cursor=cursor%2Fpage%3D%3D&limit=80',
  )
  assert.equal(buildAgentSessionsQuery({}, 0), '')
})

test('event/terminal/message normalizers tolerate wire variants', () => {
  const events = normalizeAgentEventsResponse({
    items: [
      { seq: 3, kind: 'message', role: 'user', payload: { body: 'hi' }, createdAt: 't1' },
      { id: 5, kind: 'state', role: 'system', payload: '{"state":"running"}', created_at: 't2' },
    ],
    hasMore: true,
  })
  assert.equal(events.items.length, 2)
  assert.equal(events.items[0].seq, 3)
  assert.equal(events.items[1].seq, 5)
  assert.deepEqual(events.items[1].payload, { state: 'running' })
  assert.equal(events.nextAfter, 5)
  assert.equal(events.hasMore, true)

  const snapshot = normalizeAgentTerminalSnapshot({
    output: 'hello',
    chunks: [{ seq: 1, data: 'hello' }],
    cursor: 1,
    nextCursor: 2,
    truncated: true,
    reset: false,
    state: 'running',
    backend: null,
    cols: 100,
    rows: 30,
  })
  assert.equal(snapshot.output, 'hello')
  assert.equal(snapshot.nextCursor, 2)
  assert.equal(snapshot.truncated, true)
  assert.equal(snapshot.backend, 'pty')
  assert.equal(normalizeAgentTerminalSnapshot({ snapshot: { state: 'exited', cursor: 4 } }).nextCursor, 4)

  const message = normalizeAgentMessage({
    id: 'MSG-1',
    session_id: 'AGS-1',
    client_request_id: 'C-1',
    direction: 'out',
    body: 'done',
    state: 'failed',
    error: { code: 'X', message: 'bad' },
    created_at: '2026-12-25T11:00:00.000Z',
  })
  assert.equal(message.id, 'MSG-1')
  assert.equal(message.clientRequestId, 'C-1')
  assert.equal(message.error, 'bad')
  assert.equal(message.direction, 'out')

  const queued = mergeMessageLists(
    [normalizeAgentMessage({ id: 'M1', direction: 'in', body: 'one', state: 'queued', createdAt: '2026-12-25T11:00:02.000Z' })],
    [
      normalizeAgentMessage({ id: 'M1', direction: 'in', body: 'one', state: 'delivered', createdAt: '2026-12-25T11:00:02.000Z' }),
      normalizeAgentMessage({ id: 'M0', direction: 'in', body: 'zero', state: 'queued', createdAt: '2026-12-25T11:00:01.000Z' }),
    ],
  )
  assert.deepEqual(queued.map((item) => item.id), ['M0', 'M1'])
  assert.equal(queued[1].state, 'delivered')
  assert.deepEqual(queuedOutgoingMessages(queued).map((item) => item.id), ['M0'])
})

test('mergeMessageLists reconciles event and response IDs by client request without hiding intentional repeats', () => {
  const eventRow = normalizeAgentMessage({
    id: 'evt-7',
    sessionId: 'AGS-1',
    clientRequestId: 'CLIENT-9',
    direction: 'in',
    body: '同一次发送',
    state: 'queued',
    createdAt: '2026-12-25T11:00:02.000Z',
  })
  const responseRow = normalizeAgentMessage({
    id: 'MSG-9',
    sessionId: 'AGS-1',
    clientRequestId: 'CLIENT-9',
    direction: 'in',
    body: '同一次发送',
    state: 'delivered',
    createdAt: '2026-12-25T11:00:02.120Z',
  })
  const intentionalRepeat = normalizeAgentMessage({
    id: 'MSG-10',
    sessionId: 'AGS-1',
    clientRequestId: 'CLIENT-10',
    direction: 'in',
    body: '同一次发送',
    state: 'delivered',
    createdAt: '2026-12-25T11:00:02.120Z',
  })

  for (const merged of [
    mergeMessageLists([eventRow], [responseRow, intentionalRepeat]),
    mergeMessageLists([responseRow], [eventRow, intentionalRepeat]),
  ]) {
    assert.equal(merged.length, 2)
    const reconciled = merged.find((item) => item.clientRequestId === 'CLIENT-9')
    assert.equal(reconciled?.id, 'MSG-9')
    assert.equal(reconciled?.state, 'delivered')
    assert.equal(reconciled?.createdAt, '2026-12-25T11:00:02.000Z')
    assert.ok(merged.some((item) => item.clientRequestId === 'CLIENT-10'))
  }
})

test('mergeAgentTimeline uses backend clientId to keep one event and response bubble', () => {
  const events = [
    {
      seq: 12,
      kind: 'message',
      role: 'user',
      payload: {
        clientId: 'CLIENT-12',
        direction: 'in',
        body: '迟到确认',
        state: 'queued',
      },
      createdAt: '2026-12-25T11:00:02.000Z',
    },
  ]
  const derived = messagesFromEvents(events, 'AGS-1')
  assert.equal(derived[0].clientRequestId, 'CLIENT-12')
  const messages = mergeMessageLists(derived, [
    normalizeAgentMessage({
      id: 'MSG-12',
      sessionId: 'AGS-1',
      clientRequestId: 'CLIENT-12',
      direction: 'in',
      body: '迟到确认',
      state: 'applied',
      createdAt: '2026-12-25T11:00:02.120Z',
    }),
  ])
  const timeline = mergeAgentTimeline({ events, messages, agentName: 'Pi' })

  assert.equal(timeline.length, 1)
  assert.equal(timeline[0].key, 'msg:MSG-12')
  assert.equal(timeline[0].messageState, 'applied')
})

test('mergeAgentTimeline merges events and messages chronologically with honest PTY labeling', () => {
  const events = [
    { seq: 1, kind: 'state', role: 'system', payload: { state: 'running', previousState: 'starting' }, createdAt: '2026-12-25T12:00:01.000Z' },
    { seq: 2, kind: 'message', role: 'user', payload: { messageId: 'MSG-1', direction: 'in', body: '你好', state: 'delivered' }, createdAt: '2026-12-25T12:00:02.000Z' },
    { seq: 3, kind: 'message', role: 'assistant', payload: { messageId: 'MSG-2', direction: 'out', body: 'PTY 原始输出', state: 'delivered', source: 'pty', raw: true }, createdAt: '2026-12-25T12:00:03.000Z' },
    { seq: 4, kind: 'tool', role: 'tool', payload: { name: 'read_file', summary: 'src/a.ts' }, createdAt: '2026-12-25T12:00:04.000Z' },
    { seq: 5, kind: 'error', role: 'system', payload: { message: 'boom' }, createdAt: '2026-12-25T12:00:05.000Z' },
    { seq: 6, kind: 'output', role: 'assistant', payload: { text: 'raw chunk', source: 'pty' }, createdAt: '2026-12-25T12:00:06.000Z' },
    { seq: 7, kind: 'usage', role: 'system', payload: { inputTokens: 10, outputTokens: 3 }, createdAt: '2026-12-25T12:00:07.000Z' },
    { seq: 8, kind: 'message', role: 'assistant', payload: { messageId: 'MSG-3', body: '结构化回答', source: 'structured' }, createdAt: '2026-12-25T12:00:08.000Z' },
    { seq: 9, kind: 'message', role: 'assistant', payload: { body: '无 ID 的 PTY 回复' }, createdAt: '2026-12-25T12:00:09.000Z' },
    { seq: 10, kind: 'status', role: 'system', payload: { status: 'working', note: '检查中' }, createdAt: '2026-12-25T12:00:10.000Z' },
    { seq: 11, kind: 'message', role: 'assistant', payload: { messageId: 'MSG-EVT', body: '仅事件消息' }, createdAt: '2026-12-25T12:00:11.000Z' },
  ]
  const messages = [
    normalizeAgentMessage({ id: 'MSG-1', direction: 'in', body: '你好', state: 'delivered', createdAt: '2026-12-25T12:00:02.000Z' }),
    normalizeAgentMessage({ id: 'MSG-2', direction: 'out', body: 'PTY 原始输出', state: 'delivered', source: 'pty', raw: true, createdAt: '2026-12-25T12:00:03.000Z' }),
    normalizeAgentMessage({ id: 'MSG-3', direction: 'out', body: '结构化回答', state: 'delivered', source: 'structured', createdAt: '2026-12-25T12:00:08.000Z' }),
    normalizeAgentMessage({ id: 'MSG-X', direction: 'out', body: '无 ID 的 PTY 回复', state: 'delivered', createdAt: '2026-12-25T12:00:09.000Z' }),
  ]
  const timeline = mergeAgentTimeline({ events, messages, agentName: 'Codex' })
  assert.equal(timeline.length, 11)
  assert.equal(timeline[0].kind, 'state')
  assert.equal(timeline[0].text, '状态：启动中 → 运行中')
  assert.equal(timeline[1].key, 'msg:MSG-1')
  assert.equal(timeline[1].role, 'user')
  assert.equal(timeline[1].sourceLabel, '会话消息')
  assert.equal(timeline[1].unstructured, false)

  const ptyEntry = timeline.find((entry) => entry.key === 'msg:MSG-2')
  assert.equal(ptyEntry.role, 'assistant')
  assert.equal(ptyEntry.source, 'pty')
  assert.equal(ptyEntry.sourceLabel, 'PTY · 未结构化')
  assert.equal(ptyEntry.unstructured, true)
  assert.equal(ptyEntry.authorLabel, 'Codex')

  const tool = timeline.find((entry) => entry.kind === 'tool')
  assert.equal(tool.role, 'tool')
  assert.match(tool.text, /read_file · src\/a\.ts/)
  assert.equal(tool.sourceLabel, '结构化输出')

  const error = timeline.find((entry) => entry.kind === 'error')
  assert.equal(error.role, 'system')
  assert.equal(error.text, '错误：boom')

  const output = timeline.find((entry) => entry.kind === 'output')
  assert.equal(output.kind, 'output')
  assert.equal(output.source, 'pty')
  assert.equal(output.unstructured, true)

  const usage = timeline.find((entry) => entry.kind === 'usage')
  assert.match(usage.text, /输入 10 tokens · 输出 3 tokens/)

  const structured = timeline.find((entry) => entry.key === 'msg:MSG-3')
  assert.equal(structured.source, 'structured')
  assert.equal(structured.sourceLabel, '结构化输出')
  assert.equal(structured.unstructured, false)

  const deduped = timeline.find((entry) => entry.key === 'msg:MSG-X')
  assert.equal(deduped.source, 'unknown')
  assert.equal(deduped.sourceLabel, '来源未标注')
  assert.equal(deduped.unstructured, false)

  const status = timeline.find((entry) => entry.kind === 'status')
  assert.match(status.text, /working/)
  assert.match(status.text, /检查中/)

  const eventOnly = timeline.find((entry) => entry.key === 'evt:11')
  assert.ok(eventOnly)
  assert.equal(eventOnly.messageId, 'MSG-EVT')
  assert.equal(eventOnly.source, 'unknown')
  assert.equal(eventOnly.text, '仅事件消息')

  // Derived messages keep PTY and structured sources for consistent labeling.
  const derived = messagesFromEvents(events, 'AGS-1')
  assert.deepEqual(derived.map((item) => item.id), ['MSG-1', 'MSG-2', 'MSG-3', 'evt-9', 'MSG-EVT'])
  assert.equal(derived.find((item) => item.id === 'MSG-2').source, 'pty')
  assert.equal(derived.find((item) => item.id === 'MSG-2').raw, true)
  assert.equal(derived.find((item) => item.id === 'MSG-3').source, 'structured')
  assert.equal(timelineSourceLabel('pty'), 'PTY · 未结构化')
})
