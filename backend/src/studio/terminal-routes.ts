import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { withStudioIdempotency } from './http.js'
import {
  ensureStudioTerminalSchema,
  StudioTerminalRuntime,
  type TerminalRuntimeOptions,
} from './terminal-runtime.js'

/**
 * Human-only Studio terminal HTTP routes.
 *
 * No MCP tool or model-callable surface is registered here. The routes are
 * mounted under the Studio conversation API and persist through the same
 * studio_terminals table used by the workbench dock.
 */

const scopeSchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128),
    spaceId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const createTerminalSchema = z
  .object({
    scope: scopeSchema.optional(),
    useProjectRoot: z.boolean().optional(),
    expectedLocationId: z.string().trim().regex(/^[0-9a-f]{64}$/).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
    shell: z.string().trim().min(1).max(64).optional(),
    hostId: z.string().trim().min(1).max(128).optional(),
    cols: z.coerce.number().int().min(1).max(500).optional(),
    rows: z.coerce.number().int().min(1).max(200).optional(),
    cwd: z.string().max(500).optional(),
  })
  .strict()

const terminalActionSchema = z
  .object({
    seq: z.coerce.number().int().nonnegative(),
    action: z.enum(['input', 'resize', 'interrupt', 'close']),
    data: z.string().max(8192).optional(),
    cols: z.coerce.number().int().min(1).max(500).optional(),
    rows: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const terminalQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const terminalCloseQuerySchema = z
  .object({
    seq: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

export function registerStudioTerminalRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
  options: TerminalRuntimeOptions = {},
): StudioTerminalRuntime {
  ensureStudioTerminalSchema(services.db)
  const runtime = new StudioTerminalRuntime({
    db: services.db,
    events: services.events,
    options,
  })

  app.post(`${prefix}/studio/conversations/:id/terminals`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createTerminalSchema, request.body ?? {})
      return runtime.create(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/terminals/:tid`, async (request, reply) => {
    const { id, tid } = request.params as { id: string; tid: string }
    const query = parseWith(terminalQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.get(id, tid, query))
  })

  app.post(`${prefix}/studio/conversations/:id/terminals/:tid/actions`, async (request, reply) => {
    const { id, tid } = request.params as { id: string; tid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(terminalActionSchema, request.body)
      return runtime.action(id, tid, body)
    })
  })

  app.delete(`${prefix}/studio/conversations/:id/terminals/:tid`, async (request, reply) => {
    const { id, tid } = request.params as { id: string; tid: string }
    const query = parseWith(terminalCloseQuerySchema, request.query ?? {})
    const result = await runtime.close(id, tid, query.seq)
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.addHook('onClose', async () => {
    await runtime.shutdown()
  })

  return runtime
}

/** Naming alias kept for route table integration clarity. */
export const registerStudioTerminalsRoutes = registerStudioTerminalRoutes
