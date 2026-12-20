import { dispatchBlocker } from './cockpit-gates.js'
import { assignmentBlocked } from './assignment-gates.js'
import { takenOver } from './coordinator-runtime/takeover.js'
import type { CockpitAgent, CockpitEngine, CockpitLock, CockpitRequest, CockpitRun, CockpitSnapshot } from './cockpit-types.js'
import { loadDeliveries } from './collaboration/delivery.js'
import { loadDispatchHolds } from './collaboration/dispatch-control.js'
import type { RelayDatabase } from './db.js'
import { notFound } from './errors.js'
import type { Harness, PlatformConfig } from './types/domain.js'
import { nowIso, parseJson } from './util.js'

function* batches(ids: string[]) {
  for (let start = 0; start < ids.length; start += 400) yield ids.slice(start, start + 400)
}

function pendingRequests(db: RelayDatabase): CockpitRequest[] {
  const requests = db.prepare(`SELECT 'approval' AS kind, id, mission_id AS missionId, run_id AS runId,
    title, title_en AS titleEn, risk, requested_at AS createdAt FROM approvals WHERE state = 'pending'`)
    .all() as unknown as CockpitRequest[]
  const escalations = db.prepare(`SELECT 'escalation' AS kind, id, mission_id AS missionId, body AS title,
    created_at AS createdAt, context_json FROM mission_messages
    WHERE requires_human = 1 AND type = 'escalation' AND state = 'pending'`)
    .all() as unknown as Array<CockpitRequest & { context_json: string | null }>
  const linkedDecisions = new Set<string>()
  for (const { context_json, ...request } of escalations) {
    const context = parseJson<{ decisionId?: string; runId?: string } | null>(context_json, null)
    if (typeof context?.decisionId === 'string') linkedDecisions.add(`${request.missionId}:${context.decisionId}`)
    if (typeof context?.runId === 'string') request.runId = context.runId
    requests.push(request)
  }
  const decisions = db.prepare(`SELECT id, mission_id AS missionId, category, decision, reason,
    created_at AS createdAt FROM mission_decisions WHERE state = 'needs_human'`)
    .all() as unknown as Array<NonNullable<CockpitRequest['decision']>>
  for (const decision of decisions) {
    const { id, missionId, reason, createdAt } = decision
    if (!linkedDecisions.has(`${missionId}:${id}`)) {
      requests.push({ kind: 'decision', id, missionId, title: reason, createdAt, decision })
    }
  }
  const candidates = db.prepare(`SELECT 'delivery' AS kind, plan.id, mission.id AS missionId,
    mission.name AS title, mission.name_en AS titleEn FROM missions mission
    JOIN mission_plans plan ON plan.id = (
      SELECT id FROM mission_plans WHERE mission_id = mission.id ORDER BY version DESC LIMIT 1
    ) WHERE mission.intent = 'build' AND mission.phase = 'completed' AND mission.status = 'completed'
    AND NOT EXISTS (SELECT 1 FROM runs WHERE mission_id = mission.id AND state IN ('running','queued','waiting','paused'))
    AND NOT EXISTS (SELECT 1 FROM approvals WHERE mission_id = mission.id AND state = 'pending')
    AND NOT EXISTS (SELECT 1 FROM mission_threads WHERE mission_id = mission.id
      AND state IN ('active','waiting_dependency','waiting_reply','escalated','review'))`)
    .all() as unknown as CockpitRequest[]
  const byMission = new Map(candidates.map((request) => [request.missionId, request]))
  for (const ids of batches([...byMission.keys()])) {
    for (const [missionId, delivery] of loadDeliveries(db, ids)) {
      if (delivery.state === 'pending') requests.push(byMission.get(missionId)!)
    }
  }
  const priority = (request: CockpitRequest) => request.risk === 'high' ? 0 : request.kind === 'delivery' ? 2 : 1
  return requests.sort((left, right) => priority(left) - priority(right) ||
    (left.createdAt ?? '').localeCompare(right.createdAt ?? '') || left.id.localeCompare(right.id))
}

type CoordinatorUsage = (harness: Harness) => number

