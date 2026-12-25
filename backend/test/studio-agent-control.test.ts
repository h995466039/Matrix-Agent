import test from 'node:test'
import assert from 'node:assert/strict'
import type { RelayAppInstance } from '../src/app.js'
import { deriveAgentToken } from '../src/auth.js'
import { issueSessionControlToken, revokeSessionTokens } from '../src/studio/agent-token.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const OPERATOR_TOKEN = 'agent-control-operator-token-1234567890'

function insertSession(
  app: RelayAppInstance,
  input: {
    id: string
    spaceId?: string | null
    title?: string
    state?: string
    mode?: string
    createdAt?: string
  },
): void {
  const now = input.createdAt ?? new Date().toISOString()
  app.services.db
    .prepare(
      `INSERT INTO studio_agent_sessions(
        id, space_id, project_id, worktree_path, worktree_id, conversation_id, agent_id, profile_id,
        mode, title, state, external_session_id, model, effort, pid, launch_argv_json, env_keys_json,
        capabilities_json, control_token_hash, last_activity_at, last_read_seq, created_at, updated_at,
        ended_at, exit_code, error_json
      ) VALUES (?, ?, NULL, NULL, NULL, NULL, 'pi', NULL, ?, ?, ?, NULL, NULL, NULL, NULL, '[]', '[]', '{}', NULL, ?, 0, ?, ?, NULL, NULL, NULL)`,
    )
    .run(
      input.id,
      input.spaceId ?? 'SPC-1',
      input.mode ?? 'chat',
      input.title ?? `Session ${input.id}`,
      input.state ?? 'idle',
      now,
      now,
      now,
    )
}

function insertRun(app: RelayAppInstance, runId: string, spaceId: string): void {
  const now = new Date().toISOString()
  app.services.db
    .prepare(
      `INSERT INTO studio_collab_runs(
        id, space_id, title, goal, state, coordinator_session_id, created_by, policy_json, version, created_at, updated_at, closed_at
      ) VALUES (?, ?, 'Test Run', '', 'open', NULL, 'local', '{}', 1, ?, ?, NULL)`,
    )
    .run(runId, spaceId, now, now)
}

function addParticipant(app: RelayAppInstance, runId: string, sessionId: string, role: string): void {
  app.services.db
    .prepare(
      "INSERT INTO studio_collab_participants(run_id, session_id, role, joined_at, left_at) VALUES (?, ?, ?, ?, NULL)",
    )
    .run(runId, sessionId, role, new Date().toISOString())
}

