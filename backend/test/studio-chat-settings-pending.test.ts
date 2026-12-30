import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { deriveAgentToken } from '../src/auth.js'
import type { SessionToolGateway } from '../src/studio/session-tools/gateway.js'
import type { StudioToolApprovalItem } from '../src/types/studio.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const MODEL_TARGET = { kind: 'model', id: 'mdl-chat', version: 1 } as const
const OPERATOR_TOKEN = 'studio-chat-settings-operator-token'

function idempotencyKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function replyInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: `client-${Math.random().toString(36).slice(2)}`,
    body: '你好',
    target: { ...MODEL_TARGET },
    route: 'reply',
    projectIds: [],
    ...overrides,
  }
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await delay(15)
  }
}

async function createConversation(
  app: TestApp,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': idempotencyKey('studio-create'), ...headers },
    payload,
  })
}

async function submitInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': idempotencyKey('studio-input'), ...headers },
    payload,
  })
}

async function getProjection(
  app: TestApp,
  conversationId: string,
  headers: Record<string, string> = {},
) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
    headers,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function getReceipt(app: TestApp, conversationId: string, clientId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
  })
}

async function waitForGenerationState(
  app: TestApp,
  conversationId: string,
  clientId: string,
  expectedStates: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let latestBody = ''
  while (Date.now() < deadline) {
    const response = await getReceipt(app, conversationId, clientId)
    latestBody = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data.generation && expectedStates.includes(data.generation.state)) return data
    }
    await delay(25)
  }
  assert.fail(
    `Timed out waiting for generation of ${clientId} to enter [${expectedStates.join(', ')}]; latest=${latestBody}`,
  )
}

function turnSnapshots(instance: TestInstance, conversationId: string): any[] {
  const rows = instance.services.db
    .prepare(
      `SELECT target_snapshot_json FROM studio_turns
       WHERE cid = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(conversationId) as Array<{ target_snapshot_json: string }>
  return rows.map((row) => JSON.parse(row.target_snapshot_json) as Record<string, unknown>)
}

async function getDefaultPermission(app: TestApp, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'GET',
    url: '/api/v1/studio/settings/session-permission',
    headers,
  })
}

async function patchDefaultPermission(
  app: TestApp,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    headers: { 'idempotency-key': idempotencyKey('studio-default-permission'), ...headers },
    payload,
  })
}

function getGateway(instance: TestInstance): SessionToolGateway {
  const runtime = (
    instance.services.studio.worker as unknown as { toolRuntime?: SessionToolGateway }
  ).toolRuntime
  assert.ok(runtime, 'the session tool gateway must be wired into the studio worker')
  return runtime
}

async function waitForPendingCall(
  instance: TestInstance,
  conversationId: string,
  predicate: (row: any) => boolean = () => true,
) {
  return waitFor(() => {
    const rows = instance.services.db
      .prepare(
        `SELECT * FROM studio_tool_calls
         WHERE cid = ? AND state = 'awaiting_approval'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(conversationId) as any[]
    return rows.find(predicate)
  })
}

async function listPendingApprovals(app: TestApp, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'GET',
    url: '/api/v1/studio/tool-approvals',
    headers,
  })
}

