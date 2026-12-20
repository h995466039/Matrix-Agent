/**
 * RELAY wire contract.
 *
 * These declarations are the single source of truth for every payload the REST
 * API and MCP control plane exchange with clients. The web console re-exports
 * this file (see frontend/src/types.ts) instead of keeping a hand-copied twin,
 * so renaming a field breaks the build on both sides at once.
 *
 * Keep this file free of imports and of Node-only types: the browser compiler
 * reads it too.
 */
export type Locale = 'zh' | 'en'

export type Route =
  | 'overview'
  | 'agents'
  | 'spaces'
  | 'missions'
  | 'collaboration'
  | 'runs'
  | 'artifacts'
  | 'approvals'
  | 'inbox'
  | 'projects'
  | 'settings'

export type Harness = 'DSH' | 'OPENCODE' | 'PI'

export type RunState =
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'paused'
  | 'passed'
  | 'failed'
  | 'canceled'
  | 'queued'
  | 'completed'

export type Capability = 'guide' | 'pause' | 'cancel' | 'evidence'

export type EventKind =
  | 'tool'
  | 'test'
  | 'commit'
  | 'signal'
  | 'state'
  | 'artifact'
  | 'approval'
  | 'probe'

export type ArtifactKind =
  | 'patch'
  | 'test-report'
  | 'log'
  | 'contract'
  | 'capsule'
  | 'manifest'
  | 'handoff'
  | 'design'

export type MissionStatus =
  | 'live'
  | 'watching'
  | 'blocked'
  | 'queued'
  | 'planned'
  | 'completed'
  | 'canceled'

export type DependencyState = 'frozen' | 'active' | 'waiting' | 'blocked' | 'completed'

export type AcceptanceGateState = 'passed' | 'blocked' | 'pending' | 'observing'

export type StepState = 'done' | 'active' | 'blocked' | 'pending' | 'failed'

export type TestCaseStatus = 'passed' | 'failed' | 'skipped'

export type AcceptanceCheckState = 'passed' | 'active' | 'blocked' | 'pending'

export type CrossReviewState = 'approved' | 'reviewing' | 'pending' | 'changes_requested'

export type RiskLevel = 'low' | 'medium' | 'high'

export type ApprovalState = 'pending' | 'approved' | 'rejected'

export type RunnerStatus = 'online' | 'degraded' | 'offline'

export type HarnessMode = 'cli-stream' | 'pty-supervisor' | 'local-api'

export type AutonomyLevel = 'observe' | 'approve-critical' | 'autonomous-audited'

export type DensityMode = 'comfortable' | 'compact'

export type MotionMode = 'full' | 'reduced'

export type ThemeMode = 'dark' | 'light'

export type AgentAccent = 'amber' | 'mint' | 'sky' | 'coral' | 'violet'

export type AgentIcon =
  | 'bot'
  | 'code'
  | 'shield'
  | 'cpu'
  | 'sparkles'
  | 'git-branch'
  | 'terminal'
  | 'layers'

export interface CustomAgent {
  id: string
  name: string
  nameEn: string
  role: string
  roleEn: string
  description: string
  descriptionEn: string
  systemPrompt: string
  harness: Harness
  provider: string
  model: string
  reasoningEffort: string
  accent: AgentAccent
  icon: AgentIcon
  tags: string[]
  enabled: boolean
  builtin: boolean
  usageCount: number
  threadCount: number
  /** Isolated invocations currently running for this shared profile. */
  activeInvocations: number
  /** Distinct repositories that have pulled this profile up. */
  repoCount: number
  lastInvokedAt?: string
  createdAt: string
  updatedAt: string
}

export interface Project {
  id: string
  code: string
  name: string
  nameEn: string
  path: string
  branch: string
  writerLock: string | null
  allowedHarnesses: Harness[]
  lastCommit: string
  lastActivity: string
  policy: string
  policyEn: string
  worktreeRoot: string
  autoCrossReview: boolean
  /**
   * Optional shared agent this repository pulls up by default. The repository
   * agent itself is the mission thread + harness; the shared profile only
   * supplies a persona for an isolated invocation.
   */
  agentId?: string
}

