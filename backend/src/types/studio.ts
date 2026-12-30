/**
 * Matrix Studio wire contract (protocol 1).
 *
 * Shared with the browser through frontend/src/types.ts. Keep this file free
 * of Node-only imports.
 */

export type StudioTargetKind = 'model' | 'engine' | 'agent' | 'bot' | 'team'
export type StudioRoute = 'reply' | 'task'
export type StudioAgentPermission = 'read' | 'ask' | 'workspace'
/**
 * Per-conversation tool permission, aligned with Orca chat permission modes.
 * Distinct from StudioAgentPermission (the Agent profile's task policy).
 */
export type StudioSessionPermissionMode =
  | 'ask'
  | 'accept_edits'
  | 'approve_for_me'
  | 'full_access'
export type StudioToolCallCategory = 'read' | 'edit' | 'create' | 'execute' | 'destructive'
export type StudioToolCallState =
  | 'awaiting_approval'
  | 'running'
  | 'completed'
  | 'failed'
  | 'denied'
  | 'canceled'
export interface StudioSessionPermissionState {
  /** Effective permission for the next turn. A change applies before the next message. */
  mode: StudioSessionPermissionMode
  updatedAt: string | null
  /** Permission frozen on the currently running generation, when one exists. */
  activeMode: StudioSessionPermissionMode | null
  /** True while an active generation keeps an older frozen permission. */
  appliesToNextTurn: boolean
}
export interface StudioDefaultSessionPermissionState {
  /** Permission copied to newly created Studio conversations. Existing chats keep their own mode. */
  mode: StudioSessionPermissionMode
  updatedAt: string | null
}
/** One pending AI tool call requiring an operator approval decision. */
export interface StudioToolApprovalItem {
  callId: string
  conversationId: string
  conversationTitle: string
  /** Exposed tool name, e.g. studio_create_space. */
  tool: string
  /** MCP server-local tool name, e.g. create_space. */
  name: string
  title: string
  category: StudioToolCallCategory
  state: StudioToolCallState
  permissionMode: StudioSessionPermissionMode
  approvalRequired: boolean
  summary: string
  checkoutLabel?: string
  argsPreview: string
  generationId: string
  createdAt: string
  expiresAt: string | null
}
export interface StudioToolCallPayload {
  callId: string
  generationId?: string
  name: string
  tool: string
  title: string
  category: StudioToolCallCategory
  state: StudioToolCallState
  permissionMode: StudioSessionPermissionMode
  approvalRequired: boolean
  decision: 'approved' | 'denied' | 'auto' | null
  summary: string
  checkoutLabel?: string
  argsPreview: string
  resultPreview?: string
  error?: { code: string; message: string }
  durationMs?: number
  decidedAt?: string | null
  finishedAt?: string | null
}
export type StudioIntent = 'auto' | 'ask' | 'inspect' | 'plan'
export type StudioReplyIntent = 'ask' | 'plan'
/**
 * Provider-defined reasoning effort token. `auto` is the UI sentinel meaning
 * "omit the provider override"; models may expose any normalized token such as
 * `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or custom provider values.
 */
export type StudioReasoningEffort = string
export type StudioTiming = 'auto' | 'after_turn' | 'steer'
export type StudioContextMode = 'thread' | 'latest' | 'fresh' | 'anchor'

export interface StudioTargetKey {
  kind: StudioTargetKind
  id: string
  version: number
}

export type StudioSelectedTarget = StudioTargetKey & { modelId?: string }

export interface StudioModelDescriptor {
  id: string
  version: number
  name: string
  routes: StudioRoute[]
  stream: 'token' | 'step' | 'final-only'
  canAbort: boolean
  mimeTypes: string[]
  maxBytes: number
  contextWindow: number | null
  reasoningOptions?: StudioReasoningEffort[]
}

export interface StudioTargetBinding {
  projectId: string
  memberId: string | null
}

/**
 * Runtime availability for targets that depend on a local CLI engine
 * (for example PI, DSH, or OpenCode). Backend probe state is authoritative;
 * `unknown` means no probe result is available yet and must not be treated as
 * a disabled/unavailable engine by the UI.
 */
