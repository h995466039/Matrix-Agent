import { CollaborationDomain, type CollaborationContext, type CollaborationLogger } from './collaboration/domain.js'
import { MissionMemoryService } from './collaboration/memory.js'
import type { StartAuthorization } from './assignment-types.js'
import { missionAssignment } from './assignment-store.js'
import { deliveryEvidence, deliveryInputs, signedEvidence } from './collaboration/delivery.js'
import { JointTests } from './collaboration/joint-tests.js'
import { getDispatchHold, type DispatchControl } from './collaboration/dispatch-control.js'
import { DirectionService } from './collaboration/direction-service.js'
import type { DirectionInput } from './collaboration/direction-types.js'
import { listDirections } from './collaboration/direction-receipts.js'
import { MissionPlanService } from './collaboration/plans.js'
import { MissionAnalysisService } from './collaboration/analysis.js'
import { MissionThreadService } from './collaboration/threads.js'
import { MissionVerificationService } from './collaboration/verification.js'
import { MissionInterfaceService } from './collaboration/interfaces.js'
import { MissionTurnService } from './collaboration/turns.js'
import { buildAnalysisPrompt, buildAnswerPrompt, evaluateStepAcceptance, buildStepPrompt } from './collaboration/prompts.js'
import { readOutbox } from './collaboration/outbox.js'
import {
  ACTIVE_TURN_STATES,
  DEFAULT_TURN_BUDGET,
  EdgeRow,
  MAX_AGENT_MESSAGE_CHARS,
  RunRowLike,
  MAX_HANDOFF_BYTES,
  MAX_MESSAGE_TOPIC_CHARS,
  MAX_QUESTION_ROUNDS,
  MESSAGE_STYLE_GUIDE,
  MESSAGE_TYPES,
  RelationRow,
  mapEdge,
  mapRelation,
  TurnRowLite,
  canonicalPair,
  messageTopic,
  normalizeMessageBody,
  normalizeRelationType,
  relationTypeLabel,
  MEMORY_KINDS,
  MEMORY_STATES,
  ACCEPTANCE_CHECK_KINDS,
  acceptanceChecksFromStep,
  acceptanceKey,
  clampText,
  MAX_MESSAGE_BYTES,
  stepIsSettled,
  text,
  mapMessage,
  mapThread,
  type MessageRow,
  type MissionRowLite,
  type ProjectRowLite,
  type ThreadRow,
} from './collaboration/shared.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AnalysisInterface,
  AnalysisPlan,
  AnalysisRelation,
  ArtifactItem,
  CollaborationSnapshot,
  CoordinatorDecision,
  EdgeState,
  HandoffDraft,
  Harness,
  InboxItem,
  MessageAuthorType,
  MessageType,
  Mission,
  MissionAction,
  MissionActionKind,
  MissionActionLogEntry,
  MissionAnalysis,
  MissionDependency,
  MissionEdge,
  MissionIntent,
  MissionMessage,
  MissionRelation,
  MissionThread,
  OutboxAnalysis,
  OutboxDocument,
  OutboxMessage,
  OutboxVerification,
  RelationType,
  RepoAnalysis,
  Run,
  ThreadState,
  TurnKind,
} from './types.js'
import { buildMissionActions } from './mission-actions.js'
import { buildRecoveryAction } from './collaboration/build-recovery.js'
import { readAnswerRound } from './collaboration/answer-round.js'
import type { RelayDatabase } from './db.js'
import { assertNoPendingUnlock } from './runs/store.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus } from './events.js'
import type { ArtifactService, ArtifactView } from './artifact-service.js'
import type { ApprovalService, MissionService } from './services.js'
import type { CoordinatorService } from './coordinator.js'
import { CoordinatorKernel } from './coordinator-kernel.js'
import { assertManualDispatch, planAuthorization } from './coordinator-runtime/authorization.js'
import { applyManagedDeliveryGate, managedDeliveryGate } from './delivery/managed.js'
import type {
  MissionDecision,
  MissionInterface,
  MissionPlan,
  MissionPlanAck,
  MissionStep,
  MissionVerification,
  MissionMemoryEntry,
  MissionMemoryKind,
  MissionMemoryState,
  StepProgressRecord,
  MissionStepState,
  StepAcceptanceCheck,
} from './types.js'
import type { AgentRow } from './agent-service.js'
import type { RunManager } from './run-manager.js'
import type { WorktreeManager } from './git.js'
import { ApiError } from './errors.js'
import {
  buildControlPlaneSkillMarkdown,
  controlPlaneAddress,
} from './control-plane-skill.js'
import { isContractFile } from './contracts.js'
import { makeId, nowIso, parseJson, sha256 } from './util.js'

const MAX_HUMAN_MESSAGE_CHARS = 4_000

/**
 * Both the receiving agent and a human operator read these messages. Keep the
 * contract explicit in every turn prompt; the storage-side normalizer below is
 * the hard stop for engines that ignore the instruction.
 */

interface ActionLogRow {
  id: string
  mission_id: string
  action_id: string
  kind: MissionActionKind
  label: string
  label_en: string
  status: MissionActionLogEntry['status']
  reason: string
  result_json: string
  created_at: string
  completed_at: string | null
}

function mapActionLog(row: ActionLogRow): MissionActionLogEntry {
  return {
    id: row.id,
    missionId: row.mission_id,
    actionId: row.action_id,
    kind: row.kind,
    label: row.label,
    labelEn: row.label_en,
    status: row.status,
    reason: row.reason,
    createdAt: row.created_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  }
}





/**
 * Collaboration messages are deliberately small. Long logs, test dumps and
 * implementation notes belong in the handoff artifact. This keeps the mission
 * page readable for both the next agent and the human operator.
 */



export class CollaborationService extends CollaborationDomain {

  constructor(
    db: RelayDatabase,
    env: RuntimeEnvironment,
    config: ConfigService,
    events: EventBus,
    artifacts: ArtifactService,
    runs: RunManager,
    missions: MissionService,
    approvals: ApprovalService,
    workspace: WorktreeManager,
    coordinator: CoordinatorService,
    logger: CollaborationLogger,
  ) {
    super({ db, env, config, events, artifacts, runs, missions, approvals, workspace, coordinator, logger })
    this.memory = new MissionMemoryService(this.ctx)
    this.jointTests = new JointTests(this.ctx)
    this.plans = new MissionPlanService(this.ctx)
    this.directions = new DirectionService(this.ctx, this.plans, this.memory)
    this.analysis = new MissionAnalysisService(this.ctx, this.plans, this.memory, this)
    this.interfaces = new MissionInterfaceService(this.ctx, this.plans)
    this.verification = new MissionVerificationService(this.ctx, this.plans)
    this.plans.setVerification(this.verification)
    this.threads = new MissionThreadService(this.ctx, this.plans)
    this.turns = new MissionTurnService(this.ctx, this.plans, this.memory, this.analysis, this.threads, this.verification)
  }

  private readonly memory: MissionMemoryService
  readonly jointTests: JointTests
  private readonly directions: DirectionService
  private readonly plans: MissionPlanService
  private readonly analysis: MissionAnalysisService
  private readonly interfaces: MissionInterfaceService
  private readonly verification: MissionVerificationService
  private readonly threads: MissionThreadService
  private readonly turns: MissionTurnService

  close(): void {
    this.turns.close()
  }

  previewDirection(missionId: string, input: DirectionInput) {
    return this.directions.preview(missionId, input)
  }

