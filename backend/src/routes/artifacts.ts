import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import type { ArtifactKind } from '../types.js'
import { ok, parseOptionalEnum } from './helpers.js'
import { artifactKindSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerArtifactsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.get(`${prefix}/artifacts`, async (request) => {
    const query = request.query as {
      kind?: string
      projectCode?: string
      runId?: string
      missionId?: string
      q?: string
    }
    const kind = parseOptionalEnum(artifactKindSchema, query.kind, 'kind') as
      | ArtifactKind
      | undefined
    return ok(
      services.artifacts.list({
        kind,
        projectCode: query.projectCode || undefined,
        runId: query.runId || undefined,
        missionId: query.missionId || undefined,
        q: query.q || undefined,
      }),
    )
  })



  app.get(`${prefix}/artifacts/:artifactId`, async (request) => {
    const { artifactId } = request.params as { artifactId: string }
    return ok({ artifact: services.artifacts.get(artifactId) })
  })



  app.get(`${prefix}/artifacts/:artifactId/download`, async (request, reply) => {
    const { artifactId } = request.params as { artifactId: string }
    const info = services.artifacts.downloadInfo(artifactId)
    reply.header('Content-Type', info.contentType)
    reply.header('Content-Disposition', `attachment; filename="${info.fileName}"`)
    reply.header('X-Content-SHA256', info.row.checksum_sha256)
    reply.header('Cache-Control', 'no-store')
    return reply.send(fs.createReadStream(info.realPath))
  })
}
