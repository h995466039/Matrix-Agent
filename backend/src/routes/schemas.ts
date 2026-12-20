import { z } from 'zod'
import type {
  ArtifactKind,
  Harness,
  MissionStatus,
  PlatformConfigRuntime,
  RunState,
} from '../types.js'

export const harnessSchema = z.enum(['DSH', 'OPENCODE', 'PI'])
export const runStateSchema = z.enum([
  'running',
  'waiting',
  'blocked',
  'paused',
  'passed',
  'failed',
  'canceled',
  'queued',
  'completed',
])
export const artifactKindSchema = z.enum([
  'patch',
  'test-report',
  'log',
  'contract',
  'capsule',
  'manifest',
  'handoff',
  'design',
])
export const missionStatusSchema = z.enum([
  'live',
  'watching',
  'blocked',
  'queued',
  'planned',
  'completed',
  'canceled',
])
export const dependencyStateSchema = z.enum(['frozen', 'active', 'waiting', 'blocked', 'completed'])
export const gateStateSchema = z.enum(['passed', 'blocked', 'pending', 'observing'])

export const missionDependencySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  state: dependencyStateSchema,
  detail: z.string(),
  detailEn: z.string(),
})

export const acceptanceGateSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1),
  detail: z.string(),
  detailEn: z.string(),
  state: gateStateSchema,
})

export const missionIntentSchema = z.enum([
  'ask',
  'research',
  'build',
  'test',
  'review',
  'coordinate',
])

export const createMissionSchema = z.object({
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  owner: z.string().trim().min(1),
  ownerEn: z.string().trim().optional(),
  projectIds: z.array(z.string().trim().min(1)).min(1),
  brief: z.string().trim().min(1),
  briefEn: z.string().trim().optional(),
  summary: z.string().trim().optional(),
  summaryEn: z.string().trim().optional(),
  intent: missionIntentSchema.optional(),
})

const coordinatorSettings = z.object({
  enabled: z.boolean().optional(), harness: harnessSchema.optional(),
  provider: z.string().trim().max(128).optional(), model: z.string().trim().max(256).optional(),
  reasoningEffort: z.string().trim().max(48).optional(), instructions: z.string().trim().max(4000).optional(),
}).strict()

export const createSpaceSchema = z.object({
  coordinator: coordinatorSettings.optional(),
  exchangeParentDir: z.string().trim().max(4096).optional(),
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  brief: z.string().trim().optional(),
  briefEn: z.string().trim().optional(),
  projectIds: z.array(z.string().trim().min(1)).min(1),
})

export const patchSpaceSchema = z.object({
  coordinator: coordinatorSettings.optional(),
  exchangeParentDir: z.string().trim().max(4096).optional(),
  name: z.string().trim().min(1).optional(),
  nameEn: z.string().trim().optional(),
  brief: z.string().trim().optional(),
  briefEn: z.string().trim().optional(),
  projectIds: z.array(z.string().trim().min(1)).min(1).optional(),
})

export const dispatchProjectsSchema = z.object({
  projectIds: z.array(z.string().trim().min(1)).min(1),
  mode: z.enum(['analysis', 'work']).optional(),
  task: z.string().trim().min(1),
  taskEn: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  harness: harnessSchema.optional(),
  agentId: z.string().trim().min(1).optional(),
})

export const createSpaceTaskSchema = z.object({
  managed: z.boolean().optional(),
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  owner: z.string().trim().optional(),
  brief: z.string().trim().min(1),
  briefEn: z.string().trim().optional(),
  intent: missionIntentSchema.optional(),
})

export const missionDependencyPatchSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  labelEn: z.string().min(1).optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  state: dependencyStateSchema.optional(),
  detail: z.string().optional(),
  detailEn: z.string().optional(),
})

