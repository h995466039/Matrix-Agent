import type { ConfigService } from '../config-service.js'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import type { WorktreeManager } from '../git.js'
import type { RunLogWriter } from '../logs.js'
import type { ArtifactService, ArtifactView } from '../artifact-service.js'
import {
  artifactMetadata,
  capabilitiesFor,
  emptyEvidence,
  emptyResult,
  rowToRunEvent,
  rowToStep,
  type RunEventRow,
  type RunRow,
  type RunView,
  type StepRow,
  type StopRequest,
} from '../run-manager.js'
import type {
  AgentAccent,
  AgentIcon,
  Capability,
  CoordinatorDecision,
  DiffFile,
  Harness,
  RunEvent,
  RunEvidence,
  RunFinalization,
  RunFinalizationState,
  RunResult,
  RunState,
} from '../types.js'
import { ApiError } from '../errors.js'
import { readLogPage, redactRuntimeText } from '../logs.js'
import { parseJson } from '../util.js'
import { getSteps, getStepsForRuns, rawRun } from './store.js'

const RUN_VIEW_SQL = `SELECT runs.*, missions.name AS mission_name, missions.name_en AS mission_name_en,
    projects.code AS project_code, projects.name AS project_name, projects.name_en AS project_name_en,
    finalization.state AS finalization_state,
    finalization.attempts AS finalization_attempts,
    finalization.last_error AS finalization_last_error,
    finalization.next_retry_at AS finalization_next_retry_at,
    finalization.started_at AS finalization_started_at,
    finalization.completed_at AS finalization_completed_at,
    finalization.updated_at AS finalization_updated_at
  FROM runs JOIN missions ON missions.id = runs.mission_id JOIN projects ON projects.id = runs.project_id
  LEFT JOIN run_finalization_jobs finalization
    ON finalization.run_id = runs.id AND finalization.attempt = runs.attempt`

function groupByRun<Item>(items: Item[], runIdOf: (item: Item) => string): Map<string, Item[]> {
  const grouped = new Map<string, Item[]>()
  for (const item of items) {
    const runId = runIdOf(item)
    const group = grouped.get(runId)
    if (group) group.push(item)
    else grouped.set(runId, [item])
  }
  return grouped
}

/**
 * Read-side projection of a run: views, event pages, logs and diffs.
 *
 * It shares the live runtime maps (stop requests, log writers) with the manager
 * so a reader call never observes stale state, but it owns no transitions.
 */
export class RunReader {
  constructor(
    private readonly db: RelayDatabase,
    private readonly config: ConfigService,
    private readonly events: EventBus,
    private readonly workspace: WorktreeManager,
    private readonly artifactService: ArtifactService,
    private readonly stopRequests: Map<string, StopRequest>,
    private readonly logWriters: Map<string, RunLogWriter>,
    private readonly authToken = '',
  ) {}



  getRunView(runId: string, options: { eventLimit?: number; detail?: boolean } = {}): RunView {
    const row = this.db
      .prepare(`${RUN_VIEW_SQL} WHERE runs.id = ?`)
      .get(runId) as unknown as RunRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    // List endpoints only need the operator-facing summary. Full event history,
    // prompts and the raw PTY tail are fetched when a run drawer is opened.
    const summary = options.detail === false
    const events = summary
      ? []
      : options.eventLimit
        ? this.getRecentRunEvents(runId, options.eventLimit)
        : this.getRunEvents(runId)
    return this.projectView(row, summary, getSteps(this.db, runId), this.artifactService.listForRun(runId), events)
  }

  private mask(value: string): string {
    return redactRuntimeText(value, this.authToken)
  }

