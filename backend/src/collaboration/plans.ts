import { CollaborationDomain } from './domain.js'
import {
  MAX_MESSAGE_BYTES,
  acceptanceChecksFromStep,
  clampText,
  stepIsSettled,
  text,
} from './shared.js'
import { buildStepPrompt } from './prompts.js'
import { assignmentBlocked, assertAssignmentEditable, assertAssignmentStarted } from '../assignment-gates.js'
import { bindMatchingAssignment } from '../assignment-store.js'
import { assertManualDispatch } from '../coordinator-runtime/authorization.js'
import { takenOver } from '../coordinator-runtime/takeover.js'
import { pendingCases } from '../collaboration-broker/confirmation.js'
import { currentPlan, insertVerification, listInterfaces, listSteps, listVerifications, sqlUpdateStep, updateStep, upsertProgress } from './steps-store.js'
import type { MissionVerificationPort } from './verification.js'
import type { MissionInterface, MissionDecision, MissionPlan, MissionStep, MissionStepState, StepAcceptanceCheck, MissionAnalysis, Run, TurnKind, Harness, EdgeState, MissionVerification, MissionThread, MissionMessage, MessageAuthorType, MessageType } from '../types.js'
import { ApiError } from '../errors.js'
import { sha256, nowIso, parseJson, makeId } from '../util.js'
import { type MissionRowLite, type ProjectRowLite, type MessageRow, mapMessage } from './shared.js'

/**
 * Plans, steps, interfaces and verification turns.
 *
 * This is where a mission's proposal becomes an ordered, gated plan: plan
 * versions and acknowledgements, step lifecycle with acceptance gates, interface
 * contracts and the read-only verification rounds that validate them.
 */
export class MissionPlanService extends CollaborationDomain {
  currentPlan(missionId: string): MissionPlan | undefined {
    return currentPlan(this.db, missionId)
  }

  listSteps(missionId: string): MissionStep[] {
    return listSteps(this.db, missionId)
  }

  sqlUpdateStep(stepId: string, patch: {
      state?: MissionStepState
      progress?: number
      run_id?: string | null
      acceptance_state?: MissionStep['acceptanceState']
      acceptance_checks_json?: string
      acceptance_note?: string
      accepted_at?: string | null
      accepted_by?: string | null
    }): void {
    return sqlUpdateStep(this.db, stepId, patch)
  }

  listVerifications(missionId: string): MissionVerification[] {
    return listVerifications(this.db, missionId)
  }

  insertVerification(missionId: string, planId: string, scope: MissionVerification['scope'], subject: string, state: MissionVerification['state'], checks: MissionVerification['checks'], summary: string): void {
    return insertVerification(this.db, missionId, planId, scope, subject, state, checks, summary)
  }

  upsertProgress(step: MissionStep, state: string, percent: number, summary: string, runId?: string): void {
    return upsertProgress(this.db, this.events, step, state, percent, summary, runId)
  }

  updateStep(stepId: string, patch: { state?: MissionStepState; progress?: number }): void {
    return updateStep(this.db, this.events, stepId, patch)
  }

  private verification?: MissionVerificationPort

  setVerification(verification: MissionVerificationPort): void {
    this.verification = verification
  }

  startVerification(missionId: string, trigger = 'manual'): void {
    this.requireVerification().startVerification(missionId, trigger)
  }

  private requireVerification(): MissionVerificationPort {
    if (!this.verification) throw new Error('Verification service is not wired')
    return this.verification
  }

  private readonly stepQueueRunning = new Set<string>()
  private readonly stepQueueAgain = new Set<string>()

resolveDecision(
    missionId: string,
    decisionId: string,
    note: string,
  ): MissionDecision {
    const now = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE mission_decisions SET state = 'resolved', resolved_at = ? WHERE id = ? AND mission_id = ?",
        )
        .run(now, decisionId, missionId)
      // Resolve the inbox escalation that was generated for this decision.
      const messages = this.db
        .prepare(
          `SELECT id FROM mission_messages
           WHERE mission_id = ? AND type = 'escalation' AND state = 'pending'
             AND context_json LIKE ?`,
        )
        .all(missionId, `%${decisionId}%`) as Array<{ id: string }>
      for (const message of messages) {
        this.db
          .prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ?")
          .run(now, message.id)
      }
      if (note.trim()) {
        this.createMessage({
          missionId,
          threadId: undefined,
          authorType: 'human',
          authorName: 'Operator',
          toThreadId: undefined,
          type: 'note',
          topic: 'decision-resolved',
          body: note.trim(),
          requiresHuman: false,
          round: 0,
          sourceKey: `decision-resolve:${decisionId}`,
        })
      }
    })
    this.events.emit('decision.updated', { missionId, decisionId, state: 'resolved' }, { missionId })
    return this.kernel.getDecision(decisionId)
  }

