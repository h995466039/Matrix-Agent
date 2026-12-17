import { CollaborationDomain, type CollaborationContext } from './domain.js'
import { revalidationForPlan } from './direction-receipts.js'
import { assignmentBlocked, hasAssignmentStart } from '../assignment-gates.js'
import { deliveryInputs, verificationDigest } from './delivery.js'
import { missionAssignment } from '../assignment-store.js'
import type { MissionPlanService } from './plans.js'
import { currentPlan, insertVerification, listInterfaces, listSteps, listVerifications, sqlUpdateStep, upsertProgress } from './steps-store.js'
import { nowIso, parseJson } from '../util.js'
import type { MissionPlan, MissionStep, MissionThread, MissionVerification } from '../types.js'
import { MissionRowLite, stepIsSettled, text } from './shared.js'

/**
 * Verification rounds: after steps pass, participating repositories get a
 * read-only verify turn, and failures reopen the responsible steps.
 */
export interface MissionVerificationPort {
  startVerification(missionId: string, trigger?: string): void
  finalizeVerification(missionId: string): void
}

export class MissionVerificationService extends CollaborationDomain {
  private readonly verificationQueueRunning = new Set<string>()

  constructor(
    ctx: CollaborationContext,
    private readonly plans: Pick<MissionPlanService, 'createTurn' | 'invalidateDependentSteps'>,
  ) {
    super(ctx)
  }

  private hasActiveVerify(missionId: string) {
    return this.verificationQueueRunning.has(missionId) || Boolean(this.db.prepare(
      `SELECT 1 FROM runs WHERE mission_id = ? AND turn_kind = 'verify'
       AND state NOT IN ('completed','passed','failed','canceled','blocked') LIMIT 1`,
    ).get(missionId))
  }

startVerification(missionId: string): void {
    if (assignmentBlocked(this.db, missionId)) return
    const { phase } = this.missionRow(missionId)
    if (phase === 'canceled' || phase === 'completed') return
    const plan = currentPlan(this.db, missionId)
    if (!plan || plan.state !== 'aligned') return
    const steps = listSteps(this.db, missionId).filter((step) => step.planId === plan.id)
    if (
      steps.length === 0 ||
      !steps.every((step) => stepIsSettled(step))
    ) {
      return
    }
    const existing = listVerifications(this.db, missionId).filter(
      (item) => item.planId === plan.id,
    )
    if (this.hasActiveVerify(missionId)) return
    if (existing.length > 0) {
      // Restart after the last turn was recorded but before aggregation.
      if (phase === 'verifying') this.finalizeVerification(missionId)
      return
    }
    this.db
      .prepare("UPDATE missions SET phase = 'verifying', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    void this.dispatchVerificationTurns(missionId, plan, steps).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Verification dispatch failed')
    })
  }

async dispatchVerificationTurns(
    missionId: string,
    plan: MissionPlan,
    steps: MissionStep[],
  ): Promise<void> {
    if (this.verificationQueueRunning.has(missionId)) return
    this.verificationQueueRunning.add(missionId)
    try {
      const mission = this.missionRow(missionId)
      const threads = this.listThreads(missionId)
      const participants = [...new Set(steps.map((step) => step.projectCode.toUpperCase()))]
      for (const projectCode of participants) {
        if (this.missionRow(missionId).phase !== 'verifying' || currentPlan(this.db, missionId)?.id !== plan.id) return
        const thread = threads.find(
          (item) => item.projectCode.toUpperCase() === projectCode,
        )
        if (!thread || this.hasUnfinishedTurn(thread.id)) continue
        try {
          await this.plans.createTurn(missionId, thread.id, {
            kind: 'verify',
            task: `Verify ${projectCode}`.slice(0, 200),
            prompt: this.buildVerificationPrompt(mission, plan, thread, steps),
            skipCoordinator: true,
          })
        } catch (error) {
          this.logger.warn(
            { err: error, missionId, projectCode },
            'Unable to dispatch verification turn',
          )
        }
      }
    } finally {
      this.verificationQueueRunning.delete(missionId)
    }
    // A fast participant can finish while another is still being created.
    // Check again after releasing the dispatch guard, including zero starts.
    this.finalizeVerification(missionId)
  }