export interface MissionDependency {
  id: string
  label: string
  labelEn: string
  from: string
  to: string
  state: DependencyState
  detail: string
  detailEn: string
}

export interface AcceptanceGate {
  id: string
  label: string
  labelEn: string
  detail: string
  detailEn: string
  state: AcceptanceGateState
}

export interface CoordinatorDecision {
  id: string
  phase: 'dispatch' | 'completion' | 'analysis' | string
  decision: 'allow' | 'block' | 'approve' | 'rework' | 'abstain' | 'dispatch' | string
  reason: string
  guidance: string
  createdAt: string
  threadId?: string
  runId?: string
  candidates?: Array<{ projectCode: string; focus: string }>
  model: string
  latencyMs: number
}

export interface CoordinatorConfig {
  enabled: boolean
  /**
   * `rules` is the fast System 1 classifier used by collaboration spaces.
   * `model` keeps the legacy engine-backed gate for old missions.
   */
  mode: 'rules' | 'model'
  autoAccept: boolean
  harness: Harness
  provider: string
  model: string
  reasoningEffort: string
  instructions: string
  lastDecision?: CoordinatorDecision
  history: CoordinatorDecision[]
}

export type MissionPhase =
  | 'draft'
  | 'analyzing'
  | 'aligning'
  | 'planned'
  | 'implementing'
  | 'verifying'
  | 'reworking'
  | 'completed'
  | 'canceled'

export type MissionIntent =
  | 'ask'
  | 'research'
  | 'build'
  | 'test'
  | 'review'
  | 'coordinate'

export type MissionActionKind =
  | 'wait'
  | 'open_messages'
  | 'open_repo_chat'
  | 'start_analysis'
  | 'resume_analysis'
  | 'retry_answers'
  | 'continue_mission'
  | 'start_research'
  | 'approve_plan'
  | 'start_implementation'
  | 'accept_delivery'
  | 'rework_delivery'
  | 'run_verification'
  | 'request_review'
  | 'export_brief'
  | 'replay'
  | 'new_task'

export interface MissionAction {
  id: string
  kind: MissionActionKind
  label: string
  labelEn: string
  tone: 'primary' | 'secondary' | 'danger' | 'ghost'
  enabled: boolean
  reason: string
  reasonEn: string
  targetCode?: string
  source: 'coordinator' | 'system' | 'human'
}

export interface MissionActionLogEntry {
  id: string
  missionId: string
  actionId: string
  kind: MissionActionKind
  label: string
  labelEn: string
  status: 'requested' | 'completed' | 'failed'
  reason: string
  createdAt: string
  completedAt?: string
}

export type AnalysisState = 'idle' | 'planning' | 'running' | 'complete' | 'blocked'

export type AnalysisDirection = 'provides' | 'consumes' | 'both'

export interface AnalysisInterface {
  projectCode: string
  topic: string
  expectation: string
  direction: AnalysisDirection
  contract: string
  version: number
}

export interface AnalysisRelation {
  fromProjectCode: string
  toProjectCode: string
  type: RelationType
  topic: string
  detail: string
  confidence: number
}

export interface RepoAnalysis {
  threadId: string
  projectCode: string
  projectName: string
  runId: string
  involved: boolean
  confidence: string
  summary: string
  scope: string[]
  interfaces: AnalysisInterface[]
  steps: OutboxAnalysisStep[]
  relations: AnalysisRelation[]
  questions: string[]
  risks: string[]
  state: 'pending' | 'reported' | 'failed' | 'skipped'
  createdAt: string
  updatedAt: string
}

