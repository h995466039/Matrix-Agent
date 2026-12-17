import { CollaborationDomain, type CollaborationContext } from './domain.js'
import type { MissionPlanService } from './plans.js'
import { listInterfaces } from './steps-store.js'
import type { MissionInterface } from '../types.js'
import { ApiError } from '../errors.js'
import { assertAssignmentEditable } from '../assignment-gates.js'
import { sha256, nowIso } from '../util.js'
import { currentPlan, listSteps, sqlUpdateStep, upsertProgress } from './steps-store.js'

/**
 * Interface contracts between repositories: owner/version/content, checksum
 * freezing, and the invalidation cascade when a contract changes.
 */
export class MissionInterfaceService extends CollaborationDomain {
  constructor(
    ctx: CollaborationContext,
    private readonly plans: Pick<MissionPlanService, 'invalidateDependentSteps'>,
  ) {
    super(ctx)
  }

listInterfaces(missionId: string): MissionInterface[] {
    return listInterfaces(this.db, missionId)
  }

updateInterface(
    missionId: string,
    interfaceId: string,
    patch: {
      topic?: string
      ownerProjectCode?: string
      contractRef?: string
      contractContent?: string
      state?: MissionInterface['state']
    },
  ): MissionInterface {
    const row = this.db
      .prepare('SELECT * FROM mission_interfaces WHERE id = ? AND mission_id = ?')
      .get(interfaceId, missionId) as
      | {
          id: string
          contract_content: string
          contract_ref: string | null
          version: number
          topic: string
          owner_project_code: string
          from_project_code: string
          to_project_code: string
          state: MissionInterface['state']
        }
      | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '接口记录不存在。', 'Interface was not found.', {
        missionId,
        interfaceId,
      })
    }
    const contractContent =
      patch.contractContent !== undefined ? patch.contractContent : row.contract_content
    const contentChanged = contractContent !== row.contract_content
    const owner = (patch.ownerProjectCode ?? row.owner_project_code).toUpperCase()
    if (!contentChanged && ((patch.topic ?? row.topic) !== row.topic || owner !== row.owner_project_code ||
        (patch.contractRef ?? row.contract_ref) !== row.contract_ref)) {
      assertAssignmentEditable(this.db, missionId)
    }
    const state =
      patch.state ??
      (contentChanged ? 'proposed' : row.state)
    const version = contentChanged ? Number(row.version) + 1 : Number(row.version)
    this.db
      .prepare(
        `UPDATE mission_interfaces SET topic = ?, owner_project_code = ?, contract_ref = ?,
         contract_content = ?, contract_checksum = ?, state = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.topic ?? row.topic,
        owner,
        patch.contractRef !== undefined ? patch.contractRef : row.contract_ref,
        contractContent,
        contractContent ? sha256(contractContent) : '',
        state,
        version,
        nowIso(),
        interfaceId,
      )
    this.events.emit(
      'interface.updated',
      { missionId, interfaceId, state, version },
      { missionId },
    )
    if (contentChanged) {
      this.invalidateInterfaceConsumers(
        missionId,
        interfaceId,
        row.from_project_code,
        row.to_project_code,
        owner,
        row.topic,
      )
    }
    return listInterfaces(this.db, missionId).find((item) => item.id === interfaceId)!
  }

freezeInterface(missionId: string, interfaceId: string): MissionInterface {
    const current = listInterfaces(this.db, missionId).find((item) => item.id === interfaceId)
    if (!current) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '接口记录不存在。', 'Interface was not found.', {
        missionId,
        interfaceId,
      })
    }
    if (!current.contractContent.trim()) {
      throw new ApiError(
        422,
        'CONTRACT_REQUIRED',
        '接口还没有契约内容，不能冻结。',
        'The interface has no contract content and cannot be frozen.',
        { interfaceId },
      )
    }
    if (current.state === 'conflict') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '冲突中的接口需要先裁决。',
        'A conflicting interface must be resolved first.',
        { interfaceId },
      )
    }
    return this.updateInterface(missionId, interfaceId, { state: 'frozen' })
  }

invalidateInterfaceConsumers(
    missionId: string,
    interfaceId: string,
    fromProjectCode: string,
    toProjectCode: string,
    ownerProjectCode: string,
    topic: string,
  ): void {
    const mission = this.missionRow(missionId)
    if (
      !['implementing', 'verifying', 'reworking', 'completed'].includes(
        String(mission.phase ?? ''),
      )
    ) {
      return
    }
    const plan = currentPlan(this.db, missionId)
    if (!plan || plan.state !== 'aligned') return
    const owner = ownerProjectCode.toUpperCase()
    const consumers = new Set(
      [fromProjectCode.toUpperCase(), toProjectCode.toUpperCase()].filter(
        (code) => code !== owner,
      ),
    )
    if (consumers.size === 0) return
    const steps = listSteps(this.db, missionId).filter(
      (step) =>
        step.planId === plan.id &&
        consumers.has(step.projectCode.toUpperCase()) &&
        step.state === 'done',
    )
    if (steps.length === 0) return
    const note = `接口契约已变更（${fromProjectCode} ↔ ${toProjectCode} / ${topic || 'interface'}），消费方必须重新确认实现并再次验收。`
    for (const step of steps) {
      sqlUpdateStep(this.db, step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      upsertProgress(this.db, this.events, { ...step, state: 'review' }, 'rework', 70, note, step.runId)
      this.events.emit(
        'step.updated',
        {
          missionId,
          stepId: step.id,
          state: 'review',
          progress: 70,
          acceptanceState: 'rework',
        },
        { missionId },
      )
    }
    this.plans.invalidateDependentSteps(
      missionId,
      plan.id,
      steps.map((step) => step.id),
      '接口契约变更',
    )
    this.db
      .prepare(
        "DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ? AND scope IN ('interface','integration')",
      )
      .run(missionId, plan.id)
    this.db
      .prepare("UPDATE missions SET phase = 'reworking', status = 'blocked', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'interface_conflict',
      subjectType: 'interface',
      subjectId: interfaceId,
      decision: 'rework',
      confidence: 0.96,
      reason: note,
      evidence: {
        interfaceId,
        fromProjectCode,
        toProjectCode,
        ownerProjectCode,
        affectedSteps: steps.map((step) => step.id),
      },
      state: 'recorded',
    })
    this.events.emit(
      'verification.updated',
      { missionId, planId: plan.id, allPassed: false },
      { missionId },
    )
  }
}
