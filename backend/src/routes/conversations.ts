import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, okCompressed, parseWith, withIdempotency } from './helpers.js'
import type { RelayServices } from './types.js'
import { ApiError } from '../errors.js'
import type { ConversationRecipient, ContextRef, RequestedAction, RequestedTiming } from '../types.js'

const recipientSchema = z.union([
  z.object({ mode: z.literal('auto') }).strict(),
  z.object({ mode: z.literal('coordinator') }).strict(),
  z.object({ mode: z.literal('member'), memberId: z.string().trim().min(1).max(128) }).strict(),
])

const contextRefSchema = z
  .object({
    kind: z.enum(['project', 'file', 'diff-line', 'record', 'attachment', 'conversation']),
    projectId: z.string().trim().max(128).optional(),
    path: z.string().trim().max(2048).optional(),
    commit: z.string().trim().max(128).optional(),
    baseCommit: z.string().trim().max(128).optional(),
    patchHash: z.string().trim().max(128).optional(),
    startLine: z.coerce.number().int().positive().optional(),
    endLine: z.coerce.number().int().positive().optional(),
    seq: z.coerce.number().int().nonnegative().optional(),
    attachmentId: z.string().trim().max(128).optional(),
    conversationId: z.string().trim().max(128).optional(),
    nodeId: z.string().trim().max(128).optional(),
    stepId: z.string().trim().max(128).optional(),
    attemptId: z.string().trim().max(128).optional(),
    contractId: z.string().trim().max(128).optional(),
    contractRevision: z.coerce.number().int().nonnegative().optional(),
    stale: z.boolean().optional(),
    label: z.string().trim().max(256).optional(),
  })
  .strict()

const requestedActionSchema = z.enum(['ask', 'investigate', 'plan', 'modify', 'message'])
const requestedTimingSchema = z.enum(['auto', 'steer', 'after_turn'])
const idListSchema = z.array(z.string().trim().min(1).max(128)).max(100)

const firstInputSchema = z.object({
  clientId: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(40_000),
  recipient: recipientSchema.optional(),
  requestedAction: requestedActionSchema.optional(),
  timing: requestedTimingSchema.optional(),
  targetAttemptId: z.string().trim().min(1).max(128).optional(),
  contextRefs: z.array(contextRefSchema).max(50).optional(),
  attachmentIds: idListSchema.optional(),
  expectedRevision: z.record(z.unknown()).optional(),
  author: z.string().trim().max(120).optional(),
})

const createConversationSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  projectIds: z.array(z.string().trim().min(1).max(128)).min(1).max(20).optional(),
  title: z.string().trim().max(200).optional(),
  input: firstInputSchema.optional(),
}).refine((value) => !!(value.projectId || value.projectIds?.length), {
  message: 'projectId or projectIds is required',
})

const patchConversationSchema = z.object({
  title: z.string().trim().min(1).max(200),
  revision: z.coerce.number().int().nonnegative(),
})

const inputCreateSchema = z.object({
  clientId: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(40_000),
  recipient: recipientSchema.optional(),
  requestedAction: requestedActionSchema.optional(),
  timing: requestedTimingSchema.optional(),
  targetAttemptId: z.string().trim().min(1).max(128).optional(),
  contextRefs: z.array(contextRefSchema).max(50).optional(),
  attachmentIds: idListSchema.optional(),
  expectedRevision: z.record(z.unknown()).optional(),
  author: z.string().trim().max(120).optional(),
})

const inputPatchSchema = z.object({
  revision: z.coerce.number().int().nonnegative(),
  body: z.string().trim().min(1).max(40_000).optional(),
  recipient: recipientSchema.optional(),
  requestedAction: requestedActionSchema.optional(),
  timing: requestedTimingSchema.optional(),
  targetAttemptId: z.string().trim().min(1).max(128).optional(),
  contextRefs: z.array(contextRefSchema).max(50).optional(),
  attachmentIds: idListSchema.optional(),
})