  private projectView(
    row: RunRow,
    summary: boolean,
    stepRows: StepRow[],
    artifactViews: ArtifactView[],
    events: RunEvent[],
  ): RunView {
    const steps = stepRows
      .map(rowToStep)
      .map((step) => {
        if (step.state !== 'active') return step
        if (['failed', 'canceled', 'blocked'].includes(row.state)) {
          return { ...step, state: 'failed' as const }
        }
        if (['completed', 'passed', 'waiting'].includes(row.state)) {
          return { ...step, state: 'done' as const }
        }
        return step
      })
    const evidence: RunEvidence = {
      ...emptyEvidence(),
      ...parseJson<Partial<RunEvidence>>(row.evidence_json, {}),
      artifacts: artifactViews.map(artifactMetadata),
    }
    const result = {
      ...emptyResult(row.harness),
      ...parseJson<Partial<RunResult>>(row.result_json, {}),
    }
    result.summary = this.mask(result.summary)
    result.summaryEn = this.mask(result.summaryEn)
    if (summary) result.rawLogs = []
    else result.rawLogs = (result.rawLogs ?? []).map((line) => this.mask(line))
    const capabilities = parseJson<Capability[]>(
      row.capabilities_json,
      capabilitiesFor(this.config, row.harness),
    )
    const storedElapsed = Number(row.elapsed_seconds) || 0
    const startedMs = Date.parse(row.created_at)
    const activeElapsed = ['queued', 'running', 'paused'].includes(row.state)
    const elapsedEnd = activeElapsed
      ? Date.now()
      : Date.parse(row.updated_at) || Date.now()
    const elapsed = Number.isFinite(startedMs)
      ? Math.max(storedElapsed, Math.max(0, Math.floor((elapsedEnd - startedMs) / 1000)))
      : storedElapsed
    const idleReference = [row.last_output_at, row.updated_at, row.created_at]
      .map((value) => (value ? Date.parse(value) : NaN))
      .find((value) => Number.isFinite(value))
    const idleSeconds =
      row.state === 'running' && idleReference !== undefined
        ? Math.max(0, Math.floor((Date.now() - idleReference) / 1000))
        : 0
    const heartbeat = this.config.harness(row.harness).heartbeatSec
    const stalled = row.state === 'running' && idleSeconds > Math.max(60, heartbeat * 4)
    const coordinator =
      parseJson<CoordinatorDecision | null>(row.coordinator_json, null) ?? undefined
    const finalization: RunFinalization | undefined = row.finalization_state
      ? {
          state: row.finalization_state as RunFinalizationState,
          attempts: Number(row.finalization_attempts) || 0,
          ...(row.finalization_last_error ? { lastError: this.mask(row.finalization_last_error) } : {}),
          ...(row.finalization_next_retry_at ? { nextRetryAt: row.finalization_next_retry_at } : {}),
          startedAt: row.finalization_started_at ?? row.created_at,
          ...(row.finalization_completed_at ? { completedAt: row.finalization_completed_at } : {}),
          updatedAt: row.finalization_updated_at ?? row.updated_at,
        }
      : undefined
    const run: RunView = {
      id: row.id,
      taskId: row.task_id,
      task: row.task,
      taskEn: row.task_en,
      prompt: summary ? '' : row.prompt,
      projectId: row.project_id,
      projectCode: row.project_code ?? '',
      projectName: row.project_name ?? '',
      missionId: row.mission_id,
      missionName: row.mission_name ?? '',
      missionNameEn: row.mission_name_en ?? row.mission_name ?? '',
      harness: row.harness,
      provider: row.provider ?? '',
      model: row.model ?? '',
      reasoningEffort: row.reasoning_effort ?? '',
      phase: row.phase,
      phaseEn: row.phase_en,
      state: row.state,
      elapsedSeconds: elapsed,
      startedAt: row.started_at,
      ...(row.started_at_en ? { startedAtEn: row.started_at_en } : {}),
      branch: row.branch,
      worktree: row.worktree,
      capabilities,
      currentActivity: this.mask(row.current_activity),
      currentActivityEn: this.mask(row.current_activity_en),
      lastEvent: this.mask(row.last_event),
      lastEventEn: this.mask(row.last_event_en),
      events,
      evidence,
      steps,
      ...(row.last_output_at ? { lastOutputAt: row.last_output_at } : {}),
      ...(row.last_output ? { lastOutput: this.mask(row.last_output) } : {}),
      ...(row.engine_result
        ? { engineResult: this.mask(row.engine_result), engineResultEn: this.mask(row.engine_result) }
        : {}),
      ...(coordinator ? { coordinator } : {}),
      idleSeconds,
      stalled,
      ...(row.pid ? { pid: Number(row.pid) } : {}),
      ...(this.stopRequests.get(row.id)?.state === 'canceled'
        ? { cancelRequested: true }
        : {}),
      result,
      ...(row.blocked_reason ? { blockedReason: this.mask(row.blocked_reason) } : {}),
      ...(row.blocked_reason_en ? { blockedReasonEn: this.mask(row.blocked_reason_en) } : {}),
      attempt: Number(row.attempt),
      createdAt: row.created_at,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(row.accepted_note ? { acceptedNote: row.accepted_note } : {}),
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      ...(row.turn_index != null ? { turnIndex: Number(row.turn_index) } : {}),
      ...(row.turn_kind ? { turnKind: row.turn_kind } : {}),
      ...(row.turn_state ? { turnState: row.turn_state } : {}),
      ...(row.trigger_message_id ? { triggerMessageId: row.trigger_message_id } : {}),
      ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
      ...(row.thread_id ? { reviewRequired: Number(row.review_required ?? 0) === 1 } : {}),
      ...(row.checkpoint_commit ? { checkpointCommit: row.checkpoint_commit } : {}),
      ...(row.handoff_artifact_id ? { handoffArtifactId: row.handoff_artifact_id } : {}),
      ...(row.step_id ? { stepId: row.step_id } : {}),
      ...(row.agent_id ? { agentId: row.agent_id } : {}),
      ...(row.agent_name ? { agentName: row.agent_name } : {}),
      ...(row.agent_accent ? { agentAccent: row.agent_accent as AgentAccent } : {}),
      ...(row.agent_icon ? { agentIcon: row.agent_icon as AgentIcon } : {}),
      ...(finalization ? { finalization } : {}),
    }
    return run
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
    const clauses: string[] = []
    const parameters: string[] = []
    if (filters.missionId) {
      clauses.push('runs.mission_id = ?')
      parameters.push(filters.missionId)
    }
    if (filters.projectId) {
      clauses.push('runs.project_id = ?')
      parameters.push(filters.projectId)
    }
    if (filters.harness) {
      clauses.push('runs.harness = ?')
      parameters.push(filters.harness)
    }
    if (filters.state) {
      clauses.push('runs.state = ?')
      parameters.push(filters.state)
    }
    if (filters.q) {
      clauses.push(
        '(lower(runs.task) LIKE ? OR lower(runs.task_id) LIKE ? OR lower(runs.last_event) LIKE ? OR lower(runs.current_activity) LIKE ?)',
      )
      const query = `%${filters.q.toLowerCase()}%`
      parameters.push(query, query, query, query)
    }
    const allowedSort: Record<string, string> = {
      state: 'runs.state',
      harness: 'runs.harness',
      project: 'projects.code',
      task: 'runs.task',
      elapsed: 'runs.elapsed_seconds',
      startedAt: 'runs.started_at',
      updated: 'runs.updated_at',
    }
    const order = allowedSort[filters.sort ?? 'updated'] ?? allowedSort.updated
    const direction = filters.dir === 'asc' ? 'ASC' : 'DESC'
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM runs JOIN projects ON projects.id = runs.project_id ${where}`)
      .get(...parameters) as { count: number }
    const limit = Math.max(1, Math.min(filters.limit ?? 500, 2000))
    const offset = Math.max(0, filters.offset ?? 0)
    const rows = this.db
      .prepare(`${RUN_VIEW_SQL} ${where} ORDER BY ${order} ${direction} LIMIT ? OFFSET ?`)
      .all(...parameters, limit, offset) as unknown as RunRow[]
    const total = Number(totalRow?.count ?? rows.length)
    if (!rows.length) return { items: [], total }

    const runIds = rows.map((row) => row.id)
    const summary = filters.detail === false
    const steps = groupByRun(getStepsForRuns(this.db, runIds), (step) => step.run_id)
    const artifacts = groupByRun(this.artifactService.listForRuns(runIds), (item) => item.runId)
    const events = summary ? undefined : groupByRun(this.listEventRows(runIds, filters.eventLimit), (event) => event.run_id)
    return {
      items: rows.map((row) => this.projectView(
        row, summary, steps.get(row.id) ?? [], artifacts.get(row.id) ?? [], events?.get(row.id)?.map(rowToRunEvent) ?? [],
      )),
      total,
    }
  }

  private listEventRows(runIds: string[], limit?: number): RunEventRow[] {
    if (!limit) {
      return this.db
        .prepare(`SELECT * FROM run_events WHERE run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY run_id, seq`)
        .all(...runIds) as unknown as RunEventRow[]
    }
    return this.db
      .prepare(`SELECT run_events.* FROM json_each(?) AS requested CROSS JOIN run_events
        WHERE run_events.seq IN (SELECT recent.seq FROM run_events AS recent
          WHERE recent.run_id = requested.value ORDER BY recent.seq DESC LIMIT ?)
        ORDER BY run_events.run_id, run_events.seq`)
      .all(JSON.stringify(runIds), Math.max(1, Math.min(limit, 500))) as unknown as RunEventRow[]
  }



  getRunEvents(runId: string): RunEvent[] {
    if (!rawRun(this.db, runId)) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    }
    const rows = this.db
      .prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId) as unknown as RunEventRow[]
    return rows.map(rowToRunEvent)
  }



  getRecentRunEvents(runId: string, limit: number): RunEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?')
      .all(runId, Math.max(1, Math.min(limit, 500))) as unknown as RunEventRow[]
    return rows.reverse().map(rowToRunEvent)
  }



  getEventPage(
    runId: string,
    afterEventId: string | undefined,
    limit: number,
  ): { items: RunEvent[]; hasMore: boolean } {
    if (!rawRun(this.db, runId)) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    }
    let afterSeq = 0
    if (afterEventId) {
      const existing = this.db
        .prepare('SELECT seq FROM run_events WHERE run_id = ? AND id = ?')
        .get(runId, afterEventId) as { seq: number } | undefined
      if (!existing) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'afterEventId 不属于该运行。', 'afterEventId does not belong to this run.', {
          afterEventId,
        })
      }
      afterSeq = Number(existing.seq)
    }
    const rows = this.db
      .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(runId, afterSeq, limit + 1) as unknown as RunEventRow[]
    const hasMore = rows.length > limit
    return {
      items: rows.slice(0, limit).map(rowToRunEvent),
      hasMore,
    }
  }



  async getLogs(
    runId: string,
    offset: number,
    limit: number,
  ): Promise<{ lines: string[]; nextOffset: number }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const writer = this.logWriters.get(runId)
    if (writer) return writer.readPage(offset, limit)
    if (!row.log_path) return { lines: [], nextOffset: offset }
    return readLogPage(row.log_path, offset, limit, this.authToken)
  }



  async getDiff(runId: string): Promise<{
    filesTouched: number
    insertions: number
    deletions: number
    diffFiles: DiffFile[]
  }> {
    const row = rawRun(this.db, runId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    const diff = row.worktree ? await this.workspace.collectDiff(row.worktree, row.base_commit) : {
      filesTouched: 0,
      insertions: 0,
      deletions: 0,
      diffFiles: [],
      patch: '',
    }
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
    return {
      filesTouched: diff.filesTouched,
      insertions: diff.insertions,
      deletions: diff.deletions,
      diffFiles: diff.diffFiles,
    }
  }
}
