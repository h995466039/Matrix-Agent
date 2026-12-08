export type Locale = 'zh' | 'en'

export type Route =
  | 'overview'
  | 'agents'
  | 'missions'
  | 'collaboration'
  | 'runs'
  | 'artifacts'
  | 'approvals'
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

export type MissionStatus = 'live' | 'watching' | 'blocked' | 'queued' | 'planned' | 'completed'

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
  phase: 'dispatch' | 'completion' | string
  decision: 'allow' | 'block' | 'approve' | 'rework' | 'abstain' | string
  reason: string
  guidance: string
  createdAt: string
  threadId?: string
  runId?: string
  model: string
  latencyMs: number
}

export interface CoordinatorConfig {
  enabled: boolean
  harness: Harness
  provider: string
  model: string
  reasoningEffort: string
  instructions: string
  lastDecision?: CoordinatorDecision
  history: CoordinatorDecision[]
}

export interface Mission {
  id: string
  code: string
  name: string
  nameEn: string
  status: MissionStatus
  summary: string
  summaryEn: string
  brief: string
  briefEn: string
  owner: string
  ownerEn?: string
  updated: string
  projectIds: string[]
  activeRuns: number
  blockedItems: number
  dependencies: MissionDependency[]
  coordinator: CoordinatorConfig
  gates: AcceptanceGate[]
  threads?: MissionThread[]
  edges?: MissionEdge[]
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

export interface Run {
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
  agentId?: string
  agentName?: string
  agentAccent?: AgentAccent
  agentIcon?: AgentIcon
}

export interface Approval {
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

export type TurnKind = 'work' | 'reply' | 'review'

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

export type EdgeGate = 'upstream_passed'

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

export interface CollaborationSnapshot {
  mission: Mission
  threads: MissionThread[]
  edges: MissionEdge[]
  messages: MissionMessage[]
  turns: Run[]
  escalations: MissionMessage[]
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
  requiresHuman?: boolean
  parentId?: string | null
}

export interface OutboxDocument {
  schemaVersion?: number
  status?: 'completed' | 'needs_reply' | 'escalate' | 'failed'
  summary?: string
  handoff?: {
    title?: string
    kind?: string
    summary?: string
    content?: string
  } | null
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

export interface AdapterCompletion {
  exitCode: number | null
  signal: NodeJS.Signals | null
  outcome: 'success' | 'failure'
  reason: string
  protocolFinal: boolean
  sessionId?: string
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
