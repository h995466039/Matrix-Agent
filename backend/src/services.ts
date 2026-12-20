import type {
  AcceptanceGate,
  Approval,
  ApprovalState,
  CoordinatorConfig,
  Harness,
  Mission,
  MissionAnalysis,
  MissionDelivery,
  MissionDependency,
  MissionIntent,
  MissionPhase,
  MissionRelation,
  MissionStatus,
  MissionThread,
  Project,
  RiskLevel,
  Run,
} from './types.js'
import type { RelayDatabase } from './db.js'
import { isTerminalRunState } from './run-state.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus } from './events.js'
import type { RunManager, RunView } from './run-manager.js'
import { defaultCoordinator } from './coordinator-defaults.js'
import { loadDeliveries } from './collaboration/delivery.js'
import { assertAssignmentEditable } from './assignment-gates.js'
import { loadDispatchHolds } from './collaboration/dispatch-control.js'
import { ApiError, notFound } from './errors.js'
import { inspectProjectRepository, readProjectGitState } from './git.js'
import { validateAndCreateWorktreeRoot } from './safety.js'
import { makeId, nowIso, parseJson, sha256 } from './util.js'

interface ProjectRow {
  id: string
  code: string
  name: string
  name_en: string
  path: string
  branch: string
  writer_lock: string | null
  allowed_harnesses_json: string
  default_agent_id: string | null
  worktree_root: string
  auto_cross_review: number
  policy: string
  policy_en: string
  last_commit: string
  last_activity: string
  created_at: string
  updated_at: string
}

interface MissionRow {
  id: string
  managed: number
  code: string
  name: string
  name_en: string
  status: MissionStatus
  phase: MissionPhase | null
  intent: MissionIntent | null
  summary: string
  summary_en: string
  brief: string
  brief_en: string
  owner: string
  owner_en: string | null
  updated_at: string
  space_id: string | null
  project_ids_json: string
  dependencies_json: string
  analysis_json: string | null
  gates_json: string
  coordinator_json: string
  created_at: string
}

interface ApprovalRow {
  id: string
  run_id: string
  mission_id: string
  project_code: string
  requested_by: Harness
  risk: RiskLevel
  state: ApprovalState
  title: string
  title_en: string
  requested_action: string
  requested_action_en: string
  rationale: string
  rationale_en: string
  evidence_json: string
  evidence_en_json: string
  trigger_type: string
  holder_attempt: number | null
  requested_at: string
  decided_at: string | null
  decision_note: string | null
}

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    nameEn: row.name_en,
    path: row.path,
    branch: row.branch,
    writerLock: row.writer_lock,
    allowedHarnesses: parseJson<Harness[]>(row.allowed_harnesses_json, []),
    lastCommit: row.last_commit,
    lastActivity: row.last_activity,
    policy: row.policy,
    policyEn: row.policy_en,
    worktreeRoot: row.worktree_root,
    autoCrossReview: Number(row.auto_cross_review) === 1,
    ...(row.default_agent_id ? { agentId: row.default_agent_id } : {}),
  }
}

function rowToApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    title: row.title,
    titleEn: row.title_en,
    runId: row.run_id,
    missionId: row.mission_id,
    projectCode: row.project_code,
    requestedBy: row.requested_by,
    triggerType: row.trigger_type,
    ...(row.holder_attempt != null ? { holderAttempt: Number(row.holder_attempt) } : {}),
    risk: row.risk,
    state: row.state,
    requestedAction: row.requested_action,
    requestedActionEn: row.requested_action_en,
    rationale: row.rationale,
    rationaleEn: row.rationale_en,
    requestedAt: row.requested_at,
    evidence: parseJson<string[]>(row.evidence_json, []),
    evidenceEn: parseJson<string[]>(row.evidence_en_json, []),
  }
}

function dedupeHarnesses(harnesses: Harness[]): Harness[] {
  const unique = Array.from(new Set(harnesses))
  if (unique.length === 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '仓库至少必须允许一个 Harness。',
      'A project must allow at least one harness.',
    )
  }
  return unique
}

function lockConflict(projectId: string, runId: string | null): ApiError {
  return new ApiError(
    409,
    'WRITER_LOCK_CONFLICT',
    '持锁回合、尝试或审批策略已变化，请刷新后重新核对。',
    'The lock holder, attempt or approval policy changed. Refresh and verify again.',
    { projectId, runId },
  )
}

function checkedHolder(db: RelayDatabase, projectId: string, runId: string, attempt?: number | null) {
  const holder = db.prepare(
    `SELECT runs.attempt, runs.state FROM runs JOIN projects ON projects.id = runs.project_id
     WHERE projects.id = ? AND projects.writer_lock = runs.id AND runs.id = ?`,
  ).get(projectId, runId) as { attempt: number; state: Run['state'] } | undefined
  if (!holder || (attempt !== undefined && holder.attempt !== attempt)) throw lockConflict(projectId, runId)
  return holder
}

export class ProjectService {
  private readonly unlocking = new Set<string>()
  private readonly gitStateCache = new Map<
    string,
    { at: number; branch: string; commit: string }
  >()

  constructor(
    private readonly db: RelayDatabase,
    private readonly env: RuntimeEnvironment,
    private readonly config: ConfigService,
    private readonly events: EventBus,
    private readonly runs: RunManager,
  ) {}

  async list(refreshGit = true): Promise<Project[]> {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC')
      .all() as unknown as ProjectRow[]
    if (!refreshGit) return rows.map(rowToProject)
    const items: Project[] = []
    for (const row of rows) {
      const cached = this.gitStateCache.get(row.id)
      const live =
        cached && Date.now() - cached.at < 5_000
          ? cached
          : await readProjectGitState(row.path)
      if (live) {
        this.gitStateCache.set(row.id, {
          at: Date.now(),
          branch: live.branch,
          commit: live.commit,
        })
        if (live.branch !== row.branch || live.commit !== row.last_commit) {
          const updatedAt = nowIso()
          this.db
            .prepare('UPDATE projects SET branch = ?, last_commit = ?, updated_at = ? WHERE id = ?')
            .run(live.branch, live.commit, updatedAt, row.id)
          row.branch = live.branch
          row.last_commit = live.commit
        }
      }
      items.push(rowToProject(row))
    }
    return items
  }

  get(projectId: string): Project {
    const row = this.raw(projectId)
    if (!row) throw notFound('仓库', projectId)
    return rowToProject(row)
  }

