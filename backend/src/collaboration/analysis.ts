import { CollaborationDomain, type CollaborationContext } from './domain.js'
import type { MissionPlanService } from './plans.js'
import type { MissionMemoryService } from './memory.js'
import type { CollaborationService } from '../collaboration-service.js'
import type { MissionDependency, MissionThread, Run, MissionPlan, MissionStep, MissionInterface, RepoAnalysis, MissionMemoryKind, MissionAnalysis, Harness, MissionPlanAck, AnalysisPlan, OutboxAnalysis, AnalysisInterface, AnalysisRelation, RelationType, OutboxDocument } from '../types.js'
import { ApiError } from '../errors.js'
import { isContractFile } from '../contracts.js'
import { nowIso, parseJson } from '../util.js'
import { buildAnalysisPrompt, buildAnswerPrompt } from './prompts.js'
import { snapshotOutbox, turnSource } from './outbox.js'
import { answerNeedsRetry, answerText, readAnswerRound } from './answer-round.js'
import { getDispatchHold } from './dispatch-control.js'
import { managedRouting } from '../coordinator-runtime/session.js'
import type { StartAuthorization } from '../assignment-types.js'
import { assertAssignmentStarted, recordAuthorizedStart } from '../assignment-gates.js'
import { assertManualDispatch } from '../coordinator-runtime/authorization.js'
import { takenOver } from '../coordinator-runtime/takeover.js'
import { listInterfaces } from './steps-store.js'
import { MAX_MESSAGE_BYTES, MissionRowLite, TurnRowLite, canonicalPair, clampText, missingAnalysis, normalizeRelationType, relationTypeLabel, text } from './shared.js'

/**
 * Analysis, alignment and answer rounds: everything that turns a mission brief
 * into repository turns, plan proposals, decisions and read-only answers.
 *
 * Cross-domain scheduling stays on the facade and is reached through the
 * `owner` port, so this module never needs to know how runs are dispatched.
 */
export class MissionAnalysisService extends CollaborationDomain {
  private readonly dispatching = new Set<string>()
  private readonly dispatchingReplies = new Set<string>()

  isDispatching(missionId: string): boolean {
    return this.dispatching.has(missionId)
  }

  constructor(
    ctx: CollaborationContext,
    private readonly plans: MissionPlanService,
    private readonly memory: MissionMemoryService,
    private readonly owner: Pick<CollaborationService, 'listEdges' | 'deleteEdge' | 'createEdge' | 'syncMissionDependencies' | 'recordProtocolWarning' | 'upsertRelations'>,
  ) {
    super(ctx)
  }

applyLegacyDependencies(
    missionId: string,
    dependencies: MissionDependency[],
  ): void {
    this.ensureThreadsForMission(missionId)
    const threads = this.listThreads(missionId)
    const threadByProject = new Map<string, MissionThread>()
    for (const thread of threads) {
      threadByProject.set(thread.projectId, thread)
      threadByProject.set(thread.projectCode.toUpperCase(), thread)
    }
    const desired = new Map<string, { fromThreadId: string; toThreadId: string }>()
    for (const dependency of dependencies) {
      const from = threadByProject.get(dependency.from) ??
        threadByProject.get(dependency.from.toUpperCase())
      const to = threadByProject.get(dependency.to) ??
        threadByProject.get(dependency.to.toUpperCase())
      if (!from || !to) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '依赖边必须指向该任务内的仓库 Thread。',
          'Dependency edges must point to threads inside this mission.',
          { from: dependency.from, to: dependency.to },
        )
      }
      if (from.id === to.id) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '依赖边不能指向自身。',
          'A dependency edge cannot point to the same thread.',
          { from: dependency.from, to: dependency.to },
        )
      }
      desired.set(`${from.id}:${to.id}`, {
        fromThreadId: from.id,
        toThreadId: to.id,
      })
    }

    const existing = this.owner.listEdges(missionId).filter(
      (edge) => edge.gate === 'upstream_passed',
    )
    const existingKeys = new Set(
      existing.map((edge) => `${edge.fromThreadId}:${edge.toThreadId}`),
    )
    for (const edge of existing) {
      if (!desired.has(`${edge.fromThreadId}:${edge.toThreadId}`)) {
        this.owner.deleteEdge(missionId, edge.id)
      }
    }
    for (const [key, edge] of desired) {
      if (!existingKeys.has(key)) {
        this.owner.createEdge(missionId, edge.fromThreadId, edge.toThreadId)
      }
    }
    this.owner.syncMissionDependencies(missionId)
  }

applyRiskGates(run: Run, thread: MissionThread): void {
    const triggers = {
      lockRelease: this.config.approvalRequired('lockRelease'),
      contractChange: this.config.approvalRequired('contractChange'),
      stagePromote: this.config.approvalRequired('stagePromote'),
      externalPush: this.config.approvalRequired('externalPush'),
    }
    let trigger: 'contractChange' | 'stagePromote' | 'externalPush' | undefined
    let reason = ''
    if (
      triggers.contractChange &&
      run.evidence.diffFiles.some((file) => Boolean(isContractFile(file.path)))
    ) {
      const contractFiles = run.evidence.diffFiles.filter((file) => Boolean(isContractFile(file.path)))
      trigger = 'contractChange'
      reason = `运行 ${run.id} 修改了 ${contractFiles.length} 个跨仓契约文件：${contractFiles
        .map((file) => file.path)
        .slice(0, 5)
        .join('、')}；等待人工审批（approval）。`
    }
    if (!trigger && (triggers.externalPush || triggers.stagePromote)) {
      const haystack = run.events
        .map((event) => `${event.text}\n${event.detail ?? ''}`)
        .join('\n')
      if (triggers.externalPush && /\bgit\s+push\b|\bgh\s+pr\s+create\b|\bnpm\s+publish\b|\bpnpm\s+publish\b|\byarn\s+publish\b/i.test(haystack)) {
        trigger = 'externalPush'
        reason = `运行 ${run.id} 的活动记录包含外部推送或发布命令。`
      } else if (
        triggers.stagePromote &&
        /\b(deploy|promote|rollout|release)\b[^\n]{0,48}\b(staging|stage|prod|production)\b/i.test(haystack)
      ) {
        trigger = 'stagePromote'
        reason = `运行 ${run.id} 的活动记录包含预发/生产晋升操作。`
      }
    }
    if (!trigger) return
    const project = this.db
      .prepare('SELECT id, code, path FROM projects WHERE id = ?')
      .get(thread.projectId) as { id: string; code: string; path: string } | undefined
    if (!project) return
    const approval = this.approvals.createRiskApproval({
      run,
      project,
      trigger,
      reason,
      evidence: [
        `运行: ${run.id} (${run.harness})`,
        `任务: ${run.task}`,
        `原因: ${reason}`,
        ...(trigger === 'contractChange'
          ? run.evidence.diffFiles
              .filter((file) => Boolean(isContractFile(file.path)))
              .map((file) => `${file.path} (+${file.additions}/-${file.deletions})`)
          : run.events
              .filter((event) => event.kind === 'tool')
              .slice(-5)
              .map((event) => `${event.text}${event.detail ? ` — ${event.detail}` : ''}`)),
      ],
      evidenceEn: [
        `Run: ${run.id} (${run.harness})`,
        `Task: ${run.taskEn || run.task}`,
        `Reason: ${reason}`,
      ],
    })
    this.runs.holdForApproval(run.id, reason, trigger)
    this.events.emit(
      'collaboration.risk_gate',
      { runId: run.id, approvalId: approval.id, trigger },
      { missionId: thread.missionId, runId: run.id },
    )
  }

