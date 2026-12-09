// Default collaboration coordinator.
//
// The coordinator is an engine-backed decision point, not a deterministic
// rules engine. Before dispatch it reviews the mission graph and either allows
// or blocks the turn. After a run reaches review it decides whether the
// evidence is complete enough to accept or needs rework.
import fs from 'node:fs'
import path from 'node:path'
import type {
  CoordinatorConfig,
  CoordinatorDecision,
  Harness,
  RunResult,
} from './types.js'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import type { ConfigService } from './config-service.js'
import type { EventBus } from './events.js'
import type { AdapterRegistry, AdapterRunHandle } from './adapters.js'
import type { ArtifactService } from './artifact-service.js'
import type { RunManager } from './run-manager.js'
import { resolveHarnessCommand } from './command-resolver.js'
import { defaultCoordinator } from './coordinator-defaults.js'
import { nativeDefaults } from './engine-config.js'
import { makeId, nowIso, parseJson } from './util.js'

const COORDINATOR_TIMEOUT_MS = 120_000
const MAX_PROMPT = 6_000

interface MissionRow {
  id: string
  name: string
  brief: string
  status: string
  coordinator_json: string
}

interface ThreadRow {
  id: string
  project_id: string
  project_code: string
  role: string
  state: string
  harness: Harness
  goal_completed: number
}

interface EdgeRow {
  from_thread_id: string
  to_thread_id: string
  state: string
  handoff_title: string | null
}

interface RunRowLite {
  id: string
  mission_id: string
  project_id: string
  state: string
  task: string
  result_json: string
  evidence_json: string
  handoff_artifact_id: string | null
  engine_result: string | null
  thread_id: string | null
  prompt: string
}

interface Job {
  missionId: string
  missionName: string
  missionBrief: string
  missionStatus: string
  coordinator: CoordinatorConfig
  harness: Harness
  provider: string
  model: string
  reasoning: string
  context: Record<string, unknown>
  threadId?: string
  runId?: string
}

interface CoordinatorLogger {
  info: (obj: unknown, message?: string) => void
  warn: (obj: unknown, message?: string) => void
  error: (obj: unknown, message?: string) => void
}

function firstNonempty(values: string[]): string {
  return values.find((value) => value.trim()) ?? ''
}

function clip(value: string, limit: number): string {
  const chars = [...value.trim()]
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : value.trim()
}

function parseCoordinator(row: MissionRow): CoordinatorConfig {
  const stored = parseJson<Partial<CoordinatorConfig>>(row.coordinator_json, {})
  return {
    ...defaultCoordinator(),
    ...stored,
    provider: stored.provider ?? '',
    model: stored.model ?? '',
    reasoningEffort: stored.reasoningEffort ?? '',
    instructions: stored.instructions ?? defaultCoordinator().instructions,
    history: Array.isArray(stored.history) ? stored.history : [],
  }
}

function runEvidence(row: RunRowLite): {
  testsPassed: number
  testsFailed: number
  filesTouched: number
} {
  const evidence = parseJson<{
    testsPassed?: number
    testsFailed?: number
    filesTouched?: number
  }>(row.evidence_json, {})
  return {
    testsPassed: Number(evidence.testsPassed ?? 0),
    testsFailed: Number(evidence.testsFailed ?? 0),
    filesTouched: Number(evidence.filesTouched ?? 0),
  }
}

function runSummary(row: RunRowLite): string {
  const result = parseJson<Partial<RunResult>>(row.result_json, {})
  return (
    (typeof result.summary === 'string' && result.summary) ||
    row.engine_result ||
    ''
  )
}

export class CoordinatorService {
  private dependencySync?: (missionId: string) => void

  setDependencySync(sync: (missionId: string) => void): void {
    this.dependencySync = sync
  }

  constructor(
    private readonly db: RelayDatabase,
    private readonly env: RuntimeEnvironment,
    private readonly config: ConfigService,
    private readonly events: EventBus,
    private readonly artifacts: ArtifactService,
    private readonly adapters: AdapterRegistry,
    private readonly runs: RunManager,
    private readonly logger: CoordinatorLogger,
  ) {}

