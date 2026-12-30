/**
 * Matrix Studio external LSP bridge routes.
 *
 * Routes (API prefix, conversation-membership scoped, operator only):
 *   GET  /studio/conversations/:id/workspace/lsp/status?projectId=
 *   POST /studio/conversations/:id/workspace/lsp/diagnostics
 *        body { projectId, path, content, language? }
 *   POST /studio/conversations/:id/workspace/lsp/request
 *        body { projectId, path, content, language?, method, position }
 *
 * These are read-only synchronization/query endpoints; they never write files
 * and never fabricate results when a language server is unavailable.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ApiError } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import {
  STUDIO_LSP_LANGUAGES,
  StudioLspManager,
  type StudioLspDiagnosticsInput,
  type StudioLspRequestInput,
} from './lsp-runtime.js'

const projectIdSchema = z.string().trim().min(1).max(128)
const lspLanguageSchema = z.enum(STUDIO_LSP_LANGUAGES)
const contentSchema = z.string()

const statusQuerySchema = z
  .object({
    projectId: projectIdSchema,
  })
  .strict()

const diagnosticsBodySchema = z
  .object({
    projectId: projectIdSchema,
    expectedLocationId: z.string().trim().regex(/^[0-9a-f]{64}$/).optional(),
    path: z.string().min(1).max(1_024),
    content: contentSchema,
    language: lspLanguageSchema.optional(),
  })
  .strict()

const requestBodySchema = diagnosticsBodySchema
  .extend({
    method: z.enum(['completion', 'hover', 'definition']),
    position: z
      .object({
        line: z.number().int().min(0).max(1_000_000),
        character: z.number().int().min(0).max(1_000_000),
      })
      .strict(),
  })
  .strict()

/** External LSP sessions spawn local processes, so only the local operator may use them. */
function requireLspOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以使用 Studio 语言服务器（LSP）桥接接口。',
    'Only the local operator can use the Studio language server (LSP) bridge.',
    { reason: 'operator_required' },
  )
}

export function registerStudioLspRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): StudioLspManager {
  const manager = new StudioLspManager(services.db)
  const base = `${prefix}/studio/conversations/:id/workspace/lsp`

  app.get(`${base}/status`, async (request, reply) => {
    requireLspOperator(request)
    const { id } = request.params as { id: string }
    const query = parseWith(statusQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(manager.status(id, query.projectId))
  })

  app.post(`${base}/diagnostics`, async (request, reply) => {
    requireLspOperator(request)
    const { id } = request.params as { id: string }
    const body = parseWith(diagnosticsBodySchema, request.body ?? {})
    reply.header('Cache-Control', 'no-store')
    const input: StudioLspDiagnosticsInput = {
      projectId: body.projectId,
      expectedLocationId: body.expectedLocationId,
      path: body.path,
      content: body.content,
      ...(body.language ? { language: body.language } : {}),
    }
    return ok(await manager.diagnostics(id, input))
  })

  app.post(`${base}/request`, async (request, reply) => {
    requireLspOperator(request)
    const { id } = request.params as { id: string }
    const body = parseWith(requestBodySchema, request.body ?? {})
    reply.header('Cache-Control', 'no-store')
    const input: StudioLspRequestInput = {
      projectId: body.projectId,
      expectedLocationId: body.expectedLocationId,
      path: body.path,
      content: body.content,
      ...(body.language ? { language: body.language } : {}),
      method: body.method,
      position: body.position,
    }
    return ok(await manager.request(id, input))
  })

  app.addHook('onClose', async () => {
    await manager.closeAll()
  })

  return manager
}
