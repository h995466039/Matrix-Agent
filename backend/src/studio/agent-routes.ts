import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { requireOperatorRole } from './agent-control-auth.js'
import { withStudioIdempotency } from './http.js'

const idSchema = z.string().trim().min(1).max(160)
const shortTextSchema = z.string().trim().min(1).max(200)
const pathSchema = z.string().min(1).max(2048)

const listSessionsQuerySchema = z
  .object({
    spaceId: idSchema.optional(),
    runId: idSchema.optional(),
    projectId: idSchema.optional(),
    worktreePath: pathSchema.optional(),
    agentId: idSchema.optional(),
    state: z.string().trim().max(200).optional(),
    q: z.string().max(200).optional(),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const createSessionSchema = z
  .object({
    spaceId: idSchema.optional(),
    projectId: idSchema.optional(),
    worktreePath: pathSchema.optional(),
    worktreeMode: z.enum(['reuse', 'new']).optional(),
    branch: shortTextSchema.optional(),
    baseRef: shortTextSchema.optional(),
    conversationId: idSchema.optional(),
    agentId: idSchema,
    profileId: idSchema.optional(),
    mode: z.enum(['chat', 'terminal']).optional(),
    model: z.string().max(200).optional(),
    effort: z.enum(['low', 'medium', 'high']).optional(),
    title: z.string().max(200).optional(),
    prompt: z.string().max(40_000).optional(),
    cols: z.number().int().min(1).max(500).optional(),
    rows: z.number().int().min(1).max(200).optional(),
    runId: idSchema.optional(),
    role: z.enum(['coordinator', 'worker', 'observer']).optional(),
    dedicatedWorktree: z.boolean().optional(),
    taskId: idSchema.optional(),
    dispatchId: idSchema.optional(),
  })
  .strict()

const sessionIdParamsSchema = z
  .object({
    sid: idSchema,
  })
  .strict()

const searchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const eventsQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const terminalQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const sendMessageSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    body: z.string().min(1).max(40_000),
    attachments: z.array(z.unknown()).max(20).optional(),
    timing: z.enum(['auto', 'after_turn', 'steer']).optional(),
  })
  .strict()

const actionSchema = z
  .object({
    action: z.enum(['interrupt', 'stop', 'resize', 'restart', 'close', 'input']),
    cols: z.number().int().min(1).max(500).optional(),
    rows: z.number().int().min(1).max(200).optional(),
    data: z.string().max(8192).optional(),
  })
  .strict()

/** Routes for /studio/agent-sessions/*. */
export function registerStudioAgentRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  app.get(`${prefix}/studio/agent-sessions`, async (request, reply) => {
    requireOperatorRole(request)
    const query = parseWith(listSessionsQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(services.studioAgentSessions.listSessions(query))
  })

  app.post(`${prefix}/studio/agent-sessions`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(createSessionSchema, request.body ?? {})
      return services.studioAgentSessions.createSession(body)
    })
  })

  // Static /search must be registered before /:sid.
  app.get(`${prefix}/studio/agent-sessions/search`, async (request, reply) => {
    requireOperatorRole(request)
    const query = parseWith(searchQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(services.studioAgentSessions.searchSessions(query))
  })

  app.get(`${prefix}/studio/agent-sessions/:sid`, async (request, reply) => {
    requireOperatorRole(request)
    const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(await services.studioAgentSessions.getSession(sid))
  })

  app.get(`${prefix}/studio/agent-sessions/:sid/events`, async (request, reply) => {
    requireOperatorRole(request)
    const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
    const query = parseWith(eventsQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(services.studioAgentSessions.getEvents(sid, query))
  })

  app.get(`${prefix}/studio/agent-sessions/:sid/terminal`, async (request, reply) => {
    requireOperatorRole(request)
    const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
    const query = parseWith(terminalQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(services.studioAgentSessions.getTerminal(sid, query))
  })

  app.post(`${prefix}/studio/agent-sessions/:sid/messages`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
      const body = parseWith(sendMessageSchema, request.body ?? {})
      return services.studioAgentSessions.sendMessage(sid, body)
    })
  })

  app.post(`${prefix}/studio/agent-sessions/:sid/actions`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
      const body = parseWith(actionSchema, request.body ?? {})
      return services.studioAgentSessions.action(sid, body)
    })
  })

  app.delete(`${prefix}/studio/agent-sessions/:sid`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const { sid } = parseWith(sessionIdParamsSchema, request.params ?? {})
      return services.studioAgentSessions.closeSession(sid)
    })
  })
}
