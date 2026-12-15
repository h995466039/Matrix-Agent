import { CollaborationDomain, type CollaborationContext } from './domain.js'
import type { MissionPlanService } from './plans.js'
import type { MissionMemoryService } from './memory.js'
import type { DirectionInput, DirectionSubmission, MissionDirection } from './direction-types.js'
import { previewDirection, validateSubmission } from './direction-preview.js'
import { getDispatchHold } from './dispatch-control.js'
import { messageTopic } from './shared.js'
import { nowIso } from '../util.js'

export class DirectionService extends CollaborationDomain {
  constructor(ctx: CollaborationContext, private readonly plans: MissionPlanService, private readonly memory: MissionMemoryService) {
    super(ctx)
  }

  preview(missionId: string, input: DirectionInput) {
    return previewDirection(this.db, this.missionRow(missionId), input).preview
  }

  submit(missionId: string, input: DirectionSubmission) {
    const mode = input.mode ?? 'notify'
    const revalidate = mode === 'revalidate'
    const result = this.db.transaction(() => {
      const current = previewDirection(this.db, this.missionRow(missionId), input, input.revision)
      const { preview, affectedSteps, delivery, plan, verifications, runBoundary } = current
      validateSubmission(input, preview)
      const projectCodes = revalidate ? preview.affectedProjectCodes : preview.projectCodes
      const threads = this.ensureThreadsForMission(missionId)
      const recipients = threads.filter(t => projectCodes.includes(t.projectCode))
      const broadcast = recipients.length === threads.length
      const memory = this.memory.createMemory(missionId, {
        kind: 'decision', title: messageTopic(undefined, input.text), body: input.text,
        pinned: true, state: 'confirmed', source: 'human',
        ownerProjectCode: !broadcast && recipients.length === 1 ? recipients[0]!.projectCode : undefined,
      })
      const priorSteps = affectedSteps.map(({ id, runId, acceptanceState, acceptedAt }) => ({ id, runId, acceptanceState, acceptedAt }))
      const previous = verifications.map(({ id, scope, subject, state }) => ({ id, scope, subject, state }))
      const decision = this.kernel.recordDecision({
        missionId, category: 'progress_drift', subjectType: 'direction', subjectId: plan?.id,
        decision: 'direct', reason: input.text, source: 'human', confidence: 1,
        evidence: {
          mode, projectCodes, referenceId: input.messageId, memoryId: memory.id,
          holdId: getDispatchHold(this.db, missionId)?.id, targets: preview.projectCodes,
          ...(revalidate ? { planId: plan!.id, revision: preview.revision, runBoundary, priorSteps, verifications: previous } : {}),
        },
      })
      const receipts = recipients.map(thread => ({
        threadId: thread.id, projectCode: thread.projectCode, notifiedAt: nowIso(), artifactIds: [],
      }))
      // The first message holds the receipts. Keep the historical one-message
      // broadcast contract and use normal per-thread routing for a subset.
      const messages = (broadcast ? [undefined] : recipients).map((thread, index) => this.plans.createMessage({
        missionId, authorType: 'human', authorName: 'Operator', type: 'decision', toThreadId: thread?.id,
        topic: revalidate ? '调整方向并重验' : '调整方向', body: input.text, round: 0, requiresHuman: false,
        sourceKey: `control:${decision.id}${index ? `:${thread!.id}` : ''}`,
        context: { origin: 'direct', decisionId: decision.id, referenceId: input.messageId, memoryId: memory.id,
          mode, projectCodes, ...(index === 0 ? { receipts } : {}) },
      }))
      const message = messages[0]!
      if (revalidate) {
        if (delivery?.state === 'pending') {
          this.kernel.recordDecision({
            missionId, category: 'verification', subjectType: 'delivery', subjectId: plan!.id,
            decision: 'rework', reason: input.text, source: 'human', confidence: 1, state: 'resolved',
            evidence: { directionId: decision.id, planId: plan!.id, steps: priorSteps, verifications: previous },
          })
        }
        this.plans.resetDirectionSteps(missionId, plan!.id, affectedSteps, input.text)
      } else {
        this.db.prepare('UPDATE missions SET updated_at = ? WHERE id = ?').run(nowIso(), missionId)
      }
      const direction: MissionDirection = {
        id: decision.id, text: input.text, createdAt: decision.createdAt, mode, projectCodes, messageId: message.id, receipts,
      }
      return { message, decision, memory, direction }
    })
    // The normal dispatcher owns hard dependencies, turn budgets, holds,
    // writer locks and capacity. Never run an engine inside a DB transaction.
    if (revalidate) void this.plans.advanceSteps(missionId).catch(error => {
      this.logger.error({ err: error, missionId }, 'Direction revalidation dispatch failed')
    })
    return result
  }
}