async askThread(missionId: string, threadId: string, question: string): Promise<Run> {
    assertManualDispatch(this.db, missionId)
    const mission = this.missionRow(missionId)
    const thread = this.requireThreadInMission(missionId, threadId)
    if (this.hasUnfinishedTurn(thread.id)) {
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '这个仓库正在执行，请等当前回合结束后再问。',
        'This repository is busy; ask again after the current turn ends.',
        { threadId },
      )
    }
    const message = this.plans.createMessage({
      missionId,
      threadId: thread.id,
      authorType: 'human',
      authorName: 'Operator',
      toThreadId: thread.id,
      type: 'question',
      body: question,
      requiresHuman: false,
      round: 0,
      ...(mission.intent === 'ask' && mission.phase === 'draft' && !mission.space_id
        ? { sourceKey: `${missionId}:ask-round`, context: { projectIds: [thread.projectId] } }
        : {}),
    })
    if (mission.phase === 'draft') {
      this.db
        .prepare("UPDATE missions SET phase = 'analyzing', updated_at = ? WHERE id = ?")
        .run(nowIso(), missionId)
    }
    return this.startAnswerTurn(mission, thread, question, message.id)
  }

buildAlignmentPrompt(
    missionId: string,
    plan: MissionPlan,
    steps: MissionStep[],
    interfaces: MissionInterface[],
    projectCode: string,
  ): string {
    const mission = this.missionRow(missionId)
    const ownSteps = steps.filter(
      (step) => step.projectCode.toUpperCase() === projectCode.toUpperCase(),
    )
    const relevantInterfaces = interfaces.filter(
      (item) =>
        item.fromProjectCode.toUpperCase() === projectCode.toUpperCase() ||
        item.toProjectCode.toUpperCase() === projectCode.toUpperCase(),
    )
    return [
      '## Plan alignment round',
      'Do not modify code in this turn. Review the coordination plan and either accept it or request concrete changes.',
      `Mission: ${mission.name}`,
      `Plan: v${plan.version} — ${plan.summary}`,
      `Your repository: ${projectCode}`,
      '',
      'Your steps:',
      ...(ownSteps.length
        ? ownSteps.map(
            (step, index) =>
              `${index + 1}. ${step.title}${step.dependsOn.length ? ` (after ${step.dependsOn.join(', ')})` : ''}${step.acceptance.length ? ` — acceptance: ${step.acceptance.join('; ')}` : ''}`,
          )
        : ['- (no steps assigned)']),
      '',
      'Interfaces involving your repository:',
      ...(relevantInterfaces.length
        ? relevantInterfaces.map(
            (item) =>
              `- ${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'} (owner: ${item.ownerProjectCode})`,
          )
        : ['- (none)']),
      '',
      'Write `.relay/outbox.json` with:',
      '```json',
      JSON.stringify(
        {
          schemaVersion: 1,
          status: 'completed',
          planAck: {
            state: 'accepted | changes_requested',
            note: 'why you accept or what must change',
            steps: [
              {
                title: 'revised step title',
                description: 'scope and constraints',
                dependsOn: ['OTHER_REPO or step id'],
                acceptance: ['concrete acceptance criterion'],
              },
            ],
          },
        },
        null,
        2,
      ),
      '```',
      'Only request changes that are necessary for your repository to deliver safely.',
    ].join('\n')
  }

captureReconMemory(
    missionId: string,
    projectCode: string,
    report: RepoAnalysis,
  ): void {
    if (report.state === 'failed') return
    const existing = new Set(
      this.memory.listMemory(missionId).map(
        (entry) =>
          `${entry.kind}|${entry.ownerProjectCode ?? ''}|${entry.title.toLowerCase()}`,
      ),
    )
    const add = (
      kind: MissionMemoryKind,
      title: string,
      body: string,
      confidence: number,
    ) => {
      const clean = title.trim().slice(0, 240)
      if (!clean) return
      const key = `${kind}|${projectCode.toUpperCase()}|${clean.toLowerCase()}`
      if (existing.has(key)) return
      existing.add(key)
      try {
        this.memory.createMemory(missionId, {
          kind,
          title: clean,
          body,
          ownerProjectCode: projectCode,
          source: 'agent',
          confidence,
          state: kind === 'question' ? 'open' : 'confirmed',
        })
      } catch (error) {
        this.logger.warn(
          { err: error, missionId, projectCode, title: clean },
          'Unable to capture recon memory',
        )
      }
    }
    for (const question of report.questions.slice(0, 8)) {
      add('question', question, 'Raised by the repository analysis round.', 0.5)
    }
    for (const risk of report.risks.slice(0, 8)) {
      add('finding', risk, 'Risk observed during repository analysis.', 0.55)
    }
  }

async dispatchAnalysisRound(
    missionId: string,
    initial: MissionAnalysis,
  ): Promise<Run[]> {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled' || mission.status === 'canceled' || this.isDispatching(missionId)) return []
    const threads = this.listThreads(missionId)
    const byCode = new Map(
      threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
    )
    const candidates = initial.candidates
      .map((candidate) => ({
        ...candidate,
        projectCode: candidate.projectCode.toUpperCase(),
      }))
    const running: MissionAnalysis = {
      ...initial,
      state: 'running',
      candidates,
      reports: initial.reports ?? [],
      updatedAt: nowIso(),
    }
    const dispatched: Run[] = []
    const errors: string[] = []
    this.dispatching.add(missionId)
    try {
      this.writeAnalysis(missionId, running)
      for (const candidate of missingAnalysis(running)) {
        if (this.missionRow(missionId).phase === 'canceled' || getDispatchHold(this.db, missionId)) break
        const thread = byCode.get(candidate.projectCode)
        if (!thread || this.hasUnfinishedTurn(thread.id)) continue
        try {
          const run = await this.plans.createTurn(missionId, thread.id, {
            kind: 'analysis',
            task: `Analyze impact: ${mission.name}`.slice(0, 200),
            prompt: buildAnalysisPrompt(mission, thread, candidates, candidate.focus),
            skipCoordinator: true,
          })
          dispatched.push(run)
        } catch (error) {
          errors.push(`${candidate.projectCode}：${String(error instanceof Error ? error.message : error).slice(0, 400)}`)
          this.logger.warn({ err: error, missionId, threadId: thread.id }, 'Unable to dispatch repository analysis turn')
        }
      }
    } finally {
      this.dispatching.delete(missionId)
    }
    const current = this.missionRow(missionId)
    if (current.phase === 'canceled') return dispatched
    if (errors.length) {
      this.writeAnalysis(missionId, { ...this.readAnalysis(current), reason: `派发失败：${errors.join('；')}` })
    }
    await this.maybeFinalizeAnalysis(missionId)
    return dispatched
  }

private nextPendingReply(thread: MissionThread): string | undefined {
    // A broadcast is local to its mission. Operator directions are durable
    // context for subsequent turns, never a reason to spawn paid work.
    const row = this.db.prepare(`SELECT id FROM mission_messages
      WHERE mission_id = ? AND (to_thread_id = ? OR to_thread_id IS NULL)
        AND seq > ? AND (thread_id IS NULL OR thread_id <> ?)
        AND requires_human = 0 AND (source_key IS NULL OR source_key NOT LIKE 'control:%')
        AND ((type = 'question' AND state = 'pending') OR (type IN ('answer','decision') AND state = 'resolved'))
        AND NOT EXISTS (SELECT 1 FROM runs reply JOIN coordinator_sessions session ON session.mission_id = reply.mission_id
          WHERE reply.thread_id = ? AND reply.trigger_message_id = mission_messages.id AND reply.turn_kind = 'reply'
          AND reply.state NOT IN ('failed','canceled'))
      ORDER BY seq ASC LIMIT 1`).get(thread.missionId, thread.id, thread.lastSeenSeq, thread.id, thread.id) as { id: string } | undefined
    return row?.id
  }

  dispatchPendingReplies(missionId: string): void {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled' || mission.phase === 'completed' || mission.intent !== 'build') return
    for (const thread of this.listThreads(missionId)) {
      if (!['idle', 'completed', 'waiting_reply'].includes(thread.state)) continue
      if (this.hasUnfinishedTurn(thread.id)) continue
      const pending = this.nextPendingReply(thread)
      if (pending) this.maybeDispatchReply(thread.id, pending)
    }
  }

