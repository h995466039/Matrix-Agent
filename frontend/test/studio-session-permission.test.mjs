import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_PERMISSION_META,
  SESSION_PERMISSION_MODES,
  SESSION_PERMISSION_ORDER,
  TOOL_CALL_CATEGORY_META,
  TOOL_CALL_CATEGORY_ORDER,
  TOOL_CALL_STATE_META,
  TOOL_CALL_STATE_ORDER,
  defaultSessionPermissionState,
  isSessionPermissionMode,
  isStudioToolCallCategory,
  isStudioToolCallState,
  normalizeSessionPermissionState,
  parseStudioToolCallPayload,
  permissionChangeNotice,
  sessionPermissionClass,
  sessionPermissionLabel,
  sessionPermissionMeta,
  toolCallCategoryMeta,
  toolCallStateMeta,
  toolDecisionLabel,
  toolApprovalExpiryLabel,
} from '../src/studio/conversation/permissionModel.ts'

test('session permission metadata is complete, ordered and unique', () => {
  assert.deepEqual(SESSION_PERMISSION_ORDER, [
    'ask',
    'accept_edits',
    'approve_for_me',
    'full_access',
  ])
  assert.deepEqual(
    SESSION_PERMISSION_MODES.map((entry) => entry.mode),
    SESSION_PERMISSION_ORDER,
  )
  assert.equal(new Set(SESSION_PERMISSION_MODES.map((entry) => entry.label)).size, 4)
  assert.equal(new Set(SESSION_PERMISSION_MODES.map((entry) => entry.shortLabel)).size, 4)
  assert.equal(new Set(SESSION_PERMISSION_MODES.map((entry) => entry.description)).size, 4)
  assert.equal(new Set(SESSION_PERMISSION_MODES.map((entry) => entry.className)).size, 4)

  assert.equal(SESSION_PERMISSION_META.ask.label, '询问批准')
  assert.equal(
    SESSION_PERMISSION_META.ask.description,
    '只读自动执行，修改、创建与执行前先询问你',
  )
  assert.equal(SESSION_PERMISSION_META.accept_edits.label, '接受编辑')
  assert.equal(
    SESSION_PERMISSION_META.accept_edits.description,
    '工作区文件编辑自动执行，创建、执行与删除前询问',
  )
  assert.equal(SESSION_PERMISSION_META.approve_for_me.label, '替我批准')
  assert.equal(
    SESSION_PERMISSION_META.approve_for_me.description,
    '常规创建、编辑与执行自动完成，破坏性操作仍需确认',
  )
  assert.equal(SESSION_PERMISSION_META.full_access.label, '完全访问')
  assert.equal(
    SESSION_PERMISSION_META.full_access.description,
    '所有会话工具自动执行，不再逐次确认',
  )

  // Full access must be visually flagged as a warning, never silently enabled.
  assert.equal(SESSION_PERMISSION_META.full_access.warning, true)
  assert.equal(SESSION_PERMISSION_META.full_access.tone, 'warn')
  assert.equal(SESSION_PERMISSION_META.full_access.className, 'is-full')
  for (const mode of ['ask', 'accept_edits', 'approve_for_me']) {
    assert.equal(SESSION_PERMISSION_META[mode].warning, false)
    assert.notEqual(SESSION_PERMISSION_META[mode].tone, 'warn')
  }

  for (const mode of SESSION_PERMISSION_ORDER) {
    assert.equal(isSessionPermissionMode(mode), true)
    assert.equal(sessionPermissionMeta(mode).mode, mode)
    assert.equal(sessionPermissionLabel(mode), SESSION_PERMISSION_META[mode].label)
    assert.equal(sessionPermissionLabel(mode, true), SESSION_PERMISSION_META[mode].shortLabel)
    assert.equal(sessionPermissionClass(mode), SESSION_PERMISSION_META[mode].className)
  }
})

test('session permission helpers fall back safely to ask', () => {
  assert.equal(isSessionPermissionMode('bogus'), false)
  assert.equal(isSessionPermissionMode(null), false)
  assert.equal(sessionPermissionMeta('bogus').mode, 'ask')
  assert.equal(sessionPermissionMeta(undefined).label, '询问批准')
  assert.equal(sessionPermissionLabel('', true), '询问')
  assert.equal(sessionPermissionClass(null), 'is-ask')
})

