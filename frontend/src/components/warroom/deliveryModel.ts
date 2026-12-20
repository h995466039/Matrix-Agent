import type { CollaborationSnapshot, DeliveryEvidence, DeliveryReport, MissionStep, Run } from '../../types'

export function matchesDeliveryReport(snapshot: CollaborationSnapshot, report: DeliveryReport) {
  if (snapshot.mission.id !== report.missionId || !snapshot.mission.managed || snapshot.delivery?.state !== report.state
    || snapshot.deliveryEvidence?.revision !== report.revision || report.evidence?.revision !== report.revision) return false
  const action = snapshot.actions.find(item => item.kind === 'accept_delivery')
  const reportAction = report.actions.find(item => item.kind === 'accept_delivery')
  return action?.id === reportAction?.id && action?.enabled === reportAction?.enabled
    && (!action?.enabled || !!report.report?.seq)
}

export function downstreamReviews(steps: MissionStep[], source: string) {
  if (!source) return []
  const reachable = new Set([source])
  const dependents = new Map<string, string[]>()
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      const current = dependents.get(dependency) ?? []
      current.push(step.id)
      dependents.set(dependency, current)
    }
  }
  for (const id of reachable) {
    for (const dependent of dependents.get(id) ?? []) reachable.add(dependent)
  }
  return steps.filter(step => step.state === 'done' && step.id !== source && reachable.has(step.id))
}

export function deliveryTotals(evidence: DeliveryEvidence | undefined, fallback: Run[]) {
  const counted = new Set<string>()
  const totals = { passed: 0, failed: 0, artifacts: 0 }
  const sources = evidence ? evidence.steps : fallback.map(run => ({
    runId: run.id, attempt: run.attempt, artifacts: run.evidence.artifacts,
    tests: { passed: run.evidence.testsPassed, failed: run.evidence.testsFailed },
  }))
  for (const step of sources) {
    if (!step.runId) continue
    const key = `${step.runId}:${step.attempt}`
    if (counted.has(key)) continue
    counted.add(key)
    totals.artifacts += step.artifacts.length
    totals.passed += step.tests?.passed ?? 0
    totals.failed += step.tests?.failed ?? 0
  }
  return totals
}
