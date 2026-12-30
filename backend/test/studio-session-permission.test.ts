import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { authorizeAgentRequest, deriveAgentToken } from '../src/auth.js'
import { ApiError, type ErrorCode } from '../src/errors.js'
import { registerStudioRoutes } from '../src/studio/routes.js'
import { nowIso } from '../src/util.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const MODEL_TARGET = { kind: 'model', id: 'mdl-chat', version: 1 } as const
const OPERATOR_TOKEN = 'session-permission-operator-token'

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

async function patchSessionPermission(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
    headers: { 'idempotency-key': idempotencyKey('studio-permission'), ...headers },
    payload,
  })
}

async function getProjection(app: TestApp, conversationId: string, headers: Record<string, string> = {}) {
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

test('session permission defaults to ask, validates modes, persists updates and projects state without bumping revision', async context => {
  const root = makeTempDir('relay-studio-permission-basic-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const createdResponse = await createConversation(app, {})
  assert.equal(createdResponse.statusCode, 201, createdResponse.body)
  const conversationId = createdResponse.json().data.conversation.id as string
  assert.equal(createdResponse.json().data.conversation.revision, 0)

  const initial = await getProjection(app, conversationId)
  assert.equal(initial.studio.sessionPermission.mode, 'ask')
  assert.equal(typeof initial.studio.sessionPermission.updatedAt, 'string')
  assert.equal(initial.studio.sessionPermission.activeMode, null)
  assert.equal(initial.studio.sessionPermission.appliesToNextTurn, false)

  const missingKey = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
    payload: { mode: 'full_access' },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const invalidMode = await patchSessionPermission(app, conversationId, { mode: 'always_allow' })
  assert.equal(invalidMode.statusCode, 400, invalidMode.body)
  assert.equal(invalidMode.json().error.code, 'VALIDATION_ERROR')

  const extraField = await patchSessionPermission(app, conversationId, {
    mode: 'ask',
    unexpected: true,
  })
  assert.equal(extraField.statusCode, 400, extraField.body)
  assert.equal(extraField.json().error.code, 'VALIDATION_ERROR')

  let lastUpdatedAt: string | null = null
  for (const mode of ['ask', 'accept_edits', 'approve_for_me', 'full_access'] as const) {
    const response = await patchSessionPermission(app, conversationId, { mode })
    assert.equal(response.statusCode, 200, response.body)
    const state = response.json().data.sessionPermission
    assert.equal(state.mode, mode)
    assert.equal(typeof state.updatedAt, 'string')
    assert.equal(state.activeMode, null)
    assert.equal(state.appliesToNextTurn, false)
    lastUpdatedAt = state.updatedAt as string

    const projection = await getProjection(app, conversationId)
    assert.deepEqual(projection.studio.sessionPermission, state)
    assert.equal(projection.conversation.revision, 0)

    const row = services.db
      .prepare('SELECT mode, updated_at FROM studio_session_permissions WHERE cid = ?')
      .get(conversationId) as { mode: string; updated_at: string }
    assert.equal(row.mode, mode)
    assert.equal(row.updated_at, state.updatedAt)
  }

  const replayKey = idempotencyKey('permission-replay')
  const first = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'full_access' },
  })
  assert.equal(first.statusCode, 200, first.body)
  await delay(10)
  const replay = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'full_access' },
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.deepEqual(replay.json(), first.json())
  const stored = services.db
    .prepare('SELECT updated_at FROM studio_session_permissions WHERE cid = ?')
    .get(conversationId) as { updated_at: string }
  assert.equal(stored.updated_at, first.json().data.sessionPermission.updatedAt)
  assert.notEqual(stored.updated_at, lastUpdatedAt)

  const reusedKey = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
    headers: { 'idempotency-key': replayKey },
    payload: { mode: 'ask' },
  })
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const missingConversation = await patchSessionPermission(app, 'CNV-DOES-NOT-EXIST', { mode: 'ask' })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)
  assert.equal(missingConversation.json().error.code, 'RESOURCE_NOT_FOUND')

  const legacyId = 'CNV-LEGACY-PERMISSION'
  const now = nowIso()
  services.db
    .prepare(
      `INSERT INTO work_conversations(
        id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
        active_mission_id, created_at, updated_at, archived_at, canceled_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
    )
    .run(legacyId, legacyId, '旧版会话', 'Legacy conversation', now, now)
  const legacyRejected = await patchSessionPermission(app, legacyId, { mode: 'ask' })
  assert.equal(legacyRejected.statusCode, 409, legacyRejected.body)
  assert.equal(legacyRejected.json().error.code, 'CONVERSATION_MODE_MISMATCH')
})

test('session permission updates are allowed on paused conversations and rejected on archived or canceled conversations', async context => {
  const root = makeTempDir('relay-studio-permission-readonly-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const paused = await createConversation(app, {})
  assert.equal(paused.statusCode, 201, paused.body)
  const pausedId = paused.json().data.conversation.id as string
  services.db
    .prepare("UPDATE work_conversations SET state = 'paused', updated_at = ? WHERE id = ?")
    .run(nowIso(), pausedId)
  const pausedPatch = await patchSessionPermission(app, pausedId, { mode: 'accept_edits' })
  assert.equal(pausedPatch.statusCode, 200, pausedPatch.body)
  assert.equal(pausedPatch.json().data.sessionPermission.mode, 'accept_edits')

  const archived = await createConversation(app, {})
  assert.equal(archived.statusCode, 201, archived.body)
  const archivedId = archived.json().data.conversation.id as string
  const archivedAt = nowIso()
  services.db
    .prepare("UPDATE work_conversations SET state = 'archived', archived_at = ?, updated_at = ? WHERE id = ?")
    .run(archivedAt, archivedAt, archivedId)
  const archivedPatch = await patchSessionPermission(app, archivedId, { mode: 'full_access' })
  assert.equal(archivedPatch.statusCode, 409, archivedPatch.body)
  assert.equal(archivedPatch.json().error.code, 'CONVERSATION_READ_ONLY')

  const canceled = await createConversation(app, {})
  assert.equal(canceled.statusCode, 201, canceled.body)
  const canceledId = canceled.json().data.conversation.id as string
  const canceledAt = nowIso()
  services.db
    .prepare("UPDATE work_conversations SET state = 'canceled', canceled_at = ?, updated_at = ? WHERE id = ?")
    .run(canceledAt, canceledAt, canceledId)
  const canceledPatch = await patchSessionPermission(app, canceledId, { mode: 'full_access' })
  assert.equal(canceledPatch.statusCode, 409, canceledPatch.body)
  assert.equal(canceledPatch.json().error.code, 'CONVERSATION_READ_ONLY')

  const unchangedArchived = services.db
    .prepare('SELECT mode FROM studio_session_permissions WHERE cid = ?')
    .get(archivedId) as { mode: string } | undefined
  assert.equal(unchangedArchived?.mode, 'ask')
  const unchangedCanceled = services.db
    .prepare('SELECT mode FROM studio_session_permissions WHERE cid = ?')
    .get(canceledId) as { mode: string } | undefined
  assert.equal(unchangedCanceled?.mode, 'ask')
})

test('turn snapshots freeze sessionPermission and active generations expose activeMode with appliesToNextTurn', async context => {
  const root = makeTempDir('relay-studio-permission-freeze-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const firstClientId = 'permission-turn-1'
  const firstCreate = await createConversation(app, {
    input: replyInput({ clientId: firstClientId, body: '第一轮' }),
  })
  assert.equal(firstCreate.statusCode, 201, firstCreate.body)
  const conversationId = firstCreate.json().data.conversation.id as string
  assert.equal(firstCreate.json().data.receipt.conversationRevision, 1)
  assert.equal(turnSnapshots(instance, conversationId)[0]?.sessionPermission, 'ask')

  const firstDone = await waitForGenerationState(app, conversationId, firstClientId, ['completed'])
  assert.equal(firstDone.generation.state, 'completed')
  const afterFirst = await getProjection(app, conversationId)
  assert.equal(afterFirst.studio.sessionPermission.mode, 'ask')
  assert.equal(typeof afterFirst.studio.sessionPermission.updatedAt, 'string')
  assert.equal(afterFirst.studio.sessionPermission.activeMode, null)
  assert.equal(afterFirst.studio.sessionPermission.appliesToNextTurn, false)

  const patched = await patchSessionPermission(app, conversationId, { mode: 'full_access' })
  assert.equal(patched.statusCode, 200, patched.body)
  const patchedState = patched.json().data.sessionPermission
  assert.equal(patchedState.mode, 'full_access')
  assert.equal(patchedState.activeMode, null)
  assert.equal(patchedState.appliesToNextTurn, false)
  const afterPatch = await getProjection(app, conversationId)
  assert.equal(afterPatch.conversation.revision, 1)
  assert.deepEqual(afterPatch.studio.sessionPermission, patchedState)

  const secondClientId = 'permission-turn-2'
  const secondSubmit = await submitInput(app, conversationId, {
    expectedConversationRevision: 1,
    input: replyInput({ clientId: secondClientId, body: '第二轮' }),
  })
  assert.equal(secondSubmit.statusCode, 202, secondSubmit.body)
  assert.equal(secondSubmit.json().data.receipt.conversationRevision, 2)
  const snapshots = turnSnapshots(instance, conversationId)
  assert.equal(snapshots.length, 2)
  assert.equal(snapshots[0]?.sessionPermission, 'ask')
  assert.equal(snapshots[1]?.sessionPermission, 'full_access')

  const secondDone = await waitForGenerationState(app, conversationId, secondClientId, ['completed'])
  const secondGenerationId = secondDone.generation.id as string

  // Simulate an in-flight generation deterministically without depending on
  // fixture timing. The worker only polls queued rows, so streaming stays active.
  services.db
    .prepare(
      `UPDATE studio_generations
       SET state = 'streaming', revision = revision + 1, started_at = COALESCE(started_at, ?),
           ended_at = NULL, lease_owner = 'permission-test', lease_until = NULL, error_json = NULL
       WHERE id = ?`,
    )
    .run(nowIso(), secondGenerationId)
  const runningState = services.studio.sessionPermissionState(conversationId)
  assert.deepEqual(runningState, {
    mode: 'full_access',
    updatedAt: patchedState.updatedAt,
    activeMode: 'full_access',
    appliesToNextTurn: false,
  })

  const changedDuringRun = await patchSessionPermission(app, conversationId, { mode: 'accept_edits' })
  assert.equal(changedDuringRun.statusCode, 200, changedDuringRun.body)
  assert.deepEqual(changedDuringRun.json().data.sessionPermission, {
    mode: 'accept_edits',
    updatedAt: changedDuringRun.json().data.sessionPermission.updatedAt,
    activeMode: 'full_access',
    appliesToNextTurn: true,
  })
  const runningProjection = await getProjection(app, conversationId)
  assert.equal(runningProjection.conversation.revision, 2)
  assert.equal(runningProjection.studio.activeGeneration.id, secondGenerationId)
  assert.equal(runningProjection.studio.sessionPermission.mode, 'accept_edits')
  assert.equal(runningProjection.studio.sessionPermission.activeMode, 'full_access')
  assert.equal(runningProjection.studio.sessionPermission.appliesToNextTurn, true)
  assert.deepEqual(services.studio.sessionPermissionState(conversationId), runningProjection.studio.sessionPermission)

  const turnRow = services.db
    .prepare('SELECT target_snapshot_json FROM studio_turns WHERE cid = ? ORDER BY created_at ASC, rowid ASC LIMIT 1 OFFSET 1')
    .get(conversationId) as { target_snapshot_json: string }
  const originalSnapshot = JSON.parse(turnRow.target_snapshot_json) as Record<string, unknown>
  const { sessionPermission: _removed, ...legacySnapshot } = originalSnapshot
  services.db
    .prepare('UPDATE studio_turns SET target_snapshot_json = ? WHERE cid = ? AND target_snapshot_json = ?')
    .run(JSON.stringify(legacySnapshot), conversationId, turnRow.target_snapshot_json)
  const legacyFallback = services.studio.sessionPermissionState(conversationId)
  assert.equal(legacyFallback.mode, 'accept_edits')
  assert.equal(legacyFallback.activeMode, 'ask')
  assert.equal(legacyFallback.appliesToNextTurn, true)

  services.db
    .prepare('UPDATE studio_turns SET target_snapshot_json = ? WHERE cid = ? AND target_snapshot_json = ?')
    .run(
      JSON.stringify({ ...legacySnapshot, sessionPermission: 'not_a_mode' }),
      conversationId,
      JSON.stringify(legacySnapshot),
    )
  const invalidFallback = services.studio.sessionPermissionState(conversationId)
  assert.equal(invalidFallback.activeMode, 'ask')
  assert.equal(invalidFallback.appliesToNextTurn, true)

  services.db
    .prepare(
      `UPDATE studio_generations
       SET state = 'completed', revision = revision + 1, ended_at = ?, lease_owner = NULL
       WHERE id = ?`,
    )
    .run(nowIso(), secondGenerationId)
  const terminalState = services.studio.sessionPermissionState(conversationId)
  assert.deepEqual(terminalState, {
    mode: 'accept_edits',
    updatedAt: changedDuringRun.json().data.sessionPermission.updatedAt,
    activeMode: null,
    appliesToNextTurn: false,
  })
})

test('initialPermission freezes the first generation snapshot without changing the global default', async context => {
  const root = makeTempDir('relay-studio-permission-initial-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance

  const setDefault = await app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/settings/session-permission',
    headers: { 'idempotency-key': idempotencyKey('default-permission') },
    payload: { mode: 'accept_edits' },
  })
  assert.equal(setDefault.statusCode, 200, setDefault.body)

  const clientId = 'permission-initial-turn'
  const created = await createConversation(app, {
    initialPermission: 'full_access',
    input: replyInput({ clientId, body: '首轮' }),
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  assert.equal(turnSnapshots(instance, conversationId)[0]?.sessionPermission, 'full_access')
  assert.equal(created.json().data.conversation.revision, 1)
  await waitForGenerationState(app, conversationId, clientId, ['completed'])

  const projection = await getProjection(app, conversationId)
  assert.equal(projection.studio.sessionPermission.mode, 'full_access')
  assert.equal(projection.studio.sessionPermission.appliesToNextTurn, false)

  const globalDefault = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/settings/session-permission',
  })
  assert.equal(globalDefault.statusCode, 200, globalDefault.body)
  assert.equal(globalDefault.json().data.defaultSessionPermission.mode, 'accept_edits')

  const defaulted = await createConversation(app, {})
  assert.equal(defaulted.statusCode, 201, defaulted.body)
  const defaultedProjection = await getProjection(app, defaulted.json().data.conversation.id as string)
  assert.equal(defaultedProjection.studio.sessionPermission.mode, 'accept_edits')
})

test('initialPermission rejects invalid modes without creating a conversation', async context => {
  const root = makeTempDir('relay-studio-permission-invalid-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const invalid = await createConversation(app, { initialPermission: 'always_allow' })
  assert.equal(invalid.statusCode, 400, invalid.body)
  assert.equal(invalid.json().error.code, 'VALIDATION_ERROR')
  const row = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_conversations')
    .get() as { count: number }
  assert.equal(row.count, 0)
})

test('authenticated agent tokens receive 403 FORBIDDEN for session permission updates', async context => {
  const root = makeTempDir('relay-studio-permission-auth-')
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app, services } = instance
  const operatorHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` }
  const agentToken = deriveAgentToken(OPERATOR_TOKEN)
  const agentHeaders = { authorization: `Bearer ${agentToken}` }

  const created = await createConversation(app, {}, operatorHeaders)
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string

  const operatorPatch = await patchSessionPermission(app, conversationId, { mode: 'accept_edits' }, operatorHeaders)
  assert.equal(operatorPatch.statusCode, 200, operatorPatch.body)
  assert.equal(operatorPatch.json().data.sessionPermission.mode, 'accept_edits')

  const operatorProjection = await getProjection(app, conversationId, operatorHeaders)
  assert.equal(operatorProjection.studio.sessionPermission.mode, 'accept_edits')

  const agentCreate = await createConversation(app, { initialPermission: 'full_access' }, agentHeaders)
  assert.equal(agentCreate.statusCode, 403, agentCreate.body)
  assert.equal(agentCreate.json().error.code, 'FORBIDDEN')

  const agentPatch = await patchSessionPermission(app, conversationId, { mode: 'full_access' }, agentHeaders)
  assert.equal(agentPatch.statusCode, 403, agentPatch.body)
  assert.equal(agentPatch.json().error.code, 'FORBIDDEN')

  const decision = authorizeAgentRequest(
    'PATCH',
    `/api/v1/studio/conversations/${conversationId}/session-permission`,
  )
  assert.equal(decision.allowed, false)

  // Exercise the route-level role guard directly with middleware bypassed.
  const bare = Fastify({ logger: false })
  bare.addHook('onRequest', async (request) => {
    ;(request as typeof request & { relayAuth?: { role: 'agent'; token: string } }).relayAuth = {
      role: 'agent',
      token: agentToken,
    }
  })
  bare.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply
        .code(error.statusCode)
        .type('application/json; charset=utf-8')
        .send({ ok: false, error: { code: error.code as ErrorCode, message: error.message } })
    }
    return reply.code(500).send({ ok: false, error: { code: 'INTERNAL_ERROR' } })
  })
  registerStudioRoutes(
    bare,
    { studio: services.studio, db: services.db } as unknown as Parameters<typeof registerStudioRoutes>[1],
    '/api/v1',
  )
  try {
    const directCreate = await createConversation(bare, { initialPermission: 'full_access' })
    assert.equal(directCreate.statusCode, 403, directCreate.body)
    assert.equal(directCreate.json().error.code, 'FORBIDDEN')

    const direct = await bare.inject({
      method: 'PATCH',
      url: `/api/v1/studio/conversations/${conversationId}/session-permission`,
      headers: { 'idempotency-key': 'direct-agent-patch-key' },
      payload: { mode: 'full_access' },
    })
    assert.equal(direct.statusCode, 403, direct.body)
    assert.equal(direct.json().error.code, 'FORBIDDEN')
  } finally {
    await bare.close()
  }
})
