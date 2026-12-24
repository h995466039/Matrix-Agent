import fs from 'node:fs'
import path from 'node:path'
import type {
  AcceptanceCheck,
  AdapterCompletion,
  AgentAccent,
  AgentIcon,
  ArtifactItem,
  Capability,
  CoordinatorDecision,
  CrossReview,
  CrossReviewState,
  DiffFile,
  Harness,
  Mission,
  MissionStatus,
  NodeStep,
  Run,
  RunEvent,
  RunEvidence,
  RunFinalization,
  RunFinalizationState,
  RunResult,
  RunState,
  TurnKind,
  TurnState,
} from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus } from './events.js'
import type { WorktreeManager } from './git.js'
import type { ArtifactService, ArtifactView } from './artifact-service.js'
import type { ProbeService } from './probe-service.js'
import type { AdapterRunHandle, AdapterRegistry } from './adapters.js'
import { resolveHarnessCommand } from './command-resolver.js'
import { ApiError } from './errors.js'
import { nativeDefaults } from './engine-config.js'
import { classifyFailure } from './failure-classifier.js'
import { PublicOutputCapture } from './conversation/public-output.js'
import { appendPublicOutput } from './conversation/reader.js'
import { StepTracker } from './step-tracker.js'
import { RunLogWriter, readLogPage, redactRuntimeText } from './logs.js'
import { assertRunTransition } from './run-state.js'
import { makeId, nowIso, parseJson, truncateText } from './util.js'
import { getDispatchHold } from './collaboration/dispatch-control.js'
import { answerNeedsRetry, readAnswerRound } from './collaboration/answer-round.js'
import { dispatchBlocker } from './cockpit-gates.js'
import { RunReader } from './runs/reader.js'
import { assertNoPendingUnlock, getSteps, projectRow, rawRun } from './runs/store.js'
import { assignmentBlocked, assertAssignmentStarted } from './assignment-gates.js'
import { takenOver } from './coordinator-runtime/takeover.js'
import {
  readProjectGitState,
  renderBranch,
  parseTestSummary,
  sanitizeBranchToken,
} from './git.js'
import { parseTestCases } from './test-parser.js'
import { assessContractImpact } from './contracts.js'
import type { AgentRow } from './agent-service.js'

export interface RunRow {
  id: string
  mission_id: string
  project_id: string
  task_id: string
  task: string
  task_en: string
  prompt: string
  harness: Harness
  provider: string
  model: string
  reasoning_effort: string
  state: RunState
  phase: string
  phase_en: string
  branch: string
  worktree: string
  elapsed_seconds: number
  started_at: string
  started_at_en: string | null
  ended_at: string | null
  base_commit: string
  session_id: string | null
  capabilities_json: string
  current_activity: string
  current_activity_en: string
  last_event: string
  last_event_en: string
  blocked_reason: string | null
  blocked_reason_en: string | null
  last_output_at: string | null
  last_output: string | null
  engine_result: string | null
  coordinator_json: string | null
  evidence_json: string
  result_json: string
  attempt: number
  pid: number | null
  log_path: string | null
  accepted_note: string | null
  thread_id?: string | null
  turn_index?: number | null
  turn_kind?: TurnKind | null
  turn_state?: TurnState | null
  trigger_message_id?: string | null
  parent_run_id?: string | null
  review_required?: number | null
  checkpoint_commit?: string | null
  handoff_artifact_id?: string | null
  step_id?: string | null
  agent_id?: string | null
  agent_name?: string | null
  agent_accent?: string | null
  agent_icon?: string | null
  outbox_json?: string | null
  delivery_cursor?: number | null
  finalization_state?: RunFinalizationState | null
  finalization_attempts?: number | null
  finalization_last_error?: string | null
  finalization_next_retry_at?: string | null
  finalization_started_at?: string | null
  finalization_completed_at?: string | null
  finalization_updated_at?: string | null
  created_at: string
  updated_at: string
  mission_name?: string
  mission_name_en?: string
  project_code?: string
  project_name?: string
  project_name_en?: string
}

export interface CollaborationHooks {
  onPrepareTurn?: (input: {
    run: RunRow
    worktree: string
  }) => Promise<{ prompt: string } | void> | { prompt: string } | void
  onBeforeAccept?: (run: RunView) => Promise<void> | void
  onRunFinalized?: (run: RunView) => Promise<void> | void
  onRunWaiting?: (run: RunView) => Promise<void> | void
  onRunAccepted?: (run: RunView, note: string) => Promise<void> | void
  onTurnStateChanged?: (runId: string, turnState: TurnState) => void
}

export interface RunView extends Run {
  attempt: number
  createdAt: string
  sessionId?: string
  acceptedNote?: string
  parentRunId?: string
}

interface MissionRowLite {
  id: string
  code: string
  name: string
  name_en: string
  status: MissionStatus
  project_ids_json: string
  gates_json: string
}

export interface ProjectRowLite {
  id: string
  code: string
  name: string
  name_en: string
  path: string
  branch: string
  writer_lock: string | null
  allowed_harnesses_json: string
  worktree_root: string
  last_commit: string
}

export interface RunEventRow {
  id: string
  run_id: string
  time: string
  kind: RunEvent['kind']
  text: string
  text_en: string
  detail: string | null
  detail_en: string | null
  tool: string | null
}

export interface StepRow {
  run_id: string
  step_index: number
  id: string
  label: string
  label_en: string
  state: NodeStep['state']
  duration: string
  tool_calls: number
  summary: string
  summary_en: string
}

export interface ManagerLogger {
  info: (obj: unknown, message?: string) => void
  warn: (obj: unknown, message?: string) => void
  error: (obj: unknown, message?: string) => void
}

const TERMINAL_STATES: RunState[] = ['passed', 'failed', 'canceled', 'completed']
const FINALIZATION_LEASE_MS = 120_000
const FINALIZATION_HOOK_TIMEOUT_MS = 90_000

class FinalizationHookTimeoutError extends Error {
  constructor() {
    super(`Finalization hook timed out after ${FINALIZATION_HOOK_TIMEOUT_MS}ms`)
    this.name = 'FinalizationHookTimeoutError'
  }
}

class FinalizationPersistenceError extends Error {
  constructor(message: string, readonly leaseUntil?: string) {
    super(message)
    this.name = 'FinalizationPersistenceError'
  }
}
const CANCELABLE_STATES: RunState[] = ['queued', 'running', 'waiting', 'blocked', 'paused']

interface ActiveRun {
  handle: AdapterRunHandle
  pipeline: Promise<RunView | null>
}

interface StartResult {
  started: boolean
  lockAcquired: boolean
  reason: string
}

interface FinalizationJobRow {
  run_id: string
  attempt: number
  state: RunFinalizationState
  attempts: number
  last_error: string | null
  next_retry_at: string | null
  lease_until: string | null
  started_at: string
  completed_at: string | null
  updated_at: string
}

export interface StopRequest {
  state: 'canceled' | 'blocked'
  reason: string
  holdLock: boolean
}

export function emptyEvidence(): RunEvidence {
  return {
    filesTouched: 0,
    insertions: 0,
    deletions: 0,
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
    commit: { sha: '', message: 'No checkpoint commit', messageEn: 'No checkpoint commit', time: '' },
    artifacts: [],
    diffFiles: [],
  }
}

export function emptyResult(reviewer: Harness): RunResult {
  return {
    summary: '',
    summaryEn: '',
    contractImpact: '尚未评估。',
    contractImpactEn: 'Not evaluated yet.',
    crossReview: {
      reviewer,
      state: 'pending',
      note: '等待审查调度。',
      noteEn: 'Waiting for review scheduling.',
      updatedAt: nowIso(),
    },
    acceptanceChecks: defaultAcceptanceChecks(),
    testCases: [],
    rawLogs: [],
  }
}

function defaultAcceptanceChecks(): AcceptanceCheck[] {
  return [
    {
      id: 'workspace',
      label: '隔离工作区已建立',
      labelEn: 'Isolated workspace created',
      state: 'pending',
      note: '等待 Worktree 证据。',
      noteEn: 'Waiting for worktree evidence.',
    },
    {
      id: 'implementation',
      label: '存在可审阅变更',
      labelEn: 'Reviewable changes exist',
      state: 'pending',
      note: '等待 Git Diff。',
      noteEn: 'Waiting for a Git diff.',
    },
    {
      id: 'tests',
      label: '测试证据通过',
      labelEn: 'Test evidence passed',
      state: 'pending',
      note: '等待可识别的测试摘要。',
      noteEn: 'Waiting for a recognized test summary.',
    },
    {
      id: 'human',
      label: '人工验收',
      labelEn: 'Human evidence acceptance',
      state: 'pending',
      note: '等待人工确认。',
      noteEn: 'Waiting for human confirmation.',
    },
  ]
}

function reviewerFor(harness: Harness, allowed: Harness[]): Harness {
  return allowed.find((candidate) => candidate !== harness) ?? allowed[0] ?? harness
}

export function capabilitiesFor(
  config: ConfigService,
  harness: Harness,
): Capability[] {
  const capabilities = config.harness(harness).capabilities
  const result: Capability[] = ['cancel']
  if (capabilities.midRunInput) result.push('guide')
  if (capabilities.pause) result.push('pause')
  if (capabilities.structuredEvents) result.push('evidence')
  return result
}

function isTerminal(state: RunState): boolean {
  return TERMINAL_STATES.includes(state)
}

export class RunManager {
  private readonly activeHandles = new Map<string, ActiveRun>()
  private readonly coordinators = new Map<AbortController, { harness: Harness; done: Promise<string> }>()
  private readonly logWriters = new Map<string, RunLogWriter>()
  private readonly stopRequests = new Map<string, StopRequest>()
  private readonly finalizers = new Map<string, Promise<RunView | null>>()
  private readonly starting = new Map<string, Promise<StartResult>>()
  private readonly activePipelines = new Set<Promise<unknown>>()
  private readonly activeFinalizations = new Map<string, Promise<void>>()
  private readonly lingeringFinalizationCallbacks = new Map<string, number>()
  private readonly finalizationTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly protocolLines = new Map<string, string[]>()
  private readonly stepTrackers = new Map<string, StepTracker>()
  private readonly answerDirs = new Map<string, string>()
  private readonly lastOutputWrites = new Map<string, number>()
  private queueSweepScheduled = false
  private shuttingDown = false
  private hooks: CollaborationHooks = {}

  setCollaborationHooks(hooks: CollaborationHooks): void {
    this.hooks = hooks
  }

  constructor(
    private readonly db: RelayDatabase,
    private readonly env: RuntimeEnvironment,
    private readonly config: ConfigService,
    private readonly events: EventBus,
    private readonly workspace: WorktreeManager,
    private readonly artifactService: ArtifactService,
    private readonly adapters: AdapterRegistry,
    private readonly probes: ProbeService,
    private readonly logger: ManagerLogger,
  ) {
    this.reader = new RunReader(
      db,
      config,
      events,
      workspace,
      artifactService,
      this.stopRequests,
      this.logWriters,
      env.authToken,
    )
  }

  private readonly reader: RunReader

  coordinatorRunning(harness: Harness): number {
    let count = 0
    for (const slot of this.coordinators.values()) if (slot.harness === harness) count++
    return count
  }

  private occupiedSlots(harness: Harness): number {
    const workers = this.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE harness = ? AND state = 'running'").get(harness)
    return Number(workers?.count) + this.coordinatorRunning(harness)
  }

  async runCoordinator(harness: Harness, invoke: (signal: AbortSignal) => Promise<string>): Promise<string | undefined> {
    if (this.shuttingDown) throw new Error('服务正在关闭，无法启动协调员。')
    const config = this.config.harness(harness)
    if (!config.enabled) throw new Error(`${harness} 已停用，无法启动协调员。`)
    if (this.occupiedSlots(harness) >= config.maxConcurrency) return undefined
    const owner = new AbortController()
    const done = Promise.resolve().then(() => invoke(owner.signal))
    this.coordinators.set(owner, { harness, done })
    try {
      this.syncHarnessQueues()
      this.events.emitTransient('coordinator.capacity', { harness, coordinatorRunning: this.coordinatorRunning(harness) })
      return await done
    } finally {
      this.coordinators.delete(owner)
      this.notifyCapacityReleased()
      this.events.emitTransient('coordinator.capacity', { harness, coordinatorRunning: this.coordinatorRunning(harness) })
    }
  }

  getRunView(runId: string, options: { eventLimit?: number; detail?: boolean } = {}): RunView {
    return this.reader.getRunView(runId, options)
  }

  listRuns(filters: {
    missionId?: string
    projectId?: string
    harness?: Harness
    state?: RunState
    q?: string
    sort?: string
    dir?: 'asc' | 'desc'
    limit?: number
    offset?: number
    eventLimit?: number
    detail?: boolean
  }): { items: RunView[]; total: number } {
    return this.reader.listRuns(filters)
  }

  getRunEvents(runId: string): RunEvent[] {
    return this.reader.getRunEvents(runId)
  }

  getRecentRunEvents(runId: string, limit: number): RunEvent[] {
    return this.reader.getRecentRunEvents(runId, limit)
  }

  getEventPage(runId: string, afterEventId: string | undefined, limit: number): { items: RunEvent[]; hasMore: boolean } {
    return this.reader.getEventPage(runId, afterEventId, limit)
  }

  async getLogs(runId: string, offset: number, limit: number): Promise<{ lines: string[]; nextOffset: number }> {
    return await this.reader.getLogs(runId, offset, limit)
  }

  async getDiff(runId: string): Promise<{
    filesTouched: number
    insertions: number
    deletions: number
    diffFiles: DiffFile[]
  }> {
    return await this.reader.getDiff(runId)
  }

