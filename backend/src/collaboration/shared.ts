// Row shapes, mappers and enums shared by the collaboration domains.
import type {
  EdgeState,
  Harness,
  MessageAuthorType,
  MessageType,
  MissionEdge,
  MissionIntent,
  MissionMemoryKind,
  MissionMemoryState,
  MissionMessage,
  MissionRelation,
  MissionStep,
  MissionThread,
  RelationType,
  StepAcceptanceCheck,
  ThreadState,
} from '../types.js'
import { parseJson } from '../util.js'

export interface MissionRowLite {
  id: string
  code: string
  name: string
  name_en: string
  project_ids_json: string
  brief: string
  brief_en: string
  space_id?: string | null
  phase?: string | null
  intent?: MissionIntent | null
  analysis_json?: string | null
}

export interface MessageRow {
  seq: number
  id: string
  mission_id: string
  thread_id: string | null
  author_type: MessageAuthorType
  author_name: string
  to_thread_id: string | null
  type: MessageType
  topic: string | null
  body: string
  artifact_id: string | null
  parent_id: string | null
  context_json: string | null
  state: string
  requires_human: number
  round: number
  created_at: string
  resolved_at: string | null
  to_project_code?: string | null
}

export function mapMessage(row: MessageRow): MissionMessage {
  return {
    id: row.id,
    seq: Number(row.seq),
    missionId: row.mission_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    authorType: row.author_type,
    authorName: row.author_name,
    ...(row.to_thread_id ? { toThreadId: row.to_thread_id } : {}),
    ...(row.to_project_code ? { toProjectCode: row.to_project_code } : {}),
    type: row.type,
    ...(row.topic ? { topic: row.topic } : {}),
    body: row.body,
    ...(row.artifact_id ? { artifactId: row.artifact_id } : {}),
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    ...(row.context_json ? { context: parseJson<unknown>(row.context_json, undefined) } : {}),
    state: row.state as MissionMessage['state'],
    requiresHuman: Number(row.requires_human) === 1,
    round: Number(row.round),
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  }
}

export interface ProjectRowLite {
  id: string
  code: string
  name: string
  name_en: string
  allowed_harnesses_json: string
  default_agent_id?: string | null
}

export const DEFAULT_TURN_BUDGET = 20

export interface ThreadRow {
  id: string
  mission_id: string
  project_id: string
  role: string
  harness: Harness
  session_id: string | null
  state: ThreadState
  initial_task: string
  current_goal: string
  goal_completed: number
  worktree: string | null
  branch: string | null
  last_seen_seq: number
  turn_budget: number
  round_grants: number
  agent_id: string | null
  created_at: string
  updated_at: string
  project_code?: string
  project_name?: string
}