  getByCode(code: string): Project | undefined {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE code = ?')
      .get(code) as unknown as ProjectRow | undefined
    return row ? rowToProject(row) : undefined
  }

  async register(input: {
    code: string
    name: string
    nameEn?: string
    path: string
    allowedHarnesses: Harness[]
    worktreeRoot?: string
    autoCrossReview?: boolean
    policy?: string
    policyEn?: string
  }): Promise<Project> {
    const code = input.code.trim().toUpperCase()
    if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '仓库 code 仅允许 2-32 位字母、数字、下划线或连字符。',
        'Project code must be 2-32 alphanumeric, underscore, or hyphen characters.',
        { code: input.code },
      )
    }
    const existing = this.db
      .prepare('SELECT id FROM projects WHERE lower(code) = lower(?)')
      .get(code) as { id: string } | undefined
    if (existing) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `仓库 code ${code} 已存在。`,
        `Project code ${code} already exists.`,
        { code },
      )
    }
    const allowedHarnesses = dedupeHarnesses(input.allowedHarnesses)
    const gitInfo = await inspectProjectRepository(input.path)
    const currentConfig = this.config.get()
    const worktreeRoot = validateAndCreateWorktreeRoot(
      input.worktreeRoot?.trim() || currentConfig.worktreeRoot,
      this.env.allowedWorktreeRoots,
      gitInfo.path,
    )
    const existingPath = this.db
      .prepare('SELECT id, code FROM projects WHERE lower(path) = lower(?)')
      .get(gitInfo.path) as { id: string; code: string } | undefined
    if (existingPath) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `该 Git 仓库已由 ${existingPath.code} 注册。`,
        `This Git repository is already registered as ${existingPath.code}.`,
        { path: gitInfo.path, existingProjectId: existingPath.id, existingCode: existingPath.code },
      )
    }
    const id = makeId('PRJ')
    const now = nowIso()
    const policy = input.policy?.trim() || '单写者隔离工作区策略。'
    const policyEn = input.policyEn?.trim() || input.policy?.trim() || 'One-writer isolated worktree policy.'
    this.db
      .prepare(
        `INSERT INTO projects(
          id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
          worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        code,
        input.name.trim(),
        input.nameEn?.trim() || input.name.trim(),
        gitInfo.path,
        gitInfo.branch,
        JSON.stringify(allowedHarnesses),
        worktreeRoot,
        input.autoCrossReview ? 1 : 0,
        policy,
        policyEn,
        gitInfo.commit,
        now,
        now,
        now,
      )
    const project = this.get(id)
    this.gitStateCache.set(id, {
      at: Date.now(),
      branch: gitInfo.branch,
      commit: gitInfo.commit,
    })
    this.events.emit('project.created', project, { projectId: project.id })
    this.events.emitTicker({
      code: project.code,
      text: `已注册仓库 ${project.code}（${project.branch}）。`,
      textEn: `Registered project ${project.code} (${project.branch}).`,
      projectId: project.id,
    })
    return project
  }

  update(
    projectId: string,
    patch: {
      allowedHarnesses?: Harness[]
      autoCrossReview?: boolean
      worktreeRoot?: string
      policy?: string
      policyEn?: string
      agentId?: string | null
    },
  ): Project {
    const row = this.raw(projectId)
    if (!row) throw notFound('仓库', projectId)
    const allowedHarnesses =
      patch.allowedHarnesses !== undefined
        ? dedupeHarnesses(patch.allowedHarnesses)
        : parseJson<Harness[]>(row.allowed_harnesses_json, [])
    const worktreeRoot =
      patch.worktreeRoot !== undefined
        ? validateAndCreateWorktreeRoot(
            patch.worktreeRoot,
            this.env.allowedWorktreeRoots,
            row.path,
          )
        : row.worktree_root
    const autoCrossReview =
      patch.autoCrossReview !== undefined ? (patch.autoCrossReview ? 1 : 0) : Number(row.auto_cross_review)
    const policy = patch.policy !== undefined ? patch.policy.trim() : row.policy
    const policyEn =
      patch.policyEn !== undefined
        ? patch.policyEn.trim()
        : patch.policy !== undefined
          ? patch.policy.trim()
          : row.policy_en
    let defaultAgentId = patch.agentId !== undefined ? patch.agentId : row.default_agent_id
    if (defaultAgentId) {
      const agent = this.db
        .prepare('SELECT id, enabled FROM custom_agents WHERE id = ?')
        .get(defaultAgentId) as { id: string; enabled: number } | undefined
      if (!agent) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库智能体档案不存在。', 'Repository agent was not found.', {
          agentId: defaultAgentId,
        })
      }
      if (Number(agent.enabled) !== 1) {
        throw new ApiError(
          409,
          'AGENT_DISABLED',
          '该仓库智能体档案已停用。',
          'This repository agent profile is disabled.',
          { agentId: defaultAgentId },
        )
      }
    }
    if (defaultAgentId === '') defaultAgentId = null
    const updatedAt = nowIso()
    this.db
      .prepare(
        `UPDATE projects SET allowed_harnesses_json = ?, auto_cross_review = ?, worktree_root = ?,
         policy = ?, policy_en = ?, default_agent_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(allowedHarnesses),
        autoCrossReview,
        worktreeRoot,
        policy,
        policyEn,
        defaultAgentId,
        updatedAt,
        projectId,
      )
    return this.get(projectId)
  }

  async requestUnlock(
    projectId: string,
    input: {
      force?: boolean
      reason?: string
      expectedHolderRunId?: string
      expectedAttempt?: number
      expectedApprovalRequired?: boolean
    },
    approvals: ApprovalService,
  ): Promise<{ project: Project; approvalCreated?: Approval }> {
    const row = this.raw(projectId)
    if (!row) throw notFound('仓库', projectId)
    if (input.expectedHolderRunId !== undefined && input.expectedHolderRunId !== row.writer_lock) {
      throw lockConflict(projectId, row.writer_lock)
    }
    if (!row.writer_lock) {
      return { project: rowToProject(row) }
    }
    const holderRunId = row.writer_lock
    const holder = checkedHolder(this.db, projectId, holderRunId, input.expectedAttempt)
    const reason = input.reason?.trim() || '人工申请释放仓库写锁。'
    const force = input.force === true
    const approvalRequired = this.config.approvalRequired('lockRelease')
    if (this.unlocking.has(projectId) || (force && input.expectedApprovalRequired !== undefined && input.expectedApprovalRequired !== approvalRequired)) {
      throw lockConflict(projectId, holderRunId)
    }

    if (force) {
      const existingPending = this.db
        .prepare(
          `SELECT id FROM approvals WHERE run_id = ? AND holder_attempt = ? AND trigger_type = 'lockRelease' AND state = 'pending'`,
        )
        .get(holderRunId, holder.attempt) as { id: string } | undefined
      if (existingPending) {
        throw new ApiError(
          409,
          'APPROVAL_ALREADY_PENDING',
          '该仓库写锁已有待处理的解锁审批单。',
          'An unlock approval request is already pending for this writer lock.',
          { projectId, runId: holderRunId, approvalId: existingPending.id },
        )
      }
      this.unlocking.add(projectId)
      try {
        if (approvalRequired) {
          const run = await this.runs.suspendForApproval(holderRunId, `等待写锁强制释放审批：${reason}`)
          if (run.attempt !== holder.attempt) throw lockConflict(projectId, holderRunId)
          const approval = approvals.createLockReleaseApproval({ project: this.get(projectId), run, reason })
          return { project: this.get(projectId), approvalCreated: approval }
        }
        if (!isTerminalRunState(holder.state)) {
          await this.runs.cancelRun(holderRunId, `强制释放写锁：${reason}`)
        }
        if (this.raw(projectId)?.writer_lock === holderRunId) {
          const stopped = checkedHolder(this.db, projectId, holderRunId, holder.attempt)
          if (!isTerminalRunState(stopped.state)) throw lockConflict(projectId, holderRunId)
          this.runs.releaseWriterLock(holderRunId, projectId, `force unlock: ${reason}`)
        }
        return { project: this.get(projectId) }
      } finally {
        this.unlocking.delete(projectId)
      }
    }

    if (isTerminalRunState(holder.state)) {
      this.runs.releaseWriterLock(holderRunId, projectId, reason)
      return { project: this.get(projectId) }
    }
    throw new ApiError(
      409,
      'WRITER_LOCK_CONFLICT',
      `仓库写锁由活跃运行 ${holderRunId} 持有；如需强制解锁请传入 force=true。`,
      `Writer lock is held by active run ${holderRunId}; pass force=true to request a forced unlock.`,
      { projectId, writerLock: holderRunId, runState: holder.state },
    )
  }

  private raw(projectId: string): ProjectRow | undefined {
    return this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as unknown as ProjectRow | undefined
  }
}