function readSnapshot(db: RelayDatabase, config: PlatformConfig, spaceId?: string, usage?: CoordinatorUsage): CockpitSnapshot {
  const snapshotSeq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sse_events').get()?.seq)
  const generatedAt = nowIso()
  const timestamp = Date.parse(generatedAt)
  const projectIds = new Set<string>()
  if (spaceId) {
    const space = db.prepare('SELECT project_ids_json FROM spaces WHERE id = ?').get(spaceId)
    if (!space) throw notFound('协作空间', spaceId)
    for (const id of parseJson<string[]>(String(space.project_ids_json), [])) projectIds.add(id)
  }
  const requests = pendingRequests(db)
  const approvals = new Map(requests.filter((request) => request.kind === 'approval').map((request) => [request.runId, request.id]))
  const rows = db.prepare(`SELECT run.id, run.mission_id AS missionId, mission.name AS missionName,
    mission.name_en AS missionNameEn, mission.space_id AS spaceId, space.name AS spaceName, space.name_en AS spaceNameEn,
    (mission.phase = 'canceled' OR mission.status = 'canceled') AS canceled, run.project_id AS projectId,
    project.code AS projectCode, run.task, run.task_en AS taskEn, run.harness, run.state, run.attempt,
    run.started_at AS startedAt, run.elapsed_seconds AS elapsedSeconds, run.created_at AS createdAt, run.updated_at AS updatedAt,
    run.current_activity AS currentActivity, run.current_activity_en AS currentActivityEn,
    run.thread_id AS threadId, run.agent_id AS agentId, run.agent_name AS agentName, run.agent_accent AS agentAccent,
    run.agent_icon AS agentIcon, run.turn_kind AS turnKind, run.turn_state AS turnState, run.step_id AS stepId,
    finalization.state AS finalizationState, finalization.attempts AS finalizationAttempts,
    finalization.last_error AS finalizationLastError, finalization.next_retry_at AS finalizationNextRetryAt,
    finalization.started_at AS finalizationStartedAt, finalization.completed_at AS finalizationCompletedAt,
    finalization.updated_at AS finalizationUpdatedAt
    FROM runs run JOIN missions mission ON mission.id = run.mission_id JOIN projects project ON project.id = run.project_id
    LEFT JOIN spaces space ON space.id = mission.space_id
    LEFT JOIN run_finalization_jobs finalization
      ON finalization.run_id = run.id AND finalization.attempt = run.attempt
    WHERE run.state IN ('running','queued','paused','waiting','blocked')
      OR run.id IN (SELECT writer_lock FROM projects WHERE writer_lock IS NOT NULL AND writer_lock != '')
      OR finalization.state <> 'completed'
    ORDER BY run.created_at, run.rowid`).all() as unknown as Array<CockpitRun & { canceled: number }>
  const locks = db.prepare(`SELECT id AS projectId, code AS projectCode, writer_lock AS holderRunId
    FROM projects WHERE writer_lock IS NOT NULL AND writer_lock != '' ORDER BY code`).all() as unknown as CockpitLock[]
  const engines: CockpitEngine[] = config.harnesses.map(({ harness, enabled, maxConcurrency }) => {
    const coordinatorRunning = usage?.(harness) ?? 0
    return { harness, enabled, maxConcurrency, running: coordinatorRunning, queued: 0,
      ...(coordinatorRunning ? { coordinatorRunning } : {}) }
  })
  const engineById = new Map(engines.map((engine) => [engine.harness, engine]))
  const canceledMissions = new Set<string>()
  const queuedMissions = new Set<string>()
  const allRuns = new Map<string, CockpitRun>()
  const runs: CockpitRun[] = []
  const summary = { running: 0, queued: 0, waiting: 0, paused: 0, blocked: 0, pendingActions: requests.length }
  let coverage: CockpitSnapshot['coverage'] = 'complete'
  for (const { canceled, ...run } of rows) {
    const finalizationRow = run as CockpitRun & {
      finalizationState?: string | null
      finalizationAttempts?: number | null
      finalizationLastError?: string | null
      finalizationNextRetryAt?: string | null
      finalizationStartedAt?: string | null
      finalizationCompletedAt?: string | null
      finalizationUpdatedAt?: string | null
    }
    if (finalizationRow.finalizationState) {
      finalizationRow.finalization = {
        state: finalizationRow.finalizationState as NonNullable<CockpitRun['finalization']>['state'],
        attempts: Number(finalizationRow.finalizationAttempts) || 0,
        ...(finalizationRow.finalizationLastError ? { lastError: finalizationRow.finalizationLastError } : {}),
        ...(finalizationRow.finalizationNextRetryAt ? { nextRetryAt: finalizationRow.finalizationNextRetryAt } : {}),
        startedAt: finalizationRow.finalizationStartedAt ?? finalizationRow.createdAt,
        ...(finalizationRow.finalizationCompletedAt ? { completedAt: finalizationRow.finalizationCompletedAt } : {}),
        updatedAt: finalizationRow.finalizationUpdatedAt ?? finalizationRow.updatedAt,
      }
      delete finalizationRow.finalizationState
      delete finalizationRow.finalizationAttempts
      delete finalizationRow.finalizationLastError
      delete finalizationRow.finalizationNextRetryAt
      delete finalizationRow.finalizationStartedAt
      delete finalizationRow.finalizationCompletedAt
      delete finalizationRow.finalizationUpdatedAt
    }
    for (const key of Object.keys(run) as Array<keyof CockpitRun>) {
      if (run[key] === null) delete run[key]
    }
    allRuns.set(run.id, run)
    const state = run.state
    const finalizationPending = run.finalization?.state !== undefined && run.finalization.state !== 'completed'
    if (state !== 'running' && state !== 'queued' && state !== 'paused' && state !== 'waiting' && state !== 'blocked' && !finalizationPending) continue
    if (canceled) canceledMissions.add(run.missionId)
    if (state === 'queued') queuedMissions.add(run.missionId)
    if (state === 'running' || state === 'queued') {
      const engine = engineById.get(run.harness)
      if (engine) engine[state]++
      else coverage = 'partial'
      const elapsed = Math.floor((timestamp - Date.parse(run.startedAt)) / 1000)
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        if (state === 'queued') run.queuedSince = run.startedAt
        run.elapsedSeconds = Math.max(run.elapsedSeconds, elapsed)
      }
    }
    if (spaceId && run.spaceId !== spaceId) continue
    runs.push(run)
    projectIds.add(run.projectId)
    if (state === 'running' || state === 'queued' || state === 'waiting' || state === 'paused' || state === 'blocked') {
      summary[state]++
    }
  }
  const scopedLocks = locks.filter((lock) => !spaceId || projectIds.has(lock.projectId))
  const lockByProject = new Map(scopedLocks.map((lock) => [lock.projectId, lock]))
  const externalHolders: CockpitRun[] = []
  const scopedIds = new Set(runs.map((run) => run.id))
  for (const lock of scopedLocks) {
    lock.waitingRunIds = []
    const holder = allRuns.get(lock.holderRunId)
    if (!holder || holder.projectId !== lock.projectId) {
      coverage = 'partial'
      continue
    }
    lock.holderAttempt = holder.attempt
    if (!scopedIds.has(holder.id)) externalHolders.push(holder)
  }
  const holdIds = new Map<string, string>()
  for (const ids of batches([...queuedMissions])) {
    for (const [missionId, hold] of loadDispatchHolds(db, ids)) holdIds.set(missionId, hold.id)
  }
  const agents = new Map<string, CockpitAgent>()
  for (const run of [...runs, ...externalHolders]) {
    const approvalId = approvals.get(run.id)
    const engine = engineById.get(run.harness)
    if (run.state === 'queued' && engine) {
      const lock = lockByProject.get(run.projectId)
      const blocker = dispatchBlocker({
        id: run.id, projectId: run.projectId, harness: run.harness, turnKind: run.turnKind, turnState: run.turnState,
        canceled: canceledMissions.has(run.missionId), holdId: holdIds.get(run.missionId),
        get takeover() { return takenOver(db, run.missionId, run.projectId) },
        get assignmentBlocked() { return assignmentBlocked(db, run.missionId, { ...run, runId: run.id }) },
        running: engine.running, enabled: engine.enabled, maxConcurrency: engine.maxConcurrency,
        oneWriterPerRepo: config.oneWriterPerRepo, holderRunId: lock?.holderRunId, holderAttempt: lock?.holderAttempt,
        holderBlocked: !!lock && allRuns.get(lock.holderRunId)?.state === 'blocked',
      }, generatedAt)
      run.gate = blocker?.gate
      run.currentActivity = blocker?.message ?? '等待调度。'
      run.currentActivityEn = blocker?.reason ?? 'Awaiting dispatch.'
      if (run.gate?.kind === 'writer_lock') lock?.waitingRunIds.push(run.id)
    } else if (run.state === 'blocked' && approvalId) {
      run.gate = { kind: 'approval', hard: true, checkedAt: generatedAt, approvalId }
    } else if (run.turnState === 'escalated') {
      run.gate = { kind: 'escalation', hard: true, checkedAt: generatedAt }
    }
    if (!scopedIds.has(run.id) || !run.agentId) continue
    const agent: CockpitAgent = agents.get(run.agentId) ?? {
      id: run.agentId, name: run.agentName || run.agentId, running: 0, queued: 0, runIds: [],
    }
    agent.runIds.push(run.id)
    if (run.state === 'running' || run.state === 'queued') agent[run.state]++
    agents.set(agent.id, agent)
  }
  return {
    snapshotSeq, generatedAt, coverage, spaceId, summary, runs, externalHolders, requests,
    resources: { engines, locks: scopedLocks }, agents: [...agents.values()],
  }
}

export function cockpitSnapshot(db: RelayDatabase, config: PlatformConfig, spaceId?: string, usage?: CoordinatorUsage): CockpitSnapshot {
  db.exec('SAVEPOINT cockpit_read')
  try {
    return readSnapshot(db, config, spaceId, usage)
  } finally {
    db.exec('RELEASE SAVEPOINT cockpit_read')
  }
}