  async preflight(input: {
    missionId: string
    threadId: string
    task: string
    prompt: string
    harness?: Harness
  }): Promise<CoordinatorDecision | null> {
    if (!this.env.coordinatorEnabled) return null
    const job = this.resolveJob({
      missionId: input.missionId,
      phase: 'dispatch',
      threadId: input.threadId,
      task: input.task,
      prompt: input.prompt,
      requestedHarness: input.harness,
    })
    if (!job) return null
    const decision = await this.decide(job, 'dispatch')
    this.record(decision, job)
    return decision
  }

  /**
   * Ask the coordinator which repositories should receive an independent
   * analysis turn. The result is advisory: the collaboration service falls
   * back to the full repository roster when the engine is unavailable.
   */
  async planAnalysis(input: {
    missionId: string
    task: string
    repositories: Array<{
      code: string
      name: string
      path: string
      policy?: string
    }>
  }): Promise<CoordinatorDecision | null> {
    if (!this.env.coordinatorEnabled) return null
    const mission = this.db
      .prepare('SELECT id, name, brief, status, coordinator_json FROM missions WHERE id = ?')
      .get(input.missionId) as unknown as MissionRow | undefined
    if (!mission) return null
    const coordinator = parseCoordinator(mission)
    if (!coordinator.enabled) return null
    const harness = (firstNonempty([
      coordinator.harness,
      'PI',
    ]) || 'PI') as Harness
    const engine = this.config.harness(harness)
    const native = nativeDefaults(harness)
    coordinator.provider = firstNonempty([
      coordinator.provider,
      engine.provider,
      native.provider,
    ])
    coordinator.model = firstNonempty([
      coordinator.model,
      engine.defaultModel,
      native.model,
    ])
    coordinator.reasoningEffort = firstNonempty([
      coordinator.reasoningEffort,
      engine.reasoningEffort,
      native.reasoning,
    ])
    const job: Job = {
      missionId: mission.id,
      missionName: mission.name,
      missionBrief: mission.brief,
      missionStatus: mission.status,
      coordinator,
      harness,
      provider: coordinator.provider,
      model: coordinator.model,
      reasoning: coordinator.reasoningEffort,
      context: {
        mission: {
          id: mission.id,
          name: mission.name,
          brief: mission.brief,
          status: mission.status,
        },
        phase: 'analysis',
        task: input.task,
        repositories: input.repositories,
      },
    }
    const decision = await this.decide(job, 'analysis')
    this.record(decision, job)
    return decision
  }

