/** Type-only wire contract shared by the cockpit and the collaboration API. */
export type DirectionMode = 'notify' | 'revalidate'

export type DirectionInput = {
  text: string
  messageId?: string
  projectCodes?: string[]
}

export type DirectionStepImpact = {
  stepId: string
  projectCode: string
  title: string
  state: string
  acceptanceState: string
  needsReview: boolean
  reason: 'target' | 'dependency' | 'interface' | 'same_project'
  detail: string
}

export type DirectionPreview = {
  revision: string
  projectCodes: string[]
  affectedProjectCodes: string[]
  steps: DirectionStepImpact[]
  runningProjectCodes: string[]
  blockers: string[]
  warnings: string[]
  canRevalidate: boolean
  canNotify: boolean
}

export type DirectionTestCounts = {
  passed: number
  failed: number
  skipped: number
  total: number
}

export type DirectionReceipt = {
  projectCode: string
  threadId: string
  notifiedAt: string
  contextAt?: string
  acknowledgedAt?: string
  ackRunId?: string
  ackNote?: string
  executedAt?: string
  runId?: string
  verificationRunId?: string
  /** Latest associated turn with measured CLI test counts, which may be work or verification. */
  testRunId?: string
  testCounts?: DirectionTestCounts
  artifactIds: string[]
}

export type MissionDirection = {
  id: string
  text: string
  createdAt: string
  mode: DirectionMode
  projectCodes: string[]
  messageId: string
  receipts: DirectionReceipt[]
}

export type DirectionAck = { id: string; note?: string }

export type DirectionSubmission = DirectionInput & {
  mode?: DirectionMode
  revision?: string
}
