import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, okCompressed, parseWith, withIdempotency } from './helpers.js'
import { createSpaceSchema, patchSpaceSchema, createSpaceTaskSchema } from './schemas.js'
import type { RelayServices } from './types.js'
import { createManagedTask } from '../coordinator-runtime/session.js'
import { readSpaceSession, submitSpaceCommand } from '../coordinator-runtime/space.js'

const spaceCommand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal('retry'), jobId: z.string().trim().min(1).max(100) }).strict(),
])
const spaceCursor = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative().safe())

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

  app.get(`${prefix}/spaces/:spaceId/coordinator`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const { before } = parseWith(z.object({ before: spaceCursor.optional() }), request.query)
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, readSpaceSession(services, spaceId, before))
  })

  app.post(`${prefix}/spaces/:spaceId/coordinator/commands`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const key = parseWith(z.string().trim().min(1).max(200), request.headers['idempotency-key'])
    const command = parseWith(spaceCommand, request.body)
    const route = `${prefix}/spaces/${spaceId}/coordinator/commands`
    const result = services.db.transaction(() => {
      const previous = services.idempotency.begin('POST', route, key, command)
      if (previous.hit) return previous
      const body = ok(submitSpaceCommand(services, spaceId, command))
      services.idempotency.complete('POST', route, key, 200, body)
      return { hit: false, body }
    })
    if (!result.hit) services.events.emitTransient('space.coordinator.changed', { spaceId })
    reply.header('Cache-Control', 'no-store')
    return result.body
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
      if (body.managed) return { mission: createManagedTask(services, spaceId, body) }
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
