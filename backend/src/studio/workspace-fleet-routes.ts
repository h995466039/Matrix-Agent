import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayServices } from '../routes/types.js'
import { ok, parseWith } from '../routes/helpers.js'
import { requireOperatorRole } from './agent-control-auth.js'
import { withStudioIdempotency } from './http.js'

const boolString = z
  .string()
  .trim()
  .regex(/^(1|0|true|false)$/i, 'Expected 1, 0, true or false')
  .transform((value) => value === '1' || value.toLowerCase() === 'true')

const optionalBoolQuery = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  boolString.optional(),
)

function optionalFilterString(maxLength = 128) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(maxLength).optional(),
  )
}

const optionalLimitQuery = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.coerce.number().int().positive().max(500).optional(),
)

const repoInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    worktree: z.enum(['main', 'new']),
    baseRef: z.string().trim().min(1).max(256).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const createWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    repos: z.array(repoInputSchema).min(1).max(20),
    exchangeParentDir: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()

const updateWorkspaceSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    metadata: z.record(z.unknown()).optional(),
    kind: z.literal('workspace').optional(),
  })
  .strict()

const addMemberSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    worktree: z.enum(['main', 'new']),
    baseRef: z.string().trim().min(1).max(256).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const deleteMemberQuerySchema = z
  .object({
    worktreeAction: z.enum(['keep', 'remove']).optional(),
    expectedVersion: z.coerce.number().int().positive().optional(),
    force: optionalBoolQuery,
  })
  .strict()

const deleteMemberBodySchema = z
  .object({
    worktreeAction: z.enum(['keep', 'remove']).optional(),
    expectedVersion: z.coerce.number().int().positive().optional(),
    force: z.boolean().optional(),
  })
  .strict()

const archiveSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const createWorktreeSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    baseRef: z.string().trim().min(1).max(256).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
    kind: z.enum(['agent', 'member']).optional(),
    ownerSessionId: z.string().trim().min(1).max(128).optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const deleteWorktreeQuerySchema = z
  .object({
    force: optionalBoolQuery,
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const deleteWorktreeBodySchema = z
  .object({
    force: z.boolean().optional(),
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const cleanupSchema = z
  .object({
    worktreeIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    force: z.boolean().optional(),
  })
  .strict()

const emptyBodySchema = z.object({}).strict()

const listWorkspacesQuerySchema = z
  .object({
    includeArchived: optionalBoolQuery,
  })
  .strict()

const fleetQuerySchema = z
  .object({
    since: optionalFilterString(64),
    projectId: optionalFilterString(128),
    agentId: optionalFilterString(128),
    state: optionalFilterString(200),
    includeArchived: optionalBoolQuery,
    limit: optionalLimitQuery,
    needsAttention: optionalBoolQuery,
  })
  .strict()

function deleteInput(
  query: unknown,
  body: unknown,
): { worktreeAction?: 'keep' | 'remove'; expectedVersion?: number; force?: boolean } {
  const q = parseWith(deleteMemberQuerySchema, query ?? {})
  const hasBody = body !== undefined && body !== null
  const b = hasBody ? parseWith(deleteMemberBodySchema, body) : {}
  const worktreeAction = b.worktreeAction ?? q.worktreeAction
  const expectedVersion = b.expectedVersion ?? q.expectedVersion
  const force = b.force ?? q.force
  return {
    ...(worktreeAction !== undefined ? { worktreeAction } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(force !== undefined ? { force } : {}),
  }
}

function deleteWorktreeInput(
  query: unknown,
  body: unknown,
): { force?: boolean; expectedVersion?: number } {
  const q = parseWith(deleteWorktreeQuerySchema, query ?? {})
  const hasBody = body !== undefined && body !== null
  const b = hasBody ? parseWith(deleteWorktreeBodySchema, body) : {}
  const expectedVersion = b.expectedVersion ?? q.expectedVersion
  const force = b.force ?? q.force
  return {
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(force !== undefined ? { force } : {}),
  }
}

/** Routes for /studio/workspaces and /studio/fleet. */
export function registerStudioWorkspaceFleetRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const workspaces = services.studioWorkspaces

  app.get(`${prefix}/studio/workspaces`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(listWorkspacesQuerySchema, request.query ?? {})
    return ok(workspaces.listWorkspaces(query))
  })

  app.post(`${prefix}/studio/workspaces`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createWorkspaceSchema, request.body)
      return workspaces.createWorkspace(body)
    })
  })

  app.get(`${prefix}/studio/workspaces/:wid`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { wid } = request.params as { wid: string }
    return ok(workspaces.getWorkspace(wid))
  })

  app.patch(`${prefix}/studio/workspaces/:wid`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateWorkspaceSchema, request.body)
      return workspaces.updateWorkspace(wid, body)
    })
  })

  app.post(`${prefix}/studio/workspaces/:wid/members`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(addMemberSchema, request.body)
      return workspaces.addMember(wid, body)
    })
  })

  app.delete(`${prefix}/studio/workspaces/:wid/members/:projectId`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid, projectId } = request.params as { wid: string; projectId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const input = deleteInput(request.query, request.body)
      return workspaces.removeMember(wid, projectId, input)
    })
  })

  app.post(`${prefix}/studio/workspaces/:wid/archive`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(archiveSchema, request.body ?? {})
      return workspaces.archiveWorkspace(wid, body)
    })
  })

  app.post(`${prefix}/studio/workspaces/:wid/worktrees`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createWorktreeSchema, request.body)
      return workspaces.createWorktree(wid, body)
    })
  })

  app.delete(`${prefix}/studio/workspaces/:wid/worktrees/:worktreeId`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid, worktreeId } = request.params as { wid: string; worktreeId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const input = deleteWorktreeInput(request.query, request.body)
      return workspaces.deleteWorktree(wid, worktreeId, input)
    })
  })

  app.post(`${prefix}/studio/workspaces/:wid/cleanup/preview`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      parseWith(emptyBodySchema, request.body ?? {})
      return workspaces.cleanupPreview(wid)
    })
  })

  app.post(`${prefix}/studio/workspaces/:wid/cleanup`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(cleanupSchema, request.body ?? {})
      return workspaces.cleanup(wid, body)
    })
  })

  app.get(`${prefix}/studio/fleet`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(fleetQuerySchema, request.query ?? {})
    return ok(await workspaces.fleet(query))
  })
}