invalidateDependentSteps(
    missionId: string,
    planId: string,
    sourceStepIds: string[],
    reason: string,
  ): number {
    if (sourceStepIds.length === 0) return 0
    const steps = this.listSteps(missionId).filter(
      (step) => step.planId === planId,
    )
    const byId = new Map(steps.map((step) => [step.id, step]))
    const dependents = new Map<string, string[]>()
    for (const step of steps) {
      for (const dependency of step.dependsOn) {
        if (!byId.has(dependency)) continue
        const list = dependents.get(dependency) ?? []
        list.push(step.id)
        dependents.set(dependency, list)
      }
    }
    const queue = [...sourceStepIds]
    const seen = new Set(sourceStepIds)
    const affected: MissionStep[] = []
    while (queue.length > 0) {
      const id = queue.shift()!
      for (const dependentId of dependents.get(id) ?? []) {
        if (seen.has(dependentId)) continue
        seen.add(dependentId)
        queue.push(dependentId)
        const dependent = byId.get(dependentId)
        if (dependent) affected.push(dependent)
      }
    }
    let invalidated = 0
    const invalidatedIds: string[] = []
    const note = `上游结果重新打开，需要重新验收：${reason}`
    for (const step of affected) {
      if (step.state !== 'done') continue
      this.sqlUpdateStep(step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      this.upsertProgress(
        { ...step, state: 'review' },
        'rework',
        70,
        note,
        step.runId,
      )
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
      invalidated += 1
      invalidatedIds.push(step.id)
    }
    if (invalidated > 0) {
      this.kernel.recordDecision({
        missionId,
        category: 'progress_drift',
        subjectType: 'plan',
        subjectId: planId,
        decision: 'acceptance_invalidated',
        confidence: 0.92,
        reason: note,
        evidence: {
          sourceStepIds,
          invalidatedSteps: invalidatedIds,
        },
        state: 'recorded',
      })
    }
    return invalidated
  }

getDecisions(missionId: string): MissionDecision[] {
    return this.kernel.listDecisions(missionId)
  }

createPlanFromAnalysis(
    missionId: string,
    analysis: MissionAnalysis,
  ): MissionPlan | undefined {
    const mission = this.missionRow(missionId)
    const threads = this.listThreads(missionId)
    const threadByCode = new Map(
      threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
    )
    const participants = analysis.plan?.participants ?? []
    if (participants.length === 0) return undefined
    const now = nowIso()
    const previous = this.currentPlan(missionId)
    if (previous) {
      this.db
        .prepare("UPDATE mission_plans SET state = 'superseded', updated_at = ? WHERE id = ?")
        .run(now, previous.id)
    }
    const version = (previous?.version ?? 0) + 1
    const planId = makeId('PLN')
    this.db
      .prepare(
        `INSERT INTO mission_plans(id, mission_id, version, state, summary, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'proposed', ?, 'coordinator', ?, ?)`,
      )
      .run(
        planId,
        missionId,
        version,
        analysis.plan?.summary ?? '仓库分析计划',
        now,
        now,
      )
    this.db
      .prepare('UPDATE missions SET plan_id = ?, updated_at = ? WHERE id = ?')
      .run(planId, now, missionId)

    const lastStepByRepo = new Map<string, string>()
    const inserted: Array<{
      id: string
      repo: string
      dependsOn: string[]
    }> = []
    let orderIndex = 0
    for (const code of participants) {
      const thread = threadByCode.get(code.toUpperCase())
      if (!thread) continue
      const report = analysis.reports.find(
        (item) => item.projectCode.toUpperCase() === code.toUpperCase(),
      )
      const proposed =
        report?.steps?.length
          ? report.steps
          : [
              {
                title: `${code} 实现 ${mission.name}`.slice(0, 120),
                description: report?.summary || mission.brief,
                dependsOn: [] as string[],
                acceptance: ['实现通过本仓库测试', '完成与已确认接口的对接'],
              },
            ]
      let previousStep: string | undefined
      for (const step of proposed) {
        const id = makeId('STP')
        const acceptanceChecks = acceptanceChecksFromStep(step)
        const dependsOn = new Set<string>()
        if (previousStep) dependsOn.add(previousStep)
        for (const dependency of step.dependsOn ?? []) {
          const key = dependency.trim().toUpperCase()
          if (key && key !== code.toUpperCase()) dependsOn.add(key)
        }
        this.db
          .prepare(
            `INSERT INTO mission_steps(
              id, mission_id, plan_id, project_id, thread_id, title, description, state,
              depends_on_json, acceptance_json, acceptance_state, acceptance_checks_json,
              order_index, progress, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, 'pending', ?, ?, 0, ?, ?)`,
          )
          .run(
            id,
            missionId,
            planId,
            thread.projectId,
            thread.id,
            (step.title || `${code} step`).slice(0, 200),
            clampText(step.description || '', MAX_MESSAGE_BYTES),
            JSON.stringify(
              (step.acceptance ?? [])
                .slice(0, 12)
                .map((item) => clampText(item, 2_000)),
            ),
            JSON.stringify(acceptanceChecks),
            orderIndex++,
            now,
            now,
          )
        inserted.push({ id, repo: code.toUpperCase(), dependsOn: [...dependsOn] })
        lastStepByRepo.set(code.toUpperCase(), id)
        previousStep = id
      }
    }
    // Resolve repository-level dependencies to that repository's final step and
    // drop dependencies that cannot be satisfied by this plan.
    const validStepIds = new Set(inserted.map((item) => item.id))
    for (const step of inserted) {
      const resolved = step.dependsOn
        .map((dependency) => {
          const repo = dependency.toUpperCase()
          const resolvedStep = lastStepByRepo.get(repo)
          if (resolvedStep) return resolvedStep
          return dependency
        })
        .filter((dependency) => validStepIds.has(dependency))
      this.db
        .prepare('UPDATE mission_steps SET depends_on_json = ? WHERE id = ?')
        .run(JSON.stringify([...new Set(resolved)]), step.id)
    }

    const proposals = new Map<
      string,
      {
        from: string
        to: string
        topic: string
        provider: string
        expectation: string
        contracts: Set<string>
        version: number
      }
    >()
    for (const report of analysis.reports) {
      for (const item of report.interfaces) {
        const ordered = [report.projectCode, item.projectCode].sort((left, right) =>
          left.localeCompare(right),
        )
        const key = `${ordered[0]}::${ordered[1]}::${item.topic}`
        const provider =
          item.direction === 'provides'
            ? report.projectCode
            : item.direction === 'consumes'
              ? item.projectCode
              : ordered[0]!
        const contract = (item.contract ?? '').trim()
        const version = item.version ?? 1
        const existing = proposals.get(key)
        if (existing) {
          if (contract) existing.contracts.add(contract)
          existing.version = Math.max(existing.version, version)
          if (!existing.expectation) existing.expectation = item.expectation
        } else {
          proposals.set(key, {
            from: ordered[0]!,
            to: ordered[1]!,
            topic: item.topic,
            provider: provider.toUpperCase(),
            expectation: item.expectation,
            contracts: new Set(contract ? [contract] : []),
            version,
          })
        }
      }
    }
    for (const proposal of proposals.values()) {
      const contracts = [...proposal.contracts]
      const contract = contracts[0] ?? ''
      const conflict = contracts.length > 1
      this.db
        .prepare(
          `INSERT INTO mission_interfaces(
            id, mission_id, plan_id, from_project_code, to_project_code, topic,
            owner_project_code, contract_ref, contract_content, contract_checksum,
            state, version, proposal, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          makeId('IFC'),
          missionId,
          planId,
          proposal.from,
          proposal.to,
          proposal.topic,
          proposal.provider,
          contract,
          contract ? sha256(contract) : '',
          conflict ? 'conflict' : 'proposed',
          conflict ? Math.max(proposal.version, 2) : proposal.version,
          proposal.expectation,
          now,
          now,
        )
      if (conflict) {
        this.kernel.recordDecision({
          missionId,
          category: 'interface_conflict',
          subjectType: 'interface',
          subjectId: `${proposal.from}::${proposal.to}::${proposal.topic}`,
          decision: 'needs_human',
          confidence: 0.97,
          reason: `${proposal.from} 与 ${proposal.to} 为 ${proposal.topic || '接口'} 提交了不同的契约内容。`,
          evidence: { contracts },
          state: 'needs_human',
        })
      }
    }

    for (const code of participants) {
      const thread = threadByCode.get(code.toUpperCase())
      if (!thread) continue
      this.db
        .prepare(
          `INSERT INTO mission_plan_acks(plan_id, project_id, thread_id, state, note, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', '', ?, ?)
           ON CONFLICT(plan_id, project_id) DO NOTHING`,
        )
        .run(planId, thread.projectId, thread.id, now, now)
    }
    bindMatchingAssignment(this.db, missionId)
    this.events.emit('plan.updated', { missionId, planId, version, state: 'proposed' }, { missionId })
    return this.currentPlan(missionId)
  }

  approvePlan(missionId: string): MissionPlan | undefined {
    const plan = this.currentPlan(missionId)
    if (!plan) {
      throw new ApiError(409, 'PLAN_NOT_READY', '还没有可批准的协作计划。', 'No plan is available to approve.', {
        missionId,
      })
    }
    const mission = this.missionRow(missionId)
    if (mission.intent !== 'build' || mission.status === 'completed' || mission.status === 'canceled' ||
        (mission.phase !== 'planned' && mission.phase !== 'aligning')) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '当前阶段不能确认计划。',
        'The plan cannot be approved in this phase.', { missionId, phase: mission.phase })
    }
    if (plan.state !== 'aligned') this.markPlanAligned(missionId, plan.id)
    return this.currentPlan(missionId)
  }

  private editableStep(missionId: string, stepId: string): MissionStep {
    assertAssignmentStarted(this.db, missionId)
    const step = this.listSteps(missionId).find((item) => item.id === stepId)
    if (!step) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '步骤不存在。', 'Step was not found.', { missionId, stepId })
    }
    const mission = this.missionRow(missionId)
    if (mission.status === 'canceled' || mission.phase === 'canceled' || mission.phase === 'completed' ||
        mission.status === 'completed' || this.currentPlan(missionId)?.id !== step.planId) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '不能直接修改已结束的任务或旧计划中的步骤。',
        'Steps of terminal missions and superseded plans cannot be changed directly.', { missionId, stepId })
    }
    if (step.runId && this.db.prepare("SELECT 1 FROM approvals WHERE run_id = ? AND state = 'pending'").get(step.runId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请先处理该步骤的审批。',
        'Resolve pending approvals before changing this step.', { missionId, stepId })
    }
    if (step.runId && this.db.prepare(`SELECT 1 FROM runs run JOIN run_finalization_jobs job
      ON job.run_id = run.id AND job.attempt = run.attempt WHERE run.id = ? AND job.state <> 'completed'`).get(step.runId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '此步骤的结果尚未归档，请先完成归档。',
        'Wait for result finalization before changing this step.', { missionId, stepId })
    }
    return step
  }

async retryStep(missionId: string, stepId: string): Promise<MissionStep> {
    const step = this.editableStep(missionId, stepId)
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'rework')
    }
    this.resetStepForRework(step, '人工重试步骤。')
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step retry failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async acceptStep(
    missionId: string,
    stepId: string,
    note?: string,
    acceptedBy = 'human',
  ): Promise<MissionStep> {
    const step = this.editableStep(missionId, stepId)
    if (step.runId && this.db.prepare("SELECT 1 FROM approvals WHERE run_id = ? AND state = 'rejected'").get(step.runId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '该回合审批已驳回，请先返工。',
        'This run was rejected and needs rework.', { missionId, stepId })
    }
    if (step.state !== 'review' && step.state !== 'blocked') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有待验收或受阻的步骤可以人工接受。',
        'Only a review or blocked step can be accepted manually.',
        { missionId, stepId, state: step.state },
      )
    }
    if (pendingCases(this.db, missionId, step.projectId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请先核对并落实跨项目依赖。', 'Resolve outstanding collaboration dependencies before acceptance.')
    }
    if (step.threadId && this.db.prepare(`SELECT id FROM mission_messages WHERE thread_id = ?
      AND type IN ('question', 'escalation') AND state = 'pending' LIMIT 1`).get(step.threadId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '先处理该仓库的待答问题，再验收。', 'Resolve open questions before accepting this step.')
    }
    if (step.dependsOn.length) {
      const settled = new Set(this.listSteps(missionId)
        .filter((candidate) => candidate.planId === step.planId && stepIsSettled(candidate))
        .map((candidate) => candidate.id))
      if (!step.dependsOn.every((id) => settled.has(id))) {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '上游步骤尚未完成，不能验收。', 'Prerequisite steps are not settled.', { missionId, stepId })
      }
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'accepted')
    }
    const acceptanceNote = note?.trim() || `人工接受步骤「${step.title}」。`
    // Accepting a reworked or invalidated step begins a new verification round;
    // stale interface/integration verdicts must not short-circuit it.
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare(
        "UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ? AND phase IN ('reworking','verifying')",
      )
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'verification',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'accepted',
      confidence: 1,
      reason: acceptanceNote,
      evidence: {
        stepId,
        runId: step.runId ?? null,
        acceptanceChecks: step.acceptanceChecks,
      },
      source: 'human',
      state: 'resolved',
    })
    this.markStepAccepted(stepId, step.runId, acceptedBy, acceptanceNote)
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async reworkStep(
    missionId: string,
    stepId: string,
    note?: string,
  ): Promise<MissionStep> {
    const step = this.editableStep(missionId, stepId)
    if (
      step.state !== 'review' &&
      step.state !== 'blocked' &&
      step.state !== 'failed'
    ) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有待验收、受阻或失败的步骤可以返工。',
        'Only a review, blocked or failed step can be reworked.',
        { missionId, stepId, state: step.state },
      )
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'rework')
    }
    const reworkNote = note?.trim() || `人工要求步骤「${step.title}」返工。`
    this.resetStepForRework(step, reworkNote)
    this.kernel.recordDecision({
      missionId,
      category: 'progress_drift',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'rework',
      confidence: 1,
      reason: reworkNote,
      evidence: {
        stepId,
        runId: step.runId ?? null,
        acceptanceChecks: step.acceptanceChecks,
      },
      source: 'human',
      state: 'resolved',
    })
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step rework failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

  // Shared by single-step review, delivery rework and direction changes.
  private clearStepAcceptance(step: MissionStep, note: string): void {
    const { missionId, id: stepId } = step
    this.sqlUpdateStep(stepId, {
      state: 'pending',
      progress: 0,
      run_id: null,
      acceptance_state: 'rework',
      acceptance_note: note,
      acceptance_checks_json: JSON.stringify(
        step.acceptanceChecks.map((check) => ({ ...check, state: 'pending', detail: '' })),
      ),
      accepted_at: null,
      accepted_by: null,
    })
    this.upsertProgress(step, 'rework', 0, note)
    this.events.emit('step.updated', { missionId, stepId, state: 'pending', progress: 0, acceptanceState: 'rework' }, { missionId })
  }

  resetStepForRework(step: MissionStep, note: string): void {
    const { missionId, planId, id: stepId } = step
    this.clearStepAcceptance(step, note)
    this.invalidateDependentSteps(missionId, planId, [stepId], `步骤「${step.title}」被要求返工`)
    this.restartImplementation(missionId, planId)
  }

  // The preview already includes the transitive closure and all steps sharing
  // each affected worktree. No old candidate can be re-accepted in place.
  resetDirectionSteps(missionId: string, planId: string, steps: MissionStep[], note: string): void {
    for (const step of steps) this.clearStepAcceptance(step, note)
    for (const threadId of new Set(steps.map(s => s.threadId!))) {
      this.db.prepare("UPDATE mission_threads SET state = 'idle', goal_completed = 0, updated_at = ? WHERE mission_id = ? AND id = ?")
        .run(nowIso(), missionId, threadId)
      this.emitThreadUpdated(threadId)
    }
    this.restartImplementation(missionId, planId)
    this.events.emit('verification.updated', { missionId, planId, allPassed: false }, { missionId })
  }

  private restartImplementation(missionId: string, planId: string): void {
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, planId)
    this.db
      .prepare("UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
  }

async skipStep(missionId: string, stepId: string): Promise<MissionStep> {
    const step = this.editableStep(missionId, stepId)
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'waived')
    }
    const note = `人工跳过步骤：${step.title}`
    this.sqlUpdateStep(stepId, {
      state: 'canceled',
      progress: 100,
      acceptance_state: 'waived',
      acceptance_note: note,
      accepted_at: nowIso(),
      accepted_by: 'human',
    })
    this.upsertProgress(step, 'canceled', 100, note)
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare(
        "UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ? AND phase IN ('reworking','verifying')",
      )
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'progress_drift',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'skipped_by_human',
      confidence: 1,
      reason: note,
      evidence: { stepId, dependencyWaiver: true },
      source: 'human',
      state: 'resolved',
    })
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step skip failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async releaseStepRun(
    runId: string,
    threadId: string,
    outcome: 'accepted' | 'rework' | 'waived',
  ): Promise<void> {
    const row = this.db
      .prepare('SELECT state, turn_state FROM runs WHERE id = ?')
      .get(runId) as { state: string; turn_state: string | null } | undefined
    this.db
      .prepare('UPDATE runs SET review_required = 0, updated_at = ? WHERE id = ?')
      .run(nowIso(), runId)
    if (!row) return
    if (
      outcome !== 'accepted' &&
      ['queued', 'running', 'paused'].includes(row.state)
    ) {
      try {
        await this.runs.cancelRun(
          runId,
          outcome === 'waived'
            ? '步骤已被人工跳过。'
            : '步骤结果未接受，需要返工。',
        )
      } catch (error) {
        this.logger.warn(
          { err: error, runId },
          'Unable to cancel step run before rework',
        )
      }
    } else if (row.state === 'waiting') {
      try {
        await this.runs.completeRun(
          runId,
          outcome === 'accepted'
            ? '步骤结果已接受。'
            : '步骤结果未接受，等待返工。',
        )
      } catch (error) {
        this.logger.warn({ err: error, runId }, 'Unable to settle step run')
      }
    } else if (
      row.turn_state &&
      !['completed', 'failed', 'canceled'].includes(row.turn_state)
    ) {
      this.runs.setTurnState(runId, outcome === 'accepted' ? 'completed' : 'canceled')
    }
    if (outcome === 'accepted' || outcome === 'waived') {
      this.db
        .prepare(
          "UPDATE mission_threads SET state = 'idle', goal_completed = 0, updated_at = ? WHERE id = ?",
        )
        .run(nowIso(), threadId)
      this.emitThreadUpdated(threadId)
    }
  }

async advanceSteps(missionId: string): Promise<Run[]> {
    if (assignmentBlocked(this.db, missionId)) return []
    if (this.stepQueueRunning.has(missionId)) {
      this.stepQueueAgain.add(missionId)
      return []
    }
    this.stepQueueRunning.add(missionId)
    const created: Run[] = []
    try {
      const plan = this.currentPlan(missionId)
      if (!plan || plan.state !== 'aligned') return []
      const mission = this.missionRow(missionId)
      if (mission.phase === 'canceled' || mission.phase === 'completed') return []
      let steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      const done = new Set(
        steps.filter((step) => stepIsSettled(step)).map((step) => step.id),
      )
      for (const step of steps) {
        if (step.state === 'pending') {
          const ready = step.dependsOn.every((dependency) => done.has(dependency))
          if (ready) {
            this.updateStep(step.id, { state: 'ready', progress: 0 })
          }
        }
      }
      steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      const threads = this.listThreads(missionId)
      const threadById = new Map(threads.map((thread) => [thread.id, thread]))
      for (const step of steps) {
        if (step.state !== 'ready' || !step.dependsOn.every(dependency => done.has(dependency))) continue
        const thread = step.threadId ? threadById.get(step.threadId) : undefined
        if (!thread) continue
        if (takenOver(this.db, missionId, thread.projectId)) continue
        if (this.hasUnfinishedTurn(thread.id)) continue
        const prompt = buildStepPrompt(this.db, mission, plan, step, steps)
        try {
          const run = await this.createTurn(missionId, thread.id, {
            kind: 'work',
            task: step.title.slice(0, 200),
            prompt,
            stepId: step.id,
            skipCoordinator: true,
          })
          this.upsertProgress(step, 'running', 10, `已派发：${step.title}`, run.id)
          created.push(run)
        } catch (error) {
          if (this.missionRow(missionId).phase === 'canceled') return created
          this.logger.warn({ err: error, missionId, stepId: step.id }, 'Unable to start step')
          if (!this.db.prepare("UPDATE mission_steps SET state = 'blocked', updated_at = ? WHERE id = ? AND state = 'ready'")
            .run(nowIso(), step.id).changes) continue
          this.kernel.classifyProgress({
            missionId,
            stepId: step.id,
            stepTitle: step.title,
            state: 'blocked',
            blocker: error instanceof Error ? error.message : String(error),
          })
        }
      }
      const now = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      if (now.every((step) => stepIsSettled(step))) {
        this.startVerification(missionId)
      }
      return created
    } finally {
      this.stepQueueRunning.delete(missionId)
      if (this.stepQueueAgain.delete(missionId)) {
        void this.advanceSteps(missionId).catch((error) => {
          this.logger.error({ err: error, missionId }, 'Queued step advancement failed')
        })
      }
    }
  }

async createTurn(
    missionId: string,
    threadId: string,
    input: {
      kind?: TurnKind
      task?: string
      taskEn?: string
      prompt?: string
      harness?: Harness
      agentId?: string
      triggerMessageId?: string
      parentRunId?: string
      stepId?: string
      skipCoordinator?: boolean
    },
  ): Promise<Run> {
    if (!input.skipCoordinator) assertManualDispatch(this.db, missionId)
    const explicitAgent = input.agentId ? this.requireAgent(input.agentId) : undefined
    const mission = this.missionRow(missionId)
    const thread = this.requireThreadInMission(missionId, threadId)
    if (thread.state === 'escalated') {
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程正在等待人工裁决，不能创建新回合。',
        'The thread is escalated and cannot start a new turn.',
        { threadId },
      )
    }
    if (this.hasUnfinishedTurn(thread.id)) {
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程已有未结束回合。',
        'The thread already has an unfinished turn.',
        { threadId },
      )
    }
    const kind = input.kind ?? 'work'
    const agentId = input.agentId ?? thread.agentId
    if (takenOver(this.db, missionId, thread.projectId)) {
      throw new ApiError(409, 'PROJECT_TAKEN_OVER', '该项目已由操作者接管，等待交还协调员后再派发新回合。',
        'The project is under operator takeover; new turns are paused until handback.',
        { missionId, projectId: thread.projectId })
    }
    if (agentId !== thread.agentId) assertAssignmentEditable(this.db, missionId)
    assertAssignmentStarted(this.db, missionId, { projectId: thread.projectId, turnKind: kind, stepId: input.stepId, agentId })
    const agent = explicitAgent ?? (agentId ? this.requireAgent(agentId) : undefined)
    const harness = input.harness ?? (agent ? (agent.harness as Harness) : thread.harness)
    const project = this.db
      .prepare(
        'SELECT id, code, name, name_en, path, allowed_harnesses_json FROM projects WHERE id = ?',
      )
      .get(thread.projectId) as unknown as (ProjectRowLite & { path: string }) | undefined
    if (!project) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库不存在。', 'Project was not found.', {
        projectId: thread.projectId,
      })
    }
    const allowed = parseJson<Harness[]>(project.allowed_harnesses_json, [])
    if (!allowed.includes(harness)) {
      throw new ApiError(
        400,
        'HARNESS_NOT_ALLOWED',
        `仓库未允许使用 ${harness}。`,
        `${harness} is not allowed for this repository.`,
        { projectId: project.id, harness, allowed },
      )
    }
    const lastRow = this.db
      .prepare(
        'SELECT id, turn_index FROM runs WHERE thread_id = ? ORDER BY turn_index DESC, created_at DESC LIMIT 1',
      )
      .get(thread.id) as { id: string; turn_index: number | null } | undefined
    const turnIndex = Number(lastRow?.turn_index ?? 0) + 1
    const turnCount = Number(
      (
        this.db
          .prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id = ?')
          .get(thread.id) as { count: number }
      ).count,
    )
    const budget = Number(thread.turnBudget) + Number(thread.roundGrants) * 2
    if (turnCount >= budget) {
      this.escalate({
        missionId,
        threadId: thread.id,
        reason: 'turn_budget',
        body: `线程 ${thread.role} 已达到回合预算 ${budget}。请决定是否继续。`,
        suggestedOptions: ['continue', 'stop'],
      })
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程回合预算已用尽，已升级给人工。',
        'The thread turn budget is exhausted and was escalated.',
        { threadId, budget },
      )
    }

    const inbound = this.db
      .prepare(
        "SELECT state FROM mission_edges WHERE to_thread_id = ? AND gate = 'upstream_passed'",
      )
      .all(thread.id) as Array<{ state: EdgeState }>
    const ready =
      kind !== 'work' ||
      inbound.length === 0 ||
      inbound.every((edge) => edge.state === 'frozen' || edge.state === 'completed')
    const task =
      input.task?.trim() ||
      (kind === 'reply' ? '回答协作消息' : thread.currentGoal || thread.initialTask || '协作回合')
    const prompt = input.prompt?.trim() || task
    // Collaboration spaces use the rule-based System 1 kernel. The legacy
    // engine-backed gate is only kept for old missions without a space.
    if (!input.skipCoordinator && !mission.space_id) {
      const decision = await this.coordinator.preflight({
        missionId,
        threadId: thread.id,
        task,
        prompt,
        harness,
      })
      if (decision?.decision === 'block') {
        throw new ApiError(
          409,
          'COORDINATOR_BLOCKED',
          `Coordinator blocked the dispatch: ${decision.reason}`,
          `Coordinator blocked the dispatch: ${decision.reason}`,
          { decision },
        )
      }
    }
    // Adopt the harness used by this turn so the collaboration room shows the
    // engine that actually ran instead of the project default forever.
    this.db
      .prepare(
        'UPDATE mission_threads SET harness = ?, agent_id = COALESCE(?, agent_id), updated_at = ? WHERE id = ?',
      )
      .run(harness, agentId ?? null, nowIso(), thread.id)
    // The registry snapshot can be stale when the repository changed outside
    // RELAY. Branch from the repository's current HEAD, not an old scaffold.
    const projectHead = await this.workspace.headCommit(project.path)
    const baseCommit =
      projectHead ||
      (thread.worktree ? await this.workspace.headCommit(thread.worktree) : undefined)
    if (projectHead) {
      this.db
        .prepare('UPDATE projects SET last_commit = ?, updated_at = ? WHERE id = ?')
        .run(projectHead, nowIso(), project.id)
    }
    const result = await this.runs.createRun({
      missionId,
      projectId: thread.projectId,
      task,
      taskEn: input.taskEn ?? task,
      harness,
      prompt,
      threadId: thread.id,
      turnIndex,
      turnKind: kind,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(agentId ? { agentId } : {}),
      turnState: ready ? 'queued' : 'pending_dependency',
      ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
      ...((input.parentRunId ?? lastRow?.id)
        ? { parentRunId: input.parentRunId ?? lastRow!.id }
        : {}),
      ...(thread.worktree ? { worktree: thread.worktree } : {}),
      ...(thread.branch ? { branch: thread.branch } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      deferStart: !ready,
    })
    this.db
      .prepare(
        `UPDATE mission_threads SET state = ?, current_goal = CASE WHEN current_goal = '' AND NOT EXISTS (
          SELECT 1 FROM coordinator_sessions WHERE mission_id = mission_threads.mission_id
        ) THEN ? ELSE current_goal END,
         updated_at = ? WHERE id = ?`,
      )
      .run(ready ? 'active' : 'waiting_dependency', task, nowIso(), thread.id)
    this.emitThreadUpdated(thread.id)
    this.events.emit(
      'turn.updated',
      { runId: result.run.id, threadId: thread.id, turnIndex, turnKind: kind },
      { missionId, runId: result.run.id },
    )
    return this.runs.getRunView(result.run.id)
  }

escalate(input: {
    missionId: string
    threadId: string
    runId?: string
    reason: string
    body: string
    parentId?: string
    relatedMessageIds?: string[]
    suggestedOptions?: string[]
  }): MissionMessage {
    const context = {
      reason: input.reason,
      relatedThreadIds: [input.threadId],
      relatedMessageIds: input.relatedMessageIds ?? [],
      suggestedOptions: input.suggestedOptions ?? [],
    }
    const message = this.createMessage({
      missionId: input.missionId,
      threadId: input.threadId,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: input.threadId,
      type: 'escalation',
      body: clampText(input.body, MAX_MESSAGE_BYTES),
      requiresHuman: true,
      round: 1,
      parentId: input.parentId,
      sourceKey: input.runId ? `${input.runId}:escalation` : undefined,
    })
    this.db
      .prepare("UPDATE mission_messages SET context_json = ? WHERE id = ?")
      .run(JSON.stringify(context), message.id)
    this.db
      .prepare("UPDATE mission_threads SET state = 'escalated', updated_at = ? WHERE id = ?")
      .run(nowIso(), input.threadId)
    if (input.runId) {
      void this.runs.markTurnEscalated(input.runId, input.body)
    }
    this.emitThreadUpdated(input.threadId)
    this.events.emit(
      'collaboration.escalation',
      { ...message, context },
      { missionId: input.missionId, ...(input.runId ? { runId: input.runId } : {}) },
    )
    return message
  }

createMessage(input: {
    missionId: string
    threadId?: string
    authorType: MessageAuthorType
    authorName: string
    toThreadId?: string
    type: MessageType
    topic?: string
    body: string
    requiresHuman: boolean
    round: number
    parentId?: string
    sourceKey?: string
    artifactId?: string
    context?: Record<string, unknown>
    deferResume?: boolean
  }): MissionMessage {
    const now = nowIso()
    const state =
      input.type === 'question'
        ? 'pending'
        : input.type === 'escalation'
          ? 'pending'
          : 'resolved'
    const id = makeId('MSG')
    if (input.sourceKey) {
      const existing = this.db
        .prepare('SELECT id FROM mission_messages WHERE source_key = ?')
        .get(input.sourceKey) as { id: string } | undefined
      if (existing) {
        const row = this.db
          .prepare(
            `SELECT m.*, p.code AS to_project_code FROM mission_messages m
             LEFT JOIN mission_threads t ON t.id = m.to_thread_id
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE m.id = ?`,
          )
          .get(existing.id) as unknown as MessageRow
        return mapMessage(row)
      }
    }
    this.db
      .prepare(
        `INSERT INTO mission_messages(
          id, mission_id, thread_id, author_type, author_name, to_thread_id, type, topic,
          body, artifact_id, parent_id, source_key, context_json, state, requires_human,
          round, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.missionId,
        input.threadId ?? null,
        input.authorType,
        input.authorName,
        input.toThreadId ?? null,
        input.type,
        input.topic ?? null,
        input.body,
        input.artifactId ?? null,
        input.parentId ?? null,
        input.sourceKey ?? null,
        input.context ? JSON.stringify(input.context) : null,
        state,
        input.requiresHuman ? 1 : 0,
        input.round,
        now,
        state === 'resolved' ? now : null,
      )
    if (input.parentId && (input.type === 'answer' || input.type === 'decision')) {
      // A note, a stale answer or another mission's message must never reset an
      // active thread. Escalations are resolved only by the dedicated inbox path.
      const parent = this.db.prepare(`UPDATE mission_messages SET state = 'resolved', resolved_at = ?
        WHERE id = ? AND mission_id = ? AND state = 'pending' AND type = 'question'
        AND (to_thread_id IS NULL OR to_thread_id = ? OR ? = 'human')
        AND (requires_human = 0 OR ? = 'human')
        AND (? = 1 OR NOT EXISTS (SELECT 1 FROM collaboration_cases WHERE question_message_id = mission_messages.id)) RETURNING thread_id`)
        .get(now, input.parentId, input.missionId, input.threadId ?? null, input.authorType, input.authorType, input.deferResume ? 1 : 0) as
        { thread_id: string | null } | undefined
      if (parent?.thread_id && !input.deferResume) void this.resumeAfterAnswers(parent.thread_id)
    }
    const row = this.db
      .prepare(
        `SELECT m.*, p.code AS to_project_code FROM mission_messages m
         LEFT JOIN mission_threads t ON t.id = m.to_thread_id
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE m.id = ?`,
      )
      .get(id) as unknown as MessageRow
    const message = mapMessage(row)
    this.events.emit(
      'collaboration.message',
      message,
      { missionId: input.missionId },
    )
    return message
  }

async resumeAfterAnswers(threadId: string): Promise<void> {
    const open = Number(
      (
        this.db
          .prepare(
            "SELECT COUNT(*) AS count FROM mission_messages WHERE thread_id = ? AND type = 'question' AND state = 'pending'",
          )
          .get(threadId) as { count: number }
      ).count,
    )
    if (open > 0) return
    const waiting = this.db
      .prepare(
        "SELECT id, state FROM runs WHERE thread_id = ? AND turn_state = 'waiting_reply' ORDER BY turn_index DESC LIMIT 1",
      )
      .get(threadId) as { id: string; state: string } | undefined
    if (!waiting) return
    if (waiting.state === 'passed') {
      this.runs.setTurnState(waiting.id, 'completed')
    } else {
      await this.runs.completeRun(waiting.id, 'Answers received; waiting turn closed.')
    }
    this.db
      .prepare(
        `UPDATE mission_threads SET state = CASE WHEN goal_completed = 1 THEN 'completed' ELSE 'idle' END,
         updated_at = ? WHERE id = ? AND state = 'waiting_reply'`,
      )
      .run(nowIso(), threadId)
    this.emitThreadUpdated(threadId)
    this.runs.refreshMissionStatus(
      (this.db.prepare('SELECT mission_id FROM mission_threads WHERE id = ?').get(threadId) as { mission_id: string }).mission_id,
    )
  }

markStepAccepted(
    stepId: string,
    runId: string | undefined,
    acceptedBy: string,
    note: string,
  ): void {
    const step = this.db
      .prepare(
        `SELECT s.*, p.code AS project_code FROM mission_steps s
         JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
      )
      .get(stepId) as
      | {
          id: string
          mission_id: string
          project_id: string
          project_code: string
          title: string
          run_id: string | null
        }
      | undefined
    if (!step) return
    const now = nowIso()
    const acceptanceNote =
      note.trim() || `步骤结果满足接受条件（${acceptedBy}）。`
    this.sqlUpdateStep(stepId, {
      state: 'done',
      progress: 100,
      ...(runId ? { run_id: runId } : {}),
      acceptance_state: 'accepted',
      acceptance_note: acceptanceNote,
      accepted_at: now,
      accepted_by: acceptedBy,
    })
    const mapped: MissionStep = {
      id: step.id,
      missionId: step.mission_id,
      planId: '',
      projectId: step.project_id,
      projectCode: step.project_code,
      title: step.title,
      description: '',
      state: 'done',
      dependsOn: [],
      acceptance: [],
      acceptanceState: 'accepted',
      acceptanceChecks: [],
      acceptanceNote,
      acceptedAt: now,
      acceptedBy,
      orderIndex: 0,
      progress: 100,
      ...(step.run_id ? { runId: step.run_id } : {}),
      createdAt: now,
      updatedAt: now,
    }
    this.upsertProgress(
      mapped,
      'accepted',
      100,
      `步骤已接受：${step.title}`,
      runId ?? step.run_id ?? undefined,
    )
    this.events.emit(
      'step.updated',
      {
        missionId: step.mission_id,
        stepId,
        state: 'done',
        progress: 100,
        acceptanceState: 'accepted',
      },
      { missionId: step.mission_id },
    )
    void this.advanceSteps(step.mission_id).catch((error) => {
      this.logger.error({ err: error, missionId: step.mission_id }, 'Step advancement failed')
    })
  }

markPlanAligned(missionId: string, planId: string): void {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled' || mission.phase === 'completed') return
    const now = nowIso()
    this.db
      .prepare(
        "UPDATE mission_plan_acks SET state = 'accepted', updated_at = ? WHERE plan_id = ? AND state != 'accepted'",
      )
      .run(now, planId)
    this.db
      .prepare("UPDATE mission_plans SET state = 'aligned', updated_at = ? WHERE id = ?")
      .run(now, planId)
    this.db
      .prepare(
        "UPDATE mission_interfaces SET state = 'aligned', updated_at = ? WHERE plan_id = ? AND state = 'proposed'",
      )
      .run(now, planId)
    this.db
      .prepare(
        "UPDATE missions SET plan_id = ?, phase = 'planned', status = 'planned', updated_at = ? WHERE id = ?",
      )
      .run(planId, now, missionId)
    this.events.emit('plan.updated', { missionId, planId, state: 'aligned' }, { missionId })
    this.createMessage({
      missionId,
      threadId: undefined,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: undefined,
      type: 'note',
      topic: `plan-aligned:${planId}`,
      body: '协作计划已完成对齐，可以启动实现。',
      requiresHuman: false,
      round: 0,
      sourceKey: `plan-aligned:${planId}`,
    })
    this.runs.refreshMissionStatus(missionId)
  }
}
