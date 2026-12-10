import fs from 'node:fs'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type {
  ApiSuccess,
  ArtifactKind,
  Harness,
  MissionStatus,
  PlatformConfigRuntime,
  RunState,
} from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus, BroadcastEvent } from './events.js'
import type { ProbeService } from './probe-service.js'
import type { ArtifactService } from './artifact-service.js'
import type { RunManager } from './run-manager.js'
import type { CollaborationService } from './collaboration-service.js'
import type { CoordinatorService } from './coordinator.js'
import type { AgentService } from './agent-service.js'
import type { SpaceService } from './space-service.js'
import type {
  ApprovalService,
  IdempotencyStore,
  MissionService,
  ProjectService,
} from './services.js'
import { resolveHarnessCommand } from './command-resolver.js'
import { listDirectories } from './directory-service.js'
import { nativeDefaults, snapshotAsync, writeNative } from './engine-config.js'
import { ApiError } from './errors.js'
import { clampInt, nowIso } from './util.js'

export interface RelayServices {
  db: RelayDatabase
  env: RuntimeEnvironment
  config: ConfigService
  events: EventBus
  probes: ProbeService
  artifacts: ArtifactService
  runs: RunManager
  projects: ProjectService
  missions: MissionService
  spaces: SpaceService
  approvals: ApprovalService
  agents: AgentService
  idempotency: IdempotencyStore
  collaboration: CollaborationService
  coordinator: CoordinatorService
  startedAtMs: number
}

/**
 * HTTP-facing config view: persisted overrides win, otherwise the engine's
 * native selection is shown. Persisted config itself stays override-only so a
 * queue/probe update can never pin native values as explicit overrides.
 */
export function effectiveHarness(
  harness: PlatformConfigRuntime['harnesses'][number],
): PlatformConfigRuntime['harnesses'][number] {
  const native = nativeDefaults(harness.harness)
  return {
    ...harness,
    provider: harness.provider || native.provider,
    defaultModel: harness.defaultModel || native.model,
    reasoningEffort: harness.reasoningEffort || native.reasoning,
  }
}

export function configView(config: PlatformConfigRuntime): PlatformConfigRuntime {
  return {
    ...config,
    harnesses: config.harnesses.map(effectiveHarness),
  }
}

const harnessSchema = z.enum(['DSH', 'OPENCODE', 'PI'])
const runStateSchema = z.enum([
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
const artifactKindSchema = z.enum([
  'patch',
  'test-report',
  'log',
  'contract',
  'capsule',
  'manifest',
  'handoff',
  'design',
])
const missionStatusSchema = z.enum([
  'live',
  'watching',
  'blocked',
  'queued',
  'planned',
  'completed',
  'canceled',
])
const dependencyStateSchema = z.enum(['frozen', 'active', 'waiting', 'blocked', 'completed'])
const gateStateSchema = z.enum(['passed', 'blocked', 'pending', 'observing'])

const missionDependencySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  state: dependencyStateSchema,
  detail: z.string(),
  detailEn: z.string(),
})

const acceptanceGateSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1),
  detail: z.string(),
  detailEn: z.string(),
  state: gateStateSchema,
})

const missionIntentSchema = z.enum([
  'ask',
  'research',
  'build',
  'test',
  'review',
  'coordinate',
])

const createMissionSchema = z.object({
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

const createSpaceSchema = z.object({
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  brief: z.string().trim().optional(),
  briefEn: z.string().trim().optional(),
  projectIds: z.array(z.string().trim().min(1)).min(1),
})

const patchSpaceSchema = z.object({
  name: z.string().trim().min(1).optional(),
  nameEn: z.string().trim().optional(),
  brief: z.string().trim().optional(),
  briefEn: z.string().trim().optional(),
  projectIds: z.array(z.string().trim().min(1)).min(1).optional(),
})

const dispatchProjectsSchema = z.object({
  projectIds: z.array(z.string().trim().min(1)).min(1),
  mode: z.enum(['analysis', 'work']).optional(),
  task: z.string().trim().min(1),
  taskEn: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  harness: harnessSchema.optional(),
  agentId: z.string().trim().min(1).optional(),
})

const createSpaceTaskSchema = z.object({
  name: z.string().trim().min(1),
  nameEn: z.string().trim().optional(),
  owner: z.string().trim().optional(),
  brief: z.string().trim().min(1),
  briefEn: z.string().trim().optional(),
  intent: missionIntentSchema.optional(),
})

const missionDependencyPatchSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  labelEn: z.string().min(1).optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  state: dependencyStateSchema.optional(),
  detail: z.string().optional(),
  detailEn: z.string().optional(),
})

const patchMissionSchema = z.object({
  status: missionStatusSchema.optional(),
  intent: missionIntentSchema.optional(),
  brief: z.string().trim().min(1).optional(),
  briefEn: z.string().trim().optional(),
  summary: z.string().trim().optional(),
  summaryEn: z.string().trim().optional(),
  dependencies: z.array(missionDependencyPatchSchema).optional(),
  gates: z.array(acceptanceGateSchema).optional(),
})

const dispatchRunSchema = z.object({
  projectId: z.string().trim().min(1),
  task: z.string().trim().min(1),
  taskEn: z.string().trim().optional(),
  harness: harnessSchema.optional(),
  branch: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  agentId: z.string().trim().min(1).optional(),
})

