import type { FastifyInstance } from 'fastify'
import { ApiError } from '../errors.js'
import { ok, parseWith, withIdempotency } from './helpers.js'
import { decideApprovalSchema } from './schemas.js'
import type { RelayServices } from './types.js'

export function registerApprovalsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.get(`${prefix}/approvals`, async (request) => {
    const query = request.query as { state?: string; missionId?: string }
    const state =
      query.state === 'pending' || query.state === 'resolved' || query.state === 'all'
        ? query.state
        : query.state
          ? (() => {
              throw new ApiError(
                400,
                'VALIDATION_ERROR',
                '审批 state 仅支持 pending、resolved 或 all。',
                'Approval state must be pending, resolved, or all.',
                { state: query.state },
              )
            })()
          : 'all'
    return ok(services.approvals.list({ state, missionId: query.missionId || undefined }))
  })



  app.get(`${prefix}/approvals/:approvalId`, async (request) => {
    const { approvalId } = request.params as { approvalId: string }
    return ok(services.approvals.get(approvalId))
  })



  app.post(`${prefix}/approvals/:approvalId/decide`, async (request, reply) => {
    const { approvalId } = request.params as { approvalId: string }
    const body = parseWith(decideApprovalSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.approvals.decide(approvalId, body),
    )
  })
}
