import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayServices } from '../routes/types.js'
import { ok, parseWith } from '../routes/helpers.js'
import { ensureStudioToolSchema } from './tools.js'
import { withStudioIdempotency } from './http.js'
import {
  StudioSshRuntime,
  type StudioSshRuntimeOptions,
} from './ssh-runtime.js'

const sshHostCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    address: z.string().trim().min(1).max(255),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).max(128),
    auth: z.enum(['agent', 'key', 'password']),
    credentialRef: z.string().trim().max(512).nullable().optional(),
    dir: z.string().trim().max(500).nullable().optional(),
  })
  .strict()

const sshHostPatchSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(100).optional(),
    address: z.string().trim().min(1).max(255).optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).max(128).optional(),
    auth: z.enum(['agent', 'key', 'password']).optional(),
    credentialRef: z.string().trim().max(512).nullable().optional(),
    dir: z.string().trim().max(500).nullable().optional(),
  })
  .strict()

const sshHostVersionBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const sshHostTestSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

const sshExecSchema = z
  .object({
    command: z.string().min(1).max(16_000),
    cwd: z.string().trim().max(500).optional(),
    timeoutMs: z.coerce.number().int().min(100).max(600_000).optional(),
  })
  .strict()

const sshForwardSchema = z
  .object({
    mode: z.enum(['local', 'remote']).optional(),
    localPort: z.coerce.number().int().min(1).max(65_535),
    remotePort: z.coerce.number().int().min(1).max(65_535),
    remoteHost: z.string().trim().max(255).optional(),
    localHost: z.string().trim().max(255).optional(),
  })
  .strict()

const sshSessionQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const sshSessionEmptyBodySchema = z.object({}).strict()

const sshSessionInputSchema = z
  .object({
    data: z.string().min(1).max(8192),
  })
  .strict()

export interface StudioSshRouteOptions extends Partial<Omit<StudioSshRuntimeOptions, 'db'>> {
  runtime?: StudioSshRuntime
}

export function registerStudioSshRoutes(
  app: FastifyInstance,
  services: Pick<RelayServices, 'db'>,
  prefix: string,
  options: StudioSshRouteOptions = {},
): StudioSshRuntime {
  ensureStudioToolSchema(services.db)
  const { runtime: providedRuntime, ...runtimeOptions } = options
  const runtime =
    providedRuntime ??
    new StudioSshRuntime({
      ...runtimeOptions,
      db: services.db,
    })
  app.addHook('onClose', async () => {
    await runtime.closeAll()
  })
  const db = services.db
  const hostsBase = `${prefix}/studio/ssh-hosts`
  const sessionsBase = `${prefix}/studio/ssh-sessions`
  const forwardsBase = `${prefix}/studio/ssh-forwards`

  // ----- Host CRUD ---------------------------------------------------------

  app.get(`${hostsBase}`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.listHosts())
  })

  app.post(`${hostsBase}`, async (request, reply) => {
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshHostCreateSchema, request.body)
      return runtime.createHost(body)
    })
  })

  app.get(`${hostsBase}/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.getHost(hid))
  })

  app.patch(`${hostsBase}/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostPatchSchema, request.body)
      return runtime.updateHost(hid, body)
    })
  })

  app.delete(`${hostsBase}/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostVersionBodySchema, request.body ?? {})
      const query = parseWith(sshHostVersionBodySchema, request.query ?? {})
      const expectedVersion = body.expectedVersion ?? query.expectedVersion
      return runtime.deleteHost(hid, expectedVersion)
    })
  })

  // ----- Connection test, one-shot exec, interactive shell -----------------

  app.post(`${hostsBase}/:hid/test`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostTestSchema, request.body)
      return runtime.testHost(hid, body.expectedVersion)
    })
  })

  app.post(`${hostsBase}/:hid/exec`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshExecSchema, request.body)
      return runtime.execHost(hid, body)
    })
  })

  app.post(`${hostsBase}/:hid/shell`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      parseWith(sshSessionEmptyBodySchema, request.body ?? {})
      return runtime.createShell(hid)
    })
  })

  app.get(`${hostsBase}/:hid/shells`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshSessionQuerySchema, request.query ?? {})
    const result = runtime.listSessions(hid)
    return ok({
      items: result.items.map((item) => ({
        ...item,
        output: query.after !== undefined ? item.output.slice(query.after) : '',
      })),
    })
  })

  app.get(`${sessionsBase}/:sid`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    const query = parseWith(sshSessionQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.getSession(sid, query.after ?? 0))
  })

  app.post(`${sessionsBase}/:sid/input`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshSessionInputSchema, request.body)
      return runtime.inputSession(sid, body.data)
    })
  })

  app.post(`${sessionsBase}/:sid/cancel`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      parseWith(sshSessionEmptyBodySchema, request.body ?? {})
      return runtime.cancelSession(sid)
    })
  })

  app.post(`${sessionsBase}/:sid/close`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      parseWith(sshSessionEmptyBodySchema, request.body ?? {})
      return runtime.closeSession(sid)
    })
  })

  // ----- Port forwarding (-L local loopback / -R remote loopback) ----------

  app.post(`${hostsBase}/:hid/forward`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshForwardSchema, request.body)
      return runtime.createForward(hid, body)
    })
  })

  app.get(`${hostsBase}/:hid/forwards`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.listForwards(hid))
  })

  app.get(`${forwardsBase}`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.listForwards())
  })

  app.get(`${forwardsBase}/:fid`, async (request, reply) => {
    const { fid } = request.params as { fid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.getForward(fid))
  })

  app.delete(`${forwardsBase}/:fid`, async (request, reply) => {
    const { fid } = request.params as { fid: string }
    return withStudioIdempotency(request, reply, db, 200, () => runtime.stopForward(fid))
  })

  return runtime
}