export const patchMissionSchema = z.object({
  status: missionStatusSchema.optional(),
  intent: missionIntentSchema.optional(),
  brief: z.string().trim().min(1).optional(),
  briefEn: z.string().trim().optional(),
  summary: z.string().trim().optional(),
  summaryEn: z.string().trim().optional(),
  dependencies: z.array(missionDependencyPatchSchema).optional(),
  gates: z.array(acceptanceGateSchema).optional(),
})

export const dispatchRunSchema = z.object({
  projectId: z.string().trim().min(1),
  task: z.string().trim().min(1),
  taskEn: z.string().trim().optional(),
  harness: harnessSchema.optional(),
  branch: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  agentId: z.string().trim().min(1).optional(),
})

export const requestReviewSchema = z.object({
  reviewer: harnessSchema.optional(),
})

export const agentAccentSchema = z.enum(['amber', 'mint', 'sky', 'coral', 'violet'])
export const agentIconSchema = z.enum([
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
])

export const createAgentSchema = z.object({
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  role: z.string().trim().min(1),
  roleEn: z.string().trim().optional(),
  description: z.string().trim().optional(),
  descriptionEn: z.string().trim().optional(),
  systemPrompt: z.string().trim().min(1).max(20_000),
  harness: harnessSchema,
  provider: z.string().trim().optional(),
  model: z.string().trim().optional(),
  reasoningEffort: z.string().trim().optional(),
  accent: agentAccentSchema.optional(),
  icon: agentIconSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
  enabled: z.boolean().optional(),
})

export const patchAgentSchema = createAgentSchema.partial()

export const engineConfigSchema = z.object({
  provider: z.string().trim().optional().default(''),
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().optional().default(''),
  syncNative: z.boolean().optional().default(true),
})

export const guideSchema = z.object({
  message: z.string().trim().min(1),
})

export const reasonSchema = z.object({
  reason: z.string().trim().optional(),
})

export const retrySchema = z.object({
  preserveHistory: z.boolean().optional(),
})

export const reassignSchema = z.object({
  harness: harnessSchema,
  generateCapsule: z.boolean().optional(),
})

export const acceptEvidenceSchema = z.object({
  note: z.string().trim().optional(),
})

export const updateHandoffSchema = z.object({
  title: z.string().trim().min(1).optional(),
  summary: z.string().trim().optional(),
  content: z.string().min(1).optional(),
})

export const decideApprovalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().optional(),
})

export const registerProjectSchema = z.object({
  code: z.string().trim().min(2).max(32),
  name: z.string().trim().min(1).optional(),
  nameEn: z.string().trim().optional(),
  path: z.string().trim().min(1),
  allowedHarnesses: z.array(harnessSchema).min(1).optional(),
  worktreeRoot: z.string().trim().optional(),
  autoCrossReview: z.boolean().optional(),
  policy: z.string().trim().optional(),
  policyEn: z.string().trim().optional(),
})

export const patchProjectSchema = z.object({
  allowedHarnesses: z.array(harnessSchema).min(1).optional(),
  autoCrossReview: z.boolean().optional(),
  worktreeRoot: z.string().trim().min(1).optional(),
  policy: z.string().trim().optional(),
  policyEn: z.string().trim().optional(),
  agentId: z.string().trim().min(1).nullable().optional(),
})

export const unlockProjectSchema = z.object({
  force: z.boolean().optional(),
  reason: z.string().trim().optional(),
  expectedHolderRunId: z.string().trim().min(1).optional(),
  expectedAttempt: z.number().int().positive().optional(),
  expectedApprovalRequired: z.boolean().optional(),
}).refine(
  (input) => (input.expectedHolderRunId === undefined) === (input.expectedAttempt === undefined),
  'expectedHolderRunId and expectedAttempt must be supplied together',
)

export const harnessCapabilitiesSchema = z.object({
  structuredEvents: z.boolean(),
  midRunInput: z.boolean(),
  pause: z.boolean(),
  resume: z.boolean(),
  approval: z.boolean(),
  usage: z.boolean(),
})