const inputDeleteSchema = z.object({
  revision: z.coerce.number().int().nonnegative(),
})

const inputReconcileSchema = z.object({
  revision: z.coerce.number().int().nonnegative(),
  outcome: z.enum(['applied', 'rejected', 'canceled']),
  note: z.string().trim().max(4000).optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
})

const stopCurrentRunSchema = z.object({
  action: z.literal('stop_current_run'),
  attemptIds: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
  expectedConversationRevision: z.coerce.number().int().nonnegative(),
  reason: z.string().trim().max(2000).optional(),
})

const pauseDispatchSchema = z.object({
  action: z.literal('pause_dispatch'),
  expectedConversationRevision: z.coerce.number().int().nonnegative().optional(),
  reason: z.string().trim().max(2000).optional(),
})

const resumeDispatchSchema = z.object({
  action: z.literal('resume_dispatch'),
  holdId: z.string().trim().min(1).max(128),
  expectedConversationRevision: z.coerce.number().int().nonnegative().optional(),
  reason: z.string().trim().max(2000).optional(),
})

const cancelSchema = z.object({
  action: z.literal('cancel'),
  confirm: z.literal(true),
  expectedConversationRevision: z.coerce.number().int().nonnegative(),
  reason: z.string().trim().max(2000).optional(),
})

const includeProjectSchema = z.object({
  action: z.literal('include_project'),
  projectId: z.string().trim().min(1).max(128),
  purpose: z.string().trim().min(1).max(2000),
  expectedConversationRevision: z.coerce.number().int().nonnegative(),
})

const reconcileRecoverySchema = z.object({
  action: z.literal('reconcile_recovery'),
  attemptId: z.string().trim().min(1).max(128),
  expectedRecoveryRevision: z.coerce.number().int().nonnegative(),
  finding: z.enum(['no_side_effect', 'changes_preserved', 'cleanup_required']),
  note: z.string().trim().max(4000).optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
})

const authorizePlanSchema = z.object({
  action: z.literal('authorize'),
  digest: z.string().trim().min(16).max(128),
  planId: z.string().trim().min(1).max(128).optional(),
  planVersion: z.coerce.number().int().positive().optional(),
  expectedConversationRevision: z.coerce.number().int().nonnegative().optional(),
})

const expectedConversationRevisionSchema = z.coerce.number().int().nonnegative().optional()

