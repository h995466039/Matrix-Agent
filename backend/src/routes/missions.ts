import type { FastifyInstance } from 'fastify'
import type { MissionStatus } from '../types.js'
import type { MissionService } from '../services.js'
import { ok, okCompressed, parseWith, parseOptionalEnum, withIdempotency } from './helpers.js'
import { missionStatusSchema, createMissionSchema, dispatchProjectsSchema, patchMissionSchema, dispatchRunSchema, cancelMissionSchema } from './schemas.js'
import type { RelayServices } from './types.js'
import { implementationSchema } from './schemas.js'
import { z } from 'zod'

export function registerMissionsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  const joint = services.collaboration.jointTests
  const jointRoute = `${prefix}/missions/:missionId/joint-tests`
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
