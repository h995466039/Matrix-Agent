import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ApiError, type ErrorCode } from '../errors.js'
import { nowIso, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { StudioRef } from '../types/studio.js'
import type { RelayServices } from '../routes/types.js'
import { STUDIO_SESSION_PERMISSION_MODES } from './session-permission.js'
import { REASONING_EFFORT_MAX_LENGTH, REASONING_EFFORT_PATTERN } from './reasoning.js'

const targetKeySchema = z
  .object({
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']),
    id: z.string().trim().min(1).max(128),
    version: z.coerce.number().int().positive(),
  })
  .strict()

const selectedTargetSchema = targetKeySchema
  .extend({ modelId: z.string().trim().min(1).max(128).optional() })
  .strict()

const contextSchema = z
  .object({
    mode: z.enum(['thread', 'latest', 'fresh', 'anchor']),
    itemId: z.string().trim().min(1).max(128).optional(),
    itemRevision: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const reasoningEffortSchema = z
  .string()
  .trim()
  .min(1)
  .max(REASONING_EFFORT_MAX_LENGTH)
  .transform((value) => value.toLowerCase())
  .refine((value) => REASONING_EFFORT_PATTERN.test(value))

const studioInputSchema = z
  .object({
    clientId: z.string().trim().min(1).max(200),
    body: z.string().max(40_000),
    target: selectedTargetSchema,
    reasoningEffort: reasoningEffortSchema.optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).default([]),
    route: z.enum(['reply', 'task']),
    intent: z.enum(['auto', 'ask', 'inspect', 'plan']).optional(),
    timing: z.enum(['auto', 'after_turn', 'steer']).optional(),
    targetAttemptId: z.string().trim().min(1).max(128).optional(),
    context: contextSchema.optional(),
    refs: z
      .array(z.custom<StudioRef>((value) => typeof value === 'object' && value !== null))
      .max(50)
      .optional(),
    attachmentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    skill: z.enum(['plan', 'review', 'test', 'trace']).optional(),
    skillBindings: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(128),
            key: z.string().trim().min(1).max(64),
            version: z.coerce.number().int().positive(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()

const permissionModeSchema = z.enum(STUDIO_SESSION_PERMISSION_MODES)

const createConversationSchema = z
  .object({
    initialPermission: permissionModeSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).min(1).max(20).optional(),
    space: z
      .object({
        id: z.string().trim().min(1).max(128),
        version: z.coerce.number().int().positive(),
      })
      .strict()
      .optional(),
    input: studioInputSchema.optional(),
  })
  .strict()

const submitInputSchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    input: studioInputSchema,
  })
  .strict()

const attachProjectsSchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    projectIds: z.array(z.string().trim().min(1).max(128)).min(1).max(20),
    purpose: z.string().trim().min(1).max(2000),
  })
  .strict()

const sessionPermissionSchema = z
  .object({
    mode: permissionModeSchema,
  })
  .strict()

const contextEstimateSchema = z
  .object({
    input: z
      .object({
        clientId: z.string().trim().min(1).max(200).optional(),
        body: z.string().max(40_000).optional(),
        target: selectedTargetSchema.optional(),
        reasoningEffort: reasoningEffortSchema.optional(),
        projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
        route: z.enum(['reply', 'task']).optional(),
        intent: z.enum(['auto', 'ask', 'inspect', 'plan']).optional(),
        timing: z.enum(['auto', 'after_turn', 'steer']).optional(),
        targetAttemptId: z.string().trim().min(1).max(128).optional(),
        context: contextSchema.optional(),
        refs: z
          .array(z.custom<StudioRef>((value) => typeof value === 'object' && value !== null))
          .max(50)
          .optional(),
        attachmentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
        skill: z.enum(['plan', 'review', 'test', 'trace']).optional(),
        skillBindings: z
          .array(
            z
              .object({
                id: z.string().trim().min(1).max(128),
                key: z.string().trim().min(1).max(64),
                version: z.coerce.number().int().positive(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict(),
  })
  .strict()

const stopGenerationSchema = z
  .object({
    reason: z.string().trim().max(2000).optional(),
  })
  .strict()

const regenerateSchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    generationRevision: z.coerce.number().int().nonnegative(),
  })
  .strict()

const reconcileSchema = z
  .object({
    generationRevision: z.coerce.number().int().nonnegative(),
    note: z.string().trim().min(1).max(2000),
  })
  .strict()

const targetsQuerySchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128).optional(),
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']).optional(),
    q: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().trim().max(40).optional(),
  })
  .strict()

const receiptsQuerySchema = z
  .object({
    clientId: z.string().trim().min(1).max(200),
  })
  .strict()

const ACTOR = 'local'

function requireIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0]?.trim() : raw?.trim()
  if (!value || !/^[\x21-\x7e]{1,128}$/.test(value)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Studio 写请求必须携带 1–128 个可见 ASCII 字符的 Idempotency-Key 请求头。',
      'Studio write requests require a 1–128 visible ASCII Idempotency-Key header.',
    )
  }
  return value
}

