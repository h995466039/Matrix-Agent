export type Locale = 'zh' | 'en'

export type Route =
  | 'overview'
  | 'missions'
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

export type MissionStatus = 'live' | 'watching' | 'blocked' | 'queued' | 'planned'

export type DependencyState = 'frozen' | 'active' | 'waiting' | 'blocked'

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
  gates: AcceptanceGate[]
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
  projectId: string
  projectCode: string
  projectName: string
  missionId: string
  missionName: string
  missionNameEn: string
  harness: Harness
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
  result: RunResult
  blockedReason?: string
  blockedReasonEn?: string
}

export interface Approval {
  id: string
  title: string
  titleEn: string
  runId: string
  missionId: string
  projectCode: string
  requestedBy: Harness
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
  defaultModel: string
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

export interface ToastMessage {
  title: string
  detail?: string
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
}
