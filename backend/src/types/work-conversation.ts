/**
 * Matrix Agent V5 wire contract: Conversation Native.
 *
 * These declarations are shared with the browser through frontend/src/types.ts.
 * Keep them free of Node-only types.
 */

export type WorkConversationState = 'active' | 'paused' | 'archived' | 'canceled'
export type WorkConversationKind = 'solo' | 'team'

export type ConversationRecipient =
  | { mode: 'auto' }
  | { mode: 'coordinator' }
  | { mode: 'member'; memberId: string }

export type RequestedAction = 'ask' | 'investigate' | 'plan' | 'modify' | 'message'
export type RequestedTiming = 'auto' | 'steer' | 'after_turn'
export type EffectiveTiming = 'immediate' | 'after_turn' | 'steer'
export type UserInputState =
  | 'accepted'
  | 'queued'
  | 'delivered'
  | 'applied'
  | 'rejected'
  | 'canceled'
  | 'unknown'
export type DeliveryStage = 'idle' | 'claimed' | 'handing_off'
export type DeliveryMethod = 'host_attempt' | 'native_steer' | 'native_follow_up'
export type AttemptOutcome = 'pending' | 'completed' | 'passed' | 'failed' | 'canceled'
export type RecoveryState = 'none' | 'interrupted' | 'unknown'
export type RecoveryReviewState = 'none' | 'unreviewed' | 'cleanup_required' | 'resolved'
export type ConversationDispatchAction = 'hold' | 'resume'
export type ConversationItemKind =
  | 'message'
  | 'activity'
  | 'plan'
  | 'change'
  | 'test'
  | 'collaboration'
  | 'decision'
  | 'delivery'
  | 'recovery'
  | 'system'
export type SupportState = 'supported' | 'unsupported' | 'unverified'