const requestReviewSchema = z.object({
  reviewer: harnessSchema.optional(),
})

const agentAccentSchema = z.enum(['amber', 'mint', 'sky', 'coral', 'violet'])
const agentIconSchema = z.enum([
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
])

const createAgentSchema = z.object({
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

const patchAgentSchema = createAgentSchema.partial()

const engineConfigSchema = z.object({
  provider: z.string().trim().optional().default(''),
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().optional().default(''),
  syncNative: z.boolean().optional().default(true),
})

const guideSchema = z.object({
  message: z.string().trim().min(1),
})

const reasonSchema = z.object({
  reason: z.string().trim().optional(),
})

const retrySchema = z.object({
  preserveHistory: z.boolean().optional(),
})

const reassignSchema = z.object({
  harness: harnessSchema,
  generateCapsule: z.boolean().optional(),
})

const acceptEvidenceSchema = z.object({
  note: z.string().trim().optional(),
})

const updateHandoffSchema = z.object({
  title: z.string().trim().min(1).optional(),
  summary: z.string().trim().optional(),
  content: z.string().min(1).optional(),
})

const decideApprovalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().optional(),
})

const registerProjectSchema = z.object({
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

const patchProjectSchema = z.object({
  allowedHarnesses: z.array(harnessSchema).min(1).optional(),
  autoCrossReview: z.boolean().optional(),
  worktreeRoot: z.string().trim().min(1).optional(),
  policy: z.string().trim().optional(),
  policyEn: z.string().trim().optional(),
  agentId: z.string().trim().min(1).nullable().optional(),
})

const unlockProjectSchema = z.object({
  force: z.boolean().optional(),
  reason: z.string().trim().optional(),
})

const harnessCapabilitiesSchema = z.object({
  structuredEvents: z.boolean(),
  midRunInput: z.boolean(),
  pause: z.boolean(),
  resume: z.boolean(),
  approval: z.boolean(),
  usage: z.boolean(),
})

const harnessConfigSchema = z.object({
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

const platformConfigSchema = z.object({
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

const putConfigSchema = z.object({
  config: platformConfigSchema,
})

const updateThreadSchema = z.object({
  role: z.string().trim().min(1).optional(),
  harness: harnessSchema.optional(),
  initialTask: z.string().optional(),
  currentGoal: z.string().optional(),
  agentId: z.string().trim().min(1).nullable().optional(),
})

const createEdgeSchema = z.object({
  fromThreadId: z.string().trim().min(1),
  toThreadId: z.string().trim().min(1),
})

const relationTypeSchema = z.enum(['hierarchy', 'authority', 'dependency', 'interface'])

const createRelationSchema = z.object({
  fromProjectCode: z.string().trim().min(1),
  toProjectCode: z.string().trim().min(1),
  type: relationTypeSchema,
  topic: z.string().trim().optional(),
  detail: z.string().trim().optional(),
})

const memoryKindSchema = z.enum([
  'fact',
  'decision',
  'constraint',
  'question',
  'hypothesis',
  'finding',
])
const memoryStateSchema = z.enum(['open', 'confirmed', 'resolved', 'dismissed'])

const createMemorySchema = z.object({
  kind: memoryKindSchema.optional(),
  title: z.string().trim().min(1).max(240),
  body: z.string().trim().max(8_000).optional(),
  state: memoryStateSchema.optional(),
  ownerProjectCode: z.string().trim().optional(),
  source: z.enum(['human', 'agent', 'system']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
})

const patchMemorySchema = z.object({
  kind: memoryKindSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
  body: z.string().trim().max(8_000).optional(),
  state: memoryStateSchema.optional(),
  ownerProjectCode: z.string().trim().min(1).nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
})

const createTurnSchema = z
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

const sendMessageSchema = z.object({
  toThreadId: z.string().trim().min(1).optional(),
  type: z.enum(['handoff', 'question', 'answer', 'decision', 'note']).optional(),
  body: z.string().trim().min(1),
  topic: z.string().trim().optional(),
})

const askThreadSchema = z.object({
  question: z.string().trim().min(1),
})

const executeMissionActionSchema = z.object({
  kind: z
    .enum([
      'wait',
      'open_messages',
      'open_repo_chat',
      'start_analysis',
      'start_research',
      'approve_plan',
      'start_implementation',
      'run_verification',
      'request_review',
      'export_brief',
      'replay',
      'new_task',
    ])
    .optional(),
})

const updateInterfaceSchema = z.object({
  topic: z.string().trim().min(1).optional(),
  ownerProjectCode: z.string().trim().min(1).optional(),
  contractRef: z.string().trim().optional(),
  contractContent: z.string().optional(),
  state: z
    .enum(['proposed', 'aligned', 'conflict', 'frozen', 'changed', 'deprecated'])
    .optional(),
})

const resolveDecisionSchema = z.object({
  note: z.string().trim().optional(),
})

const cancelMissionSchema = z.object({
  reason: z.string().trim().optional(),
})

const decideInboxSchema = z.object({
  decision: z.enum(['answer', 'approve', 'reject']).optional(),
  body: z.string().trim().min(1),
})

const replyMessageSchema = z.object({
  body: z.string().trim().min(1),
})

const createEscalationSchema = z.object({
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
  sendMessage: sendMessageSchema,
  updateInterface: updateInterfaceSchema,
  resolveDecision: resolveDecisionSchema,
  cancelMission: cancelMissionSchema,
  decideInbox: decideInboxSchema,
  replyMessage: replyMessageSchema,
  createEscalation: createEscalationSchema,
}

function ok<T>(data: T): ApiSuccess<T> {
  return {
    ok: true,
    data,
    serverTime: nowIso(),
  }
}

const gzipAsync = promisify(gzip)

/**
 * Compress large JSON payloads when the caller advertises gzip. The shell and
 * task cockpit are the two responses that grow with history; smaller control
 * responses stay uncompressed to avoid per-request CPU overhead.
 */
async function okCompressed<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  data: T,
  minimumBytes = 32 * 1024,
) {
  const payload = ok(data)
  const serialized = JSON.stringify(payload)
  const acceptsGzip =
    typeof request.headers['accept-encoding'] === 'string' &&
    /\bgzip\b/i.test(request.headers['accept-encoding'])
  if (acceptsGzip && Buffer.byteLength(serialized) >= minimumBytes) {
    const compressed = await gzipAsync(Buffer.from(serialized))
    return reply
      .header('Content-Encoding', 'gzip')
      .header('Vary', 'Accept-Encoding')
      .type('application/json; charset=utf-8')
      .send(compressed)
  }
  return payload
}

function parseWith<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '请求参数校验失败。',
      'Request parameter validation failed.',
      { issues: parsed.error.issues },
    )
  }
  return parsed.data
}

function parseOptionalEnum<T extends string>(
  schema: z.ZodEnum<[T, ...T[]]>,
  raw: unknown,
  field: string,
): T | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `参数 ${field} 取值不合法。`,
      `Query parameter ${field} has an invalid value.`,
      { field, value: raw },
    )
  }
  return parsed.data
}

async function withIdempotency<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  store: IdempotencyStore,
  statusCode: number,
  execute: () => Promise<T> | T,
): Promise<FastifyReply> {
  const rawKey = request.headers['idempotency-key']
  const key = Array.isArray(rawKey) ? rawKey[0]?.trim() : rawKey?.trim()
  if (!key) {
    const data = await execute()
    return reply.code(statusCode).type('application/json; charset=utf-8').send(ok(data))
  }
  const routePath = request.url.split('?')[0] ?? request.url
  const began = store.begin(request.method, routePath, key, request.body ?? null)
  if (began.hit) {
    return reply.code(began.statusCode).type('application/json; charset=utf-8').send(began.body)
  }
  try {
    const data = await execute()
    const envelope = ok(data)
    store.complete(request.method, routePath, key, statusCode, envelope)
    return reply.code(statusCode).type('application/json; charset=utf-8').send(envelope)
  } catch (error) {
    store.abort(request.method, routePath, key)
    throw error
  }
}