export interface StudioEngineAvailability {
  state: 'available' | 'unavailable' | 'unknown'
  reason: string | null
  checkedAt: string | null
  source: 'backend_probe' | 'unknown'
}

export interface StudioTarget extends StudioTargetKey {
  name: string
  bio: string
  harness: 'PI' | 'DSH' | 'OPENCODE' | null
  routes: StudioRoute[]
  reason: string | null
  defaultModelId: string | null
  reasoningOptions?: StudioReasoningEffort[]
  models: StudioModelDescriptor[]
  bindings: StudioTargetBinding[]
  /** Present for targets bound to a local CLI harness (engine/agent). */
  availability?: StudioEngineAvailability
  /** Agent profile permission; read-only agents cannot be authorized for write steps. */
  permission?: StudioAgentPermission | null
  /**
   * Agent launch settings are stored for display only. The V5 execution chain
   * always uses the managed engine command and isolated worktree; arbitrary
   * command/args/cwd values are never executed and cannot bypass approval.
   */
  command?: string | null
  args?: string[]
  cwd?: string | null
  launchConfigApplied?: boolean
  displayOnlyFields?: string[]
  /** Bot profile semantics; bio and tools remain display metadata, while versioned instructions stay private. */
  tools?: string[]
  projectIds?: string[]
}

export interface StudioFeatures {
  systemOne: boolean
  reply: boolean
  task: boolean
  attachProjects: boolean
  stop: boolean
  regenerate: boolean
  directorySearch: boolean
  evidence: boolean
  scopedPlan: boolean
  stepRetry: boolean
  catalogWrite: boolean
  directEngine: boolean
  turnReasoning: boolean
  visionInput: boolean
  spaceBinding: boolean
  branch: boolean
  fork: boolean
  workflows: boolean
  automations: boolean
  skills: boolean
  mcpClient: boolean
  terminal: boolean
  ssh: boolean
  git: boolean
  browser: boolean
  agentCatalog: boolean
  agentSessions: boolean
  fleet: boolean
  workspaces: boolean
  collab: boolean
  chromiumBrowser: boolean
  browserSnapshots: boolean
  pluginToolchain: boolean
}

export interface StudioLimits {
  projects: number
  body: number
  refs: number
  attachments: number
}

export interface StudioCapabilities {
  protocol: number
  features: StudioFeatures
  limits: StudioLimits
  catalogRevision: number
}

export interface StudioTurnContext {
  mode: StudioContextMode
  itemId?: string
  itemRevision?: number
}

export interface StudioSourceRange {
  projectId: string
  path: string
  commit: string
  startLine: number
  endLine: number
}

export type StudioRef =
  | { kind: 'project'; projectId: string }
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'mention'; target: StudioTargetKey }
  | { kind: 'record'; itemId: string; itemRevision: number; seq: number }
  | { kind: 'tool-excerpt'; excerptId: string; revision: number }
  | { kind: 'node'; nodeId: string; itemId: string; itemRevision: number }
  | ({ kind: 'file' } & StudioSourceRange)
  | ({
      kind: 'diff-line'
      attemptId: string
      baseCommit: string
      patchHash: string
      side: 'old' | 'new'
    } & StudioSourceRange)

export interface StudioSkillBinding {
  id: string
  key: string
  version: number
}

export interface StudioInput {
  clientId: string
  body: string
  target: StudioSelectedTarget
  reasoningEffort?: StudioReasoningEffort
  projectIds: string[]
  route: StudioRoute
  intent?: StudioIntent
  timing?: StudioTiming
  targetAttemptId?: string
  context?: StudioTurnContext
  refs?: StudioRef[]
  attachmentIds?: string[]
  skill?: 'plan' | 'review' | 'test' | 'trace'
  skillBindings?: StudioSkillBinding[]
}

