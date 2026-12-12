import type { FastifyInstance } from 'fastify'
import { listDirectories } from '../directory-service.js'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { registerProjectSchema, patchProjectSchema, unlockProjectSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerProjectsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.get(`${prefix}/directories`, async (request) => {
    const query = request.query as { path?: string | string[] }
    const raw = Array.isArray(query.path) ? query.path[0] : query.path
    return ok({ directory: listDirectories(raw) })
  })



  app.get(`${prefix}/projects`, async () => {
    return ok({ items: await services.projects.list(true) })
  })



  app.post(`${prefix}/projects`, async (request, reply) => {
    const body = parseWith(registerProjectSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      project: await services.projects.register({
        ...body,
        name: body.name ?? body.code,
        allowedHarnesses: body.allowedHarnesses ?? ['PI', 'DSH', 'OPENCODE'],
      }),
    }))
  })



  app.post(`${prefix}/projects/:projectId/probe`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const project = services.projects.get(projectId)
      const harness = project.allowedHarnesses[0] ?? 'PI'
      const result = await services.probes.probeOne(harness)
      return {
        project,
        harness,
        status: result.status,
        version: result.version,
        latencyMs: result.latencyMs,
        probeError: result.probeError,
      }
    })
  })



  app.patch(`${prefix}/projects/:projectId`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const body = parseWith(patchProjectSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      project: services.projects.update(projectId, body),
    }))
  })



  app.post(`${prefix}/projects/:projectId/unlock`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const body = parseWith(unlockProjectSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.projects.requestUnlock(projectId, body, services.approvals),
    )
  })
}
