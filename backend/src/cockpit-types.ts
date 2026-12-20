import type { Harness, MissionDecision, RiskLevel, Run } from './types/domain.js'

export interface GateResult {
  kind: 'writer_lock' | 'capacity' | 'upstream' | 'escalation' | 'mission_canceled' | 'dispatch_hold' | 'takeover' | 'engine_disabled' | 'approval' | 'assignment'
  checkedAt: string
  hard: boolean
  holderRunId?: string
  holderAttempt?: number
  approvalId?: string
  holdId?: string
  waitingSince?: string
  resourceId?: string
}

export interface CockpitRun extends Pick<Run,
  'id' | 'missionId' | 'missionName' | 'missionNameEn' | 'projectId' | 'projectCode' | 'threadId' |
  'agentId' | 'agentName' | 'agentAccent' | 'agentIcon' | 'harness' | 'task' | 'taskEn' | 'state' |
  'turnKind' | 'turnState' | 'startedAt' | 'elapsedSeconds' | 'currentActivity' | 'currentActivityEn' | 'stepId' | 'finalization'
> {
  spaceId?: string
  spaceName?: string
  spaceNameEn?: string
  attempt: number
  queuedSince?: string
  createdAt: string
  updatedAt: string
  gate?: GateResult
}

export interface CockpitRequest {
  id: string
  kind: 'approval' | 'escalation' | 'decision' | 'delivery'
  missionId: string
  title: string
  titleEn?: string
  runId?: string
  createdAt?: string
  risk?: RiskLevel
  decision?: Pick<MissionDecision, 'id' | 'missionId' | 'category' | 'decision' | 'reason' | 'createdAt'>
}

export interface CockpitEngine {
  harness: Harness
  enabled: boolean
  maxConcurrency: number
  running: number
  coordinatorRunning?: number
  queued: number
}

export interface CockpitLock {
  projectId: string
  projectCode: string
  holderRunId: string
  holderAttempt?: number
  waitingRunIds: string[]
}

export interface CockpitAgent {
  id: string
  name: string
  running: number
  queued: number
  runIds: string[]
}

export interface CockpitSnapshot {
  snapshotSeq: number
  generatedAt: string
  coverage: 'complete' | 'partial' | 'stale'
  spaceId?: string
  summary: { running: number; queued: number; waiting: number; paused: number; blocked: number; pendingActions: number }
  runs: CockpitRun[]
  externalHolders: CockpitRun[]
  resources: { engines: CockpitEngine[]; locks: CockpitLock[] }
  requests: CockpitRequest[]
  agents: CockpitAgent[]
}
