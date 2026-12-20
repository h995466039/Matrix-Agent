import type { FastifyInstance } from 'fastify'
import type { MissionStatus } from '../types.js'
import type { MissionService } from '../services.js'
import { ok, okCompressed, parseWith, parseOptionalEnum, withIdempotency } from './helpers.js'
import { missionStatusSchema, createMissionSchema, dispatchProjectsSchema, patchMissionSchema, dispatchRunSchema, cancelMissionSchema } from './schemas.js'
import type { RelayServices } from './types.js'
import { implementationSchema } from './schemas.js'
import { z } from 'zod'
import { readConversation } from '../conversation/reader.js'
import { readMissionReplay } from '../conversation/replay.js'
import { readManagedSession, submitManagedCommand } from '../coordinator-runtime/session.js'
import { managedDeliveryReport } from '../delivery/managed.js'

const cursor = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative().safe())
const takeoverProject = z.string().trim().min(1).max(100)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const managedCommand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal('retry'), jobId: z.string().trim().min(1).max(100) }).strict(),
  z.object({ kind: z.literal('authorize'), digest: z.string().trim().min(1).max(128) }).strict(),
  z.object({ kind: z.literal('decide'), id: z.string().trim().length(64), decision: z.enum(['answer','approve','reject']),
    text: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('takeover'), projectId: takeoverProject, revision }).strict(),
  z.object({ kind: z.literal('project_note'), projectId: takeoverProject, token: z.string().uuid(), text: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('handback'), projectId: takeoverProject, token: z.string().uuid(), revision }).strict(),
])
const conversationQuery = z.object({
  after: cursor.optional(),
  before: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
}).refine(query => query.before === undefined || query.after === undefined, 'Use before or after, not both.')

export function registerMissionsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  const joint = services.collaboration.jointTests
  app.get(`${prefix}/missions/:missionId/delivery-report`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, managedDeliveryReport(services, missionId))
  })
  app.get(`${prefix}/missions/:missionId/coordinator`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const { before } = parseWith(z.object({ before: cursor.optional() }), request.query)
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, readManagedSession(services, missionId, before))
  })
  app.post(`${prefix}/conversations/:missionId/commands`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    parseWith(z.string().trim().min(1).max(200), request.headers['idempotency-key'])
    const command = parseWith(managedCommand, request.body)
    reply.header('Cache-Control', 'no-store')
    return withIdempotency(request, reply, services.idempotency, 200, () => submitManagedCommand(services, missionId, command))
  })
  app.get(`${prefix}/missions/:missionId/conversation`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const query = parseWith(conversationQuery, request.query)
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, readConversation(services.db, missionId, query, services.env.authToken))
  })
  const jointRoute = `${prefix}/missions/:missionId/joint-tests`
  app.get(`${prefix}/missions/:missionId/replay`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const { at } = parseWith(z.object({ at: cursor.pipe(z.number().positive()) }).strict(), request.query)
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, readMissionReplay(services.db, missionId, at, services.env.authToken))
  })
  app.get(jointRoute, async request => {
    const { missionId } = request.params as { missionId: string }
    return ok(joint.status(missionId))
  })
  app.post(jointRoute, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () => joint.start(missionId, body.revision))
  })

  app.get(`${prefix}/missions`, async (request, reply) => {
    const query = request.query as { status?: string; q?: string; spaceId?: string }
    const status = parseOptionalEnum(missionStatusSchema, query.status, 'status') as
      | MissionStatus
      | undefined
    return okCompressed(request, reply, {
      items: services.missions.list({
        status,
        q: query.q,
        spaceId: query.spaceId || undefined,
      }),
    })
  })



  app.get(`${prefix}/missions/:missionId`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok(services.missions.get(missionId))
  })



  app.post(`${prefix}/missions`, async (request, reply) => {
    const body = parseWith(createMissionSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => {
      const mission = services.missions.create(body)
      const threads = services.collaboration.ensureThreadsForMission(mission.id)
      return { mission: { ...mission, threads } }
    })
  })



  app.get(`${prefix}/missions/:missionId/analysis`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ analysis: services.missions.getMissionOnly(missionId).analysis })
  })



  app.post(`${prefix}/missions/:missionId/analysis`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const result = await services.collaboration.startAnalysis(missionId)
      return { analysis: services.missions.getMissionOnly(missionId).analysis, runs: result.dispatched }
    })
  })



  app.post(`${prefix}/missions/:missionId/implement`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const authorization = parseWith(implementationSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      runs: await services.collaboration.startImplementation(missionId, authorization),
    }))
  })



  app.post(`${prefix}/missions/:missionId/dispatch`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(dispatchProjectsSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, async () => {
      const result = await services.collaboration.dispatchProjects(missionId, body)
      return {
        runs: result.runs,
        errors: result.errors,
      }
    })
  })



  app.post(`${prefix}/missions/:missionId/cancel`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(cancelMissionSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      await services.collaboration.cancelMission(
        missionId,
        body.reason || '操作员取消协作任务。',
      )
      return { mission: services.missions.getMissionOnly(missionId) }
    })
  })



  app.patch(`${prefix}/missions/:missionId`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(patchMissionSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      if (body.dependencies) {
        services.collaboration.applyLegacyDependencies(
          missionId,
          body.dependencies as import('../types.js').MissionDependency[],
        )
      }
      services.missions.update(missionId, body as Parameters<MissionService['update']>[1])
      if (body.dependencies) {
        // Edges are the scheduling truth; re-project them onto Mission.dependencies
        // so the legacy field cannot drift from the scheduler.
        services.collaboration.syncMissionDependencies(missionId)
        return { mission: services.missions.getMissionOnly(missionId) }
      }
      return { mission: services.missions.getMissionOnly(missionId) }
    })
  })



  app.post(`${prefix}/missions/:missionId/runs`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(dispatchRunSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () =>
      services.collaboration.createTurnForProject(missionId, body.projectId, {
        task: body.task,
        taskEn: body.taskEn,
        prompt: body.prompt,
        harness: body.harness,
        ...(body.agentId ? { agentId: body.agentId } : {}),
      }),
    )
  })
}