  async reviewRun(runId: string): Promise<void> {
    if (!this.env.coordinatorEnabled) return
    const run = this.db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(runId) as unknown as RunRowLite | undefined
    if (!run || run.state !== 'waiting' || !run.thread_id) return
    const mission = this.db
      .prepare('SELECT space_id FROM missions WHERE id = ?')
      .get(run.mission_id) as { space_id: string | null } | undefined
    // Space tasks are classified by the step-level rule kernel; the legacy
    // engine-backed review only applies to missions without a space.
    if (mission?.space_id) return
    const thread = this.db
      .prepare(
        `SELECT t.*, p.code AS project_code FROM mission_threads t
         JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
      )
      .get(run.thread_id) as unknown as ThreadRow | undefined
    if (!thread) return
    const job = this.resolveJob({
      missionId: threadProjectMission(this.db, thread.id),
      phase: 'completion',
      threadId: thread.id,
      runId: run.id,
      task: run.task,
      prompt: run.prompt,
      requestedHarness: thread.harness,
    })
    if (!job) return
    const decision = await this.decide(job, 'completion')
    this.record(decision, job)
    if (decision.decision === 'approve') {
      try {
        this.acceptRun(runId, decision.reason)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.logger.warn({ runId, err: error }, 'Coordinator approval could not be accepted')
        const result = parseJson<RunResult | null>(run.result_json, null)
        if (result) {
          result.summary = `Coordinator approved, but evidence could not be accepted: ${message}`
          result.summaryEn = result.summary
          this.db
            .prepare('UPDATE runs SET result_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(result), nowIso(), runId)
        }
      }
    } else if (decision.decision === 'rework') {
      const result = parseJson<RunResult | null>(run.result_json, null)
      if (result) {
        result.summary = `Coordinator requested rework: ${decision.reason}`
        result.summaryEn = result.summary
        this.db
          .prepare('UPDATE runs SET result_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(result), nowIso(), runId)
      }
      this.events.emit(
        'run.updated',
        { runId, coordinator: decision, state: run.state },
        { runId, missionId: job.missionId, projectId: run.project_id },
      )
    }
  }

  /**
   * Accept a waiting run on the coordinator's behalf: synthesize a handoff
   * for outbound dependencies, validate that
   * some evidence exists, complete the thread, freeze edges and queue the
   * downstream turns.
   */
  private acceptRun(runId: string, reason: string): void {
    const run = this.db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(runId) as
      | {
          id: string
          mission_id: string
          project_id: string
          thread_id: string | null
          state: string
          task: string
          engine_result: string | null
          handoff_artifact_id: string | null
          evidence_json: string
          result_json: string
          review_required: number | null
        }
      | undefined
    if (!run) throw new Error('Run not found.')
    if (run.state !== 'waiting') throw new Error('Run is not waiting for acceptance.')
    const outbound = run.thread_id
      ? (this.db
          .prepare(
            "SELECT id, to_thread_id FROM mission_edges WHERE from_thread_id = ? AND state NOT IN ('frozen','completed')",
          )
          .all(run.thread_id) as Array<{ id: string; to_thread_id: string }>)
      : []
    let handoffId = run.handoff_artifact_id
    if (!handoffId && outbound.length > 0) {
      const content = (run.engine_result || run.task || '').trim()
      const artifact = this.artifacts.createFromText({
        runId,
        name: `${runId}-handoff.md`,
        title: run.task,
        kind: 'handoff',
        content,
        summary: 'Coordinator-approved handoff',
        summaryEn: 'Coordinator-approved handoff',
      })
      handoffId = artifact.id
      this.db
        .prepare('UPDATE runs SET handoff_artifact_id = ? WHERE id = ?')
        .run(handoffId, runId)
    }
    const evidence = parseJson<{
      testsPassed?: number
      testsFailed?: number
      filesTouched?: number
    }>(run.evidence_json, {})
    const testsPassed = Number(evidence.testsPassed ?? 0)
    const filesTouched = Number(evidence.filesTouched ?? 0)
    if (testsPassed <= 0 && !handoffId && filesTouched <= 0) {
      throw new Error('No passing tests, changed files or handoff are recorded.')
    }
    if (outbound.length > 0 && !handoffId) {
      throw new Error('Downstream dependencies require a frozen handoff.')
    }
    const now = nowIso()
    const result = parseJson<Record<string, unknown>>(run.result_json, {})
    result.summary = `Coordinator approved: ${reason}`
    result.summaryEn = result.summary
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs SET state = 'passed', phase = '验收通过', phase_en = 'Accepted',
           result_json = ?, review_required = 0, handoff_artifact_id = ?,
           turn_state = 'completed', ended_at = COALESCE(ended_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(result), handoffId, now, now, runId)
      for (const edge of outbound) {
        this.db
          .prepare(
            `UPDATE mission_edges SET state = 'frozen', handoff_artifact_id = ?,
             frozen_at = ?, updated_at = ? WHERE id = ?`,
          )
          .run(handoffId, now, now, edge.id)
        this.db
          .prepare(
            `UPDATE runs SET state = 'queued', turn_state = 'queued', updated_at = ?
             WHERE thread_id = ? AND turn_state = 'pending_dependency'`,
          )
          .run(now, edge.to_thread_id)
      }
      if (run.thread_id) {
        this.db
          .prepare(
            `UPDATE mission_threads SET state = 'completed', goal_completed = 1,
             updated_at = ? WHERE id = ?`,
          )
          .run(now, run.thread_id)
      }
      this.db
        .prepare(
          'UPDATE projects SET writer_lock = NULL, updated_at = ? WHERE id = ? AND writer_lock = ?',
        )
        .run(now, run.project_id, runId)
      const remaining = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM mission_threads WHERE mission_id = ? AND state != 'completed'",
        )
        .get(run.mission_id) as { count: number }
      if (Number(remaining.count) === 0) {
        this.db
          .prepare(
            `UPDATE missions SET status = 'completed',
             phase = CASE WHEN phase IN ('planned','implementing') THEN 'completed' ELSE phase END,
             updated_at = ? WHERE id = ?`,
          )
          .run(now, run.mission_id)
      }
    })
    this.dependencySync?.(run.mission_id)
    this.events.emit(
      'run.updated',
      { runId, state: 'passed', coordinator: { decision: 'approve', reason } },
      { runId, missionId: run.mission_id, projectId: run.project_id },
    )
    this.events.emit(
      'collaboration.handoff.frozen',
      { runId, threadId: run.thread_id, handoffArtifactId: handoffId ?? null },
      { runId, missionId: run.mission_id, projectId: run.project_id },
    )
    this.runs.notifyCapacityReleased()
  }

  private resolveJob(input: {
    missionId: string
    phase: 'dispatch' | 'completion'
    threadId?: string
    runId?: string
    task: string
    prompt: string
    requestedHarness?: Harness
  }): Job | null {
    const mission = this.db
      .prepare('SELECT id, name, brief, status, coordinator_json FROM missions WHERE id = ?')
      .get(input.missionId) as unknown as MissionRow | undefined
    if (!mission) return null
    const coordinator = parseCoordinator(mission)
    if (!coordinator.enabled) return null
    const harness = (firstNonempty([
      coordinator.harness,
      input.requestedHarness ?? '',
      'PI',
    ]) || 'PI') as Harness
    const engine = this.config.harness(harness)
    const native = nativeDefaults(harness)
    coordinator.provider = firstNonempty([
      coordinator.provider,
      engine.provider,
      native.provider,
    ])
    coordinator.model = firstNonempty([
      coordinator.model,
      engine.defaultModel,
      native.model,
    ])
    coordinator.reasoningEffort = firstNonempty([
      coordinator.reasoningEffort,
      engine.reasoningEffort,
      native.reasoning,
    ])

    const threads = this.db
      .prepare(
        `SELECT t.id, t.project_id, p.code AS project_code, t.role, t.state, t.harness,
                t.goal_completed
         FROM mission_threads t JOIN projects p ON p.id = t.project_id
         WHERE t.mission_id = ?`,
      )
      .all(mission.id) as unknown as ThreadRow[]
    const edges = this.db
      .prepare(
        `SELECT e.from_thread_id, e.to_thread_id, e.state, a.name AS handoff_title
         FROM mission_edges e
         LEFT JOIN artifacts a ON a.id = e.handoff_artifact_id
         WHERE e.mission_id = ?`,
      )
      .all(mission.id) as unknown as EdgeRow[]
    const recentRuns = this.db
      .prepare(
        `SELECT id, project_id, state, task, result_json, evidence_json,
                handoff_artifact_id, engine_result, thread_id, prompt
         FROM runs WHERE mission_id = ? ORDER BY created_at DESC LIMIT 8`,
      )
      .all(mission.id) as unknown as RunRowLite[]
    const threadById = new Map(threads.map((thread) => [thread.id, thread]))
    const target = input.threadId ? threadById.get(input.threadId) : undefined
    const context: Record<string, unknown> = {
      mission: {
        id: mission.id,
        name: mission.name,
        brief: mission.brief,
        status: mission.status,
      },
      threads: threads.map((thread) => ({
        id: thread.id,
        projectCode: thread.project_code,
        role: thread.role,
        state: thread.state,
        harness: thread.harness,
        goalCompleted: Number(thread.goal_completed) === 1,
      })),
      edges: edges.map((edge) => ({
        from: threadById.get(edge.from_thread_id)?.project_code ?? '',
        to: threadById.get(edge.to_thread_id)?.project_code ?? '',
        state: edge.state,
        handoff: edge.handoff_title,
      })),
      recentRuns: recentRuns.map((run) => {
        const evidence = runEvidence(run)
        return {
          id: run.id,
          projectId: run.project_id,
          state: run.state,
          task: run.task,
          result: runSummary(run),
          testsPassed: evidence.testsPassed,
          testsFailed: evidence.testsFailed,
          filesTouched: evidence.filesTouched,
          handoffArtifactId: run.handoff_artifact_id,
        }
      }),
      targetThreadId: input.threadId ?? null,
      targetProject: target?.project_code ?? null,
      phase: input.phase,
      task: input.task,
      prompt: clip(input.prompt, MAX_PROMPT),
    }
    if (input.runId) {
      const run = recentRuns.find((item) => item.id === input.runId) ??
        (this.db
          .prepare('SELECT * FROM runs WHERE id = ?')
          .get(input.runId) as unknown as RunRowLite | undefined)
      if (run) {
        const evidence = runEvidence(run)
        context.run = {
          id: run.id,
          state: run.state,
          task: run.task,
          result: runSummary(run),
          engineResult: run.engine_result,
          testsPassed: evidence.testsPassed,
          testsFailed: evidence.testsFailed,
          filesTouched: evidence.filesTouched,
          handoffArtifactId: run.handoff_artifact_id,
          steps: Number(
            (
              this.db
                .prepare('SELECT COUNT(*) AS count FROM run_steps WHERE run_id = ?')
                .get(run.id) as { count: number }
            ).count,
          ),
        }
      }
    }
    return {
      missionId: mission.id,
      missionName: mission.name,
      missionBrief: mission.brief,
      missionStatus: mission.status,
      coordinator,
      harness,
      provider: coordinator.provider,
      model: coordinator.model,
      reasoning: coordinator.reasoningEffort,
      context,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    }
  }

  private promptFor(job: Job, phase: 'dispatch' | 'completion' | 'analysis', decisionPath: string): string {
    const allowed =
      phase === 'dispatch'
        ? '"allow" or "block"'
        : phase === 'completion'
          ? '"approve" or "rework"'
          : '"dispatch" or "block"'
    const phaseRules =
      phase === 'dispatch'
        ? 'Before dispatch: allow only when the target thread is not already busy, its inbound dependencies are frozen, and the task matches the mission goal. Block when work would violate dependency order or duplicate an unfinished turn.'
        : phase === 'analysis'
          ? 'Before repository analysis: select every repository that may need to investigate or change because of this task. Each selected repository receives an independent analysis turn and decides for itself whether it is involved and which other repositories it needs to coordinate with. Prefer including a repository when the task touches a shared contract or an uncertain boundary; block only when the task is impossible to analyze.'
          : 'Before completion: approve when the requested task is finished and either a handoff exists, tests passed, or changed files are clearly documented in engineResult (RELAY synthesizes a handoff draft for outbound dependencies in that case). Choose rework when evidence is missing, the run failed, or the result does not let the downstream repository start.'
    return `You are RELAY's default collaboration coordinator. You manage the team as a decision-maker.

Mission: ${job.missionName} (${job.missionId})
Brief: ${job.missionBrief}
Mission status: ${job.missionStatus}
Coordinator instructions: ${job.coordinator.instructions}
Decision phase: ${phase}
${phaseRules}

Allowed decisions: ${allowed}

You must write exactly one JSON object to this file:
${decisionPath}

Schema:
{
  "decision": ${allowed},
  "reason": "one or two sentences explaining the decision",
  "guidance": "the next concrete action for the operator or team"${
    phase === 'analysis'
      ? `,
  "candidates": [
    { "project": "PROJECT_CODE", "focus": "what this repository should investigate" }
  ]`
      : ''
  }
}

Rules:
- Use only the supplied mission context.
- Write the reason and guidance in the language used by the mission brief.
- Do not modify any other file.
- Do not run tests or inspect repositories.
- After writing the file, reply with the same JSON object and nothing else.

Mission context:
${JSON.stringify(job.context, null, 2)}
`
  }

  private fallbackDecision(
    job: Job,
    phase: 'dispatch' | 'completion' | 'analysis',
    reason: string,
    latencyMs: number,
  ): CoordinatorDecision {
    return {
      id: makeId('CDR'),
      phase,
      decision:
        phase === 'dispatch' ? 'allow' : phase === 'analysis' ? 'dispatch' : 'abstain',
      reason,
      guidance:
        phase === 'dispatch'
          ? 'Dispatch continues because the coordinator was unavailable.'
          : phase === 'analysis'
            ? 'Analysis continues against every repository in the space because the coordinator was unavailable.'
            : 'A human should review the evidence; the coordinator did not decide.',
      createdAt: nowIso(),
      ...(job.threadId ? { threadId: job.threadId } : {}),
      ...(job.runId ? { runId: job.runId } : {}),
      model: `${job.harness} ${job.provider}/${job.model}`,
      latencyMs,
    }
  }

  private parseDecision(
    raw: string,
    job: Job,
    phase: 'dispatch' | 'completion' | 'analysis',
    latencyMs: number,
  ): CoordinatorDecision | undefined {
    let value: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw.trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      value = parsed as Record<string, unknown>
    } catch {
      return undefined
    }
    const decision = typeof value.decision === 'string' ? value.decision.trim().toLowerCase() : ''
    const allowed =
      phase === 'dispatch'
        ? ['allow', 'block'].includes(decision)
        : phase === 'analysis'
          ? ['dispatch', 'block'].includes(decision)
          : ['approve', 'rework', 'abstain'].includes(decision)
    if (!allowed) return undefined
    const candidates =
      phase === 'analysis' && Array.isArray(value.candidates)
        ? value.candidates
            .map((item) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
              const record = item as Record<string, unknown>
              const projectCode =
                typeof record.project === 'string'
                  ? record.project.trim().toUpperCase()
                  : typeof record.projectCode === 'string'
                    ? record.projectCode.trim().toUpperCase()
                    : ''
              if (!projectCode) return undefined
              return {
                projectCode,
                focus: typeof record.focus === 'string' ? record.focus.trim() : '',
              }
            })
            .filter((item): item is { projectCode: string; focus: string } => Boolean(item))
        : undefined
    return {
      id: makeId('CDR'),
      phase,
      decision,
      reason:
        typeof value.reason === 'string' && value.reason.trim()
          ? value.reason.trim()
          : 'Coordinator decision',
      guidance: typeof value.guidance === 'string' ? value.guidance.trim() : '',
      ...(candidates ? { candidates } : {}),
      createdAt: nowIso(),
      ...(job.threadId ? { threadId: job.threadId } : {}),
      ...(job.runId ? { runId: job.runId } : {}),
      model: `${job.harness} ${job.provider}/${job.model}`,
      latencyMs,
    }
  }

  private extractJson(text: string): string | undefined {
    const start = text.indexOf('{"decision"')
    if (start < 0) return undefined
    const end = text.lastIndexOf('}')
    if (end <= start) return undefined
    return text.slice(start, end + 1)
  }

  private async decide(
    job: Job,
    phase: 'dispatch' | 'completion' | 'analysis',
  ): Promise<CoordinatorDecision> {
    const started = Date.now()
    const dir = path.join(this.env.dataDir, 'coordinator', makeId('DEC'))
    fs.mkdirSync(dir, { recursive: true })
    const promptPath = path.join(dir, 'prompt.md')
    const decisionPath = path.join(dir, 'decision.json')
    const prompt = this.promptFor(job, phase, decisionPath)
    try {
      fs.writeFileSync(promptPath, prompt, 'utf8')
    } catch (error) {
      return this.fallbackDecision(
        job,
        phase,
        `Cannot prepare coordinator prompt: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - started,
      )
    }
    const harnessConfig = this.config.harness(job.harness)
    const command = resolveHarnessCommand(
      this.env.commandOverrides[job.harness] ?? harnessConfig.endpoint,
    )
    const outputLines: string[] = []
    const textParts: string[] = []
    let handle: AdapterRunHandle | undefined
    try {
      handle = await this.adapters.get(job.harness).startRun({
        runId: makeId('COORD'),
        attempt: 1,
        cwd: dir,
        prompt,
        command,
        config: harnessConfig,
        provider: job.provider,
        model: job.model,
        reasoningEffort: job.reasoning,
        maxLineBytes: this.env.maxProtocolLineBytes,
        tempDir: dir,
        onEvent: (event) => {
          if (event.kind === 'text' || event.kind === 'final') {
            textParts.push(event.text)
          }
        },
        onSessionId: () => undefined,
        onLog: (_stream, line) => {
          outputLines.push(line)
        },
        onProcessSpawned: () => undefined,
      })
    } catch (error) {
      return this.fallbackDecision(
        job,
        phase,
        `Cannot start coordinator engine: ${error instanceof Error ? error.message : String(error)}`,
        Date.now() - started,
      )
    }
    const timeout = new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), COORDINATOR_TIMEOUT_MS)
      timer.unref?.()
    })
    const completion = await Promise.race([handle.completion, timeout])
    if (completion === 'timeout') {
      await handle.cancel().catch(() => undefined)
      return this.fallbackDecision(
        job,
        phase,
        'Coordinator engine timed out after 120s.',
        Date.now() - started,
      )
    }
    const latencyMs = Date.now() - started
    let raw = ''
    try {
      raw = fs.readFileSync(decisionPath, 'utf8')
    } catch {
      raw = ''
    }
    if (!raw.trim()) {
      raw = this.extractJson(textParts.join('\n')) ?? this.extractJson(outputLines.join('\n')) ?? ''
    }
    const decision = this.parseDecision(raw, job, phase, latencyMs)
    if (decision) return decision
    return this.fallbackDecision(
      job,
      phase,
      'Coordinator returned no valid decision JSON.',
      latencyMs,
    )
  }

  private record(decision: CoordinatorDecision, job: Job): void {
    const mission = this.db
      .prepare('SELECT coordinator_json FROM missions WHERE id = ?')
      .get(job.missionId) as { coordinator_json: string } | undefined
    if (!mission) return
    const coordinator = parseCoordinator({
      id: job.missionId,
      name: job.missionName,
      brief: job.missionBrief,
      status: job.missionStatus,
      coordinator_json: mission.coordinator_json,
    })
    coordinator.provider = job.provider
    coordinator.model = job.model
    coordinator.reasoningEffort = job.reasoning
    coordinator.lastDecision = decision
    coordinator.history = [...coordinator.history, decision].slice(-20)
    this.db
      .prepare('UPDATE missions SET coordinator_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(coordinator), nowIso(), job.missionId)
    if (decision.runId) {
      this.db
        .prepare('UPDATE runs SET coordinator_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(decision), nowIso(), decision.runId)
    }
    this.events.emit(
      'run.updated',
      { runId: decision.runId, coordinator: decision },
      { missionId: job.missionId, ...(decision.runId ? { runId: decision.runId } : {}) },
    )
  }
}

function threadProjectMission(db: RelayDatabase, threadId: string): string {
  const row = db
    .prepare('SELECT mission_id FROM mission_threads WHERE id = ?')
    .get(threadId) as { mission_id: string } | undefined
  return row?.mission_id ?? ''
}
