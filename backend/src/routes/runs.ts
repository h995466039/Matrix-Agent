import type { FastifyInstance } from 'fastify'
import type { Harness, RunState } from '../types.js'
import { clampInt } from '../util.js'
import { ok, parseWith, parseOptionalEnum, withIdempotency } from './helpers.js'
import { harnessSchema, runStateSchema, requestReviewSchema, guideSchema, reasonSchema, retrySchema, reassignSchema, acceptEvidenceSchema, updateHandoffSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerRunsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.post(
    `${prefix}/missions/:missionId/runs/:runId/review`,
    async (request, reply) => {
      const { missionId, runId } = request.params as {
        missionId: string
        runId: string
      }
      const body = parseWith(requestReviewSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 201, () =>
        services.collaboration.requestAdversarialReview(missionId, runId, {
          ...(body.reviewer ? { reviewer: body.reviewer } : {}),
        }),
      )
    },
  )



  app.get(`${prefix}/runs`, async (request) => {
    const query = request.query as {
      missionId?: string
      projectId?: string
      harness?: string
      state?: string
      q?: string
      sort?: string
      dir?: string
      limit?: string
      offset?: string
      eventLimit?: string
      detail?: string
    }
    const harness = parseOptionalEnum(harnessSchema, query.harness, 'harness') as Harness | undefined
    const state = parseOptionalEnum(runStateSchema, query.state, 'state') as RunState | undefined
    const dir = query.dir === 'asc' ? 'asc' : query.dir === 'desc' ? 'desc' : undefined
    return ok(
      services.runs.listRuns({
        missionId: query.missionId || undefined,
        projectId: query.projectId || undefined,
        harness,
        state,
        q: query.q || undefined,
        sort: query.sort || undefined,
        dir,
        limit: clampInt(query.limit, 500, 1, 2000),
        offset: clampInt(query.offset, 0, 0, 10_000_000),
        eventLimit: clampInt(query.eventLimit, 50, 1, 500),
        detail: query.detail !== 'false',
      }),
    )
  })



  app.get(`${prefix}/runs/:runId`, async (request) => {
    const { runId } = request.params as { runId: string }
    return ok({ run: services.runs.getRunView(runId) })
  })



  app.get(`${prefix}/runs/:runId/events`, async (request) => {
    const { runId } = request.params as { runId: string }
    const query = request.query as { afterEventId?: string; limit?: string }
    const limit = clampInt(query.limit, 100, 1, 500)
    return ok(services.runs.getEventPage(runId, query.afterEventId || undefined, limit))
  })



  app.get(`${prefix}/runs/:runId/logs`, async (request) => {
    const { runId } = request.params as { runId: string }
    const query = request.query as { offset?: string; limit?: string }
    const offset = clampInt(query.offset, 0, 0, 10_000_000)
    const limit = clampInt(query.limit, 2000, 1, 2000)
    return ok(await services.runs.getLogs(runId, offset, limit))
  })



  app.get(`${prefix}/runs/:runId/diff`, async (request) => {
    const { runId } = request.params as { runId: string }
    return ok(await services.runs.getDiff(runId))
  })



  app.post(`${prefix}/runs/:runId/guide`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    parseWith(guideSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'guide')
      return { run: services.runs.getRunView(runId), event }
    })
  })



  app.post(`${prefix}/runs/:runId/pause`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    parseWith(reasonSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'pause')
      return { run: services.runs.getRunView(runId), event }
    })
  })



  app.post(`${prefix}/runs/:runId/resume`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'resume')
      return { run: services.runs.getRunView(runId), event }
    })
  })



  app.post(`${prefix}/runs/:runId/cancel`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(reasonSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.cancelRun(runId, body.reason || '操作员终止运行。'),
    )
  })



  app.post(`${prefix}/runs/:runId/retry`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(retrySchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.retryRun(runId, body.preserveHistory !== false),
    )
  })

  app.post(`${prefix}/runs/:runId/retry-finalization`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.retryRunFinalization(runId),
    )
  })



  app.post(`${prefix}/runs/:runId/reassign`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(reassignSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.reassignRun(runId, body.harness, body.generateCapsule !== false),
    )
  })



  app.post(`${prefix}/runs/:runId/accept-evidence`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(acceptEvidenceSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.acceptEvidence(runId, body.note || ''),
    )
  })



  app.patch(`${prefix}/runs/:runId/handoff`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(updateHandoffSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      artifact: services.collaboration.updateHandoff(runId, body),
    }))
  })



  app.post(`${prefix}/runs/:runId/capsule`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      artifact: services.runs.createCapsule(runId),
    }))
  })
}