interface ThreadHydrationRow {
  id: string
  mission_id: string
  project_id: string
  project_code: string
  project_name: string
  role: string
  harness: Harness
  session_id: string | null
  state: string
  initial_task: string
  current_goal: string
  goal_completed: number
  worktree: string | null
  branch: string | null
  last_seen_seq: number
  turn_budget: number
  round_grants: number
  agent_id: string | null
  created_at: string
  updated_at: string
}

interface RelationHydrationRow {
  id: string
  mission_id: string
  from_project_code: string
  to_project_code: string
  relation_type: MissionRelation['type']
  topic: string
  detail: string
  source: MissionRelation['source']
  confidence: number
  state: MissionRelation['state']
  created_at: string
  updated_at: string
}

interface MissionHydrationContext {
  holds: ReturnType<typeof loadDispatchHolds>
  running: Map<string, number>
  queued: Map<string, number>
  questions: Map<string, number>
  deliveries: Map<string, MissionDelivery>
  activeRuns: Map<string, number>
  blockedRuns: Map<string, number>
  pendingApprovals: Map<string, number>
  threads: Map<string, MissionThread[]>
  relations: Map<string, MissionRelation[]>
}

function mapHydrationThread(thread: ThreadHydrationRow): MissionThread {
  return {
    id: thread.id,
    missionId: thread.mission_id,
    projectId: thread.project_id,
    projectCode: thread.project_code,
    projectName: thread.project_name,
    role: thread.role,
    harness: thread.harness,
    ...(thread.session_id ? { sessionId: thread.session_id } : {}),
    state:
      thread.state === 'pending_dependency'
        ? 'waiting_dependency'
        : (thread.state as MissionThread['state']),
    initialTask: thread.initial_task,
    currentGoal: thread.current_goal,
    goalCompleted: Number(thread.goal_completed) === 1,
    ...(thread.worktree ? { worktree: thread.worktree } : {}),
    ...(thread.branch ? { branch: thread.branch } : {}),
    lastSeenSeq: Number(thread.last_seen_seq),
    turnBudget: Number(thread.turn_budget),
    roundGrants: Number(thread.round_grants),
    ...(thread.agent_id ? { agentId: thread.agent_id } : {}),
    createdAt: thread.created_at,
    updatedAt: thread.updated_at,
  }
}

function mapHydrationRelation(relation: RelationHydrationRow): MissionRelation {
  return {
    id: relation.id,
    missionId: relation.mission_id,
    fromProjectCode: relation.from_project_code,
    toProjectCode: relation.to_project_code,
    type: relation.relation_type,
    topic: relation.topic,
    detail: relation.detail,
    source: relation.source,
    confidence: Number(relation.confidence),
    state: relation.state,
    createdAt: relation.created_at,
    updatedAt: relation.updated_at,
  }
}

function chunkIds(ids: string[], size = 400): string[][] {
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += size) {
    chunks.push(ids.slice(index, index + size))
  }
  return chunks
}