async function withStudioIdempotency<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  services: RelayServices,
  statusCode: number | ((data: T) => number),
  execute: () => Promise<T> | T,
): Promise<FastifyReply> {
  const key = requireIdempotencyKey(request)
  const method = request.method.toUpperCase()
  const path = request.url.split('?')[0] ?? request.url
  const digest = sha256(JSON.stringify(request.body ?? null))
  const db = services.db
  const existing = db
    .prepare(
      `SELECT request_digest, status, response_json FROM studio_requests
       WHERE actor = ? AND method = ? AND path = ? AND key = ?`,
    )
    .get(ACTOR, method, path, key) as
    | { request_digest: string; status: number; response_json: string }
    | undefined
  if (existing) {
    if (existing.request_digest !== digest) {
      throw new ApiError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        '同一个 Idempotency-Key 不能用于不同的请求体。',
        'The same Idempotency-Key cannot be reused with a different payload.',
        { key },
      )
    }
    return reply
      .code(Number(existing.status))
      .type('application/json; charset=utf-8')
      .send(JSON.parse(existing.response_json) as unknown)
  }
  const data = await execute()
  const status = typeof statusCode === 'function' ? statusCode(data) : statusCode
  const envelope = ok(data)
  try {
    db.prepare(
      `INSERT INTO studio_requests(actor, method, path, key, request_digest, status, response_json, cid, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(ACTOR, method, path, key, digest, status, JSON.stringify(envelope), nowIso())
  } catch (error) {
    const raced = db
      .prepare(
        `SELECT request_digest, status, response_json FROM studio_requests
         WHERE actor = ? AND method = ? AND path = ? AND key = ?`,
      )
      .get(ACTOR, method, path, key) as
      | { request_digest: string; status: number; response_json: string }
      | undefined
    if (raced && raced.request_digest === digest) {
      return reply
        .code(Number(raced.status))
        .type('application/json; charset=utf-8')
        .send(JSON.parse(raced.response_json) as unknown)
    }
    throw error
  }
  return reply.code(status).type('application/json; charset=utf-8').send(envelope)
}

export function registerStudioRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const studio = services.studio

  app.get(`${prefix}/studio/capabilities`, async () => ok(studio.capabilities()))

  app.get(`${prefix}/studio/settings/session-permission`, async (request) => {
    if (request.relayAuth?.role === 'agent') {
      throw new ApiError(
        403,
        'FORBIDDEN' as ErrorCode,
        '受限的 Agent Token 不能读取或修改默认会话权限。',
        'A restricted agent token cannot read or change default session permissions.',
      )
    }
    return ok(studio.getDefaultSessionPermission())
  })

  app.patch(`${prefix}/studio/settings/session-permission`, async (request, reply) => {
    if (request.relayAuth?.role === 'agent') {
      throw new ApiError(
        403,
        'FORBIDDEN' as ErrorCode,
        '受限的 Agent Token 不能修改默认会话权限。',
        'A restricted agent token cannot change default session permissions.',
      )
    }
    return withStudioIdempotency(request, reply, services, 200, () => {
      const body = parseWith(sessionPermissionSchema, request.body)
      return studio.updateDefaultSessionPermission(body.mode)
    })
  })

  app.get(`${prefix}/studio/targets`, async (request) => {
    const query = parseWith(targetsQuerySchema, request.query)
    return ok(studio.listTargets(query))
  })

  app.post(`${prefix}/studio/conversations`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services, 201, () => {
      const body = parseWith(createConversationSchema, request.body)
      if (body.initialPermission && request.relayAuth?.role === 'agent') {
        throw new ApiError(
          403, 'FORBIDDEN' as ErrorCode,
          '受限的 Agent Token 不能指定新会话权限。',
          'A restricted agent token cannot override the initial session permission.',
        )
      }
      return studio.createConversation(body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/inputs`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services, 202, () => {
      const body = parseWith(submitInputSchema, request.body)
      return studio.submitInput(id, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/projects`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services, 200, () => {
      const body = parseWith(attachProjectsSchema, request.body)
      return studio.attachProjects(id, body)
    })
  })

  app.patch(`${prefix}/studio/conversations/:id/session-permission`, async (request, reply) => {
    if (request.relayAuth?.role === 'agent') {
      throw new ApiError(
        403,
        'FORBIDDEN' as ErrorCode,
        '受限的 Agent Token 不能修改会话权限。',
        'A restricted agent token cannot change session permissions.',
      )
    }
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services, 200, () => {
      const body = parseWith(sessionPermissionSchema, request.body)
      return studio.updateSessionPermission(id, body.mode)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/context/estimate`, async (request) => {
    const { id } = request.params as { id: string }
    const body = parseWith(contextEstimateSchema, request.body)
    return ok(studio.contextEstimate(id, body))
  })

  app.get(`${prefix}/studio/conversations/:id/receipts`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(receiptsQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(studio.getReceipt(id, query.clientId))
  })

  app.get(`${prefix}/studio/conversations/:id/items/:itemId`, async (request, reply) => {
    const { id, itemId } = request.params as { id: string; itemId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(studio.getItem(id, itemId))
  })

  app.post(`${prefix}/studio/conversations/:id/generations/:gid/stop`, async (request, reply) => {
    const { id, gid } = request.params as { id: string; gid: string }
    return withStudioIdempotency<{ generation: unknown; alreadyTerminal: boolean }>(
      request,
      reply,
      services,
      (data) => (data.alreadyTerminal ? 200 : 202),
      () => {
        const body = parseWith(stopGenerationSchema, request.body ?? {})
        return studio.stopGeneration(id, gid, body)
      },
    )
  })

  app.post(`${prefix}/studio/conversations/:id/generations/:gid/regenerate`, async (request, reply) => {
    const { id, gid } = request.params as { id: string; gid: string }
    return withStudioIdempotency(request, reply, services, 202, () => {
      const body = parseWith(regenerateSchema, request.body)
      return studio.regenerateGeneration(id, gid, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/generations/:gid/reconcile`, async (request, reply) => {
    const { id, gid } = request.params as { id: string; gid: string }
    return withStudioIdempotency(request, reply, services, 200, () => {
      const body = parseWith(reconcileSchema, request.body)
      return studio.reconcileGeneration(id, gid, body)
    })
  })
}