export const harnessConfigSchema = z.object({
  harness: harnessSchema,
  enabled: z.boolean(),
  mode: z.enum(['cli-stream', 'pty-supervisor', 'local-api']),
  endpoint: z.string().trim().min(1),
  provider: z.string().optional().default(''),
  defaultModel: z.string(),
  reasoningEffort: z.string().optional().default(''),
  maxConcurrency: z.number().int().min(1).max(32),
  stallTimeoutSec: z.number().int().min(10).max(86_400),
  heartbeatSec: z.number().int().min(5).max(3_600),
  capabilities: harnessCapabilitiesSchema,
  status: z.enum(['online', 'degraded', 'offline']),
  latencyMs: z.number().min(0),
  queue: z.number().int().min(0),
  lastProbeAt: z.string(),
  notes: z.string(),
  notesEn: z.string(),
  resolvedCommand: z.string().optional(),
  version: z.string().optional(),
  probeError: z.string().optional(),
})

export const platformConfigSchema = z.object({
  autonomyLevel: z.enum(['observe', 'approve-critical', 'autonomous-audited']),
  oneWriterPerRepo: z.boolean(),
  requireCrossReview: z.boolean(),
  autoContextCapsule: z.boolean(),
  answerMode: z.enum(['engine', 'local']),
  worktreeRoot: z.string().trim().min(1),
  branchTemplate: z.string().trim().min(1),
  liveSimulation: z.boolean(),
  density: z.enum(['comfortable', 'compact']),
  motionMode: z.enum(['full', 'reduced']),
  approvalTriggers: z.object({
    lockRelease: z.boolean(),
    contractChange: z.boolean(),
    stagePromote: z.boolean(),
    externalPush: z.boolean(),
  }),
  harnesses: z.array(harnessConfigSchema),
})

export const putConfigSchema = z.object({
  config: platformConfigSchema,
})

export const updateThreadSchema = z.object({
  role: z.string().trim().min(1).optional(),
  harness: harnessSchema.optional(),
  initialTask: z.string().optional(),
  currentGoal: z.string().optional(),
  agentId: z.string().trim().min(1).nullable().optional(),
})

export const createEdgeSchema = z.object({
  fromThreadId: z.string().trim().min(1),
  toThreadId: z.string().trim().min(1),
})

export const relationTypeSchema = z.enum(['hierarchy', 'authority', 'dependency', 'interface'])

export const createRelationSchema = z.object({
  fromProjectCode: z.string().trim().min(1),
  toProjectCode: z.string().trim().min(1),
  type: relationTypeSchema,
  topic: z.string().trim().optional(),
  detail: z.string().trim().optional(),
})

export const memoryKindSchema = z.enum([
  'fact',
  'decision',
  'constraint',
  'question',
  'hypothesis',
  'finding',
])
export const memoryStateSchema = z.enum(['open', 'confirmed', 'resolved', 'dismissed'])

export const createMemorySchema = z.object({
  kind: memoryKindSchema.optional(),
  title: z.string().trim().min(1).max(240),
  body: z.string().trim().max(8_000).optional(),
  state: memoryStateSchema.optional(),
  ownerProjectCode: z.string().trim().optional(),
  source: z.enum(['human', 'agent', 'system']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
})

export const patchMemorySchema = z.object({
  kind: memoryKindSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
  body: z.string().trim().max(8_000).optional(),
  state: memoryStateSchema.optional(),
  ownerProjectCode: z.string().trim().min(1).nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
})

export const createTurnSchema = z
  .object({
    kind: z.enum(['work', 'reply', 'review', 'answer']).optional(),
    task: z.string().trim().min(1).optional(),
    taskEn: z.string().trim().optional(),
    prompt: z.string().trim().min(1).optional(),
    harness: harnessSchema.optional(),
    triggerMessageId: z.string().trim().optional(),
    agentId: z.string().trim().min(1).optional(),
  })
  .superRefine((value, context) => {
    if (!value.task && !value.prompt) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: '任务描述或执行提示词至少填写一项。',
      })
    }
  })

