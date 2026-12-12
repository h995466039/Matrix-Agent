import type { FastifyInstance } from 'fastify'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { createAgentSchema, patchAgentSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerAgentsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  // -------------------------------------------------------------------------
  // Custom agent profiles
  // -------------------------------------------------------------------------

  app.get(`${prefix}/agents`, async () => {
    return ok({ items: services.agents.list() })
  })



  app.post(`${prefix}/agents`, async (request, reply) => {
    const body = parseWith(createAgentSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      agent: services.agents.create(body),
    }))
  })



  app.get(`${prefix}/agents/:agentId`, async (request) => {
    const { agentId } = request.params as { agentId: string }
    return ok({ agent: services.agents.get(agentId) })
  })



  app.patch(`${prefix}/agents/:agentId`, async (request, reply) => {
    const { agentId } = request.params as { agentId: string }
    const body = parseWith(patchAgentSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      agent: services.agents.update(agentId, body),
    }))
  })



  app.delete(`${prefix}/agents/:agentId`, async (request, reply) => {
    const { agentId } = request.params as { agentId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.agents.remove(agentId)
      return { removed: true }
    })
  })
}
