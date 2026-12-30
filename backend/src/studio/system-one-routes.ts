import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { probeSchema, writeSchema } from '../system-one/config.js'
import { requireOperatorRole } from './agent-control-auth.js'
import { HostResourceMonitor } from './host-resources.js'
import { requireStudioIdempotencyKey, withStudioIdempotency } from './http.js'

const listSchema = z
  .object({
    conversationId: z.string().min(1).max(128).optional(),
    profileId: z.string().min(1).max(64).optional(),
    stage: z.enum(['route', 'step_review', 'evidence_review']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((query) => query.conversationId || query.profileId)

export function registerSystemOneRoutes(app: FastifyInstance, services: RelayServices, prefix: string) {
  const { db, systemOne } = services
  const settings = `${prefix}/studio/settings/system-one`
  const path = `${prefix}/studio/system-one`
  const guard = {
    preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store')
      requireOperatorRole(request)
    },
  }
  const resources = new HostResourceMonitor()
  app.get(prefix + '/studio/resources', guard, async () => {
    const snapshot = await resources.snapshot()
    return ok({ ...snapshot, laya: systemOne.runtimeState() })
  })
  app.get(settings, guard, async (request) => {
    const { scopeKey } = parseWith(z.object({ scopeKey: z.string().max(150).optional() }), request.query)
    return ok(systemOne.settings(scopeKey))
  })
  app.put(settings, guard, async (request, reply) =>
    withStudioIdempotency(request, reply, db, 200, () => {
      const { expectedVersion, ...config } = parseWith(writeSchema, request.body)
      return systemOne.save(config, expectedVersion)
    }),
  )
  app.post(settings + '/test', guard, async (request, reply) =>
    withStudioIdempotency(request, reply, db, 200, () => {
      const { expectedVersion, profile } = parseWith(probeSchema, request.body)
      return systemOne.probe(profile, expectedVersion, requireStudioIdempotencyKey(request))
    }),
  )
  app.get(path + '/preview', guard, async (request) => {
    const { conversationId } = parseWith(
      z.object({ conversationId: z.string().max(128).optional() }),
      request.query,
    )
    return ok(systemOne.preview(conversationId))
  })
  app.get(path + '/decisions', guard, async (request) =>
    ok(systemOne.store.list(parseWith(listSchema, request.query))),
  )
  app.get(path + '/decisions/:id', guard, async (request) => {
    const { id } = parseWith(z.object({ id: z.string().max(128) }), request.params)
    return ok({ item: systemOne.store.detail(id) })
  })
}