export const sendMessageSchema = z.object({
  toThreadId: z.string().trim().min(1).optional(),
  type: z.enum(['handoff', 'question', 'answer', 'decision', 'note']).optional(),
  body: z.string().trim().min(1),
  topic: z.string().trim().optional(),
})

export const askThreadSchema = z.object({
  question: z.string().trim().min(1),
})

export const implementationSchema = z.object({
  expectedPlanId: z.string().trim().min(1).max(128).optional(),
  expectedPlanVersion: z.number().int().positive().safe().optional(),
  confirmationId: z.string().trim().min(1).max(128).optional(),
})

export const executeMissionActionSchema = implementationSchema.extend({
  kind: z
    .enum([
      'wait',
      'open_messages',
      'open_repo_chat',
      'start_analysis',
      'resume_analysis',
      'retry_answers',
      'continue_mission',
      'start_research',
      'approve_plan',
      'start_implementation',
      'accept_delivery',
      'rework_delivery',
      'run_verification',
      'request_review',
      'export_brief',
      'replay',
      'new_task',
    ])
    .optional(),
  stepId: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
})

export const updateInterfaceSchema = z.object({
  topic: z.string().trim().min(1).optional(),
  ownerProjectCode: z.string().trim().min(1).optional(),
  contractRef: z.string().trim().optional(),
  contractContent: z.string().optional(),
  state: z
    .enum(['proposed', 'aligned', 'conflict', 'frozen', 'changed', 'deprecated'])
    .optional(),
})

export const resolveDecisionSchema = z.object({
  note: z.string().trim().optional(),
})

export const cancelMissionSchema = z.object({
  reason: z.string().trim().optional(),
})

export const decideInboxSchema = z.object({
  decision: z.enum(['answer', 'approve', 'reject']).optional(),
  body: z.string().trim().min(1),
})

export const replyMessageSchema = z.object({
  body: z.string().trim().min(1),
})

export const createEscalationSchema = z.object({
  threadId: z.string().trim().min(1),
  body: z.string().trim().min(1),
})

/**
 * Shared request schemas. The MCP control plane exposes the same operations as
 * the HTTP API, so it must validate payloads with exactly the same rules.
 */
export const routeSchemas = {
  harness: harnessSchema,
  runState: runStateSchema,
  artifactKind: artifactKindSchema,
  missionStatus: missionStatusSchema,
  createMission: createMissionSchema,
  createSpace: createSpaceSchema,
  patchSpace: patchSpaceSchema,
  dispatchProjects: dispatchProjectsSchema,
  createSpaceTask: createSpaceTaskSchema,
  patchMission: patchMissionSchema,
  dispatchRun: dispatchRunSchema,
  requestReview: requestReviewSchema,
  createAgent: createAgentSchema,
  patchAgent: patchAgentSchema,
  engineConfig: engineConfigSchema,
  guide: guideSchema,
  reason: reasonSchema,
  retry: retrySchema,
  reassign: reassignSchema,
  acceptEvidence: acceptEvidenceSchema,
  updateHandoff: updateHandoffSchema,
  decideApproval: decideApprovalSchema,
  registerProject: registerProjectSchema,
  patchProject: patchProjectSchema,
  unlockProject: unlockProjectSchema,
  putConfig: putConfigSchema,
  platformConfig: platformConfigSchema,
  updateThread: updateThreadSchema,
  createEdge: createEdgeSchema,
  createRelation: createRelationSchema,
  createMemory: createMemorySchema,
  patchMemory: patchMemorySchema,
  createTurn: createTurnSchema,
  askThread: askThreadSchema,
  executeMissionAction: executeMissionActionSchema,
  implementation: implementationSchema,
  sendMessage: sendMessageSchema,
  updateInterface: updateInterfaceSchema,
  resolveDecision: resolveDecisionSchema,
  cancelMission: cancelMissionSchema,
  decideInbox: decideInboxSchema,
  replyMessage: replyMessageSchema,
  createEscalation: createEscalationSchema,
}