  async createRun(input: {
    missionId: string
    projectId: string
    task: string
    taskEn?: string
    harness?: Harness
    agentId?: string
    branch?: string
    prompt: string
    threadId?: string
    turnIndex?: number
    turnKind?: TurnKind
    turnState?: TurnState
    triggerMessageId?: string
    parentRunId?: string
    stepId?: string
    worktree?: string
    baseCommit?: string
    reviewRequired?: boolean
    deferStart?: boolean
    skipProbe?: boolean
  }): Promise<{ run: RunView; lockAcquired: boolean }> {
    const mission = this.db
      .prepare('SELECT * FROM missions WHERE id = ?')
      .get(input.missionId) as unknown as MissionRowLite | undefined
    if (!mission) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '任务不存在。', 'Mission was not found.', {
        missionId: input.missionId,
      })
    }
    const project = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(input.projectId) as unknown as ProjectRowLite | undefined
    if (!project) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库不存在。', 'Project was not found.', {
        projectId: input.projectId,
      })
    }
    const missionProjects = parseJson<string[]>(mission.project_ids_json, [])
    if (!missionProjects.includes(project.id)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '目标仓库不在该任务的项目列表中。',
        'The target project is not part of this mission.',
        { missionId: mission.id, projectId: project.id },
      )
    }
    const allowed = parseJson<Harness[]>(project.allowed_harnesses_json, [])
    let agent: AgentRow | undefined
    if (input.agentId) {
      agent = this.db
        .prepare('SELECT * FROM custom_agents WHERE id = ?')
        .get(input.agentId) as unknown as AgentRow | undefined
      if (!agent) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
          agentId: input.agentId,
        })
      }
      if (Number(agent.enabled) !== 1) {
        throw new ApiError(409, 'AGENT_DISABLED', '该 Agent 档案已停用。', 'This agent profile is disabled.', {
          agentId: input.agentId,
        })
      }
    }
    const harness = input.harness ?? agent?.harness ?? allowed[0]
    if (!harness || !allowed.includes(harness)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `仓库未允许使用 ${harness ?? '未指定'}。`,
        `${harness ?? 'unspecified'} is not allowed for this repository.`,
        { projectId: project.id, harness: harness ?? null, allowedHarnesses: allowed },
      )
    }
    if (!input.skipProbe) await this.probes.ensureAvailable(harness)

    const config = this.config.get()
    const runId = makeId('RUN')
    const taskId = makeId('TSK')
    const branch = renderBranch({
      template: config.branchTemplate,
      requested: input.branch ?? (input.threadId ? undefined : input.branch),
      type: harness.toLowerCase(),
      mission: mission.code,
      project: project.code,
      task: taskId,
      runId,
    })
    const startedAt = nowIso()
    const capabilities = capabilitiesFor(this.config, harness)
    const allowedHarnesses = parseJson<Harness[]>(project.allowed_harnesses_json, [])
    const reviewer = reviewerFor(harness, allowedHarnesses)
    const initialEvidence = emptyEvidence()
    const initialResult = emptyResult(reviewer)
    const harnessConfig = this.config.harness(harness)
    const native = nativeDefaults(harness)
    const provider = agent?.provider || harnessConfig.provider || native.provider
    const model = agent?.model || harnessConfig.defaultModel || native.model
    const reasoningEffort =
      agent?.reasoning_effort || harnessConfig.reasoningEffort || native.reasoning
    const persona = agent?.system_prompt?.trim()
    const finalPrompt = persona
      ? `## Agent persona: ${agent?.name} (${agent?.role})\n${persona}\n\n## Task\n${input.prompt}`
      : input.prompt
    // The registry snapshot can be stale when a repository changed outside
    // RELAY. Branch every run from the repository's current HEAD so agents
    // never start from an old scaffold.
    let baseCommit = input.baseCommit ?? project.last_commit
    if (!input.baseCommit) {
      const live = await readProjectGitState(project.path)
      if (live?.commit) {
        baseCommit = live.commit
        this.db
          .prepare('UPDATE projects SET last_commit = ?, updated_at = ? WHERE id = ?')
          .run(live.commit, nowIso(), project.id)
      }
    }
    this.db.transaction(() => {
      assertAssignmentStarted(this.db, mission.id, input)
      if (takenOver(this.db, mission.id, input.projectId)) {
        throw new ApiError(409, 'PROJECT_TAKEN_OVER', '该项目已由操作者接管，等待交还协调员后再派发新回合。',
          'The project is under operator takeover; new turns are paused until handback.',
          { missionId: mission.id, projectId: input.projectId })
      }
      // Cancellation can arrive while the engine probe or Git inspection is in flight.
      if (this.db.prepare("SELECT 1 FROM missions WHERE id = ? AND (phase = 'canceled' OR status = 'canceled')").get(mission.id)) {
        throw new ApiError(409, 'INVALID_STATE_TRANSITION', '任务已取消，不能派发新回合。',
          'Cannot dispatch a turn for a canceled mission.', { missionId: mission.id })
      }
      this.db
        .prepare(
          `INSERT INTO runs(
            id, mission_id, project_id, task_id, task, task_en, prompt, harness,
            provider, model, reasoning_effort, state,
            phase, phase_en, branch, worktree, elapsed_seconds, started_at, started_at_en,
            base_commit, capabilities_json, current_activity, current_activity_en,
            last_event, last_event_en, evidence_json, result_json, attempt,
            agent_id, agent_name, agent_accent, agent_icon, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, '', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          mission.id,
          project.id,
          taskId,
          input.task,
          input.taskEn ?? input.task,
          finalPrompt,
          harness,
          provider,
          model,
          reasoningEffort,
          '排队中',
          'Queued',
          branch,
          startedAt,
          startedAt,
          baseCommit,
          JSON.stringify(capabilities),
          '等待调度。',
          'Waiting for scheduling.',
          'Run queued',
          'Run queued',
          JSON.stringify(initialEvidence),
          JSON.stringify(initialResult),
          agent?.id ?? null,
          agent?.name ?? null,
          agent?.accent ?? null,
          agent?.icon ?? null,
          startedAt,
          startedAt,
        )
      if (
        input.threadId ||
        input.worktree ||
        input.baseCommit ||
        input.turnState ||
        input.turnKind ||
        input.stepId ||
        input.reviewRequired !== undefined
      ) {
        this.db
          .prepare(
            `UPDATE runs SET thread_id = ?, turn_index = ?, turn_kind = ?, turn_state = ?,
             trigger_message_id = ?, parent_run_id = ?, step_id = ?, review_required = ?,
             worktree = ?, branch = ?, base_commit = ? WHERE id = ?`,
          )
          .run(
            input.threadId ?? null,
            input.turnIndex ?? null,
            input.turnKind ?? null,
            input.turnState ?? 'queued',
            input.triggerMessageId ?? null,
            input.parentRunId ?? null,
            input.stepId ?? null,
            input.reviewRequired ? 1 : 0,
            input.worktree ?? '',
            branch,
            baseCommit,
            runId,
          )
      }
      if (input.stepId && input.turnKind === 'work') {
        const bound = this.db.prepare(`UPDATE mission_steps SET state = 'running', progress = 10, run_id = ?, updated_at = ?
          WHERE id = ? AND mission_id = ? AND thread_id = ? AND project_id = ? AND state = 'ready'
            AND plan_id = (SELECT plan_id FROM missions WHERE id = ? AND phase = 'implementing')`)
          .run(runId, startedAt, input.stepId, mission.id, input.threadId ?? null, project.id, mission.id)
        if (!bound.changes) {
          throw new ApiError(409, 'INVALID_STATE_TRANSITION', '步骤已变化，未重复派发。', 'The step changed before dispatch.')
        }
      }
      this.db
        .prepare("UPDATE missions SET status = 'queued', updated_at = ? WHERE id = ?")
        .run(startedAt, mission.id)
    })

    const queuedEvent = this.events.appendRunEvent(runId, {
      kind: 'state',
      text: '运行已排队，等待调度。',
      textEn: 'Run queued for scheduling.',
    })
    this.updateRun(runId, {
      last_event: queuedEvent.text,
      last_event_en: queuedEvent.textEn,
    })
    this.events.emitTicker({
      code: runId,
      text: `${project.code} 已排队执行 ${harness}${agent ? ` · ${agent.name}` : ''}。`,
      textEn: `${project.code} queued a ${harness} run${agent ? ` · ${agent.name_en}` : ''}.`,
      runId,
      missionId: mission.id,
      projectId: project.id,
    })

    this.syncHarnessQueues()
    if (input.turnState === 'pending_dependency') {
      this.markQueued(runId, '等待上游依赖完成。', 'Waiting for upstream dependencies.')
    } else if (!input.deferStart) {
      // Dispatch returns a queued view; the next sweep reserves available slots.
      this.scheduleQueued()
    }
    return {
      run: this.getRunView(runId),
      lockAcquired: false,
    }
  }

  async tryStart(runId: string): Promise<StartResult> {
    if (this.shuttingDown) return { started: false, lockAcquired: false, reason: 'Server shutting down.' }
    // Reserve both the engine slot and the writer lock before any async work.
    // A slow worktree still counts against its engine but cannot stall other starts.
    const reservation = this.db.transaction(() => {
      const current = rawRun(this.db, runId)
      if (!current || current.state !== 'queued' || this.starting.has(runId)) return null
      const db = this.db
      const oneWriterPerRepo = this.config.get().oneWriterPerRepo
      const harnessConfig = this.config.harness(current.harness)
      const occupied = () => this.occupiedSlots(current.harness)
      const blocker = dispatchBlocker({
        id: current.id, projectId: current.project_id, harness: current.harness,
        turnState: current.turn_state, turnKind: current.turn_kind, oneWriterPerRepo,
        enabled: harnessConfig.enabled, maxConcurrency: harnessConfig.maxConcurrency,
        get canceled() {
          return !!db.prepare("SELECT 1 FROM missions WHERE id = ? AND (phase = 'canceled' OR status = 'canceled')").get(current.mission_id)
        },
        get holdId() { return getDispatchHold(db, current.mission_id)?.id },
        get takeover() { return takenOver(db, current.mission_id, current.project_id) },
        get assignmentBlocked() {
          return assignmentBlocked(db, current.mission_id, {
            runId: current.id, turnKind: current.turn_kind, projectId: current.project_id,
            stepId: current.step_id, agentId: current.agent_id,
          })
        },
        get running() { return occupied() },
        get holderRunId() {
          return db.prepare('SELECT writer_lock FROM projects WHERE id = ?').get(current.project_id)?.writer_lock as string | null
        },
        get holderBlocked() {
          return !!db.prepare(`SELECT 1 FROM projects JOIN runs ON runs.id = projects.writer_lock
            WHERE projects.id = ? AND runs.state = 'blocked'`).get(current.project_id)
        },
      }, nowIso())
      if (blocker) return blocker
      const lightweight = current.turn_kind === 'answer'
      if (!lightweight && !this.acquireWriterLock(current, oneWriterPerRepo)) {
        return { ok: false as const, message: '等待仓库写锁释放。', reason: 'Repository writer lock is held.' }
      }
      const startedAt = nowIso()
      this.updateRun(runId, {
        state: 'running',
        phase: lightweight ? '快速问答中' : '准备隔离工作区',
        phase_en: lightweight ? 'Answering' : 'Preparing isolated worktree',
        started_at: startedAt,
        started_at_en: startedAt,
        ended_at: null,
        elapsed_seconds: 0,
        pid: null,
        current_activity: lightweight ? '只回答消息，不读取仓库。' : '创建 Git Worktree。',
        current_activity_en: lightweight
          ? 'Answering the message without reading the repository.'
          : 'Creating a Git worktree.',
        blocked_reason: null,
        blocked_reason_en: null,
        updated_at: startedAt,
      })
      return { ok: true as const, row: current }
    })
    if (!reservation) return { started: false, lockAcquired: false, reason: 'Run is not queued.' }
    if (!reservation.ok) {
      this.markQueued(runId, reservation.message, reservation.reason)
      return { started: false, lockAcquired: false, reason: reservation.reason }
    }
    // Publish the in-flight start before callbacks can ask to cancel it.
    const start = Promise.resolve().then(() => this.launchReserved(reservation.row))
    this.starting.set(runId, start)
    try {
      return await start
    } finally {
      this.starting.delete(runId)
    }
  }

  private async launchReserved(row: RunRow): Promise<StartResult> {
    const runId = row.id
    const lightweight = row.turn_kind === 'answer'
    const lockAcquired = !lightweight
    const stopping = () => this.shuttingDown || this.stopRequests.has(runId)
    const stopped = { started: false, lockAcquired, reason: 'Run stopped during startup.' }
    try {
      if (stopping()) return stopped
      this.recalculateMissionStatus(row.mission_id)
      this.emitRunUpdated(runId)
      this.events.emitTicker({
        code: runId,
        text: lightweight
          ? `${row.harness} 开始快速问答。`
          : `${row.harness} 已取得仓库写锁。`,
        textEn: lightweight
          ? `${row.harness} started a quick answer turn.`
          : `${row.harness} acquired the repository writer lock.`,
        runId,
        missionId: row.mission_id,
        projectId: row.project_id,
      })

      this.startLogWriter(row)
      let worktree = row.worktree
      let answerDir = ''
      if (lightweight) {
        answerDir = fs.mkdtempSync(path.join(this.env.tempDir, `relay-answer-${runId}-`))
        this.answerDirs.set(runId, answerDir)
      } else if (!worktree || !fs.existsSync(path.join(worktree, '.git'))) {
        const project = projectRow(this.db, row.project_id)
        const created = await this.workspace.createOrReuseWorktree({
          runId,
          projectId: row.project_id,
          projectCode: project.code,
          projectPath: project.path,
          projectWriterRoot: project.worktree_root,
          branch: row.branch,
          baseCommit: row.base_commit,
        })
        worktree = created.worktree
        this.updateRun(runId, {
          worktree,
          phase: '执行中',
          phase_en: 'Executing',
          current_activity: 'Worktree 已就绪，启动 CLI。',
          current_activity_en: 'Worktree ready; starting the CLI.',
        })
        this.recordSystemEvent(runId, {
          kind: 'signal',
          text: '隔离 Worktree 已创建并通过路径校验。',
          textEn: 'The isolated worktree was created and path-validated.',
          detail: worktree,
        })
      }
      if (stopping()) return stopped
      const cwd = lightweight ? answerDir : worktree
      const current = rawRun(this.db, runId)!
      let prompt = current.prompt
      if (!lightweight) {
        await this.workspace.ensureRelayExcluded(worktree)
        if (current.thread_id) {
          const head = await this.workspace.headCommit(worktree)
          if (stopping()) return stopped
          if (head) this.updateRun(runId, { base_commit: head })
          this.db
            .prepare(
              `UPDATE mission_threads SET worktree = ?, branch = ?, state = 'active', updated_at = ? WHERE id = ?`,
            )
            .run(worktree, current.branch, nowIso(), current.thread_id)
          this.setTurnState(runId, 'running')
          if (this.hooks.onPrepareTurn) {
            const prepared = await this.hooks.onPrepareTurn({ run: current, worktree })
            if (prepared && prepared.prompt) prompt = prepared.prompt
          }
        }
      } else if (current.thread_id) {
        this.setTurnState(runId, 'running')
      }
      // Cancel/approval may have arrived during Git or the prepare hook. The
      // stopper waits for this start to settle before it can free either slot.
      if (stopping() || rawRun(this.db, runId)?.state !== 'running') return stopped
      // Keep the exact prompt handed to the engine in the worktree so the run
      // drawer can inspect it, including collaboration context added above.
      const relayDir = path.join(cwd, '.relay')
      fs.mkdirSync(relayDir, { recursive: true })
      fs.writeFileSync(path.join(relayDir, 'prompt.md'), prompt, {
        mode: 0o600,
        flag: 'w',
      })
      if (prompt !== current.prompt) {
        this.updateRun(runId, { prompt })
      }
      const adapterConfig = this.config.harness(current.harness)
      const command = resolveHarnessCommand(
        this.env.commandOverrides[current.harness] ?? adapterConfig.endpoint,
      )
      const adapter = this.adapters.get(current.harness)
      const output = new PublicOutputCapture(
        current.harness,
        (part, body, state, group) => appendPublicOutput(this.db, runId, current.attempt, part, body, state, group),
        this.env.authToken,
        error => this.logger.warn({ err: error, runId }, 'Unable to persist pending public reply'),
      )
      this.stepTrackers.set(runId, new StepTracker())
      this.lastOutputWrites.delete(runId)
      const handle = await adapter.startRun({
        runId,
        attempt: current.attempt,
        cwd,
        prompt,
        command,
        config: adapterConfig,
        provider: current.provider || adapterConfig.provider,
        model: current.model || adapterConfig.defaultModel,
        reasoningEffort: current.reasoning_effort || adapterConfig.reasoningEffort,
        ...(current.session_id ? { sessionId: current.session_id } : {}),
        maxLineBytes: this.env.maxProtocolLineBytes,
        tempDir: this.env.tempDir,
        onProtocolRecord: record => output.accept(record),
        onEvent: (event) => this.handleNormalizedEvent(runId, event),
        onSessionId: (sessionId) => {
          this.updateRun(runId, { session_id: sessionId })
        },
        onLog: (stream, line) => this.handleLogLine(runId, stream, line),
        onProcessSpawned: (pid) => {
          this.updateRun(runId, { pid })
        },
      })
      const pipeline = handle.completion
        .then((completion) => {
          output.finish(completion.outcome === 'success')
          return this.ensureFinalized(runId, completion)
        })
        .catch((error) => {
          this.logger.error({ err: error, runId }, 'Harness pipeline failed')
          return this.ensureFinalized(runId, {
            exitCode: null,
            signal: null,
            outcome: 'failure',
            reason: error instanceof Error ? error.message : String(error),
            protocolFinal: false,
          })
        })
      this.activeHandles.set(runId, { handle, pipeline })
      this.trackPipeline(pipeline)
      if (handle.sessionId) this.updateRun(runId, { session_id: handle.sessionId })
      this.recordSystemEvent(runId, {
        kind: 'tool',
        text: `${current.harness} CLI 已启动。`,
        textEn: `${current.harness} CLI started.`,
        tool: current.harness,
        ...(handle.pid ? { detail: `PID ${handle.pid}` } : {}),
      })
      return { started: true, lockAcquired, reason: 'Run started.' }
    } catch (error) {
      const reason = redactRuntimeText(
        error instanceof Error ? error.message : String(error),
        this.env.authToken,
      )
      this.logger.error({ err: error, runId }, 'Unable to start run')
      const active = this.activeHandles.get(runId)
      if (active) {
        await active.handle.cancel()
        await active.pipeline
      } else {
        await this.ensureFinalized(runId, {
          exitCode: null,
          signal: null,
          outcome: 'failure',
          reason: `启动失败：${reason}`,
          protocolFinal: false,
        })
      }
      return { started: false, lockAcquired, reason }
    }
  }

  private async stopRunning(runId: string, request: StopRequest): Promise<void> {
    this.stopRequests.set(runId, request)
    const start = this.starting.get(runId)
    if (start) await start
    const finishing = this.finalizers.get(runId)
    if (finishing) {
      await finishing
      return
    }
    const active = this.activeHandles.get(runId)
    if (active) {
      await active.handle.cancel()
      await active.pipeline
    } else if (rawRun(this.db, runId)?.state === 'running') {
      // Preparation stopped before there was a child process to reap.
      await this.ensureFinalized(runId)
    }
  }

  async cancelRun(
    runId: string,
    reason: string,
  ): Promise<{ run: RunView; event: RunEvent; releasedProjectId?: string }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const hadLock = projectRow(this.db, row.project_id).writer_lock === runId
    if (hadLock) assertNoPendingUnlock(this.db, row.mission_id, runId)
    if (isTerminal(row.state)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `运行处于 ${row.state}，不能取消。`,
        `A run in ${row.state} state cannot be canceled.`,
        { runId, state: row.state },
      )
    }
    if (!CANCELABLE_STATES.includes(row.state)) {
      throw new ApiError(422, 'INVALID_STATE_TRANSITION', '当前状态不能取消。', 'The current state cannot be canceled.', {
        runId,
        state: row.state,
      })
    }

    if (row.state === 'running') {
      await this.stopRunning(runId, { state: 'canceled', reason, holdLock: false })
    } else {
      await this.transitionNonRunningToCanceled(runId, reason)
    }
    let view = this.getRunView(runId)
    if (view.state === 'waiting') {
      await this.transitionNonRunningToCanceled(runId, reason)
      view = this.getRunView(runId)
    }
    const events = this.getRunEvents(runId)
    const event = events.at(-1) ?? this.events.appendRunEvent(runId, {
      kind: 'signal',
      text: `运行已取消：${reason}`,
      textEn: `Run canceled: ${reason}`,
    })
    const project = projectRow(this.db, row.project_id)
    const released = hadLock && project.writer_lock !== runId ? project.id : undefined
    return {
      run: { ...view, cancelRequested: true },
      event,
      ...(released ? { releasedProjectId: released } : {}),
    }
  }

  async suspendForApproval(runId: string, reason: string): Promise<RunView> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (isTerminal(row.state)) return this.getRunView(runId)
    if (row.state === 'running') {
      const holdLock = projectRow(this.db, row.project_id).writer_lock === runId
      await this.stopRunning(runId, { state: 'blocked', reason, holdLock })
    } else {
      this.updateRun(runId, {
        state: 'blocked',
        blocked_reason: reason,
        blocked_reason_en: reason,
        current_activity: reason,
        current_activity_en: reason,
        phase: '等待审批',
        phase_en: 'Waiting for approval',
        ended_at: nowIso(),
      })
      this.recordSystemEvent(runId, { kind: 'approval', text: reason, textEn: reason })
      this.recalculateMissionStatus(row.mission_id)
      this.syncHarnessQueues()
    }
    return this.getRunView(runId)
  }

  async retryRun(
    runId: string,
    preserveHistory: boolean,
  ): Promise<{ run: RunView; event: RunEvent }> {
    // Retries reuse the same run ID. Finish the previous attempt's hooks before
    // a new child can complete into its still-registered finalizer.
    const finishing = this.finalizers.get(runId)
    if (finishing) await (this.starting.get(runId) ?? finishing)
    // Unlike the adapter finalizer above, collaboration finalization is
    // persisted per attempt and may outlive the bounded hook timeout. A retry
    // must not advance the shared run row while an older hook can still issue
    // writes by run ID; doing so would let stale handoffs/messages contaminate
    // the new attempt. The operator can retry the run after this hook settles,
    // or restart the service to abandon an uncooperative in-memory callback.
    const activeAttempt = this.activeFinalizationAttempt(runId)
    if (activeAttempt !== undefined) {
      const finalization = Number.isFinite(activeAttempt)
        ? this.finalizationJob(runId, activeAttempt)
        : undefined
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '结果归档仍在进行，暂不能开始新的执行尝试。',
        'Result finalization is still running; start a new attempt after it settles.',
        {
          runId,
          ...(Number.isFinite(activeAttempt) ? { attempt: activeAttempt } : {}),
          ...(finalization ? { finalization: this.finalizationView(finalization) } : {}),
        },
      )
    }
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (!['blocked', 'failed', 'canceled'].includes(row.state)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '仅 blocked/failed/canceled 运行可以重试。',
        'Only blocked, failed, or canceled runs can be retried.',
        { runId, state: row.state },
      )
    }
    assertAssignmentStarted(this.db, row.mission_id, {
      projectId: row.project_id, turnKind: row.turn_kind, runId, stepId: row.step_id, agentId: row.agent_id,
    })
    const project = projectRow(this.db, row.project_id)
    if (project.writer_lock && (project.writer_lock !== runId || row.state === 'blocked')) {
      throw new ApiError(
        409,
        'WRITER_LOCK_CONFLICT',
        '仓库写锁仍被占用，请等待运行结束或解锁审批。',
        'The repository writer lock is held by a run or pending unlock approval.',
        { projectId: project.id, writerLock: project.writer_lock },
      )
    }
    if (project.writer_lock === runId) this.releaseWriterLock(runId, project.id, 'retry')
    const startedAt = nowIso()
    this.db.transaction(() => {
      if (!preserveHistory) {
        this.db.prepare('DELETE FROM run_events WHERE run_id = ?').run(runId)
      }
      this.db
        .prepare('DELETE FROM run_steps WHERE run_id = ?')
        .run(runId)
      this.stepTrackers.delete(runId)
      this.lastOutputWrites.delete(runId)
      this.db
        .prepare(
          `UPDATE runs SET state = 'queued', phase = '等待重试调度', phase_en = 'Waiting to retry',
           elapsed_seconds = 0, started_at = ?, started_at_en = ?, ended_at = NULL, pid = NULL,
           blocked_reason = NULL, blocked_reason_en = NULL, current_activity = '重试运行已排队。',
           current_activity_en = 'Retry queued.', attempt = attempt + 1, accepted_note = NULL,
           turn_state = CASE WHEN thread_id IS NULL THEN turn_state ELSE 'queued' END,
           result_json = ?, evidence_json = ?, log_path = NULL, checkpoint_commit = NULL,
           handoff_artifact_id = NULL, outbox_json = NULL, review_required = 0,
           last_output_at = NULL, last_output = NULL, engine_result = NULL, coordinator_json = NULL,
           updated_at = ? WHERE id = ?`,
        )
        .run(
          startedAt,
          startedAt,
          JSON.stringify(emptyResult(reviewerFor(row.harness, parseJson<Harness[]>(project.allowed_harnesses_json, [])))),
          JSON.stringify(emptyEvidence()),
          startedAt,
          runId,
        )
    })
    this.stopRequests.delete(runId)
    const event = this.events.appendRunEvent(runId, {
      kind: 'signal',
      text: `运行进入第 ${row.attempt + 1} 次尝试。`,
      textEn: `Run entered attempt ${row.attempt + 1}.`,
    })
    this.updateRun(runId, { last_event: event.text, last_event_en: event.textEn })
    this.recalculateMissionStatus(row.mission_id)
    this.events.emitTicker({
      code: runId,
      text: `${runId} 已重新排队。`,
      textEn: `${runId} was queued for retry.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    this.syncHarnessQueues()
    await this.tryStart(runId)
    return { run: this.getRunView(runId), event }
  }

  async retryRunFinalization(runId: string): Promise<{ run: RunView }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Run does not exist.', 'Run was not found.', { runId })
    if (!isTerminal(row.state) && row.state !== 'waiting' && row.state !== 'blocked') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        'Run has not finished; finalization cannot be retried yet.',
        'Finalization can only be retried after the run has finished.',
        { runId, state: row.state },
      )
    }
    const existingJob = this.finalizationJob(runId, row.attempt)
    if (row.state === 'blocked' && !existingJob) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该回合正在等待人工处理，不能重试结果归档。',
        'This blocked turn is awaiting a human decision, not a failed finalization.',
        { runId, state: row.state },
      )
    }
    if (this.shuttingDown) {
      throw new ApiError(409, 'SERVICE_SHUTTING_DOWN', 'Service is shutting down.', 'The service is shutting down.')
    }
    if (existingJob?.state === 'completed') {
      return { run: this.getRunView(runId) }
    }
    this.db.transaction(() => this.ensureFinalizationJob(runId, row.attempt))
    await this.executeRunFinalization(runId, row.attempt, { force: true })
    return { run: this.getRunView(runId) }
  }

  async reassignRun(
    runId: string,
    harness: Harness,
    generateCapsule: boolean,
  ): Promise<{ run: RunView; event: RunEvent; capsuleArtifact?: ArtifactItem }> {
    const finishing = this.finalizers.get(runId)
    if (finishing) await (this.starting.get(runId) ?? finishing)
    const activeAttempt = this.activeFinalizationAttempt(runId)
    if (activeAttempt !== undefined) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '结果归档仍在进行，暂不能切换执行引擎。',
        'Result finalization is still running; reassign the harness after it settles.',
        { runId, attempt: activeAttempt },
      )
    }
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (!['queued', 'waiting', 'blocked', 'failed', 'canceled'].includes(row.state)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前状态不允许切换执行引擎。',
        'The current state does not allow harness reassignment.',
        { runId, state: row.state },
      )
    }
    if (row.harness === harness) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '目标 Harness 与当前 Harness 相同。',
        'The target harness is already assigned.',
        { runId, harness },
      )
    }
    const project = projectRow(this.db, row.project_id)
    const allowed = parseJson<Harness[]>(project.allowed_harnesses_json, [])
    if (!allowed.includes(harness)) {
      throw new ApiError(
        409,
        'HARNESS_NOT_ALLOWED',
        `目标 Harness ${harness} 不在仓库允许列表内。`,
        `Target harness ${harness} is not in the project allow-list.`,
        { harness, allowedHarnesses: allowed },
      )
    }
    if (row.state === 'blocked' && project.writer_lock === runId) {
      throw new ApiError(
        409,
        'WRITER_LOCK_CONFLICT',
        '该运行仍持有写锁，需先完成解锁审批。',
        'The run still holds the writer lock; resolve the unlock approval first.',
        { projectId: project.id, runId },
      )
    }
    await this.probes.ensureAvailable(harness)
    // A queued run can start or be canceled while the target CLI is probed.
    // Never move the new state (or a later attempt) back into the queue.
    const latest = rawRun(this.db, runId)
    if (!latest || latest.state !== row.state || latest.attempt !== row.attempt || latest.harness !== row.harness) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '探测引擎期间运行状态已变化，请刷新后重试。',
        'Run changed during the harness probe; refresh before reassigning.', { runId })
    }
    assertAssignmentStarted(this.db, row.mission_id, {
      projectId: row.project_id, turnKind: row.turn_kind, runId, stepId: row.step_id, agentId: row.agent_id,
    })
    let capsule: ArtifactView | undefined
    if (generateCapsule) {
      capsule = this.createCapsuleWork(runId, `切换到 ${harness}`)
    }
    const caps = capabilitiesFor(this.config, harness)
    const targetConfig = this.config.harness(harness)
    const native = nativeDefaults(harness)
    const replacesAttempt = row.state !== 'queued'
    if (replacesAttempt) {
      this.db.prepare('DELETE FROM run_steps WHERE run_id = ?').run(runId)
      this.stepTrackers.delete(runId)
      this.lastOutputWrites.delete(runId)
    }
    this.updateRun(runId, {
      ...(replacesAttempt ? {
        attempt: row.attempt + 1,
        accepted_note: null,
        ...(row.thread_id ? { turn_state: 'queued' } : {}),
        result_json: JSON.stringify(emptyResult(reviewerFor(harness, allowed))),
        evidence_json: JSON.stringify(emptyEvidence()),
        log_path: null,
        checkpoint_commit: null,
        handoff_artifact_id: null,
        outbox_json: null,
        coordinator_json: null,
        review_required: 0,
      } : {}),
      harness,
      provider: targetConfig.provider || native.provider,
      model: targetConfig.defaultModel || native.model,
      reasoning_effort: targetConfig.reasoningEffort || native.reasoning,
      capabilities_json: JSON.stringify(caps),
      session_id: null,
      engine_result: null,
      last_output_at: null,
      last_output: null,
      state: 'queued',
      phase: '等待切换后的调度',
      phase_en: 'Waiting after harness reassignment',
      current_activity: `执行引擎已切换为 ${harness}。`,
      current_activity_en: `Harness reassigned to ${harness}.`,
      blocked_reason: null,
      blocked_reason_en: null,
      ended_at: null,
      pid: null,
      elapsed_seconds: 0,
      started_at: nowIso(),
    })
    const event = this.events.appendRunEvent(runId, {
      kind: 'state',
      text: `执行引擎切换为 ${harness}，旧会话已清除。`,
      textEn: `Harness reassigned to ${harness}; the previous session was cleared.`,
    })
    this.updateRun(runId, { last_event: event.text, last_event_en: event.textEn })
    this.recalculateMissionStatus(row.mission_id)
    this.events.emitTicker({
      code: runId,
      text: `${runId} 已切换到 ${harness}。`,
      textEn: `${runId} reassigned to ${harness}.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    this.syncHarnessQueues()
    await this.tryStart(runId)
    return {
      run: this.getRunView(runId),
      event,
      ...(capsule ? { capsuleArtifact: capsule } : {}),
    }
  }

  async acceptEvidence(
    runId: string,
    note: string,
  ): Promise<{ run: RunView; event: RunEvent }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (row.state !== 'waiting') {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '仅 waiting 状态运行可以人工验收。',
        'Only a waiting run can be accepted.',
        { runId, state: row.state },
      )
    }
    if (row.thread_id) {
      await this.waitForFinalization(row.id, row.attempt, 1_000)
      const latest = rawRun(this.db, runId)
      if (!latest || latest.attempt !== row.attempt || latest.state !== 'waiting') {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '回合状态在归档期间发生变化，请刷新后重试。',
          'The run changed while finalization was settling; refresh before accepting it.',
          { runId },
        )
      }
      const finalization = this.finalizationJob(runId, row.attempt)
      if (finalization && finalization.state !== 'completed') {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '协作结果尚未归档完成，请稍后验收。',
          'Collaboration finalization is not complete; accept the evidence after it settles.',
          { runId, finalization: this.finalizationView(finalization) },
        )
      }
    }
    const capabilities = parseJson<Capability[]>(row.capabilities_json, [])
    if (!capabilities.includes('evidence')) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '当前 Harness 未提供结构化证据能力。',
        'The current harness does not expose structured evidence.',
        { runId, harness: row.harness },
      )
    }
    if (row.thread_id && Number(row.review_required ?? 0) !== 1) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '该协作回合没有待人工验收的义务。',
        'This collaboration turn has no pending human review obligation.',
        { runId, threadId: row.thread_id, reviewRequired: false },
      )
    }
    const openQuestions = row.thread_id
      ? Number(
          (
            this.db
              .prepare(
                "SELECT COUNT(*) AS count FROM mission_messages WHERE thread_id = ? AND type = 'question' AND state = 'pending'",
              )
              .get(row.thread_id) as { count: number }
          ).count,
        )
      : 0
    const evidence = parseJson<RunEvidence>(row.evidence_json, emptyEvidence())
    const handoffRow = this.db
      .prepare("SELECT 1 AS present FROM artifacts WHERE run_id = ? AND kind = 'handoff' LIMIT 1")
      .get(runId) as { present: number } | undefined
    const hasHandoff = Boolean(handoffRow)
    if (evidence.testsFailed !== 0) {
      throw new ApiError(
        422,
        'EVIDENCE_NOT_READY',
        '测试存在失败项，不能验收。',
        'Failing tests prevent evidence acceptance.',
        {
          testsPassed: evidence.testsPassed,
          testsFailed: evidence.testsFailed,
          testsSkipped: evidence.testsSkipped,
        },
      )
    }
    if (
      evidence.testsPassed <= 0 &&
      !hasHandoff
    ) {
      throw new ApiError(
        422,
        'EVIDENCE_NOT_READY',
        '没有可解释的全通过测试证据或 handoff，不能验收。',
        'There is no explainable passing test evidence or handoff to accept.',
        {
          testsPassed: evidence.testsPassed,
          testsFailed: evidence.testsFailed,
          testsSkipped: evidence.testsSkipped,
          hasHandoff,
        },
      )
    }
    if (this.hooks.onBeforeAccept) {
      await this.hooks.onBeforeAccept(this.getRunView(runId))
    }
    const result = parseJson<RunResult>(row.result_json, emptyResult(row.harness))
    result.acceptanceChecks = result.acceptanceChecks.map((check) =>
      check.id === 'human'
        ? {
            ...check,
            state: 'passed',
            note: note || '人工已确认测试与 Diff 证据。',
            noteEn: note || 'Human accepted the test and diff evidence.',
          }
        : check,
    )
    const endedAt = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET state = 'passed', phase = '验收通过', phase_en = 'Accepted',
           accepted_note = ?, result_json = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?,
           elapsed_seconds = CASE WHEN elapsed_seconds > 0 THEN elapsed_seconds ELSE CAST((julianday(?) - julianday(started_at)) * 86400 AS INTEGER) END
           WHERE id = ?`,
        )
        .run(note || null, JSON.stringify(result), endedAt, endedAt, endedAt, runId)
    })
    this.releaseWriterLock(runId, row.project_id, 'evidence accepted')
    const event = this.events.appendRunEvent(runId, {
      kind: 'state',
      text: note ? `人工验收通过：${note}` : '人工验收通过，运行已关闭。',
      textEn: note ? `Evidence accepted: ${note}` : 'Evidence accepted; run closed.',
    })
    this.updateRun(runId, {
      last_event: event.text,
      last_event_en: event.textEn,
      current_activity: '人工验收通过。',
      current_activity_en: 'Human evidence accepted.',
    })
    if (row.thread_id) {
      this.setTurnState(runId, openQuestions > 0 ? 'waiting_reply' : 'completed')
    }
    if (this.hooks.onRunAccepted) {
      try {
        await this.hooks.onRunAccepted(this.getRunView(runId), note)
      } catch (error) {
        this.logger.error({ err: error, runId }, 'Collaboration accept hook failed')
      }
    }
    this.recalculateMissionStatus(row.mission_id)
    this.emitRunUpdated(runId, { state: 'passed', acceptedNote: note || undefined })
    this.events.emitTicker({
      code: runId,
      text: `${runId} 人工验收通过。`,
      textEn: `${runId} passed human evidence acceptance.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    this.scheduleQueued()
    return { run: this.getRunView(runId), event }
  }

  setTurnState(runId: string, turnState: TurnState): void {
    const row = rawRun(this.db, runId)
    if (!row) return
    if (row.turn_state === turnState) return
    this.updateRun(runId, { turn_state: turnState })
    this.hooks.onTurnStateChanged?.(runId, turnState)
    this.emitRunUpdated(runId)
  }

  markReviewRequired(runId: string): void {
    const row = rawRun(this.db, runId)
    if (!row || Number(row.review_required ?? 0) === 1) return
    this.updateRun(runId, { review_required: 1 })
    this.emitRunUpdated(runId, { reviewRequired: true })
  }

  resumeDependentTurn(runId: string): boolean {
    const row = rawRun(this.db, runId)
    if (!row || row.state !== 'queued' || row.turn_state !== 'pending_dependency') return false
    this.updateRun(runId, { turn_state: 'queued' })
    this.emitRunUpdated(runId)
    this.scheduleQueued()
    return true
  }

  async completeRun(runId: string, reason: string, expectedAttempt?: number): Promise<RunView> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (expectedAttempt !== undefined && Number(row.attempt) !== expectedAttempt) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该回合已进入新的尝试，旧回合结果不会覆盖当前结果。',
        'This run has moved to a newer attempt; the older result cannot overwrite it.',
        { runId, expectedAttempt, actualAttempt: row.attempt },
      )
    }
    if (isTerminal(row.state) && row.state !== 'waiting') {
      if (!this.finalizationJob(runId, row.attempt)) {
        this.db.transaction(() => this.ensureFinalizationJob(runId, row.attempt))
        this.runFinalizationHook(runId, row.attempt)
      }
      return this.getRunView(runId)
    }
    const completedAt = nowIso()
    const elapsed = Math.max(
      Number(row.elapsed_seconds),
      Math.max(0, Math.floor((Date.now() - Date.parse(row.started_at)) / 1000)),
    )
    this.db.transaction(() => {
      this.updateRun(runId, {
        state: 'completed',
        turn_state: 'completed',
        phase: '已完成',
        phase_en: 'Completed',
        elapsed_seconds: elapsed,
        ended_at: completedAt,
        blocked_reason: null,
        blocked_reason_en: null,
        current_activity: reason,
        current_activity_en: reason,
      })
      this.ensureFinalizationJob(runId, row.attempt)
    })
    this.releaseWriterLock(runId, row.project_id, 'turn completed')
    const event = this.events.appendRunEvent(runId, {
      kind: 'state',
      text: '回合已完成，无需人工验收。',
      textEn: 'Turn completed without human acceptance.',
    })
    this.updateRun(runId, { last_event: event.text, last_event_en: event.textEn })
    this.emitRunUpdated(runId, { state: 'completed' })
    this.recalculateMissionStatus(row.mission_id)
    this.syncHarnessQueues()
    this.scheduleQueued()
    // Programmatic coordination paths also close turns without an adapter
    // completion. Keep them in the same durable finalization ledger. Avoid
    // recursively invoking the hook when this method is called from an active
    // collaboration finalization job.
    const finalizationKey = this.finalizationKey(runId, row.attempt)
    if (!this.activeFinalizations.has(finalizationKey)) {
      this.runFinalizationHook(runId, row.attempt)
    }
    return this.getRunView(runId)
  }

  async markTurnEscalated(runId: string, reason: string): Promise<RunView> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const now = nowIso()
    this.updateRun(runId, {
      state: 'blocked',
      turn_state: 'escalated',
      phase: '等待人工裁决',
      phase_en: 'Waiting for human decision',
      blocked_reason: reason,
      blocked_reason_en: reason,
      ended_at: row.ended_at ?? now,
      current_activity: '协作问题已升级给人工。',
      current_activity_en: 'The collaboration escalation needs a human decision.',
    })
    this.releaseWriterLock(runId, row.project_id, 'turn escalated')
    this.events.appendRunEvent(runId, {
      kind: 'approval',
      text: `已升级人工裁决：${reason}`,
      textEn: `Escalated for a human decision: ${reason}`,
    })
    this.emitRunUpdated(runId, { state: 'blocked', blockedReason: reason })
    this.recalculateMissionStatus(row.mission_id)
    this.scheduleQueued()
    return this.getRunView(runId)
  }

  updateCrossReview(
    runId: string,
    input: {
      reviewer: Harness
      state: CrossReviewState
      note: string
      noteEn?: string
    },
  ): RunView {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const result = parseJson<RunResult>(row.result_json, emptyResult(row.harness))
    result.crossReview = {
      reviewer: input.reviewer,
      state: input.state,
      note: input.note,
      noteEn: input.noteEn ?? input.note,
      updatedAt: nowIso(),
    }
    this.updateRun(runId, { result_json: JSON.stringify(result) })
    this.emitRunUpdated(runId, { crossReview: result.crossReview })
    return this.getRunView(runId)
  }

  holdForApproval(
    runId: string,
    reason: string,
    trigger: string,
  ): RunView {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (isTerminal(row.state)) return this.getRunView(runId)
    this.updateRun(runId, {
      state: 'blocked',
      turn_state: row.turn_state ?? 'review',
      phase: '等待审批',
      phase_en: 'Waiting for approval',
      blocked_reason: reason,
      blocked_reason_en: reason,
      current_activity: `审批拦截：${trigger}`,
      current_activity_en: `Approval gate: ${trigger}`,
    })
    this.releaseWriterLock(runId, row.project_id, 'approval gate')
    this.events.appendRunEvent(runId, {
      kind: 'approval',
      text: `运行已挂起等待审批：${reason}`,
      textEn: `Run held for approval: ${reason}`,
    })
    this.emitRunUpdated(runId, { state: 'blocked', blockedReason: reason })
    this.recalculateMissionStatus(row.mission_id)
    return this.getRunView(runId)
  }

  releaseApprovalHold(runId: string, note: string): RunView {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (row.state !== 'blocked' || row.turn_state === 'escalated') return this.getRunView(runId)
    const now = nowIso()
    this.updateRun(runId, {
      state: 'waiting',
      turn_state: 'review',
      phase: '等待验收',
      phase_en: 'Waiting for acceptance',
      blocked_reason: null,
      blocked_reason_en: null,
      current_activity: note || '审批已放行，等待人工验收。',
      current_activity_en: note || 'Approval granted; waiting for human acceptance.',
    })
    if (row.thread_id) {
      this.db
        .prepare("UPDATE mission_threads SET state = 'review', updated_at = ? WHERE id = ?")
        .run(now, row.thread_id)
    }
    this.events.appendRunEvent(runId, {
      kind: 'approval',
      text: note || '审批已批准，运行恢复等待验收。',
      textEn: note || 'Approval granted; run returned to acceptance.',
    })
    this.emitRunUpdated(runId, { state: 'waiting', blockedReason: undefined })
    this.recalculateMissionStatus(row.mission_id)
    return this.getRunView(runId)
  }

  rejectApprovalHold(runId: string, note: string): RunView {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    this.updateRun(runId, {
      state: 'canceled',
      turn_state: 'canceled',
      phase: '审批驳回',
      phase_en: 'Approval rejected',
      blocked_reason: note,
      blocked_reason_en: note,
      current_activity: note,
      current_activity_en: note,
      ended_at: row.ended_at ?? nowIso(),
    })
    if (row.thread_id) {
      this.db
        .prepare("UPDATE mission_threads SET state = 'canceled', updated_at = ? WHERE id = ?")
        .run(nowIso(), row.thread_id)
    }
    this.events.appendRunEvent(runId, {
      kind: 'approval',
      text: `审批驳回：${note}`,
      textEn: `Approval rejected: ${note}`,
    })
    this.db.transaction(() => this.ensureFinalizationJob(runId, row.attempt))
    this.runFinalizationHook(runId, row.attempt)
    this.emitRunUpdated(runId, { state: 'canceled', blockedReason: note })
    this.recalculateMissionStatus(row.mission_id)
    return this.getRunView(runId)
  }

  async requireCapability(
    runId: string,
    action: 'guide' | 'pause' | 'resume',
  ): Promise<{ row: RunRow; event: RunEvent }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    if (isTerminal(row.state)) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '终态运行不接受控制操作。',
        'Terminal runs do not accept control actions.',
        { runId, state: row.state },
      )
    }
    // The current CLI adapters have no in-run control channel. Keep the API
    // honest instead of recording a fake "accepted" event.
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `当前执行引擎 ${row.harness} 未提供 ${action} 控制通道。`,
      `The ${row.harness} harness does not expose a ${action} control channel.`,
      { runId, harness: row.harness, action },
    )
  }



  listRunsForMission(missionId: string): RunView[] {
    return this.listRuns({ missionId, sort: 'startedAt', dir: 'asc' }).items
  }






  createCapsule(runId: string): ArtifactView {
    return this.createCapsuleWork(runId)
  }

  releaseWriterLock(runId: string, projectId: string, reason: string): boolean {
    const project = projectRow(this.db, projectId)
    if (project.writer_lock !== runId) return false
    const time = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE projects SET writer_lock = NULL, last_activity = ?, updated_at = ? WHERE id = ? AND writer_lock = ?')
        .run(time, time, projectId, runId)
    })
    const updated = projectRow(this.db, projectId)
    this.events.emit(
      'project.lock.changed',
      {
        projectId,
        code: updated.code,
        writerLock: updated.writer_lock,
        lastActivity: updated.last_activity ?? time,
      },
      { runId, projectId },
    )
    this.events.emitTicker({
      code: updated.code,
      text: `${updated.code} 写锁已释放（${reason}）。`,
      textEn: `${updated.code} writer lock released (${reason}).`,
      runId,
      projectId,
    })
    this.syncHarnessQueues()
    this.scheduleQueued()
    return true
  }

  notifyCapacityReleased(): void {
    // A configuration reset can replace the cached queue counts with zeros.
    this.syncHarnessQueues()
    this.scheduleQueued()
  }

  recordApprovalEvent(runId: string, text: string, textEn: string): RunEvent {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const event = this.events.appendRunEvent(runId, { kind: 'approval', text, textEn })
    this.updateRun(runId, { last_event: text, last_event_en: textEn })
    this.emitRunUpdated(runId)
    return event
  }

  private handleNormalizedEvent(
    runId: string,
    event: import('./types.js').NormalizedAdapterEvent,
  ): void {
    const row = rawRun(this.db, runId)
    if (!row || isTerminal(row.state)) return
    const text = truncateText(event.text.trim() || `${row.harness} event`, 8000)
    const textEn = truncateText(event.textEn?.trim() || text, 8000)
    const detail = event.detail ? truncateText(event.detail, 8000) : undefined
    let kind: RunEvent['kind'] = 'state'
    if (event.kind === 'tool_call' || event.kind === 'tool_result') kind = 'tool'
    if (event.kind === 'error') kind = 'signal'
    const lower = `${text}\n${detail ?? ''}\n${event.tool ?? ''}`.toLowerCase()
    if (/\bgit\s+commit\b/.test(lower)) kind = 'commit'
    const runEvent = this.events.appendRunEvent(runId, {
      kind,
      text,
      textEn,
      ...(detail ? { detail, detailEn: detail } : {}),
      ...(event.tool ? { tool: event.tool } : {}),
    })
    this.appendProtocolLines(runId, `${event.text}\n${event.detail ?? ''}`)
    const updatedAt = nowIso()
    this.updateRun(runId, {
      last_event: text,
      last_event_en: textEn,
      current_activity: text.slice(0, 500),
      current_activity_en: textEn.slice(0, 500),
      updated_at: updatedAt,
    })
    this.emitRunUpdated(runId, {
      lastEvent: text,
      lastEventEn: textEn,
      currentActivity: text.slice(0, 500),
      currentActivityEn: textEn.slice(0, 500),
    })

    const tracker = this.stepTrackers.get(runId)
    if (tracker && event.raw && tracker.apply(row.harness, event.raw)) {
      this.persistTrackedSteps(runId, false)
    }

    const lines = `${event.text}\n${event.detail ?? ''}`.split(/\r?\n/)
    const summary = parseTestSummary(lines)
    if (summary.detected) {
      const testEvent = this.events.appendRunEvent(runId, {
        kind: 'test',
        text: `测试摘要：${summary.testsPassed} 通过，${summary.testsFailed} 失败，${summary.testsSkipped} 跳过。`,
        textEn: `Tests: ${summary.testsPassed} passed, ${summary.testsFailed} failed, ${summary.testsSkipped} skipped.`,
        detail: summary.explanation,
      })
      this.updateRun(runId, {
        last_event: testEvent.text,
        last_event_en: testEvent.textEn,
      })
    }
    void runEvent
  }

  private persistTrackedSteps(runId: string, force: boolean): void {
    const tracker = this.stepTrackers.get(runId)
    if (!tracker) return
    const now = Date.now()
    const last = this.lastOutputWrites.get(`steps:${runId}`) ?? 0
    if (!force && now - last < 1_000) return
    this.lastOutputWrites.set(`steps:${runId}`, now)
    const steps = tracker.steps()
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM run_steps WHERE run_id = ?').run(runId)
      const insert = this.db.prepare(
        `INSERT INTO run_steps(
          run_id, step_index, id, label, label_en, state, duration, tool_calls, summary, summary_en
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      steps.forEach((step, index) => {
        insert.run(
          runId,
          index,
          step.id,
          step.label,
          step.labelEn,
          step.state,
          step.duration,
          step.toolCalls,
          step.summary,
          step.summaryEn,
        )
      })
    })
    const row = rawRun(this.db, runId)
    if (row) {
      for (const step of steps) {
        this.events.emit(
          'run.step.updated',
          { runId, step },
          { runId, missionId: row.mission_id, projectId: row.project_id },
        )
      }
    }
  }

  private handleLogLine(runId: string, stream: 'stdout' | 'stderr', line: string): void {
    const writer = this.logWriters.get(runId)
    if (!writer) return
    const safeLine = redactRuntimeText(line, this.env.authToken)
    const offset = writer.append(line)
    const row = rawRun(this.db, runId)
    if (!row) return
    this.events.emitTransient(
      'run.log.chunk',
      { runId, lines: [safeLine], offset },
      { runId, missionId: row.mission_id, projectId: row.project_id },
    )
    // Persist the latest output for the live panel without turning every
    // terminal line into a separate database transaction.
    const now = Date.now()
    const last = this.lastOutputWrites.get(runId) ?? 0
    if (now - last >= 1_000) {
      this.lastOutputWrites.set(runId, now)
      this.updateRun(runId, {
        last_output_at: nowIso(),
        last_output: truncateText(safeLine, 400),
      })
    }
    void stream
  }

  private appendProtocolLines(runId: string, value: string): void {
    const existing = this.protocolLines.get(runId) ?? []
    for (const line of value.split(/\r?\n/)) {
      if (line) existing.push(line.slice(0, 4000))
    }
    while (existing.length > 8000) existing.shift()
    this.protocolLines.set(runId, existing)
  }

  private async ensureFinalized(
    runId: string,
    completion?: AdapterCompletion,
  ): Promise<RunView | null> {
    const existing = this.finalizers.get(runId)
    if (existing) return existing
    const finalizer = this.finalizeRun(runId, completion)
      .catch((error) => {
        this.logger.error({ err: error, runId }, 'Run finalization failed')
        const stored = rawRun(this.db, runId)
        if (stored && this.finalizationJob(runId, stored.attempt)) {
          this.runFinalizationHook(runId, stored.attempt)
          try {
            if (!this.stopRequests.get(runId)?.holdLock) this.releaseWriterLock(runId, stored.project_id, stored.state)
          } catch (notificationError) {
            this.logger.warn({ err: notificationError, runId }, 'Unable to publish lock release')
          }
          this.cleanupRunRuntime(runId)
          this.stopRequests.delete(runId)
          this.protocolLines.delete(runId)
          this.syncHarnessQueues()
          this.scheduleQueued()
          return this.getRunView(runId)
        }
        return this.forceFailure(runId, error)
      })
      .finally(() => {
        this.finalizers.delete(runId)
      })
    this.finalizers.set(runId, finalizer)
    return finalizer
  }

  private async finalizeLightRun(
    runId: string,
    row: RunRow,
    stop: StopRequest | undefined,
    completion?: AdapterCompletion,
  ): Promise<RunView | null> {
    const completedAt = nowIso()
    const elapsed = Math.max(
      Number(row.elapsed_seconds),
      Math.max(0, Math.floor((Date.now() - Date.parse(row.started_at)) / 1000)),
    )
    let state: RunState =
      completion?.outcome === 'failure' ? 'failed' : 'completed'
    let reason =
      completion?.reason ||
      (state === 'failed' ? 'Coordination turn failed.' : 'Coordination turn completed.')
    if (stop?.state === 'canceled') {
      state = 'canceled'
      reason = stop.reason
    } else if (stop?.state === 'blocked') {
      state = 'blocked'
      reason = stop.reason
    }
    reason = redactRuntimeText(reason, this.env.authToken)
    const tracker = this.stepTrackers.get(runId)
    const engineResult = tracker?.finalText()?.trim() || null
    if (state === 'completed' && row.turn_kind === 'answer' && !engineResult) {
      state = 'failed'
      reason = '引擎已结束，但未返回回答正文。请重试该仓库的问答。'
    }
    tracker?.finish(state === 'completed' ? 'done' : 'failed')
    this.persistTrackedSteps(runId, true)
    const summary = state === 'completed' && engineResult ? engineResult : reason
    const result: RunResult = {
      ...emptyResult(row.harness),
      summary,
      summaryEn: summary,
      rawLogs: [],
    }
    const evidence = emptyEvidence()
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET state = ?, phase = ?, phase_en = ?, elapsed_seconds = ?,
           ended_at = ?, pid = NULL, blocked_reason = ?, blocked_reason_en = ?,
           current_activity = ?, current_activity_en = ?, evidence_json = ?,
           result_json = ?, engine_result = ?, review_required = 0, updated_at = ? WHERE id = ?`,
        )
        .run(
          state,
          state === 'completed'
            ? row.turn_kind === 'answer' ? '问答完成' : '已完成'
            : state === 'blocked' ? '等待审批' : '运行失败',
          state === 'completed'
            ? row.turn_kind === 'answer' ? 'Answer completed' : 'Completed'
            : state === 'blocked' ? 'Blocked' : 'Failed',
          elapsed,
          completedAt,
          state === 'completed' ? null : reason,
          state === 'completed' ? null : reason,
          state === 'completed'
            ? row.turn_kind === 'answer' ? '回答已完成。' : '协作回合已完成。'
            : reason,
          state === 'completed'
            ? row.turn_kind === 'answer' ? 'Answer turn completed.' : 'Coordination turn completed.'
            : reason,
          JSON.stringify(evidence),
          JSON.stringify(result),
          engineResult,
          completedAt,
          runId,
        )
      this.ensureFinalizationJob(runId, row.attempt)
    })
    this.events.appendRunEvent(runId, {
      kind: 'state',
      text:
        state === 'completed'
          ? row.turn_kind === 'answer'
            ? '快速问答回合已完成。'
            : '协作回合已完成，无需交付验收。'
          : `协作回合结束：${reason}`,
      textEn:
        state === 'completed'
          ? row.turn_kind === 'answer'
            ? 'Quick answer turn completed.'
            : 'Coordination turn completed without delivery acceptance.'
          : `Coordination turn ended: ${reason}`,
    })
    this.emitRunUpdated(runId, { state })
    this.events.emitTicker({
      code: runId,
      text: `${runId} 结束：${state}。`,
      textEn: `${runId} finished: ${state}.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    if (!stop?.holdLock) this.releaseWriterLock(runId, row.project_id, state)
    this.recalculateMissionStatus(row.mission_id)
    this.cleanupRunRuntime(runId)
    this.protocolLines.delete(runId)
    this.stopRequests.delete(runId)
    this.syncHarnessQueues()
    this.scheduleQueued()
    this.runFinalizationHook(runId, row.attempt)
    return this.getRunView(runId)
  }

  private async finalizeRun(
    runId: string,
    completion?: AdapterCompletion,
  ): Promise<RunView | null> {
    let row = rawRun(this.db, runId)
    if (!row) return null
    if (isTerminal(row.state) || row.state === 'blocked') {
      this.cleanupRunRuntime(runId)
      return this.getRunView(runId)
    }
    if (!['running', 'queued', 'waiting', 'paused'].includes(row.state)) {
      return this.getRunView(runId)
    }
    const writer = this.logWriters.get(runId)
    if (writer) await writer.flush()
    // Analysis, plan-alignment and quick-answer turns are read-only
    // coordination steps. They do not need diff evidence, patches, contract
    // manifests or capsules.
    if (
      row.turn_kind === 'analysis' ||
      row.turn_kind === 'align' ||
      row.turn_kind === 'answer'
    ) {
      return this.finalizeLightRun(runId, row, this.stopRequests.get(runId), completion)
    }
    const diff = row.worktree
      ? await this.workspace.collectDiff(row.worktree)
      : { filesTouched: 0, insertions: 0, deletions: 0, diffFiles: [], patch: '' }
    let commit = row.worktree ? await this.workspace.latestCommit(row.worktree) : emptyEvidence().commit
    const rawLines = this.protocolLines.get(runId) ?? []
    const fallbackLines = writer?.recentLines() ?? []
    const testLines = [...rawLines, ...fallbackLines]
    const summary = parseTestSummary(testLines)
    const testCases = parseTestCases(testLines)
    const completedAt = nowIso()
    const elapsed = Math.max(
      Number(row.elapsed_seconds),
      Math.max(0, Math.floor((Date.now() - Date.parse(row.started_at)) / 1000)),
    )
    let stop = this.stopRequests.get(runId)
    let state: RunState
    let reason: string
    if (stop) {
      state = stop.state
      reason = stop.reason
    } else if (this.shuttingDown) {
      state = 'failed'
      reason = 'Server shut down while the run was active.'
    } else if (completion?.outcome === 'success' && summary.testsFailed > 0) {
      state = 'failed'
      reason = `测试存在 ${summary.testsFailed} 个失败。`
    } else if (completion?.outcome === 'success') {
      state = 'waiting'
      reason = summary.detected
        ? 'CLI 已完成，等待人工验收测试与 Diff 证据。'
        : 'CLI 已完成，但未解析到测试摘要，等待人工审阅。'
    } else {
      state = 'failed'
      reason = completion?.reason ?? 'CLI 执行失败。'
      const classified = classifyFailure(`${reason}\n${testLines.join('\n')}`)
      if (classified) reason = classified
    }
    reason = redactRuntimeText(reason, this.env.authToken)
    if (row.thread_id && row.worktree && ['waiting', 'passed', 'completed'].includes(state) && diff.filesTouched > 0) {
      commit = await this.workspace.commitAll(
        row.worktree,
        `relay: turn ${row.turn_index ?? '?'} checkpoint for ${runId}`,
      )
      if (commit.sha) {
        this.updateRun(runId, { checkpoint_commit: commit.sha })
      }
    }
    const evidence = emptyEvidence()
    evidence.filesTouched = diff.filesTouched
    evidence.insertions = diff.insertions
    evidence.deletions = diff.deletions
    evidence.testsPassed = summary.testsPassed
    evidence.testsFailed = summary.testsFailed
    evidence.testsSkipped = summary.testsSkipped
    evidence.commit = commit
    evidence.diffFiles = diff.diffFiles
    const artifactsBefore: ArtifactItem[] = []
    const patchArtifact = this.artifactService.createFromText({
      runId,
      name: `${runId}-attempt-${row.attempt}.patch`,
      kind: 'patch',
      content: diff.patch,
      summary: `真实 git diff：${diff.filesTouched} 个文件，+${diff.insertions}/-${diff.deletions}。`,
      summaryEn: `Real git diff: ${diff.filesTouched} files, +${diff.insertions}/-${diff.deletions}.`,
    })
    artifactsBefore.push(artifactMetadata(patchArtifact))
    const logArtifact = await this.artifactService.createFromFile({
      runId,
      name: `${runId}-attempt-${row.attempt}.log`,
      kind: 'log',
      sourcePath: row.log_path ?? '',
      summary: 'CLI stdout/stderr 原始日志。',
      summaryEn: 'Raw CLI stdout/stderr log.',
    })
    artifactsBefore.push(artifactMetadata(logArtifact))
    // The process may already have exited when cancellation or an unlock
    // approval arrives. Honor it after the last asynchronous archive operation.
    stop = this.stopRequests.get(runId)
    if (stop) {
      state = stop.state
      reason = stop.reason
    }
    reason = redactRuntimeText(reason, this.env.authToken)
    if (row.thread_id) {
      const turnState: TurnState =
        state === 'waiting'
          ? row.turn_kind === 'reply'
            ? 'waiting_reply'
            : 'review'
          : (state as TurnState)
      this.setTurnState(runId, turnState)
    }
    const tracker = this.stepTrackers.get(runId)
    if (tracker) {
      tracker.finish(
        ['failed', 'canceled', 'blocked'].includes(state) ? 'failed' : 'done',
      )
      this.persistTrackedSteps(runId, true)
      const engineResult = tracker.finalText()
      if (engineResult) {
        this.updateRun(runId, { engine_result: engineResult })
      }
    }
    const testReport = {
      runId,
      attempt: row.attempt,
      harness: row.harness,
      generatedAt: completedAt,
      detected: summary.detected,
      explanation: summary.explanation,
      testsPassed: summary.testsPassed,
      testsFailed: summary.testsFailed,
      testsSkipped: summary.testsSkipped,
      testCases,
      source: 'CLI log regex parser',
    }
    const testArtifact = this.artifactService.createFromText({
      runId,
      name: `${runId}-attempt-${row.attempt}.test-report.json`,
      kind: 'test-report',
      content: `${JSON.stringify(testReport, null, 2)}\n`,
      summary: summary.detected
        ? `${summary.testsPassed} 通过 / ${summary.testsFailed} 失败 / ${summary.testsSkipped} 跳过。`
        : '未识别到测试摘要；未推断成功。',
      summaryEn: summary.detected
        ? `${summary.testsPassed} passed / ${summary.testsFailed} failed / ${summary.testsSkipped} skipped.`
        : 'No test summary was recognized; success was not inferred.',
    })
    artifactsBefore.push(artifactMetadata(testArtifact))
    const contract = assessContractImpact(diff.diffFiles, runId, row.base_commit)
    const contractArtifact = this.artifactService.createFromText({
      runId,
      name: `${runId}-attempt-${row.attempt}.contract.json`,
      kind: 'contract',
      content: `${contract.manifest}\n`,
      summary: contract.impact,
      summaryEn: contract.impactEn,
    })
    artifactsBefore.push(artifactMetadata(contractArtifact))
    const manifest = {
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
      harness: row.harness,
      state,
      branch: row.branch,
      worktree: row.worktree,
      baseCommit: row.base_commit,
      completedAt,
      evidence: {
        filesTouched: diff.filesTouched,
        insertions: diff.insertions,
        deletions: diff.deletions,
        testsPassed: summary.testsPassed,
        testsFailed: summary.testsFailed,
        testsSkipped: summary.testsSkipped,
      },
      artifacts: artifactsBefore.map((item) => ({
        id: item.id,
        kind: item.kind,
        name: item.name,
        checksum: item.checksum,
        size: item.size,
      })),
    }
    const manifestArtifact = this.artifactService.createFromText({
      runId,
      name: `${runId}-attempt-${row.attempt}.manifest.json`,
      kind: 'manifest',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
      summary: '运行证据与产物清单。',
      summaryEn: 'Run evidence and artifact manifest.',
    })
    const allArtifacts = this.artifactService.listForRun(runId).map(artifactMetadata)
    evidence.artifacts = allArtifacts
    const acceptanceChecks = buildAcceptanceChecks(state, diff, summary)
    const result: RunResult = {
      summary: reason,
      summaryEn: reason,
      contractImpact: contract.impact,
      contractImpactEn: contract.impactEn,
      crossReview: {
        reviewer: reviewerFor(row.harness, parseJson<Harness[]>(
          (projectRow(this.db, row.project_id).allowed_harnesses_json),
          [row.harness],
        )),
        state: 'pending',
        note: '交叉审查未自动执行。',
        noteEn: 'Cross-review was not executed automatically.',
        updatedAt: completedAt,
      },
      acceptanceChecks,
      testCases,
      rawLogs: (writer?.recentLines(100) ?? []).slice(-100),
    }
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET state = ?, phase = ?, phase_en = ?, elapsed_seconds = ?,
           ended_at = ?, pid = NULL, blocked_reason = ?, blocked_reason_en = ?,
           current_activity = ?, current_activity_en = ?, evidence_json = ?,
           result_json = ?, review_required = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          state,
          state === 'waiting' ? '等待验收' : state === 'blocked' ? '等待审批' : state === 'canceled' ? '已取消' : '运行失败',
          state === 'waiting' ? 'Waiting for acceptance' : state === 'blocked' ? 'Waiting for approval' : state === 'canceled' ? 'Canceled' : 'Failed',
          elapsed,
          completedAt,
          state === 'waiting' ? null : reason,
          state === 'waiting' ? null : reason,
          state === 'waiting' ? '等待人工验收。' : reason,
          state === 'waiting' ? 'Waiting for human acceptance.' : reason,
          JSON.stringify(evidence),
          JSON.stringify(result),
          row.thread_id && diff.filesTouched > 0 ? 1 : 0,
          completedAt,
          runId,
        )
      this.ensureFinalizationJob(runId, row.attempt)
    })
    this.markFinalEvent(runId, state, reason)
    if (!stop?.holdLock) {
      this.releaseWriterLock(runId, row.project_id, state)
    }
    this.recalculateMissionStatus(row.mission_id)
    this.events.emit(
      'run.diff.updated',
      {
        runId,
        filesTouched: diff.filesTouched,
        insertions: diff.insertions,
        deletions: diff.deletions,
        diffFiles: diff.diffFiles,
      },
      { runId, missionId: row.mission_id, projectId: row.project_id },
    )
    this.emitRunUpdated(runId, {
      state,
      phase: state === 'waiting' ? '等待验收' : state === 'blocked' ? '等待审批' : state === 'canceled' ? '已取消' : '运行失败',
      elapsedSeconds: elapsed,
      blockedReason: state === 'waiting' ? undefined : reason,
    })
    this.events.emitTicker({
      code: runId,
      text: `${runId} 结束：${state}。`,
      textEn: `${runId} finished: ${state}.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    this.cleanupRunRuntime(runId)
    this.protocolLines.delete(runId)
    this.stopRequests.delete(runId)
    this.syncHarnessQueues()
    this.scheduleQueued()
    const config = this.config.get()
    if (config.autoContextCapsule && ['waiting', 'failed', 'canceled'].includes(state)) {
      try {
        this.createCapsuleWork(runId)
      } catch (error) {
        this.logger.warn({ err: error, runId }, 'Automatic capsule creation failed')
      }
    }
    this.runFinalizationHook(runId, row.attempt)
    if (state === 'waiting' && this.hooks.onRunWaiting) {
      // Coordinator review is an engine call; it must not block the run's
      // state transition or the HTTP response that triggered it.
      const waitingRun = this.getRunView(runId)
      void Promise.resolve(this.hooks.onRunWaiting(waitingRun)).catch((error) => {
        this.logger.error({ err: error, runId }, 'Coordinator review hook failed')
      })
    }
    return this.getRunView(runId)
  }

  private markFinalEvent(runId: string, state: RunState, reason: string): RunEvent {
    const text =
      state === 'waiting'
        ? '运行完成，等待人工验收。'
        : state === 'canceled'
          ? `运行已取消：${reason}`
          : state === 'blocked'
            ? `运行已阻断：${reason}`
            : `运行失败：${reason}`
    const textEn =
      state === 'waiting'
        ? 'Run completed and awaits human evidence acceptance.'
        : state === 'canceled'
          ? `Run canceled: ${reason}`
          : state === 'blocked'
            ? `Run blocked: ${reason}`
            : `Run failed: ${reason}`
    const event = this.events.appendRunEvent(runId, {
      kind: 'signal',
      text,
      textEn,
    })
    this.updateRun(runId, { last_event: text, last_event_en: textEn })
    return event
  }

  private async transitionNonRunningToCanceled(runId: string, reason: string): Promise<void> {
    const row = rawRun(this.db, runId)
    if (!row || isTerminal(row.state)) return
    const now = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET state = 'canceled', phase = '已取消', phase_en = 'Canceled',
           ended_at = COALESCE(ended_at, ?), blocked_reason = ?, blocked_reason_en = ?,
           turn_state = CASE WHEN thread_id IS NULL THEN turn_state ELSE 'canceled' END,
           current_activity = ?, current_activity_en = ?, updated_at = ? WHERE id = ?`,
        )
        .run(now, reason, reason, reason, reason, now, runId)
      this.ensureFinalizationJob(runId, row.attempt)
    })
    this.runFinalizationHook(runId, row.attempt)
    this.releaseWriterLock(runId, row.project_id, 'canceled')
    const event = this.events.appendRunEvent(runId, {
      kind: 'signal',
      text: `运行已取消：${reason}`,
      textEn: `Run canceled: ${reason}`,
    })
    this.updateRun(runId, { last_event: event.text, last_event_en: event.textEn })
    this.recalculateMissionStatus(row.mission_id)
    this.emitRunUpdated(runId, { state: 'canceled', blockedReason: reason })
    this.events.emitTicker({
      code: runId,
      text: `${runId} 已取消。`,
      textEn: `${runId} was canceled.`,
      runId,
      missionId: row.mission_id,
      projectId: row.project_id,
    })
    this.cleanupRunRuntime(runId)
    this.syncHarnessQueues()
  }

  private createCapsuleWork(runId: string, assignmentNote?: string): ArtifactView {
    const run = this.getRunView(runId)
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const artifacts = run.evidence.artifacts
      .map((item) => `- ${item.kind}: ${item.name} (${item.checksum.slice(0, 12)}…)`)
      .join('\n')
    const events = run.events
      .slice(-30)
      .map((event) => `- ${event.time} [${event.kind}] ${event.text}`)
      .join('\n')
    const content = `# RELAY Context Capsule\n\n` +
      `- Run: ${run.id} (attempt ${run.attempt})\n` +
      `- Harness: ${run.harness}${assignmentNote ? ` — ${assignmentNote}` : ''}\n` +
      `- Mission: ${run.missionName} (${run.missionId})\n` +
      `- Project: ${run.projectName} (${run.projectCode})\n` +
      `- Branch: ${run.branch}\n` +
      `- Worktree: ${run.worktree}\n` +
      `- State: ${run.state}\n\n` +
      `## Task\n\n${truncateText(row.prompt, 12000)}\n\n` +
      `## Evidence\n\n` +
      `- Files touched: ${run.evidence.filesTouched}\n` +
      `- Insertions: ${run.evidence.insertions}\n` +
      `- Deletions: ${run.evidence.deletions}\n` +
      `- Tests: ${run.evidence.testsPassed} passed / ${run.evidence.testsFailed} failed / ${run.evidence.testsSkipped} skipped\n` +
      `- Commit: ${run.evidence.commit.sha || 'none'} ${run.evidence.commit.message}\n\n` +
      `## Artifacts\n\n${artifacts || 'No artifacts yet.'}\n\n` +
      `## Recent Events\n\n${events || 'No events.'}\n`
    const artifact = this.artifactService.createFromText({
      runId,
      name: `${runId}-attempt-${run.attempt}-capsule.md`,
      kind: 'capsule',
      content,
      summary: assignmentNote ? `上下文胶囊：${assignmentNote}` : '可移植运行上下文胶囊。',
      summaryEn: assignmentNote
        ? `Context capsule: ${assignmentNote}`
        : 'Portable run context capsule.',
    })
    const evidence = run.evidence
    evidence.artifacts = this.artifactService.listForRun(runId).map(artifactMetadata)
    this.updateRun(runId, { evidence_json: JSON.stringify(evidence) })
    const event = this.events.appendRunEvent(runId, {
      kind: 'artifact',
      text: `上下文胶囊已生成：${artifact.name}`,
      textEn: `Context capsule created: ${artifact.name}`,
    })
    this.updateRun(runId, { last_event: event.text, last_event_en: event.textEn })
    this.emitRunUpdated(runId)
    return artifact
  }

  private acquireWriterLock(row: RunRow, oneWriterPerRepo: boolean): boolean {
    const now = nowIso()
    const acquired = this.db.transaction(() => {
      return this.db.prepare(`UPDATE projects SET writer_lock = ?, last_activity = ?, updated_at = ?
        WHERE id = ? AND (writer_lock IS NULL OR writer_lock = '' OR writer_lock = ? OR
          (? = 0 AND NOT EXISTS (SELECT 1 FROM runs WHERE id = projects.writer_lock AND state = 'blocked')))`)
        .run(row.id, now, now, row.project_id, row.id, Number(oneWriterPerRepo)).changes === 1
    })
    if (acquired) {
      const project = projectRow(this.db, row.project_id)
      this.events.emit(
        'project.lock.changed',
        {
          projectId: project.id,
          code: project.code,
          writerLock: row.id,
          lastActivity: now,
        },
        { runId: row.id, projectId: project.id },
      )
    }
    return acquired
  }

  private markQueued(runId: string, reason: string, reasonEn: string): void {
    const updated = this.db
      .prepare(`UPDATE runs SET current_activity = ?, current_activity_en = ?,
        phase = '排队中', phase_en = 'Queued', last_event = ?, last_event_en = ?, updated_at = ?
        WHERE id = ? AND state = 'queued' AND (current_activity <> ? OR current_activity_en <> ?)`)
      .run(reason, reasonEn, reason, reasonEn, nowIso(), runId, reason, reasonEn)
    if (updated.changes) this.emitRunUpdated(runId)
  }

  private scheduleQueued(): void {
    if (this.shuttingDown || this.queueSweepScheduled) return
    this.queueSweepScheduled = true
    setImmediate(() => {
      this.queueSweepScheduled = false
      if (this.shuttingDown) return
      try {
        // A blocked prefix (busy repository, disabled engine, hold) must not
        // hide eligible runs. SQLite reservations are synchronous and ordered;
        // do not await Git/CLI startup before offering the next free slot.
        const rows = this.db
          .prepare(
            `SELECT id FROM runs WHERE state = 'queued'
             AND (turn_state IS NULL OR turn_state <> 'pending_dependency')
             ORDER BY created_at, rowid`,
          )
          .all() as Array<{ id: string }>
        for (const { id } of rows) {
          void this.tryStart(id).catch((error) => {
            this.logger.error({ err: error, runId: id }, 'Unable to start queued run')
          })
        }
      } catch (error) {
        this.logger.error({ err: error }, 'Queue sweep failed')
      }
    })
  }

  private trackPipeline(promise: Promise<unknown>): void {
    this.activePipelines.add(promise)
    void promise.finally(() => {
      this.activePipelines.delete(promise)
    })
  }

  refreshMissionStatus(missionId: string): MissionStatus {
    return this.recalculateMissionStatus(missionId)
  }

  private recalculateMissionStatus(missionId: string): MissionStatus {
    const rows = this.db
      .prepare(`SELECT runs.state, runs.turn_kind, finalization.state AS finalization_state
        FROM runs LEFT JOIN run_finalization_jobs finalization
          ON finalization.run_id = runs.id AND finalization.attempt = runs.attempt
        WHERE runs.mission_id = ?`)
      .all(missionId) as Array<{ state: RunState; turn_kind: string | null; finalization_state: RunFinalizationState | null }>
    const finalizationPending = rows.some(row => row.finalization_state && row.finalization_state !== 'completed')
    // Analysis turns are terminal read-only evidence; they must not make a
    // space task look "completed" before implementation has even started.
    const deliveryRows = rows.filter(
      (row) =>
        row.turn_kind !== 'answer' &&
        row.turn_kind !== 'analysis' &&
        row.turn_kind !== 'align' &&
        row.turn_kind !== 'verify',
    )
    const threads = this.db
      .prepare('SELECT state FROM mission_threads WHERE mission_id = ?')
      .all(missionId) as Array<{ state: string }>
    const missionState = this.db
      .prepare('SELECT phase, intent, status, space_id, plan_id FROM missions WHERE id = ?')
      .get(missionId) as { phase: string; intent: string; status: MissionStatus; space_id: string | null; plan_id: string | null } | undefined
    const missionPhase = missionState?.phase
    let status: MissionStatus = 'planned'
    if (threads.length > 0) {
      if (threads.some((thread) => thread.state === 'escalated')) status = 'blocked'
      else if (threads.some((thread) => thread.state === 'active') || rows.some((row) => row.state === 'running')) status = 'live'
      else if (rows.some((row) => row.state === 'waiting')) status = 'watching'
      else if (rows.some((row) => row.state === 'queued')) status = 'queued'
      else if (rows.some((row) => row.state === 'blocked')) status = 'blocked'
      else if (threads.every((thread) => thread.state === 'completed' || thread.state === 'canceled')) status = 'completed'
      else if (
        deliveryRows.length > 0 &&
        deliveryRows.every(
          (row) => row.state === 'passed' || row.state === 'completed' || row.state === 'canceled',
        ) &&
        deliveryRows.some((row) => row.state === 'passed' || row.state === 'completed')
      ) {
        status = 'completed'
      }
    } else {
      if (rows.some((row) => row.state === 'running')) status = 'live'
      else if (rows.some((row) => row.state === 'waiting')) status = 'watching'
      else if (rows.some((row) => row.state === 'blocked')) status = 'blocked'
      else if (rows.some((row) => row.state === 'queued')) status = 'queued'
      else if (
        deliveryRows.length > 0 &&
        deliveryRows.every((row) => row.state === 'passed' || row.state === 'completed' || row.state === 'canceled')
      ) {
        status = 'completed'
      }
    }
    if (missionPhase === 'reworking') status = 'blocked'
    else if (missionPhase === 'verifying') status = 'watching'
    else if (missionPhase === 'completed') status = finalizationPending ? 'watching' : 'completed'
    else if (missionPhase === 'canceled') status = 'canceled'
    else if (missionState?.intent === 'ask' && missionPhase === 'analyzing') {
      const round = readAnswerRound(this.db, missionId)
      if (round?.targets.length && round.targets.every(target => target.state === 'answered')) {
        const now = nowIso()
        this.db.transaction(() => {
          this.db.prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'pending'")
            .run(now, round.questionId)
          this.db.prepare("UPDATE missions SET phase = 'completed', status = 'completed', updated_at = ? WHERE id = ?")
            .run(now, missionId)
        })
        status = 'completed'
      } else if (!['live', 'queued', 'blocked'].includes(status)) {
        status = round?.targets.some(target => target.state === 'active' || target.state === 'finalizing') ? 'watching'
          : !round || round.targets.some(answerNeedsRetry) ? 'blocked' : 'watching'
      }
    }
    else if (missionPhase === 'analyzing' && (status === 'planned' || status === 'completed')) {
      status = missionState?.status === 'blocked' ? 'blocked' : 'watching'
    }
    else if ((missionState?.space_id || missionState?.plan_id) && missionPhase === 'implementing' && status === 'completed') {
      // Planned tasks (including standalone builds) only finish after collective
      // verification, not merely because a step run has become terminal.
      status = 'watching'
    }
    if (finalizationPending && (status === 'completed' || status === 'planned')) status = 'watching'
    this.db
      .prepare(
        `UPDATE missions SET status = ?,
         phase = CASE
           WHEN ? = 'completed' AND phase IN ('planned','implementing') AND space_id IS NULL AND plan_id IS NULL
             THEN 'completed'
           ELSE phase
         END,
         updated_at = ? WHERE id = ?`,
      )
      .run(status, status, nowIso(), missionId)
    return status
  }

  private syncHarnessQueues(): void {
    for (const harness of ['DSH', 'OPENCODE', 'PI'] as Harness[]) {
      try {
        const row = this.db
          .prepare("SELECT COUNT(*) AS count FROM runs WHERE harness = ? AND state IN ('queued','running')")
          .get(harness) as { count: number }
        this.config.setHarnessQueue(harness, Number(row.count) + this.coordinatorRunning(harness))
      } catch (error) {
        this.logger.warn({ err: error, harness }, 'Unable to update harness queue size')
      }
    }
  }




  private updateRun(runId: string, fields: Record<string, string | number | null>): void {
    if (typeof fields.state === 'string') {
      const current = rawRun(this.db, runId)
      if (current && current.state !== fields.state) {
        assertRunTransition(current.state, fields.state as RunState, runId)
      }
    }
    const entries = Object.entries(fields)
    if (!entries.length) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.db
      .prepare(`UPDATE runs SET ${sets} WHERE id = ?`)
      .run(...entries.map(([, value]) => value), runId)
  }

  private emitRunUpdated(runId: string, extra: Record<string, unknown> = {}): void {
    const row = rawRun(this.db, runId)
    if (!row) return
    const patch = {
      attempt: row.attempt,
      state: row.state,
      phase: row.phase,
      phaseEn: row.phase_en,
      elapsedSeconds: ['queued', 'running', 'paused'].includes(row.state)
        ? Math.max(
            Number(row.elapsed_seconds) || 0,
            Math.max(
              0,
              Math.floor((Date.now() - Date.parse(row.created_at)) / 1000),
            ),
          )
        : Number(row.elapsed_seconds) || 0,
      currentActivity: row.current_activity,
      currentActivityEn: row.current_activity_en,
      lastEvent: row.last_event,
      lastEventEn: row.last_event_en,
      blockedReason: row.blocked_reason,
      blockedReasonEn: row.blocked_reason_en,
      ...extra,
    }
    this.events.emit(
      'run.updated',
      { runId, patch },
      { runId, missionId: row.mission_id, projectId: row.project_id },
    )
  }

  private recordSystemEvent(
    runId: string,
    event: Omit<RunEvent, 'id' | 'time'>,
  ): RunEvent {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const stored = this.events.appendRunEvent(runId, event)
    this.updateRun(runId, {
      last_event: stored.text,
      last_event_en: stored.textEn,
      current_activity: stored.text,
      current_activity_en: stored.textEn,
    })
    this.emitRunUpdated(runId)
    return stored
  }

  private startLogWriter(row: RunRow): void {
    if (this.logWriters.has(row.id)) return
    const logPath =
      row.log_path ??
      path.join(this.env.logsDir, `${row.id}-attempt-${row.attempt}.log`)
    const writer = new RunLogWriter(logPath, undefined, this.env.authToken)
    this.logWriters.set(row.id, writer)
    this.updateRun(row.id, { log_path: logPath })
  }

  private cleanupRunRuntime(runId: string): void {
    this.activeHandles.delete(runId)
    this.stepTrackers.delete(runId)
    this.lastOutputWrites.delete(runId)
    this.lastOutputWrites.delete(`steps:${runId}`)
    const answerDir = this.answerDirs.get(runId)
    if (answerDir) {
      this.answerDirs.delete(runId)
      try {
        fs.rmSync(answerDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup; the temp directory is harmless if locked.
      }
    }
    const writer = this.logWriters.get(runId)
    if (writer) {
      void writer.close()
      this.logWriters.delete(runId)
    }
  }

  private async forceFailure(runId: string, error: unknown): Promise<RunView | null> {
    const row = rawRun(this.db, runId)
    if (!row) return null
    const reason = redactRuntimeText(
      error instanceof Error ? error.message : String(error),
      this.env.authToken,
    )
    const holdLock = this.stopRequests.get(runId)?.holdLock
    const now = nowIso()
    this.db.transaction(() => {
      this.updateRun(runId, {
        state: holdLock ? 'blocked' : 'failed',
        phase: holdLock ? '等待审批' : '运行失败',
        phase_en: holdLock ? 'Waiting for approval' : 'Failed',
        ended_at: now,
        pid: null,
        engine_result: this.stepTrackers.get(runId)?.finalText() ?? row.engine_result ?? null,
        blocked_reason: `证据归档失败：${reason}`,
        blocked_reason_en: `Evidence finalization failed: ${reason}`,
        current_activity: '产物归档失败。',
        current_activity_en: 'Artifact archival failed.',
        updated_at: now,
      })
      this.ensureFinalizationJob(runId, row.attempt)
    })
    this.runFinalizationHook(runId, row.attempt)
    if (!holdLock) this.releaseWriterLock(runId, row.project_id, 'finalization error')
    this.recalculateMissionStatus(row.mission_id)
    this.cleanupRunRuntime(runId)
    this.stopRequests.delete(runId)
    this.protocolLines.delete(runId)
    this.syncHarnessQueues()
    this.scheduleQueued()
    try {
      this.events.appendRunEvent(runId, {
        kind: 'signal',
        text: `证据归档失败：${reason}`,
        textEn: `Evidence finalization failed: ${reason}`,
      })
      this.emitRunUpdated(runId)
    } catch {
      // Best effort after a storage failure.
    }
    return this.getRunView(runId)
  }

  private finalizationKey(runId: string, attempt: number): string {
    return `${runId}:${attempt}`
  }

  private activeFinalizationAttempt(runId: string): number | undefined {
    const prefix = `${runId}:`
    const active = [...this.activeFinalizations.keys(), ...this.lingeringFinalizationCallbacks.keys()]
      .find((key) => key.startsWith(prefix))
    if (active) {
      const attempt = Number(active.slice(prefix.length))
      if (Number.isFinite(attempt)) return attempt
    }
    const persisted = this.db
      .prepare("SELECT attempt FROM run_finalization_jobs WHERE run_id = ? AND state <> 'completed' ORDER BY attempt DESC LIMIT 1")
      .get(runId) as { attempt: number } | undefined
    return persisted ? Number(persisted.attempt) : undefined
  }

  private async waitForFinalization(runId: string, attempt: number, timeoutMs: number): Promise<void> {
    const active = this.activeFinalizations.get(this.finalizationKey(runId, attempt))
    if (!active) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        active.catch(() => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private ensureFinalizationJob(runId: string, attempt: number): void {
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO run_finalization_jobs(
          run_id, attempt, state, attempts, last_error, next_retry_at, lease_until,
          started_at, completed_at, updated_at
        ) VALUES (?, ?, 'pending', 0, NULL, NULL, NULL, ?, NULL, ?)
        ON CONFLICT(run_id, attempt) DO NOTHING`,
      )
      .run(runId, attempt, now, now)
  }

  private finalizationJob(runId: string, attempt: number): FinalizationJobRow | undefined {
    return this.db
      .prepare('SELECT * FROM run_finalization_jobs WHERE run_id = ? AND attempt = ?')
      .get(runId, attempt) as unknown as FinalizationJobRow | undefined
  }

  private finalizationView(job: FinalizationJobRow | undefined): RunFinalization | undefined {
    if (!job) return undefined
    return {
      state: job.state,
      attempts: Number(job.attempts) || 0,
      ...(job.last_error ? { lastError: job.last_error } : {}),
      ...(job.next_retry_at ? { nextRetryAt: job.next_retry_at } : {}),
      startedAt: job.started_at,
      ...(job.completed_at ? { completedAt: job.completed_at } : {}),
      updatedAt: job.updated_at,
    }
  }

  private emitFinalizationUpdated(runId: string, attempt: number): void {
    const job = this.finalizationJob(runId, attempt)
    const row = rawRun(this.db, runId)
    if (!job || !row) return
    this.events.emit(
      'run.finalization.updated',
      { runId, attempt, finalization: this.finalizationView(job) },
      { runId, missionId: row.mission_id, projectId: row.project_id },
    )
  }

  private finalizationRetryDelayMs(attempts: number): number {
    return Math.min(300_000, 2_000 * 2 ** Math.max(0, Math.min(attempts - 1, 8)))
  }

  private scheduleFinalizationRetry(runId: string, attempt: number, delayMs: number): void {
    const key = this.finalizationKey(runId, attempt)
    const existing = this.finalizationTimers.get(key)
    if (existing) clearTimeout(existing)
    if (this.shuttingDown) {
      this.finalizationTimers.delete(key)
      return
    }
    const timer = setTimeout(() => {
      this.finalizationTimers.delete(key)
      if (this.shuttingDown) return
      void this.executeRunFinalization(runId, attempt).catch((error) => {
        this.logger.error({ err: error, runId }, 'Scheduled finalization retry failed to start')
      })
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.finalizationTimers.set(key, timer)
  }

  private runFinalizationHook(runId: string, attempt: number): void {
    void this.executeRunFinalization(runId, attempt).catch((error) => {
      this.logger.error({ err: error, runId, attempt }, 'Unable to start run finalization')
    })
  }

  private recoverUnexpectedFinalizationFailure(runId: string, attempt: number, error: unknown): void {
    const reason = truncateText(error instanceof Error ? error.message : String(error), 1_000)
    const leaseUntil = error instanceof FinalizationPersistenceError ? error.leaseUntil : undefined
    const nowMs = Date.now()
    let job: FinalizationJobRow | undefined
    try {
      job = this.finalizationJob(runId, attempt)
    } catch (readError) {
      this.logger.error(
        { err: readError, runId, attempt, originalError: reason },
        'Unable to inspect failed finalization job; retry will be attempted in memory',
      )
      this.scheduleFinalizationRetry(runId, attempt, this.finalizationRetryDelayMs(1))
      return
    }
    if (!job || job.state === 'completed') return
    const leaseUntilMs = job.lease_until ? Date.parse(job.lease_until) : 0
    const backoffMs = this.finalizationRetryDelayMs(Math.max(1, Number(job.attempts) || 1))
    const delayMs = Math.max(backoffMs, Number.isFinite(leaseUntilMs) ? Math.max(0, leaseUntilMs - nowMs) : 0)
    const nextRetryAt = new Date(nowMs + delayMs).toISOString()
    let persisted = false
    try {
      const updated = leaseUntil
        ? this.db
            .prepare(
              `UPDATE run_finalization_jobs
               SET state = 'retrying', last_error = ?, next_retry_at = ?,
                   lease_until = NULL, updated_at = ?
               WHERE run_id = ? AND attempt = ? AND state = 'running' AND lease_until = ?`,
            )
            .run(reason, nextRetryAt, nowIso(), runId, attempt, leaseUntil)
        : this.db
            .prepare(
              `UPDATE run_finalization_jobs
               SET state = 'retrying', last_error = ?, next_retry_at = ?,
                   lease_until = NULL, updated_at = ?
               WHERE run_id = ? AND attempt = ? AND state IN ('pending', 'retrying')`,
            )
            .run(reason, nextRetryAt, nowIso(), runId, attempt)
      persisted = Boolean(updated.changes)
    } catch (persistError) {
      this.logger.error(
        { err: persistError, runId, attempt, originalError: reason },
        'Unable to persist unexpected finalization failure; lease-aware retry remains scheduled',
      )
    }
    if (persisted) {
      try {
        this.emitFinalizationUpdated(runId, attempt)
        const row = rawRun(this.db, runId)
        if (row) this.recalculateMissionStatus(row.mission_id)
      } catch (visibilityError) {
        this.logger.warn({ err: visibilityError, runId, attempt }, 'Unable to publish unexpected finalization failure')
      }
    }
    this.scheduleFinalizationRetry(runId, attempt, delayMs)
  }

  private async invokeFinalizationHook(runId: string, attempt: number): Promise<void> {
    const hook = this.hooks.onRunFinalized
    if (!hook) return
    const key = this.finalizationKey(runId, attempt)
    this.lingeringFinalizationCallbacks.set(key, (this.lingeringFinalizationCallbacks.get(key) ?? 0) + 1)
    const callback = Promise.resolve().then(() => hook(this.getRunView(runId)))
    const observed = callback.catch(() => undefined).finally(() => {
      const remaining = (this.lingeringFinalizationCallbacks.get(key) ?? 1) - 1
      if (remaining > 0) this.lingeringFinalizationCallbacks.set(key, remaining)
      else this.lingeringFinalizationCallbacks.delete(key)
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new FinalizationHookTimeoutError())
      }, FINALIZATION_HOOK_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      await Promise.race([callback, timeout])
    } finally {
      if (timer) clearTimeout(timer)
      void observed
    }
  }

  private async executeRunFinalization(
    runId: string,
    attempt: number,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const key = this.finalizationKey(runId, attempt)
    const active = this.activeFinalizations.get(key)
    if (active) {
      const job = this.finalizationJob(runId, attempt)
      const leaseExpired = Boolean(
        job?.state === 'retrying' &&
        job.lease_until &&
        Date.parse(job.lease_until) <= Date.now(),
      )
      // A timed-out hook can keep running after its bounded await has
      // returned. Once its durable lease expires, a retry must be allowed to
      // claim the job in this same process instead of waiting forever on the
      // orphaned promise. While the lease is still valid, the active worker is
      // still the owner and callers must not start a duplicate hook.
      if (!leaseExpired) {
        if (options.force) return
        return await active
      }
    }
    let execution: Promise<void>
    execution = this.performRunFinalization(runId, attempt, options)
      .catch((error) => {
        this.recoverUnexpectedFinalizationFailure(runId, attempt, error)
        throw error
      })
      .finally(() => {
        // A timed-out worker may settle after a newer lease holder has
        // started. Never let the old promise delete the newer worker's entry.
        if (this.activeFinalizations.get(key) === execution) this.activeFinalizations.delete(key)
      })
    this.activeFinalizations.set(key, execution)
    await execution
  }

  private async performRunFinalization(
    runId: string,
    attempt: number,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const row = rawRun(this.db, runId)
    if (!row || Number(row.attempt) !== attempt) return
    const job = this.finalizationJob(runId, attempt)
    if (!job || job.state === 'completed') return
    const nowMs = Date.now()
    const leaseMs = job.lease_until ? Date.parse(job.lease_until) || 0 : 0
    const retryMs = job.next_retry_at ? Date.parse(job.next_retry_at) || 0 : 0
    const dueMs = Math.max(leaseMs, options.force && leaseMs <= nowMs ? 0 : retryMs)
    if (dueMs > nowMs) {
      this.scheduleFinalizationRetry(runId, attempt, dueMs - nowMs)
      return
    }
    const now = nowIso()
    const leaseUntil = new Date(nowMs + FINALIZATION_LEASE_MS).toISOString()
    const claim = this.db
      .prepare(
        `UPDATE run_finalization_jobs
         SET state = 'running', attempts = attempts + 1, lease_until = ?,
             last_error = NULL, next_retry_at = NULL, completed_at = NULL, updated_at = ?
         WHERE run_id = ? AND attempt = ? AND state <> 'completed'
           AND (lease_until IS NULL OR lease_until <= ?)`,
      )
      .run(leaseUntil, now, runId, attempt, now)
    if (!claim.changes) return
    const key = this.finalizationKey(runId, attempt)
    const timer = this.finalizationTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.finalizationTimers.delete(key)
    }
    const claimed = this.finalizationJob(runId, attempt)
    const nextAttempt = Number(claimed?.attempts ?? job.attempts + 1)
    try {
      this.emitFinalizationUpdated(runId, attempt)
    } catch (visibilityError) {
      this.logger.warn({ err: visibilityError, runId }, 'Unable to publish finalization start')
    }
    try {
      await this.invokeFinalizationHook(runId, attempt)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const failedAt = nowIso()
      const backoffMs = this.finalizationRetryDelayMs(nextAttempt)
      const leaseRemainingMs = error instanceof FinalizationHookTimeoutError
        ? Math.max(0, Date.parse(leaseUntil) - Date.now())
        : 0
      const delayMs = Math.max(backoffMs, leaseRemainingMs)
      const nextRetryAt = new Date(Date.now() + delayMs).toISOString()
      const safeReason = truncateText(reason, 1_000)
      const retainedLease = error instanceof FinalizationHookTimeoutError ? leaseUntil : null
      const failed = this.db
        .prepare(
          `UPDATE run_finalization_jobs
           SET state = 'retrying', last_error = ?, next_retry_at = ?, lease_until = ?,
               updated_at = ?
           WHERE run_id = ? AND attempt = ? AND state = 'running' AND lease_until = ?`,
        )
        .run(safeReason, nextRetryAt, retainedLease, failedAt, runId, attempt, leaseUntil)
      if (!failed.changes) return
      try {
        this.emitFinalizationUpdated(runId, attempt)
        const runEvent = this.events.appendRunEvent(runId, {
          kind: 'signal',
          text: `结果归档尚未完成，系统将自动重试（第 ${nextAttempt} 次）：${truncateText(reason, 400)}`,
          textEn: `Result finalization is pending and will retry automatically (attempt ${nextAttempt}): ${truncateText(reason, 400)}`,
        })
        this.updateRun(runId, {
          last_event: runEvent.text,
          last_event_en: runEvent.textEn,
          current_activity: runEvent.text,
          current_activity_en: runEvent.textEn,
        })
        this.emitRunUpdated(runId)
      } catch (visibilityError) {
        this.logger.warn(
          { err: visibilityError, runId },
          'Finalization failure was persisted but its live notification failed',
        )
      }
      this.logger.error(
        { err: error, runId, attempt: nextAttempt, nextRetryAt },
        'Collaboration finalize hook failed; retry scheduled',
      )
      this.recalculateMissionStatus(row.mission_id)
      this.scheduleFinalizationRetry(runId, attempt, delayMs)
      return
    }
    const completedAt = nowIso()
    let completed: { changes: number | bigint }
    try {
      completed = this.db.transaction(() => {
        const update = this.db
          .prepare(
            `UPDATE run_finalization_jobs
             SET state = 'completed', last_error = NULL, next_retry_at = NULL, lease_until = NULL,
                 completed_at = ?, updated_at = ?
             WHERE run_id = ? AND attempt = ? AND state = 'running' AND lease_until = ?`,
          )
          .run(completedAt, completedAt, runId, attempt, leaseUntil)
        if (update.changes) this.recalculateMissionStatus(row.mission_id)
        return update
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new FinalizationPersistenceError(reason, leaseUntil)
    }
    if (!completed.changes) return
    try {
      this.emitFinalizationUpdated(runId, attempt)
      if (nextAttempt > 1) {
        const runEvent = this.events.appendRunEvent(runId, {
          kind: 'signal',
          text: `结果归档已在第 ${nextAttempt} 次尝试时完成。`,
          textEn: `Result finalization completed on attempt ${nextAttempt}.`,
        })
        this.updateRun(runId, {
          last_event: runEvent.text,
          last_event_en: runEvent.textEn,
          current_activity: runEvent.text,
          current_activity_en: runEvent.textEn,
        })
        this.emitRunUpdated(runId)
      }
    } catch (visibilityError) {
      this.logger.warn(
        { err: visibilityError, runId },
        'Finalization completed but its live notification failed',
      )
    }
  }

  private recoverFinalizationJobs(): void {
    // A new RunManager owns no active hooks. Jobs left in `running` belong to
    // the previous process and become immediately claimable.
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE run_finalization_jobs
         SET state = 'retrying', lease_until = NULL,
             next_retry_at = COALESCE(next_retry_at, ?), updated_at = ?
         WHERE state = 'running'`,
      )
      .run(now, now)
    const jobs = this.db
      .prepare(
        `SELECT job.* FROM run_finalization_jobs job
         JOIN runs run ON run.id = job.run_id AND run.attempt = job.attempt
         WHERE job.state IN ('pending', 'retrying')
         ORDER BY job.updated_at, job.run_id`,
      )
      .all() as unknown as FinalizationJobRow[]
    for (const job of jobs) {
      void this.executeRunFinalization(job.run_id, Number(job.attempt)).catch((error) => {
        this.logger.error(
          { err: error, runId: job.run_id },
          'Unable to resume pending finalization after restart',
        )
      })
    }
  }

  /**
   * Older runs counted agent prose as failed tests (for example "the sandbox
   * failed"). Re-parse persisted logs once with the machine-summary gate so the
   * console reflects only real test summaries.
   */
  private repairHistoricalTestEvidence(): void {
    const rows = this.db
      .prepare(
        "SELECT id, log_path, evidence_json FROM runs WHERE log_path IS NOT NULL AND log_path <> ''",
      )
      .all() as Array<{ id: string; log_path: string; evidence_json: string }>
    for (const row of rows) {
      let text: string
      try {
        text = fs.readFileSync(row.log_path, 'utf8')
      } catch {
        continue
      }
      const summary = parseTestSummary(text.split(/\r?\n/))
      if (!summary.detected) continue
      const evidence = parseJson<RunEvidence>(row.evidence_json, emptyEvidence())
      if (
        evidence.testsPassed === summary.testsPassed &&
        evidence.testsFailed === summary.testsFailed &&
        evidence.testsSkipped === summary.testsSkipped
      ) {
        continue
      }
      evidence.testsPassed = summary.testsPassed
      evidence.testsFailed = summary.testsFailed
      evidence.testsSkipped = summary.testsSkipped
      this.db
        .prepare('UPDATE runs SET evidence_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(evidence), nowIso(), row.id)
    }
  }

  recoverStaleRuns(): void {
    this.repairHistoricalTestEvidence()
    const stale = this.db
      .prepare("SELECT * FROM runs WHERE state = 'running'")
      .all() as unknown as RunRow[]
    for (const row of stale) {
      const reason =
        '服务重启时运行仍在 running 状态，已标记失败；请人工检查后重试。'
      const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(row.started_at)) / 1000))
      this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE runs SET state = 'failed', ended_at = ?, elapsed_seconds = ?, pid = NULL,
             turn_state = CASE WHEN thread_id IS NOT NULL THEN 'failed' ELSE turn_state END,
             blocked_reason = ?, blocked_reason_en = ?, current_activity = ?,
             current_activity_en = ?, updated_at = ? WHERE id = ?`,
          )
          .run(nowIso(), elapsed, reason, reason, reason, reason, nowIso(), row.id)
        this.ensureFinalizationJob(row.id, row.attempt)
      })
      this.events.appendRunEvent(row.id, {
        kind: 'signal',
        text: reason,
        textEn: 'The server restarted while this run was active; it was marked failed.',
      })
      this.recalculateMissionStatus(row.mission_id)
    }
    this.clearStaleWriterLocks()
    this.recoverFinalizationJobs()
    this.syncHarnessQueues()
  }

  private clearStaleWriterLocks(): void {
    // A blocked writer waiting for human unlock approval is not a dead process
    // lock. Restarting the service must not silently approve it.
    const locked = this.db
      .prepare(`SELECT id, code, writer_lock FROM projects WHERE writer_lock IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM runs WHERE id = projects.writer_lock AND state = 'blocked')`)
      .all() as Array<{ id: string; code: string; writer_lock: string }>
    for (const project of locked) {
      const cleared = this.db
        .prepare('UPDATE projects SET writer_lock = NULL, last_activity = ?, updated_at = ? WHERE id = ? AND writer_lock = ?')
        .run(nowIso(), nowIso(), project.id, project.writer_lock)
      if (!cleared.changes) continue
      this.events.emit(
        'project.lock.changed',
        { projectId: project.id, code: project.code, writerLock: null, lastActivity: nowIso() },
        { projectId: project.id },
      )
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    for (const owner of this.coordinators.keys()) owner.abort()
    await Promise.allSettled([...this.coordinators.values()].map(slot => slot.done))
    for (const timer of this.finalizationTimers.values()) clearTimeout(timer)
    this.finalizationTimers.clear()
    // A start may be inside adapter.startRun and not have a handle yet.
    await Promise.allSettled(this.starting.values())
    const handles = [...this.activeHandles.entries()]
    await Promise.allSettled(handles.map(async ([runId, active]) => {
      if (this.stopRequests.has(runId)) return
      this.stopRequests.set(runId, {
        state: 'canceled',
        reason: '服务关闭，子进程已终止。',
        holdLock: false,
      })
      if (!this.finalizers.has(runId)) await active.handle.cancel()
    }))
    await Promise.allSettled(handles.map(([, active]) => active.handle.completion))
    const timeout = new Promise((resolve) => setTimeout(resolve, 5000).unref())
    await Promise.race([
      Promise.allSettled([
        ...this.activePipelines,
        ...this.finalizers.values(),
        ...this.activeFinalizations.values(),
      ]),
      timeout,
    ])
    const running = this.db
      .prepare("SELECT id, project_id, mission_id FROM runs WHERE state = 'running'")
      .all() as Array<{ id: string; project_id: string; mission_id: string }>
    for (const row of running) {
      this.updateRun(row.id, {
        state: 'failed',
        phase: '服务关闭',
        phase_en: 'Server shutdown',
        ended_at: nowIso(),
        pid: null,
        elapsed_seconds: 0,
        blocked_reason: '服务关闭时终止了运行。',
        blocked_reason_en: 'Run terminated during server shutdown.',
        current_activity: '服务关闭。',
        current_activity_en: 'Server shutdown.',
      })
      const shutdownRun = rawRun(this.db, row.id)
      if (shutdownRun) {
        this.db.transaction(() => this.ensureFinalizationJob(row.id, shutdownRun.attempt))
      }
      this.releaseWriterLock(row.id, row.project_id, 'shutdown')
      this.recalculateMissionStatus(row.mission_id)
    }
    this.clearStaleWriterLocks()
    for (const writer of this.logWriters.values()) await writer.close().catch(() => undefined)
    this.logWriters.clear()
  }
}

export function rowToRunEvent(row: RunEventRow): RunEvent {
  return {
    id: row.id,
    time: row.time,
    kind: row.kind,
    text: row.text,
    textEn: row.text_en,
    ...(row.detail ? { detail: row.detail } : {}),
    ...(row.detail_en ? { detailEn: row.detail_en } : {}),
    ...(row.tool ? { tool: row.tool } : {}),
  }
}

export function rowToStep(row: StepRow): NodeStep {
  return {
    id: row.id,
    label: row.label,
    labelEn: row.label_en,
    state: row.state,
    duration: row.duration,
    toolCalls: Number(row.tool_calls),
    summary: row.summary,
    summaryEn: row.summary_en,
  }
}

export function artifactMetadata(item: ArtifactItem): ArtifactItem {
  return { ...item, content: '' }
}

function buildAcceptanceChecks(
  state: RunState,
  diff: { filesTouched: number; insertions: number; deletions: number },
  summary: ReturnType<typeof parseTestSummary>,
): AcceptanceCheck[] {
  return [
    {
      id: 'workspace',
      label: '隔离工作区已建立',
      labelEn: 'Isolated workspace created',
      state: 'passed',
      note: '通过真实 Git Worktree 检查。',
      noteEn: 'Verified through the real Git worktree.',
    },
    {
      id: 'implementation',
      label: '存在可审阅变更',
      labelEn: 'Reviewable changes exist',
      state: diff.filesTouched > 0 ? 'passed' : 'blocked',
      note:
        diff.filesTouched > 0
          ? `${diff.filesTouched} 个文件，+${diff.insertions}/-${diff.deletions}。`
          : '没有检测到 Git Diff。',
      noteEn:
        diff.filesTouched > 0
          ? `${diff.filesTouched} files, +${diff.insertions}/-${diff.deletions}.`
          : 'No Git diff was detected.',
    },
    {
      id: 'tests',
      label: '测试证据通过',
      labelEn: 'Test evidence passed',
      state: summary.detected
        ? summary.testsFailed === 0 && summary.testsPassed > 0
          ? 'passed'
          : 'blocked'
        : 'pending',
      note: summary.detected ? summary.explanation : '未识别到测试摘要。',
      noteEn: summary.detected ? summary.explanation : 'No test summary was recognized.',
    },
    {
      id: 'human',
      label: '人工验收',
      labelEn: 'Human evidence acceptance',
      state: state === 'waiting' ? 'active' : 'pending',
      note: state === 'waiting' ? '等待验收证据。' : '未进入人工验收。',
      noteEn: state === 'waiting' ? 'Waiting for evidence acceptance.' : 'Human acceptance not started.',
    },
  ]
}
