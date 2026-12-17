import type { CockpitEngine, CockpitRun, CockpitSnapshot } from '../types'

export interface FlightFrame {
  at: string
  engines: CockpitEngine[]
  runs: Pick<CockpitRun, 'id' | 'attempt' | 'projectCode' | 'harness' | 'state' | 'missionId' | 'projectId'>[]
  key: string
}

export function recordDispatch(history: FlightFrame[], snapshot: CockpitSnapshot): FlightFrame[] {
  if (snapshot.coverage !== 'complete') return history
  const { engines, locks } = snapshot.resources
  const runs = snapshot.runs.map(({ id, attempt, projectCode, harness, state, gate, missionId, projectId }) => ({
    id, attempt, projectCode, harness, state, missionId, projectId, gate: gate?.kind,
  }))
  const key = JSON.stringify([engines, runs, locks.map(lock => [lock.projectId, lock.holderRunId, lock.holderAttempt])])
  if (history.at(-1)?.key === key) return history
  return [...history.slice(-29), { at: snapshot.generatedAt, engines, runs, key }]
}
