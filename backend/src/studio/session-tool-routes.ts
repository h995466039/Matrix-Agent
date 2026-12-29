import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isLoopbackHost } from '../auth.js'
import { ApiError, type ErrorCode } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { withStudioIdempotency } from './http.js'
import { createStudioSessionToolCatalog } from './session-tools/catalog.js'
import type { SessionExternalToolRuntime } from './session-tools/contract.js'
import { StudioExternalMcpToolRuntime } from './session-tools/external-mcp.js'
import { SessionToolGateway } from './session-tools/gateway.js'

const decisionBodySchema = z
  .object({
    decision: z.enum(['approve', 'deny']),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()

export interface StudioSessionToolRouteOptions {
  /** Explicit loopback base URL override (mostly for tests). */
  baseUrl?: string
  approvalTimeoutMs?: number
  toolTimeoutMs?: number
  externalTools?: SessionExternalToolRuntime
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function resolveToolBridgeBaseUrl(
  env: RelayServices['env'],
  override: string | undefined,
): string {
  if (typeof override === 'string' && override.trim()) {
    return override.trim().replace(/\/+$/, '')
  }
  const rawHost = typeof env.host === 'string' ? env.host.trim() : ''
  const normalizedHost = rawHost.replace(/^\[|\]$/g, '')
  const host = isLoopbackHost(rawHost)
    ? normalizedHost
    : normalizedHost === '0.0.0.0' || normalizedHost === '::'
      ? '127.0.0.1'
      : normalizedHost || '127.0.0.1'
  const rawPort = Number(env.port)
  const port = Number.isFinite(rawPort) && rawPort > 0 ? Math.trunc(rawPort) : 4080
  const authority = host.includes(':') ? `[${host}]` : host
  return `http://${authority}:${port}`
}

function requireDecisionOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role !== 'agent') return
  throw new ApiError(
    403,
    'FORBIDDEN' as ErrorCode,
    '仅本地操作员可以审批 Studio 工具调用。',
    'Only the local operator can decide Studio tool calls.',
  )
}

/**
 * Registers the session tool gateway bridge routes plus the operator approval
 * endpoint. The bridge routes intentionally bypass the normal operator bearer
 * check: access is granted solely by the ephemeral per-generation token in the
 * path, validated by the gateway.
 */
export function registerStudioSessionToolRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
  options: StudioSessionToolRouteOptions = {},
): SessionToolGateway {
  const catalog = createStudioSessionToolCatalog({ app, services })
  const gateway = new SessionToolGateway({
    db: services.db,
    journal: services.studio.journal,
    baseUrl: resolveToolBridgeBaseUrl(services.env, options.baseUrl),
    definitions: catalog.definitions,
    executor: catalog.executor,
    externalTools: options.externalTools ?? new StudioExternalMcpToolRuntime(services.db),
    ...(options.approvalTimeoutMs !== undefined
      ? { approvalTimeoutMs: options.approvalTimeoutMs }
      : {}),
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {}),
  })
  services.studio.setToolRuntime(gateway)
  app.addHook('onClose', async () => {
    await gateway.shutdown()
  })

  app.get(`${prefix}/studio/tool-bridge/:token/tools`, async (request) => {
    const { token } = request.params as { token: string }
    return gateway.listTools(token)
  })

  app.post(`${prefix}/studio/tool-bridge/:token/call`, async (request) => {
    const { token } = request.params as { token: string }
    // Invalid/closed tokens always map to 404 without revealing why.
    gateway.assertActiveSession(token)
    const body = request.body
    if (!isRecord(body)) {
      throw validationError('工具调用请求体必须是 JSON 对象。', 'The tool call body must be a JSON object.')
    }
    const extras = Object.keys(body).filter((key) => key !== 'name' && key !== 'arguments')
    if (extras.length > 0) {
      throw validationError('工具调用请求包含不支持的字段。', 'The tool call body contains unsupported fields.', {
        fields: extras,
      })
    }
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) {
      throw validationError('工具名称无效。', 'A valid tool name is required.', { field: 'name' })
    }
    let args: Record<string, unknown> = {}
    if (body.arguments !== undefined) {
      if (!isRecord(body.arguments)) {
        throw validationError('工具参数必须是 JSON 对象。', 'Tool arguments must be a JSON object.', {
          field: 'arguments',
        })
      }
      args = body.arguments
    }
    return gateway.callTool(token, body.name.trim(), args)
  })

  app.post(`${prefix}/studio/conversations/:id/tool-calls/:callId/decision`, async (request, reply) => {
    requireDecisionOperator(request)
    const { id, callId } = request.params as { id: string; callId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(decisionBodySchema, request.body)
      return gateway.decideToolCall(id, callId, body.decision, body.reason)
    })
  })

  app.get(`${prefix}/studio/tool-approvals`, async (request, reply) => {
    requireDecisionOperator(request)
    reply.header('Cache-Control', 'no-store')
    const items = gateway.listPendingApprovals()
    return ok({ items, total: items.length })
  })

  app.post(`${prefix}/studio/tool-approvals/:callId/decision`, async (request, reply) => {
    requireDecisionOperator(request)
    const { callId } = request.params as { callId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(decisionBodySchema, request.body)
      return gateway.decideToolCallByCallId(callId, body.decision, body.reason)
    })
  })

  return gateway
}