const decideSchema = z.object({
  action: z.literal('decide'),
  kind: z.enum(['case', 'message', 'decision', 'approval']),
  targetId: z.string().trim().min(1).max(128),
  decision: z.string().trim().max(200).optional(),
  resolution: z.string().trim().min(1).max(4000),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const takeoverSchema = z.object({
  action: z.literal('takeover'),
  projectId: z.string().trim().min(1).max(128),
  expectedImpactRevision: z.string().trim().min(1).max(256),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const handbackSchema = z.object({
  action: z.literal('handback'),
  projectId: z.string().trim().min(1).max(128),
  token: z.string().trim().min(1).max(256),
  expectedImpactRevision: z.string().trim().min(1).max(256),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const projectNoteSchema = z.object({
  action: z.literal('project_note'),
  projectId: z.string().trim().min(1).max(128),
  token: z.string().trim().min(1).max(256),
  body: z.string().trim().min(1).max(2000),
}).strict()

const retryJobSchema = z.object({
  action: z.literal('retry_job'),
  jobId: z.string().trim().min(1).max(256),
  kind: z.enum(['coordinator_job', 'run_finalization_job', 'v5_coordinator_job']),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const runJointTestSchema = z.object({
  action: z.literal('run_joint_test'),
  deliveryRevisionId: z.string().trim().min(1).max(128),
  digest: z.string().trim().min(16).max(128),
  previousAttemptId: z.string().trim().min(1).max(128).optional(),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const acceptDeliverySchema = z.object({
  action: z.literal('accept_delivery'),
  deliveryRevisionId: z.string().trim().min(1).max(128),
  digest: z.string().trim().min(16).max(128),
  actionId: z.string().trim().min(1).max(128),
  reportSeq: z.coerce.number().int().nonnegative(),
  expectedConversationRevision: expectedConversationRevisionSchema,
  reason: z.string().trim().max(2000).optional(),
}).strict()

const reworkSchema = z.object({
  action: z.literal('rework'),
  deliveryRevisionId: z.string().trim().min(1).max(128),
  digest: z.string().trim().min(16).max(128),
  stepId: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(1).max(2000),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const continueRevisionSchema = z.object({
  action: z.literal('continue_revision'),
  deliveryRevisionId: z.string().trim().min(1).max(128),
  digest: z.string().trim().min(16).max(128),
  reason: z.string().trim().min(1).max(4000),
  expectedConversationRevision: expectedConversationRevisionSchema,
}).strict()

const actionSchema = z.union([
  stopCurrentRunSchema,
  pauseDispatchSchema,
  resumeDispatchSchema,
  cancelSchema,
  includeProjectSchema,
  reconcileRecoverySchema,
  authorizePlanSchema,
  decideSchema,
  takeoverSchema,
  handbackSchema,
  projectNoteSchema,
  retryJobSchema,
  runJointTestSchema,
  acceptDeliverySchema,
  reworkSchema,
  continueRevisionSchema,
])

const listQuerySchema = z.object({
  projectId: z.string().trim().max(128).optional(),
  state: z.enum(['active', 'paused', 'archived', 'canceled']).optional(),
  q: z.string().trim().max(200).optional(),
  cursor: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const itemsQuerySchema = z
  .object({
    before: z.coerce.number().int().nonnegative().optional(),
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .refine((value) => value.before === undefined || value.after === undefined, 'Use before or after, not both.')

const collaborationQuerySchema = z.object({
  at: z.coerce.number().int().positive().optional(),
}).strict()

const harnessQuerySchema = z.object({
  force: z.union([z.literal('1'), z.literal('true'), z.literal('0'), z.literal('false')]).optional(),
})

export function registerConversationRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const service = services.conversations

  app.get(`${prefix}/conversations`, async (request) => {
    const query = parseWith(listQuerySchema, request.query)
    return ok(services.studio.decorateList(service.listConversations(query)))
  })

  app.post(`${prefix}/conversations`, async (request, reply) => {
    const rawKey = request.headers['idempotency-key']
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey
    if (!key || !key.trim()) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '创建会话必须携带 Idempotency-Key 请求头。',
        'Creating a conversation requires an Idempotency-Key header.',
      )
    }
    const body = parseWith(createConversationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () =>
      service.createConversation({
        ...(body.projectId ? { projectId: body.projectId } : {}),
        ...(body.projectIds ? { projectIds: body.projectIds } : {}),
        ...(body.title ? { title: body.title } : {}),
        ...(body.input
          ? {
              input: {
                clientId: body.input.clientId,
                body: body.input.body,
                ...(body.input.recipient ? { recipient: body.input.recipient as ConversationRecipient } : {}),
                ...(body.input.requestedAction
                  ? { requestedAction: body.input.requestedAction as RequestedAction }
                  : {}),
                ...(body.input.timing ? { timing: body.input.timing as RequestedTiming } : {}),
                ...(body.input.targetAttemptId ? { targetAttemptId: body.input.targetAttemptId } : {}),
                ...(body.input.contextRefs
                  ? { contextRefs: body.input.contextRefs as ContextRef[] }
                  : {}),
                ...(body.input.attachmentIds ? { attachmentIds: body.input.attachmentIds } : {}),
                ...(body.input.expectedRevision ? { expectedRevision: body.input.expectedRevision } : {}),
                ...(body.input.author ? { author: body.input.author } : {}),
              },
            }
          : {}),
      }),
    )
  })

  app.post(`${prefix}/legacy-missions/:missionId/claim`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const rawKey = request.headers['idempotency-key']
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey
    if (!key || !key.trim()) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '接手旧任务必须携带 Idempotency-Key 请求头。',
        'Claiming a legacy mission requires an Idempotency-Key header.',
      )
    }
    const body = parseWith(z.object({ expectedUpdatedAt: z.string().trim().min(1).max(128) }).strict(), request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.claimLegacyMission(missionId, body),
    )
  })

  app.patch(`${prefix}/conversations/:conversationId`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    const body = parseWith(patchConversationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.renameConversation(conversationId, body),
    )
  })

  app.get(`${prefix}/conversations/:conversationId`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    reply.header('Cache-Control', 'no-store')
    return okCompressed(
      request,
      reply,
      services.studio.decorateProjection(service.getConversation(conversationId)),
    )
  })

  app.get(`${prefix}/conversations/:conversationId/collaboration`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    const query = parseWith(collaborationQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    const result = service.getConversationCollaboration(conversationId, query.at)
    if (result.mode === 'live') {
      result.projection = services.studio.decorateProjection(result.projection)
    }
    return ok(result)
  })

  app.get(`${prefix}/conversations/:conversationId/items`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    const query = parseWith(itemsQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(service.listItems(conversationId, query))
  })

  app.post(`${prefix}/conversations/:conversationId/inputs`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    const body = parseWith(inputCreateSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 202, () =>
      service.submitInput(conversationId, {
        clientId: body.clientId,
        body: body.body,
        ...(body.recipient ? { recipient: body.recipient as ConversationRecipient } : {}),
        ...(body.requestedAction ? { requestedAction: body.requestedAction as RequestedAction } : {}),
        ...(body.timing ? { timing: body.timing as RequestedTiming } : {}),
        ...(body.targetAttemptId ? { targetAttemptId: body.targetAttemptId } : {}),
        ...(body.contextRefs ? { contextRefs: body.contextRefs as ContextRef[] } : {}),
        ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
        ...(body.expectedRevision ? { expectedRevision: body.expectedRevision } : {}),
        ...(body.author ? { author: body.author } : {}),
      }),
    )
  })

  app.patch(`${prefix}/inputs/:inputId`, async (request, reply) => {
    const { inputId } = request.params as { inputId: string }
    services.studio.checkLegacyInputPatch(
      inputId,
      request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {},
    )
    const body = parseWith(inputPatchSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.patchInput(inputId, {
        revision: body.revision,
        ...(body.body !== undefined ? { body: body.body } : {}),
        ...(body.recipient ? { recipient: body.recipient as ConversationRecipient } : {}),
        ...(body.requestedAction ? { requestedAction: body.requestedAction as RequestedAction } : {}),
        ...(body.timing ? { timing: body.timing as RequestedTiming } : {}),
        ...(body.targetAttemptId ? { targetAttemptId: body.targetAttemptId } : {}),
        ...(body.contextRefs ? { contextRefs: body.contextRefs as ContextRef[] } : {}),
        ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
      }),
    )
  })

  app.delete(`${prefix}/inputs/:inputId`, async (request, reply) => {
    const { inputId } = request.params as { inputId: string }
    const body = parseWith(inputDeleteSchema, request.body ?? request.query)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.deleteInput(inputId, body),
    )
  })

  app.post(`${prefix}/inputs/:inputId/reconcile`, async (request, reply) => {
    const { inputId } = request.params as { inputId: string }
    const body = parseWith(inputReconcileSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.reconcileInput(inputId, body),
    )
  })

  app.post(`${prefix}/conversations/:conversationId/actions`, async (request, reply) => {
    const { conversationId } = request.params as { conversationId: string }
    const body = parseWith(actionSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      service.performAction(conversationId, body as Record<string, unknown> & { action: string }),
    )
  })

  app.get(`${prefix}/harnesses`, async (request) => {
    const query = parseWith(harnessQuerySchema, request.query)
    const force = query.force === '1' || query.force === 'true'
    const items = await service.getHarnesses(force)
    return ok({ items })
  })
}
