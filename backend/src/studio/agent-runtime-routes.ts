import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { requireOperatorRole } from './agent-control-auth.js'
import { withStudioIdempotency } from './http.js'

const flagQuery = z.enum(['0', '1', 'true', 'false']).optional()

const listRuntimesQuerySchema = z
  .object({
    refresh: flagQuery,
    includeDisabled: flagQuery,
  })
  .strict()

const probeBodySchema = z
  .object({
    agentId: z.string().trim().min(1).max(160).optional(),
  })
  .strict()

const agentIdParamSchema = z.object({
  agentId: z.string().trim().min(1).max(160),
})

const profileIdParamSchema = z.object({
  pid: z.string().trim().min(1).max(128),
})

const adapterIdParamSchema = z.object({
  id: z.string().trim().min(1).max(160),
})

const profileListQuerySchema = z
  .object({
    agentId: z.string().trim().min(1).max(160).optional(),
  })
  .strict()

const envRefsSchema = z.array(z.string().max(128)).max(32)

const profileCreateSchema = z
  .object({
    agentId: z.string().trim().min(1).max(160),
    label: z.string().min(1).max(80),
    homeMode: z.enum(['default', 'isolated']).optional(),
    homePath: z.string().max(4096).nullable().optional(),
    envRefs: envRefsSchema.optional(),
    credentialRef: z.string().max(200).nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()

const profileUpdateSchema = z
  .object({
    label: z.string().min(1).max(80).optional(),
    homeMode: z.enum(['default', 'isolated']).optional(),
    homePath: z.string().max(4096).nullable().optional(),
    envRefs: envRefsSchema.optional(),
    credentialRef: z.string().max(200).nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '至少需要修改一个字段。' })

const capabilitiesSchema = z
  .object({
    chatModes: z.array(z.enum(['structured', 'pty'])).max(8).optional(),
    terminal: z.boolean().optional(),
    resume: z.boolean().optional(),
    models: z.boolean().optional(),
    streaming: z.boolean().optional(),
    attachments: z.boolean().optional(),
    supportedArgs: z.array(z.string().max(64)).max(32).optional(),
  })
  .strict()

const argsSchema = z.array(z.string().max(500)).max(32)

const customAdapterCreateSchema = z
  .object({
    displayName: z.string().min(1).max(120),
    executable: z.string().min(1).max(4096),
    probeArgs: argsSchema.optional(),
    launchArgs: argsSchema.optional(),
    modelArgs: argsSchema.optional(),
    envRefs: envRefsSchema.optional(),
    capabilities: capabilitiesSchema.optional(),
  })
  .strict()

const customAdapterUpdateSchema = z
  .object({
    displayName: z.string().min(1).max(120).optional(),
    executable: z.string().min(1).max(4096).optional(),
    probeArgs: argsSchema.optional(),
    launchArgs: argsSchema.optional(),
    modelArgs: argsSchema.optional(),
    envRefs: envRefsSchema.optional(),
    capabilities: capabilitiesSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '至少需要修改一个字段。' })

function flagValue(raw: '0' | '1' | 'true' | 'false' | undefined): boolean {
  return raw === '1' || raw === 'true'
}

/** Routes for /studio/agent-runtimes and /studio/agent-profiles. */
export function registerStudioAgentRuntimeRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  app.get(`${prefix}/studio/agent-runtimes`, async (request, reply) => {
    requireOperatorRole(request)
    const query = parseWith(listRuntimesQuerySchema, request.query ?? {})
    const result = await services.studioAgentRuntime.listRuntimes({
      refresh: flagValue(query.refresh),
      includeDisabled: flagValue(query.includeDisabled),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${prefix}/studio/agent-runtimes/probe`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(probeBodySchema, request.body ?? {})
      return services.studioAgentRuntime.probe(body)
    })
  })

  app.get(`${prefix}/studio/agent-runtimes/:agentId/models`, async (request, reply) => {
    requireOperatorRole(request)
    const { agentId } = parseWith(agentIdParamSchema, request.params ?? {})
    const result = await services.studioAgentRuntime.listModels(agentId)
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${prefix}/studio/agent-profiles`, async (request, reply) => {
    requireOperatorRole(request)
    const query = parseWith(profileListQuerySchema, request.query ?? {})
    const items = services.studioAgentRuntime.listProfiles(query.agentId)
    reply.header('Cache-Control', 'no-store')
    return ok({ items, nextCursor: null })
  })

  app.post(`${prefix}/studio/agent-profiles`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(profileCreateSchema, request.body ?? {})
      const profile = services.studioAgentRuntime.createProfile(body)
      return { profile }
    })
  })

  app.patch(`${prefix}/studio/agent-profiles/:pid`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const { pid } = parseWith(profileIdParamSchema, request.params ?? {})
      const body = parseWith(profileUpdateSchema, request.body ?? {})
      const profile = services.studioAgentRuntime.updateProfile(pid, body)
      return { profile }
    })
  })

  app.delete(`${prefix}/studio/agent-profiles/:pid`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const { pid } = parseWith(profileIdParamSchema, request.params ?? {})
      return services.studioAgentRuntime.deleteProfile(pid)
    })
  })

  app.get(`${prefix}/studio/agent-custom-adapters`, async (request, reply) => {
    requireOperatorRole(request)
    const items = services.studioAgentRuntime.listCustomAdapters()
    reply.header('Cache-Control', 'no-store')
    return ok({ items, nextCursor: null })
  })

  app.post(`${prefix}/studio/agent-custom-adapters`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(customAdapterCreateSchema, request.body ?? {})
      const adapter = services.studioAgentRuntime.createCustomAdapter(body)
      return { adapter }
    })
  })

  app.patch(`${prefix}/studio/agent-custom-adapters/:id`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const { id } = parseWith(adapterIdParamSchema, request.params ?? {})
      const body = parseWith(customAdapterUpdateSchema, request.body ?? {})
      const adapter = services.studioAgentRuntime.updateCustomAdapter(id, body)
      return { adapter }
    })
  })

  app.delete(`${prefix}/studio/agent-custom-adapters/:id`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const { id } = parseWith(adapterIdParamSchema, request.params ?? {})
      return services.studioAgentRuntime.deleteCustomAdapter(id)
    })
  })
}
