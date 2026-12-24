import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, timingSafeEqual } from 'node:crypto'

export type AuthRole = 'operator' | 'agent'

export interface RelayAuthContext {
  role: AuthRole
  token: string
}

declare module 'fastify' {
  interface FastifyRequest {
    relayAuth?: RelayAuthContext
  }
}

const AGENT_TOKEN_VERSION = 'relay-agent-v1'
const AGENT_TOKEN_MESSAGE = 'relay-agent-v1:control-plane'
const authContextStorage = new AsyncLocalStorage<RelayAuthContext>()

/**
 * Derive the restricted token handed to engines inside worktrees from the
 * human operator token. The derivation is one-way (HMAC) and bound to the
 * fixed agent role/scope marker, so an engine holding the agent token cannot
 * recover or forge the operator token.
 */
export function deriveAgentToken(operatorToken: string): string {
  if (!operatorToken) return ''
  const signature = createHmac('sha256', operatorToken)
    .update(AGENT_TOKEN_MESSAGE)
    .digest('base64url')
  return `${AGENT_TOKEN_VERSION}.${signature}`
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8')
  const rightBytes = Buffer.from(right, 'utf8')
  if (leftBytes.length !== rightBytes.length) return false
  return timingSafeEqual(leftBytes, rightBytes)
}

export function resolveAuthRole(token: string, operatorToken: string): AuthRole | null {
  if (!operatorToken || !token) return null
  if (constantTimeEqual(token, operatorToken)) return 'operator'
  if (constantTimeEqual(token, deriveAgentToken(operatorToken))) return 'agent'
  return null
}

export function runWithAuthContext<T>(auth: RelayAuthContext, fn: () => T): T {
  return authContextStorage.run(auth, fn)
}

export function currentAuthContext(): RelayAuthContext | undefined {
  return authContextStorage.getStore()
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!normalized) return false
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true
  }
  if (!/^127(?:\.\d{1,3}){3}$/.test(normalized)) return false
  return normalized.split('.').every((part) => {
    const value = Number(part)
    return Number.isInteger(value) && value >= 0 && value <= 255
  })
}

/** Mutating REST paths an engine may still call with its restricted token. */
const AGENT_SAFE_REPLIES: RegExp[] = [
  /^\/api\/v1\/conversations\/[^/]+\/inputs$/,
  /^\/api\/v1\/missions\/[^/]+\/messages$/,
  /^\/api\/v1\/messages\/[^/]+\/reply$/,
  /^\/api\/v1\/missions\/[^/]+\/escalations$/,
  /^\/api\/v1\/missions\/[^/]+\/memory$/,
  /^\/api\/v1\/missions\/[^/]+\/control\/preview$/,
  /^\/api\/v1\/missions\/[^/]+\/threads\/[^/]+\/ask$/,
]

const AGENT_SAFE_MEMORY_PATCH = /^\/api\/v1\/missions\/[^/]+\/memory\/[^/]+$/

export interface AgentRequestDecision {
  allowed: boolean
  reason?: string
}

export function authorizeAgentRequest(method: string, pathname: string): AgentRequestDecision {
  const upper = method.toUpperCase()
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') {
    return { allowed: true }
  }
  if (!pathname.startsWith('/api/v1/')) {
    return { allowed: true }
  }
  if (upper === 'POST' && AGENT_SAFE_REPLIES.some((pattern) => pattern.test(pathname))) {
    return { allowed: true }
  }
  if (upper === 'PATCH' && AGENT_SAFE_MEMORY_PATCH.test(pathname)) {
    return { allowed: true }
  }
  return {
    allowed: false,
    reason: `${upper} ${pathname}`,
  }
}

/**
 * Tools an agent token may call in addition to MCP read-only tools. These only
 * submit collaboration findings/questions; approvals, authorization, config
 * writes and maintenance stay operator-only.
 */
const AGENT_SAFE_WRITE_TOOLS = new Set([
  'send_message',
  'reply_message',
  'create_escalation',
  'add_mission_memory',
  'update_mission_memory',
  'ask_repo_thread',
  // The REST escape hatch applies authorizeAgentRequest() per request.
  'api_request',
])

export function isAgentToolAllowed(
  name: string,
  annotations?: { readOnlyHint?: boolean },
): boolean {
  if (annotations?.readOnlyHint === true) return true
  return AGENT_SAFE_WRITE_TOOLS.has(name)
}

export function agentScopeDeniedMessage(action: string): string {
  return `Agent token cannot perform ${action}: approvals, authorization, configuration writes and maintenance require the local operator token.`
}
