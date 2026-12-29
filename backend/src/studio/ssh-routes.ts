import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayServices } from '../routes/types.js'
import { ok, parseWith } from '../routes/helpers.js'
import { ApiError } from '../errors.js'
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

const sshShellCreateSchema = z
  .object({
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshRemoteProjectCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    code: z.string().trim().min(1).max(64),
    remotePath: z.string().trim().min(1).max(500),
    enabled: z.boolean().optional(),
  })
  .strict()

const sshRemoteProjectPatchSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
    name: z.string().trim().min(1).max(100).optional(),
    code: z.string().trim().min(1).max(64).optional(),
    remotePath: z.string().trim().min(1).max(500).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const sshRemoteProjectVersionBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const sshSessionInputSchema = z
  .object({
    data: z.string().min(1).max(8192),
  })
  .strict()

const workspaceRootField = z.string().trim().max(500).nullable().optional()

const sshFsQuerySchema = z
  .object({
    root: z.string().trim().max(500).optional(),
    path: z.string().max(500).optional(),
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshFsReadQuerySchema = z
  .object({
    root: z.string().trim().max(500).optional(),
    path: z.string().min(1).max(500),
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshFsWriteSchema = z
  .object({
    root: workspaceRootField,
    path: z.string().min(1).max(500),
    content: z.string().max(1_000_000),
    expectedSha256: z.string().max(128).nullable().optional(),
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshGitWorktreeAddSchema = z
  .object({
    root: workspaceRootField,
    path: z.string().min(1).max(500),
    mode: z.enum(['existing', 'new', 'detached']).optional(),
    branch: z.string().max(200).nullable().optional(),
    startPoint: z.string().max(200).nullable().optional(),
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshGitWorktreeRemoveSchema = z
  .object({
    root: workspaceRootField,
    path: z.string().min(1).max(500),
    confirm: z.boolean(),
    projectId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

const sshTaskCreateSchema = z
  .object({
    worktreeId: z.string().trim().max(500).nullable().optional(),
    remotePath: z.string().trim().max(500).nullable().optional(),
    engine: z.enum(['pi', 'dsh', 'opencode', 'git', 'shell']),
    prompt: z.string().max(8_000).nullable().optional(),
    args: z.array(z.string().max(200)).max(16).nullable().optional(),
    timeoutMs: z.coerce.number().int().min(100).max(600_000).optional(),
  })
  .strict()

const sshTaskInputSchema = z
  .object({
    data: z.string().min(1).max(8192),
  })
  .strict()

const sshTaskEmptyBodySchema = z.object({}).strict()

function requireSshOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以创建、修改或删除远程项目。',
    'Only the local operator can create, update or delete remote projects.',
  )
}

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
  // Workflow/automation routes resolve the shared runtime from the app
  // instance so both surfaces observe the same live remote tasks.
  ;(app as unknown as { studioSshRuntime?: StudioSshRuntime }).studioSshRuntime = runtime
  const db = services.db
  const hostsBase = `${prefix}/studio/ssh-hosts`
  const projectsBase = `${prefix}/studio/ssh-projects`
  const sessionsBase = `${prefix}/studio/ssh-sessions`
  const forwardsBase = `${prefix}/studio/ssh-forwards`
  const tasksBase = `${prefix}/studio/ssh-tasks`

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

  // ----- Remote projects (project-scoped filesystem/git/shell roots) ------

  app.get(`${hostsBase}/:hid/projects`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.listRemoteProjects(hid))
  })

  app.post(`${hostsBase}/:hid/projects`, async (request, reply) => {
    requireSshOperator(request)
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshRemoteProjectCreateSchema, request.body)
      return runtime.createRemoteProject(hid, body)
    })
  })

  app.get(`${projectsBase}/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.getRemoteProject(pid))
  })

  app.patch(`${projectsBase}/:pid`, async (request, reply) => {
    requireSshOperator(request)
    const { pid } = request.params as { pid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshRemoteProjectPatchSchema, request.body)
      return runtime.updateRemoteProject(pid, body)
    })
  })

  app.delete(`${projectsBase}/:pid`, async (request, reply) => {
    requireSshOperator(request)
    const { pid } = request.params as { pid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshRemoteProjectVersionBodySchema, request.body ?? {})
      const query = parseWith(sshRemoteProjectVersionBodySchema, request.query ?? {})
      return runtime.deleteRemoteProject(pid, body.expectedVersion ?? query.expectedVersion)
    })
  })

  // ----- Controlled remote SSH tasks (real remote CLI execution) -----------

  app.get(`${projectsBase}/:pid/tasks`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.listTasks(pid))
  })

  app.post(`${projectsBase}/:pid/tasks`, async (request, reply) => {
    requireSshOperator(request)
    const { pid } = request.params as { pid: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshTaskCreateSchema, request.body)
      return runtime.createTask(pid, body)
    })
  })

  app.get(`${tasksBase}/:tid`, async (request, reply) => {
    const { tid } = request.params as { tid: string }
    const query = parseWith(sshSessionQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(runtime.getTask(tid, query.after ?? 0))
  })

  app.post(`${tasksBase}/:tid/input`, async (request, reply) => {
    requireSshOperator(request)
    const { tid } = request.params as { tid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshTaskInputSchema, request.body)
      return runtime.inputTask(tid, body.data)
    })
  })

  app.post(`${tasksBase}/:tid/cancel`, async (request, reply) => {
    requireSshOperator(request)
    const { tid } = request.params as { tid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      parseWith(sshTaskEmptyBodySchema, request.body ?? {})
      return runtime.cancelTask(tid)
    })
  })

  app.post(`${tasksBase}/:tid/close`, async (request, reply) => {
    requireSshOperator(request)
    const { tid } = request.params as { tid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      parseWith(sshTaskEmptyBodySchema, request.body ?? {})
      return runtime.closeTask(tid)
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
      const body = parseWith(sshShellCreateSchema, request.body ?? {})
      return runtime.createShell(hid, body.projectId)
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

  // ----- Remote workspace filesystem (POSIX, confined to controlled root) --

  app.get(`${hostsBase}/:hid/fs/list`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshFsQuerySchema, request.query ?? {})
    return ok(await runtime.listFiles(hid, { root: query.root, path: query.path, projectId: query.projectId }))
  })

  app.get(`${hostsBase}/:hid/fs/read`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshFsReadQuerySchema, request.query ?? {})
    return ok(await runtime.readFile(hid, { root: query.root, path: query.path, projectId: query.projectId }))
  })

  app.post(`${hostsBase}/:hid/fs/write`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshFsWriteSchema, request.body)
      return runtime.writeFile(hid, {
        root: body.root,
        path: body.path,
        content: body.content,
        expectedSha256: body.expectedSha256,
        projectId: body.projectId,
      })
    })
  })

  // ----- Remote git status, branches and worktrees ------------------------

  app.get(`${hostsBase}/:hid/git/status`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshFsQuerySchema, request.query ?? {})
    return ok(
      await runtime.gitStatus(hid, { root: query.root, path: query.path, projectId: query.projectId }),
    )
  })

  app.get(`${hostsBase}/:hid/git/branches`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshFsQuerySchema, request.query ?? {})
    return ok(
      await runtime.gitBranches(hid, { root: query.root, path: query.path, projectId: query.projectId }),
    )
  })

  app.get(`${hostsBase}/:hid/git/worktrees`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(sshFsQuerySchema, request.query ?? {})
    return ok(
      await runtime.listWorktrees(hid, { root: query.root, path: query.path, projectId: query.projectId }),
    )
  })

  app.post(`${hostsBase}/:hid/git/worktrees`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshGitWorktreeAddSchema, request.body)
      return runtime.addWorktree(hid, {
        root: body.root,
        path: body.path,
        mode: body.mode,
        branch: body.branch,
        startPoint: body.startPoint,
        projectId: body.projectId,
      })
    })
  })

  app.delete(`${hostsBase}/:hid/git/worktrees`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshGitWorktreeRemoveSchema, request.body)
      return runtime.removeWorktree(hid, {
        root: body.root,
        path: body.path,
        confirm: body.confirm,
        projectId: body.projectId,
      })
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