test('tool call category and state metadata cover all values with unique labels/classes', () => {
  assert.deepEqual(TOOL_CALL_CATEGORY_ORDER, ['read', 'edit', 'create', 'execute', 'destructive'])
  assert.deepEqual(TOOL_CALL_STATE_ORDER, [
    'awaiting_approval',
    'running',
    'completed',
    'failed',
    'denied',
    'canceled',
  ])

  const expectedCategoryLabels = {
    read: '只读',
    edit: '编辑',
    create: '创建',
    execute: '执行',
    destructive: '破坏性',
  }
  for (const category of TOOL_CALL_CATEGORY_ORDER) {
    const meta = TOOL_CALL_CATEGORY_META[category]
    assert.equal(meta.category, category)
    assert.equal(meta.label, expectedCategoryLabels[category])
    assert.ok(meta.description.length > 0)
    assert.equal(isStudioToolCallCategory(category), true)
    assert.equal(toolCallCategoryMeta(category), meta)
  }
  assert.equal(TOOL_CALL_CATEGORY_META.destructive.danger, true)
  for (const category of ['read', 'edit', 'create', 'execute']) {
    assert.equal(TOOL_CALL_CATEGORY_META[category].danger, false)
  }
  assert.equal(new Set(TOOL_CALL_CATEGORY_ORDER.map((c) => TOOL_CALL_CATEGORY_META[c].className)).size, 5)
  assert.equal(toolCallCategoryMeta('bogus').className, 'is-unknown')
  assert.equal(toolCallCategoryMeta(null).category, 'unknown')
  assert.equal(isStudioToolCallCategory('bogus'), false)

  const expectedStateLabels = {
    awaiting_approval: '等待批准',
    running: '运行中',
    completed: '已完成',
    failed: '失败',
    denied: '已拒绝',
    canceled: '已取消',
  }
  for (const state of TOOL_CALL_STATE_ORDER) {
    const meta = TOOL_CALL_STATE_META[state]
    assert.equal(meta.state, state)
    assert.equal(meta.label, expectedStateLabels[state])
    assert.equal(isStudioToolCallState(state), true)
    assert.equal(toolCallStateMeta(state), meta)
  }
  assert.equal(TOOL_CALL_STATE_META.awaiting_approval.terminal, false)
  assert.equal(TOOL_CALL_STATE_META.running.terminal, false)
  for (const state of ['completed', 'failed', 'denied', 'canceled']) {
    assert.equal(TOOL_CALL_STATE_META[state].terminal, true)
  }
  assert.equal(new Set(TOOL_CALL_STATE_ORDER.map((s) => TOOL_CALL_STATE_META[s].className)).size, 6)
  assert.equal(new Set(TOOL_CALL_STATE_ORDER.map((s) => TOOL_CALL_STATE_META[s].tone)).size >= 4, true)
  assert.equal(toolCallStateMeta('bogus').className, 'is-unknown')
  assert.equal(toolCallStateMeta(undefined).state, 'unknown')
  assert.equal(isStudioToolCallState('bogus'), false)

  assert.equal(toolDecisionLabel('auto'), '自动执行')
  assert.equal(toolDecisionLabel('approved'), '已批准')
  assert.equal(toolDecisionLabel('denied'), '已拒绝')
  assert.equal(toolDecisionLabel(null), '')
  assert.equal(toolDecisionLabel('other'), '')
})

test('session permission state normalizes defaults and invalid values', () => {
  assert.deepEqual(defaultSessionPermissionState(), {
    mode: 'ask',
    updatedAt: null,
    activeMode: null,
    appliesToNextTurn: false,
  })
  assert.deepEqual(normalizeSessionPermissionState(null), defaultSessionPermissionState())
  assert.deepEqual(normalizeSessionPermissionState({ mode: 'bogus', updatedAt: 4 }), {
    mode: 'ask',
    updatedAt: null,
    activeMode: null,
    appliesToNextTurn: false,
  })

  const active = normalizeSessionPermissionState({
    mode: 'full_access',
    updatedAt: '2026-12-25T00:00:00.000Z',
    activeMode: 'ask',
    appliesToNextTurn: true,
  })
  assert.deepEqual(active, {
    mode: 'full_access',
    updatedAt: '2026-12-25T00:00:00.000Z',
    activeMode: 'ask',
    appliesToNextTurn: true,
  })

  // Derived when the backend omits appliesToNextTurn.
  assert.equal(
    normalizeSessionPermissionState({ mode: 'accept_edits', activeMode: 'ask' }).appliesToNextTurn,
    true,
  )
  assert.equal(
    normalizeSessionPermissionState({ mode: 'accept_edits', activeMode: 'accept_edits' })
      .appliesToNextTurn,
    false,
  )
  assert.equal(
    normalizeSessionPermissionState({ mode: 'accept_edits', activeMode: 'bogus' }).activeMode,
    null,
  )
})

test('permission change notice explains frozen active mode and next-turn changes', () => {
  assert.equal(permissionChangeNotice(null), null)
  assert.equal(
    permissionChangeNotice({ mode: 'ask', updatedAt: null, activeMode: null, appliesToNextTurn: false }),
    null,
  )
  assert.equal(
    permissionChangeNotice({
      mode: 'full_access',
      updatedAt: '2026-12-25T00:00:00.000Z',
      activeMode: 'ask',
      appliesToNextTurn: true,
    }),
    '当前运行中的回复继续使用「询问批准」，新权限将在下一条消息生效',
  )
  assert.equal(
    permissionChangeNotice({
      mode: 'accept_edits',
      updatedAt: '2026-12-25T00:00:00.000Z',
      activeMode: 'accept_edits',
      appliesToNextTurn: true,
    }),
    '更改将在下一条消息生效',
  )
})

