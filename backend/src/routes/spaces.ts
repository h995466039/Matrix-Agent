import type { FastifyInstance } from 'fastify'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { createSpaceSchema, patchSpaceSchema, createSpaceTaskSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerSpacesRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  // -------------------------------------------------------------------------
  // Collaboration spaces (repository roster + tasks)
  // -------------------------------------------------------------------------

  app.get(`${prefix}/spaces`, async () => {
    return ok({ items: services.spaces.list() })
  })



  app.post(`${prefix}/spaces`, async (request, reply) => {
    const body = parseWith(createSpaceSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      space: services.spaces.create(body),
    }))
  })



  app.get(`${prefix}/spaces/:spaceId`, async (request) => {
    const { spaceId } = request.params as { spaceId: string }
    return ok({ space: services.spaces.get(spaceId) })
  })



  app.patch(`${prefix}/spaces/:spaceId`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const body = parseWith(patchSpaceSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      space: services.spaces.update(spaceId, body),
    }))
  })



  app.get(`${prefix}/spaces/:spaceId/tasks`, async (request) => {
    const { spaceId } = request.params as { spaceId: string }
    return ok({ items: services.spaces.listTasks(spaceId) })
  })



  const exchange = `${prefix}/spaces/:spaceId/tasks/:missionId/exchange`
  app.get(exchange, async (request) => {
    const { spaceId, missionId } = request.params as { spaceId: string; missionId: string }
    return ok({ items: services.spaces.listExchangeFiles(spaceId, missionId) })
  })

  app.get(`${exchange}/:projectId/:name`, async (request) => {
    const { spaceId, missionId, projectId, name } = request.params as {
      spaceId: string; missionId: string; projectId: string; name: string
    }
    return ok(services.spaces.readExchangeFile(spaceId, missionId, projectId, name))
  })

  app.post(`${prefix}/spaces/:spaceId/tasks`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const body = parseWith(createSpaceTaskSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => {
      const mission = services.spaces.createTask(spaceId, body)
      services.collaboration.ensureThreadsForMission(mission.id)
      // Quick questions use a lightweight answer round; development and
      // research tasks keep the repository analysis pipeline.
      setImmediate(() => {
        const start =
          mission.intent === 'ask'
            ? services.collaboration.startAnswerRound(mission.id)
            : services.collaboration.startAnalysis(mission.id)
        void start.catch((error) => {
          request.log.error(
            { err: error, missionId: mission.id, intent: mission.intent },
            'Unable to start task rounds',
          )
        })
      })
      return { mission: services.missions.getMissionOnly(mission.id) }
    })
  })
}
