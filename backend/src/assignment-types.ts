export interface BriefContent {
  goal: string
  constraints: string[]
  exclusions: string[]
  acceptance: string[]
  openQuestions: string[]
}

export interface Brief extends BriefContent {
  briefId: string
  spaceId: string
  revision: number
  createdAt: string
  proposalId?: string
  proposalRevision?: number
}

export interface WorkPackage {
  packageId: string
  title: string
  projectId: string
  role: string
  agentId?: string
  inputs: string[]
  dependsOn: string[]
  autonomy: string
  deliverables: string[]
  acceptance: string[]
  stepIds: string[]
}

export interface ProposalInput {
  briefRevision: number
  baseProposalId?: string
  workPackages: WorkPackage[]
  contracts: string[]
  rationale: string
}

export interface AssignmentStep {
  id: string
  projectId: string
  title: string
  description: string
  dependsOn: string[]
  acceptance: string[]
  agentId?: string
  role: string
}

export interface ConfirmationInput {
  briefRevision: number
  proposalRevision: number
  assignmentDigest: string
  planId?: string
  planVersion?: number
}

export interface Confirmation extends ConfirmationInput {
  confirmationId: string
  state: 'unbound' | 'bound' | 'invalidated'
  confirmedAt: string
  confirmedBy: string
}

export interface Proposal extends ProposalInput {
  proposalId: string
  revision: number
  briefId: string
  brief: Brief
  assignmentDigest: string
  current: boolean
  differences: string[]
  missionId?: string
  planId?: string
  planVersion?: number
  planSteps?: AssignmentStep[]
  confirmation?: Confirmation
  startedAt?: string
}

export const managedStart = Symbol('managedStart')

export interface StartAuthorization {
  expectedPlanId?: string
  expectedPlanVersion?: number
  confirmationId?: string
  [managedStart]?: string
}