test('tool call payload parser validates shape, fills defaults and rejects legacy payloads', () => {
  const base = {
    callId: 'CALL-1',
    name: 'write_file',
    tool: 'studio_write_file',
    title: '修改 README.md',
    category: 'edit',
    state: 'awaiting_approval',
    permissionMode: 'ask',
    approvalRequired: true,
    decision: null,
    summary: '更新 README 说明',
    argsPreview: '{"path":"README.md"}',
  }
  const parsed = parseStudioToolCallPayload(base)
  assert.ok(parsed)
  assert.equal(parsed.callId, 'CALL-1')
  assert.equal(parsed.title, '修改 README.md')
  assert.equal(parsed.category, 'edit')
  assert.equal(parsed.state, 'awaiting_approval')
  assert.equal(parsed.permissionMode, 'ask')
  assert.equal(parsed.decision, null)
  assert.equal(parsed.argsPreview, '{"path":"README.md"}')
  assert.equal(parsed.resultPreview, undefined)
  assert.equal(parsed.error, undefined)
  assert.equal(parsed.durationMs, undefined)
  assert.equal(parsed.decidedAt, null)
  assert.equal(parsed.finishedAt, null)

  // Optional fields are preserved.
  const completed = parseStudioToolCallPayload({
    ...base,
    state: 'completed',
    approvalRequired: false,
    decision: 'auto',
    permissionMode: 'accept_edits',
    resultPreview: 'ok',
    durationMs: 1234,
    decidedAt: '2026-12-25T00:00:00.000Z',
    finishedAt: '2026-12-25T00:00:01.000Z',
    error: { code: '', message: '' },
  })
  assert.ok(completed)
  assert.equal(completed.state, 'completed')
  assert.equal(completed.decision, 'auto')
  assert.equal(completed.permissionMode, 'accept_edits')
  assert.equal(completed.resultPreview, 'ok')
  assert.equal(completed.durationMs, 1234)
  assert.equal(completed.decidedAt, '2026-12-25T00:00:00.000Z')
  assert.equal(completed.finishedAt, '2026-12-25T00:00:01.000Z')
  assert.equal(completed.error, undefined)

  // Malformed / missing fields fall back or reject.
  assert.equal(parseStudioToolCallPayload(null), null)
  assert.equal(parseStudioToolCallPayload('not-an-object'), null)
  assert.equal(parseStudioToolCallPayload([]), null)
  assert.equal(parseStudioToolCallPayload({ ...base, callId: '' }), null)
  assert.equal(parseStudioToolCallPayload({ ...base, state: 'queued' }), null)
  assert.equal(parseStudioToolCallPayload({ ...base, category: 'delete' }), null)
  // Legacy generic activity payload without category/callId uses ToolStepRow.
  assert.equal(
    parseStudioToolCallPayload({ tool: 'shell', state: 'running', summary: 'ls' }),
    null,
  )

  const defaults = parseStudioToolCallPayload({
    callId: 'CALL-2',
    category: 'execute',
    state: 'awaiting_approval',
  })
  assert.ok(defaults)
  assert.equal(defaults.title, '工具调用')
  assert.equal(defaults.name, '工具调用')
  assert.equal(defaults.tool, '工具调用')
  assert.equal(defaults.summary, '工具调用')
  assert.equal(defaults.argsPreview, '')
  assert.equal(defaults.permissionMode, 'ask')
  assert.equal(defaults.approvalRequired, true)
  assert.equal(defaults.decision, null)

  const failed = parseStudioToolCallPayload({
    ...base,
    state: 'failed',
    approvalRequired: undefined,
    permissionMode: 'bogus',
    decision: 'maybe',
    durationMs: -5,
    error: { code: '', message: 'permission denied by OS' },
  })
  assert.ok(failed)
  assert.equal(failed.approvalRequired, false)
  assert.equal(failed.permissionMode, 'ask')
  assert.equal(failed.decision, null)
  assert.equal(failed.durationMs, undefined)
  assert.deepEqual(failed.error, {
    code: 'TOOL_CALL_FAILED',
    message: 'permission denied by OS',
  })

  const codeOnlyError = parseStudioToolCallPayload({
    ...base,
    state: 'denied',
    error: { code: 'USER_DENIED' },
  })
  assert.ok(codeOnlyError)
  assert.deepEqual(codeOnlyError.error, { code: 'USER_DENIED', message: 'USER_DENIED' })
})

test('tool approval expiry label describes minutes, hours, days and overdue states', () => {
  const now = Date.parse('2026-12-25T10:00:00.000Z')
  assert.equal(toolApprovalExpiryLabel(null, now), '')
  assert.equal(toolApprovalExpiryLabel(undefined, now), '')
  assert.equal(toolApprovalExpiryLabel('not-a-date', now), '')
  assert.equal(toolApprovalExpiryLabel('2026-12-25T09:59:59.000Z', now), '已超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-25T10:00:00.000Z', now), '已超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-25T10:00:30.000Z', now), '1 分钟后超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-25T10:42:00.000Z', now), '42 分钟后超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-25T12:00:00.000Z', now), '2 小时后超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-26T10:00:00.000Z', now), '1 天后超时')
  assert.equal(toolApprovalExpiryLabel('2026-12-27T11:00:00.000Z', now), '2 天后超时')
})