async function decidePendingApproval(
  app: TestApp,
  callId: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-approvals/${encodeURIComponent(callId)}/decision`,
    headers: { 'idempotency-key': idempotencyKey('studio-tool-approval'), ...headers },
    payload,
  })
}

test('default session permission settings default to ask, validate, persist all modes and replay idempotently', async context => {
  const root = makeTempDir('relay-studio-default-permission-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const initial = await getDefaultPermission(app)
  assert.equal(initial.statusCode, 200, initial.body)
  assert.deepEqual(initial.json().data.defaultSessionPermission, {
    mode: 'ask',
    updatedAt: null,
  })

  const missingKey = await app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    payload: { mode: 'full_access' },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const invalidMode = await patchDefaultPermission(app, { mode: 'always_allow' })
  assert.equal(invalidMode.statusCode, 400, invalidMode.body)
  assert.equal(invalidMode.json().error.code, 'VALIDATION_ERROR')

  const extraField = await patchDefaultPermission(app, {
    mode: 'ask',
    unexpected: true,
  })
  assert.equal(extraField.statusCode, 400, extraField.body)
  assert.equal(extraField.json().error.code, 'VALIDATION_ERROR')

  for (const mode of ['ask', 'accept_edits', 'approve_for_me', 'full_access'] as const) {
    const response = await patchDefaultPermission(app, { mode })
    assert.equal(response.statusCode, 200, response.body)
    const state = response.json().data.defaultSessionPermission
    assert.equal(state.mode, mode)
    assert.equal(typeof state.updatedAt, 'string')

    const read = await getDefaultPermission(app)
    assert.equal(read.statusCode, 200, read.body)
    assert.deepEqual(read.json().data.defaultSessionPermission, state)

    const row = services.db
      .prepare('SELECT value, updated_at FROM studio_settings WHERE key = ?')
      .get('default_session_permission') as { value: string; updated_at: string }
    assert.equal(row.value, mode)
    assert.equal(row.updated_at, state.updatedAt)
  }

  const replayKey = idempotencyKey('default-replay')
  const first = await app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'approve_for_me' },
  })
  assert.equal(first.statusCode, 200, first.body)
  await delay(10)
  const replay = await app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'approve_for_me' },
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(replay.json(), first.json())
  const stored = services.db
    .prepare('SELECT updated_at FROM studio_settings WHERE key = ?')
    .get('default_session_permission') as { updated_at: string }
  assert.equal(stored.updated_at, first.json().data.defaultSessionPermission.updatedAt)

  const reusedKey = await app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'full_access' },
  })
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
})

test('default session permission settings reject restricted agent tokens with 403 FORBIDDEN', async context => {
  const root = makeTempDir('relay-studio-default-permission-auth-')
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app, services } = instance
  const operatorHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` }
  const agentHeaders = { authorization: `Bearer ${deriveAgentToken(OPERATOR_TOKEN)}` }

  const operatorGet = await getDefaultPermission(app, operatorHeaders)
  assert.equal(operatorGet.statusCode, 200, operatorGet.body)
  assert.equal(operatorGet.json().data.defaultSessionPermission.mode, 'ask')

  const operatorPatch = await patchDefaultPermission(
    app,
    { mode: 'accept_edits' },
    operatorHeaders,
  )
  assert.equal(operatorPatch.statusCode, 200, operatorPatch.body)
  assert.equal(operatorPatch.json().data.defaultSessionPermission.mode, 'accept_edits')

  const agentGet = await getDefaultPermission(app, agentHeaders)
  assert.equal(agentGet.statusCode, 403, agentGet.body)
  assert.equal(agentGet.json().error.code, 'FORBIDDEN')

  const agentPatch = await patchDefaultPermission(app, { mode: 'full_access' }, agentHeaders)
  assert.equal(agentPatch.statusCode, 403, agentPatch.body)
  assert.equal(agentPatch.json().error.code, 'FORBIDDEN')

  const stored = services.db
    .prepare('SELECT value FROM studio_settings WHERE key = ?')
    .get('default_session_permission') as { value: string }
  assert.equal(stored.value, 'accept_edits')
})