function writeSseFrame(reply: FastifyReply, id: number, event: string, data: unknown): void {
  reply.raw.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function matchesSseScope(
  event: BroadcastEvent,
  missionId?: string,
  runId?: string,
): boolean {
  if (runId && event.runId !== runId) return false
  if (missionId && event.missionId !== missionId) return false
  return true
}

export async function registerRoutes(app: FastifyInstance, services: RelayServices): Promise<void> {
  const prefix = '/api/v1'

  app.get('/health', async () => {
    const activeRuns = Number(
      (
        services.db
          .prepare("SELECT COUNT(*) AS count FROM runs WHERE state IN ('running','queued','waiting','paused')")
          .get() as { count: number }
      ).count,
    )
    return ok({
      status: 'nominal',
      uptimeSec: Math.floor((Date.now() - services.startedAtMs) / 1000),
      activeRuns,
      dbOk: true,
    })
  })

  app.get(`${prefix}/health`, async () => {
    let dbOk = true
    let activeRuns = 0
    try {
      const row = services.db
        .prepare("SELECT COUNT(*) AS count FROM runs WHERE state IN ('running','queued','waiting','paused')")
        .get() as { count: number }
      activeRuns = Number(row.count)
    } catch {
      dbOk = false
    }
    const harnesses = services.config.get().harnesses.filter((item) => item.enabled)
    const anyOnline = harnesses.some((item) => item.status === 'online')
    const status = !dbOk || (harnesses.length > 0 && !anyOnline && harnesses.some((item) => item.lastProbeAt !== ''))
      ? 'degraded'
      : 'nominal'
    return ok({
      status,
      uptimeSec: Math.floor((Date.now() - services.startedAtMs) / 1000),
      activeRuns,
      dbOk,
    })
  })

  app.get(`${prefix}/bootstrap`, async (request, reply) => {
    // Bootstrap feeds the shell on every reconnect. It must stay cheap: use the
    // registered Git snapshot instead of spawning git per repository, and send
    // run summaries; full event/log history is loaded when a drawer opens.
    const projects = await services.projects.list(false)
    const missions = services.missions.list()
    const runs = services.runs.listRuns({ limit: 120, detail: false }).items
    const approvals = services.approvals.list({ state: 'all' }).items
    const config = configView(services.config.get())
    const ticker = services.events.listTicker(30)
    const inbox = services.collaboration.getInbox('pending')
    const agents = services.agents.list()
    const spaces = services.spaces.list()
    return okCompressed(request, reply, {
      missions,
      runs,
      approvals,
      projects,
      config,
      ticker,
      inbox,
      agents,
      spaces,
    })
  })

  app.get(`${prefix}/ticker`, async (request) => {
    const query = request.query as { limit?: string }
    const limit = clampInt(query.limit, 30, 1, 200)
    return ok({ items: services.events.listTicker(limit) })
  })

  app.get(`${prefix}/missions`, async (request, reply) => {
    const query = request.query as { status?: string; q?: string; spaceId?: string }
    const status = parseOptionalEnum(missionStatusSchema, query.status, 'status') as
      | MissionStatus
      | undefined
    return okCompressed(request, reply, {
      items: services.missions.list({
        status,
        q: query.q,
        spaceId: query.spaceId || undefined,
      }),
    })
  })

  app.get(`${prefix}/missions/:missionId`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok(services.missions.get(missionId))
  })

  app.post(`${prefix}/missions`, async (request, reply) => {
    const body = parseWith(createMissionSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => {
      const mission = services.missions.create(body)
      const threads = services.collaboration.ensureThreadsForMission(mission.id)
      return { mission: { ...mission, threads } }
    })
  })

  // -------------------------------------------------------------------------
  // Collaboration spaces (repository roster + tasks)
  // -------------------------------------------------------------------------

  app.get(`${prefix}/spaces`, async () => {
    return ok({ items: services.spaces.list() })
  })

  app.post(`${prefix}/spaces`, async (request, reply) => {
    const body = parseWith(createSpaceSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      space: services.spaces.create(body),
    }))
  })

  app.get(`${prefix}/spaces/:spaceId`, async (request) => {
    const { spaceId } = request.params as { spaceId: string }
    return ok({ space: services.spaces.get(spaceId) })
  })

  app.patch(`${prefix}/spaces/:spaceId`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const body = parseWith(patchSpaceSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      space: services.spaces.update(spaceId, body),
    }))
  })

  app.get(`${prefix}/spaces/:spaceId/tasks`, async (request) => {
    const { spaceId } = request.params as { spaceId: string }
    return ok({ items: services.spaces.listTasks(spaceId) })
  })

  app.post(`${prefix}/spaces/:spaceId/tasks`, async (request, reply) => {
    const { spaceId } = request.params as { spaceId: string }
    const body = parseWith(createSpaceTaskSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => {
      const mission = services.spaces.createTask(spaceId, body)
      services.collaboration.ensureThreadsForMission(mission.id)
      // Quick questions use a lightweight answer round; development and
      // research tasks keep the repository analysis pipeline.
      setImmediate(() => {
        const start =
          mission.intent === 'ask'
            ? services.collaboration.startAnswerRound(mission.id)
            : services.collaboration.startAnalysis(mission.id)
        void start.catch((error) => {
          request.log.error(
            { err: error, missionId: mission.id, intent: mission.intent },
            'Unable to start task rounds',
          )
        })
      })
      return { mission: services.missions.getMissionOnly(mission.id) }
    })
  })

  app.get(`${prefix}/missions/:missionId/analysis`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ analysis: services.missions.getMissionOnly(missionId).analysis })
  })

  app.post(`${prefix}/missions/:missionId/analysis`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const result = await services.collaboration.startAnalysis(missionId)
      return { analysis: services.missions.getMissionOnly(missionId).analysis, runs: result.dispatched }
    })
  })

  app.post(`${prefix}/missions/:missionId/implement`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      runs: await services.collaboration.startImplementation(missionId),
    }))
  })

  app.post(`${prefix}/missions/:missionId/dispatch`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(dispatchProjectsSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, async () => {
      const result = await services.collaboration.dispatchProjects(missionId, body)
      return {
        runs: result.runs,
        errors: result.errors,
      }
    })
  })

  app.post(`${prefix}/missions/:missionId/plan/approve`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      plan: await services.collaboration.approvePlan(missionId),
    }))
  })

  app.get(`${prefix}/missions/:missionId/decisions`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ items: services.collaboration.getDecisions(missionId) })
  })

  app.post(
    `${prefix}/missions/:missionId/decisions/:decisionId/resolve`,
    async (request, reply) => {
      const { missionId, decisionId } = request.params as {
        missionId: string
        decisionId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        decision: services.collaboration.resolveDecision(
          missionId,
          decisionId,
          body.note ?? '',
        ),
      }))
    },
  )

  app.patch(
    `${prefix}/missions/:missionId/interfaces/:interfaceId`,
    async (request, reply) => {
      const { missionId, interfaceId } = request.params as {
        missionId: string
        interfaceId: string
      }
      const body = parseWith(updateInterfaceSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        interface: services.collaboration.updateInterface(
          missionId,
          interfaceId,
          body,
        ),
      }))
    },
  )

  app.post(
    `${prefix}/missions/:missionId/interfaces/:interfaceId/freeze`,
    async (request, reply) => {
      const { missionId, interfaceId } = request.params as {
        missionId: string
        interfaceId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, () => ({
        interface: services.collaboration.freezeInterface(missionId, interfaceId),
      }))
    },
  )

  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/retry`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.retryStep(missionId, stepId),
      }))
    },
  )

  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/skip`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.skipStep(missionId, stepId),
      }))
    },
  )

  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/accept`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.acceptStep(missionId, stepId, body.note),
      }))
    },
  )

  app.post(
    `${prefix}/missions/:missionId/steps/:stepId/rework`,
    async (request, reply) => {
      const { missionId, stepId } = request.params as {
        missionId: string
        stepId: string
      }
      const body = parseWith(resolveDecisionSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 200, async () => ({
        step: await services.collaboration.reworkStep(missionId, stepId, body.note),
      }))
    },
  )

  app.post(`${prefix}/missions/:missionId/cancel`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(cancelMissionSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      await services.collaboration.cancelMission(
        missionId,
        body.reason || '操作员取消协作任务。',
      )
      return { mission: services.missions.getMissionOnly(missionId) }
    })
  })

  app.patch(`${prefix}/missions/:missionId`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(patchMissionSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      if (body.dependencies) {
        services.collaboration.applyLegacyDependencies(
          missionId,
          body.dependencies as import('./types.js').MissionDependency[],
        )
      }
      services.missions.update(missionId, body as Parameters<MissionService['update']>[1])
      if (body.dependencies) {
        // Edges are the scheduling truth; re-project them onto Mission.dependencies
        // so the legacy field cannot drift from the scheduler.
        services.collaboration.syncMissionDependencies(missionId)
        return { mission: services.missions.getMissionOnly(missionId) }
      }
      return { mission: services.missions.getMissionOnly(missionId) }
    })
  })

  app.post(`${prefix}/missions/:missionId/runs`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(dispatchRunSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () =>
      services.collaboration.createTurnForProject(missionId, body.projectId, {
        task: body.task,
        taskEn: body.taskEn,
        prompt: body.prompt,
        harness: body.harness,
        ...(body.agentId ? { agentId: body.agentId } : {}),
      }),
    )
  })

  app.post(
    `${prefix}/missions/:missionId/runs/:runId/review`,
    async (request, reply) => {
      const { missionId, runId } = request.params as {
        missionId: string
        runId: string
      }
      const body = parseWith(requestReviewSchema, request.body ?? {})
      return withIdempotency(request, reply, services.idempotency, 201, () =>
        services.collaboration.requestAdversarialReview(missionId, runId, {
          ...(body.reviewer ? { reviewer: body.reviewer } : {}),
        }),
      )
    },
  )

  // -------------------------------------------------------------------------
  // Collaboration core
  // -------------------------------------------------------------------------

  app.get(`${prefix}/missions/:missionId/collaboration`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const query = request.query as { view?: string } | undefined
    return okCompressed(
      request,
      reply,
      services.collaboration.getSnapshot(missionId, {
        summary: query?.view === 'summary',
      }),
    )
  })

  app.post(
    `${prefix}/missions/:missionId/actions/:actionId`,
    async (request, reply) => {
      const { missionId, actionId } = request.params as {
        missionId: string
        actionId: string
      }
      const body = parseWith(executeMissionActionSchema, request.body ?? {})
      return ok(
        await services.collaboration.executeMissionAction(missionId, actionId, body),
      )
    },
  )

  app.patch(`${prefix}/missions/:missionId/threads/:threadId`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(updateThreadSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.updateThread(missionId, threadId, body),
    }))
  })

  app.post(`${prefix}/missions/:missionId/threads/:threadId/complete`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.completeThread(missionId, threadId),
    }))
  })

  app.post(`${prefix}/missions/:missionId/threads/:threadId/reopen`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      thread: services.collaboration.reopenThread(missionId, threadId),
    }))
  })

  app.post(`${prefix}/missions/:missionId/threads/:threadId/turns`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(createTurnSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      run: await services.collaboration.createTurn(missionId, threadId, body),
    }))
  })

  app.post(`${prefix}/missions/:missionId/threads/:threadId/ask`, async (request, reply) => {
    const { missionId, threadId } = request.params as { missionId: string; threadId: string }
    const body = parseWith(askThreadSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      run: await services.collaboration.askThread(missionId, threadId, body.question),
    }))
  })

  app.post(`${prefix}/missions/:missionId/launch`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      runs: await services.collaboration.launchMission(missionId),
    }))
  })

  app.post(`${prefix}/missions/:missionId/edges`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createEdgeSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      edge: services.collaboration.createEdge(missionId, body.fromThreadId, body.toThreadId),
    }))
  })

  app.delete(`${prefix}/missions/:missionId/edges/:edgeId`, async (request, reply) => {
    const { missionId, edgeId } = request.params as { missionId: string; edgeId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteEdge(missionId, edgeId)
      return { removed: true }
    })
  })

  app.post(`${prefix}/missions/:missionId/relations`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createRelationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      relation: services.collaboration.createRelation(missionId, {
        ...body,
        source: 'human',
      }),
    }))
  })

  app.delete(`${prefix}/missions/:missionId/relations/:relationId`, async (request, reply) => {
    const { missionId, relationId } = request.params as {
      missionId: string
      relationId: string
    }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteRelation(missionId, relationId)
      return { removed: true }
    })
  })

  app.get(`${prefix}/missions/:missionId/memory`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    return ok({ items: services.collaboration.listMemory(missionId) })
  })

  app.post(`${prefix}/missions/:missionId/memory`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createMemorySchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      memory: services.collaboration.createMemory(missionId, {
        ...body,
        source: body.source ?? 'human',
      }),
    }))
  })

  app.patch(`${prefix}/missions/:missionId/memory/:memoryId`, async (request, reply) => {
    const { missionId, memoryId } = request.params as {
      missionId: string
      memoryId: string
    }
    const body = parseWith(patchMemorySchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      memory: services.collaboration.updateMemory(missionId, memoryId, body),
    }))
  })

  app.delete(`${prefix}/missions/:missionId/memory/:memoryId`, async (request, reply) => {
    const { missionId, memoryId } = request.params as {
      missionId: string
      memoryId: string
    }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.collaboration.deleteMemory(missionId, memoryId)
      return { removed: true }
    })
  })

  app.get(`${prefix}/missions/:missionId/messages`, async (request) => {
    const { missionId } = request.params as { missionId: string }
    const query = request.query as { after?: string; limit?: string }
    return ok({
      items: services.collaboration.listMessages(
        missionId,
        clampInt(query.after, 0, 0, Number.MAX_SAFE_INTEGER),
        clampInt(query.limit, 200, 1, 500),
      ),
    })
  })

  app.post(`${prefix}/missions/:missionId/messages`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(sendMessageSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      message: services.collaboration.sendHumanMessage(missionId, body),
    }))
  })

  app.post(`${prefix}/messages/:messageId/reply`, async (request, reply) => {
    const { messageId } = request.params as { messageId: string }
    const body = parseWith(replyMessageSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      message: services.collaboration.replyToMessage(messageId, body.body),
    }))
  })

  app.post(`${prefix}/missions/:missionId/escalations`, async (request, reply) => {
    const { missionId } = request.params as { missionId: string }
    const body = parseWith(createEscalationSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      escalation: services.collaboration.createHumanEscalation(
        missionId,
        body.threadId,
        body.body,
      ),
    }))
  })

  app.get(`${prefix}/inbox`, async (request) => {
    const query = request.query as { state?: string }
    const state = query.state === 'resolved' || query.state === 'all' ? query.state : 'pending'
    const items =
      state === 'all'
        ? services.collaboration.getInbox('pending').concat(services.collaboration.getInbox('resolved'))
        : services.collaboration.getInbox(state)
    return ok({ items })
  })

  app.post(`${prefix}/inbox/:messageId/decide`, async (request, reply) => {
    const { messageId } = request.params as { messageId: string }
    const body = parseWith(decideInboxSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const result = await services.collaboration.decideInbox(messageId, body)
      return { ...result }
    })
  })

  app.get(`${prefix}/runs`, async (request) => {
    const query = request.query as {
      missionId?: string
      projectId?: string
      harness?: string
      state?: string
      q?: string
      sort?: string
      dir?: string
      limit?: string
      offset?: string
      eventLimit?: string
      detail?: string
    }
    const harness = parseOptionalEnum(harnessSchema, query.harness, 'harness') as Harness | undefined
    const state = parseOptionalEnum(runStateSchema, query.state, 'state') as RunState | undefined
    const dir = query.dir === 'asc' ? 'asc' : query.dir === 'desc' ? 'desc' : undefined
    return ok(
      services.runs.listRuns({
        missionId: query.missionId || undefined,
        projectId: query.projectId || undefined,
        harness,
        state,
        q: query.q || undefined,
        sort: query.sort || undefined,
        dir,
        limit: clampInt(query.limit, 500, 1, 2000),
        offset: clampInt(query.offset, 0, 0, 10_000_000),
        eventLimit: clampInt(query.eventLimit, 50, 1, 500),
        detail: query.detail !== 'false',
      }),
    )
  })

  app.get(`${prefix}/runs/:runId`, async (request) => {
    const { runId } = request.params as { runId: string }
    return ok({ run: services.runs.getRunView(runId) })
  })

  app.get(`${prefix}/runs/:runId/events`, async (request) => {
    const { runId } = request.params as { runId: string }
    const query = request.query as { afterEventId?: string; limit?: string }
    const limit = clampInt(query.limit, 100, 1, 500)
    return ok(services.runs.getEventPage(runId, query.afterEventId || undefined, limit))
  })

  app.get(`${prefix}/runs/:runId/logs`, async (request) => {
    const { runId } = request.params as { runId: string }
    const query = request.query as { offset?: string; limit?: string }
    const offset = clampInt(query.offset, 0, 0, 10_000_000)
    const limit = clampInt(query.limit, 2000, 1, 2000)
    return ok(await services.runs.getLogs(runId, offset, limit))
  })

  app.get(`${prefix}/runs/:runId/diff`, async (request) => {
    const { runId } = request.params as { runId: string }
    return ok(await services.runs.getDiff(runId))
  })

  app.post(`${prefix}/runs/:runId/guide`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    parseWith(guideSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'guide')
      return { run: services.runs.getRunView(runId), event }
    })
  })

  app.post(`${prefix}/runs/:runId/pause`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    parseWith(reasonSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'pause')
      return { run: services.runs.getRunView(runId), event }
    })
  })

  app.post(`${prefix}/runs/:runId/resume`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const { event } = await services.runs.requireCapability(runId, 'resume')
      return { run: services.runs.getRunView(runId), event }
    })
  })

  app.post(`${prefix}/runs/:runId/cancel`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(reasonSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.cancelRun(runId, body.reason || '操作员终止运行。'),
    )
  })

  app.post(`${prefix}/runs/:runId/retry`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(retrySchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.retryRun(runId, body.preserveHistory !== false),
    )
  })

  app.post(`${prefix}/runs/:runId/reassign`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(reassignSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.reassignRun(runId, body.harness, body.generateCapsule !== false),
    )
  })

  app.post(`${prefix}/runs/:runId/accept-evidence`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(acceptEvidenceSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.runs.acceptEvidence(runId, body.note || ''),
    )
  })

  app.patch(`${prefix}/runs/:runId/handoff`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const body = parseWith(updateHandoffSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      artifact: services.collaboration.updateHandoff(runId, body),
    }))
  })

  app.post(`${prefix}/runs/:runId/capsule`, async (request, reply) => {
    const { runId } = request.params as { runId: string }
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      artifact: services.runs.createCapsule(runId),
    }))
  })

  app.get(`${prefix}/artifacts`, async (request) => {
    const query = request.query as {
      kind?: string
      projectCode?: string
      runId?: string
      missionId?: string
      q?: string
    }
    const kind = parseOptionalEnum(artifactKindSchema, query.kind, 'kind') as
      | ArtifactKind
      | undefined
    return ok(
      services.artifacts.list({
        kind,
        projectCode: query.projectCode || undefined,
        runId: query.runId || undefined,
        missionId: query.missionId || undefined,
        q: query.q || undefined,
      }),
    )
  })

  app.get(`${prefix}/artifacts/:artifactId`, async (request) => {
    const { artifactId } = request.params as { artifactId: string }
    return ok({ artifact: services.artifacts.get(artifactId) })
  })

  app.get(`${prefix}/artifacts/:artifactId/download`, async (request, reply) => {
    const { artifactId } = request.params as { artifactId: string }
    const info = services.artifacts.downloadInfo(artifactId)
    reply.header('Content-Type', info.contentType)
    reply.header('Content-Disposition', `attachment; filename="${info.fileName}"`)
    reply.header('X-Content-SHA256', info.row.checksum_sha256)
    reply.header('Cache-Control', 'no-store')
    return reply.send(fs.createReadStream(info.realPath))
  })

  app.get(`${prefix}/approvals`, async (request) => {
    const query = request.query as { state?: string; missionId?: string }
    const state =
      query.state === 'pending' || query.state === 'resolved' || query.state === 'all'
        ? query.state
        : query.state
          ? (() => {
              throw new ApiError(
                400,
                'VALIDATION_ERROR',
                '审批 state 仅支持 pending、resolved 或 all。',
                'Approval state must be pending, resolved, or all.',
                { state: query.state },
              )
            })()
          : 'all'
    return ok(services.approvals.list({ state, missionId: query.missionId || undefined }))
  })

  app.get(`${prefix}/approvals/:approvalId`, async (request) => {
    const { approvalId } = request.params as { approvalId: string }
    return ok(services.approvals.get(approvalId))
  })

  app.post(`${prefix}/approvals/:approvalId/decide`, async (request, reply) => {
    const { approvalId } = request.params as { approvalId: string }
    const body = parseWith(decideApprovalSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.approvals.decide(approvalId, body),
    )
  })

  // -------------------------------------------------------------------------
  // Custom agent profiles
  // -------------------------------------------------------------------------

  app.get(`${prefix}/agents`, async () => {
    return ok({ items: services.agents.list() })
  })

  app.post(`${prefix}/agents`, async (request, reply) => {
    const body = parseWith(createAgentSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, () => ({
      agent: services.agents.create(body),
    }))
  })

  app.get(`${prefix}/agents/:agentId`, async (request) => {
    const { agentId } = request.params as { agentId: string }
    return ok({ agent: services.agents.get(agentId) })
  })

  app.patch(`${prefix}/agents/:agentId`, async (request, reply) => {
    const { agentId } = request.params as { agentId: string }
    const body = parseWith(patchAgentSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      agent: services.agents.update(agentId, body),
    }))
  })

  app.delete(`${prefix}/agents/:agentId`, async (request, reply) => {
    const { agentId } = request.params as { agentId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.agents.remove(agentId)
      return { removed: true }
    })
  })

  app.get(`${prefix}/directories`, async (request) => {
    const query = request.query as { path?: string | string[] }
    const raw = Array.isArray(query.path) ? query.path[0] : query.path
    return ok({ directory: listDirectories(raw) })
  })

  app.get(`${prefix}/projects`, async () => {
    return ok({ items: await services.projects.list(true) })
  })

  app.post(`${prefix}/projects`, async (request, reply) => {
    const body = parseWith(registerProjectSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 201, async () => ({
      project: await services.projects.register({
        ...body,
        name: body.name ?? body.code,
        allowedHarnesses: body.allowedHarnesses ?? ['PI', 'DSH', 'OPENCODE'],
      }),
    }))
  })

  app.post(`${prefix}/projects/:projectId/probe`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      const project = services.projects.get(projectId)
      const harness = project.allowedHarnesses[0] ?? 'PI'
      const result = await services.probes.probeOne(harness)
      return {
        project,
        harness,
        status: result.status,
        version: result.version,
        latencyMs: result.latencyMs,
        probeError: result.probeError,
      }
    })
  })

  app.patch(`${prefix}/projects/:projectId`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const body = parseWith(patchProjectSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      project: services.projects.update(projectId, body),
    }))
  })

  app.post(`${prefix}/projects/:projectId/unlock`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const body = parseWith(unlockProjectSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, () =>
      services.projects.requestUnlock(projectId, body, services.approvals),
    )
  })

  app.get(`${prefix}/config`, async () => {
    return ok({ config: configView(services.config.get()) })
  })

  app.put(`${prefix}/config`, async (request, reply) => {
    const body = parseWith(putConfigSchema, request.body)
    return withIdempotency(request, reply, services.idempotency, 200, () => {
      services.config.replace(body.config as PlatformConfigRuntime)
      services.runs.notifyCapacityReleased()
      return { config: configView(services.config.get()) }
    })
  })

  app.post(`${prefix}/config/reset`, async (request, reply) => {
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      config: configView(services.config.reset()),
    }))
  })

  app.get(`${prefix}/engines/config`, async () => {
    const config = services.config.get()
    const engines = []
    for (const harnessConfig of config.harnesses) {
      const command = resolveHarnessCommand(
        services.env.commandOverrides[harnessConfig.harness] ?? harnessConfig.endpoint,
      )
      const engine = await snapshotAsync(harnessConfig.harness, command)
      engine.override = {
        provider: harnessConfig.provider,
        model: harnessConfig.defaultModel,
        reasoningEffort: harnessConfig.reasoningEffort,
      }
      engines.push(engine)
    }
    return ok({ engines })
  })

  app.put(`${prefix}/engines/:harness/config`, async (request, reply) => {
    const { harness: rawHarness } = request.params as { harness: string }
    const parsed = harnessSchema.safeParse(rawHarness.toUpperCase())
    if (!parsed.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `未知执行引擎 ${rawHarness}。`,
        `Unknown harness ${rawHarness}.`,
        { harness: rawHarness },
      )
    }
    const harness = parsed.data
    const body = parseWith(engineConfigSchema, request.body ?? {})
    return withIdempotency(request, reply, services.idempotency, 200, async () => {
      let notes: string[] = []
      if (body.syncNative) {
        try {
          notes = writeNative(
            harness,
            body.provider ?? '',
            body.model,
            body.reasoningEffort ?? '',
          )
        } catch (error) {
          throw new ApiError(
            400,
            'ENGINE_CONFIG_ERROR',
            `引擎配置写入失败：${error instanceof Error ? error.message : String(error)}`,
            `Engine config write failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      const config = services.config.updateHarness(harness, {
        provider: body.provider,
        defaultModel: body.model,
        reasoningEffort: body.reasoningEffort,
      })
      const command = resolveHarnessCommand(
        services.env.commandOverrides[harness] ?? config.endpoint,
      )
      const engine = await snapshotAsync(harness, command)
      engine.override = {
        provider: config.provider,
        model: config.defaultModel,
        reasoningEffort: config.reasoningEffort,
      }
      return {
        config: configView(services.config.get()),
        engine,
        notes,
      }
    })
  })

  app.post(`${prefix}/harnesses/probe`, async (request, reply) => {
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      harnesses: (await services.probes.probeAll()).map(effectiveHarness),
      probedAt: nowIso(),
    }))
  })

  app.post(`${prefix}/harnesses/:harness/probe`, async (request, reply) => {
    const { harness: rawHarness } = request.params as { harness: string }
    const parsed = harnessSchema.safeParse(rawHarness.toUpperCase())
    if (!parsed.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `未知执行引擎 ${rawHarness}。`,
        `Unknown harness ${rawHarness}.`,
        { harness: rawHarness },
      )
    }
    return withIdempotency(request, reply, services.idempotency, 200, async () => ({
      harness: effectiveHarness(await services.probes.probeOne(parsed.data)),
      probedAt: nowIso(),
    }))
  })

  app.get(`${prefix}/events/stream`, async (request, reply) => {
    const query = request.query as { missionId?: string; runId?: string }
    const missionId = query.missionId?.trim() || undefined
    const runId = query.runId?.trim() || undefined
    const rawLastId = request.headers['last-event-id']
    const lastIdValue = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId
    const afterSeq = lastIdValue ? clampInt(lastIdValue, 0, 0, Number.MAX_SAFE_INTEGER) : undefined

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(': connected\n\n')

    let lastSentSeq = 0
    // A fresh stream (no Last-Event-ID) still receives the retained history so
    // late subscribers can reconstruct state; reconnects only receive the gap.
    const missed = services.events.replay(afterSeq ?? 0, { missionId, runId })
    for (const item of missed) {
      // A fresh console connection restores state from bootstrap and loads
      // run logs through the paginated API; replaying every historical chunk
      // would flood the stream without adding information.
      if (afterSeq === undefined && item.type === 'run.log.chunk') {
        lastSentSeq = Math.max(lastSentSeq, item.seq)
        continue
      }
      writeSseFrame(reply, item.seq, item.type, item.payload)
      lastSentSeq = Math.max(lastSentSeq, item.seq)
    }

    const unsubscribe = services.events.subscribe((event) => {
      if (event.seq <= lastSentSeq) return
      if (!matchesSseScope(event, missionId, runId)) return
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      lastSentSeq = event.seq
      writeSseFrame(reply, event.seq, event.type, event.payload)
    })

    const heartbeatSeconds = (() => {
      const enabled = services.config
        .get()
        .harnesses.filter((item) => item.enabled)
        .map((item) => item.heartbeatSec)
        .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
      return enabled.length ? Math.min(...enabled) : 15
    })()
    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      reply.raw.write(': ping\n\n')
    }, heartbeatSeconds * 1000)
    heartbeat.unref?.()

    const cleanup = () => {
      clearInterval(heartbeat)
      unsubscribe()
    }
    request.raw.once('close', cleanup)
    reply.raw.once('close', cleanup)
    reply.raw.once('error', cleanup)
  })
}