buildVerificationPrompt(
    mission: MissionRowLite,
    plan: MissionPlan,
    thread: MissionThread,
    steps: MissionStep[],
  ): string {
    const ownSteps = steps.filter(
      (step) => step.projectCode.toUpperCase() === thread.projectCode.toUpperCase(),
    )
    const interfaces = listInterfaces(this.db, mission.id).filter(
      (item) =>
        item.planId === plan.id &&
        (item.fromProjectCode.toUpperCase() === thread.projectCode.toUpperCase() ||
          item.toProjectCode.toUpperCase() === thread.projectCode.toUpperCase()),
    )
    return [
      '## Collaborative verification round',
      'Do not modify product code in this turn. Run the repository verification and report evidence.',
      `Mission: ${mission.name}`,
      `Plan: v${plan.version}`,
      `Your repository: ${thread.projectCode}`,
      ownSteps.length
        ? ['Accepted steps:', ...ownSteps.map((step) => `- ${step.title}`)].join('\n')
        : '',
      interfaces.length
        ? [
            'Interfaces to verify:',
            ...interfaces.map(
              (item) =>
                `- ${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'} (owner ${item.ownerProjectCode}, contract ${item.contractChecksum ? item.contractChecksum.slice(0, 12) : 'missing'})`,
            ),
          ].join('\n')
        : '',
      'Run the repository test suite and any interface/contract checks declared by the plan.',
      'Existing behaviour (Pass-to-Pass) must stay green: run the full suite, not only the new tests.',
      'Report any protected files or behaviour that changed, and any diff outside the accepted step scope.',
      'Write `.relay/outbox.json` with:',
      '```json',
      JSON.stringify(
        {
          schemaVersion: 1,
          status: 'completed',
          verification: {
            passed: true,
            summary: 'what was verified',
            checks: [
              { label: 'tests', state: 'passed', detail: '3 passed / 0 failed' },
              { label: 'existing behaviour', state: 'passed', detail: 'regression suite green' },
              { label: 'interface contract', state: 'passed', detail: 'matches owner contract' },
              { label: 'scope', state: 'passed', detail: 'no unrelated files changed' },
            ],
          },
        },
        null,
        2,
      ),
      '```',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }

finalizeVerification(missionId: string): void {
    if (this.hasActiveVerify(missionId)) return
    const plan = currentPlan(this.db, missionId)
    if (!plan || plan.state !== 'aligned') return
    const steps = listSteps(this.db, missionId).filter((step) => step.planId === plan.id)
    if (steps.length === 0 || !steps.every((step) => stepIsSettled(step))) {
      return
    }
    const mission = this.missionRow(missionId)
    if (mission.phase !== 'verifying') return
    const assignment = missionAssignment(this.db, missionId)
    if (assignment && !hasAssignmentStart(this.db, assignment)) return
    const revalidation = revalidationForPlan(this.db, missionId, plan.id)
    this.db
      .prepare(
        "DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ? AND scope IN ('interface','integration')",
      )
      .run(missionId, plan.id)
    const checksByRepo = new Map<string, MissionVerification['checks']>()
    for (const step of steps) {
      if (!checksByRepo.has(step.projectCode)) checksByRepo.set(step.projectCode, [])
      // Revalidation requires a new verify report from every participant.
      if (revalidation) continue
      const run = step.runId
        ? (this.db
            .prepare('SELECT state, evidence_json, handoff_artifact_id FROM runs WHERE id = ?')
            .get(step.runId) as
            | { state: string; evidence_json: string; handoff_artifact_id: string | null }
            | undefined)
        : undefined
      const evidence = parseJson<{
        testsPassed?: number
        testsFailed?: number
        filesTouched?: number
      }>(run?.evidence_json ?? '', {})
      const repoChecks = checksByRepo.get(step.projectCode)!
      const waived =
        step.state === 'canceled' && step.acceptanceState === 'waived'
      repoChecks.push({
        label: `步骤完成：${step.title}`,
        state: step.state === 'done' || waived ? 'passed' : 'failed',
        detail: waived ? `step ${step.id} waived by human` : `step ${step.id}`,
      })
      repoChecks.push({
        label: '测试与变更证据',
        state:
          Number(evidence.testsFailed ?? 0) === 0 &&
          (Number(evidence.testsPassed ?? 0) > 0 || Boolean(run?.handoff_artifact_id))
            ? 'passed'
            : 'failed',
        detail: `tests ${Number(evidence.testsPassed ?? 0)} passed / ${Number(evidence.testsFailed ?? 0)} failed · files ${Number(evidence.filesTouched ?? 0)}`,
      })
    }
    const allChecks: MissionVerification['checks'] = []
    const existingRepo = listVerifications(this.db, missionId).filter(
      (item) => item.planId === plan.id && item.scope === 'repo',
    )
    for (const [projectCode, checks] of checksByRepo) {
      const reported = existingRepo.find(
        (item) => item.subject.toUpperCase() === projectCode.toUpperCase(),
      )
      let state = reported?.state
      let detail = reported?.summary
      if (!state) {
        if (revalidation) {
          state = 'needs_human'
          detail = '缺少本轮仓库重验报告，不能沿用实现步骤或上轮证据。'
          checks.push({ label: '本轮仓库重验', state: 'pending', detail })
        } else {
          state = checks.every(check => check.state === 'passed') ? 'passed' : 'failed'
          detail = state === 'passed' ? '仓库实现与证据通过。' : '仓库仍存在失败的验证项。'
        }
        insertVerification(this.db, missionId, plan.id, 'repo', projectCode, state, checks, detail)
      }
      allChecks.push({
        label: `${projectCode} 仓库验证`,
        state: state === 'passed' ? 'passed' : state === 'needs_human' ? 'pending' : 'failed',
        detail: detail ?? '',
      })
    }
    const interfaces = listInterfaces(this.db, missionId).filter((edge) => edge.planId === plan.id)
    for (const item of interfaces) {
      const contractReady = Boolean(item.contractChecksum.trim())
      const passed =
        contractReady && (item.state === 'aligned' || item.state === 'frozen')
      insertVerification(this.db, 
        missionId,
        plan.id,
        'interface',
        `${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'}`,
        passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'needs_human',
        [
          {
            label: '接口状态',
            state: passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'pending',
            detail: `${item.state} · owner ${item.ownerProjectCode} · v${item.version}`,
          },
          {
            label: '契约内容',
            state: contractReady ? 'passed' : 'pending',
            detail: contractReady
              ? `${item.contractChecksum.slice(0, 12)}…`
              : '缺少契约内容',
          },
        ],
        passed
          ? '接口与契约已对齐。'
          : item.state === 'conflict'
            ? '接口契约冲突。'
            : '接口契约仍需对齐。',
      )
      allChecks.push({
        label: `${item.fromProjectCode} ↔ ${item.toProjectCode}`,
        state: passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'pending',
        detail: contractReady ? item.topic : `${item.topic} · contract missing`,
      })
    }
    if (checksByRepo.size > 1) {
      const integrationPassed = allChecks.every((check) => check.state === 'passed')
      insertVerification(this.db, 
        missionId,
        plan.id,
        'integration',
        '仓库检查汇总（非端到端联调）',
        integrationPassed ? 'passed' : 'needs_human',
        allChecks,
        integrationPassed
          ? '各仓库检查和接口契约检查均通过，未执行端到端联调。'
          : '仓库或接口契约检查仍有未通过项，未执行端到端联调。',
      )
    }
    const verified = listVerifications(this.db, missionId).filter((item) => item.planId === plan.id)
    const decision = this.kernel.classifyVerification({
      missionId,
      planId: plan.id,
      checks: allChecks,
      verificationDigest: verificationDigest(deliveryInputs(this.db, plan, steps, interfaces, verified, assignment)),
    })
    const allPassed = verified.length > 0 && verified.every((item) => item.state === 'passed')
    const now = nowIso()
    if (allPassed && decision.decision === 'passed') {
      this.db
        .prepare(
          "UPDATE missions SET phase = 'completed', status = 'completed', updated_at = ? WHERE id = ?",
        )
        .run(now, missionId)
      this.events.emitTicker({
        code: missionId,
        text: '协作任务已通过协同验证并完成。',
        textEn: 'The collaboration task passed collaborative verification and completed.',
        missionId,
      })
    } else {
      this.db
        .prepare("UPDATE missions SET phase = 'reworking', status = 'blocked', updated_at = ? WHERE id = ?")
        .run(now, missionId)
      this.reopenStepsAfterVerification(missionId, plan.id)
      // The kernel already creates a needs_human escalation with evidence.
    }
    this.events.emit('verification.updated', { missionId, planId: plan.id, allPassed }, { missionId })
    this.runs.refreshMissionStatus(missionId)
  }

reopenStepsAfterVerification(missionId: string, planId: string): void {
    const failedRepos = new Set(
      listVerifications(this.db, missionId)
        .filter(
          (item) =>
            item.planId === planId &&
            item.scope === 'repo' &&
            (item.state === 'failed' || item.state === 'needs_human'),
        )
        .map((item) => item.subject.toUpperCase()),
    )
    if (failedRepos.size === 0) return
    const steps = listSteps(this.db, missionId).filter(
      (step) => step.planId === planId,
    )
    let reopened = 0
    const reopenedIds: string[] = []
    for (const step of steps) {
      if (!failedRepos.has(step.projectCode.toUpperCase())) continue
      if (step.state !== 'done' && step.state !== 'review') continue
      const note = `协同验证未通过：仓库 ${step.projectCode} 的步骤必须返工后才能再次验证。`
      sqlUpdateStep(this.db, step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      upsertProgress(this.db, this.events, 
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
      reopened += 1
      reopenedIds.push(step.id)
    }
    if (reopened === 0) return
    this.plans.invalidateDependentSteps(
      missionId,
      planId,
      reopenedIds,
      '协同验证失败后的返工',
    )
    const revalidation = revalidationForPlan(this.db, missionId, planId)
    for (const repo of failedRepos) {
      // Keep missing/failed revalidation reports visible until a human starts
      // a new round. Single-repository failures otherwise have no visible row.
      if (!revalidation) {
        this.db.prepare(`DELETE FROM mission_verifications
          WHERE mission_id = ? AND plan_id = ? AND scope = 'repo' AND UPPER(subject) = ?`)
          .run(missionId, planId, repo)
      }
      this.kernel.recordDecision({
        missionId,
        category: 'verification',
        subjectType: 'repo',
        subjectId: repo,
        decision: 'rework',
        confidence: 0.95,
        reason: `协同验证未通过：${repo} 的步骤已退回待验收。`,
        evidence: { planId, repo, reopenedSteps: reopened },
        state: 'recorded',
      })
    }
  }
}