test('new conversations inherit the current default permission while existing conversations keep their own mode', async context => {
  const root = makeTempDir('relay-studio-default-inherit-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const askEmpty = await createConversation(app, { title: '默认 ask 空会话' })
  assert.equal(askEmpty.statusCode, 201, askEmpty.body)
  const askEmptyId = askEmpty.json().data.conversation.id as string
  const askEmptyProjection = await getProjection(app, askEmptyId)
  assert.equal(askEmptyProjection.studio.sessionPermission.mode, 'ask')
  assert.equal(typeof askEmptyProjection.studio.sessionPermission.updatedAt, 'string')

  const askFirstClientId = 'default-ask-first-input'
  const askFirst = await createConversation(app, {
    title: '默认 ask 首条输入',
    input: replyInput({ clientId: askFirstClientId, body: '默认权限第一轮' }),
  })
  assert.equal(askFirst.statusCode, 201, askFirst.body)
  const askFirstId = askFirst.json().data.conversation.id as string
  assert.equal(turnSnapshots(instance, askFirstId)[0]?.sessionPermission, 'ask')
  await waitForGenerationState(app, askFirstId, askFirstClientId, ['completed'])

  const legacy = await createConversation(app, { title: '旧会话无权限行' })
  assert.equal(legacy.statusCode, 201, legacy.body)
  const legacyId = legacy.json().data.conversation.id as string
  services.db.prepare('DELETE FROM studio_session_permissions WHERE cid = ?').run(legacyId)

  const setFull = await patchDefaultPermission(app, { mode: 'full_access' })
  assert.equal(setFull.statusCode, 200, setFull.body)
  assert.equal(setFull.json().data.defaultSessionPermission.mode, 'full_access')

  const unchangedAsk = await getProjection(app, askEmptyId)
  assert.equal(unchangedAsk.studio.sessionPermission.mode, 'ask')
  assert.equal(unchangedAsk.conversation.revision, 0)
  const unchangedFirst = await getProjection(app, askFirstId)
  assert.equal(unchangedFirst.studio.sessionPermission.mode, 'ask')
  const unchangedLegacy = await getProjection(app, legacyId)
  assert.equal(unchangedLegacy.studio.sessionPermission.mode, 'ask')
  assert.equal(unchangedLegacy.studio.sessionPermission.updatedAt, null)

  const fullEmpty = await createConversation(app, { title: '默认 full_access 空会话' })
  assert.equal(fullEmpty.statusCode, 201, fullEmpty.body)
  const fullEmptyId = fullEmpty.json().data.conversation.id as string
  const fullEmptyProjection = await getProjection(app, fullEmptyId)
  assert.equal(fullEmptyProjection.studio.sessionPermission.mode, 'full_access')
  assert.equal(typeof fullEmptyProjection.studio.sessionPermission.updatedAt, 'string')
  const fullEmptyRow = services.db
    .prepare('SELECT mode, updated_at FROM studio_session_permissions WHERE cid = ?')
    .get(fullEmptyId) as { mode: string; updated_at: string }
  assert.equal(fullEmptyRow.mode, 'full_access')
  assert.equal(fullEmptyRow.updated_at, fullEmptyProjection.studio.sessionPermission.updatedAt)

  const fullFirstClientId = 'default-full-first-input'
  const fullFirst = await createConversation(app, {
    title: '默认 full_access 首条输入',
    input: replyInput({ clientId: fullFirstClientId, body: '全权限第一轮' }),
  })
  assert.equal(fullFirst.statusCode, 201, fullFirst.body)
  const fullFirstId = fullFirst.json().data.conversation.id as string
  assert.equal(turnSnapshots(instance, fullFirstId)[0]?.sessionPermission, 'full_access')
  const fullFirstProjection = await getProjection(app, fullFirstId)
  assert.equal(fullFirstProjection.studio.sessionPermission.mode, 'full_access')
  await waitForGenerationState(app, fullFirstId, fullFirstClientId, ['completed'])
  const fullFirstDone = await getProjection(app, fullFirstId)
  assert.equal(fullFirstDone.studio.sessionPermission.mode, 'full_access')
  assert.equal(fullFirstDone.studio.sessionPermission.activeMode, null)

  const setAskAgain = await patchDefaultPermission(app, { mode: 'ask' })
  assert.equal(setAskAgain.statusCode, 200, setAskAgain.body)
  assert.equal(setAskAgain.json().data.defaultSessionPermission.mode, 'ask')

  const fullStillFull = await getProjection(app, fullEmptyId)
  assert.equal(fullStillFull.studio.sessionPermission.mode, 'full_access')

  const askAgainClientId = 'default-ask-again-first-input'
  const askAgain = await createConversation(app, {
    title: '默认改回 ask',
    input: replyInput({ clientId: askAgainClientId, body: '改回 ask 第一轮' }),
  })
  assert.equal(askAgain.statusCode, 201, askAgain.body)
  const askAgainId = askAgain.json().data.conversation.id as string
  assert.equal(turnSnapshots(instance, askAgainId)[0]?.sessionPermission, 'ask')
  await waitForGenerationState(app, askAgainId, askAgainClientId, ['completed'])
  const askAgainProjection = await getProjection(app, askAgainId)
  assert.equal(askAgainProjection.studio.sessionPermission.mode, 'ask')

  // Existing conversation updates still work and freeze into the next turn snapshot.
  const patchConversation = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${askAgainId}/session-permission`,
    headers: { 'idempotency-key': idempotencyKey('studio-conversation-permission') },
    payload: { mode: 'accept_edits' },
  })
  assert.equal(patchConversation.statusCode, 200, patchConversation.body)
  assert.equal(patchConversation.json().data.sessionPermission.mode, 'accept_edits')
  const nextClientId = 'conversation-permission-next'
  const nextInput = await submitInput(app, askAgainId, {
    expectedConversationRevision: 1,
    input: replyInput({ clientId: nextClientId, body: '下一轮' }),
  })
  assert.equal(nextInput.statusCode, 202, nextInput.body)
  assert.equal(turnSnapshots(instance, askAgainId)[1]?.sessionPermission, 'accept_edits')
  await waitForGenerationState(app, askAgainId, nextClientId, ['completed'])
})

test('pending tool approvals list, global approve/deny decisions, idempotency and conversation-scoped decisions work end to end', async context => {
  const root = makeTempDir('relay-studio-pending-approvals-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const repo = createTempGitRepo(root, 'pending-repo')
  const projectResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: { 'idempotency-key': idempotencyKey('pending-project') },
    payload: {
      code: 'PEND',
      name: 'Pending Repo',
      path: repo,
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    },
  })
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const projectId = projectResponse.json().data.project.id as string

  const conversation = await createConversation(app, {
    title: '全局审批测试',
    projectIds: [projectId],
  })
  assert.equal(conversation.statusCode, 201, conversation.body)
  const conversationId = conversation.json().data.conversation.id as string

  const gateway = getGateway(instance)
  const session = gateway.createSession({
    generationId: 'GEN-pending-1',
    conversationId,
    turnId: 'TURN-pending-1',
    projectIds: [projectId],
    permissionMode: 'ask',
  })

  const approveFileName = 'approve-me.txt'
  const approveFilePath = path.join(repo, approveFileName)
  const pendingApprove = gateway.callTool(session.token, 'create_entry', {
    path: approveFileName,
    kind: 'file',
    content: 'approved-content',
  })
  const approveRow = await waitForPendingCall(instance, conversationId)

  const listBefore = await listPendingApprovals(app)
  assert.equal(listBefore.statusCode, 200, listBefore.body)
  assert.equal(listBefore.headers['cache-control'], 'no-store')
  const listData = listBefore.json().data
  assert.equal(listData.total, 1)
  assert.equal(listData.items.length, 1)
  const item = listData.items[0] as StudioToolApprovalItem
  assert.equal(item.callId, approveRow.id)
  assert.equal(item.conversationId, conversationId)
  assert.equal(item.conversationTitle, '全局审批测试')
  assert.equal(item.tool, 'studio_create_entry')
  assert.equal(item.name, 'create_entry')
  assert.equal(item.title, '新建文件或目录')
  assert.equal(item.category, 'edit')
  assert.equal(item.state, 'awaiting_approval')
  assert.equal(item.permissionMode, 'ask')
  assert.equal(item.approvalRequired, true)
  assert.match(item.summary, /PEND · main/)
  assert.equal(item.checkoutLabel, 'PEND · main')
  assert.match(item.summary, /approve-me\.txt/)
  assert.match(item.argsPreview, /approve-me\.txt/)
  assert.match(item.argsPreview, /approved-content/)
  assert.equal(item.generationId, 'GEN-pending-1')
  assert.equal(item.createdAt, approveRow.created_at)
  assert.equal(typeof item.expiresAt, 'string')
  assert.equal(Date.parse(item.expiresAt!) - Date.parse(item.createdAt), 10 * 60_000)

  const missingKey = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-approvals/${approveRow.id}/decision`,
    payload: { decision: 'approve' },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const invalidDecision = await decidePendingApproval(app, approveRow.id, { decision: 'maybe' })
  assert.equal(invalidDecision.statusCode, 400, invalidDecision.body)
  assert.equal(invalidDecision.json().error.code, 'VALIDATION_ERROR')

  const extraField = await decidePendingApproval(app, approveRow.id, {
    decision: 'approve',
    extra: true,
  })
  assert.equal(extraField.statusCode, 400, extraField.body)
  assert.equal(extraField.json().error.code, 'VALIDATION_ERROR')

  const tooLongReason = await decidePendingApproval(app, approveRow.id, {
    decision: 'deny',
    reason: 'x'.repeat(501),
  })
  assert.equal(tooLongReason.statusCode, 400, tooLongReason.body)
  assert.equal(tooLongReason.json().error.code, 'VALIDATION_ERROR')

  const approvePayload = { decision: 'approve', reason: '允许创建待审批文件' }
  const approveKey = idempotencyKey('global-approve')
  const approved = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-approvals/${approveRow.id}/decision`,
    headers: { 'idempotency-key': approveKey },
    payload: approvePayload,
  })
  assert.equal(approved.statusCode, 200, approved.body)
  assert.deepEqual(approved.json().data.toolCall, {
    id: approveRow.id,
    state: 'running',
    decision: 'approved',
  })

  const listAfterApprove = await listPendingApprovals(app)
  assert.equal(listAfterApprove.statusCode, 200, listAfterApprove.body)
  assert.deepEqual(listAfterApprove.json().data, { items: [], total: 0 })

  const approveResult = await pendingApprove
  assert.equal(approveResult.isError, false, JSON.stringify(approveResult))
  assert.equal(fs.readFileSync(approveFilePath, 'utf8'), 'approved-content')

  const replay = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-approvals/${approveRow.id}/decision`,
    headers: { 'idempotency-key': approveKey },
    payload: approvePayload,
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(replay.json(), approved.json())

  const reusedKey = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-approvals/${approveRow.id}/decision`,
    headers: { 'idempotency-key': approveKey },
    payload: { decision: 'deny' },
  })
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const duplicateDecision = await decidePendingApproval(app, approveRow.id, {
    decision: 'approve',
  })
  assert.equal(duplicateDecision.statusCode, 409, duplicateDecision.body)
  assert.equal(duplicateDecision.json().error.code, 'TOOL_CALL_NOT_PENDING')

  const missingCall = await decidePendingApproval(app, 'TOOL-DOES-NOT-EXIST', {
    decision: 'approve',
  })
  assert.equal(missingCall.statusCode, 404, missingCall.body)
  assert.equal(missingCall.json().error.code, 'RESOURCE_NOT_FOUND')

  // Conversation-scoped decision endpoint keeps working alongside the global one.
  const scopedFileName = 'scoped.txt'
  const pendingScoped = gateway.callTool(session.token, 'create_entry', {
    path: scopedFileName,
    kind: 'file',
    content: 'scoped-content',
  })
  const scopedRow = await waitForPendingCall(
    instance,
    conversationId,
    row => row.id !== approveRow.id,
  )
  const scopedDecision = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/tool-calls/${scopedRow.id}/decision`,
    headers: { 'idempotency-key': idempotencyKey('scoped-approve') },
    payload: { decision: 'approve' },
  })
  assert.equal(scopedDecision.statusCode, 200, scopedDecision.body)
  assert.deepEqual(scopedDecision.json().data.toolCall, {
    id: scopedRow.id,
    state: 'running',
    decision: 'approved',
  })
  const scopedResult = await pendingScoped
  assert.equal(scopedResult.isError, false, JSON.stringify(scopedResult))
  assert.equal(fs.readFileSync(path.join(repo, scopedFileName), 'utf8'), 'scoped-content')

  // Deny removes the item from the pending list without executing the tool.
  const denyFileName = 'deny-me.txt'
  const pendingDeny = gateway.callTool(session.token, 'create_entry', {
    path: denyFileName,
    kind: 'file',
    content: 'denied-content',
  })
  const denyRow = await waitForPendingCall(
    instance,
    conversationId,
    row => row.id !== approveRow.id && row.id !== scopedRow.id,
  )
  const listBeforeDeny = await listPendingApprovals(app)
  assert.equal(listBeforeDeny.statusCode, 200, listBeforeDeny.body)
  assert.equal(listBeforeDeny.json().data.total, 1)
  assert.equal(listBeforeDeny.json().data.items[0].callId, denyRow.id)
  assert.match(listBeforeDeny.json().data.items[0].tool, /^studio_create_entry$/)

  const denied = await decidePendingApproval(app, denyRow.id, {
    decision: 'deny',
    reason: '不需要创建该文件',
  })
  assert.equal(denied.statusCode, 200, denied.body)
  assert.deepEqual(denied.json().data.toolCall, {
    id: denyRow.id,
    state: 'denied',
    decision: 'denied',
  })
  const denyResult = await pendingDeny
  assert.equal(denyResult.isError, true)
  assert.match(denyResult.content[0]!.text, /^\[TOOL_DENIED\]/)
  assert.equal(fs.existsSync(path.join(repo, denyFileName)), false)

  const listAfterDeny = await listPendingApprovals(app)
  assert.equal(listAfterDeny.statusCode, 200, listAfterDeny.body)
  assert.deepEqual(listAfterDeny.json().data, { items: [], total: 0 })

  // The same commit and file contents on a different branch are still a new target.
  const stale = gateway.callTool(session.token, 'create_entry', {
    projectId,
    path: 'wrong-branch.txt',
    kind: 'file',
    content: 'must stay on main',
  })
  const waiting = await waitForPendingCall(instance, conversationId)
  execFileSync('git', ['switch', '-c', 'different-checkout'], { cwd: repo, stdio: 'pipe' })
  const decision = await decidePendingApproval(app, waiting.id, { decision: 'approve' })
  assert.equal(decision.statusCode, 200, decision.body)
  const result = await stale
  assert.equal(result.isError, true)
  assert.match(result.content[0]!.text, /^\[VERSION_CONFLICT\]/)
  assert.equal(fs.existsSync(path.join(repo, 'wrong-branch.txt')), false)

  // Shell tools may echo the current id from git_status. The root id stays
  // "main" even after the checked-out branch changes.
  const command = gateway.callTool(session.token, 'run_command', {
    projectId, worktreeId: 'main', command: 'git branch --show-current',
  })
  const commandRow = await waitForPendingCall(instance, conversationId)
  const commandApproval = (await listPendingApprovals(app)).json().data.items[0]
  execFileSync('git', ['switch', 'main'], { cwd: repo, stdio: 'pipe' })
  await decidePendingApproval(app, commandRow.id, { decision: 'approve' })
  const commandResult = await command
  assert.match(commandResult.content[0]!.text, /^\[VERSION_CONFLICT\]/)
  assert.equal(commandApproval.checkoutLabel, 'PEND · different-checkout')
})