export function mapThread(row: ThreadRow): MissionThread {
  return {
    id: row.id,
    missionId: row.mission_id,
    projectId: row.project_id,
    projectCode: row.project_code ?? '',
    projectName: row.project_name ?? '',
    role: row.role,
    harness: row.harness,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    state: row.state,
    initialTask: row.initial_task,
    currentGoal: row.current_goal,
    goalCompleted: Number(row.goal_completed) === 1,
    ...(row.worktree ? { worktree: row.worktree } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    lastSeenSeq: Number(row.last_seen_seq),
    turnBudget: Number(row.turn_budget),
    roundGrants: Number(row.round_grants),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export const ACTIVE_TURN_STATES = [
  'pending_dependency',
  'queued',
  'running',
  'review',
  'waiting_reply',
  'escalated',
]

export const MEMORY_KINDS: MissionMemoryKind[] = [
  'fact',
  'decision',
  'constraint',
  'question',
  'hypothesis',
  'finding',
]

export const MEMORY_STATES: MissionMemoryState[] = ['open', 'confirmed', 'resolved', 'dismissed']


export function acceptanceChecksFromStep(step: {
  acceptance?: string[]
  acceptanceChecks?: Array<{ label?: string; kind?: string; required?: boolean }>
}): StepAcceptanceCheck[] {
  const checks: StepAcceptanceCheck[] = []
  const seen = new Set<string>()
  const push = (
    label: string,
    kind: StepAcceptanceCheck['kind'],
    required: boolean,
  ): void => {
    const clean = label.replace(/\s+/g, ' ').trim().slice(0, 240)
    if (!clean) return
    const key = acceptanceKey(clean)
    if (seen.has(key)) return
    seen.add(key)
    checks.push({ label: clean, kind, required, state: 'pending', detail: '' })
  }
  for (const entry of step.acceptanceChecks ?? []) {
    const kind =
      entry.kind && ACCEPTANCE_CHECK_KINDS.has(entry.kind as StepAcceptanceCheck['kind'])
        ? (entry.kind as StepAcceptanceCheck['kind'])
        : 'manual'
    push(String(entry.label ?? '').trim(), kind, entry.required !== false)
    if (checks.length >= 12) break
  }
  if (checks.length === 0) {
    for (const criterion of step.acceptance ?? []) {
      push(String(criterion ?? '').trim(), 'manual', true)
      if (checks.length >= 12) break
    }
  }
  push('测试或交接证据', 'evidence', true)
  return checks
}

export function clampText(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.length <= maxBytes) return value
  return `${buffer.subarray(0, maxBytes).toString('utf8')}\n\n[truncated]`
}

export const MAX_HANDOFF_BYTES = 1024 * 1024

export const MAX_MESSAGE_BYTES = 16 * 1024

export function stepIsSettled(
  step: Pick<MissionStep, 'state' | 'acceptanceState'>,
): boolean {
  return (
    step.state === 'done' ||
    (step.state === 'canceled' && step.acceptanceState === 'waived')
  )
}

export function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export const ACCEPTANCE_CHECK_KINDS = new Set<StepAcceptanceCheck['kind']>([
  'evidence',
  'test',
  'artifact',
  'manual',
])

export function acceptanceKey(label: string): string {
  return label.replace(/\s+/g, ' ').trim().toLowerCase()
}

export interface TurnRowLite {
  id: string
  thread_id: string | null
  turn_index: number | null
  turn_state: string | null
  state: string
  delivery_cursor: number | null
}

export function canonicalPair(left: string, right: string): [string, string] {
  return left.localeCompare(right) <= 0 ? [left, right] : [right, left]
}

export function normalizeRelationType(value: string | undefined): RelationType | null {
  const raw = (value ?? '').trim().toLowerCase()
  if (!raw) return null
  if (['depends_on', 'depends', 'dependency', '依赖', 'uses'].includes(raw)) {
    return 'dependency'
  }
  if (['parent_of', 'contains', 'hierarchy', '层级', 'upstream_layer'].includes(raw)) {
    return 'hierarchy'
  }
  if (['child_of', 'contained_by', 'downstream_layer'].includes(raw)) {
    return 'hierarchy'
  }
  if (
    ['reports_to', 'subordinate_of', 'authority', '上下级', '下级', 'superior'].includes(raw)
  ) {
    return 'authority'
  }
  if (['supervises', 'superior_of', 'directs'].includes(raw)) {
    return 'authority'
  }
  if (['interface', 'integrates_with', '对接', 'peer', 'contract'].includes(raw)) {
    return 'interface'
  }
  return null
}

export function relationTypeLabel(type: RelationType): string {
  if (type === 'hierarchy') return '层级'
  if (type === 'authority') return '上下级'
  if (type === 'dependency') return '依赖'
  return '接口'
}

export interface EdgeRow {
  id: string
  mission_id: string
  from_thread_id: string
  to_thread_id: string
  gate: string
  state: EdgeState
  handoff_artifact_id: string | null
  frozen_at: string | null
  created_at: string
  updated_at: string
  from_project_code?: string
  to_project_code?: string
  handoff_title?: string | null
  handoff_checksum?: string | null
}

export function mapEdge(row: EdgeRow): MissionEdge {
  return {
    id: row.id,
    missionId: row.mission_id,
    fromThreadId: row.from_thread_id,
    toThreadId: row.to_thread_id,
    fromProjectCode: row.from_project_code ?? '',
    toProjectCode: row.to_project_code ?? '',
    gate: row.gate === 'interface' ? 'interface' : 'upstream_passed',
    state: row.state,
    ...(row.handoff_artifact_id ? { handoffArtifactId: row.handoff_artifact_id } : {}),
    ...(row.handoff_title ? { handoffTitle: row.handoff_title } : {}),
    ...(row.handoff_checksum ? { handoffChecksum: row.handoff_checksum } : {}),
    ...(row.frozen_at ? { frozenAt: row.frozen_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export interface RelationRow {
  id: string
  mission_id: string
  from_project_code: string
  to_project_code: string
  relation_type: RelationType
  topic: string
  detail: string
  source: MissionRelation['source']
  confidence: number
  state: MissionRelation['state']
  created_at: string
  updated_at: string
}

export function mapRelation(row: RelationRow): MissionRelation {
  return {
    id: row.id,
    missionId: row.mission_id,
    fromProjectCode: row.from_project_code,
    toProjectCode: row.to_project_code,
    type: row.relation_type,
    topic: row.topic,
    detail: row.detail,
    source: row.source,
    confidence: Number(row.confidence),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
