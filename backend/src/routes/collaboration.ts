import type { FastifyInstance } from 'fastify'
import { clampInt } from '../util.js'
import { directionPreviewSchema, dispatchControlSchema } from '../collaboration/dispatch-control.js'
import { ok, okCompressed, parseWith, withIdempotency } from './helpers.js'
import { updateThreadSchema, createEdgeSchema, createRelationSchema, createMemorySchema, patchMemorySchema, createTurnSchema, sendMessageSchema, askThreadSchema, executeMissionActionSchema, decideInboxSchema, replyMessageSchema, createEscalationSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerCollaborationRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  // -------------------------------------------------------------------------
  // Collaboration core
  // -------------------------------------------------------------------------

  app.get(`${prefix}/missions/:missionId/collaboration`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const query = request.query as { view?: string } | undefined
    return okCompressed(
      request,
      reply,
      services.collaboration.getSnapshot(missionId, {
        summary: query?.view === 'summary',
      }),
    )
  })



  app.post(`${prefix}/missions/:missionId/control/preview`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok(services.collaboration.previewDirection(missionId, parseWith(directionPreviewSchema, request.body)))
  })

  app.post(`${prefix}/missions/:missionId/control`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const input = parseWith(dispatchControlSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.collaboration.controlMission(missionId, input))
  })

  app.post(
    `${prefix}/missions/:missionId/actions/:actionId`,
    async (request, reply) => {
      const { missionId, actionId } = request.params as {
        missionId: string
        actionId: string
      }
      const body = parseWith(executeMissionActionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, () =>
        services.collaboration.executeMissionAction(missionId, actionId, body),
      )
    },
  )



  app.patch(`${prefix}/missions/:missionId/threads/:threadId`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(updateThreadSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.updateThread(missionId, threadId, body),
    }))
  })



  app.post(`${prefix}/missions/:missionId/threads/:threadId/complete`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.completeThread(missionId, threadId),
    }))
  })



  app.post(`${prefix}/missions/:missionId/threads/:threadId/reopen`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.reopenThread(missionId, threadId),
    }))
  })



  app.post(`${prefix}/missions/:missionId/threads/:threadId/turns`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(createTurnSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      run: await services.collaboration.createTurn(missionId, threadId, body),
    }))
  })



  app.post(`${prefix}/missions/:missionId/threads/:threadId/ask`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(askThreadSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      run: await services.collaboration.askThread(missionId, threadId, body.question),
    }))
  })



  app.post(`${prefix}/missions/:missionId/launch`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      runs: await services.collaboration.launchMission(missionId),
    }))
  })



  app.post(`${prefix}/missions/:missionId/edges`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createEdgeSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      edge: services.collaboration.createEdge(missionId, body.fromThreadId, body.toThreadId),
    }))
  })



  app.delete(`${prefix}/missions/:missionId/edges/:edgeId`, async (request, reply) => {
    const { missionId, edgeId } = request.params as { missionId: string; edgeId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteEdge(missionId, edgeId)
      return { removed: true }
    })
  })



  app.post(`${prefix}/missions/:missionId/relations`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createRelationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      relation: services.collaboration.createRelation(missionId, {
        ...body,
        source: 'human',
      }),
    }))
  })



  app.delete(`${prefix}/missions/:missionId/relations/:relationId`, async (request, reply) => {
    const { missionId, relationId } = request.params as {
      missionId: string
      relationId: string
    }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteRelation(missionId, relationId)
      return { removed: true }
    })
  })



  app.get(`${prefix}/missions/:missionId/memory`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ items: services.collaboration.listMemory(missionId) })
  })



  app.post(`${prefix}/missions/:missionId/memory`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createMemorySchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      memory: services.collaboration.createMemory(missionId, {
        ...body,
        source: body.source ?? 'human',
      }),
    }))
  })



  app.patch(`${prefix}/missions/:missionId/memory/:memoryId`, async (request, reply) => {
    const { missionId, memoryId } = request.params as {
      missionId: string
      memoryId: string
    }
    const body = parseWith(patchMemorySchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      memory: services.collaboration.updateMemory(missionId, memoryId, body),
    }))
  })



  app.delete(`${prefix}/missions/:missionId/memory/:memoryId`, async (request, reply) => {
    const { missionId, memoryId } = request.params as {
      missionId: string
      memoryId: string
    }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteMemory(missionId, memoryId)
      return { removed: true }
    })
  })



  app.get(`${prefix}/missions/:missionId/messages`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    const query = request.query as { after?: string; before?: string; limit?: string }
    return ok({
      items: services.collaboration.listMessages(
        missionId,
        clampInt(query.after, 0, 0, Number.MAX_SAFE_INTEGER),
        clampInt(query.limit, 200, 1, 500),
        query.before === undefined ? undefined : clampInt(query.before, 0, 0, Number.MAX_SAFE_INTEGER),
      ),
    })
  })



  app.post(`${prefix}/missions/:missionId/messages`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(sendMessageSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      message: services.collaboration.sendHumanMessage(missionId, body),
    }))
  })



  app.post(`${prefix}/messages/:messageId/reply`, async (request, reply) => {
    const { messageId } = request.params as { messageId: string }
    const body = parseWith(replyMessageSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      message: services.collaboration.replyToMessage(messageId, body.body),
    }))
  })



  app.post(`${prefix}/missions/:missionId/escalations`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createEscalationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      escalation: services.collaboration.createHumanEscalation(
        missionId,
        body.threadId,
        body.body,
      ),
    }))
  })



  app.get(`${prefix}/inbox`, async (request) => {
    const query = request.query as { state?: string }
    const state = query.state === 'resolved' || query.state === 'all' ? query.state : 'pending'
    const items =
      state === 'all'
        ? services.collaboration.getInbox('pending').concat(services.collaboration.getInbox('resolved'))
        : services.collaboration.getInbox(state)
    return ok({ items })
  })



  app.post(`${prefix}/inbox/:messageId/decide`, async (request, reply) => {
    const { messageId } = request.params as { messageId: string }
    const body = parseWith(decideInboxSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const result = await services.collaboration.decideInbox(messageId, body)
      return { ...result }
    })
  })
}