async dispatchProjects(
    missionId: string,
    input: {
      projectIds: string[]
      mode?: 'analysis' | 'work'
      task: string
      taskEn?: string
      prompt: string
      harness?: Harness
      agentId?: string
    },
  ): Promise<{
    runs: Run[]
    errors: Array<{ projectId: string; message: string }>
  }> {
    assertManualDispatch(this.db, missionId)
    if (input.mode !== 'analysis') assertAssignmentStarted(this.db, missionId, { projectId: input.projectIds[0] ?? '' })
    this.ensureThreadsForMission(missionId)
    const threads = this.listThreads(missionId)
    const projectIds = input.projectIds.length
      ? input.projectIds
      : parseJson<string[]>(this.missionRow(missionId).project_ids_json, [])
    const runs: Run[] = []
    const errors: Array<{ projectId: string; message: string }> = []
    for (const projectId of new Set(projectIds)) {
      const thread = threads.find((item) => item.projectId === projectId)
      if (!thread) {
        errors.push({ projectId, message: '项目不在该协作任务中。' })
        continue
      }
      try {
        const run = await this.plans.createTurn(missionId, thread.id, {
          kind: input.mode === 'analysis' ? 'analysis' : 'work',
          task: input.task,
          taskEn: input.taskEn,
          prompt: input.prompt,
          ...(input.harness ? { harness: input.harness } : {}),
          ...(input.agentId ? { agentId: input.agentId } : {}),
          skipCoordinator: true,
        })
        runs.push(run)
      } catch (error) {
        errors.push({
          projectId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { runs, errors }
  }

async finalizeAlignmentTurn(
    run: Run,
    thread: MissionThread,
    turnRow: TurnRowLite | undefined,
    outbox: OutboxDocument | null = snapshotOutbox(this.db, run, (source, detail) => this.owner.recordProtocolWarning(source, detail)),
  ): Promise<void> {
    const plan = this.plans.currentPlan(run.missionId)
    const expectedVersion = Number(run.task.match(/Align plan v(\d+)/)?.[1] ?? 0)
    if (!plan || (expectedVersion > 0 && plan.version !== expectedVersion)) {
      this.db
        .prepare("UPDATE mission_threads SET state = 'idle', updated_at = ? WHERE id = ?")
        .run(nowIso(), thread.id)
      this.emitThreadUpdated(thread.id)
      this.runs.setTurnState(run.id, 'completed')
      await this.runs.completeRun(run.id, 'Plan alignment superseded by a newer plan.', run.attempt)
      return
    }
    const ack = outbox?.planAck
    const failed = run.state === 'failed' || run.state === 'canceled'
    const state: MissionPlanAck['state'] = failed
      ? 'pending'
      : ack?.state === 'changes_requested'
        ? 'changes_requested'
        : 'accepted'
    this.db
      .prepare(
        `UPDATE mission_plan_acks SET state = ?, note = ?, revised_steps_json = ?, updated_at = ?
         WHERE plan_id = ? AND thread_id = ?`,
      )
      .run(
        state,
        clampText(ack?.note ?? '', MAX_MESSAGE_BYTES),
        JSON.stringify((ack?.steps ?? []).slice(0, 12)),
        nowIso(),
        plan.id,
        thread.id,
      )
    this.kernel.recordDecision({
      missionId: run.missionId,
      category: 'plan_alignment',
      subjectType: 'plan_ack',
      subjectId: plan.id,
      decision: failed ? 'needs_human' : state,
      confidence: failed ? 0.95 : ack ? 0.9 : 0.6,
      reason: failed
        ? `${thread.projectCode} 的方案对齐回合失败，需人工处理。`
        : ack?.note?.trim() ||
          (state === 'accepted'
            ? `${thread.projectCode} 接受计划 v${plan.version}。`
            : `${thread.projectCode} 请求修改计划 v${plan.version}。`),
      evidence: { projectCode: thread.projectCode, state, runState: run.state },
      state: failed || state === 'changes_requested' ? 'needs_human' : 'recorded',
    })
    this.plans.createMessage({
      missionId: run.missionId,
      threadId: thread.id,
      authorType: 'agent',
      authorName: `${run.harness} ${thread.role}`,
      toThreadId: undefined,
      type: 'note',
      topic: `plan-ack:${plan.id}`,
      body: clampText(
        `${thread.projectCode} ${state === 'accepted' ? '接受' : '请求修改'}计划 v${plan.version}${
          ack?.note ? `：${ack.note}` : ''
        }`,
        MAX_MESSAGE_BYTES,
      ),
      requiresHuman: state === 'changes_requested',
      round: 0,
      sourceKey: `${turnSource(run)}:plan-ack`,
    })
    this.db
      .prepare("UPDATE mission_threads SET state = 'idle', updated_at = ? WHERE id = ?")
      .run(nowIso(), thread.id)
    this.emitThreadUpdated(thread.id)
    this.runs.setTurnState(run.id, failed ? 'failed' : 'completed')
    if (!failed) {
      await this.runs.completeRun(run.id, 'Plan alignment recorded.', run.attempt)
    }
    if (turnRow?.delivery_cursor) {
      this.db
        .prepare('UPDATE mission_threads SET last_seen_seq = ? WHERE id = ?')
        .run(Number(turnRow.delivery_cursor), thread.id)
    }
    const acks = this.listAcks(plan.id)
    if (acks.every((item) => item.state === 'accepted')) {
      this.plans.markPlanAligned(run.missionId, plan.id)
      return
    }
    // Wait for every participant to finish the alignment round before revising.
    if (acks.some((item) => item.state === 'pending')) return
    const revisions = acks.filter(
      (item) => item.state === 'changes_requested' && item.revisedSteps.length > 0,
    )
    if (revisions.length > 0) {
      const planCount = Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS count FROM mission_plans WHERE mission_id = ?')
            .get(run.missionId) as { count: number }
        ).count,
      )
      if (planCount < 3) {
        this.revisePlanFromAcks(run.missionId, plan, revisions)
      }
    }
  }

async finalizeAnalysisTurn(
    run: Run,
    thread: MissionThread,
    turnRow: TurnRowLite | undefined,
    outbox: OutboxDocument | null = snapshotOutbox(this.db, run, (source, detail) => this.owner.recordProtocolWarning(source, detail)),
  ): Promise<void> {
    const mission = this.missionRow(run.missionId)
    const analysis = this.readAnalysis(mission)
    const raw = outbox?.analysis ?? null
    const failed = ['failed', 'canceled'].includes(run.state) || outbox?.status === 'failed' ||
      (!raw && !outbox?.summary?.trim() && !run.engineResult?.trim())
    const previous = analysis.reports.find(
      (report) => report.projectCode.toUpperCase() === thread.projectCode.toUpperCase(),
    )
    const report: RepoAnalysis = {
      threadId: thread.id,
      projectCode: thread.projectCode,
      projectName: thread.projectName,
      runId: run.id,
      involved: raw?.involved !== undefined ? Boolean(raw.involved) : !failed,
      confidence: raw?.confidence?.trim() || (raw ? 'medium' : 'low'),
      summary: failed
        ? run.blockedReason || outbox?.summary || '未收到可用的分析结果，请补派该仓库。'
        : raw?.summary?.trim() ||
        outbox?.summary?.trim() ||
        run.engineResult?.trim() ||
        run.result.summary?.trim() ||
        run.lastEvent?.trim() ||
        'Analysis completed without a summary.',
      scope: (raw?.scope ?? []).map((item) => item.trim()).filter(Boolean).slice(0, 20),
      interfaces: this.normalizeAnalysisInterfaces(mission, raw, thread.projectCode),
      steps: (raw?.steps ?? []).slice(0, 12),
      relations: this.normalizeAnalysisRelations(mission, raw, thread.projectCode),
      questions: (raw?.questions ?? []).map((item) => item.trim()).filter(Boolean).slice(0, 20),
      risks: (raw?.risks ?? []).map((item) => item.trim()).filter(Boolean).slice(0, 20),
      state: failed ? 'failed' : 'reported',
      createdAt: previous?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    this.db
      .prepare('UPDATE runs SET analysis_json = ? WHERE id = ?')
      .run(JSON.stringify(report), run.id)
    const reports = [
      ...analysis.reports.filter(
        (item) => item.projectCode.toUpperCase() !== thread.projectCode.toUpperCase(),
      ),
      report,
    ]
    const next: MissionAnalysis = {
      ...analysis,
      state: mission.phase === 'analyzing' && ['planning', 'blocked'].includes(analysis.state) ? 'running' : analysis.state,
      reports,
      updatedAt: nowIso(),
    }
    this.writeAnalysis(run.missionId, next)
    this.replaceAnalysisRelationsForProject(
      run.missionId,
      thread.projectCode,
      report.relations,
    )
    this.captureReconMemory(run.missionId, thread.projectCode, report)
    // Route actual proposals, never fabricate a reply on behalf of the peer.
    // Explicit outbox messages on the same subject take precedence.
    if (!failed && report.interfaces.length) {
      const peers = this.listThreads(mission.id)
      report.interfaces.forEach((item, index) => {
        const peer = peers.find(candidate => candidate.projectCode.toUpperCase() === item.projectCode.toUpperCase())
        if (!peer || !item.expectation.trim() || outbox?.messages?.some(m =>
          m.to.toUpperCase() === item.projectCode.toUpperCase() && (m.topic === item.topic || m.body === item.expectation))) return
        this.plans.createMessage({
          missionId: mission.id, threadId: thread.id, toThreadId: peer.id, authorType: 'system', authorName: 'Relay',
          type: 'note', topic: item.topic || '接口对接', body: clampText(item.expectation, MAX_MESSAGE_BYTES),
          round: 0, requiresHuman: false, sourceKey: `proposal:${turnSource(run)}:${index}`,
          context: { origin: 'proposal', direction: item.direction, runId: run.id },
        })
      })
    }
    if (failed || report.involved) {
      this.db
        .prepare("UPDATE mission_threads SET state = ?, updated_at = ? WHERE id = ?")
        .run(failed ? 'failed' : 'idle', nowIso(), thread.id)
    } else {
      this.db
        .prepare(
          "UPDATE mission_threads SET state = 'completed', goal_completed = 1, updated_at = ? WHERE id = ?",
        )
        .run(nowIso(), thread.id)
    }
    this.plans.createMessage({
      missionId: run.missionId,
      threadId: thread.id,
      authorType: 'agent',
      authorName: `${run.harness} ${thread.role}`,
      toThreadId: undefined,
      type: 'note',
      topic: `analysis:${thread.projectCode}`,
      body: clampText(
        `${thread.projectCode} ${failed ? '分析未完成' : report.involved ? '参与' : '不参与'}：${report.summary}${
          report.interfaces.length
            ? `\n对接：${report.interfaces
                .map((item) => `${item.projectCode}(${item.topic || 'interface'})`)
                .join('、')}`
            : ''
        }${
          report.relations.length
            ? `\n关系：${report.relations
                .map(
                  (item) =>
                    `${relationTypeLabel(item.type)} ${item.fromProjectCode}→${item.toProjectCode}${
                      item.topic ? `(${item.topic})` : ''
                    }`,
                )
                .join('、')}`
            : ''
        }`,
        MAX_MESSAGE_BYTES,
      ),
      requiresHuman: false,
      round: 0,
      sourceKey: `${turnSource(run)}:analysis`,
    })
    this.emitThreadUpdated(thread.id)
    this.runs.setTurnState(run.id, failed ? 'failed' : 'completed')
    if (!failed) {
      await this.runs.completeRun(run.id, 'Repository analysis recorded.', run.attempt)
    }
    if (turnRow?.delivery_cursor) {
      this.db
        .prepare('UPDATE mission_threads SET last_seen_seq = ? WHERE id = ?')
        .run(Number(turnRow.delivery_cursor), thread.id)
    }
    await this.maybeFinalizeAnalysis(run.missionId)
  }

async finalizeAnswerTurn(run: Run, thread: MissionThread): Promise<void> {
    const reply = run.state === 'completed' ? answerText(run.engineResult, run.result.summary) : ''
    const question = run.triggerMessageId
      ? this.db.prepare(`SELECT id, source_key FROM mission_messages
        WHERE id = ? AND mission_id = ? AND author_type = 'human' AND type = 'question'
          AND (to_thread_id = ? OR source_key = ?)`)
        .get(run.triggerMessageId, run.missionId, thread.id, `${run.missionId}:ask-round`) as { id: string; source_key: string | null } | undefined
      : this.db.prepare(`SELECT id, source_key FROM mission_messages
        WHERE mission_id = ? AND author_type = 'human' AND type = 'question' AND state = 'pending'
        AND (to_thread_id = ? OR source_key = ?) ORDER BY seq DESC LIMIT 1`)
        .get(run.missionId, thread.id, `${run.missionId}:ask-round`) as { id: string; source_key: string | null } | undefined
    if (reply) {
      this.plans.createMessage({
        missionId: run.missionId,
        threadId: thread.id,
        authorType: 'agent',
        authorName: `${run.harness} ${thread.role}`,
        type: 'note',
        body: clampText(reply, MAX_MESSAGE_BYTES),
        requiresHuman: false,
        round: 0,
        parentId: question?.id,
        sourceKey: `${turnSource(run)}:answer`,
      })
    }
    const now = nowIso()
    if (question && !question.source_key && reply) {
      this.db.prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ?").run(now, question.id)
    }
    this.runs.setTurnState(run.id, reply ? 'completed' : 'failed')
    this.db
      .prepare("UPDATE mission_threads SET state = 'idle', updated_at = ? WHERE id = ?")
      .run(now, thread.id)
    this.emitThreadUpdated(thread.id)
  }

async launchMission(missionId: string): Promise<Run[]> {
    assertManualDispatch(this.db, missionId)
    this.ensureThreadsForMission(missionId)
    const threads = this.listThreads(missionId)
    const created: Run[] = []
    for (const thread of threads) {
      if (thread.state === 'escalated' || thread.state === 'active' || thread.state === 'review') continue
      if (this.hasUnfinishedTurn(thread.id)) continue
      const goal = thread.currentGoal || thread.initialTask
      if (!goal.trim()) continue
      try {
        const run = await this.plans.createTurn(missionId, thread.id, {
          kind: 'work',
          task: goal.slice(0, 200),
          prompt: goal,
        })
        created.push(run)
      } catch (error) {
        // A coordinator block or a per-thread conflict must not abort the
        // remaining threads of the launch.
        this.logger.warn(
          { err: error, missionId, threadId: thread.id },
          'Skipping thread during mission launch',
        )
      }
    }
    return created
  }

listAcks(planId: string): MissionPlanAck[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, p.code AS project_code
         FROM mission_plan_acks a JOIN projects p ON p.id = a.project_id
         WHERE a.plan_id = ? ORDER BY p.code ASC`,
      )
      .all(planId) as Array<{
      plan_id: string
      project_id: string
      project_code: string
      thread_id: string
      state: MissionPlanAck['state']
      note: string
      revised_steps_json: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      planId: row.plan_id,
      projectId: row.project_id,
      projectCode: row.project_code,
      threadId: row.thread_id,
      state: row.state,
      note: row.note,
      revisedSteps: parseJson<MissionPlanAck['revisedSteps']>(
        row.revised_steps_json,
        [],
      ),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

localAnswer(thread: MissionThread, question: string): string {
    const greeting = /halo|hello|你好|嗨|^hi\b/i.test(question.trim())
    const preview = question.trim().length > 80 ? `${question.trim().slice(0, 77)}…` : question.trim()
    if (greeting) {
      return `halo — 我是 ${thread.projectCode} 仓库的 ${thread.role}。`
    }
    const zh = /[\u4e00-\u9fff]/.test(question)
    return zh
      ? `收到：「${preview}」。我是 ${thread.projectCode} 仓库的 ${thread.role}，本轮使用本地快速回复，未读取代码。需要代码证据时请转为调研或开发。`
      : `Got it: "${preview}". I am ${thread.projectCode} (${thread.role}) replying locally without reading code. Switch to research or build when evidence is needed.`
  }

maybeDispatchReply(threadId: string, triggerMessageId: string): void {
    if (this.dispatchingReplies.has(threadId)) return
    const thread = this.getThread(threadId)
    if (['active', 'escalated', 'review'].includes(thread.state)) return
    if (this.hasUnfinishedTurn(threadId)) return
    const mission = this.missionRow(thread.missionId)
    if (mission.phase === 'canceled' || mission.phase === 'completed' || mission.intent !== 'build') return
    if (takenOver(this.db, thread.missionId, thread.projectId)) return
    const pending = this.nextPendingReply(thread)
    if (!pending) return
    const managed = !!this.db.prepare('SELECT 1 FROM coordinator_sessions WHERE mission_id = ?').get(thread.missionId)
    const turnCount = Number(
      (
        this.db.prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id = ?').get(threadId) as {
          count: number
        }
      ).count,
    )
    if (turnCount >= thread.turnBudget + thread.roundGrants * 2) {
      this.plans.escalate({
        missionId: thread.missionId,
        threadId,
        reason: 'turn_budget',
        body: `Thread ${thread.role} exhausted its turn budget.`,
      })
      return
    }
    if (managed) this.dispatchingReplies.add(threadId)
    void this.plans.createTurn(thread.missionId, threadId, {
      kind: 'reply',
      task: '回答协作消息',
      prompt: 'Read the unread collaboration messages. Respond to questions using an answer with the original parentId. Do not modify product code. Do not send acknowledgement loops.',
      triggerMessageId: managed ? pending : triggerMessageId,
      skipCoordinator: true,
    }).catch((error) => {
      this.logger.warn({ err: error, threadId }, 'Unable to auto-dispatch reply turn')
    }).finally(() => {
      if (managed) this.dispatchingReplies.delete(threadId)
    })
  }

async maybeFinalizeAnalysis(missionId: string): Promise<void> {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled' || this.isDispatching(missionId)) return
    const analysis = this.readAnalysis(mission)
    if (analysis.state !== 'running' || analysis.candidates.length === 0) return
    const missing = missingAnalysis(analysis)
    if (missing.length) {
      const active = this.db.prepare(`SELECT 1 FROM runs WHERE mission_id = ? AND turn_kind = 'analysis'
        AND (state IN ('queued','running','waiting','paused','blocked') OR turn_state IN ('queued','running')) LIMIT 1`).get(missionId)
      if (active) return
      const failures = analysis.reports.filter(report => report.state === 'failed')
        .map(report => `${report.projectCode}：${report.summary.slice(0, 400)}`)
      if (analysis.reason?.startsWith('派发失败：')) failures.push(analysis.reason)
      const reason = [`仍缺少 ${missing.map(candidate => candidate.projectCode).join('、')} 的有效分析。`, ...failures].join(' ')
      this.db.prepare("UPDATE missions SET status = 'blocked', updated_at = ? WHERE id = ?").run(nowIso(), missionId)
      this.writeAnalysis(missionId, { ...analysis, state: 'blocked', reason, updatedAt: nowIso() })
      return
    }
    const byCode = new Map(
      analysis.reports.map((report) => [report.projectCode.toUpperCase(), report]),
    )
    const threads = this.listThreads(missionId)
    const threadByCode = new Map(
      threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
    )
    const participants = new Set<string>()
    const warnings: string[] = []
    const interfaces = new Map<
      string,
      { from: string; to: string; topic: string; expectation: string }
    >()
    for (const report of analysis.reports) {
      if (report.state === 'failed') continue
      if (report.involved) participants.add(report.projectCode)
      for (const item of report.interfaces) {
        const targetCode = item.projectCode.toUpperCase()
        if (targetCode === report.projectCode.toUpperCase()) continue
        const targetThread = threadByCode.get(targetCode)
        if (!targetThread) {
          warnings.push(`${report.projectCode} 请求与未知仓库 ${item.projectCode} 对接。`)
          continue
        }
        const sourceThread = threadByCode.get(report.projectCode.toUpperCase())
        if (!sourceThread) continue
        const target = byCode.get(targetCode)
        if (target && !target.involved) {
          warnings.push(
            `${report.projectCode} 需要 ${item.projectCode} 对接，但后者判定不参与，已升级人工裁决。`,
          )
          this.plans.escalate({
            missionId,
            threadId: sourceThread.id,
            reason: 'interface_conflict',
            body: `${report.projectCode} 需要与 ${item.projectCode} 对接（${item.topic || '接口'}），但 ${item.projectCode} 声明不参与本任务。请裁决是否强制 ${item.projectCode} 参与。`,
            suggestedOptions: ['include-target', 'respect-decision'],
          })
        }
        participants.add(report.projectCode)
        if (!target || target.involved) participants.add(item.projectCode)
        const ordered = [report.projectCode, item.projectCode].sort((left, right) =>
          left.localeCompare(right),
        )
        const key = `${ordered[0]}::${ordered[1]}::${item.topic}`
        const existing = interfaces.get(key)
        interfaces.set(key, {
          from: ordered[0]!,
          to: ordered[1]!,
          topic: item.topic,
          expectation: existing?.expectation || item.expectation,
        })
        const fromThread = threadByCode.get(ordered[0]!)
        const toThread = threadByCode.get(ordered[1]!)
        if (fromThread && toThread) {
          this.owner.createEdge(missionId, fromThread.id, toThread.id, 'interface')
        }
      }
    }
    const analysisRelations = analysis.reports.flatMap((report) => report.relations ?? [])
    for (const report of analysis.reports) {
      if (report.relations?.length) {
        this.owner.upsertRelations(missionId, report.relations, 'analysis')
      }
    }
    const relationTypes = new Set(analysisRelations.map((relation) => relation.type))
    const planInterfaces = [...interfaces.values()]
    const noOwners = !participants.size && !!managedRouting(this.db, missionId)
    const plan: AnalysisPlan = {
      summary: participants.size
        ? `${participants.size} 个仓库参与；${planInterfaces.length} 条跨仓库对接关系；识别到 ${relationTypes.size} 类仓库关系。${
            warnings.length ? ` ${warnings.length} 条提示待处理。` : ''
          }`
        : noOwners ? '没有项目认领目标，未完成任务。请核对需求和参与范围。' : '没有仓库声明与该任务相关，任务可结束。',
      participants: [...participants].sort(),
      skipped: analysis.reports
        .filter((report) => !report.involved && report.state !== 'failed')
        .map((report) => report.projectCode)
        .sort(),
      interfaces: planInterfaces,
      warnings,
      createdAt: nowIso(),
    }
    const blocked = noOwners || warnings.some((warning) => warning.includes('升级人工裁决'))
    const complete: MissionAnalysis = {
      ...analysis,
      state: blocked ? 'blocked' : 'complete',
      ...(noOwners ? { reason: plan.summary } : {}),
      plan,
      updatedAt: nowIso(),
    }
    this.writeAnalysis(missionId, complete)
    const now = nowIso()
    const readOnlyIntent =
      mission.intent === 'research' ||
      mission.intent === 'test' ||
      mission.intent === 'review' ||
      mission.intent === 'coordinate'
    const readOnlyLabel =
      mission.intent === 'test'
        ? '测试侦察完成'
        : mission.intent === 'review'
          ? '审查侦察完成'
          : mission.intent === 'coordinate'
            ? '协调分析完成'
            : '调研完成'
    const createdPlan =
      !readOnlyIntent && participants.size
        ? this.plans.createPlanFromAnalysis(missionId, complete)
        : undefined
    if (createdPlan) {
      this.kernel.classifyPlanAlignment({
        missionId,
        planId: createdPlan.id,
        reports: complete.reports,
        interfaces: planInterfaces.map((item) => ({
          from: item.from,
          to: item.to,
          topic: item.topic,
        })),
      })
    }
    const nextPhase = noOwners ? 'analyzing' : createdPlan ? 'aligning' : 'completed'
    const nextStatus = noOwners ? 'blocked' : readOnlyIntent
      ? 'completed'
      : participants.size
        ? blocked
          ? 'blocked'
          : 'planned'
        : 'completed'
    this.db
      .prepare(
        `UPDATE missions SET phase = ?, status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(nextPhase, nextStatus, now, missionId)
    // A single repository may align synchronously. Never overwrite its planned
    // phase with the earlier aligning phase after that has happened.
    if (createdPlan && !blocked) {
      void this.requestPlanAlignment(missionId, createdPlan.id).catch((error) => {
        this.logger.warn(
          { err: error, missionId, planId: createdPlan.id },
          'Unable to start plan alignment',
        )
      })
    }
    this.plans.createMessage({
      missionId,
      threadId: undefined,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: undefined,
      type: 'note',
      topic: readOnlyIntent ? `${mission.intent}-report` : 'analysis-plan',
      body: clampText(
        `${readOnlyIntent ? readOnlyLabel : '分析完成'}：${plan.summary}\n参与：${plan.participants.join('、') || '无'}\n不参与：${plan.skipped.join('、') || '无'}${
          plan.warnings.length ? `\n提示：${plan.warnings.join('；')}` : ''
        }`,
        MAX_MESSAGE_BYTES,
      ),
      requiresHuman: false,
      round: 0,
      sourceKey: `${readOnlyIntent ? `${mission.intent}-report` : 'analysis-plan'}:${missionId}`,
    })
    this.events.emitTicker({
      code: mission.code,
      text: `${readOnlyIntent ? readOnlyLabel : '仓库分析完成'}：${plan.summary}`,
      textEn: `${readOnlyIntent ? 'Read-only report' : 'Repository analysis'} finished: ${plan.summary}`,
      missionId,
    })
    this.runs.refreshMissionStatus(missionId)
  }

normalizeAnalysisInterfaces(
    mission: MissionRowLite,
    raw: OutboxAnalysis | null,
    sourceProjectCode: string,
  ): AnalysisInterface[] {
    if (!raw?.interfaces?.length) return []
    const projectCodes = new Set(
      this.listThreads(mission.id).map((thread) => thread.projectCode.toUpperCase()),
    )
    const seen = new Set<string>()
    const result: AnalysisInterface[] = []
    for (const item of raw.interfaces.slice(0, 20)) {
      const projectCode = (item.project ?? '').trim().toUpperCase()
      if (!projectCode || !projectCodes.has(projectCode)) continue
      if (projectCode === sourceProjectCode.toUpperCase()) continue
      const topic = (item.topic ?? '').trim()
      const key = `${projectCode}:${topic}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        projectCode,
        topic,
        expectation: (item.expectation ?? '').trim(),
        direction:
          item.direction === 'provides' || item.direction === 'consumes'
            ? item.direction
            : 'both',
        contract: item.contract ?? '',
        version: item.version ?? 1,
      })
    }
    return result
  }

normalizeAnalysisRelations(
    mission: MissionRowLite,
    raw: OutboxAnalysis | null,
    sourceProjectCode: string,
  ): AnalysisRelation[] {
    if (!raw) return []
    const threads = this.listThreads(mission.id)
    const codes = new Set(threads.map((thread) => thread.projectCode.toUpperCase()))
    const source = sourceProjectCode.trim().toUpperCase()
    if (!codes.has(source)) return []
    const result: AnalysisRelation[] = []
    const seen = new Set<string>()
    const push = (
      fromProjectCode: string,
      toProjectCode: string,
      type: RelationType,
      topic: string,
      detail: string,
      confidence: number,
    ) => {
      const from = fromProjectCode.trim().toUpperCase()
      const to = toProjectCode.trim().toUpperCase()
      if (!from || !to || from === to) return
      if (!codes.has(from) || !codes.has(to)) return
      const [canonicalFrom, canonicalTo] = type === 'interface' ? canonicalPair(from, to) : [from, to]
      const key = `${type}:${canonicalFrom}:${canonicalTo}:${topic.toLowerCase()}`
      if (seen.has(key)) return
      seen.add(key)
      result.push({
        fromProjectCode: canonicalFrom,
        toProjectCode: canonicalTo,
        type,
        topic: topic.trim().slice(0, 120),
        detail: detail.trim().slice(0, 600),
        confidence: Math.max(0, Math.min(1, confidence)),
      })
      if (result.length >= 40) throw new Error('relation-limit')
    }

    const relationItems = raw.relations ?? []
    for (const item of relationItems.slice(0, 20)) {
      const target = (item.project ?? '').trim().toUpperCase()
      if (!target || !codes.has(target) || target === source) continue
      const type = normalizeRelationType(item.type)
      if (!type) continue
      const rawType = (item.type ?? '').trim().toLowerCase()
      let from = source
      let to = target
      if (rawType === 'child_of' || rawType === 'contained_by' || rawType === 'downstream_layer') {
        from = target
        to = source
      } else if (rawType === 'reports_to' || rawType === 'subordinate_of') {
        from = target
        to = source
      }
      try {
        push(
          from,
          to,
          type,
          item.topic ?? '',
          item.detail ?? '',
          typeof item.confidence === 'number' ? item.confidence : 0.6,
        )
      } catch {
        break
      }
    }

    // Existing interface declarations are also first-class graph relations.
    for (const item of (raw.interfaces ?? []).slice(0, 20)) {
      const target = (item.project ?? '').trim().toUpperCase()
      if (!target || !codes.has(target) || target === source) continue
      try {
        push(source, target, 'interface', item.topic ?? '', item.expectation ?? '', 0.8)
      } catch {
        break
      }
    }

    // A step that waits on another repository is a concrete dependency, even
    // when the agent did not repeat it in `relations`.
    for (const step of (raw.steps ?? []).slice(0, 12)) {
      for (const dependency of step.dependsOn ?? []) {
        const target = String(dependency).trim().toUpperCase()
        if (!target || !codes.has(target) || target === source) continue
        try {
          push(
            source,
            target,
            'dependency',
            step.title ?? '',
            step.description ?? '',
            0.7,
          )
        } catch {
          break
        }
      }
    }

    return result
  }

readAnalysis(mission: MissionRowLite): MissionAnalysis {
    const parsed = parseJson<Partial<MissionAnalysis>>(mission.analysis_json ?? '', {})
    return {
      state: parsed.state ?? 'idle',
      candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
      reports: Array.isArray(parsed.reports) ? parsed.reports : [],
      ...(parsed.plan ? { plan: parsed.plan } : {}),
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      ...(parsed.coordinatorDecision
        ? { coordinatorDecision: parsed.coordinatorDecision }
        : {}),
      ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
    }
  }

replaceAnalysisRelationsForProject(
    missionId: string,
    projectCode: string,
    relations: AnalysisRelation[],
  ): void {
    const source = projectCode.trim().toUpperCase()
    if (!source) return
    this.db
      .prepare(
        `DELETE FROM mission_relations
         WHERE mission_id = ? AND source = 'analysis'
           AND (from_project_code = ? OR to_project_code = ?)`,
      )
      .run(missionId, source, source)
    this.owner.upsertRelations(missionId, relations, 'analysis')
    this.events.emit('relation.updated', { missionId }, { missionId })
  }

async requestPlanAlignment(
    missionId: string,
    planId: string,
  ): Promise<void> {
    const plan = this.plans.currentPlan(missionId)
    if (!plan || plan.id !== planId) return
    const acks = this.listAcks(planId)
    if (acks.length === 0) {
      this.plans.markPlanAligned(missionId, planId)
      return
    }
    const interfaces = listInterfaces(this.db, missionId)
    if (acks.length === 1 && interfaces.length === 0) {
      this.plans.markPlanAligned(missionId, planId)
      return
    }
    this.db
      .prepare("UPDATE mission_plans SET state = 'aligning', updated_at = ? WHERE id = ?")
      .run(nowIso(), planId)
    this.db
      .prepare("UPDATE missions SET phase = 'aligning', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    const steps = this.plans.listSteps(missionId).filter((step) => step.planId === planId)
    for (const ack of acks) {
      if (ack.state !== 'pending') continue
      const thread = this.getThread(ack.threadId)
      if (this.hasUnfinishedTurn(thread.id)) continue
      try {
        await this.plans.createTurn(missionId, thread.id, {
          kind: 'align',
          task: `Align plan v${plan.version}`,
          prompt: this.buildAlignmentPrompt(missionId, plan, steps, interfaces, ack.projectCode),
          skipCoordinator: true,
        })
      } catch (error) {
        this.logger.warn(
          { err: error, missionId, planId, threadId: thread.id },
          'Unable to dispatch plan alignment turn',
        )
      }
    }
  }

revisePlanFromAcks(
    missionId: string,
    plan: MissionPlan,
    revisions: MissionPlanAck[],
  ): void {
    const mission = this.missionRow(missionId)
    const analysis = this.readAnalysis(mission)
    for (const revision of revisions) {
      const report = analysis.reports.find(
        (item) => item.projectCode.toUpperCase() === revision.projectCode.toUpperCase(),
      )
      if (!report) continue
      report.steps = revision.revisedSteps
    }
    this.writeAnalysis(missionId, analysis)
    const staleDecisions = this.db
      .prepare(
        `SELECT id FROM mission_decisions WHERE mission_id = ? AND category = 'plan_alignment'
         AND subject_id = ? AND state = 'needs_human'`,
      )
      .all(missionId, plan.id) as Array<{ id: string }>
    const now = nowIso()
    for (const decision of staleDecisions) {
      this.db
        .prepare("UPDATE mission_decisions SET state = 'superseded', resolved_at = ? WHERE id = ?")
        .run(now, decision.id)
      this.db
        .prepare(
          `UPDATE mission_messages SET state = 'resolved', resolved_at = ?
           WHERE mission_id = ? AND type = 'escalation' AND state = 'pending'
             AND context_json LIKE ?`,
        )
        .run(now, missionId, `%${decision.id}%`)
    }
    const next = this.plans.createPlanFromAnalysis(missionId, analysis)
    if (!next) return
    this.kernel.recordDecision({
      missionId,
      category: 'plan_alignment',
      subjectType: 'plan',
      subjectId: next.id,
      decision: 'revised',
      confidence: 0.9,
      reason: `根据仓库修订生成了计划 v${next.version}。`,
      evidence: { fromPlan: plan.id, revisions: revisions.map((item) => item.projectCode) },
    })
    void this.requestPlanAlignment(missionId, next.id).catch((error) => {
      this.logger.warn({ err: error, missionId, planId: next.id }, 'Plan revision alignment failed')
    })
  }

async startAnalysis(missionId: string): Promise<{
    analysis: MissionAnalysis
    dispatched: Run[]
  }> {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled' || mission.status === 'canceled' ||
        (mission.intent === 'build' && mission.phase === 'completed')) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '已结束的任务不能重新开始分析。',
        'This terminal mission cannot start analysis.', { missionId })
    }
    const existing = this.readAnalysis(mission)
    if (existing.state === 'planning' || existing.state === 'running') {
      return { analysis: existing, dispatched: [] }
    }
    const threads = this.ensureThreadsForMission(missionId)
    if (threads.length === 0) {
      throw new ApiError(
        409,
        'SPACE_EMPTY',
        '任务没有可分析的仓库。',
        'The task has no repositories to analyze.',
        { missionId },
      )
    }
    const projectIds = new Set(parseJson<string[]>(mission.project_ids_json, []))
    const repositories = threads
      .filter((thread) => projectIds.has(thread.projectId))
      .map((thread) => {
        const row = this.db
          .prepare('SELECT path, policy FROM projects WHERE id = ?')
          .get(thread.projectId) as { path: string; policy: string } | undefined
        return {
          code: thread.projectCode,
          name: thread.projectName,
          path: row?.path ?? '',
          policy: row?.policy ?? '',
        }
      })
    const route = managedRouting(this.db, missionId)
    if (route && mission.phase !== 'draft') {
      throw new ApiError(409, 'COORDINATOR_BLOCKED', '托管任务已选定范围，不能重新开始分析。', 'Managed analysis already started.')
    }
    const routing = route ? this.kernel.recordDecision({
      missionId, category: 'repo_routing', subjectType: 'analysis_round', source: 'model',
      decision: 'selected_repositories', confidence: 1, reason: route.summary, evidence: { candidates: route.candidates },
    }) : this.kernel.classifyRepoRouting({
      missionId,
      task: mission.name,
      brief: mission.brief,
      repositories,
    })
    const routed = (routing.evidence as {
      candidates?: Array<{ projectCode: string; focus: string }>
    }).candidates
    const analysis: MissionAnalysis = {
      state: 'planning',
      candidates:
        routed?.length
          ? routed
          : repositories.map((repo) => ({ projectCode: repo.code, focus: mission.brief })),
      reports: [],
      reason: routing.reason,
      updatedAt: nowIso(),
    }
    this.writeAnalysis(missionId, analysis)
    this.db
      .prepare(
        "UPDATE missions SET phase = 'analyzing', status = 'planned', updated_at = ? WHERE id = ?",
      )
      .run(nowIso(), missionId)

    setImmediate(() => {
      void this.dispatchAnalysisRound(missionId, analysis).catch((error) => {
        this.logger.error({ err: error, missionId }, 'Analysis dispatch failed')
      })
    })
    return { analysis, dispatched: [] }
  }

async resumeAnalysis(missionId: string): Promise<{
    analysis: MissionAnalysis
    dispatched: Run[]
  }> {
    const mission = this.missionRow(missionId)
    if (mission.intent === 'ask' || mission.phase !== 'analyzing' || mission.status === 'canceled' || getDispatchHold(this.db, missionId)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前任务不能补派分析回合。',
        'Analysis cannot be resumed in the current mission state.',
      )
    }
    const existing = this.readAnalysis(mission)
    if (existing.candidates.length === 0 || this.isDispatching(missionId)) return { analysis: existing, dispatched: [] }
    const resumed: MissionAnalysis = {
      ...existing,
      state: 'running',
      reason: undefined,
      updatedAt: nowIso(),
    }
    this.db
      .prepare("UPDATE missions SET phase = 'analyzing', status = 'planned', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    const dispatched = await this.dispatchAnalysisRound(missionId, resumed)
    return { analysis: this.readAnalysis(this.missionRow(missionId)), dispatched }
  }

async startAnswerRound(missionId: string): Promise<Run[]> {
    const mission = this.missionRow(missionId)
    managedRouting(this.db, missionId)
    if (mission.intent !== 'ask' || mission.phase === 'canceled' || mission.status === 'canceled') return []
    const threads = this.ensureThreadsForMission(missionId)
    const projectIds = new Set(parseJson<string[]>(mission.project_ids_json, []))
    const targets = threads.filter((thread) => projectIds.has(thread.projectId))
    if (targets.length === 0) {
      throw new ApiError(
        409,
        'SPACE_EMPTY',
        '任务没有可回答的仓库。',
        'The task has no repositories to answer.',
        { missionId },
      )
    }
    this.plans.createMessage({
      missionId,
      authorType: 'human',
      authorName: 'Operator',
      type: 'question',
      body: mission.brief,
      requiresHuman: false,
      round: 0,
      sourceKey: `${missionId}:ask-round`,
      context: { projectIds: targets.map(thread => thread.projectId) },
    })
    return this.retryAnswerRound(missionId, true)
  }

async retryAnswerRound(missionId: string, missingOnly = false): Promise<Run[]> {
    const mission = this.missionRow(missionId)
    if (mission.intent !== 'ask' || mission.phase === 'canceled' || mission.status === 'canceled') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '只有未取消的问答任务可以补齐回复。', 'Only non-canceled answer tasks can retry replies.')
    }
    if (this.isDispatching(missionId) || getDispatchHold(this.db, missionId)) return []
    const round = readAnswerRound(this.db, missionId)
    if (!round) return this.startAnswerRound(missionId)
    const targets = round.targets.filter(target => missingOnly ? target.state === 'missing' && !target.reason : answerNeedsRetry(target))
    if (!targets.length) {
      this.runs.refreshMissionStatus(missionId)
      return []
    }
    const question = this.db.prepare('SELECT body, context_json FROM mission_messages WHERE id = ?')
      .get(round.questionId) as { body: string; context_json: string | null }
    const context = parseJson<{ errors?: Record<string, string> }>(question.context_json ?? '', {})
    const errors = context.errors ?? {}
    const runs: Run[] = []
    this.dispatching.add(missionId)
    try {
      this.db.prepare("UPDATE missions SET phase = 'analyzing', status = 'watching', updated_at = ? WHERE id = ?")
        .run(nowIso(), missionId)
      for (const target of targets) {
        const current = this.missionRow(missionId)
        if (current.phase === 'canceled' || current.intent !== 'ask' || getDispatchHold(this.db, missionId)) break
        const thread = this.requireThreadInMission(missionId, target.threadId)
        delete errors[target.projectId]
        try {
          if (this.hasUnfinishedTurn(thread.id) || thread.state === 'escalated') {
            throw new Error('该仓库仍有未结束的回合或待处理事项。')
          }
          runs.push(await this.startAnswerTurn(mission, thread, question.body, round.questionId))
        } catch (error) {
          errors[target.projectId] = String(error instanceof Error ? error.message : error).slice(0, 500)
          this.logger.warn({ err: error, missionId, threadId: thread.id }, 'Unable to dispatch answer turn')
        }
      }
      this.db.prepare('UPDATE mission_messages SET context_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...context, errors }), round.questionId)
    } finally {
      this.dispatching.delete(missionId)
      this.runs.refreshMissionStatus(missionId)
      this.events.emit('analysis.updated', { missionId }, { missionId })
    }
    return runs
  }

async startAnswerTurn(
    mission: MissionRowLite,
    thread: MissionThread,
    question: string,
    triggerMessageId?: string,
  ): Promise<Run> {
    const config = this.config.get()
    if (config.answerMode === 'local') {
      return this.startLocalAnswer(mission, thread, question, triggerMessageId)
    }
    return this.plans.createTurn(mission.id, thread.id, {
      kind: 'answer',
      task: `回答：${question.slice(0, 32)}`,
      taskEn: 'Quick answer',
      prompt: buildAnswerPrompt(mission, thread, question),
      skipCoordinator: true,
      ...(triggerMessageId ? { triggerMessageId } : {}),
    })
  }

async startImplementation(missionId: string, authorization: StartAuthorization = {}, align = false): Promise<Run[]> {
    const continuing = this.db.transaction(() => this.authorizeImplementation(missionId, authorization, align))
    if (continuing) this.runs.notifyCapacityReleased()
    return this.plans.advanceSteps(missionId)
  }

  private authorizeImplementation(missionId: string, authorization: StartAuthorization, align: boolean) {
    if (getDispatchHold(this.db, missionId)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '此任务已暂缓，请先恢复调度。', 'Resume dispatch before starting implementation.')
    }
    const reauthorized = recordAuthorizedStart(this.db, missionId, authorization)
    const plan = align ? this.plans.approvePlan(missionId) : this.plans.currentPlan(missionId)
    if (!plan || plan.state !== 'aligned') {
      throw new ApiError(
        409,
        'PLAN_NOT_ALIGNED',
        '协作计划尚未对齐，不能开始实现。',
        'The collaboration plan is not aligned; implementation cannot start.',
        { missionId, planState: plan?.state ?? 'missing' },
      )
    }
    const mission = this.missionRow(missionId)
    const continuing = reauthorized && (mission.phase === 'implementing' || mission.phase === 'verifying')
    if (mission.intent !== 'build' || mission.status === 'completed' || mission.status === 'canceled' ||
        (!continuing && !['planned', 'aligning', 'reworking'].includes(mission.phase ?? ''))) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '当前阶段不能开始执行计划。',
        'Implementation cannot start in the current phase.', { missionId, phase: mission.phase })
    }
    const steps = this.plans.listSteps(missionId).filter((step) => step.planId === plan.id)
    if (steps.length === 0) {
      throw new ApiError(
        409,
        'PLAN_NOT_READY',
        '协作计划没有可执行的步骤。',
        'The collaboration plan has no executable steps.',
        { missionId, planId: plan.id },
      )
    }
    if (reauthorized && mission.phase === 'reworking' && steps.some(step => step.state === 'review')) return true
    const activeWork = this.db
      .prepare(
        `SELECT id FROM runs WHERE mission_id = ? AND turn_kind = 'work'
         AND state NOT IN ('passed','completed','failed','canceled') LIMIT 1`,
      )
      .get(missionId) as { id: string } | undefined
    if (activeWork && !continuing) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该任务已经有进行中的实现回合。',
        'This mission already has an active implementation turn.',
        { missionId, runId: activeWork.id },
      )
    }
    if (mission.phase === 'reworking') {
      const reset = this.db
        .prepare(
          `UPDATE mission_steps SET state = 'pending', progress = 0, run_id = NULL, updated_at = ?
           WHERE mission_id = ? AND plan_id = ? AND state IN ('failed','blocked','canceled') AND acceptance_state != 'waived'`,
        )
        .run(nowIso(), missionId, plan.id)
      if (!reset.changes) {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请先处理需要重新验收的步骤。',
          'Resolve the steps awaiting review first.', { missionId })
      }
      this.db
        .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
        .run(missionId, plan.id)
    }
    if (continuing && mission.phase === 'verifying') return true
    this.db
      .prepare("UPDATE missions SET phase = 'implementing', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    this.runs.refreshMissionStatus(missionId)
    return continuing
  }

async startLocalAnswer(
    mission: MissionRowLite,
    thread: MissionThread,
    question: string,
    triggerMessageId?: string,
  ): Promise<Run> {
    const last = this.db
      .prepare(
        'SELECT id, turn_index FROM runs WHERE thread_id = ? ORDER BY turn_index DESC, created_at DESC LIMIT 1',
      )
      .get(thread.id) as { id: string; turn_index: number | null } | undefined
    const turnIndex = Number(last?.turn_index ?? 0) + 1
    const answer = this.localAnswer(thread, question)
    const { run } = await this.runs.createRun({
      missionId: mission.id,
      projectId: thread.projectId,
      task: `回答：${question.slice(0, 32)}`,
      taskEn: 'Quick answer',
      prompt: buildAnswerPrompt(mission, thread, question),
      threadId: thread.id,
      turnIndex,
      turnKind: 'answer',
      turnState: 'queued',
      ...(last?.id ? { parentRunId: last.id } : {}),
      ...(triggerMessageId ? { triggerMessageId } : {}),
      deferStart: true,
      skipProbe: true,
    })
    const now = nowIso()
    const allowed = this.db
      .prepare('SELECT allowed_harnesses_json FROM projects WHERE id = ?')
      .get(thread.projectId) as { allowed_harnesses_json: string } | undefined
    const reviewer = parseJson<Harness[]>(allowed?.allowed_harnesses_json ?? '[]', [])[0] ?? 'PI'
    const result = {
      summary: answer,
      summaryEn: answer,
      contractImpact: '',
      contractImpactEn: '',
      crossReview: {
        reviewer,
        state: 'pending',
        note: '',
        noteEn: '',
        updatedAt: now,
      },
      acceptanceChecks: [],
      testCases: [],
      rawLogs: [],
    }
    this.db
      .prepare(
        "UPDATE runs SET result_json = ?, phase = '问答完成', phase_en = 'Answer completed', current_activity = ?, current_activity_en = ?, ended_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(result), answer, answer, now, now, run.id)
    const completed = await this.runs.completeRun(run.id, 'Local quick answer', run.attempt)
    return completed
  }

writeAnalysis(missionId: string, analysis: MissionAnalysis): void {
    this.db
      .prepare('UPDATE missions SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(analysis), nowIso(), missionId)
    this.events.emit('analysis.updated', { missionId, analysis }, { missionId })
  }
}