export interface StudioReceiptBase {
  conversationId: string
  conversationRevision: number
  clientId: string
  turnId: string
  userItemId: string
  userSeq: number
  target: StudioTargetKey
  projectIds: string[]
  modelId: string | null
  modelVersion?: number | null
  harness?: StudioTarget['harness']
  reasoningEffort?: StudioReasoningEffort | null
  intent: StudioIntent
  acceptedAt: string
}

export interface StudioReplyReceipt extends StudioReceiptBase {
  route: 'reply'
  generationId: string
  state: 'queued'
  effectiveTiming: 'immediate'
  /** Present when this reply was submitted into an Orca-style Bot group room. */
  group?: {
    roomId: string
    memberIds: string[]
  }
}

export interface StudioTaskReceipt extends StudioReceiptBase {
  route: 'task'
  inputId: string
  recipient:
    | { mode: 'auto' }
    | { mode: 'coordinator' }
    | { mode: 'member'; memberId: string }
  state: 'accepted' | 'queued'
  effectiveTiming: 'immediate' | 'after_turn' | 'steer'
}

export type StudioReceipt = StudioReplyReceipt | StudioTaskReceipt

export type StudioGenerationState =
  | 'queued'
  | 'streaming'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'interrupted'
  | 'unknown'

export interface StudioUsage {
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  generationMs: number | null
  contextWindow: number | null
  source: 'provider' | 'estimate' | 'unknown'
}

export interface StudioGenerationError {
  code: string
  message: string
  retryable: boolean
}

export interface StudioGeneration {
  id: string
  turnId: string
  itemId: string
  retryOf: string | null
  revision: number
  state: StudioGenerationState
  startedAt: string | null
  endedAt: string | null
  usage: StudioUsage
  error: StudioGenerationError | null
}

export interface StudioPlanScopeStep {
  stepId: string
  projectId: string
  baseCommit: string
  access: 'read' | 'write'
  allowedPaths: string[]
  checkIds: string[]
  environment: 'isolated' | 'mock-gateway'
  contractIds: string[]
}

export interface StudioPlanScope {
  planId: string
  version: number
  steps: StudioPlanScopeStep[]
}

export interface StudioGroupMemberView {
  profileId: string
  name: string
  bio: string
  enabled: boolean
  /** Current enabled target key for this member Bot, or null when unavailable. */
  target: StudioTargetKey | null
}

export interface StudioGroupView {
  conversationId: string
  name: string
  version: number
  members: StudioGroupMemberView[]
  maxHops: number
}

export interface StudioGroupSummary {
  conversationId: string
  name: string
  memberNames: string[]
}

export interface StudioGroupRoomItem extends StudioGroupView {
  title: string
  state: string
  conversationRevision: number
  createdAt: string
  updatedAt: string
}

/** A view-only snapshot. Mutations re-resolve membership, location and revision. */
export interface StudioCheckout {
  projectId: string
  rootKind: 'project_root' | 'space' | 'fork' | 'linked' | 'unavailable'
  branch: string
  worktreeId?: string
  locationId?: string
}

export interface StudioView {
  protocol: 1
  activeGeneration: StudioGeneration | null
  latestGeneration: StudioGeneration | null
  latestTurnId: string | null
  canReply: boolean
  canTask: boolean
  canAttachProjects: boolean
  canRegenerate: boolean
  canStopGeneration: boolean
  sessionPermission: StudioSessionPermissionState
  checkouts?: StudioCheckout[]
  boundSpaceVersion?: number | null
  pendingReasons: Array<'authorize' | 'decision' | 'failure' | 'recovery' | 'delivery'>
  permissions: Array<{
    projectId: string
    access: 'read' | 'write'
    planId: string | null
    allowedPaths: string[]
    reason: string
  }>
  planScope: StudioPlanScope | null
  /** Present for Orca-style Bot group rooms. */
  group?: StudioGroupView | null
}

export interface StudioConversationSummary {
  lastTargetName: string
  lastTargetKind: StudioTargetKind | null
  lastTargetId: string | null
  lastTargetVersion: number | null
  projectCodes: string[]
  activeGenerationId: string | null
  pendingReasons: string[]
  /** Present for Orca-style Bot group rooms. */
  group?: StudioGroupSummary | null
}
