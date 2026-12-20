export interface ConversationEntry {
  seq: number
  kind: 'goal' | 'mission' | 'message' | 'run' | 'output' | 'artifact' | 'finalization' | 'delivery' | 'approval' | 'step'
  createdAt: string
  actor: 'human' | 'system' | 'agent' | 'coordinator'
  author: string
  body: string
  projectCode?: string
  toProjectCode?: string
  runId?: string
  attempt?: number
  state?: string
  sourceId?: string
  parentId?: string
  topic?: string
  originalBody?: string
  outputGroup?: number
  evidenceSeqs?: number[]
}

export interface ConversationPage {
  missionId: string
  highWater: number
  hasMore: boolean
  entries: ConversationEntry[]
  coverage: 'partial' | 'complete'
  archive: {
    throughSeq: number
    syncedAt?: string
    state: 'pending' | 'current' | 'retrying'
  }
}

export type ManagedCommand =
  | { kind: 'ask'; text: string }
  | { kind: 'retry'; jobId: string }
  | { kind: 'authorize'; digest: string }
  | { kind: 'decide'; id: string; decision: 'answer' | 'approve' | 'reject'; text: string }
  | { kind: 'takeover'; projectId: string; revision: string }
  | { kind: 'project_note'; projectId: string; token: string; text: string }
  | { kind: 'handback'; projectId: string; token: string; revision: string }

export interface ManagedTakeover {
  projectId: string
  projectCode: string
  executor: string
  running: string[]
  queued: string[]
  dependencies: string[]
  revision: string
  active?: { token: string; startedAt: string; notes: number; changed: boolean }
  blocked?: string
}

export interface ManagedDecision {
  id: string
  question: string
  reason: string
  projects: string[]
  evidenceSeqs: number[]
  recommendation?: string
  ready: boolean
  budget: 'turn' | 'round' | null
}

export interface ManagedSession {
  missionId: string
  takeovers: ManagedTakeover[]
  cases?: CollaborationCase[]
  decisions?: ManagedDecision[]
  harness: 'PI' | 'DSH' | 'OPENCODE'
  model: string
  selectedProjects: string[]
  job?: {
    id: string
    kind: 'route' | 'ask' | 'report'
    state: 'queued' | 'running' | 'failed'
    error?: string
  }
  authorization?: { planId: string; planVersion: number; digest: string; authorized: boolean; renewal?: boolean }
  entries: ConversationEntry[]
  highWater: number
  hasMore: boolean
}

export type SpaceCommand = Extract<ManagedCommand, { kind: 'ask' | 'retry' }>

export interface SpaceEvidence {
  missionId: string
  missionName: string
  seq: number
  body: string
  createdAt: string
}

export interface SpaceEntry extends ConversationEntry {
  evidence?: SpaceEvidence[]
}

export interface SpaceSession {
  spaceId: string
  harness: ManagedSession['harness']
  model: string
  entries: SpaceEntry[]
  highWater: number
  hasMore: boolean
  job?: NonNullable<ManagedSession['job']> & { kind: 'ask' }
}

export interface CaseEvent {
  seq: number
  kind: 'requested' | 'sent' | 'merged' | 'reused' | 'answered' | 'escalated' | 'decided' | 'rejected' | 'resolved'
  runId?: string
  attempt?: number
  messageId?: string
  decisionId?: string
  consumerStepId?: string
  checkId?: string
  contractRevision?: string
  body: string
  createdAt: string
}

export interface CollaborationCase {
  id: string
  missionId: string
  requesterProjectId: string
  requesterProjectCode: string
  targetProjectId?: string
  targetProjectCode: string
  purpose: string
  reason: string
  expectedResult: string
  relatedStepIds: string[]
  dependencyRefs: string[]
  evidenceRefs: string[]
  blocking: boolean
  state: 'sent' | 'answered' | 'escalated' | 'decided' | 'rejected' | 'resolved'
  questionMessageId?: string
  answerMessageId?: string
  escalationMessageId?: string
  answer?: string
  decision?: string
  resolution?: string
  createdAt: string
  updatedAt: string
  events: CaseEvent[]
}

export interface ReplayRelation {
  id: string
  kind: 'case' | 'message'
  records: ConversationEntry[]
}

export interface MissionReplay {
  missionId: string
  at: number
  anchor: ConversationEntry
  previous?: number
  coverage: 'complete' | 'partial'
  limited: boolean
  goal?: ConversationEntry
  phase?: ConversationEntry
  delivery?: ConversationEntry
  report?: ConversationEntry
  projects: ConversationEntry[]
  relations: ReplayRelation[]
  timeline: ConversationEntry[]
}
