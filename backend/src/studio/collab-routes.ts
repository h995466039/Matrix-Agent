import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayServices } from '../routes/types.js'
import { ApiError } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import { requireAgentControlContext, requireOperatorRole } from './agent-control-auth.js'
import { withStudioIdempotency } from './http.js'
import type { CollabActor } from './contracts.js'

const PolicyPatchSchema = z
  .object({
    maxParticipants: z.number().int().min(1).max(1000).optional(),
    maxActiveDispatches: z.number().int().min(1).max(100).optional(),
    allowWorkerCreateTasks: z.boolean().optional(),
    allowWorkerDispatch: z.boolean().optional(),
    allowWorkerWakeAgents: z.boolean().optional(),
    maxMessageBody: z.number().int().min(1).max(200000).optional(),
    maxMessageHops: z.number().int().min(0).max(1000).optional(),
    rateLimitPerMinute: z.number().int().min(1).max(100000).optional(),
    autoStartCoordinator: z.boolean().optional(),
    autoSettleOnIdle: z.boolean().optional(),
    allowCoordinatorResolveGates: z.boolean().optional(),
  })
  .strict()

const CoordinatorSchema = z
  .object({
    agentId: z.string().trim().min(1).max(200),
    mode: z.enum(['chat', 'terminal']).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.string().trim().min(1).max(100).optional(),
    worktreeMode: z.enum(['new', 'dedicated', 'reuse']).optional(),
    profileId: z.string().trim().min(1).max(200).optional(),
    projectId: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().max(20000).optional(),
  })
  .strict()

const CreateRunSchema = z
  .object({
    spaceId: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    goal: z.string().max(20000).optional(),
    policy: PolicyPatchSchema.optional(),
    coordinatorSessionId: z.string().trim().min(1).max(200).optional(),
    coordinator: CoordinatorSchema.optional().nullable(),
    startCoordinator: z.boolean().optional(),
    coordinatorRole: z.string().max(50).optional(),
  })
  .strict()

const UpdateRunSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    goal: z.string().max(20000).optional(),
    state: z.enum(['open', 'active', 'paused', 'completed', 'canceled']).optional(),
    policy: PolicyPatchSchema.optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict()

const ResetRunSchema = z
  .object({
    confirm: z.boolean(),
  })
  .strict()

const AddParticipantSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(200),
    role: z.enum(['coordinator', 'worker', 'observer']),
  })
  .strict()

const MessageTargetSchema = z.union([
  z.string().trim().min(1).max(200),
  z
    .object({
      kind: z.enum(['session', 'coordinator', 'broadcast']),
      sessionId: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
])

const MessageSendSchema = z
  .object({
    kind: z.enum(['ask', 'reply', 'handoff', 'escalate', 'info', 'result']).optional(),
    to: MessageTargetSchema,
    body: z.string().min(1).max(200000),
    taskId: z.string().trim().min(1).max(200).optional().nullable(),
    replyTo: z.string().trim().min(1).max(200).optional().nullable(),
    replyToMessageId: z.string().trim().min(1).max(200).optional().nullable(),
    refs: z.array(z.unknown()).max(50).optional(),
    clientId: z.string().trim().min(1).max(128).optional(),
    clientRequestId: z.string().trim().min(1).max(128).optional(),
    deliver: z.boolean().optional(),
    interrupt: z.boolean().optional(),
  })
  .strict()

const AgentMessageSendSchema = MessageSendSchema.extend({
  wait: z.union([z.boolean(), z.number()]).optional(),
}).strict()

const AgentReplySchema = z
  .object({
    body: z.string().min(1).max(200000),
    clientId: z.string().trim().min(1).max(128).optional(),
    clientRequestId: z.string().trim().min(1).max(128).optional(),
    taskId: z.string().trim().min(1).max(200).optional(),
    deliver: z.boolean().optional(),
    interrupt: z.boolean().optional(),
  })
  .strict()

const TaskCreateBaseSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    description: z.string().max(20000).optional(),
    parentTaskId: z.string().trim().min(1).max(200).optional().nullable(),
    priority: z.number().int().min(-1000000).max(1000000).optional(),
    labels: z.array(z.string().max(64)).max(50).optional(),
    assigneeSessionId: z.string().trim().min(1).max(200).optional().nullable(),
  })
  .strict()

const TaskCreateWithRunSchema = TaskCreateBaseSchema.extend({
  runId: z.string().trim().min(1).max(200),
}).strict()

const TaskUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(240).optional(),
    description: z.string().max(20000).optional(),
    state: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done', 'canceled']).optional(),
    priority: z.number().int().min(-1000000).max(1000000).optional(),
    labels: z.array(z.string().max(64)).max(50).optional(),
    assigneeSessionId: z.string().trim().min(1).max(200).optional().nullable(),
    parentTaskId: z.string().trim().min(1).max(200).optional().nullable(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict()

const DispatchSpawnSchema = z
  .object({
    agentId: z.string().trim().min(1).max(200),
    mode: z.enum(['chat', 'terminal']).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.string().trim().min(1).max(100).optional(),
    profileId: z.string().trim().min(1).max(200).optional(),
    projectId: z.string().trim().min(1).max(200).optional(),
    worktreeMode: z.enum(['dedicated', 'new', 'reuse']).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const DispatchCreateSchema = z
  .object({
    recommendationId: z.string().trim().min(1).max(128).optional(),
    taskId: z.string().trim().min(1).max(200).optional().nullable(),
    mode: z.enum(['session', 'spawn']).optional(),
    recipientSessionId: z.string().trim().min(1).max(200).optional(),
    spawn: DispatchSpawnSchema.optional(),
    prompt: z.string().max(16000).optional(),
    autoSettle: z.boolean().optional(),
  })
  .strict()

const DispatchActionSchema = z
  .object({
    action: z.enum(['stop', 'abandon', 'release', 'keep_open', 'retry']),
    fenceEpoch: z.number().int().min(0).optional(),
  })
  .strict()

const GateCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    description: z.string().max(10000).optional(),
    taskId: z.string().trim().min(1).max(200).optional().nullable(),
    options: z.array(z.unknown()).max(50).optional(),
  })
  .strict()

const GateResolveSchema = z
  .object({
    resolution: z.string().trim().min(1).max(4000),
    note: z.string().max(4000).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict()

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function queryNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function queryBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

function resolveControlActor(
  services: RelayServices,
  request: FastifyRequest,
): { sessionId: string; runId: string; actor: CollabActor; session: Record<string, any> } {
  const ctx = requireAgentControlContext(request, services.db)
  const resolved = services.studioCollab.resolveSessionContext(ctx.sessionId, ctx.runId ?? undefined)
  const actor: CollabActor = {
    kind: 'session',
    sessionId: ctx.sessionId,
    role: resolved.role,
    scopes: ctx.scopes,
  }
  return { sessionId: ctx.sessionId, runId: resolved.runId, actor, session: ctx.session }
}

/** Routes for /studio/collab/* operator and /studio/agent-control/collab/* endpoints. */
export function registerStudioCollabRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const base = `${prefix}/studio/collab`
  const agentBase = `${prefix}/studio/agent-control/collab`
  const collab = services.studioCollab

  // -------------------------------------------------------------------------
  // Operator API: runs
  // -------------------------------------------------------------------------

  app.get(`${base}/runs`, async (request, reply) => {
    requireOperatorRole(request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listRuns({
      ...(queryString(q.spaceId) ? { spaceId: queryString(q.spaceId) } : {}),
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
      ...(queryString(q.cursor) ? { cursor: queryString(q.cursor) } : {}),
      ...(queryNumber(q.limit) !== undefined ? { limit: queryNumber(q.limit) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${base}/runs`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(CreateRunSchema, request.body ?? {})
      return collab.createRun(body, { kind: 'operator' })
    })
  })

  app.get(`${base}/runs/:runId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(collab.getRun(params.runId))
  })

  const assistancePath = `${base}/runs/:runId/system-one`
  app.get(assistancePath, async (request, reply) => {
    requireOperatorRole(request)
    const { runId } = request.params as { runId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(services.systemOne.collab.preview(runId))
  })
  const taskRequest = z.object({ taskId: z.string().trim().min(1).max(200) }).strict()
  for (const stage of ['match', 'review'] as const) {
    app.post(assistancePath + '/' + stage, async (request, reply) => {
      requireOperatorRole(request)
      reply.header('Cache-Control', 'no-store')
      const { runId } = request.params as { runId: string }
      return withStudioIdempotency(request, reply, services.db, 200, () => {
        const { taskId } = parseWith(taskRequest, request.body)
        return services.systemOne.collab.request(runId, taskId, stage)
      })
    })
  }

  app.patch(`${base}/runs/:runId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(UpdateRunSchema, request.body ?? {})
      return collab.updateRun(params.runId, body, { kind: 'operator' })
    })
  })

  app.post(`${base}/runs/:runId/reset`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(ResetRunSchema, request.body ?? {})
      return collab.resetRun(params.runId, body, { kind: 'operator' })
    })
  })

  app.post(`${base}/runs/:runId/participants`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(AddParticipantSchema, request.body ?? {})
      return collab.addParticipant(params.runId, body, { kind: 'operator' })
    })
  })

  app.delete(`${base}/runs/:runId/participants/:sessionId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string; sessionId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      return collab.removeParticipant(params.runId, params.sessionId, { kind: 'operator' })
    })
  })

  // -------------------------------------------------------------------------
  // Operator API: messages
  // -------------------------------------------------------------------------

  app.get(`${base}/runs/:runId/messages`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listMessages(params.runId, {
      ...(queryString(q.after) ? { after: queryString(q.after) } : {}),
      ...(queryString(q.to) ? { to: queryString(q.to) } : {}),
      ...(queryString(q.kind) ? { kind: queryString(q.kind) } : {}),
      ...(queryNumber(q.limit) !== undefined ? { limit: queryNumber(q.limit) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${base}/runs/:runId/messages`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(MessageSendSchema, request.body ?? {})
      return collab.sendMessage(params.runId, body, { kind: 'operator' })
    })
  })

  // -------------------------------------------------------------------------
  // Operator API: tasks
  // -------------------------------------------------------------------------

  app.post(`${base}/tasks`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(TaskCreateWithRunSchema, request.body ?? {})
      const { runId, ...taskInput } = body
      return collab.createTask(runId, taskInput, { kind: 'operator' })
    })
  })

  app.get(`${base}/tasks/:taskId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { taskId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(collab.getTask(params.taskId))
  })

  app.patch(`${base}/tasks/:taskId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { taskId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(TaskUpdateSchema, request.body ?? {})
      return collab.updateTask(params.taskId, body, { kind: 'operator' })
    })
  })

  app.delete(`${base}/tasks/:taskId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { taskId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {}
      const force = body.force === true || queryBool(q.force)
      return collab.deleteTask(params.taskId, { force }, { kind: 'operator' })
    })
  })

  app.post(`${base}/runs/:runId/tasks`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(TaskCreateBaseSchema, request.body ?? {})
      return collab.createTask(params.runId, body, { kind: 'operator' })
    })
  })

  app.get(`${base}/runs/:runId/tasks`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listTasks(params.runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
      ...(queryString(q.assignee) ? { assignee: queryString(q.assignee) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  // -------------------------------------------------------------------------
  // Operator API: dispatches / workers
  // -------------------------------------------------------------------------

  app.get(`${base}/runs/:runId/dispatches`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listDispatches(params.runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
      ...(queryString(q.taskId) ? { taskId: queryString(q.taskId) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${base}/runs/:runId/dispatches`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(DispatchCreateSchema, request.body ?? {})
      return collab.createDispatch(params.runId, body, { kind: 'operator' })
    })
  })

  app.get(`${base}/dispatches/:dispatchId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { dispatchId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(collab.getDispatch(params.dispatchId))
  })

  app.post(`${base}/dispatches/:dispatchId/actions`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { dispatchId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(DispatchActionSchema, request.body ?? {})
      return collab.dispatchAction(params.dispatchId, body, { kind: 'operator' })
    })
  })

  app.get(`${base}/workers`, async (request, reply) => {
    requireOperatorRole(request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listWorkers({
      ...(queryString(q.runId) ? { runId: queryString(q.runId) } : {}),
      ...(queryString(q.spaceId) ? { spaceId: queryString(q.spaceId) } : {}),
      ...(queryString(q.sessionId) ? { sessionId: queryString(q.sessionId) } : {}),
      ...(queryString(q.role) ? { role: queryString(q.role) } : {}),
      ...(q.includeLeft !== undefined ? { includeLeft: queryBool(q.includeLeft) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${base}/workers/:sessionId/read`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { sessionId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.readWorker(
      params.sessionId,
      {
        ...(queryString(q.after) ? { after: queryString(q.after) } : {}),
        ...(queryNumber(q.limit) !== undefined ? { limit: queryNumber(q.limit) } : {}),
        ...(queryString(q.runId) ? { runId: queryString(q.runId) } : {}),
      },
      { kind: 'operator' },
    )
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${base}/workers/:sessionId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { sessionId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.getWorker(params.sessionId, {
      ...(queryString(q.runId) ? { runId: queryString(q.runId) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  // -------------------------------------------------------------------------
  // Operator API: gates
  // -------------------------------------------------------------------------

  app.get(`${base}/runs/:runId/gates`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listGates(params.runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${base}/runs/:runId/gates`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { runId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(GateCreateSchema, request.body ?? {})
      return collab.createGate(params.runId, body, { kind: 'operator' })
    })
  })

  app.get(`${base}/gates/:gateId`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { gateId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(collab.getGate(params.gateId))
  })

  app.post(`${base}/gates/:gateId/resolve`, async (request, reply) => {
    requireOperatorRole(request)
    const params = request.params as { gateId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(GateResolveSchema, request.body ?? {})
      return collab.resolveGate(params.gateId, body, { kind: 'operator' })
    })
  })

  // -------------------------------------------------------------------------
  // Agent-control API (session control token only)
  // -------------------------------------------------------------------------

  app.get(`${agentBase}/inbox`, async (request, reply) => {
    const { sessionId, runId } = resolveControlActor(services, request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const after = queryString(q.after)
    const unread = queryBool(q.unread)
    const limit = queryNumber(q.limit)
    const waitRaw = queryNumber(q.wait)
    const waitSec = waitRaw === undefined ? 0 : Math.max(0, Math.min(25, waitRaw))
    const controller = new AbortController()
    const abort = () => controller.abort()
    request.raw.once('aborted', abort)
    const socket = request.raw.socket
    socket?.once('close', abort)
    try {
      const snapshot = await collab.waitForInbox(
        sessionId,
        {
          runId,
          ...(after !== undefined ? { after } : {}),
          ...(unread ? { unread: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        waitSec,
        controller.signal,
      )
      reply.header('Cache-Control', 'no-store')
      return ok(snapshot)
    } finally {
      request.raw.removeListener('aborted', abort)
      socket?.removeListener('close', abort)
    }
  })

  app.post(`${agentBase}/messages`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(AgentMessageSendSchema, request.body ?? {})
      const { wait: waitRaw, ...sendInput } = body as Record<string, unknown>
      const result = await collab.sendMessage(runId, sendInput, actor)
      const waitRequested = waitRaw === true || (typeof waitRaw === 'number' && waitRaw > 0)
      if (!waitRequested) return result
      const delivery = result?.delivery as Record<string, unknown> | undefined
      const targetSessionIds: string[] = []
      if (delivery && typeof delivery.targetSessionId === 'string' && delivery.targetSessionId) {
        const deliveryState = String(delivery.state ?? '')
        const sessionState = String(delivery.sessionState ?? '')
        if (deliveryState === 'delivered' || deliveryState === 'queued' && sessionState === 'running') {
          targetSessionIds.push(delivery.targetSessionId)
        }
      }
      if (delivery && Array.isArray(delivery.targets)) {
        for (const target of delivery.targets as Array<Record<string, unknown>>) {
          if (typeof target.sessionId !== 'string' || !target.sessionId) continue
          const state = String(target.state ?? '')
          const sessionState = String(target.sessionState ?? '')
          if (state === 'delivered' || (state === 'queued' && sessionState === 'running')) {
            targetSessionIds.push(target.sessionId)
          }
        }
      }
      if (targetSessionIds.length === 0) {
        return { ...result, wait: { waited: false, timedOut: false, aborted: false, sessions: [], reason: 'no_active_target' } }
      }
      const timeoutSec =
        typeof waitRaw === 'number' && Number.isFinite(waitRaw)
          ? Math.max(1, Math.min(60, waitRaw))
          : 30
      const controller = new AbortController()
      const abort = () => controller.abort()
      request.raw.once('aborted', abort)
      request.raw.socket?.once('close', abort)
      try {
        const wait = await collab.waitForSessionsIdle(targetSessionIds, timeoutSec * 1000, controller.signal)
        return { ...result, wait }
      } finally {
        request.raw.removeListener('aborted', abort)
        request.raw.socket?.removeListener('close', abort)
      }
    })
  })

  app.post(`${agentBase}/messages/:msgId/reply`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { msgId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(AgentReplySchema, request.body ?? {})
      return collab.replyToMessage(runId, params.msgId, body, actor)
    })
  })

  app.get(`${agentBase}/tasks`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listTasks(runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
      ...(queryString(q.assignee) ? { assignee: queryString(q.assignee) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${agentBase}/tasks`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(TaskCreateBaseSchema, request.body ?? {})
      return collab.createTask(runId, body, actor)
    })
  })

  app.patch(`${agentBase}/tasks/:taskId`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { taskId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const existing = collab.getTask(params.taskId)
      if (existing.task.runId !== runId) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该任务不属于当前会话令牌绑定的 Run。',
          'The task does not belong to the run bound to this session token.',
          { taskId: params.taskId, runId },
        )
      }
      const body = parseWith(TaskUpdateSchema, request.body ?? {})
      return collab.updateTask(params.taskId, body, actor)
    })
  })

  app.get(`${agentBase}/tasks/:taskId`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const params = request.params as { taskId: string }
    const result = collab.getTask(params.taskId)
    if (result.task.runId !== runId) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '该任务不属于当前会话令牌绑定的 Run。',
        'The task does not belong to the run bound to this session token.',
        { taskId: params.taskId, runId },
      )
    }
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${agentBase}/dispatches`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(DispatchCreateSchema, request.body ?? {})
      return collab.createDispatch(runId, body, actor)
    })
  })

  app.get(`${agentBase}/dispatches`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listDispatches(runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
      ...(queryString(q.limit) ? { limit: queryNumber(q.limit) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${agentBase}/dispatches/:dispatchId`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const params = request.params as { dispatchId: string }
    const result = collab.getDispatch(params.dispatchId)
    if (result.dispatch.runId !== runId) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '该派发不属于当前会话令牌绑定的 Run。',
        'The dispatch does not belong to the run bound to this session token.',
        { dispatchId: params.dispatchId, runId },
      )
    }
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${agentBase}/dispatches/:dispatchId/actions`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { dispatchId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const existing = collab.getDispatch(params.dispatchId)
      if (existing.dispatch.runId !== runId) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该派发不属于当前会话令牌绑定的 Run。',
          'The dispatch does not belong to the run bound to this session token.',
          { dispatchId: params.dispatchId, runId },
        )
      }
      const body = parseWith(DispatchActionSchema, request.body ?? {})
      return collab.dispatchAction(params.dispatchId, body, actor)
    })
  })

  app.get(`${agentBase}/workers`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const result = collab.listWorkers({ runId })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${agentBase}/workers/:sessionId`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { sessionId: string }
    if (actor.role === 'worker' && actor.sessionId !== params.sessionId) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        'Worker 只能查看自己的会话。',
        'Workers may only inspect their own session.',
        { sessionId: params.sessionId },
      )
    }
    const result = collab.getWorker(params.sessionId, { runId })
    if (result.worker.runId !== runId) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '该 Worker 不属于当前会话令牌绑定的 Run。',
        'The worker does not belong to the run bound to this session token.',
        { sessionId: params.sessionId, runId },
      )
    }
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${agentBase}/workers/:sessionId/read`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { sessionId: string }
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.readWorker(
      params.sessionId,
      {
        runId,
        ...(queryNumber(q.after) !== undefined ? { after: queryNumber(q.after) } : {}),
        ...(queryNumber(q.limit) !== undefined ? { limit: queryNumber(q.limit) } : {}),
      },
      actor,
    )
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.get(`${agentBase}/gates`, async (request, reply) => {
    const { runId } = resolveControlActor(services, request)
    const q = (request.query ?? {}) as Record<string, unknown>
    const result = collab.listGates(runId, {
      ...(queryString(q.state) ? { state: queryString(q.state) } : {}),
    })
    reply.header('Cache-Control', 'no-store')
    return ok(result)
  })

  app.post(`${agentBase}/gates`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(GateCreateSchema, request.body ?? {})
      return collab.createGate(runId, body, actor)
    })
  })

  app.post(`${agentBase}/gates/:gateId/resolve`, async (request, reply) => {
    const { runId, actor } = resolveControlActor(services, request)
    const params = request.params as { gateId: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const existing = collab.getGate(params.gateId)
      if (existing.gate.runId !== runId) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该决策门不属于当前会话令牌绑定的 Run。',
          'The gate does not belong to the run bound to this session token.',
          { gateId: params.gateId, runId },
        )
      }
      const body = parseWith(GateResolveSchema, request.body ?? {})
      return collab.resolveGate(params.gateId, body, actor)
    })
  })
}
