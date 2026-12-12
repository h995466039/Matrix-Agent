import type { FastifyInstance } from 'fastify'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { updateInterfaceSchema, resolveDecisionSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerPlansRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.post(`${prefix}/missions/:missionId/plan/approve`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      plan: await services.collaboration.approvePlan(missionId),
    }))
  })



  app.get(`${prefix}/missions/:missionId/decisions`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ items: services.collaboration.getDecisions(missionId) })
  })



  app.post(
    `${prefix}/missions/:missionId/decisions/:decisionId/resolve`,
    async (request, reply) => {
      const { missionId, decisionId } = request.params as {
        missionId: string
        decisionId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        decision: services.collaboration.resolveDecision(
          missionId,
          decisionId,
          body.note ?? '',
        ),
      }))
    },
  )



  app.patch(
    `${prefix}/missions/:missionId/interfaces/:interfaceId`,
    async (request, reply) => {
      const { missionId, interfaceId } = request.params as {
        missionId: string
        interfaceId: string
      }
      const body = parseWith(updateInterfaceSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        interface: services.collaboration.updateInterface(
          missionId,
          interfaceId,
          body,
        ),
      }))
    },
  )



  app.post(
    `${prefix}/missions/:missionId/interfaces/:interfaceId/freeze`,
    async (request, reply) => {
      const { missionId, interfaceId } = request.params as {
        missionId: string
        interfaceId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        interface: services.collaboration.freezeInterface(missionId, interfaceId),
      }))
    },
  )



  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/retry`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.retryStep(missionId, stepId),
      }))
    },
  )



  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/skip`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.skipStep(missionId, stepId),
      }))
    },
  )



  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/accept`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.acceptStep(missionId, stepId, body.note),
      }))
    },
  )



  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/rework`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.reworkStep(missionId, stepId, body.note),
      }))
    },
  )
}