function authHeader(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

test('session token self/status work and operator/session credential boundaries hold without auth token', async () => {
  const root = makeTempDir('relay-agent-control-')
  createTempGitRepo(root)
  const instance = await createTestApp(root)
  try {
    const db = instance.services.db
    insertSession(instance, { id: 'AGS-A', spaceId: 'SPC-1', title: 'Alpha', createdAt: '2024-01-01T00:00:00.000Z' })
    insertSession(instance, { id: 'AGS-B', spaceId: 'SPC-2', title: 'Beta', createdAt: '2024-01-02T00:00:00.000Z' })
    insertRun(instance, 'RUN-1', 'SPC-1')
    issueSessionControlToken(db, { sessionId: 'AGS-A', scopes: ['self'] })
    const tokenA = issueSessionControlToken(db, { sessionId: 'AGS-A', runId: 'RUN-1', scopes: ['self'] }).rawToken
    addParticipant(instance, 'RUN-1', 'AGS-A', 'coordinator')
    const tokenB = issueSessionControlToken(db, { sessionId: 'AGS-B', scopes: ['self'] }).rawToken

    // self with session token
    const selfA = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(tokenA),
    })
    assert.equal(selfA.statusCode, 200, selfA.body)
    const dataA = selfA.json().data
    assert.equal(dataA.session.id, 'AGS-A')
    assert.equal(dataA.workspaceId, 'SPC-1')
    assert.equal(dataA.runId, 'RUN-1')
    assert.equal(dataA.role, 'coordinator')
    assert.deepEqual(dataA.scopes, ['self'])
    assert.equal(dataA.permissions.canSend, true)
    assert.equal(dataA.permissions.canReadRun, true)
    assert.equal(dataA.permissions.canSendCollab, true)
    assert.equal(dataA.permissions.canCreateTask, true)
    assert.equal(dataA.permissions.canDispatch, true)
    assert.equal(dataA.permissions.canResolveGate, true)
    assert.equal(dataA.permissions.canUseBrowser, true)
    assert.equal(selfA.body.includes(tokenA), false)
    assert.equal(selfA.body.includes('control_token_hash'), false)

    // missing/operator/agent-HMAC tokens are rejected without fallback.
    const noToken = await instance.app.inject({ method: 'GET', url: '/api/v1/studio/agent-control/self' })
    assert.equal(noToken.statusCode, 401)
    const operatorToken = 'not-a-session-token'
    const withOperator = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(operatorToken),
    })
    assert.equal(withOperator.statusCode, 401)
    assert.equal(withOperator.json().error.code, 'UNAUTHORIZED')
    const withAgentHmac = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(deriveAgentToken(operatorToken)),
    })
    assert.equal(withAgentHmac.statusCode, 401)

    // status persists an event, updates session activity and emits studio.agent.session.
    db.prepare(
      "UPDATE studio_agent_sessions SET updated_at = '2024-01-01T00:00:00.000Z', last_activity_at = '2024-01-01T00:00:00.000Z' WHERE id = 'AGS-A'",
    ).run()
    const oldActivity = db
      .prepare("SELECT updated_at, last_activity_at FROM studio_agent_sessions WHERE id = 'AGS-A'")
      .get() as { updated_at: string; last_activity_at: string }
    assert.equal(oldActivity.updated_at, '2024-01-01T00:00:00.000Z')
    const status = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'status-1' },
      payload: { status: 'working', note: 'inspecting logs' },
    })
    assert.equal(status.statusCode, 200, status.body)
    assert.deepEqual(status.json().data, { sessionId: 'AGS-A', status: 'working' })
    const statusRow = db
      .prepare(
        "SELECT * FROM studio_agent_session_events WHERE session_id = 'AGS-A' AND kind = 'status' ORDER BY id DESC LIMIT 1",
      )
      .get() as Record<string, any>
    assert.equal(statusRow.role, 'agent')
    assert.deepEqual(JSON.parse(statusRow.payload_json), { status: 'working', note: 'inspecting logs' })
    const activity = db
      .prepare("SELECT updated_at, last_activity_at FROM studio_agent_sessions WHERE id = 'AGS-A'")
      .get() as { updated_at: string; last_activity_at: string }
    assert.notEqual(activity.updated_at, oldActivity.updated_at)
    assert.notEqual(activity.last_activity_at, oldActivity.last_activity_at)
    const emitted = db
      .prepare(
        "SELECT * FROM studio_events WHERE type = 'studio.agent.session' AND session_id = 'AGS-A' ORDER BY id DESC LIMIT 1",
      )
      .get() as Record<string, any> | undefined
    assert.ok(emitted)
    const emittedPayload = JSON.parse(emitted!.payload_json)
    assert.equal(emittedPayload.status, 'working')
    assert.equal(emittedPayload.note, 'inspecting logs')
    assert.equal(emitted!.workspace_id, 'SPC-1')
    assert.equal(emitted!.run_id, 'RUN-1')
    const eventCountBeforeReplay = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-A' AND kind = 'status'")
          .get() as { count: number | bigint }
      ).count,
    )
    const replay = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'status-1' },
      payload: { status: 'working', note: 'inspecting logs' },
    })
    assert.equal(replay.statusCode, 200)
    assert.deepEqual(replay.json().data, { sessionId: 'AGS-A', status: 'working' })
    const eventCountAfterReplay = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-A' AND kind = 'status'")
          .get() as { count: number | bigint }
      ).count,
    )
    assert.equal(eventCountAfterReplay, eventCountBeforeReplay)

    // status validation and idempotency-key requirement.
    const missingKey = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: authHeader(tokenA),
      payload: { status: 'done' },
    })
    assert.equal(missingKey.statusCode, 400)
    const badStatus = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'status-bad' },
      payload: { status: 'sleeping' },
    })
    assert.equal(badStatus.statusCode, 400)
    const extraField = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'status-extra' },
      payload: { status: 'done', sessionId: 'AGS-B' },
    })
    assert.equal(extraField.statusCode, 400)

    // token B is isolated to its own session and run context.
    const selfB = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(tokenB),
    })
    assert.equal(selfB.statusCode, 200, selfB.body)
    const dataB = selfB.json().data
    assert.equal(dataB.session.id, 'AGS-B')
    assert.equal(dataB.workspaceId, 'SPC-2')
    assert.equal(dataB.runId, null)
    assert.equal(dataB.role, null)
    const bBefore = db
      .prepare("SELECT updated_at, last_activity_at FROM studio_agent_sessions WHERE id = 'AGS-B'")
      .get() as { updated_at: string; last_activity_at: string }
    const statusB = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenB), 'idempotency-key': 'status-b' },
      payload: { status: 'blocked' },
    })
    assert.equal(statusB.statusCode, 200)
    assert.deepEqual(statusB.json().data, { sessionId: 'AGS-B', status: 'blocked' })
    const aStatusCount = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-A' AND kind = 'status'")
          .get() as { count: number | bigint }
      ).count,
    )
    assert.equal(aStatusCount, eventCountBeforeReplay)
    const bAfter = db
      .prepare("SELECT updated_at, last_activity_at FROM studio_agent_sessions WHERE id = 'AGS-B'")
      .get() as { updated_at: string; last_activity_at: string }
    assert.notEqual(bAfter.updated_at, bBefore.updated_at)

    // Session tokens cannot call operator management APIs (no-auth mode returns 403).
    for (const url of [
      '/api/v1/studio/agent-sessions',
      '/api/v1/studio/agent-sessions/AGS-B',
      '/api/v1/studio/agent-profiles',
    ]) {
      const blocked = await instance.app.inject({ method: 'GET', url, headers: authHeader(tokenA) })
      assert.equal(blocked.statusCode, 403, `${url} -> ${blocked.body}`)
      assert.equal(blocked.json().error.code, 'FORBIDDEN')
    }
    const blockedAction = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-sessions/AGS-B/actions',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'cross-action' },
      payload: { action: 'stop' },
    })
    assert.equal(blockedAction.statusCode, 403)
    const operatorList = await instance.app.inject({ method: 'GET', url: '/api/v1/studio/agent-sessions' })
    assert.equal(operatorList.statusCode, 200)

    // worker/observer permission summary reflects participant roles.
    insertSession(instance, { id: 'AGS-W', spaceId: 'SPC-3' })
    insertSession(instance, { id: 'AGS-O', spaceId: 'SPC-3' })
    insertRun(instance, 'RUN-2', 'SPC-3')
    addParticipant(instance, 'RUN-2', 'AGS-W', 'worker')
    addParticipant(instance, 'RUN-2', 'AGS-O', 'observer')
    const workerToken = issueSessionControlToken(db, { sessionId: 'AGS-W', runId: 'RUN-2' }).rawToken
    const observerToken = issueSessionControlToken(db, { sessionId: 'AGS-O', runId: 'RUN-2' }).rawToken
    const workerSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(workerToken),
    })
    assert.equal(workerSelf.statusCode, 200, workerSelf.body)
    assert.equal(workerSelf.json().data.role, 'worker')
    assert.equal(workerSelf.json().data.permissions.canSendCollab, true)
    assert.equal(workerSelf.json().data.permissions.canCreateTask, true)
    assert.equal(workerSelf.json().data.permissions.canDispatch, false)
    assert.equal(workerSelf.json().data.permissions.canResolveGate, false)
    const observerSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(observerToken),
    })
    assert.equal(observerSelf.statusCode, 200, observerSelf.body)
    assert.equal(observerSelf.json().data.role, 'observer')
    assert.equal(observerSelf.json().data.permissions.canSendCollab, false)
    assert.equal(observerSelf.json().data.permissions.canCreateTask, false)
    assert.equal(observerSelf.json().data.permissions.canCreateGate, false)

    // revoked tokens are rejected on both routes.
    revokeSessionTokens(db, 'AGS-A')
    const revokedSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(tokenA),
    })
    assert.equal(revokedSelf.statusCode, 401)
    const revokedStatus = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(tokenA), 'idempotency-key': 'status-revoked' },
      payload: { status: 'done' },
    })
    assert.equal(revokedStatus.statusCode, 401)
    const stillValidB = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(tokenB),
    })
    assert.equal(stillValidB.statusCode, 200)
  } finally {
    await instance.close()
  }
})