export interface AnalysisPlan {
  summary: string
  participants: string[]
  skipped: string[]
  interfaces: Array<{
    from: string
    to: string
    topic: string
    expectation: string
  }>
  warnings: string[]
  createdAt: string
}

export interface MissionAnalysis {
  state: AnalysisState
  candidates: Array<{ projectCode: string; focus: string }>
  reports: RepoAnalysis[]
  plan?: AnalysisPlan
  reason?: string
  coordinatorDecision?: CoordinatorDecision
  updatedAt?: string
}

export type PlanState = 'draft' | 'proposed' | 'aligning' | 'aligned' | 'superseded'

export type MissionStepState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'review'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'canceled'

export type StepAcceptanceState = 'pending' | 'accepted' | 'rework' | 'waived'

export type StepAcceptanceCheckKind = 'evidence' | 'test' | 'artifact' | 'manual'

export type StepAcceptanceCheckState = 'pending' | 'passed' | 'failed'

export interface StepAcceptanceCheck {
  label: string
  kind: StepAcceptanceCheckKind
  required: boolean
  state: StepAcceptanceCheckState
  detail: string
}

export type PlanAckState = 'pending' | 'accepted' | 'changes_requested'

export type InterfaceState =
  | 'proposed'
  | 'aligned'
  | 'conflict'
  | 'frozen'
  | 'delivered'
  | 'verified'
  | 'changed'
  | 'deprecated'

export type DecisionCategory =
  | 'repo_routing'
  | 'plan_alignment'
  | 'interface_conflict'
  | 'progress_drift'
  | 'verification'
  | 'risk_routing'

export type DecisionState = 'recorded' | 'needs_human' | 'resolved' | 'superseded'

export type VerificationState =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'needs_human'