export interface AttachmentRecord {
  id: string
  conversationId: string
  author: string
  inputId: string | null
  itemId: string | null
  filename: string
  mime: string
  sizeBytes: number
  checksumSha256: string
  state: 'uploading' | 'ready' | 'attached' | 'deleted' | 'failed'
  expiresAt: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkConversation {
  id: string
  code: string
  title: string
  titleEn: string
  spaceId: string | null
  primaryProjectId: string | null
  kind: WorkConversationKind
  state: WorkConversationState
  revision: number
  activeMissionId: string | null
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  canceledAt: string | null
}

export interface ConversationMember {
  id: string
  conversationId: string
  projectId: string
  projectCode: string
  projectName: string
  customAgentId: string | null
  displayName: string
  roleLabel: string
  state: string
  /** Per-repository owner frozen from a bound collaboration space. */
  target?: { kind: 'model' | 'engine' | 'agent' | 'bot' | 'team'; id: string; version: number } | null
  createdAt: string
  updatedAt: string
}

export interface ConversationDispatchControl {
  id: string
  conversationId: string
  action: ConversationDispatchAction
  targetHoldId: string | null
  reason: string
  actor: string
  createdAt: string
}

export interface UserInput {
  id: string
  conversationId: string
  clientId: string
  author: string
  body: string
  attachmentIds: string[]
  recipient: ConversationRecipient
  requestedAction: RequestedAction
  requestedTiming: RequestedTiming
  effectiveTiming: EffectiveTiming
  contextRefs: ContextRef[]
  expectedRevision: Record<string, unknown>
  state: UserInputState
  reason: string
  revision: number
  deliveryStage: DeliveryStage
  deliveryMethod: DeliveryMethod | null
  deliveryGeneration: number
  handoffStartedAt: string | null
  deliveredAttemptId: string | null
  retryOf: string | null
  createdAt: string
  updatedAt: string
  deliveredAt: string | null
  appliedAt: string | null
  settledAt: string | null
  resolvedRecipient?: string | null
  targetAttemptId?: string | null
  queueSeq?: number
  queuePosition?: number
  canEdit?: boolean
}

export interface ContextRef {
  kind: 'project' | 'file' | 'diff-line' | 'record' | 'attachment' | 'conversation'
  projectId?: string
  path?: string
  commit?: string
  baseCommit?: string
  patchHash?: string
  startLine?: number
  endLine?: number
  seq?: number
  attachmentId?: string
  conversationId?: string
  nodeId?: string
  stepId?: string
  attemptId?: string
  contractId?: string
  contractRevision?: number
  stale?: boolean
  label?: string
}

export interface RunAttempt {
  id: string
  runId: string
  attemptNo: number
  conversationId: string | null
  memberId: string | null
  projectId: string
  bindingId: string | null
  harness: string
  protocol: string
  engineVersion: string
  configSnapshot: Record<string, unknown>
  worktree: string
  baseCommit: string
  headCommit: string | null
  outcome: AttemptOutcome
  recoveryState: RecoveryState
  recoveryReviewState: RecoveryReviewState
  recoveryRevision: number
  leaseOwner: string | null
  leaseUntil: string | null
  generation: number
  pid: number | null
  startedAt: string
  endedAt: string | null
  lastHeartbeatAt: string | null
  progressAt: string | null
  lastOutputAt: string | null
  createdAt: string
  updatedAt: string
}

export interface RunAttemptStep {
  attemptId: string
  stepIndex: number
  stepKey: string
  label: string
  state: string
  summary: string
  startedAt: string
  endedAt: string | null
}

export interface ReconciliationRecord {
  id: string
  conversationId: string
  kind: 'input_reconcile' | 'attempt_recovery'
  subjectId: string
  subjectRevision: number
  result: string
  note: string | null
  evidenceRefs: string[]
  actor: string
  createdAt: string
}

export interface HarnessBinding {
  id: string
  conversationId: string
  memberId: string
  projectId: string
  harness: string
  nativeSessionId: string | null
  protocol: string
  engineVersion: string
  configSnapshot: Record<string, unknown>
  lastAttemptId: string | null
  worktreePath: string | null
  branch: string | null
  baseCommit: string | null
  headCommit: string | null
  state: 'active' | 'retired' | 'incompatible' | 'lost'
  createdAt: string
  lastUsedAt: string
}

export interface WorkConversationItem {
  id: string
  conversationId: string
  seq: number
  kind: ConversationItemKind
  sourceType: string
  sourceId: string | null
  sourceKey: string
  authorRef: string | null
  body: string | null
  payload: Record<string, unknown>
  itemRevision: number
  createdAt: string
  updatedAt: string
}

export interface AttachmentSupport {
  file: SupportState
  image: SupportState
}

export interface HarnessDescriptor {
  harness: 'PI' | 'DSH' | 'OPENCODE'
  version: string
  executableDigest: string
  protocol: string
  capabilities: {
    streaming: 'token' | 'step' | 'final-only' | 'unknown'
    publicOutput: SupportState
    activity: SupportState
    nativeSteer: SupportState
    nativeFollowUp: SupportState
    cooperativeInterrupt: SupportState
    continueNativeSession: SupportState
    toolApprovals: SupportState
    enforcedReadOnly: SupportState
    attachments: {
      input: { afterTurn: AttachmentSupport; steer: AttachmentSupport }
      output: AttachmentSupport
      mimeTypes?: string[]
      maxBytes?: number
      maxCount?: number
    }
  }
  hostCapabilities: {
    hostQueue: 'supported'
    hostStop: 'supported'
    dispatchPause: 'supported'
  }
  probe: {
    state: 'ok' | 'failed' | 'stale'
    checkedAt: string
    evidenceRef?: string
    reason?: string
  }
  limits?: { promptBytes?: number }
}

export interface WorkConversationPlanStep {
  id: string
  projectId: string
  projectCode: string
  title: string
  description: string
  acceptance: string[]
  access?: 'read' | 'write'
  state: string
  acceptanceState?: string
  acceptanceNote?: string
  orderIndex: number
  dependsOn?: string[]
  attemptId?: string | null
  blockedBy?: Array<{
    reason: string
    sourceId?: string | null
    resolveWhen?: string
  }>
}

export interface WorkConversationPlan {
  id: string
  version: number
  state: string
  summary: string
  digest: string
  createdAt: string
  authorized: boolean
  authorizationId?: string
  authorizedAt?: string
  steps: WorkConversationPlanStep[]
}

export type DeliveryRevisionState =
  | 'draft'
  | 'pending'
  | 'accepted'
  | 'rework_requested'
  | 'superseded'

export interface V5DeliveryStepEvidence {
  stepId: string
  projectId: string
  projectCode: string
  title: string
  description: string
  access: 'read' | 'write'
  acceptance: string[]
  acceptanceState: string
  acceptanceNote: string
  attemptId: string | null
  attemptOutcome: string | null
  harness: string | null
  commit: string | null
  baseCommit: string | null
  patchHash: string | null
  files: Array<{ path: string; additions: number; deletions: number; status: string }>
  tests: Array<{ passed: number; failed: number; total: number; summary: string }>
  evidenceItemSeqs: number[]
}

export interface DeliveryContractEvidence {
  id: string
  topic: string
  fromProjectCode: string
  toProjectCode: string
  providerStepId: string | null
  consumerStepId: string | null
  version: number
  checksum: string
  state: string
  deliveredAttemptId: string | null
  verifiedAttemptId: string | null
  deliveryEvidence: string
}

export interface DeliveryEvidenceItem {
  seq: number
  kind: ConversationItemKind
  sourceType: string
  body: string
  createdAt: string
  attemptId: string | null
  stepId: string | null
  projectId: string | null
  commit: string | null
  patchHash: string | null
  patch: string | null
}

export interface DeliveryEvidenceV5 {
  version: 1
  conversationId: string
  missionId: string
  episode: number
  revision: number
  planId: string
  planVersion: number
  planDigest: string
  planSummary: string
  goal: string
  generatedAt: string
  steps: V5DeliveryStepEvidence[]
  contracts: DeliveryContractEvidence[]
  evidenceItems: DeliveryEvidenceItem[]
  verification: {
    passed: number
    failed: number
    checks: Array<{ name: string; passed: boolean; detail?: string }>
  }
  joint: {
    required: boolean
    requiredReason: string
    state: string
    attemptId: string | null
    attemptRevision: string | null
    resultDigest: string | null
  }
}

export interface DeliveryRevision {
  id: string
  conversationId: string
  missionId: string
  episode: number
  revision: number
  planId: string
  planVersion: number
  state: DeliveryRevisionState
  digest: string
  evidence: DeliveryEvidenceV5
  reportSeq: number
  actionId: string
  createdAt: string
  updatedAt: string
  acceptedAt: string | null
  decidedAt: string | null
  decidedBy: string | null
}

export interface DeliveryDecision {
  id: string
  deliveryRevisionId: string
  conversationId: string
  missionId: string
  action: 'accepted' | 'rework' | 'continue_revision'
  stepId: string | null
  reason: string
  actor: string
  reportSeq: number
  revisionDigest: string
  createdAt: string
}

export interface JointTestProject {
  code: string
  runId: string
  attemptId: string
  commit: string
}

export interface JointTestCheck {
  name: string
  passed: boolean
  detail?: string
}

export interface JointTestResult {
  revision: string
  projects: JointTestProject[]
  startedAt: string
  finishedAt: string
  state: 'passed' | 'failed'
  summary: string
  checks: JointTestCheck[]
  failureProjects: string[]
  resultDigest: string
}

export type JointTestAttemptState =
  | 'queued'
  | 'running'
  | 'passed'
  | 'failed'
  | 'interrupted'
  | 'unknown'

export interface JointTestAttempt {
  id: string
  conversationId: string | null
  missionId: string
  deliveryRevisionId: string | null
  deliveryDigest: string
  revision: string
  attempt: number
  generation: number
  runnerDigest: string
  manifestDigest: string
  resultDigest: string
  state: JointTestAttemptState
  leaseOwner: string | null
  leaseUntil: string | null
  pid: number | null
  result: JointTestResult | null
  error: string
  failureProjects: string[]
  startedAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface JointTestStatusView {
  required: boolean
  requiredReason: string
  runner: {
    configured: boolean
    valid: boolean
    digest: string | null
    reason?: string
  }
  deliveryRevisionId: string | null
  deliveryDigest: string
  revision: string
  projects: JointTestProject[]
  ready: boolean
  blockers: string[]
  state:
    | 'not_run'
    | 'queued'
    | 'running'
    | 'passed'
    | 'failed'
    | 'interrupted'
    | 'unknown'
    | 'unconfigured'
    | 'not_ready'
    | 'stale'
  latest: JointTestAttempt | null
  history: JointTestAttempt[]
  canRun: boolean
  canRerun: boolean
  reason?: string
}

export type ConversationCaseState =
  | 'sent'
  | 'answered'
  | 'escalated'
  | 'decided'
  | 'rejected'
  | 'resolved'

export interface ConversationCaseEvent {
  id: string
  caseId: string
  kind: string
  body: string
  actor: string
  createdAt: string
}

export interface ConversationCase {
  id: string
  conversationId: string
  missionId: string
  requesterMemberId: string | null
  targetMemberId: string | null
  purpose: string
  reason: string
  expectedResult: string
  relatedStepIds: string[]
  dependencyRefs: string[]
  evidenceRefs: string[]
  blocking: boolean
  state: ConversationCaseState
  answer: string
  decision: string
  resolution: string
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  events: ConversationCaseEvent[]
}

export interface PendingDecision {
  id: string
  kind: 'case' | 'message' | 'decision' | 'approval'
  targetId: string
  title: string
  body: string
  state: string
  blocking: boolean
  projectCode: string | null
  createdAt: string
  actor: string | null
}

export interface TakeoverNote {
  at: string
  body: string
}

export interface ProjectTakeover {
  id: string
  conversationId: string
  missionId: string
  projectId: string
  projectCode: string
  token: string
  initialRevision: string
  finalRevision: string | null
  notes: TakeoverNote[]
  startedAt: string
  endedAt: string | null
  active: boolean
  currentImpactRevision: string
  changed: boolean
  blocked: string | null
  runningAttemptIds: string[]
  queuedInputCount: number
}

export interface TakeoverTarget {
  projectId: string
  projectCode: string
  projectName: string
  memberId: string
  displayName: string
  currentImpactRevision: string
  activeTakeoverId: string | null
}

export interface RetryableJob {
  id: string
  kind: 'coordinator_job' | 'run_finalization_job' | 'v5_coordinator_job'
  missionId: string
  state: string
  error: string
  label: string
  updatedAt: string
}

export interface ConversationCoordinatorSelectedProject {
  projectId: string
  projectCode: string
  projectName: string
  memberId: string | null
  focus: string
  reason: string
  status: string
  inputId: string | null
  attemptId: string | null
  summary: string
  evidenceSeqs: number[]
}

export interface ConversationCoordinatorExcludedProject {
  projectId: string
  projectCode: string
  projectName: string
  reason: string
}

export interface ConversationCoordinatorJobView {
  id: string
  kind: 'route' | 'investigate' | 'plan' | 'report'
  state: string
  projectCode: string
  focus: string
  inputId: string | null
  attemptId: string | null
  error: string
  retryable: boolean
  updatedAt: string
}

export interface ConversationCoordinatorInfo {
  kind: 'team' | 'agent' | 'bot'
  id: string
  version: number
  name: string
  /** True for the built-in Matrix coordinator. */
  builtin: boolean
}

export interface ConversationCoordinatorView {
  id: string
  phase: string
  phaseLabel: string
  phaseLabelEn: string
  state: string
  goalInputId: string
  summary: string
  selected: ConversationCoordinatorSelectedProject[]
  excluded: ConversationCoordinatorExcludedProject[]
  jobs: ConversationCoordinatorJobView[]
  currentJob: ConversationCoordinatorJobView | null
  reportItemSeq: number | null
  planId: string | null
  error: string
  /** Selected coordinator identity for this conversation/space binding. */
  coordinator?: ConversationCoordinatorInfo | null
}

export interface ConversationReplayInfo {
  mode: 'live' | 'replay'
  cursor: number | null
  asOf: string
  coverage: 'complete' | 'partial'
  latestCursor: number | null
  snapshots: Array<{ cursor: number; label: string; createdAt: string }>
  unavailableReason?: string
}

import type { StudioConversationSummary, StudioView } from './studio.js'

export interface ConversationProjection {
  conversation: WorkConversation
  studio?: StudioView
  /** Coordinator configured by the bound space, or built-in Matrix by default. */
  coordinatorInfo?: ConversationCoordinatorInfo | null
  members: ConversationMember[]
  plan?: WorkConversationPlan | null
  phase: ConversationPhase
  phaseLabel: string
  phaseLabelEn: string
  inputs: UserInput[]
  activeHoldId: string | null
  dispatchControl: ConversationDispatchControl | null
  attempts: RunAttempt[]
  activeAttemptIds: string[]
  bindings: HarnessBinding[]
  items: WorkConversationItem[]
  itemHighWater: number
  itemsHasMore: boolean
  missions: Array<{ missionId: string; episode: number; role: string; owner: string }>
  attachments: AttachmentRecord[]
  recovery: Array<{ attempt: RunAttempt; records: ReconciliationRecord[] }>
  deliveries?: DeliveryRevision[]
  currentDelivery?: DeliveryRevision | null
  deliveryDecisions?: DeliveryDecision[]
  deliveryGate?: {
    enabled: boolean
    blockers: string[]
    reportSeq: number
    actionId: string | null
  }
  jointTest?: JointTestStatusView
  cases?: ConversationCase[]
  decisions?: PendingDecision[]
  takeovers?: ProjectTakeover[]
  takeoverTargets?: TakeoverTarget[]
  retryableJobs?: RetryableJob[]
  coordinator?: ConversationCoordinatorView | null
  replay?: ConversationReplayInfo
  deliveryFollowup?: {
    available: boolean
    deliveryRevisionId: string | null
    reason?: string
  }
  unreadBoundary: number
  readAnchor: { itemId: string; seq: number } | null
  capabilities: {
    canEdit: boolean
    canStop: boolean
    canPause: boolean
    canResume: boolean
    canCancel: boolean
    canSend: boolean
    reason?: string
  }
}

export type ConversationPhase =
  | 'direct-answer'
  | 'investigate'
  | 'plan'
  | 'execute'
  | 'verify'
  | 'delivery'

export interface HarnessCapabilityMatrix {
  items: HarnessDescriptor[]
}

export interface WorkConversationListItem {
  conversation: WorkConversation
  studio?: StudioConversationSummary
  primaryProjectId: string | null
  primaryProjectCode: string | null
  memberCount: number
  pendingInputCount: number
  activeAttemptCount: number
  lastItemPreview: string | null
  activeHoldId: string | null
  legacyMission?: { id: string; name: string; status: string; phase: string }
}

export interface ConversationCollaborationView {
  conversationId: string
  cursor: number | null
  asOf: string
  mode: 'live' | 'replay'
  coverage: 'complete' | 'partial'
  projection: ConversationProjection
}