export class MissionService {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
    private readonly runs: RunManager,
  ) {}

  list(filters: { status?: MissionStatus; q?: string; spaceId?: string } = {}): Mission[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filters.status) {
      clauses.push('status = ?')
      params.push(filters.status)
    }
    if (filters.spaceId) {
      clauses.push('space_id = ?')
      params.push(filters.spaceId)
    }
    if (filters.q) {
      const like = `%${filters.q.trim().toLowerCase()}%`
      clauses.push('(lower(name) LIKE ? OR lower(code) LIKE ? OR lower(brief) LIKE ? OR lower(owner) LIKE ?)')
      params.push(like, like, like, like)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT *, EXISTS(SELECT 1 FROM coordinator_sessions WHERE mission_id = missions.id) AS managed
        FROM missions ${where} ORDER BY updated_at DESC`)
      .all(...params) as unknown as MissionRow[]
    const context = this.loadHydrationContext(rows.map((row) => row.id))
    return rows.map((row) => this.summarizeMission(this.hydrateMission(row, context)))
  }

  /**
   * Shell/list payloads keep analysis counts and plan participants but omit
   * per-repository detail. The task cockpit fetches the full snapshot, so the
   * bootstrap response stays small as collaboration history grows.
   */
  private summarizeMission(mission: Mission): Mission {
    const reports = mission.analysis.reports.map((report) => ({
      ...report,
      scope: [],
      interfaces: [],
      steps: [],
      relations: [],
      questions: [],
      risks: [],
    }))
    return {
      ...mission,
      analysis: {
        ...mission.analysis,
        reports,
        ...(mission.analysis.plan
          ? {
              plan: {
                ...mission.analysis.plan,
                interfaces: [],
              },
            }
          : {}),
      },
    }
  }

  get(missionId: string): { mission: Mission; runs: RunView[] } {
    const row = this.raw(missionId)
    if (!row) throw notFound('任务', missionId)
    return {
      mission: this.hydrateMission(row),
      runs: this.runs.listRunsForMission(missionId),
    }
  }

  getMissionOnly(missionId: string): Mission {
    return this.getMissionWithDelivery(missionId).mission
  }

  getMissionWithDelivery(missionId: string): { mission: Mission; delivery?: MissionDelivery } {
    const row = this.raw(missionId)
    if (!row) throw notFound('任务', missionId)
    const context = this.loadHydrationContext([missionId])
    return { mission: this.hydrateMission(row, context), delivery: context.deliveries.get(missionId) }
  }

  create(input: {
    name: string
    nameEn?: string
    owner: string
    ownerEn?: string
    projectIds: string[]
    brief: string
    briefEn?: string
    summary?: string
    summaryEn?: string
    spaceId?: string
    intent?: MissionIntent
  }): Mission {
    const name = input.name.trim()
    const owner = input.owner.trim()
    const brief = input.brief.trim()
    const uniqueProjectIds = Array.from(new Set(input.projectIds.map((id) => id.trim()).filter(Boolean)))
    if (!name || !owner || !brief || uniqueProjectIds.length === 0) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '任务名称、负责人、简报及至少一个仓库为必填项。',
        'Mission name, owner, brief, and at least one project are required.',
      )
    }
    const foundProjects = uniqueProjectIds.map((projectId) => {
      const row = this.db
        .prepare('SELECT id, code, name FROM projects WHERE id = ?')
        .get(projectId) as { id: string; code: string; name: string } | undefined
      if (!row) {
        throw new ApiError(
          404,
          'RESOURCE_NOT_FOUND',
          `仓库 ${projectId} 不存在。`,
          `Project ${projectId} was not found.`,
          { projectId },
        )
      }
      return row
    })
    const id = makeId('MSN')
    const code = id
    const now = nowIso()
    const summary = input.summary?.trim() || `${foundProjects.map((item) => item.code).join(' / ')} 协作任务`
    const summaryEn =
      input.summaryEn?.trim() ||
      input.summary?.trim() ||
      `Cross-repo mission across ${foundProjects.map((item) => item.code).join(', ')}`
    const defaultGates: AcceptanceGate[] = [
      {
        id: 'gate-workspace',
        label: '隔离工作区与 Diff 证据',
        labelEn: 'Isolated worktree & diff evidence',
        detail: '所有派发运行在独立 Worktree 执行并归档补丁与日志。',
        detailEn: 'All dispatched runs execute in isolated worktrees with archived patches and logs.',
        state: 'pending',
      },
      {
        id: 'gate-verification',
        label: '验证与人工验收',
        labelEn: 'Verification & human acceptance',
        detail: '全部关联运行无失败测试且不存在待处理阻断审批。',
        detailEn: 'All linked runs have passing verification and no pending blocking approvals.',
        state: 'pending',
      },
    ]
    this.db
      .prepare(
        `INSERT INTO missions(
          id, code, name, name_en, status, intent, phase, summary, summary_en, brief, brief_en,
          owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json, gates_json,
          coordinator_json, created_at
        ) VALUES (?, ?, ?, ?, 'planned', ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
      )
      .run(
        id,
        code,
        name,
        input.nameEn?.trim() || name,
        input.intent ?? 'build',
        summary,
        summaryEn,
        brief,
        input.briefEn?.trim() || brief,
        owner,
        input.ownerEn?.trim() || owner,
        now,
        input.spaceId ?? null,
        JSON.stringify(uniqueProjectIds),
        JSON.stringify(defaultGates),
        JSON.stringify(defaultCoordinator()),
        now,
      )
    const mission = this.getMissionOnly(id)
    this.events.emitTicker({
      code: mission.code,
      text: `新建协作任务：${mission.name}`,
      textEn: `Created mission: ${mission.nameEn}`,
      missionId: mission.id,
    })
    return mission
  }

  update(
    missionId: string,
    patch: {
      status?: MissionStatus
      intent?: MissionIntent
      brief?: string
      briefEn?: string
      summary?: string
      summaryEn?: string
      dependencies?: MissionDependency[]
      gates?: AcceptanceGate[]
    },
  ): Mission {
    const row = this.raw(missionId)
    if (!row) throw notFound('任务', missionId)
    if (row.managed && Object.keys(patch).length) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '托管任务不支持直接改写目标或状态，请通过主会话操作。',
        'Managed missions cannot be patched directly. Use the coordinator conversation.')
    }
    const now = nowIso()
    const status = patch.status ?? row.status
    const intent = patch.intent ?? row.intent ?? 'build'
    const brief = patch.brief !== undefined ? patch.brief.trim() : row.brief
    if (intent !== row.intent || brief !== row.brief) assertAssignmentEditable(this.db, missionId)
    const briefEn =
      patch.briefEn !== undefined
        ? patch.briefEn.trim()
        : patch.brief !== undefined
          ? patch.brief.trim()
          : row.brief_en
    const summary = patch.summary !== undefined ? patch.summary.trim() : row.summary
    const summaryEn =
      patch.summaryEn !== undefined
        ? patch.summaryEn.trim()
        : patch.summary !== undefined
          ? patch.summary.trim()
          : row.summary_en
    const dependenciesJson =
      patch.dependencies !== undefined ? JSON.stringify(patch.dependencies) : row.dependencies_json
    const gatesJson = patch.gates !== undefined ? JSON.stringify(patch.gates) : row.gates_json
    this.db
      .prepare(
        `UPDATE missions SET status = ?, intent = ?, brief = ?, brief_en = ?, summary = ?, summary_en = ?,
         dependencies_json = ?, gates_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, intent, brief, briefEn, summary, summaryEn, dependenciesJson, gatesJson, now, missionId)
    return this.getMissionOnly(missionId)
  }

  private raw(missionId: string): MissionRow | undefined {
    return this.db
      .prepare('SELECT *, EXISTS(SELECT 1 FROM coordinator_sessions WHERE mission_id = missions.id) AS managed FROM missions WHERE id = ?')
      .get(missionId) as unknown as MissionRow | undefined
  }

  private loadHydrationContext(missionIds: string[]): MissionHydrationContext {
    const context: MissionHydrationContext = {
      holds: new Map(), running: new Map(), queued: new Map(), questions: new Map(),
      deliveries: new Map(),
      activeRuns: new Map(),
      blockedRuns: new Map(),
      pendingApprovals: new Map(),
      threads: new Map(),
      relations: new Map(),
    }
    if (missionIds.length === 0) return context

    for (const ids of chunkIds(missionIds)) {
      const placeholders = ids.map(() => '?').join(',')
      for (const [id, hold] of loadDispatchHolds(this.db, ids)) context.holds.set(id, hold)
      const questions = this.db.prepare(`SELECT mission_id, COUNT(*) AS count FROM mission_messages
        WHERE mission_id IN (${placeholders}) AND type = 'question' AND state = 'pending' GROUP BY mission_id`)
        .all(...ids) as Array<{ mission_id: string; count: number }>
      for (const row of questions) context.questions.set(row.mission_id, Number(row.count))
      const activeRows = this.db
        .prepare(
          `SELECT mission_id, COUNT(*) AS count, SUM(state = 'running') AS running, SUM(state = 'queued') AS queued FROM runs
           WHERE mission_id IN (${placeholders})
             AND state IN ('running','queued','waiting','paused')
           GROUP BY mission_id`,
        )
        .all(...ids) as Array<{ mission_id: string; count: number; running: number; queued: number }>
      for (const row of activeRows) {
        context.running.set(row.mission_id, Number(row.running))
        context.queued.set(row.mission_id, Number(row.queued))
        context.activeRuns.set(row.mission_id, Number(row.count))
      }

      const blockedRows = this.db
        .prepare(
          `SELECT mission_id, COUNT(*) AS count FROM runs
           WHERE mission_id IN (${placeholders}) AND state IN ('blocked','failed')
           GROUP BY mission_id`,
        )
        .all(...ids) as Array<{ mission_id: string; count: number }>
      for (const row of blockedRows) {
        context.blockedRuns.set(row.mission_id, Number(row.count))
      }

      const approvalRows = this.db
        .prepare(
          `SELECT mission_id, COUNT(*) AS count FROM approvals
           WHERE mission_id IN (${placeholders}) AND state = 'pending'
           GROUP BY mission_id`,
        )
        .all(...ids) as Array<{ mission_id: string; count: number }>
      for (const row of approvalRows) {
        context.pendingApprovals.set(row.mission_id, Number(row.count))
      }

      const threadRows = this.db
        .prepare(
          `SELECT t.*, p.code AS project_code, p.name AS project_name
           FROM mission_threads t JOIN projects p ON p.id = t.project_id
           WHERE t.mission_id IN (${placeholders})
           ORDER BY t.created_at ASC`,
        )
        .all(...ids) as unknown as ThreadHydrationRow[]
      for (const row of threadRows) {
        const list = context.threads.get(row.mission_id) ?? []
        list.push(mapHydrationThread(row))
        context.threads.set(row.mission_id, list)
      }

      for (const [id, delivery] of loadDeliveries(this.db, ids)) {
        if (delivery.state === 'pending' && (
          context.activeRuns.has(id) || context.pendingApprovals.has(id) ||
          context.threads.get(id)?.some((thread) =>
            ['active', 'waiting_dependency', 'waiting_reply', 'escalated', 'review'].includes(thread.state),
          )
        )) continue
        context.deliveries.set(id, delivery)
      }

      const relationRows = this.db
        .prepare(
          `SELECT * FROM mission_relations
           WHERE mission_id IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(...ids) as unknown as RelationHydrationRow[]
      for (const row of relationRows) {
        const list = context.relations.get(row.mission_id) ?? []
        list.push(mapHydrationRelation(row))
        context.relations.set(row.mission_id, list)
      }
    }

    return context
  }

  private hydrateMission(
    row: MissionRow,
    context?: MissionHydrationContext,
  ): Mission {
    const hydrated = context ?? this.loadHydrationContext([row.id])
    const threads = hydrated.threads.get(row.id) ?? []
    const relations = hydrated.relations.get(row.id) ?? []
    const storedCoordinator = parseJson<Partial<CoordinatorConfig>>(
      row.coordinator_json,
      {},
    )
    const coordinator: CoordinatorConfig = {
      ...defaultCoordinator(),
      ...storedCoordinator,
      provider: storedCoordinator.provider ?? '',
      model: storedCoordinator.model ?? '',
      reasoningEffort: storedCoordinator.reasoningEffort ?? '',
      instructions:
        storedCoordinator.instructions ?? defaultCoordinator().instructions,
      history: Array.isArray(storedCoordinator.history)
        ? storedCoordinator.history
        : [],
    }
    const analysis = parseJson<Partial<MissionAnalysis>>(row.analysis_json, {})
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      nameEn: row.name_en,
      ...(row.managed ? { managed: true } : {}),
      status: row.status,
      phase: (row.phase ?? 'draft') as MissionPhase,
      intent: (row.intent ?? 'build') as MissionIntent,
      summary: row.summary,
      summaryEn: row.summary_en,
      brief: row.brief,
      briefEn: row.brief_en,
      owner: row.owner,
      ...(row.owner_en ? { ownerEn: row.owner_en } : {}),
      updated: row.updated_at,
      ...(row.space_id ? { spaceId: row.space_id } : {}),
      projectIds: parseJson<string[]>(row.project_ids_json, []),
      deliveryState: hydrated.deliveries.get(row.id)?.state,
      dispatchHold: row.phase === 'completed' || row.phase === 'canceled' ? undefined : hydrated.holds.get(row.id),
      runningTurns: hydrated.running.get(row.id) ?? 0,
      queuedTurns: hydrated.queued.get(row.id) ?? 0,
      openQuestions: hydrated.questions.get(row.id) ?? 0,
      activeRuns: hydrated.activeRuns.get(row.id) ?? 0,
      blockedItems:
        (row.phase === 'completed' || row.phase === 'canceled' ? 0 : hydrated.blockedRuns.get(row.id) ?? 0) +
        (hydrated.pendingApprovals.get(row.id) ?? 0),
      dependencies: parseJson<MissionDependency[]>(row.dependencies_json, []),
      coordinator,
      analysis: {
        state: analysis.state ?? 'idle',
        candidates: Array.isArray(analysis.candidates) ? analysis.candidates : [],
        reports: Array.isArray(analysis.reports) ? analysis.reports : [],
        ...(analysis.plan ? { plan: analysis.plan } : {}),
        ...(analysis.reason ? { reason: analysis.reason } : {}),
        ...(analysis.coordinatorDecision
          ? { coordinatorDecision: analysis.coordinatorDecision }
          : {}),
        ...(analysis.updatedAt ? { updatedAt: analysis.updatedAt } : {}),
      },
      gates: parseJson<AcceptanceGate[]>(row.gates_json, []),
      threads,
      relations,
    }
  }
}