test('tool approval endpoints reject agent tokens and allow operator and unauthenticated local operator access', async context => {
  const root = makeTempDir('relay-studio-pending-approvals-auth-')
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app, services } = instance
  const operatorHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` }
  const agentHeaders = { authorization: `Bearer ${deriveAgentToken(OPERATOR_TOKEN)}` }

  const conversation = await services.studio.createConversation({ title: '鉴权审批会话' })
  const conversationId = conversation.conversation.id
  const gateway = getGateway(instance)
  const session = gateway.createSession({
    generationId: 'GEN-auth-pending',
    conversationId,
    turnId: 'TURN-auth-pending',
    projectIds: [],
    permissionMode: 'ask',
  })
  const pending = gateway.callTool(session.token, 'create_entry', {
    path: 'auth.txt',
    kind: 'file',
    content: 'auth',
  })
  const row = await waitForPendingCall(instance, conversationId)

  const agentList = await listPendingApprovals(app, agentHeaders)
  assert.equal(agentList.statusCode, 403, agentList.body)
  assert.equal(agentList.json().error.code, 'FORBIDDEN')

  const agentDecision = await decidePendingApproval(
    app,
    row.id,
    { decision: 'approve' },
    agentHeaders,
  )
  assert.equal(agentDecision.statusCode, 403, agentDecision.body)
  assert.equal(agentDecision.json().error.code, 'FORBIDDEN')

  const operatorList = await listPendingApprovals(app, operatorHeaders)
  assert.equal(operatorList.statusCode, 200, operatorList.body)
  assert.equal(operatorList.headers['cache-control'], 'no-store')
  assert.equal(operatorList.json().data.total, 1)
  assert.equal(operatorList.json().data.items[0].callId, row.id)

  const operatorDeny = await decidePendingApproval(
    app,
    row.id,
    { decision: 'deny', reason: '测试拒绝' },
    operatorHeaders,
  )
  assert.equal(operatorDeny.statusCode, 200, operatorDeny.body)
  assert.deepEqual(operatorDeny.json().data.toolCall, {
    id: row.id,
    state: 'denied',
    decision: 'denied',
  })
  const result = await pending
  assert.equal(result.isError, true)

  // Without an auth token configured, local requests are treated as operator.
  const openRoot = makeTempDir('relay-studio-pending-approvals-open-')
  const openInstance = await createTestApp(openRoot)
  context.after(openInstance.close)
  const openList = await listPendingApprovals(openInstance.app)
  assert.equal(openList.statusCode, 200, openList.body)
  assert.deepEqual(openList.json().data, { items: [], total: 0 })
})

test('pending approval list falls back to journal payload and raw row fields when no live call exists', async context => {
  const root = makeTempDir('relay-studio-pending-fallback-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const conversation = await services.studio.createConversation({ title: '回退来源会话' })
  const conversationId = conversation.conversation.id
  const baseTime = Date.parse('2026-01-01T00:00:00.000Z')
  const insertRow = (id: string, createdAt: string, argsJson: string) => {
    services.db
      .prepare(
        `INSERT INTO studio_tool_calls(
          id, cid, generation_id, turn_id, item_id, tool_name, title, category, state,
          permission_mode, approval_required, decision, reason, args_json, args_sha256,
          result_preview, error_json, duration_ms, created_at, updated_at, decided_at, finished_at
        ) VALUES (?, ?, 'GEN-fallback', 'TURN-fallback', NULL, 'write_file', '写入工作区文件', 'edit',
          'awaiting_approval', 'ask', 1, NULL, NULL, ?, '', NULL, NULL, NULL, ?, ?, NULL, NULL)`,
      )
      .run(id, conversationId, argsJson, createdAt, createdAt)
  }
  insertRow('TOOL-fallback-first', new Date(baseTime).toISOString(), '{"path":"raw-first.txt"}')
  insertRow(
    'TOOL-fallback-second',
    new Date(baseTime + 1_000).toISOString(),
    '{"path":"raw-second.txt"}',
  )
  services.studio.journal.appendItem(conversationId, {
    kind: 'activity',
    sourceType: 'studio_tool',
    sourceId: 'TOOL-fallback-second',
    sourceKey: 'studio:tool-call:TOOL-fallback-second',
    authorRef: 'system',
    body: 'journal summary',
    payload: {
      callId: 'TOOL-fallback-second',
      name: 'write_file',
      tool: 'studio_write_file',
      title: '写入工作区文件',
      category: 'edit',
      state: 'awaiting_approval',
      permissionMode: 'ask',
      approvalRequired: true,
      decision: null,
      summary: '来自 journal 的摘要',
      argsPreview: '{"path":"journal-second.txt"}',
    },
  })

  const response = await listPendingApprovals(app)
  assert.equal(response.statusCode, 200, response.body)
  const data = response.json().data as { items: StudioToolApprovalItem[]; total: number }
  assert.equal(data.total, 2)
  const [first, second] = data.items
  assert.equal(first?.callId, 'TOOL-fallback-first')
  assert.equal(first?.conversationTitle, '回退来源会话')
  assert.equal(first?.tool, 'studio_write_file')
  assert.equal(first?.summary, '写入工作区文件')
  assert.equal(first?.argsPreview, '{"path":"raw-first.txt"}')
  assert.equal(first?.expiresAt, new Date(baseTime + 10 * 60_000).toISOString())

  assert.equal(second?.callId, 'TOOL-fallback-second')
  assert.equal(second?.summary, '来自 journal 的摘要')
  assert.equal(second?.argsPreview, '{"path":"journal-second.txt"}')
  assert.equal(second?.expiresAt, new Date(baseTime + 1_000 + 10 * 60_000).toISOString())

  // A non-pending row must never appear in the list.
  services.db
    .prepare("UPDATE studio_tool_calls SET state = 'completed' WHERE id = ?")
    .run('TOOL-fallback-first')
  const afterComplete = await listPendingApprovals(app)
  assert.equal(afterComplete.statusCode, 200, afterComplete.body)
  assert.equal(afterComplete.json().data.total, 1)
  assert.equal(afterComplete.json().data.items[0].callId, 'TOOL-fallback-second')
})
