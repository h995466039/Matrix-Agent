import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ApiError } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import { ok, parseWith } from '../routes/helpers.js'
import { withStudioIdempotency } from './http.js'
import { FORGE_LIMITS, StudioForgeService } from './forge.js'

const projectIdSchema = z.string().trim().min(1).max(100)

const forgeStatusQuerySchema = z
  .object({
    projectId: projectIdSchema.optional(),
  })
  .strict()

const forgeIssueReadSchema = z
  .object({
    url: z.string().min(1).max(FORGE_LIMITS.url),
    projectId: projectIdSchema.optional(),
  })
  .strict()

const forgePrCreateSchema = z
  .object({
    projectId: projectIdSchema,
    conversationId: z.string().trim().min(1).max(128).optional(),
    // Lengths are validated again in the service so errors name the field.
    title: z.string().min(1).max(1000),
    body: z.string().max(40_000),
    base: z.string().max(FORGE_LIMITS.branch).optional(),
    head: z.string().max(FORGE_LIMITS.branch).optional(),
    draft: z.boolean().optional(),
    confirm: z.boolean().optional(),
    remoteName: z.string().max(FORGE_LIMITS.remoteName).optional(),
  })
  .strict()

const forgeChecksSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    url: z.string().min(1).max(FORGE_LIMITS.url).optional(),
  })
  .strict()

/** Forge CLI calls are always explicit local-operator actions; agent tokens are refused. */
function requireForgeOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以调用 Forge CLI 集成（gh / glab）。',
    'Only the local operator can use the Forge CLI integration (gh / glab).',
  )
}

export function registerStudioForgeRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const forge = new StudioForgeService({ db: services.db })

  app.get(`${prefix}/studio/forge/status`, async (request, reply) => {
    requireForgeOperator(request)
    const query = parseWith(forgeStatusQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(await forge.status(query.projectId))
  })

  app.post(`${prefix}/studio/forge/issues/read`, async (request, reply) => {
    requireForgeOperator(request)
    const body = parseWith(forgeIssueReadSchema, request.body)
    reply.header('Cache-Control', 'no-store')
    return ok(await forge.readIssue(body))
  })

  app.post(`${prefix}/studio/forge/pr/create`, async (request, reply) => {
    requireForgeOperator(request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(forgePrCreateSchema, request.body)
      return forge.createPr(body)
    })
  })

  app.post(`${prefix}/studio/forge/checks`, async (request, reply) => {
    requireForgeOperator(request)
    const body = parseWith(forgeChecksSchema, request.body)
    reply.header('Cache-Control', 'no-store')
    return ok(await forge.checks(body))
  })
}
