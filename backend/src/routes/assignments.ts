import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { AssignmentService } from '../assignment-service.js'
import { listBriefs, readBrief, readProposal } from '../assignment-store.js'
import { ok, parseWith, withIdempotency } from './helpers.js'
import type { RelayServices } from './types.js'

const identity = z.string().trim().min(1).max(128)
const revision = z.number().int().positive().safe()
const query = z.object({ revision: z.coerce.number().int().positive().safe().optional() })
const entries = z.array(z.string().trim().min(1).max(2000)).max(64)
const brief = z.object({
  goal: z.string().trim().min(1).max(4000), constraints: entries.default([]), exclusions: entries.default([]),
  acceptance: entries.default([]), openQuestions: entries.default([]),
}).strict()
const workPackage = z.object({
  packageId: identity, title: z.string().trim().min(1).max(200), projectId: identity,
  role: z.string().trim().min(1).max(200), agentId: identity.optional(), inputs: entries.default([]),
  dependsOn: z.array(identity).max(64).default([]), autonomy: z.string().trim().max(2000).default(''),
  deliverables: entries.min(1), acceptance: entries.min(1), stepIds: z.array(identity).max(64).default([]),
}).strict()
const proposal = z.object({
  briefRevision: revision, baseProposalId: identity.optional(), workPackages: z.array(workPackage).min(1).max(64),
  contracts: entries.default([]), rationale: z.string().trim().max(2000).default(''),
}).strict()
const confirmation = z.object({
  briefRevision: revision, proposalRevision: revision, assignmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  planId: identity.optional(), planVersion: revision.optional(),
}).strict()
const materialize = z.object({ confirmationId: identity, expectedRevision: revision }).strict()

export function registerAssignmentRoutes(app: FastifyInstance, services: RelayServices, prefix: string) {
  const { db, idempotency } = services
  const assignments = new AssignmentService(services)
  const spacePath = `${prefix}/spaces/:spaceId/briefs`
  const briefPath = `${prefix}/briefs/:briefId`
  const proposalPath = `${prefix}/proposals/:proposalId`
  app.get(spacePath, async request => {
    const { spaceId } = request.params as { spaceId: string }
    services.spaces.get(spaceId)
    return ok({ items: listBriefs(db, spaceId) })
  })
  app.post(spacePath, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const body = parseWith(brief, request.body)
    return withIdempotency(request, reply, idempotency, 201, () => assignments.saveBrief(body, { spaceId }))
  })
  app.get(briefPath, async request => {
    const { briefId } = request.params as { briefId: string }
    return ok({ brief: readBrief(db, briefId, parseWith(query, request.query).revision) })
  })
  app.post(`${briefPath}/revisions`, async (request, reply) => {
    const { briefId } = request.params as { briefId: string }
    const { expectedRevision, ...content } = parseWith(brief.extend({ expectedRevision: revision }), request.body)
    return withIdempotency(request, reply, idempotency, 201, () => assignments.saveBrief(content, { briefId, expectedRevision }))
  })
  app.post(`${briefPath}/proposals`, async (request, reply) => {
    const { briefId } = request.params as { briefId: string }
    const body = parseWith(proposal, request.body)
    return withIdempotency(request, reply, idempotency, 201, () => assignments.saveProposal(briefId, body))
  })
  app.get(proposalPath, async request => {
    const { proposalId } = request.params as { proposalId: string }
    return ok({ proposal: readProposal(db, proposalId, parseWith(query, request.query).revision) })
  })
  app.post(`${proposalPath}/confirm`, async (request, reply) => {
    const { proposalId } = request.params as { proposalId: string }
    const body = parseWith(confirmation, request.body)
    return withIdempotency(request, reply, idempotency, 201, () => assignments.confirm(proposalId, body))
  })
  app.post(`${proposalPath}/materialize`, async (request, reply) => {
    const { proposalId } = request.params as { proposalId: string }
    const body = parseWith(materialize, request.body)
    return withIdempotency(request, reply, idempotency, 200, () => assignments.materialize(proposalId, body))
  })
}
