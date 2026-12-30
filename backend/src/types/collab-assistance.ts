/** Read model shared by the Collab operator API and task board. */
export interface AgentProfile {
  sessionId: string
  agentId: string
  title: string
  model: string | null
  role: string
  state: string
  projectCode: string | null
  skills: string[]
  activeDispatches: number
  settled: number
  failed: number
  available: boolean
}

export interface Candidate extends AgentProfile {
  score: number
  reasons: string[]
}

export interface ExecutionAlert {
  kind: 'stalled' | 'timeout' | 'repeated_failure'
  taskId: string | null
  dispatchId: string
  sessionId: string | null
  count: number
  lastActivityAt: string
}

interface Assessment {
  id: string
  taskId: string
  status: 'pending' | 'completed' | 'fallback' | 'unknown'
  reason: string | null
  model: string | null
  elapsedMs: number | null
}

export interface Assignment extends Assessment {
  sessionId: string | null
  candidates: Candidate[]
  /** Model probability for the selected worker. Rules-only matches have no probability. */
  probability: number | null
}

export type QualityFinding = 'missing' | 'indirect' | 'conflict' | 'supported' | 'unknown'

export interface TaskReview extends Assessment {
  dispatchId: string | null
  messageId: string | null
  finding: QualityFinding
  checks: Array<{ kind: 'coverage' | 'evidence' | 'consistency'; passed: boolean | null; source?: 'report' }>
}

export interface CollabAssistance {
  runId: string
  mode: 'off' | 'observe' | 'assist'
  profile: string | null
  agents: AgentProfile[]
  alerts: ExecutionAlert[]
  assignments: Assignment[]
  reviews: TaskReview[]
}