export interface MissionPlan {
  id: string
  missionId: string
  version: number
  state: PlanState
  summary: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface MissionStep {
  id: string
  missionId: string
  planId: string
  projectId: string
  projectCode: string
  threadId?: string
  title: string
  description: string
  state: MissionStepState
  dependsOn: string[]
  acceptance: string[]
  acceptanceState: StepAcceptanceState
  acceptanceChecks: StepAcceptanceCheck[]
  acceptanceNote: string
  acceptedAt?: string
  acceptedBy?: string
  orderIndex: number
  progress: number
  runId?: string
  createdAt: string
  updatedAt: string
}

export interface MissionPlanAck {
  planId: string
  projectId: string
  projectCode: string
  threadId: string
  state: PlanAckState
  note: string
  revisedSteps: OutboxAnalysisStep[]
  createdAt: string
  updatedAt: string
}

export interface MissionInterface {
  id: string
  missionId: string
  planId: string
  fromProjectCode: string
  toProjectCode: string
  topic: string
  ownerProjectCode: string
  contractRef?: string
  contractContent: string
  contractChecksum: string
  providerStepId?: string
  consumerStepId?: string
  deliveredAttemptId?: string
  deliveredAt?: string
  deliveryEvidence?: string
  verifiedAttemptId?: string
  verifiedAt?: string
  state: InterfaceState
  version: number
  proposal: string
  createdAt: string
  updatedAt: string
}

export interface MissionDecision {
  id: string
  missionId: string
  category: DecisionCategory
  subjectType: string
  subjectId?: string
  decision: string
  confidence: number
  reason: string
  evidence: unknown
  source: 'rule' | 'model' | 'human'
  model?: string
  state: DecisionState
  createdAt: string
  resolvedAt?: string
}

export interface StepProgressRecord {
  id: string
  missionId: string
  stepId: string
  projectCode: string
  state: string
  percent: number
  summary: string
  blocker?: string
  runId?: string
  createdAt: string
  updatedAt: string
}

export interface VerificationCheck {
  label: string
  state: 'passed' | 'failed' | 'pending' | 'blocked'
  detail: string
}

export interface JointTestReport {
  revision: string
  state: 'passed' | 'failed'
  startedAt: string
  finishedAt: string
  summary: string
  checks: Array<{ name: string; passed: boolean; detail?: string }>
  projects: Array<{ code: string; commit: string; runId: string }>
}

export interface JointTestStatus {
  revision: string
  ready: boolean
  running: boolean
  reason?: 'unconfigured' | 'invalid_runner' | 'not_ready' | 'missing_commit' | 'single_repo'
  projects: JointTestReport['projects']
  report?: JointTestReport
  reportId?: string
  stale: boolean
}

export interface ThreadHealth {
  missionId: string
  projectCode: string
  used: number
  limit: number
  elapsedSeconds: number
  idleSeconds: number
  waitingSeconds: number
  queueSeconds: number
  repeatedQuestions: number
  signals: Array<'quiet' | 'queue' | 'question' | 'repeat' | 'budget'>
}

export interface MissionVerification {
  id: string
  missionId: string
  planId: string
  scope: 'repo' | 'interface' | 'integration'
  subject: string
  state: VerificationState
  checks: VerificationCheck[]
  summary: string
  createdAt: string
  updatedAt: string
}

export type MissionMemoryKind =
  | 'fact'
  | 'decision'
  | 'constraint'
  | 'question'
  | 'hypothesis'
  | 'finding'

export type MissionMemoryState = 'open' | 'confirmed' | 'resolved' | 'dismissed'

/**
 * Shared mission memory. Facts and decisions keep everyone aligned; questions
 * and hypotheses make the investigation state explicit instead of hiding it
 * inside one agent's context window.
 */
export interface MissionMemoryEntry {
  id: string
  missionId: string
  kind: MissionMemoryKind
  title: string
  body: string
  state: MissionMemoryState
  ownerProjectCode?: string
  source: 'human' | 'agent' | 'system'
  confidence: number
  pinned: boolean
  createdAt: string
  updatedAt: string
  resolvedAt?: string
}

export interface SpaceExchangeFile {
  missionId: string
  projectId: string
  projectCode: string
  runId: string
  name: string
  sizeBytes: number
  updatedAt: string
}

export interface Space {
  id: string
  code: string
  name: string
  nameEn: string
  brief: string
  briefEn: string
  projectIds: string[]
  /** Absolute Relay-managed archive; never the agent's working directory. */
  exchangeDir?: string
  /** User-selected parent only; omitted for the default archive. */
  exchangeParentDir?: string
  coordinator: CoordinatorConfig
  taskCount: number
  activeTaskCount: number
  createdAt: string
  updatedAt: string
}

export interface Mission {
  id: string
  managed?: boolean
  code: string
  name: string
  nameEn: string
  status: MissionStatus
  phase: MissionPhase
  intent: MissionIntent
  deliveryState?: MissionDelivery['state']
  dispatchHold?: { id: string; reason: string; createdAt: string }
  runningTurns?: number
  queuedTurns?: number
  openQuestions?: number
  summary: string
  summaryEn: string
  brief: string
  briefEn: string
  owner: string
  ownerEn?: string
  updated: string
  spaceId?: string
  projectIds: string[]
  activeRuns: number
  blockedItems: number
  dependencies: MissionDependency[]
  coordinator: CoordinatorConfig
  analysis: MissionAnalysis
  gates: AcceptanceGate[]
  threads?: MissionThread[]
  edges?: MissionEdge[]
  /** Cross-repository relationships discovered during analysis. */
  relations: MissionRelation[]
}

export interface NodeStep {
  id: string
  label: string
  labelEn: string
  state: StepState
  duration: string
  toolCalls: number
  summary: string
  summaryEn: string
}

export interface TestCaseResult {
  id: string
  suite: string
  name: string
  status: TestCaseStatus
  durationMs: number
  errorTrace?: string
}

export interface AcceptanceCheck {
  id: string
  label: string
  labelEn: string
  state: AcceptanceCheckState
  note: string
  noteEn: string
}

export interface CrossReview {
  reviewer: Harness
  state: CrossReviewState
  note: string
  noteEn: string
  updatedAt: string
}

export interface ArtifactItem {
  id: string
  runId: string
  attempt?: number
  missionId: string
  projectCode: string
  harness: Harness
  name: string
  title: string
  kind: ArtifactKind
  size: string
  createdAt: string
  checksum: string
  summary: string
  summaryEn: string
  content: string
}

export interface RunEvent {
  id: string
  time: string
  kind: EventKind
  text: string
  textEn: string
  detail?: string
  detailEn?: string
  tool?: string
}

export interface DiffFile {
  path: string
  additions: number
  deletions: number
  status: 'modified' | 'added' | 'deleted'
  hunks: string
}

export interface RunEvidence {
  filesTouched: number
  insertions: number
  deletions: number
  testsPassed: number
  testsFailed: number
  testsSkipped: number
  commit: {
    sha: string
    message: string
    messageEn: string
    time: string
  }
  artifacts: ArtifactItem[]
  diffFiles: DiffFile[]
}

export interface RunResult {
  summary: string
  summaryEn: string
  contractImpact: string
  contractImpactEn: string
  crossReview: CrossReview
  acceptanceChecks: AcceptanceCheck[]
  testCases: TestCaseResult[]
  rawLogs: string[]
}

export type RunFinalizationState = 'pending' | 'running' | 'completed' | 'retrying'

export interface RunFinalization {
  state: RunFinalizationState
  attempts: number
  lastError?: string
  nextRetryAt?: string
  startedAt: string
  completedAt?: string
  updatedAt: string
}

export interface Run {
  attempt?: number
  id: string
  taskId: string
  task: string
  taskEn: string
  prompt: string
  projectId: string
  projectCode: string
  projectName: string
  missionId: string
  missionName: string
  missionNameEn: string
  harness: Harness
  provider: string
  model: string
  reasoningEffort: string
  phase: string
  phaseEn: string
  state: RunState
  elapsedSeconds: number
  startedAt: string
  startedAtEn?: string
  branch: string
  worktree: string
  capabilities: Capability[]
  currentActivity: string
  currentActivityEn: string
  lastEvent: string
  lastEventEn: string
  events: RunEvent[]
  evidence: RunEvidence
  steps: NodeStep[]
  lastOutputAt?: string
  lastOutput?: string
  engineResult?: string
  engineResultEn?: string
  coordinator?: CoordinatorDecision
  idleSeconds?: number
  stalled?: boolean
  pid?: number
  cancelRequested?: boolean
  result: RunResult
  blockedReason?: string
  blockedReasonEn?: string
  threadId?: string
  turnIndex?: number
  turnKind?: TurnKind
  turnState?: TurnState
  triggerMessageId?: string
  parentRunId?: string
  reviewRequired?: boolean
  checkpointCommit?: string
  handoffArtifactId?: string
  stepId?: string
  agentId?: string
  agentName?: string
  agentAccent?: AgentAccent
  agentIcon?: AgentIcon
  finalization?: RunFinalization
}

export interface Approval {
  holderAttempt?: number
  id: string
  title: string
  titleEn: string
  runId: string
  missionId: string
  projectCode: string
  requestedBy: Harness
  triggerType: string
  risk: RiskLevel
  state: ApprovalState
  requestedAction: string
  requestedActionEn: string
  rationale: string
  rationaleEn: string
  requestedAt: string
  evidence: string[]
  evidenceEn: string[]
}

export interface Runner {
  harness: Harness
  status: RunnerStatus
  latency: string
  queue: number
}

export interface TickerEvent {
  time: string
  code: string
  text: string
  textEn: string
  runId?: string
}

export interface HarnessCapabilities {
  structuredEvents: boolean
  midRunInput: boolean
  pause: boolean
  resume: boolean
  approval: boolean
  usage: boolean
}

export interface HarnessConfig {
  harness: Harness
  enabled: boolean
  mode: HarnessMode
  endpoint: string
  provider: string
  defaultModel: string
  reasoningEffort: string
  maxConcurrency: number
  stallTimeoutSec: number
  heartbeatSec: number
  capabilities: HarnessCapabilities
  status: RunnerStatus
  latencyMs: number
  queue: number
  lastProbeAt: string
  notes: string
  notesEn: string
  /** Absolute command the control plane actually resolves and spawns. */
  resolvedCommand?: string
}

export interface ApprovalTriggers {
  lockRelease: boolean
  contractChange: boolean
  stagePromote: boolean
  externalPush: boolean
}

export interface PlatformConfig {
  autonomyLevel: AutonomyLevel
  oneWriterPerRepo: boolean
  requireCrossReview: boolean
  autoContextCapsule: boolean
  answerMode: 'engine' | 'local'
  worktreeRoot: string
  branchTemplate: string
  liveSimulation: boolean
  density: DensityMode
  motionMode: MotionMode
  approvalTriggers: ApprovalTriggers
  harnesses: HarnessConfig[]
}

export interface EngineModel {
  id: string
  name: string
  reasoning: string[]
}

export interface EngineProvider {
  id: string
  models: EngineModel[]
}

export interface EngineNativeConfig {
  provider: string
  model: string
  reasoningEffort: string
  configPath?: string | null
  configPaths: string[]
  warnings: string[]
}

export interface EngineConfigInfo {
  harness: Harness
  native: EngineNativeConfig
  providers: EngineProvider[]
  reasoningOptions: string[]
  notes: string[]
  supportsNativeWrite: boolean
  supportsNativeReasoning: boolean
  override: {
    provider: string
    model: string
    reasoningEffort: string
  }
}

export interface ToastMessage {
  title: string
  detail?: string
}

// ---------------------------------------------------------------------------
// Collaboration core (v2). Thread / Turn / Edge / Message / Handoff.
// ---------------------------------------------------------------------------

export type ThreadState =
  | 'idle'
  | 'active'
  | 'review'
  | 'waiting_dependency'
  | 'waiting_reply'
  | 'escalated'
  | 'completed'
  | 'failed'
  | 'canceled'

export type TurnKind = 'work' | 'reply' | 'review' | 'analysis' | 'align' | 'verify' | 'answer'

export type TurnState =
  | 'pending_dependency'
  | 'queued'
  | 'running'
  | 'review'
  | 'waiting_reply'
  | 'escalated'
  | 'completed'
  | 'failed'
  | 'canceled'

export type EdgeGate = 'upstream_passed' | 'interface'

export type EdgeState = 'waiting' | 'frozen' | 'active' | 'completed' | 'blocked'

export type MessageType =
  | 'handoff'
  | 'question'
  | 'answer'
  | 'decision'
  | 'note'
  | 'escalation'

export type MessageAuthorType = 'agent' | 'human' | 'system'

export type MessageState = 'pending' | 'resolved' | 'escalated' | 'superseded'

export interface MissionThread {
  id: string
  missionId: string
  projectId: string
  projectCode: string
  projectName: string
  role: string
  harness: Harness
  sessionId?: string
  state: ThreadState
  initialTask: string
  currentGoal: string
  goalCompleted: boolean
  worktree?: string
  branch?: string
  lastSeenSeq: number
  turnBudget: number
  roundGrants: number
  agentId?: string
  createdAt: string
  updatedAt: string
}

export interface MissionEdge {
  id: string
  missionId: string
  fromThreadId: string
  toThreadId: string
  fromProjectCode: string
  toProjectCode: string
  gate: EdgeGate
  state: EdgeState
  handoffArtifactId?: string
  handoffTitle?: string
  handoffChecksum?: string
  frozenAt?: string
  createdAt: string
  updatedAt: string
}

/**
 * Repository relationships discovered while a collaboration task executes.
 *
 * - hierarchy: parent contains a child layer (from = parent, to = child)
 * - authority: superior directs a subordinate (from = superior, to = subordinate)
 * - dependency: downstream needs upstream output (from = downstream, to = upstream)
 * - interface: peers exchange a contract (direction is canonicalised)
 */
export type RelationType = 'hierarchy' | 'authority' | 'dependency' | 'interface'

export type RelationSource = 'analysis' | 'human' | 'system'

export type RelationState = 'proposed' | 'confirmed' | 'conflict' | 'stale'

export interface MissionRelation {
  id: string
  missionId: string
  fromProjectCode: string
  toProjectCode: string
  type: RelationType
  topic: string
  detail: string
  source: RelationSource
  confidence: number
  state: RelationState
  createdAt: string
  updatedAt: string
}

export interface MissionMessage {
  id: string
  seq: number
  missionId: string
  threadId?: string
  authorType: MessageAuthorType
  authorName: string
  toThreadId?: string
  toProjectCode?: string
  type: MessageType
  topic?: string
  body: string
  artifactId?: string
  parentId?: string
  context?: unknown
  state: MessageState
  requiresHuman: boolean
  round: number
  createdAt: string
  resolvedAt?: string
}

export interface HandoffDraft {
  title: string
  kind: string
  summary: string
  content: string
  artifactId?: string
  checksum?: string
}

export interface MissionDelivery {
  state: 'pending' | 'accepted' | 'reworking'
  decidedAt?: string
  stepId?: string
  reason?: string
}

export interface DeliveryStepEvidence {
  id: string
  packageId?: string
  projectCode: string
  title: string
  acceptanceState: StepAcceptanceState
  acceptedBy?: string
  acceptedAt?: string
  acceptanceNote: string
  runId?: string
  attempt?: number
  commit?: string
  checkpoint?: string
  tests?: { passed: number; failed: number; skipped: number }
  diff?: { files: number; additions: number; deletions: number }
  artifacts: Array<Pick<ArtifactItem, 'id' | 'kind' | 'name' | 'checksum'>>
}

export interface DeliveryEvidence {
  revision: string
  planId: string
  planVersion: number
  assignment?: {
    proposalId: string
    proposalRevision: number
    confirmationId: string
    assignmentDigest: string
  }
  steps: DeliveryStepEvidence[]
  contracts: Array<Pick<MissionInterface, 'id' | 'version' | 'contractChecksum' | 'state'>>
  verifications: Array<Pick<MissionVerification, 'id' | 'scope' | 'subject' | 'state'> & { checksum: string }>
  verification: 'current' | 'stale' | 'legacy'
  joint: {
    required: boolean
    revision: string
    reportId?: string
    reportRevision?: string
    reportChecksum?: string
    state: 'passed' | 'failed' | 'running' | 'stale' | 'not_run' | NonNullable<JointTestStatus['reason']>
  }
}

export interface AnswerRound {
  questionId: string
  targets: Array<{
    projectId: string
    threadId: string
    projectCode: string
    runId?: string
    attempt?: number
    state: 'answered' | 'failed' | 'empty' | 'active' | 'finalizing' | 'missing'
    reason?: string
  }>
}

export interface CollaborationSnapshot {
  managedDigest?: string
  assignment?: import('../assignment-types.js').Proposal
  mission: Mission
  answerRound?: AnswerRound
  directions?: import('../collaboration/direction-types.js').MissionDirection[]
  delivery?: MissionDelivery
  deliveryEvidence?: DeliveryEvidence
  threads: MissionThread[]
  edges: MissionEdge[]
  messages: MissionMessage[]
  hasEarlierMessages?: boolean
  pendingQuestions?: MissionMessage[]
  turns: Run[]
  escalations: MissionMessage[]
  plan?: MissionPlan
  steps: MissionStep[]
  acks: MissionPlanAck[]
  interfaces: MissionInterface[]
  relations: MissionRelation[]
  decisions: MissionDecision[]
  progress: StepProgressRecord[]
  verifications: MissionVerification[]
  memory: MissionMemoryEntry[]
  actions: MissionAction[]
  actionLog: MissionActionLogEntry[]
  budget: {
    maxTurnsPerThread: number
    defaultRoundBudget: number
  }
}

export interface OutboxMessage {
  to: string
  type: MessageType
  topic?: string
  body: string
  reason?: string
  expectedResult?: string
  blocking?: boolean
  requiresHuman?: boolean
  parentId?: string | null
}

export interface OutboxAnalysisStep {
  title?: string
  description?: string
  dependsOn?: string[]
  acceptance?: string[]
  acceptanceChecks?: Array<{
    label?: string
    kind?: string
    required?: boolean
  }>
}

export interface OutboxAnalysis {
  involved?: boolean
  confidence?: string
  summary?: string
  scope?: string[]
  interfaces?: Array<{
    project?: string
    topic?: string
    expectation?: string
    direction?: AnalysisDirection
    contract?: string
    version?: number
  }>
  steps?: OutboxAnalysisStep[]
  relations?: Array<{
    project?: string
    type?: string
    topic?: string
    detail?: string
    confidence?: number
  }>
  questions?: string[]
  risks?: string[]
}

export interface OutboxPlanAck {
  state?: 'accepted' | 'changes_requested'
  note?: string
  steps?: OutboxAnalysisStep[]
}

export interface OutboxVerification {
  passed?: boolean
  summary?: string
  checks?: Array<{
    label?: string
    state?: 'passed' | 'failed' | 'pending' | 'blocked'
    detail?: string
  }>
}

export interface OutboxDocument {
  caseConfirm?: Array<{
    caseId: string; resolution: string; evidenceRefs?: string[]
    consumerStepId?: string; checkId?: string; contractRevision?: string
  }>
  schemaVersion?: number
  status?: 'completed' | 'needs_reply' | 'escalate' | 'failed'
  summary?: string
  handoff?: {
    title?: string
    kind?: string
    summary?: string
    content?: string
  } | null
  analysis?: OutboxAnalysis | null
  planAck?: OutboxPlanAck | null
  verification?: OutboxVerification | null
  selfCheck?: Array<{
    label?: string
    state?: 'passed' | 'failed' | 'pending'
    detail?: string
  }> | null
  messages?: OutboxMessage[]
}

export interface InboxItem extends MissionMessage {
  missionName: string
  missionCode: string
  threadRole?: string
  waitingSince: string
}

// ---------------------------------------------------------------------------
// Backend-only extensions. They are additive to the frontend-facing contract.
// ---------------------------------------------------------------------------

export interface HarnessConfigRuntime extends HarnessConfig {
  version?: string
  probeError?: string
  resolvedCommand?: string
}

export interface PlatformConfigRuntime extends Omit<PlatformConfig, 'harnesses'> {
  harnesses: HarnessConfigRuntime[]
  approvalInterceptionSupport?: Partial<Record<keyof ApprovalTriggers, boolean>>
}

export interface ApiSuccess<T> {
  ok: true
  data: T
  serverTime: string
}

export interface ApiFailure {
  ok: false
  error: {
    code: string
    message: string
    messageEn: string
    details?: unknown
  }
  serverTime: string
}

export interface AdapterProbeResult {
  status: RunnerStatus
  latencyMs: number
  version: string
  lastProbeAt: string
  probeError?: string
  resolvedCommand?: string
}

export type NormalizedEventKind =
  | 'session'
  | 'status'
  | 'text'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'usage'
  | 'final'
  | 'error'
  | 'raw'

export interface NormalizedAdapterEvent {
  kind: NormalizedEventKind
  text: string
  textEn?: string
  detail?: string
  tool?: string
  data?: unknown
  /** The original JSON event emitted by the harness, used for step tracking. */
  raw?: Record<string, unknown>
}