test('with RELAY_AUTH_TOKEN configured, operator tokens are rejected on agent-control and session tokens on operator APIs', async () => {
  const root = makeTempDir('relay-agent-control-auth-')
  createTempGitRepo(root)
  const instance = await createTestApp(root, {
    env: { RELAY_AUTH_TOKEN: OPERATOR_TOKEN },
    authToken: OPERATOR_TOKEN,
  })
  try {
    const db = instance.services.db
    insertSession(instance, { id: 'AGS-AUTH', spaceId: 'SPC-1', title: 'Auth Mode' })
    const token = issueSessionControlToken(db, { sessionId: 'AGS-AUTH', scopes: ['self'] }).rawToken
    const agentToken = deriveAgentToken(OPERATOR_TOKEN)

    // Operator and restricted agent HMAC tokens must not work on agent-control.
    const operatorSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(OPERATOR_TOKEN),
    })
    assert.equal(operatorSelf.statusCode, 401)
    assert.equal(operatorSelf.json().error.code, 'UNAUTHORIZED')
    const operatorStatus = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(OPERATOR_TOKEN), 'idempotency-key': 'op-status' },
      payload: { status: 'working' },
    })
    assert.equal(operatorStatus.statusCode, 401)
    const agentSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(agentToken),
    })
    assert.equal(agentSelf.statusCode, 401)
    const missing = await instance.app.inject({ method: 'GET', url: '/api/v1/studio/agent-control/self' })
    assert.equal(missing.statusCode, 401)

    // Session token works on agent-control.
    const sessionSelf = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(token),
    })
    assert.equal(sessionSelf.statusCode, 200, sessionSelf.body)
    assert.equal(sessionSelf.json().data.session.id, 'AGS-AUTH')
    const sessionStatus = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-control/session/status',
      headers: { ...authHeader(token), 'idempotency-key': 'session-status-auth' },
      payload: { status: 'done' },
    })
    assert.equal(sessionStatus.statusCode, 200, sessionStatus.body)
    assert.deepEqual(sessionStatus.json().data, { sessionId: 'AGS-AUTH', status: 'done' })

    // Session token cannot call operator management APIs (403 in auth mode).
    const sessionOnOperator = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-sessions',
      headers: authHeader(token),
    })
    assert.equal(sessionOnOperator.statusCode, 403, sessionOnOperator.body)
    assert.equal(sessionOnOperator.json().error.code, 'FORBIDDEN')
    const sessionOnOperatorWrite = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-sessions/AGS-AUTH/actions',
      headers: { ...authHeader(token), 'idempotency-key': 'session-write' },
      payload: { action: 'stop' },
    })
    assert.equal(sessionOnOperatorWrite.statusCode, 403)

    // Operator token works on management APIs; missing token is 401 there.
    const operatorList = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-sessions',
      headers: authHeader(OPERATOR_TOKEN),
    })
    assert.equal(operatorList.statusCode, 200, operatorList.body)
    const unsignedList = await instance.app.inject({ method: 'GET', url: '/api/v1/studio/agent-sessions' })
    assert.equal(unsignedList.statusCode, 401)

    // Revoking the session token invalidates agent-control access.
    revokeSessionTokens(db, 'AGS-AUTH')
    const revoked = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-control/self',
      headers: authHeader(token),
    })
    assert.equal(revoked.statusCode, 401)
  } finally {
    await instance.close()
  }
})