  // Pausing dispatch is a durable scheduling decision, not a claim that an
  // already running CLI has paused. Resume must name the current hold.
  controlMission(missionId: string, input: DispatchControl) {
    if (input.action === 'direct') assertManualDispatch(this.db, missionId)
    if (input.action === 'direct') return this.directions.submit(missionId, input)
    const result = this.db.transaction(() => {
      const mission = this.missionRow(missionId)
      if (mission.intent !== 'build' || mission.phase === 'completed' || mission.phase === 'canceled' ||
          mission.status === 'completed' || mission.status === 'canceled') {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '仅未结束的开发任务支持调整方向和调度。',
          'Only an open build mission can be steered.')
      }
      const hold = getDispatchHold(this.db, missionId)
      if ((input.action === 'hold' && hold) || (input.action === 'resume' && input.holdId !== hold?.id)) {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '调度状态已变化，请刷新后再操作。',
          'Dispatch state changed. Refresh this mission before acting.')
      }
      const body = input.action === 'hold'
        ? input.text ?? '暂缓启动新的执行与验证回合，已运行的回合继续。' : '恢复执行与验证，按原有依赖、审批和仓库写锁继续。'
      const decision = this.kernel.recordDecision({
        missionId, category: 'progress_drift', subjectType: 'dispatch_control',
        decision: input.action, reason: body, source: 'human', confidence: 1,
        evidence: { holdId: hold?.id },
      })
      const message = this.plans.createMessage({
        missionId, authorType: 'human', authorName: 'Operator', type: 'note',
        topic: input.action === 'hold' ? '暂缓执行与验证' : '恢复调度',
        body, round: 0, requiresHuman: false, sourceKey: `control:${decision.id}`,
        context: { origin: input.action, decisionId: decision.id },
      })
      this.db.prepare('UPDATE missions SET updated_at = ? WHERE id = ?').run(nowIso(), missionId)
      return { message, decision, memory: undefined, direction: undefined }
    })
    this.runs.notifyCapacityReleased()
    return result
  }

  async afterAccept(run: Run): Promise<void> {
    return await this.turns.afterAccept(run)
  }

  async afterRunFinalized(run: Run): Promise<void> {
    return await this.turns.afterRunFinalized(run)
  }

  applyCrossReview(run: Run, outbox: OutboxDocument | null): void {
    return this.turns.applyCrossReview(run, outbox)
  }

  autoAcceptEnabled(missionId: string): boolean {
    return this.turns.autoAcceptEnabled(missionId)
  }

  async beforeAccept(run: Run): Promise<void> {
    return await this.turns.beforeAccept(run)
  }

  async buildCrossReviewPrompt(run: Run, thread: MissionThread, reviewer: Harness, mode: 'auto' | 'adversarial' = 'auto'): Promise<string> {
    return await this.turns.buildCrossReviewPrompt(run, thread, reviewer, mode)
  }

  fallbackHandoff(run: Run): HandoffDraft | null {
    return this.turns.fallbackHandoff(run)
  }

  async finalizeVerificationTurn(run: Run, thread: MissionThread, turnRow: TurnRowLite | undefined): Promise<void> {
    return await this.turns.finalizeVerificationTurn(run, thread, turnRow)
  }

  findDecisionConflict(missionId: string, message: OutboxMessage): { id: string } | undefined {
    return this.turns.findDecisionConflict(missionId, message)
  }

  async handleStepRunFinalized(run: Run, thread: MissionThread): Promise<void> {
    return await this.turns.handleStepRunFinalized(run, thread)
  }

  handoffFromOutbox(run: Run, outbox: OutboxDocument): HandoffDraft | null {
    return this.turns.handoffFromOutbox(run, outbox)
  }

  async maybeScheduleCrossReview(run: Run, thread: MissionThread): Promise<void> {
    return await this.turns.maybeScheduleCrossReview(run, thread)
  }

  nextRound(missionId: string, topic: string | undefined, thread: MissionThread): number {
    return this.turns.nextRound(missionId, topic, thread)
  }

  async prepareTurn(input: { run: RunRowLike; worktree: string }): Promise<{ prompt: string }> {
    return await this.turns.prepareTurn(input)
  }

  recordOutboxMessages(run: Run, thread: MissionThread, mission: MissionRowLite, outbox: OutboxDocument): Promise<void> {
    return this.turns.recordOutboxMessages(run, thread, mission, outbox)
  }

  recordProtocolWarning(run: Run, message: string): void {
    return this.turns.recordProtocolWarning(run, message)
  }

  async requestAdversarialReview(missionId: string, runId: string, input: { reviewer?: Harness } = {}): Promise<{ run: Run; review: Run; reviewer: Harness }> {
    assertManualDispatch(this.db, missionId)
    return await this.turns.requestAdversarialReview(missionId, runId, input)
  }

  updateThread(missionId: string, threadId: string, patch: {
      role?: string
      harness?: Harness
      initialTask?: string
      currentGoal?: string
      agentId?: string | null
    }): MissionThread {
    return this.threads.updateThread(missionId, threadId, patch)
  }

  completeThread(missionId: string, threadId: string): MissionThread {
    assertManualDispatch(this.db, missionId)
    return this.threads.completeThread(missionId, threadId)
  }

  reopenThread(missionId: string, threadId: string): MissionThread {
    assertManualDispatch(this.db, missionId)
    return this.threads.reopenThread(missionId, threadId)
  }

  createEdge(missionId: string, fromThreadId: string, toThreadId: string, gate: 'upstream_passed' | 'interface' = 'upstream_passed'): MissionEdge {
    return this.threads.createEdge(missionId, fromThreadId, toThreadId, gate)
  }

  deleteEdge(missionId: string, edgeId: string): void {
    return this.threads.deleteEdge(missionId, edgeId)
  }

  createRelation(missionId: string, input: {
      fromProjectCode: string
      toProjectCode: string
      type: RelationType
      topic?: string
      detail?: string
      confidence?: number
      source?: MissionRelation['source']
    }): MissionRelation {
    return this.threads.createRelation(missionId, input)
  }

  deleteRelation(missionId: string, relationId: string): void {
    return this.threads.deleteRelation(missionId, relationId)
  }

  listEdges(missionId: string): MissionEdge[] {
    return this.threads.listEdges(missionId)
  }

  listRelations(missionId: string): MissionRelation[] {
    return this.threads.listRelations(missionId)
  }

  syncMissionDependencies(missionId: string): void {
    return this.threads.syncMissionDependencies(missionId)
  }

  upsertRelations(missionId: string, relations: AnalysisRelation[], source: MissionRelation['source']): void {
    return this.threads.upsertRelations(missionId, relations, source)
  }

  advanceDependents(missionId: string): void {
    return this.threads.advanceDependents(missionId)
  }

  latestHandoffForThread(threadId: string): ArtifactView | undefined {
    return this.threads.latestHandoffForThread(threadId)
  }

  freezeEdge(edgeId: string, artifactId: string): void {
    return this.threads.freezeEdge(edgeId, artifactId)
  }

  createSystemHandoffMessage(missionId: string, edgeId: string, from: MissionThread, to: MissionThread, artifact: ArtifactView): void {
    return this.threads.createSystemHandoffMessage(missionId, edgeId, from, to, artifact)
  }

  emitEdgeUpdated(edgeId: string): void {
    return this.threads.emitEdgeUpdated(edgeId)
  }

  applyLegacyDependencies(missionId: string, dependencies: MissionDependency[]): void {
    assertManualDispatch(this.db, missionId)
    return this.analysis.applyLegacyDependencies(missionId, dependencies)
  }

  applyRiskGates(run: Run, thread: MissionThread): void {
    return this.analysis.applyRiskGates(run, thread)
  }

  async askThread(missionId: string, threadId: string, question: string): Promise<Run> {
    return await this.analysis.askThread(missionId, threadId, question)
  }

  buildAlignmentPrompt(missionId: string, plan: MissionPlan, steps: MissionStep[], interfaces: MissionInterface[], projectCode: string): string {
    return this.analysis.buildAlignmentPrompt(missionId, plan, steps, interfaces, projectCode)
  }

  captureReconMemory(missionId: string, projectCode: string, report: RepoAnalysis): void {
    return this.analysis.captureReconMemory(missionId, projectCode, report)
  }

  async dispatchAnalysisRound(missionId: string, initial: MissionAnalysis): Promise<Run[]> {
    return await this.analysis.dispatchAnalysisRound(missionId, initial)
  }

  dispatchPendingReplies(missionId: string): void {
    return this.analysis.dispatchPendingReplies(missionId)
  }

  async dispatchProjects(missionId: string, input: {
      projectIds: string[]
      mode?: 'analysis' | 'work'
      task: string
      taskEn?: string
      prompt: string
      harness?: Harness
      agentId?: string
    }): Promise<{
    runs: Run[]
    errors: Array<{ projectId: string; message: string }>
  }> {
    return await this.analysis.dispatchProjects(missionId, input)
  }

  async finalizeAlignmentTurn(run: Run, thread: MissionThread, turnRow: TurnRowLite | undefined): Promise<void> {
    return await this.analysis.finalizeAlignmentTurn(run, thread, turnRow)
  }

  async finalizeAnalysisTurn(run: Run, thread: MissionThread, turnRow: TurnRowLite | undefined): Promise<void> {
    return await this.analysis.finalizeAnalysisTurn(run, thread, turnRow)
  }

  async finalizeAnswerTurn(run: Run, thread: MissionThread): Promise<void> {
    return await this.analysis.finalizeAnswerTurn(run, thread)
  }

  async launchMission(missionId: string): Promise<Run[]> {
    return await this.analysis.launchMission(missionId)
  }

  listAcks(planId: string): MissionPlanAck[] {
    return this.analysis.listAcks(planId)
  }

  localAnswer(thread: MissionThread, question: string): string {
    return this.analysis.localAnswer(thread, question)
  }

  maybeDispatchReply(threadId: string, triggerMessageId: string): void {
    return this.analysis.maybeDispatchReply(threadId, triggerMessageId)
  }

  async maybeFinalizeAnalysis(missionId: string): Promise<void> {
    return await this.analysis.maybeFinalizeAnalysis(missionId)
  }

  normalizeAnalysisInterfaces(mission: MissionRowLite, raw: OutboxAnalysis | null, sourceProjectCode: string): AnalysisInterface[] {
    return this.analysis.normalizeAnalysisInterfaces(mission, raw, sourceProjectCode)
  }

  normalizeAnalysisRelations(mission: MissionRowLite, raw: OutboxAnalysis | null, sourceProjectCode: string): AnalysisRelation[] {
    return this.analysis.normalizeAnalysisRelations(mission, raw, sourceProjectCode)
  }

  readAnalysis(mission: MissionRowLite): MissionAnalysis {
    return this.analysis.readAnalysis(mission)
  }

  replaceAnalysisRelationsForProject(missionId: string, projectCode: string, relations: AnalysisRelation[]): void {
    return this.analysis.replaceAnalysisRelationsForProject(missionId, projectCode, relations)
  }

  async requestPlanAlignment(missionId: string, planId: string): Promise<void> {
    return await this.analysis.requestPlanAlignment(missionId, planId)
  }

  revisePlanFromAcks(missionId: string, plan: MissionPlan, revisions: MissionPlanAck[]): void {
    return this.analysis.revisePlanFromAcks(missionId, plan, revisions)
  }

  async startAnalysis(missionId: string): Promise<{
    analysis: MissionAnalysis
    dispatched: Run[]
  }> {
    return await this.analysis.startAnalysis(missionId)
  }

  async startAnswerRound(missionId: string): Promise<Run[]> {
    return await this.analysis.startAnswerRound(missionId)
  }

  async startAnswerTurn(mission: MissionRowLite, thread: MissionThread, question: string, triggerMessageId?: string): Promise<Run> {
    return await this.analysis.startAnswerTurn(mission, thread, question, triggerMessageId)
  }

  async retryAnswerRound(missionId: string): Promise<Run[]> {
    return await this.analysis.retryAnswerRound(missionId)
  }

  async resumeAnalysis(missionId: string): Promise<{ analysis: MissionAnalysis; dispatched: Run[] }> {
    return await this.analysis.resumeAnalysis(missionId)
  }

  async startImplementation(missionId: string, authorization: StartAuthorization = {}): Promise<Run[]> {
    return await this.analysis.startImplementation(missionId, authorization)
  }

  async startLocalAnswer(mission: MissionRowLite, thread: MissionThread, question: string): Promise<Run> {
    return await this.analysis.startLocalAnswer(mission, thread, question)
  }

  writeAnalysis(missionId: string, analysis: MissionAnalysis): void {
    return this.analysis.writeAnalysis(missionId, analysis)
  }

  listInterfaces(missionId: string): MissionInterface[] {
    return this.interfaces.listInterfaces(missionId)
  }

  updateInterface(missionId: string, interfaceId: string, patch: {
      topic?: string
      ownerProjectCode?: string
      contractRef?: string
      contractContent?: string
      state?: MissionInterface['state']
    }): MissionInterface {
    return this.interfaces.updateInterface(missionId, interfaceId, patch)
  }

  freezeInterface(missionId: string, interfaceId: string): MissionInterface {
    return this.interfaces.freezeInterface(missionId, interfaceId)
  }

  resolveDecision(missionId: string, decisionId: string, note: string): MissionDecision {
    return this.plans.resolveDecision(missionId, decisionId, note)
  }

  invalidateInterfaceConsumers(missionId: string, interfaceId: string, fromProjectCode: string, toProjectCode: string, ownerProjectCode: string, topic: string): void {
    return this.interfaces.invalidateInterfaceConsumers(missionId, interfaceId, fromProjectCode, toProjectCode, ownerProjectCode, topic)
  }

  currentPlan(missionId: string): MissionPlan | undefined {
    return this.plans.currentPlan(missionId)
  }

  listSteps(missionId: string): MissionStep[] {
    return this.plans.listSteps(missionId)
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
    return this.plans.sqlUpdateStep(stepId, patch)
  }

  updateStep(stepId: string, patch: { state?: MissionStepState; progress?: number }): void {
    return this.plans.updateStep(stepId, patch)
  }

  upsertProgress(step: MissionStep, state: string, percent: number, summary: string, runId?: string): void {
    return this.plans.upsertProgress(step, state, percent, summary, runId)
  }

  invalidateDependentSteps(missionId: string, planId: string, sourceStepIds: string[], reason: string): number {
    return this.plans.invalidateDependentSteps(missionId, planId, sourceStepIds, reason)
  }

  getDecisions(missionId: string): MissionDecision[] {
    return this.plans.getDecisions(missionId)
  }

  createPlanFromAnalysis(missionId: string, analysis: MissionAnalysis): MissionPlan | undefined {
    return this.plans.createPlanFromAnalysis(missionId, analysis)
  }

  async approvePlan(missionId: string): Promise<MissionPlan | undefined> {
    assertManualDispatch(this.db, missionId)
    return await this.plans.approvePlan(missionId)
  }

  async retryStep(missionId: string, stepId: string): Promise<MissionStep> {
    return await this.plans.retryStep(missionId, stepId)
  }

  async acceptStep(missionId: string, stepId: string, note?: string, acceptedBy = 'human'): Promise<MissionStep> {
    assertManualDispatch(this.db, missionId)
    return await this.plans.acceptStep(missionId, stepId, note, acceptedBy)
  }

  async reworkStep(missionId: string, stepId: string, note?: string): Promise<MissionStep> {
    return await this.plans.reworkStep(missionId, stepId, note)
  }

  async skipStep(missionId: string, stepId: string): Promise<MissionStep> {
    assertManualDispatch(this.db, missionId)
    return await this.plans.skipStep(missionId, stepId)
  }

  async releaseStepRun(runId: string, threadId: string, outcome: 'accepted' | 'rework' | 'waived'): Promise<void> {
    return await this.plans.releaseStepRun(runId, threadId, outcome)
  }

  async advanceSteps(missionId: string): Promise<Run[]> {
    return await this.plans.advanceSteps(missionId)
  }

  buildStepPrompt(mission: MissionRowLite, plan: MissionPlan, step: MissionStep, steps: MissionStep[]): string {
    return buildStepPrompt(this.db, mission, plan, step, steps)
  }

  async createTurn(missionId: string, threadId: string, input: {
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
    }): Promise<Run> {
    return await this.plans.createTurn(missionId, threadId, input)
  }

  startVerification(missionId: string): void {
    return this.verification.startVerification(missionId)
  }

  listVerifications(missionId: string): MissionVerification[] {
    return this.plans.listVerifications(missionId)
  }

  async dispatchVerificationTurns(missionId: string, plan: MissionPlan, steps: MissionStep[]): Promise<void> {
    return await this.verification.dispatchVerificationTurns(missionId, plan, steps)
  }

  buildVerificationPrompt(mission: MissionRowLite, plan: MissionPlan, thread: MissionThread, steps: MissionStep[]): string {
    return this.verification.buildVerificationPrompt(mission, plan, thread, steps)
  }

  finalizeVerification(missionId: string): void {
    return this.verification.finalizeVerification(missionId)
  }

  insertVerification(missionId: string, planId: string, scope: MissionVerification['scope'], subject: string, state: MissionVerification['state'], checks: MissionVerification['checks'], summary: string): void {
    return this.plans.insertVerification(missionId, planId, scope, subject, state, checks, summary)
  }

  reopenStepsAfterVerification(missionId: string, planId: string): void {
    return this.verification.reopenStepsAfterVerification(missionId, planId)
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
    return this.plans.escalate(input)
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
  }): MissionMessage {
    return this.plans.createMessage(input)
  }

  async resumeAfterAnswers(threadId: string): Promise<void> {
    return await this.plans.resumeAfterAnswers(threadId)
  }

  markStepAccepted(stepId: string, runId: string | undefined, acceptedBy: string, note: string): void {
    return this.plans.markStepAccepted(stepId, runId, acceptedBy, note)
  }

  markPlanAligned(missionId: string, planId: string): void {
    return this.plans.markPlanAligned(missionId, planId)
  }

  listMemory(missionId: string): MissionMemoryEntry[] {
    return this.memory.listMemory(missionId)
  }

  createMemory(missionId: string, input: {
      kind?: MissionMemoryKind
      title: string
      body?: string
      state?: MissionMemoryState
      ownerProjectCode?: string
      source?: MissionMemoryEntry['source']
      confidence?: number
      pinned?: boolean
    }): MissionMemoryEntry {
    return this.memory.createMemory(missionId, input)
  }

  updateMemory(missionId: string, memoryId: string, patch: {
      kind?: MissionMemoryKind
      title?: string
      body?: string
      state?: MissionMemoryState
      ownerProjectCode?: string | null
      confidence?: number
      pinned?: boolean
    }): MissionMemoryEntry {
    return this.memory.updateMemory(missionId, memoryId, patch)
  }

  deleteMemory(missionId: string, memoryId: string): void {
    return this.memory.deleteMemory(missionId, memoryId)
  }

  // -------------------------------------------------------------------------
  // Threads and snapshot
  // -------------------------------------------------------------------------






  listMessages(missionId: string, afterSeq = 0, limit = 200, beforeSeq?: number): MissionMessage[] {
    const descending = beforeSeq !== undefined
    const rows = this.db
      .prepare(
        `SELECT m.*, pt.code AS to_project_code
         FROM mission_messages m
         LEFT JOIN mission_threads tt ON tt.id = m.to_thread_id
         LEFT JOIN projects pt ON pt.id = tt.project_id
         WHERE m.mission_id = ? AND m.seq > ? AND m.seq < ?
         ORDER BY m.seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`,
      )
      .all(missionId, afterSeq, beforeSeq ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(limit, 500))) as unknown as MessageRow[]
    if (descending) rows.reverse()
    return rows.map(mapMessage)
  }

  listTurns(missionId: string): Run[] {
    return this.runs.listRuns({ missionId, limit: 200, detail: false }).items
  }

  getSnapshot(
    missionId: string,
    options: { summary?: boolean } = {},
  ): CollaborationSnapshot {
    this.ensureThreadsForMission(missionId)
    this.ensurePlan(missionId)
    const { mission, delivery } = this.missions.getMissionWithDelivery(missionId)
    const threads = this.listThreads(missionId)
    const edges = this.listEdges(missionId)
    // A forward cursor starting at zero would permanently hide new replies after
    // the first page. Keep snapshots bounded and retain older pending decisions.
    const page = this.listMessages(missionId, 0, 201, Number.MAX_SAFE_INTEGER)
    const messages = page.slice(-200)
    const turns = this.listTurns(missionId)
    const pending = !options.summary && page.length > 200
      ? (this.db.prepare(`SELECT m.*, p.code AS to_project_code FROM mission_messages m
          LEFT JOIN mission_threads t ON t.id = m.to_thread_id LEFT JOIN projects p ON p.id = t.project_id
          WHERE m.mission_id = ? AND m.type IN ('escalation','question') AND m.state = 'pending'
          ORDER BY m.seq ASC`).all(missionId) as unknown as MessageRow[]).map(mapMessage)
      : messages.filter(message => message.state === 'pending')
    const escalations = pending.filter(message => message.type === 'escalation')
    const pendingQuestions = pending.filter(message => message.type === 'question')
    const relations = this.listRelations(missionId)
    const plan = this.currentPlan(missionId)
    const allSteps = this.listSteps(missionId)
    const steps = plan ? allSteps.filter((step) => step.planId === plan.id) : allSteps
    const stepIds = new Set(steps.map((step) => step.id))
    const interfaces = this.listInterfaces(missionId).filter(
      (item) => !plan || item.planId === plan.id,
    )
    const verifications = this.listVerifications(missionId).filter(
      (item) => !plan || item.planId === plan.id,
    )
    const directions = listDirections(this.db, missionId)
    const assignment = missionAssignment(this.db, missionId)
    const budget = {
      maxTurnsPerThread: DEFAULT_TURN_BUDGET,
      defaultRoundBudget: MAX_QUESTION_ROUNDS,
    }
    const binding = plan && delivery?.state === 'pending'
      ? deliveryEvidence(this.db, missionId, deliveryInputs(this.db, plan, steps, interfaces, verifications, assignment),
          this.jointTests.project(mission, plan, steps, verifications), this.env.integrationRequired, !!assignment)
      : plan && delivery?.state === 'accepted' && !options.summary ? signedEvidence(this.db, missionId, plan.id) : undefined
    const answerRound = mission.intent === 'ask' ? readAnswerRound(this.db, missionId) : undefined
    const finalizing = Boolean(this.db.prepare(`SELECT 1 FROM runs run
      JOIN run_finalization_jobs job ON job.run_id = run.id AND job.attempt = run.attempt
      WHERE run.mission_id = ? AND job.state <> 'completed' LIMIT 1`).get(missionId))
    const actions = buildMissionActions({
      mission,
      answerRound,
      dispatching: this.analysis.isDispatching(missionId),
      finalizing,
      threads,
      turns,
      messages,
      pendingDeliveryRevision: delivery?.state === 'pending' ? binding?.revision : undefined,
      deliveryBlocked: binding?.verification === 'stale' ? 'stale' : binding?.joint.state === 'running' ? 'running'
        : binding?.joint.required && binding.joint.state !== 'passed' ? 'joint' : undefined,
      ...(plan ? { plan } : {}),
    })
    const decisions = options.summary ? [] : this.kernel.listDecisions(missionId)
    if (mission.managed) {
      if (delivery?.state === 'pending' && binding) applyManagedDeliveryGate(this.db, missionId, binding, actions)
      for (const action of actions) {
        if (!['start_implementation', 'approve_plan', 'start_analysis', 'start_research'].includes(action.kind)) continue
        action.enabled = false
        action.reason = '请在协调员主会话中核对参与范围和当前计划。'
        action.reasonEn = 'Review the scope and current plan in the coordinator conversation.'
      }
    }
    const recovery = !options.summary && !finalizing && !this.recoveryBlocked(mission) ? buildRecoveryAction({
      mission,
      steps,
      ...(plan ? { plan } : {}),
      turns,
      escalations,
      pendingQuestions,
      assignment,
      verifications,
      decisions,
    }) : undefined
    if (recovery) actions.unshift(recovery)
    if (assignment?.current && !assignment.startedAt && !mission.dispatchHold && !finalizing && plan?.state === 'aligned' &&
        ['implementing', 'verifying', 'reworking'].includes(mission.phase) && mission.status !== 'canceled' && mission.status !== 'completed') {
      actions.unshift({
        id: 'start-implementation', kind: 'start_implementation', tone: 'primary', source: 'coordinator', enabled: true,
        label: '按新分工继续派发', labelEn: 'Continue with reviewed assignment',
        reason: '继续派发已确认的计划，不中断正在运行的回合。',
        reasonEn: 'Resume the reviewed assignment without interrupting active turns.',
      })
    }
    if (assignment && assignment.confirmation?.state !== 'bound') {
      for (const action of actions) {
        if (action.kind !== 'approve_plan' && action.kind !== 'start_implementation') continue
        action.enabled = false
        action.reason = '请在任务蓝图中核对计划并确认分工。'
        action.reasonEn = 'Review the plan and confirm its assignment in Blueprint.'
      }
    }
    if (options.summary) {
      // First paint keeps the mission shell, repository roster, contracts,
      // relationships and coordinator actions. Heavy history stays on the
      // full snapshot request that follows.
      return {
        mission,
        answerRound,
        assignment,
        delivery,
        directions,
        threads,
        edges: [],
        messages: [],
        turns: [],
        escalations: [],
        ...(plan ? { plan } : {}),
        steps: [],
        acks: [],
        interfaces,
        relations,
        decisions: [],
        progress: [],
        verifications: [],
        memory: [],
        actions,
        actionLog: this.listActionLog(missionId),
        budget,
      }
    }
    return {
      mission,
      answerRound,
      assignment,
      ...(mission.managed ? { managedDigest: planAuthorization(this.db, missionId)?.digest } : {}),
      delivery,
      deliveryEvidence: binding,
      directions,
      threads,
      edges,
      messages,
      hasEarlierMessages: page.length > messages.length,
      pendingQuestions,
      turns,
      escalations,
      ...(plan ? { plan } : {}),
      steps,
      acks: plan ? this.listAcks(plan.id) : [],
      interfaces,
      relations,
      decisions,
      progress: this.listProgress(missionId).filter((item) => stepIds.has(item.stepId)),
      verifications,
      memory: this.listMemory(missionId),
      actions,
      actionLog: this.listActionLog(missionId),
      budget,
    }
  }

  private recoveryBlocked(mission: Mission): boolean {
    if (mission.intent !== 'build' || !['implementing', 'verifying'].includes(mission.phase)) return true
    return Boolean(this.db.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM approvals WHERE mission_id = ? AND state = 'pending') OR
      EXISTS (SELECT 1 FROM mission_decisions WHERE mission_id = ? AND state = 'needs_human') OR
      EXISTS (SELECT 1 FROM runs WHERE mission_id = ? AND state IN ('running','queued','paused','blocked','waiting')) OR
      EXISTS (SELECT 1 FROM mission_threads thread JOIN projects project ON project.id = thread.project_id
        WHERE thread.mission_id = ? AND (project.writer_lock IS NOT NULL OR thread.state = 'escalated'))`)
      .get(mission.id, mission.id, mission.id, mission.id))
  }

  private ensurePlan(missionId: string): void {
    if (this.currentPlan(missionId)) return
    const mission = this.missionRow(missionId)
    if (
      mission.phase === 'completed' || mission.status === 'completed' ||
      mission.phase === 'canceled' || mission.status === 'canceled' ||
      mission.intent === 'ask' ||
      mission.intent === 'research' ||
      mission.intent === 'test' ||
      mission.intent === 'review' ||
      mission.intent === 'coordinate'
    ) {
      return
    }
    const analysis = this.readAnalysis(mission)
    if (
      !analysis.plan ||
      analysis.state === 'idle' ||
      analysis.state === 'planning' ||
      analysis.state === 'running' ||
      analysis.state === 'blocked'
    ) {
      return
    }
    const plan = this.createPlanFromAnalysis(missionId, analysis)
    if (plan) {
      // Legacy tasks created before step-level plans were introduced should not
      // get stuck waiting for an alignment turn they never received.
      this.markPlanAligned(missionId, plan.id)
    }
  }

  private listProgress(missionId: string): StepProgressRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM mission_progress WHERE mission_id = ? ORDER BY updated_at DESC')
      .all(missionId) as Array<{
      id: string
      mission_id: string
      step_id: string
      project_code: string
      state: string
      percent: number
      summary: string
      blocker: string | null
      run_id: string | null
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      stepId: row.step_id,
      projectCode: row.project_code,
      state: row.state,
      percent: Number(row.percent),
      summary: row.summary,
      ...(row.blocker ? { blocker: row.blocker } : {}),
      ...(row.run_id ? { runId: row.run_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  getInbox(state = 'pending'): InboxItem[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, mi.name AS mission_name, mi.code AS mission_code,
                t.role AS thread_role
         FROM mission_messages m
         JOIN missions mi ON mi.id = m.mission_id
         LEFT JOIN mission_threads t ON t.id = m.thread_id
         WHERE m.requires_human = 1 AND m.type = 'escalation' AND m.state = ?
           AND NOT EXISTS (SELECT 1 FROM coordinator_sessions managed WHERE managed.mission_id = m.mission_id)
         ORDER BY m.seq ASC`,
      )
      .all(state) as unknown as Array<MessageRow & { mission_name: string; mission_code: string; thread_role: string | null }>
    return rows.map((row) => ({
      ...mapMessage(row),
      missionName: row.mission_name,
      missionCode: row.mission_code,
      ...(row.thread_role ? { threadRole: row.thread_role } : {}),
      waitingSince: row.created_at,
    }))
  }

  // -------------------------------------------------------------------------
  // Thread editing
  // -------------------------------------------------------------------------




  // -------------------------------------------------------------------------
  // Edges
  // -------------------------------------------------------------------------



  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  /**
   * Start the repository analysis round for a task. The coordinator selects
   * candidate repositories in the background; every candidate then receives an
   * independent analysis turn and reports whether it is involved and which
   * other repositories it needs to talk to.
   */

  /**
   * Lightweight question round for `ask` tasks. Every repository receives an
   * `answer` turn that runs outside its worktree and is forbidden from reading
   * code. No diff, writer lock or delivery acceptance is produced.
   */

  /** Commit an operator's decision against the exact verified delivery on screen. */
  private recordDeliveryAction(
    missionId: string,
    actionId: string,
    kind: 'accept_delivery' | 'rework_delivery',
    input: { stepId?: string; reason?: string },
  ): { action: MissionAction; log: MissionActionLogEntry } {
    const rework = kind === 'rework_delivery'
    const stepId = input.stepId?.trim()
    const reason = rework ? input.reason?.trim() : '人工确认本轮整体交付，不自动合并分支。'
    if (!reason || reason.length > 2000 || (rework && !stepId) || (!rework && (stepId || input.reason))) {
      throw new ApiError(400, 'VALIDATION_ERROR', '仅退回返工时需指定步骤并填写原因（最多 2000 字）。',
        'Only rework requires a step and a reason (up to 2000 characters).')
    }
    // Resolve the round under the same write lock as the audit and invalidations.
    // A stale tab cannot accept a newer round, or dispatch the same rework twice.
    return this.db.transaction(() => {
      const snapshot = this.getSnapshot(missionId)
      const { plan, steps, verifications, deliveryEvidence: binding } = snapshot
      const action = snapshot.actions.find((item) => item.id === actionId && item.kind === kind)
      if (!plan || !binding || snapshot.delivery?.state !== 'pending' || !action?.enabled) {
        throw new ApiError(409, 'ACTION_NOT_AVAILABLE', '本轮交付已处理或尚不可确认，请刷新任务。',
          'This delivery is no longer pending. Refresh the mission.', { missionId, actionId })
      }
      const step = steps.find((item) => item.id === stepId)
      if (rework && (!step || step.state !== 'done' || step.acceptanceState !== 'accepted' ||
          !step.threadId || !snapshot.threads.some((t) => t.id === step.threadId && t.projectId === step.projectId) ||
          this.hasUnfinishedTurn(step.threadId))) {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请选择本轮交付中已验收且空闲的步骤。',
          'Select an accepted, idle step in the current delivery.', { missionId, stepId })
      }
      const log = this.createActionLog(missionId, { ...action, reason })
      if (step) {
        this.plans.resetStepForRework(step, reason)
      } else {
        this.db.prepare('UPDATE missions SET updated_at = ? WHERE id = ?').run(nowIso(), missionId)
      }
      const decision = this.kernel.recordDecision({
        missionId,
        category: 'verification',
        subjectType: 'delivery',
        subjectId: plan.id,
        decision: rework ? 'rework' : 'accepted',
        confidence: 1,
        reason,
        evidence: {
          actionId, logId: log.id, planId: plan.id, planVersion: plan.version,
          deliveryRevision: binding.revision, deliveryEvidence: binding,
          ...(snapshot.mission.managed && !rework ? { coordinatorReportSeq: managedDeliveryGate(this.db, missionId, binding)?.reportSeq } : {}),
          ...(step ? { stepId, projectCode: step.projectCode, title: step.title, runId: step.runId } : {}),
          steps: steps.map(({ id, runId, acceptanceState }) => ({ id, runId, acceptanceState })),
          verifications: verifications.map(({ id, scope, subject, state }) => ({ id, scope, subject, state })),
        },
        source: 'human',
        state: 'resolved',
      })
      const completed = this.finishActionLog(log.id, 'completed', { kind, decisionId: decision.id, stepId })
      this.events.emit('verification.updated', { missionId, planId: plan.id, allPassed: !rework }, { missionId })
      return { action, log: completed }
    })
  }

  async executeMissionAction(
    missionId: string,
    actionId: string,
    input: StartAuthorization & { kind?: MissionActionKind; stepId?: string; reason?: string } = {},
  ): Promise<{
    action: MissionAction
    log: MissionActionLogEntry
    runs: Run[]
  }> {
    if (input.kind === 'accept_delivery' || input.kind === 'rework_delivery') {
      const result = this.recordDeliveryAction(missionId, actionId, input.kind, input)
      // No scheduling or Git operations inside the decision transaction.
      const runs = input.kind === 'rework_delivery' ? await this.advanceSteps(missionId) : []
      return { ...result, runs }
    }
    const snapshot = this.getSnapshot(missionId)
    const action = snapshot.actions.find(
      (candidate) =>
        candidate.id === actionId && (!input.kind || candidate.kind === input.kind),
    )
    if (action?.kind === 'accept_delivery' || action?.kind === 'rework_delivery') {
      throw new ApiError(400, 'VALIDATION_ERROR', '请明确指定交付动作。', 'An explicit delivery action kind is required.')
    }
    if (!action) {
      const logged = this.getActionLogById(missionId, actionId)
      if (logged && logged.kind !== 'accept_delivery' && logged.kind !== 'rework_delivery' &&
          (!input.kind || logged.kind === input.kind) && snapshot.mission.phase !== 'canceled' && snapshot.mission.status !== 'canceled') {
        return {
          action: this.actionFromLog(logged),
          log: logged,
          runs: [],
        }
      }
      throw new ApiError(
        404,
        'ACTION_NOT_AVAILABLE',
        '这个动作已经不再可用。',
        'This action is no longer available.',
        { missionId, actionId },
      )
    }
    if (!action.enabled) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        `现在不能执行「${action.label}」。`,
        `Action "${action.labelEn}" is not ready.`,
        { missionId, actionId, reason: action.reason },
      )
    }
    const log = this.createActionLog(missionId, action)
    try {
      let runs: Run[] = []
      switch (action.kind) {
        case 'start_analysis':
          await this.startAnalysis(missionId)
          break
        case 'start_research':
          this.missions.update(missionId, { intent: 'research' })
          await this.startAnalysis(missionId)
          break
        case 'resume_analysis':
          runs = (await this.resumeAnalysis(missionId)).dispatched
          break
        case 'retry_answers':
          runs = await this.retryAnswerRound(missionId)
          break
        case 'continue_mission':
          runs = await this.continueMission(missionId)
          break
        case 'approve_plan':
        case 'start_implementation':
          runs = await this.analysis.startImplementation(missionId, input, action.kind === 'approve_plan')
          break
        case 'wait':
          throw new ApiError(
            409,
            'ACTION_NOT_READY',
            '当前只能等待，没有可执行的动作。',
            'The coordinator is waiting; no action is executable right now.',
            { missionId, actionId },
          )
        default:
          // View-only actions are recorded for audit and executed by the UI.
          break
      }
      const completed = this.finishActionLog(log.id, 'completed', {
        runs: runs.map((run) => run.id),
        kind: action.kind,
      })
      return { action, log: completed, runs }
    } catch (error) {
      this.finishActionLog(log.id, 'failed', {
        message: error instanceof Error ? error.message : String(error),
        kind: action.kind,
      })
      throw error
    }
  }

  private async continueMission(missionId: string): Promise<Run[]> {
    const snapshot = this.getSnapshot(missionId)
    if (!snapshot.actions.some(action => action.kind === 'continue_mission' && action.enabled)) {
      throw new ApiError(409, 'ACTION_NOT_READY', '当前没有可以安全继续的任务阶段。', 'There is no safe continuation for this mission.')
    }
    if (snapshot.mission.phase === 'verifying') {
      this.startVerification(missionId)
      return []
    }
    return await this.advanceSteps(missionId)
  }

  private actionFromLog(log: MissionActionLogEntry): MissionAction {
    return {
      id: log.actionId,
      kind: log.kind,
      label: log.label,
      labelEn: log.labelEn,
      tone: 'ghost',
      enabled: false,
      reason: log.reason,
      reasonEn: log.reason,
      source: 'human',
    }
  }

  private createActionLog(
    missionId: string,
    action: MissionAction,
  ): MissionActionLogEntry {
    const now = nowIso()
    const id = makeId('ACT')
    this.db
      .prepare(
        `INSERT INTO mission_action_log(
          id, mission_id, action_id, kind, label, label_en, status, reason,
          result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, '{}', ?)`,
      )
      .run(
        id,
        missionId,
        action.id,
        action.kind,
        action.label,
        action.labelEn,
        action.reason,
        now,
      )
    return {
      id,
      missionId,
      actionId: action.id,
      kind: action.kind,
      label: action.label,
      labelEn: action.labelEn,
      status: 'requested',
      reason: action.reason,
      createdAt: now,
    }
  }

  private finishActionLog(
    logId: string,
    status: MissionActionLogEntry['status'],
    result: Record<string, unknown>,
  ): MissionActionLogEntry {
    const now = nowIso()
    this.db
      .prepare(
        'UPDATE mission_action_log SET status = ?, result_json = ?, completed_at = ? WHERE id = ?',
      )
      .run(status, JSON.stringify(result), now, logId)
    const row = this.db
      .prepare('SELECT * FROM mission_action_log WHERE id = ?')
      .get(logId) as unknown as ActionLogRow
    return mapActionLog(row)
  }

  private getActionLogById(
    missionId: string,
    actionId: string,
  ): MissionActionLogEntry | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM mission_action_log WHERE mission_id = ? AND action_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(missionId, actionId) as unknown as ActionLogRow | undefined
    return row ? mapActionLog(row) : undefined
  }

  private listActionLog(missionId: string): MissionActionLogEntry[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM mission_action_log WHERE mission_id = ? ORDER BY created_at DESC LIMIT 30',
      )
      .all(missionId) as unknown as ActionLogRow[]
    return rows.map(mapActionLog)
  }

  /**
   * Resume space tasks that were interrupted between phases (for example a
   * coordinator planning turn created no run before the process restarted).
   * Runs themselves are recovered by RunManager; this method reconnects the
   * task-level plan/alignment/step loop.
   */
  async reconcileMissions(): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT id, phase, intent FROM missions
         WHERE (space_id IS NOT NULL OR (intent = 'ask' AND phase = 'analyzing'))
           AND phase IN ('analyzing','aligning','implementing','verifying') AND status <> 'canceled'`,
      )
      .all() as Array<{ id: string; phase: string; intent: MissionIntent }>
    for (const row of rows) {
      const active = this.db
        .prepare(
          `SELECT runs.id FROM runs
           LEFT JOIN run_finalization_jobs finalization
             ON finalization.run_id = runs.id AND finalization.attempt = runs.attempt
           WHERE runs.mission_id = ?
           AND runs.turn_kind IN ('answer','analysis','align','work','verify')
           AND (runs.state IN ('queued','running','waiting','blocked','paused')
             OR (finalization.state IS NOT NULL AND finalization.state <> 'completed')) LIMIT 1`,
        )
        .get(row.id) as { id: string } | undefined
      if (active) continue
      try {
        if (row.phase === 'analyzing') {
          const mission = this.missionRow(row.id)
          if (row.intent === 'ask') {
            await this.analysis.retryAnswerRound(row.id, true)
          } else {
            const analysis = this.readAnalysis(mission)
            if ((analysis.state === 'running' || analysis.state === 'planning') && analysis.candidates.length > 0) {
              await this.resumeAnalysis(row.id)
            } else if (analysis.state === 'planning' || analysis.state === 'running') {
              this.writeAnalysis(row.id, { ...analysis, state: 'idle' })
              await this.startAnalysis(row.id)
            }
          }
        } else if (row.phase === 'aligning') {
          const plan = this.currentPlan(row.id)
          if (plan && plan.state !== 'aligned') {
            await this.requestPlanAlignment(row.id, plan.id)
          }
        } else if (this.getSnapshot(row.id).actions.some(action => action.kind === 'continue_mission' && action.enabled)) {
          await this.continueMission(row.id)
        }
      } catch (error) {
        this.logger.warn({ err: error, missionId: row.id, phase: row.phase }, 'Task reconciliation failed')
      }
    }
  }

  /**
   * Multi-repository dispatch. A collaboration task can fan one operator
   * request out to several repositories in a single action; the coordinator
   * and the plan continue to own ordering and alignment.
   */

  private buildImplementationPrompt(
    mission: MissionRowLite,
    report: RepoAnalysis | undefined,
    plan: AnalysisPlan,
  ): string {
    const interfaces = plan.interfaces
      .filter(
        (item) =>
          item.from.toUpperCase() === report?.projectCode.toUpperCase() ||
          item.to.toUpperCase() === report?.projectCode.toUpperCase(),
      )
      .map((item) => {
        const other =
          item.from.toUpperCase() === report?.projectCode.toUpperCase()
            ? item.to
            : item.from
        return `- ${other} (${item.topic || 'interface'}): ${item.expectation || 'align the contract'}`
      })
    return [
      '## Implement the agreed task',
      `Mission: ${mission.name}`,
      `Mission brief: ${mission.brief}`,
      report ? `Your analysis: ${report.summary}` : 'The coordinator selected your repository as a participant.',
      report?.scope.length ? ['Scope:', ...report.scope.map((item) => `- ${item}`)].join('\n') : '',
      interfaces.length
        ? ['Interfaces to align with other repositories:', ...interfaces].join('\n')
        : '',
      '',
      'Implement only your repository scope. Keep shared contracts stable unless the analysis explicitly requires a change.',
      'Read upstream handoffs and unread messages before editing. Write `.relay/outbox.json` with status and any new handoff/messages when finished.',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }


  async cancelMission(missionId: string, reason: string): Promise<void> {
    const mission = this.missionRow(missionId)
    if (mission.phase === 'canceled') return
    if (mission.phase === 'completed') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '已完成的任务不能取消。',
        'A completed mission cannot be canceled.', { missionId })
    }
    // Stop asynchronous dispatch/finalization before awaiting individual runs.
    this.db.transaction(() => {
      assertNoPendingUnlock(this.db, missionId)
      this.db.prepare("UPDATE missions SET phase = 'canceled', status = 'canceled', updated_at = ? WHERE id = ?")
        .run(nowIso(), missionId)
    })
    const runs = this.db
      .prepare(
        `SELECT id FROM runs WHERE mission_id = ?
         AND state NOT IN ('passed','completed','failed','canceled')`,
      )
      .all(missionId) as Array<{ id: string }>
    for (const run of runs) {
      await this.runs.cancelRun(run.id, reason).catch(() => undefined)
    }
    this.db
      .prepare(
        `UPDATE mission_steps SET state = 'canceled', updated_at = ?
         WHERE mission_id = ? AND state NOT IN ('done','canceled')`,
      )
      .run(nowIso(), missionId)
    this.db
      .prepare(
        "UPDATE mission_threads SET state = 'canceled', updated_at = ? WHERE mission_id = ?",
      )
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'risk_routing',
      subjectType: 'mission',
      subjectId: missionId,
      decision: 'canceled_by_human',
      confidence: 1,
      reason: reason || '人工取消任务。',
      evidence: { canceledRuns: runs.length },
      source: 'human',
      state: 'resolved',
    })
    this.events.emit('mission.canceled', { missionId, reason }, { missionId })
  }

  async createTurnForProject(
    missionId: string,
    projectId: string,
    input: {
      task: string
      taskEn?: string
      prompt: string
      harness?: Harness
      agentId?: string
    },
  ): Promise<{ run: Run; lockAcquired: boolean }> {
    this.ensureThreadsForMission(missionId)
    const thread = this.listThreads(missionId).find(
      (candidate) => candidate.projectId === projectId,
    )
    if (!thread) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '该仓库不属于此任务，无法创建协作回合。',
        'The project is not part of this mission and cannot create a turn.',
        { missionId, projectId },
      )
    }
    const run = await this.createTurn(missionId, thread.id, {
      kind: 'work',
      task: input.task,
      taskEn: input.taskEn,
      prompt: input.prompt,
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    })
    return {
      run,
      lockAcquired: run.state === 'running' || run.state === 'waiting',
    }
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  sendHumanMessage(
    missionId: string,
    input: {
      toThreadId?: string
      type?: MessageType
      body: string
      topic?: string
    },
  ): MissionMessage {
    this.missionRow(missionId)
    assertManualDispatch(this.db, missionId)
    const body = input.body.trim()
    if (!body) {
      throw new ApiError(400, 'VALIDATION_ERROR', '消息正文不能为空。', 'Message body is required.')
    }
    const type = input.type ?? 'note'
    if (!MESSAGE_TYPES.includes(type) || type === 'escalation') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '人工消息类型不合法。',
        'The human message type is invalid.',
        { type },
      )
    }
    if (input.toThreadId) this.requireThreadInMission(missionId, input.toThreadId)
    const prepared = normalizeMessageBody(body, MAX_HUMAN_MESSAGE_CHARS)
    const message = this.createMessage({
      missionId,
      threadId: undefined,
      authorType: 'human',
      authorName: 'Operator',
      toThreadId: input.toThreadId,
      type,
      topic: messageTopic(input.topic, prepared.body),
      body: prepared.body,
      requiresHuman: false,
      round: 1,
    })
    if (message.toThreadId && type !== 'note') this.maybeDispatchReply(message.toThreadId, message.id)
    return message
  }

  replyToMessage(messageId: string, bodyValue: string): MissionMessage {
    const row = this.db
      .prepare(
        'SELECT id, mission_id, thread_id, to_thread_id, type, state, topic, requires_human FROM mission_messages WHERE id = ?',
      )
      .get(messageId) as
      | Pick<MessageRow, 'id' | 'mission_id' | 'thread_id' | 'to_thread_id' | 'type' | 'state' | 'topic' | 'requires_human'>
      | undefined
    if (!row) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '消息不存在。',
        'Message was not found.',
        { messageId },
      )
    }
    assertManualDispatch(this.db, row.mission_id)
    if (row.type === 'escalation' || (row.type === 'question' && row.requires_human)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '请从待处理事项答复该升级。', 'Resolve this escalation in the inbox.')
    }
    if (row.type === 'question' && row.state !== 'pending') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '问题已有答复，请刷新查看。', 'This question has already been answered.')
    }
    const body = bodyValue.trim()
    if (!body) {
      throw new ApiError(400, 'VALIDATION_ERROR', '答复正文不能为空。', 'A reply body is required.')
    }
    const prepared = normalizeMessageBody(body, MAX_HUMAN_MESSAGE_CHARS)
    return this.createMessage({
      missionId: row.mission_id,
      threadId: undefined,
      authorType: 'human',
      authorName: 'Operator',
      toThreadId: row.thread_id ?? row.to_thread_id ?? undefined,
      type: 'answer',
      parentId: messageId,
      body: prepared.body,
      requiresHuman: false,
      round: 1,
      topic: row.topic ?? undefined,
      sourceKey: `reply:${messageId}`,
    })
  }

  createHumanEscalation(
    missionId: string,
    threadId: string,
    bodyValue: string,
  ): MissionMessage {
    assertManualDispatch(this.db, missionId)
    const thread = this.requireThreadInMission(missionId, threadId)
    const body = bodyValue.trim()
    if (!body) {
      throw new ApiError(400, 'VALIDATION_ERROR', '升级说明不能为空。', 'An escalation body is required.')
    }
    const prepared = normalizeMessageBody(body, MAX_HUMAN_MESSAGE_CHARS)
    const active = this.db
      .prepare(
        `SELECT id FROM runs WHERE thread_id = ?
         AND turn_state IN ('queued','running','review','waiting_reply')
         ORDER BY turn_index DESC LIMIT 1`,
      )
      .get(thread.id) as { id: string } | undefined
    return this.escalate({
      missionId,
      threadId: thread.id,
      ...(active ? { runId: active.id } : {}),
      reason: 'human_request',
      body: prepared.body,
      suggestedOptions: ['answer', 'stop'],
    })
  }

  async decideInbox(
    messageId: string,
    input: { decision?: 'answer' | 'approve' | 'reject'; body: string },
  ): Promise<{ escalation: MissionMessage; messages: MissionMessage[] }> {
    const row = this.db
      .prepare("SELECT * FROM mission_messages WHERE id = ? AND type = 'escalation'")
      .get(messageId) as unknown as MessageRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '升级记录不存在。', 'Escalation was not found.', {
        messageId,
      })
    }
    assertManualDispatch(this.db, row.mission_id)
    if (row.state !== 'pending') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该升级已经处理。',
        'The escalation has already been resolved.',
        { messageId },
      )
    }
    const prepared = normalizeMessageBody(input.body.trim(), MAX_HUMAN_MESSAGE_CHARS)
    const body = prepared.body
    if (!body) {
      throw new ApiError(400, 'VALIDATION_ERROR', '答复不能为空。', 'A decision body is required.')
    }
    const context = parseJson<{
      relatedThreadIds?: string[]
      reason?: string
      decisionId?: string
    }>(row.context_json, {})
    const related = context.relatedThreadIds?.length
      ? context.relatedThreadIds
      : row.to_thread_id
        ? [row.to_thread_id]
        : row.thread_id
          ? [row.thread_id]
          : []
    const now = nowIso()
    const messages: MissionMessage[] = []
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ?")
        .run(now, messageId)
      if (row.parent_id) {
        this.db
          .prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'pending'")
          .run(now, row.parent_id)
      }
      if (context.decisionId) {
        this.db
          .prepare(
            "UPDATE mission_decisions SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'needs_human'",
          )
          .run(now, context.decisionId)
      }
      for (const threadId of related) {
        messages.push(
          this.createMessage({
            missionId: row.mission_id,
            threadId: undefined,
            authorType: 'human',
            authorName: 'Operator',
            toThreadId: threadId,
            type: 'decision',
            body,
            parentId: row.id,
            requiresHuman: false,
            round: Number(row.round) + 1,
          }),
        )
        this.db
          .prepare("UPDATE mission_threads SET state = 'idle', updated_at = ? WHERE id = ? AND state = 'escalated'")
          .run(now, threadId)
        if (context.reason === 'round_limit') {
          this.db
            .prepare('UPDATE mission_threads SET round_grants = round_grants + 1 WHERE id = ?')
            .run(threadId)
        }
        if (context.reason === 'turn_budget') {
          this.db
            .prepare('UPDATE mission_threads SET turn_budget = turn_budget + 10 WHERE id = ?')
            .run(threadId)
        }
      }
    })
    for (const threadId of related) {
      const escalatedRuns = this.db
        .prepare("SELECT id, attempt FROM runs WHERE thread_id = ? AND turn_state = 'escalated'")
        .all(threadId) as Array<{ id: string; attempt: number }>
      for (const run of escalatedRuns) {
        await this.runs.completeRun(run.id, 'Human resolved the collaboration escalation.', run.attempt)
      }
      this.emitThreadUpdated(threadId)
      this.maybeDispatchReply(threadId, messageId)
    }
    this.events.emit(
      'collaboration.escalation.resolved',
      { messageId, missionId: row.mission_id, relatedThreadIds: related },
      { missionId: row.mission_id },
    )
    const escalation = mapMessage(
      this.db.prepare('SELECT * FROM mission_messages WHERE id = ?').get(messageId) as unknown as MessageRow,
    )
    return { escalation, messages }
  }

  // -------------------------------------------------------------------------
  // Run hooks
  // -------------------------------------------------------------------------


  updateHandoff(
    runId: string,
    patch: { title?: string; summary?: string; content?: string },
  ): ArtifactView {
    const run = this.runs.getRunView(runId)
    assertManualDispatch(this.db, run.missionId)
    if (run.state !== 'waiting') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '仅等待验收的运行可以编辑 handoff。',
        'Only a waiting run can edit its handoff draft.',
        { runId, state: run.state },
      )
    }
    const current = run.handoffArtifactId
      ? this.artifacts.get(run.handoffArtifactId)
      : undefined
    const version = this.db
      .prepare("SELECT COUNT(*) AS count FROM artifacts WHERE run_id = ? AND kind = 'handoff'")
      .get(runId) as { count: number }
    const next = this.artifacts.createFromText({
      runId,
      name: `${runId}-handoff-v${Number(version.count) + 1}.md`,
      title: patch.title || current?.title || `${runId} handoff`,
      kind: 'handoff',
      content: clampText(patch.content ?? current?.content ?? '', MAX_HANDOFF_BYTES),
      summary: patch.summary ?? current?.summary ?? 'Handoff',
      summaryEn: patch.summary ?? current?.summaryEn ?? 'Handoff',
    })
    this.db.prepare('UPDATE runs SET handoff_artifact_id = ? WHERE id = ?').run(next.id, runId)
    this.events.appendRunEvent(runId, {
      kind: 'artifact',
      text: `handoff 草稿已更新：${next.name}`,
      textEn: `Handoff draft updated: ${next.name}`,
    })
    this.events.emit(
      'collaboration.handoff.updated',
      { runId, artifactId: next.id },
      { missionId: run.missionId, runId },
    )
    return next
  }



  /**
   * Manually queues an adversarial review on a finished work run. Unlike the
   * automatic cross-review it is always available (provided the repository
   * allows a second harness) and asks the reviewer to actively falsify the
   * change instead of merely approving it.
   */







  // -------------------------------------------------------------------------
  // Outbox and routing
  // -------------------------------------------------------------------------






  // -------------------------------------------------------------------------
  // Escalation / handoff / dependencies
  // -------------------------------------------------------------------------








}

