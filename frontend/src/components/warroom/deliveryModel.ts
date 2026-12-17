import type { DeliveryEvidence, MissionStep, Run } from '../../types'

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
