import { ApiError } from '../errors.js'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { ConfigService } from '../config-service.js'
import type { EventBus } from '../events.js'
import type { ArtifactService } from '../artifact-service.js'
import type { RunManager } from '../run-manager.js'
import type { MissionService, ApprovalService } from '../services.js'
import type { WorktreeManager } from '../git.js'
import type { CoordinatorService } from '../coordinator.js'
import { CoordinatorKernel } from '../coordinator-kernel.js'
import type { AgentRow } from '../agent-service.js'
import { makeId, nowIso, parseJson } from '../util.js'
import type { Harness, MissionThread } from '../types.js'
import {
  ACTIVE_TURN_STATES,
  DEFAULT_TURN_BUDGET,
  mapThread,
  type MissionRowLite,
  type ProjectRowLite,
  type ThreadRow,
} from './shared.js'

export interface CollaborationLogger {
  info: (obj: unknown, message: string) => void
  warn: (obj: unknown, message: string) => void
  error: (obj: unknown, message: string) => void
}

/** Constructor dependencies of the whole collaboration domain. */
export interface CollaborationContext {
  db: RelayDatabase
  env: RuntimeEnvironment
  config: ConfigService
  events: EventBus
  artifacts: ArtifactService
  runs: RunManager
  missions: MissionService
  approvals: ApprovalService
  workspace: WorktreeManager
  coordinator: CoordinatorService
  logger: CollaborationLogger
}

/**
 * Shared kernel of the collaboration domain: constructor dependencies, the
 * coordinator kernel and the small helpers every sub-domain needs. Sub-services
 * extend it and stay free to add their own rules.
 */
export abstract class CollaborationDomain {
  protected readonly db: RelayDatabase
  protected readonly env: RuntimeEnvironment
  protected readonly config: ConfigService
  protected readonly events: EventBus
  protected readonly artifacts: ArtifactService
  protected readonly runs: RunManager
  protected readonly missions: MissionService
  protected readonly approvals: ApprovalService
  protected readonly workspace: WorktreeManager
  protected readonly coordinator: CoordinatorService
  protected readonly logger: CollaborationLogger
  protected readonly kernel: CoordinatorKernel
  protected readonly ctx: CollaborationContext

  constructor(ctx: CollaborationContext) {
    this.ctx = ctx
    this.db = ctx.db
    this.env = ctx.env
    this.config = ctx.config
    this.events = ctx.events
    this.artifacts = ctx.artifacts
    this.runs = ctx.runs
    this.missions = ctx.missions
    this.approvals = ctx.approvals
    this.workspace = ctx.workspace
    this.coordinator = ctx.coordinator
    this.logger = ctx.logger
    this.kernel = new CoordinatorKernel(ctx.db, ctx.events)
  }

protected missionRow(missionId: string): MissionRowLite {
    const row = this.db
      .prepare(
        `SELECT id, code, name, name_en, project_ids_json, brief, brief_en,
                space_id, status, phase, intent, analysis_json FROM missions WHERE id = ?`,
      )
      .get(missionId) as unknown as MissionRowLite | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '任务不存在。', 'Mission was not found.', {
        missionId,
      })
    }
    return row
  }

listThreads(missionId: string): MissionThread[] {
    const rows = this.db
      .prepare(
        `SELECT t.*, p.code AS project_code, p.name AS project_name
         FROM mission_threads t JOIN projects p ON p.id = t.project_id
         WHERE t.mission_id = ? ORDER BY t.created_at ASC`,
      )
      .all(missionId) as unknown as ThreadRow[]
    return rows.map(mapThread)
  }

getThread(threadId: string): MissionThread {
    const row = this.db
      .prepare(
        `SELECT t.*, p.code AS project_code, p.name AS project_name
         FROM mission_threads t JOIN projects p ON p.id = t.project_id
         WHERE t.id = ?`,
      )
      .get(threadId) as unknown as ThreadRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '协作线程不存在。', 'Thread was not found.', {
        threadId,
      })
    }
    return mapThread(row)
  }

protected requireThreadInMission(missionId: string, threadId: string): MissionThread {
    const thread = this.getThread(threadId)
    if (thread.missionId !== missionId) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '线程不属于该任务。',
        'The thread does not belong to this mission.',
        { missionId, threadId },
      )
    }
    return thread
  }

protected emitThreadUpdated(threadId: string): void {
    try {
      const thread = this.getThread(threadId)
      this.events.emit('thread.updated', thread, { missionId: thread.missionId })
    } catch {
      // Thread may have been removed; nothing to emit.
    }
  }

protected hasUnfinishedTurn(threadId: string): boolean {
    const placeholders = ACTIVE_TURN_STATES.map(() => '?').join(',')
    const row = this.db
      .prepare(`SELECT id FROM runs WHERE thread_id = ? AND turn_state IN (${placeholders}) LIMIT 1`)
      .get(threadId, ...ACTIVE_TURN_STATES) as { id: string } | undefined
    return Boolean(row)
  }

protected requireAgent(agentId: string): AgentRow {
    const row = this.db
      .prepare('SELECT * FROM custom_agents WHERE id = ?')
      .get(agentId) as unknown as AgentRow | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Agent 档案不存在。', 'Agent profile was not found.', {
        agentId,
      })
    }
    if (Number(row.enabled) !== 1) {
      throw new ApiError(409, 'AGENT_DISABLED', '该 Agent 档案已停用。', 'This agent profile is disabled.', {
        agentId,
      })
    }
    return row
  }

ensureThreadsForMission(missionId: string): MissionThread[] {
    const mission = this.missionRow(missionId)
    const projects = this.db
      .prepare(
        'SELECT id, code, name, name_en, allowed_harnesses_json, default_agent_id FROM projects',
      )
      .all() as unknown as ProjectRowLite[]
    const projectById = new Map(projects.map((project) => [project.id, project]))
    const projectIds = parseJson<string[]>(mission.project_ids_json, [])
    const find = this.db.prepare(
      'SELECT id FROM mission_threads WHERE mission_id = ? AND project_id = ?',
    )
    const insert = this.db.prepare(
      `INSERT INTO mission_threads(
        id, mission_id, project_id, role, harness, state, initial_task, current_goal,
        goal_completed, last_seen_seq, turn_budget, round_grants, agent_id, created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, 'idle', '', '', 0, 0, ?, 0, ?, ?, ?)`,
    )
    for (const projectId of projectIds) {
      const project = projectById.get(projectId)
      if (!project) continue
      if (find.get(missionId, projectId)) continue
      const allowed = parseJson<Harness[]>(project.allowed_harnesses_json, [])
      const agent = project.default_agent_id
        ? (this.db
            .prepare('SELECT harness, enabled FROM custom_agents WHERE id = ?')
            .get(project.default_agent_id) as
            | { harness: Harness; enabled: number }
            | undefined)
        : undefined
      const agentEnabled = Boolean(agent && Number(agent.enabled) === 1)
      const harness =
        agent && agentEnabled && allowed.includes(agent.harness)
          ? agent.harness
          : (allowed[0] ?? 'PI')
      const now = nowIso()
      insert.run(
        makeId('THR'),
        missionId,
        projectId,
        project.name,
        harness,
        DEFAULT_TURN_BUDGET,
        agentEnabled ? (project.default_agent_id ?? null) : null,
        now,
        now,
      )
    }
    return this.listThreads(missionId)
  }
}
