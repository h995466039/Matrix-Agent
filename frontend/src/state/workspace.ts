import type { CollaborationSnapshot, HarnessConfig, Locale, Mission, MissionMessage, Run } from '../types'

export type RunTarget = Pick<Run, 'id' | 'missionId' | 'projectId' | 'attempt'>

export function matchesRun(target: RunTarget, actual: RunTarget) {
  return actual.id === target.id && actual.missionId === target.missionId && actual.projectId === target.projectId
    && !!actual.attempt && (target.attempt === undefined || target.attempt === actual.attempt)
}

export function resolveRunTarget(link?: RunTarget, selected?: RunTarget) {
  if (!link) return selected
  return selected && matchesRun(link, selected) ? selected : link
}

export function engineStatus(engine: HarnessConfig) {
  if (!engine.enabled) return 'disabled'
  return engine.lastProbeAt ? engine.status : 'unknown'
}

export function engineStatusLabel(engine: HarnessConfig, locale: Locale) {
  const labels = {
    disabled: ['已停用', 'Disabled'], unknown: ['未探测', 'Not probed'],
    online: ['在线', 'Online'], degraded: ['异常', 'Degraded'], offline: ['离线', 'Offline'],
  }
  return labels[engineStatus(engine)][locale === 'zh' ? 0 : 1]
}

export function isClosed(mission: Mission) {
  return mission.phase === 'completed' || mission.phase === 'canceled' || mission.status === 'completed' || mission.status === 'canceled'
}

export function isRunning(mission: Mission) {
  return !isClosed(mission) && (mission.runningTurns ?? 0) > 0
}

/** A coordinator decision can also have an inbox escalation. Its reply resolves both. */
export function pendingDecisions(snapshot: CollaborationSnapshot | null, escalations: MissionMessage[]) {
  const linked = new Set(escalations.map(item => (item.context as { decisionId?: string } | undefined)?.decisionId))
  return (snapshot?.decisions ?? []).filter(item => item.state === 'needs_human' && !linked.has(item.id))
}

/** Bootstrap is a bounded, global list. Do not lose turns of older tasks when new work arrives. */
export function mergeMissionRuns(snapshot: CollaborationSnapshot | null, recent: Run[]) {
  if (!snapshot) return recent
  const byId = new Map(snapshot.turns.map(turn => [turn.id, turn]))
  for (const run of recent) {
    if (run.missionId !== snapshot.mission.id) continue
    const turn = byId.get(run.id)
    if (turn && (run.attempt ?? 1) !== (turn.attempt ?? 1)) {
      if ((run.attempt ?? 1) > (turn.attempt ?? 1)) byId.set(run.id, run)
      continue
    }
    // SSE can carry fresher running output, but a stale global summary must not reopen a finished turn.
    if (!turn || turn.state === run.state || !['passed', 'failed', 'completed', 'canceled'].includes(turn.state)) byId.set(run.id, run)
  }
  return [...byId.values()].toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))
}
