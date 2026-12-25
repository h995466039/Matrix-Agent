import type { FastifyRequest } from 'fastify'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { lookupSessionToken, tokenScopes, type SessionTokenRecord } from './agent-token.js'

export interface AgentControlContext {
  token: SessionTokenRecord
  sessionId: string
  runId: string | null
  scopes: string[]
  session: Record<string, any>
}

/** Extract the bearer token that the agent-control surface must validate itself. */
export function rawAgentControlToken(request: FastifyRequest): string {
  const auth = request.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  // The global hook stores the raw token on relayAuth in agent-control mode.
  if (request.relayAuth?.role === 'agent' && request.relayAuth.token) {
    return request.relayAuth.token
  }
  const alt = request.headers['x-relay-token']
  return typeof alt === 'string' ? alt.trim() : ''
}

/**
 * Validate a session control token. This never falls back to operator
 * credentials and never accepts an operator token.
 */
export function requireAgentControlContext(
  request: FastifyRequest,
  db: RelayDatabase,
): AgentControlContext {
  const token = rawAgentControlToken(request)
  const row = lookupSessionToken(db, token)
  if (!row) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      '缺少或无效的会话控制令牌。',
      'Missing or invalid session control token.',
    )
  }
  const session = db
    .prepare('SELECT * FROM studio_agent_sessions WHERE id = ?')
    .get(row.session_id) as Record<string, any> | undefined
  if (!session) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      '会话控制令牌对应的会话不存在。',
      'The session referenced by this control token no longer exists.',
    )
  }
  return {
    token: row,
    sessionId: row.session_id,
    runId: row.run_id,
    scopes: tokenScopes(row),
    session,
  }
}

/** Operator management APIs must reject session tokens and restricted agent tokens. */
export function requireOperatorRole(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'agent') {
    throw new ApiError(
      403,
      'FORBIDDEN',
      '该管理接口仅允许本地操作员访问，会话控制令牌不能调用。',
      'This management API is operator-only; session control tokens cannot call it.',
    )
  }
}