export class ApprovalService {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
    private readonly runs: RunManager,
    private readonly missions: MissionService,
    private readonly projects: ProjectService,
  ) {}

  list(filters: { state?: 'pending' | 'resolved' | 'all'; missionId?: string } = {}): {
    items: Approval[]
    pendingCount: number
  } {
    const clauses: string[] = []
    const params: string[] = []
    if (filters.state === 'pending') {
      clauses.push("state = 'pending'")
    } else if (filters.state === 'resolved') {
      clauses.push("state IN ('approved','rejected')")
    }
    if (filters.missionId) {
      clauses.push('mission_id = ?')
      params.push(filters.missionId)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at DESC`)
      .all(...params) as unknown as ApprovalRow[]
    const pendingClause = filters.missionId ? "WHERE state = 'pending' AND mission_id = ?" : "WHERE state = 'pending'"
    const pendingRow = (
      filters.missionId
        ? this.db.prepare(`SELECT COUNT(*) AS count FROM approvals ${pendingClause}`).get(filters.missionId)
        : this.db.prepare(`SELECT COUNT(*) AS count FROM approvals ${pendingClause}`).get()
    ) as { count: number }
    return {
      items: rows.map(rowToApproval),
      pendingCount: Number(pendingRow.count),
    }
  }

  get(approvalId: string): { approval: Approval; run?: RunView } {
    const row = this.raw(approvalId)
    if (!row) throw notFound('审批单', approvalId)
    let run: RunView | undefined
    try {
      run = this.runs.getRunView(row.run_id)
    } catch {
      run = undefined
    }
    return { approval: rowToApproval(row), ...(run ? { run } : {}) }
  }

  createRiskApproval(input: {
    run: Run
    project: { id: string; code: string; path: string }
    trigger: 'contractChange' | 'stagePromote' | 'externalPush'
    reason: string
    evidence: string[]
    evidenceEn: string[]
  }): Approval {
    const existing = this.db
      .prepare(
        `SELECT * FROM approvals WHERE run_id = ? AND trigger_type = ? AND state = 'pending' LIMIT 1`,
      )
      .get(input.run.id, input.trigger) as unknown as ApprovalRow | undefined
    if (existing) return rowToApproval(existing)
    const labels = {
      contractChange: ['跨仓契约变更审批', 'Cross-repo contract change approval'],
      stagePromote: ['预发晋升审批', 'Stage promotion approval'],
      externalPush: ['外部推送审批', 'External push approval'],
    } as const
    const actions = {
      contractChange: [
        `确认 ${input.run.id} 对跨仓契约的变更`,
        `Confirm contract changes produced by ${input.run.id}`,
      ],
      stagePromote: [
        `确认 ${input.run.id} 的预发/生产晋升操作`,
        `Confirm the stage/production promotion from ${input.run.id}`,
      ],
      externalPush: [
        `确认 ${input.run.id} 的外部推送操作`,
        `Confirm the external push performed by ${input.run.id}`,
      ],
    } as const
    const id = makeId('APR')
    const requestedAt = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO approvals(
            id, run_id, mission_id, project_code, requested_by, risk, state,
            title, title_en, requested_action, requested_action_en, rationale, rationale_en,
            evidence_json, evidence_en_json, trigger_type, requested_at
          ) VALUES (?, ?, ?, ?, ?, 'high', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.run.id,
          input.run.missionId,
          input.project.code,
          input.run.harness,
          labels[input.trigger][0],
          labels[input.trigger][1],
          actions[input.trigger][0],
          actions[input.trigger][1],
          input.reason,
          input.reason,
          JSON.stringify(input.evidence),
          JSON.stringify(input.evidenceEn),
          input.trigger,
          requestedAt,
        )
      this.updateMissionBlockedState(input.run.missionId, true, input.project.code)
    })
    const approval = rowToApproval(this.raw(id)!)
    this.events.emit(
      'approval.created',
      { approval, runId: input.run.id },
      { runId: input.run.id, missionId: input.run.missionId, projectId: input.project.id },
    )
    this.events.emitTicker({
      code: id,
      text: `高风险审批已创建：${labels[input.trigger][0]}`,
      textEn: `High-risk approval created: ${labels[input.trigger][1]}`,
      runId: input.run.id,
      missionId: input.run.missionId,
      projectId: input.project.id,
    })
    return approval
  }

  createLockReleaseApproval(input: { project: Project; run: RunView; reason: string }): Approval {
    const id = makeId('APR')
    const requestedAt = nowIso()
    const title = `释放 ${input.project.code} 写锁`
    const titleEn = `Release writer lock on ${input.project.code}`
    const agent = input.run.agentName || input.run.agentId || input.run.harness
    const target = `${input.project.code} · ${agent} · ${input.run.id} #${input.run.attempt}`
    const action = `${target} 已停止。批准将取消回合并释放写锁；驳回仍持锁，不自动恢复。`
    const actionEn = `${target} stopped. Approve to cancel the run and release the lock; reject to keep it stopped and locked.`
    const evidence = [
      `仓库: ${input.project.code} (${input.project.path})`,
      `持锁运行: ${input.run.id} (${input.run.harness})`,
      `任务: ${input.run.missionName} · ${input.run.task}`,
      `工作树: ${input.run.worktree || '未创建'}`,
      `原因: ${input.reason}`,
    ]
    const evidenceEn = [
      `Project: ${input.project.code} (${input.project.path})`,
      `Lock holder: ${input.run.id} (${input.run.harness})`,
      `Task: ${input.run.missionNameEn || input.run.missionName} · ${input.run.taskEn || input.run.task}`,
      `Worktree: ${input.run.worktree || 'not created'}`,
      `Reason: ${input.reason}`,
    ]
    this.db.transaction(() => {
      const holder = checkedHolder(this.db, input.project.id, input.run.id, input.run.attempt)
      if (holder.state !== 'blocked') throw lockConflict(input.project.id, input.run.id)
      this.db
        .prepare(
          `INSERT INTO approvals(
            id, run_id, mission_id, project_code, requested_by, risk, state,
            title, title_en, requested_action, requested_action_en, rationale, rationale_en,
            evidence_json, evidence_en_json, trigger_type, requested_at, holder_attempt
          ) VALUES (?, ?, ?, ?, ?, 'high', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 'lockRelease', ?, ?)`,
        )
        .run(
          id,
          input.run.id,
          input.run.missionId,
          input.project.code,
          input.run.harness,
          title,
          titleEn,
          action,
          actionEn,
          input.reason,
          input.reason,
          JSON.stringify(evidence),
          JSON.stringify(evidenceEn),
          requestedAt,
          holder.attempt,
        )
      this.updateMissionBlockedState(input.run.missionId, true, input.project.code)
    })
    const approval = rowToApproval(this.raw(id)!)
    this.events.emit(
      'approval.created',
      { approval, runId: input.run.id },
      { runId: input.run.id, missionId: input.run.missionId, projectId: input.project.id },
    )
    this.events.emitTicker({
      code: id,
      text: `高风险审批已创建：${title}`,
      textEn: `High-risk approval created: ${titleEn}`,
      runId: input.run.id,
      missionId: input.run.missionId,
      projectId: input.project.id,
    })
    return approval
  }

  decide(
    approvalId: string,
    input: { decision: 'approved' | 'rejected'; note?: string },
  ): { approval: Approval; run?: Run; project?: Project; mission?: Mission } {
    const row = this.raw(approvalId)
    if (!row) throw notFound('审批单', approvalId)
    if (row.state !== 'pending') {
      throw new ApiError(
        409,
        'APPROVAL_ALREADY_RESOLVED',
        `审批单 ${approvalId} 已处理（${row.state}），不可重复裁决。`,
        `Approval ${approvalId} is already ${row.state} and cannot be decided again.`,
        { approvalId, state: row.state },
      )
    }
    const decidedAt = nowIso()
    const note = input.note?.trim() || ''
    const projectRow = this.db
      .prepare('SELECT id, code, writer_lock FROM projects WHERE code = ?')
      .get(row.project_code) as { id: string; code: string; writer_lock: string | null } | undefined
    let lockReleased = false

    if (row.trigger_type !== 'lockRelease') {
      const releaseNote =
        note ||
        (input.decision === 'approved'
          ? '审批已批准，运行恢复等待验收。'
          : '审批已驳回，运行终止。')
      let run: RunView
      this.db.transaction(() => {
        this.db
          .prepare('UPDATE approvals SET state = ?, decided_at = ?, decision_note = ? WHERE id = ?')
          .run(input.decision, decidedAt, note || null, approvalId)
        run =
          input.decision === 'approved'
            ? this.runs.releaseApprovalHold(row.run_id, releaseNote)
            : this.runs.rejectApprovalHold(row.run_id, releaseNote)
        this.updateMissionBlockedState(row.mission_id, input.decision !== 'approved', row.project_code)
      })
      // Approval, run state and mission projection commit together; only the
      // audit event is appended after the transaction.
      this.runs.recordApprovalEvent(
        row.run_id,
        input.decision === 'approved'
          ? `审批 ${approvalId} 已批准${note ? `：${note}` : ''}`
          : `审批 ${approvalId} 已驳回${note ? `：${note}` : ''}`,
        input.decision === 'approved'
          ? `Approval ${approvalId} approved${note ? `: ${note}` : ''}`
          : `Approval ${approvalId} rejected${note ? `: ${note}` : ''}`,
      )
      const approval = rowToApproval(this.raw(approvalId)!)
      const project = projectRow ? this.projects.get(projectRow.id) : undefined
      const mission = this.missions.getMissionOnly(row.mission_id)
      this.events.emit(
        'approval.decided',
        { approval, run: run!, ...(project ? { project } : {}), mission },
        { runId: row.run_id, missionId: row.mission_id, ...(project ? { projectId: project.id } : {}) },
      )
      this.events.emitTicker({
        code: approvalId,
        text: `审批 ${approvalId} 已${input.decision === 'approved' ? '批准' : '驳回'}。`,
        textEn: `Approval ${approvalId} was ${input.decision}.`,
        runId: row.run_id,
        missionId: row.mission_id,
        ...(project ? { projectId: project.id } : {}),
      })
      return { approval, run: run!, ...(project ? { project } : {}), mission }
    }

    this.db.transaction(() => {
      if (!projectRow) throw notFound('仓库', row.project_code)
      const holder = checkedHolder(this.db, projectRow.id, row.run_id, row.holder_attempt)
      if (holder.state !== 'blocked') throw lockConflict(projectRow.id, row.run_id)
      const decision = this.db
        .prepare("UPDATE approvals SET state = ?, decided_at = ?, decision_note = ? WHERE id = ? AND state = 'pending'")
        .run(input.decision, decidedAt, note || null, approvalId)
      if (!decision.changes) throw lockConflict(projectRow.id, row.run_id)

      if (input.decision === 'approved') {
        const released = this.db
          .prepare('UPDATE projects SET writer_lock = NULL, last_activity = ?, updated_at = ? WHERE id = ? AND writer_lock = ?')
          .run(decidedAt, decidedAt, projectRow.id, row.run_id)
        if (!released.changes) throw lockConflict(projectRow.id, row.run_id)
        lockReleased = true
        this.db
          .prepare(
            `UPDATE runs SET state = 'canceled', phase = '审批已释放', phase_en = 'Released by approval',
             turn_state = CASE WHEN thread_id IS NULL THEN turn_state ELSE 'canceled' END,
             blocked_reason = NULL, blocked_reason_en = NULL,
             current_activity = ?, current_activity_en = ?, ended_at = COALESCE(ended_at, ?),
             updated_at = ? WHERE id = ?`,
          )
          .run(
            note ? `审批已批准：${note}` : '审批已批准，写锁已释放。',
            note ? `Approval granted: ${note}` : 'Approval granted; writer lock released.',
            decidedAt,
            decidedAt,
            row.run_id,
          )
        this.updateMissionBlockedState(row.mission_id, false, row.project_code)
      } else {
        this.db
          .prepare(
            `UPDATE runs SET state = 'blocked', phase = '审批驳回', phase_en = 'Approval rejected',
             blocked_reason = ?, blocked_reason_en = ?,
             current_activity = ?, current_activity_en = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            note ? `审批已驳回：${note}` : '审批已驳回，写锁保持不变。',
            note ? `Approval rejected: ${note}` : 'Approval rejected; writer lock preserved.',
            note ? `审批已驳回：${note}` : '审批已驳回。',
            note ? `Approval rejected: ${note}` : 'Approval rejected.',
            decidedAt,
            row.run_id,
          )
        this.updateMissionBlockedState(row.mission_id, true, row.project_code)
      }
    })

    this.runs.recordApprovalEvent(
      row.run_id,
      input.decision === 'approved'
        ? `审批 ${approvalId} 已批准${note ? `：${note}` : ''}`
        : `审批 ${approvalId} 已驳回${note ? `：${note}` : ''}`,
      input.decision === 'approved'
        ? `Approval ${approvalId} approved${note ? `: ${note}` : ''}`
        : `Approval ${approvalId} rejected${note ? `: ${note}` : ''}`,
    )

    const approval = rowToApproval(this.raw(approvalId)!)
    const run = this.runs.getRunView(row.run_id)
    const project = projectRow ? this.projects.get(projectRow.id) : undefined
    const mission = this.missions.getMissionOnly(row.mission_id)

    if (lockReleased && project) {
      this.events.emit(
        'project.lock.changed',
        {
          projectId: project.id,
          code: project.code,
          writerLock: project.writerLock,
          lastActivity: project.lastActivity,
        },
        { runId: row.run_id, missionId: row.mission_id, projectId: project.id },
      )
      this.runs.notifyCapacityReleased()
    }

    this.events.emit(
      'approval.decided',
      { approval, run, ...(project ? { project } : {}), mission },
      { runId: row.run_id, missionId: row.mission_id, ...(project ? { projectId: project.id } : {}) },
    )
    this.events.emitTicker({
      code: approvalId,
      text: `审批 ${approvalId} 已${input.decision === 'approved' ? '批准' : '驳回'}。`,
      textEn: `Approval ${approvalId} was ${input.decision}.`,
      runId: row.run_id,
      missionId: row.mission_id,
      ...(project ? { projectId: project.id } : {}),
    })

    return { approval, run, ...(project ? { project } : {}), mission }
  }

  private updateMissionBlockedState(missionId: string, blocked: boolean, projectCode: string): void {
    const mission = this.db
      .prepare('SELECT dependencies_json, gates_json, status FROM missions WHERE id = ?')
      .get(missionId) as { dependencies_json: string; gates_json: string; status: MissionStatus } | undefined
    if (!mission) return
    const dependencies = parseJson<MissionDependency[]>(mission.dependencies_json, []).map((dep) => {
      if (dep.from !== projectCode && dep.to !== projectCode) return dep
      return {
        ...dep,
        state: blocked ? ('blocked' as const) : dep.state === 'blocked' ? ('active' as const) : dep.state,
      }
    })
    const gates = parseJson<AcceptanceGate[]>(mission.gates_json, []).map((gate) => {
      if (gate.id !== 'gate-verification') return gate
      return {
        ...gate,
        state: blocked ? ('blocked' as const) : gate.state === 'blocked' ? ('pending' as const) : gate.state,
      }
    })
    const pendingCount = Number(
      (
        this.db
          .prepare("SELECT COUNT(*) AS count FROM approvals WHERE mission_id = ? AND state = 'pending'")
          .get(missionId) as { count: number }
      ).count,
    )
    const nextStatus: MissionStatus =
      blocked || pendingCount > 0 ? 'blocked' : mission.status === 'blocked' ? 'watching' : mission.status
    this.db
      .prepare('UPDATE missions SET status = ?, dependencies_json = ?, gates_json = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, JSON.stringify(dependencies), JSON.stringify(gates), nowIso(), missionId)
  }

  private raw(approvalId: string): ApprovalRow | undefined {
    return this.db
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(approvalId) as unknown as ApprovalRow | undefined
  }
}

export class IdempotencyStore {
  constructor(private readonly db: RelayDatabase) {}

  begin(
    method: string,
    routePath: string,
    key: string,
    payload: unknown,
  ): { hit: true; statusCode: number; body: unknown } | { hit: false; requestHash: string } {
    const requestHash = sha256(JSON.stringify(payload ?? null))
    const existing = this.db
      .prepare(
        'SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE method = ? AND path = ? AND key = ?',
      )
      .get(method, routePath, key) as
      | { request_hash: string; status_code: number | null; response_json: string | null }
      | undefined
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          '相同的 Idempotency-Key 不能用于不同的请求体。',
          'The same Idempotency-Key cannot be reused with a different payload.',
          { key },
        )
      }
      if (existing.status_code === null || existing.response_json === null) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_IN_PROGRESS',
          '相同 Idempotency-Key 的请求仍在处理中。',
          'A request with this Idempotency-Key is still in progress.',
          { key },
        )
      }
      return {
        hit: true,
        statusCode: Number(existing.status_code),
        body: JSON.parse(existing.response_json) as unknown,
      }
    }
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO idempotency_keys(key, method, path, request_hash, status_code, response_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(key, method, routePath, requestHash, now, now)
    return { hit: false, requestHash }
  }

  complete(method: string, routePath: string, key: string, statusCode: number, body: unknown): void {
    this.db
      .prepare(
        `UPDATE idempotency_keys SET status_code = ?, response_json = ?, updated_at = ?
         WHERE method = ? AND path = ? AND key = ?`,
      )
      .run(statusCode, JSON.stringify(body), nowIso(), method, routePath, key)
  }

  abort(method: string, routePath: string, key: string): void {
    this.db
      .prepare(
        'DELETE FROM idempotency_keys WHERE method = ? AND path = ? AND key = ? AND status_code IS NULL',
      )
      .run(method, routePath, key)
  }
}
