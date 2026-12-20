import type { DeliveryEvidence, MissionAction, MissionDelivery, MissionStep, StepAcceptanceCheck } from '../types/domain.js'

export interface AcceptanceRequirementRun {
  runId: string
  attempt?: number
  projectCode: string
  stepId: string
}

export interface AcceptanceRequirement {
  id: string
  text: string
  source: 'brief' | 'goal'
  workPackageIds: string[]
  projectCodes: string[]
  stepIds: string[]
  runs: AcceptanceRequirementRun[]
  checks: StepAcceptanceCheck[]
  conclusion: 'passed' | 'failed' | 'unverified' | 'waived'
  reason?: string
  waiver?: { decisionId: string; reason: string }
}

export interface ManagedAcceptance {
  goal: string
  planSummary: string
  requirements: AcceptanceRequirement[]
  matrix: Array<Pick<MissionStep, 'id' | 'title' | 'projectCode' | 'description' | 'acceptance' | 'acceptanceState' | 'runId'> & {
    checks: MissionStep['acceptanceChecks']
  }>
}

export interface DeliveryReport extends ManagedAcceptance {
  missionId: string
  state: MissionDelivery['state'] | 'unavailable'
  revision?: string
  report?: { seq: number; createdAt: string; body: string; evidenceSeqs: number[] }
  evidence?: DeliveryEvidence
  actions: MissionAction[]
}
