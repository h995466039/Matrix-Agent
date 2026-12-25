import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import type { SessionToolGateway } from '../src/studio/session-tools/gateway.js'
import { createTestApp, makeTempDir } from './helper.js'

const OPERATOR_TOKEN = 'studio-session-tools-operator-token'

test('authenticated tool bridge uses only its ephemeral token and keeps operator decisions operator-only', async (context) => {
  const root = makeTempDir('relay-session-tools-auth-')
  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app, services } = instance
  const operatorHeaders = {
    authorization: `Bearer ${OPERATOR_TOKEN}`,
    'idempotency-key': 'auth-conversation-create-1',
  }
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: operatorHeaders,
    payload: { title: 'Auth session tools' },
  })
  assert.equal(created.statusCode, 201, created.body)
  const cid = created.json().data.conversation.id as string

  const runtime = (
    services.studio.worker as unknown as { toolRuntime?: SessionToolGateway }
  ).toolRuntime
  assert.ok(runtime, 'the session tool gateway must be wired into the studio worker')
  const session = runtime.createSession({
    generationId: 'GEN-auth-1',
    conversationId: cid,
    turnId: 'TURN-auth-1',
    projectIds: [],
    permissionMode: 'ask',
  })

  // The local MCP bridge has no operator bearer; the app-level bypass only
  // applies to the exact tokenized tools/call routes and the gateway validates
  // the ephemeral token itself.
  const listed = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/tool-bridge/${session.token}/tools`,
  })
  assert.equal(listed.statusCode, 200, listed.body)
  const toolNames = (listed.json().tools as Array<{ name: string }>).map((tool) => tool.name)
  assert.ok(toolNames.includes('get_overview'))

  const called = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${session.token}/call`,
    payload: { name: 'get_overview', arguments: {} },
  })
  assert.equal(called.statusCode, 200, called.body)
  assert.equal(called.json().isError, false, called.body)
  assert.match(called.json().content[0].text, /Auth session tools/)

  const badToken = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/tool-bridge/not_a_real_session_token_value/tools',
  })
  assert.equal(badToken.statusCode, 404, badToken.body)

  const shortToken = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/tool-bridge/short/tools',
  })
  assert.equal(shortToken.statusCode, 401, shortToken.body)

  const wrongPath = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/tool-bridge/${session.token}/admin`,
  })
  assert.equal(wrongPath.statusCode, 401, wrongPath.body)

  const agentToken = deriveAgentToken(OPERATOR_TOKEN)
  const decisionBody = { decision: 'approve' as const }
  const agentDecision = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${cid}/tool-calls/TOOL-auth-1/decision`,
    headers: {
      authorization: `Bearer ${agentToken}`,
      'idempotency-key': 'auth-decision-agent-1',
    },
    payload: decisionBody,
  })
  assert.equal(agentDecision.statusCode, 403, agentDecision.body)

  const operatorUnknownDecision = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${cid}/tool-calls/TOOL-auth-1/decision`,
    headers: {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      'idempotency-key': 'auth-decision-operator-1',
    },
    payload: decisionBody,
  })
  assert.equal(operatorUnknownDecision.statusCode, 404, operatorUnknownDecision.body)

  runtime.closeSession(session.token, 'test_finished')
  const closed = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/tool-bridge/${session.token}/tools`,
  })
  assert.equal(closed.statusCode, 404, closed.body)
})
