import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { StudioEventStore } from './events.js'
import type { CollabAdvisor } from '../system-one/collab-advisor.js'
import type { AgentSessionPort, CollabActor, CollabRole, SessionStateChangeEvent } from './contracts.js'
import { ApiError, notFound } from '../errors.js'
import { makeId, nowIso, parseJson } from '../util.js'

export interface CollabServiceDeps {
  db: RelayDatabase
  env: RuntimeEnvironment
  events: StudioEventStore
  sessions: AgentSessionPort
  advisor?: CollabAdvisor
  /** Optional dispatch timeout override (defaults to 30 minutes or MATRIX_COLLAB_DISPATCH_TIMEOUT_MS). */
  dispatchTimeoutMs?: number
}

export interface CollabPolicy {
  maxParticipants: number
  maxActiveDispatches: number
  allowWorkerCreateTasks: boolean
  allowWorkerDispatch: boolean
  allowWorkerWakeAgents: boolean
  maxMessageBody: number
  maxMessageHops: number
  rateLimitPerMinute: number
  autoStartCoordinator: boolean
  autoSettleOnIdle: boolean
  allowCoordinatorResolveGates?: boolean
}

export const DEFAULT_COLLAB_POLICY: Readonly<CollabPolicy> = Object.freeze({
  maxParticipants: 8,
  maxActiveDispatches: 4,
  allowWorkerCreateTasks: true,
  allowWorkerDispatch: false,
  allowWorkerWakeAgents: false,
  maxMessageBody: 16000,
  maxMessageHops: 12,
  rateLimitPerMinute: 60,
  autoStartCoordinator: false,
  autoSettleOnIdle: true,
})

const RUN_STATES = new Set(['open', 'active', 'paused', 'completed', 'canceled'])
const PARTICIPANT_ROLES = new Set(['coordinator', 'worker', 'observer'])
const TASK_STATES = new Set(['todo', 'in_progress', 'blocked', 'review', 'done', 'canceled'])
const DISPATCH_STATES = new Set(['queued', 'starting', 'running', 'settled', 'failed', 'canceled', 'abandoned'])
const ACTIVE_DISPATCH_STATES = new Set(['queued', 'starting', 'running'])
const MESSAGE_KINDS = new Set(['ask', 'reply', 'handoff', 'escalate', 'info', 'result'])
const GATE_STATES = new Set(['open', 'resolved', 'canceled'])
const TERMINAL_SESSION_STATES = new Set(['exited', 'failed', 'stopped', 'unknown'])
const WAKEABLE_SESSION_STATES = new Set(['exited', 'failed', 'stopped'])
const DISPATCH_TIMEOUT_DEFAULT_MS = 30 * 60 * 1000
const INBOX_WAIT_MAX_SEC = 25
const SUMMARY_MAX_CHARS = 2048
const SETTLE_SUMMARY_MAX_CHARS = 4096

const POLICY_INT_BOUNDS: Record<string, [number, number]> = {
  maxParticipants: [1, 1000],
  maxActiveDispatches: [1, 100],
  maxMessageBody: [1, 200000],
  maxMessageHops: [0, 1000],
  rateLimitPerMinute: [1, 100000],
}

const POLICY_BOOL_KEYS = new Set([
  'allowWorkerCreateTasks',
  'allowWorkerDispatch',
  'allowWorkerWakeAgents',
  'autoStartCoordinator',
  'autoSettleOnIdle',
  'allowCoordinatorResolveGates',
])

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncateHard(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  const marker = '…[truncated]'
  if (maxChars <= marker.length) return value.slice(0, maxChars)
  return `${value.slice(0, maxChars - marker.length)}${marker}`
}

function sanitizeSessionTitle(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : ''
  const cleaned = raw.replace(/[\u0000\r\n]+/g, ' ').trim()
  const resolved = cleaned || fallback.replace(/[\u0000\r\n]+/g, ' ').trim() || 'Worker'
  return resolved.slice(0, 200)
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

export function redactCollabSecrets(value: string): string {
  let output = value
  output = output.replace(/mst_[A-Za-z0-9_-]{8,}/g, 'mst_[redacted]')
  output = output.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]')
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  output = output.replace(
    /\b((?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)[A-Za-z0-9_-]*)\s*([:=])\s*(["']?)([^\s"',;]+)\3/gi,
    '$1$2$3[redacted]$3',
  )
  return output
}

function summarizePayload(payloadJson: string | null | undefined): string {
  const parsed = parseJson<unknown>(payloadJson, null)
  let text = ''
  if (typeof parsed === 'string') {
    text = parsed
  } else if (isPlainObject(parsed)) {
    for (const key of ['text', 'message', 'summary', 'content', 'output', 'body', 'result', 'error', 'status', 'state']) {
      const candidate = parsed[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        text = candidate
        break
      }
    }
    if (!text) text = JSON.stringify(parsed)
  } else if (parsed !== null && parsed !== undefined) {
    try {
      text = JSON.stringify(parsed)
    } catch {
      text = String(parsed)
    }
  }
  return truncateHard(redactCollabSecrets(stripAnsi(text)), SUMMARY_MAX_CHARS)
}

function parseLimit(value: unknown, fallback = 50, max = 200): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(Math.trunc(parsed), max))
}

function parseNonNegativeCursor(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw validationError('游标必须是非负整数。', 'Cursor must be a non-negative integer.', { value })
    return Math.trunc(value)
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  throw validationError('游标必须是数字 rowid 或消息 ID。', 'Cursor must be a numeric rowid or message id.', { value })
}

function parseBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

function actorOf(actorInput?: Partial<CollabActor> | null): CollabActor {
  if (!actorInput || actorInput.kind === undefined || actorInput.kind === 'operator') {
    return { kind: 'operator' }
  }
  if (actorInput.kind === 'session') {
    if (typeof actorInput.sessionId !== 'string' || !actorInput.sessionId.trim()) {
      throw new ApiError(403, 'FORBIDDEN', '缺少会话身份。', 'Missing session identity.')
    }
    return {
      kind: 'session',
      sessionId: actorInput.sessionId,
      ...(actorInput.role ? { role: actorInput.role } : {}),
      scopes: Array.isArray(actorInput.scopes) ? actorInput.scopes.filter((entry): entry is string => typeof entry === 'string') : [],
    }
  }
  throw new ApiError(403, 'FORBIDDEN', '未知的协作主体身份。', 'Unknown collab actor kind.', { kind: actorInput.kind })
}

function actorLabel(actor: CollabActor): string {
  return actor.kind === 'operator' ? 'operator' : `session:${actor.sessionId}`
}

function requireString(value: unknown, field: string, minLen = 1, maxLen = 100000): string {
  if (typeof value !== 'string') {
    throw validationError(`${field} 必须是字符串。`, `${field} must be a string.`, { field })
  }
  if (value.length < minLen || value.length > maxLen) {
    throw validationError(
      `${field} 长度必须在 ${minLen}–${maxLen} 之间。`,
      `${field} length must be between ${minLen} and ${maxLen}.`,
      { field, length: value.length },
    )
  }
  return value
}

function requireNonEmptyTrimmed(value: unknown, field: string, maxLen = 200): string {
  const text = requireString(value, field, 1, maxLen).trim()
  if (!text) {
    throw validationError(`${field} 不能为空。`, `${field} must not be blank.`, { field })
  }
  return text
}

function optionalString(value: unknown, field: string, maxLen: number): string {
  if (value === undefined || value === null) return ''
  return requireString(value, field, 0, maxLen)
}

function normalizePolicyPatch(input: unknown, base: CollabPolicy): CollabPolicy {
  const result: CollabPolicy = { ...base }
  if (input === undefined || input === null) return result
  if (!isPlainObject(input)) {
    throw validationError('policy 必须是对象。', 'policy must be an object.')
  }
  for (const [key, raw] of Object.entries(input)) {
    if (raw === undefined) continue
    const bounds = POLICY_INT_BOUNDS[key]
    if (bounds) {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < bounds[0] || raw > bounds[1]) {
        throw validationError(
          `策略字段 ${key} 必须是 ${bounds[0]}–${bounds[1]} 的整数。`,
          `Policy field ${key} must be an integer between ${bounds[0]} and ${bounds[1]}.`,
          { field: key, value: raw },
        )
      }
      ;(result as any)[key] = raw
      continue
    }
    if (POLICY_BOOL_KEYS.has(key)) {
      if (typeof raw !== 'boolean') {
        throw validationError(`策略字段 ${key} 必须是布尔值。`, `Policy field ${key} must be a boolean.`, { field: key, value: raw })
      }
      if (key === 'allowCoordinatorResolveGates') {
        result.allowCoordinatorResolveGates = raw
      } else {
        ;(result as any)[key] = raw
      }
      continue
    }
    throw validationError(`未知策略字段 ${key}。`, `Unknown policy field ${key}.`, { field: key })
  }
  return result
}

function mergePolicyFromJson(policyJson: string | null | undefined, patch?: unknown): CollabPolicy {
  const parsed = parseJson<unknown>(policyJson, {})
  let base: CollabPolicy
  try {
    base = normalizePolicyPatch(parsed, { ...DEFAULT_COLLAB_POLICY })
  } catch {
    base = { ...DEFAULT_COLLAB_POLICY }
  }
  return normalizePolicyPatch(patch, base)
}

export function parseDbPolicy(policyJson: string | null | undefined): CollabPolicy {
  const parsed = parseJson<unknown>(policyJson, {})
  try {
    return normalizePolicyPatch(parsed, { ...DEFAULT_COLLAB_POLICY })
  } catch {
    return { ...DEFAULT_COLLAB_POLICY }
  }
}

function mapRunRow(row: any): any {
  return {
    id: row.id,
    spaceId: row.space_id,
    title: row.title,
    goal: row.goal ?? '',
    state: row.state,
    coordinatorSessionId: row.coordinator_session_id ?? null,
    createdBy: row.created_by,
    policy: parseDbPolicy(row.policy_json),
    version: Number(row.version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
  }
}

function mapParticipantRow(row: any): any {
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    role: row.role,
    joinedAt: row.joined_at,
    leftAt: row.left_at ?? null,
    agentId: row.session_agent_id ?? null,
    state: row.session_state ?? null,
    title: row.session_title ?? null,
    mode: row.session_mode ?? null,
    model: row.session_model ?? null,
    worktreePath: row.session_worktree_path ?? null,
    pid: row.session_pid === undefined || row.session_pid === null ? null : Number(row.session_pid),
  }
}

function mapTaskRow(row: any): any {
  return {
    id: row.id,
    runId: row.run_id,
    parentTaskId: row.parent_task_id ?? null,
    title: row.title,
    description: row.description ?? '',
    state: row.state,
    priority: Number(row.priority ?? 0),
    labels: parseJson<string[]>(row.labels_json, []),
    assigneeSessionId: row.assignee_session_id ?? null,
    createdBy: row.created_by,
    sortOrder: Number(row.sort_order ?? 0),
    version: Number(row.version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null,
  }
}

function mapMessageRow(row: any): any {
  const rowId = Number(row.__rowid ?? row.rowid ?? 0)
  return {
    id: row.id,
    runId: row.run_id,
    fromKind: row.from_kind,
    fromSessionId: row.from_session_id ?? null,
    toKind: row.to_kind,
    toSessionId: row.to_session_id ?? null,
    kind: row.kind,
    body: row.body,
    refs: parseJson<unknown[]>(row.refs_json, []),
    taskId: row.task_id ?? null,
    replyToMessageId: row.reply_to_message_id ?? null,
    clientRequestId: row.client_request_id ?? null,
    state: row.state,
    hops: Number(row.hops ?? 0),
    createdAt: row.created_at,
    readAt: row.read_at ?? null,
    repliedAt: row.replied_at ?? null,
    rowId,
    cursor: String(rowId),
  }
}

function mapDispatchRow(row: any): any {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id ?? null,
    senderSessionId: row.sender_session_id ?? null,
    recipientSessionId: row.recipient_session_id ?? null,
    workerSessionId: row.worker_session_id ?? null,
    mode: row.mode,
    prompt: row.prompt ?? '',
    state: row.state,
    fenceEpoch: Number(row.fence_epoch ?? 0),
    keepOpen: Boolean(Number(row.keep_open ?? 0)),
    resultMessageId: row.result_message_id ?? null,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at ?? null,
    settledAt: row.settled_at ?? null,
    error: parseJson<unknown>(row.error_json, null),
  }
}

function mapGateRow(row: any): any {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id ?? null,
    title: row.title,
    description: row.description ?? '',
    state: row.state,
    requestedBySessionId: row.requested_by_session_id ?? null,
    options: parseJson<unknown[]>(row.options_json, []),
    resolution: parseJson<unknown>(row.resolution_json, null),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
    resolvedBy: row.resolved_by ?? null,
  }
}

interface DeliveryOutcome {
  state: 'delivered' | 'queued' | 'failed'
  attempted: boolean
  reason?: string
  sessionState?: string | null
  error?: string
  errorObject?: unknown
  woke?: boolean
}

/**
 * Collab runs, tasks, messages, dispatches, workers and gates.
 *
 * The service persists all state in the v31 collab tables and drives agent
 * sessions exclusively through the AgentSessionPort. Session rows are read
 * directly from `studio_agent_sessions` for state/worktree summaries.
 */
export class CollabService {
  private readonly db: RelayDatabase
  private readonly events: StudioEventStore
  private readonly sessions: AgentSessionPort
  private readonly dispatchTimeoutMs: number
  private readonly unsubscribeState: (() => void) | null
  private readonly dispatchTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; fenceEpoch: number }>()
  private readonly autoSettle = new Map<string, boolean>()
  private readonly dispatchBaselines = new Map<string, { taskVersion: number | null; taskUpdatedAt: string | null }>()
  private readonly inboxWaiters = new Set<() => void>()
  private closed = false

  constructor(readonly deps: CollabServiceDeps) {
    this.db = deps.db
    this.events = deps.events
    this.sessions = deps.sessions
    this.ensureDispatchAutoSettleColumn()
    const envOverride = Number.parseInt(process.env.MATRIX_COLLAB_DISPATCH_TIMEOUT_MS ?? '', 10)
    this.dispatchTimeoutMs =
      typeof deps.dispatchTimeoutMs === 'number' && Number.isFinite(deps.dispatchTimeoutMs)
        ? Math.max(0, Math.trunc(deps.dispatchTimeoutMs))
        : Number.isFinite(envOverride)
          ? Math.max(0, envOverride)
          : DISPATCH_TIMEOUT_DEFAULT_MS
    let unsubscribe: (() => void) | null = null
    try {
      if (this.sessions && typeof this.sessions.onStateChange === 'function') {
        unsubscribe = this.sessions.onStateChange((event) => this.handleSessionStateChange(event))
      }
    } catch {
      unsubscribe = null
    }
    this.unsubscribeState = unsubscribe
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.unsubscribeState?.()
    } catch {
      // ignore
    }
    for (const entry of this.dispatchTimers.values()) clearTimeout(entry.timer)
    this.dispatchTimers.clear()
    for (const abort of Array.from(this.inboxWaiters)) {
      try {
        abort()
      } catch {
        // ignore
      }
    }
    this.inboxWaiters.clear()
    this.autoSettle.clear()
    this.dispatchBaselines.clear()
  }

  /** Additive column so autoSettle survives restarts; old rows default to true. */
  private ensureDispatchAutoSettleColumn(): void {
    try {
      const columns = this.db.prepare('PRAGMA table_info(studio_collab_dispatches)').all() as Array<{ name?: string }>
      if (!columns.some((column) => column.name === 'auto_settle')) {
        this.db.exec('ALTER TABLE studio_collab_dispatches ADD COLUMN auto_settle INTEGER NOT NULL DEFAULT 1')
      }
    } catch {
      // Migration v31 already creates the table in normal operation.
    }
  }

  private autoSettleForDispatch(dispatchId: string): boolean {
    const inMemory = this.autoSettle.get(dispatchId)
    if (inMemory !== undefined) return inMemory
    const row = this.getDispatchRow(dispatchId)
    if (row && row.auto_settle !== undefined && row.auto_settle !== null) {
      return Boolean(Number(row.auto_settle))
    }
    return true
  }

  private recordAutoSettle(dispatchId: string, value: boolean): void {
    this.autoSettle.set(dispatchId, value)
    try {
      this.db
        .prepare('UPDATE studio_collab_dispatches SET auto_settle = ? WHERE id = ?')
        .run(value ? 1 : 0, dispatchId)
    } catch {
      // best effort; creation path always writes the column below
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private emitCollab(
    type: string,
    payload: Record<string, unknown>,
    scope: { workspaceId?: string | null; runId?: string | null; sessionId?: string | null },
  ): void {
    try {
      this.events.emit(type, payload, scope)
    } catch {
      // event logging must never break collab operations
    }
  }

  private getRunRow(runId: string): any {
    const row = this.db.prepare('SELECT * FROM studio_collab_runs WHERE id = ?').get(runId) as any
    if (!row) throw notFound('CollabRun', runId)
    return row
  }

  private getTaskRow(taskId: string): any | null {
    return (this.db.prepare('SELECT * FROM studio_collab_tasks WHERE id = ?').get(taskId) as any) ?? null
  }

  private getDispatchRow(dispatchId: string): any | null {
    return (this.db.prepare('SELECT * FROM studio_collab_dispatches WHERE id = ?').get(dispatchId) as any) ?? null
  }

  private getGateRow(gateId: string): any | null {
    return (this.db.prepare('SELECT * FROM studio_collab_gates WHERE id = ?').get(gateId) as any) ?? null
  }

  private getMessageRowById(messageId: string): any | null {
    return (
      (this.db
        .prepare('SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m WHERE m.id = ?')
        .get(messageId) as any) ?? null
    )
  }

  private getMessageRow(runId: string, messageId: string): any | null {
    return (
      (this.db
        .prepare('SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m WHERE m.id = ? AND m.run_id = ?')
        .get(messageId, runId) as any) ?? null
    )
  }

  private sessionRow(sessionId: string): any | null {
    return (this.db.prepare('SELECT * FROM studio_agent_sessions WHERE id = ?').get(sessionId) as any) ?? null
  }

  private participantRow(runId: string, sessionId: string): any | null {
    return (
      (this.db
        .prepare('SELECT * FROM studio_collab_participants WHERE run_id = ? AND session_id = ?')
        .get(runId, sessionId) as any) ?? null
    )
  }

  private participantView(runId: string, sessionId: string): any {
    const row = this.db
      .prepare(
        `SELECT p.*, s.agent_id AS session_agent_id, s.state AS session_state, s.title AS session_title,
                s.mode AS session_mode, s.model AS session_model, s.worktree_path AS session_worktree_path, s.pid AS session_pid
         FROM studio_collab_participants p
         LEFT JOIN studio_agent_sessions s ON s.id = p.session_id
         WHERE p.run_id = ? AND p.session_id = ?`,
      )
      .get(runId, sessionId) as any
    if (!row) throw notFound('Participant', sessionId)
    return mapParticipantRow(row)
  }

  private countActiveParticipants(runId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_collab_participants WHERE run_id = ? AND left_at IS NULL')
      .get(runId) as any
    return Number(row?.count ?? 0)
  }

  private countActiveDispatches(runId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_collab_dispatches
         WHERE run_id = ? AND state IN ('queued','starting','running')`,
      )
      .get(runId) as any
    return Number(row?.count ?? 0)
  }

  private taskStats(runId: string): Record<string, number> {
    const stats: Record<string, number> = {
      todo: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      done: 0,
      canceled: 0,
    }
    const rows = this.db
      .prepare('SELECT state, COUNT(*) AS count FROM studio_collab_tasks WHERE run_id = ? GROUP BY state')
      .all(runId) as any[]
    for (const row of rows) {
      const state = String(row.state)
      stats[state] = Number(row.count ?? 0)
    }
    return stats
  }

  private runSummary(row: any): any {
    return {
      ...mapRunRow(row),
      participantCount: this.countActiveParticipants(row.id),
      taskStats: this.taskStats(row.id),
      activeWorkers: this.countActiveDispatches(row.id),
    }
  }

  private dispatchView(dispatchId: string): any {
    const row = this.getDispatchRow(dispatchId)
    if (!row) throw notFound('CollabDispatch', dispatchId)
    return mapDispatchRow(row)
  }

  private taskRowToView(row: any): any {
    return mapTaskRow(row)
  }

  private messageViewByRow(row: any): any {
    return mapMessageRow(row)
  }

  private requireOperator(actor: CollabActor, messageEn = 'This operation is operator-only.'): void {
    if (actor.kind !== 'operator') {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '该操作仅允许操作员执行。',
        messageEn,
        { sessionId: actor.sessionId ?? null },
      )
    }
  }

  private resolveActorRole(runId: string, actor: CollabActor): 'operator' | CollabRole {
    if (actor.kind === 'operator') return 'operator'
    const participant = this.participantRow(runId, actor.sessionId!)
    if (!participant || participant.left_at) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '该会话不是此协作 Run 的活跃参与者。',
        'The session is not an active participant of this collab run.',
        { runId, sessionId: actor.sessionId },
      )
    }
    return participant.role as CollabRole
  }

  private assertAgentRunWritable(runRow: any, actorRole: string): void {
    if (actorRole === 'operator') return
    if (runRow.state !== 'open' && runRow.state !== 'active') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `Run 当前状态为 ${runRow.state}，不能执行该写操作。`,
        `Run is ${runRow.state}; agent writes are not allowed in this state.`,
        { runId: runRow.id, state: runRow.state },
      )
    }
  }

  private resolveInboxContext(sessionId: string, query: any = {}): { runRow: any; participant: any } {
    const session = this.sessionRow(sessionId)
    if (!session) throw notFound('AgentSession', sessionId)
    const preferredRunId = typeof query.runId === 'string' && query.runId.trim() ? query.runId.trim() : undefined
    let participant: any
    if (preferredRunId) {
      participant = this.participantRow(preferredRunId, sessionId)
      if (!participant || participant.left_at) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该会话不是指定 Run 的活跃参与者。',
          'The session is not an active participant of the specified run.',
          { runId: preferredRunId, sessionId },
        )
      }
    } else {
      participant = this.db
        .prepare(
          `SELECT * FROM studio_collab_participants
           WHERE session_id = ? AND left_at IS NULL
           ORDER BY joined_at DESC, run_id ASC LIMIT 1`,
        )
        .get(sessionId) as any
      if (!participant) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该会话不是任何协作 Run 的活跃参与者。',
          'The session is not an active participant of any collab run.',
          { sessionId },
        )
      }
    }
    const runRow = this.getRunRow(participant.run_id)
    return { runRow, participant }
  }

  private upsertParticipantRow(runId: string, sessionId: string, role: CollabRole, now = nowIso()): void {
    const existing = this.participantRow(runId, sessionId)
    if (existing) {
      this.db
        .prepare(
          `UPDATE studio_collab_participants
           SET role = ?, joined_at = CASE WHEN left_at IS NOT NULL THEN ? ELSE joined_at END, left_at = NULL
           WHERE run_id = ? AND session_id = ?`,
        )
        .run(role, now, runId, sessionId)
    } else {
      this.db
        .prepare(
          `INSERT INTO studio_collab_participants(run_id, session_id, role, joined_at, left_at)
           VALUES (?, ?, ?, ?, NULL)`,
        )
        .run(runId, sessionId, role, now)
    }
  }

  private resolveDefaultProjectId(spaceId: string): string | undefined {
    const wt = this.db
      .prepare(
        `SELECT project_id FROM studio_workspace_worktrees
         WHERE space_id = ? AND removed_at IS NULL
         ORDER BY CASE kind WHEN 'member' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
      )
      .get(spaceId) as any
    if (wt?.project_id) return String(wt.project_id)
    const member = this.db
      .prepare('SELECT project_id FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC LIMIT 1')
      .get(spaceId) as any
    if (member?.project_id) return String(member.project_id)
    return undefined
  }

  // ---------------------------------------------------------------------------
  // Runs
  // ---------------------------------------------------------------------------

  listRuns(query: any = {}): { items: any[]; nextCursor: string | null } {
    const q = isPlainObject(query) ? query : {}
    const limit = parseLimit(q.limit, 50, 200)
    let offset = 0
    if (typeof q.cursor === 'string' && /^\d+$/.test(q.cursor)) offset = Number(q.cursor)
    else if (typeof q.cursor === 'number' && Number.isFinite(q.cursor) && q.cursor >= 0) offset = Math.trunc(q.cursor)
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (typeof q.spaceId === 'string' && q.spaceId) {
      clauses.push('space_id = ?')
      params.push(q.spaceId)
    }
    if (typeof q.state === 'string' && q.state) {
      if (!RUN_STATES.has(q.state)) {
        throw validationError('state 取值不合法。', 'Query parameter state is invalid.', { field: 'state', value: q.state })
      }
      clauses.push('state = ?')
      params.push(q.state)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM studio_collab_runs ${where} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`)
      .all(...params, limit + 1, offset) as any[]
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    return {
      items: page.map((row) => this.runSummary(row)),
      nextCursor: hasMore ? String(offset + limit) : null,
    }
  }

  async createRun(input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can create collab runs.')
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const spaceId = requireNonEmptyTrimmed(input.spaceId, 'spaceId', 200)
    const title = requireNonEmptyTrimmed(input.title, 'title', 200)
    const goal = optionalString(input.goal ?? '', 'goal', 20000)
    const policy = mergePolicyFromJson(null, input.policy)
    const space = this.db.prepare('SELECT * FROM studio_spaces WHERE id = ?').get(spaceId) as any
    if (!space) throw notFound('Space', spaceId)
    if (space.archived_at) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '工作区已归档，不能在其上创建 Run。',
        'The workspace is archived; a collab run cannot be created on it.',
        { spaceId },
      )
    }

    let coordinatorInput: Record<string, unknown> | null = null
    if (input.coordinator !== undefined && input.coordinator !== null) {
      if (!isPlainObject(input.coordinator)) {
        throw validationError('coordinator 必须是对象。', 'coordinator must be an object.')
      }
      coordinatorInput = input.coordinator
      requireNonEmptyTrimmed(coordinatorInput.agentId, 'coordinator.agentId', 200)
      if (coordinatorInput.mode !== undefined && coordinatorInput.mode !== null && coordinatorInput.mode !== 'chat' && coordinatorInput.mode !== 'terminal') {
        throw validationError('coordinator.mode 取值不合法。', 'coordinator.mode is invalid.', { value: coordinatorInput.mode })
      }
    }
    if (input.startCoordinator === true && !coordinatorInput && !input.coordinatorSessionId) {
      throw validationError(
        'startCoordinator=true 时必须提供 coordinator 配置或 coordinatorSessionId。',
        'startCoordinator=true requires a coordinator agent config or coordinatorSessionId.',
      )
    }
    if (input.coordinatorSessionId !== undefined && input.coordinatorSessionId !== null && typeof input.coordinatorSessionId !== 'string') {
      throw validationError('coordinatorSessionId 必须是字符串。', 'coordinatorSessionId must be a string.')
    }

    const now = nowIso()
    const runId = makeId('RUN')
    this.db
      .prepare(
        `INSERT INTO studio_collab_runs(id, space_id, title, goal, state, coordinator_session_id, created_by, policy_json, version, created_at, updated_at, closed_at)
         VALUES (?, ?, ?, ?, 'open', NULL, 'operator', ?, 1, ?, ?, NULL)`,
      )
      .run(runId, spaceId, title, goal, JSON.stringify(policy), now, now)

    let coordinatorSession: any = null
    let boundCoordinatorId: string | null = null
    try {
      if (input.coordinatorSessionId !== undefined && input.coordinatorSessionId !== null) {
        const sid = requireNonEmptyTrimmed(input.coordinatorSessionId, 'coordinatorSessionId', 200)
        const sess = this.sessionRow(sid)
        if (!sess) throw notFound('AgentSession', sid)
        if (sess.space_id !== spaceId) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            'Coordinator 会话不属于该 Run 的工作区。',
            'The coordinator session does not belong to the run workspace.',
            { sessionId: sid, spaceId: sess.space_id ?? null, runSpaceId: spaceId },
          )
        }
        if (this.countActiveParticipants(runId) >= policy.maxParticipants) {
          throw new ApiError(409, 'RESOURCE_IN_USE', '参与者数量已达上限。', 'Participant limit reached.', {
            limit: policy.maxParticipants,
          })
        }
        this.upsertParticipantRow(runId, sid, 'coordinator', now)
        boundCoordinatorId = sid
      } else if (coordinatorInput) {
        const created = await this.spawnCoordinatorSession(runId, spaceId, title, goal, coordinatorInput)
        coordinatorSession = created.session
        boundCoordinatorId = created.sessionId
        this.upsertParticipantRow(runId, boundCoordinatorId, 'coordinator', now)
      }
      if (boundCoordinatorId) {
        this.db
          .prepare('UPDATE studio_collab_runs SET coordinator_session_id = ?, updated_at = ? WHERE id = ?')
          .run(boundCoordinatorId, nowIso(), runId)
      }
    } catch (error) {
      if (coordinatorSession && typeof coordinatorSession.id === 'string') {
        try {
          await this.sessions.action(coordinatorSession.id, { action: 'close' })
        } catch {
          // best-effort cleanup
        }
      }
      try {
        this.db.prepare('DELETE FROM studio_collab_runs WHERE id = ?').run(runId)
      } catch {
        // ignore cleanup failure
      }
      throw error
    }

    const row = this.getRunRow(runId)
    const run = this.runSummary(row)
    this.emitCollab(
      'studio.collab.run',
      {
        runId,
        action: 'created',
        state: run.state,
        title: run.title,
        spaceId,
        coordinatorSessionId: boundCoordinatorId,
        version: run.version,
      },
      { workspaceId: spaceId, runId, sessionId: boundCoordinatorId },
    )
    return coordinatorSession ? { run, coordinatorSession } : { run }
  }

  private async spawnCoordinatorSession(
    runId: string,
    spaceId: string,
    title: string,
    goal: string,
    coordinatorInput: Record<string, unknown>,
  ): Promise<{ session: any; sessionId: string }> {
    const agentId = requireNonEmptyTrimmed(coordinatorInput.agentId, 'coordinator.agentId', 200)
    const mode = coordinatorInput.mode === 'terminal' ? 'terminal' : 'chat'
    const model = coordinatorInput.model !== undefined && coordinatorInput.model !== null
      ? requireNonEmptyTrimmed(coordinatorInput.model, 'coordinator.model', 200)
      : undefined
    const effort = coordinatorInput.effort !== undefined && coordinatorInput.effort !== null
      ? requireNonEmptyTrimmed(coordinatorInput.effort, 'coordinator.effort', 100)
      : undefined
    const profileId = coordinatorInput.profileId !== undefined && coordinatorInput.profileId !== null
      ? requireNonEmptyTrimmed(coordinatorInput.profileId, 'coordinator.profileId', 200)
      : undefined
    const projectId = coordinatorInput.projectId !== undefined && coordinatorInput.projectId !== null
      ? requireNonEmptyTrimmed(coordinatorInput.projectId, 'coordinator.projectId', 200)
      : undefined
    const requestedTitle = coordinatorInput.title !== undefined && coordinatorInput.title !== null
      ? sanitizeSessionTitle(requireNonEmptyTrimmed(coordinatorInput.title, 'coordinator.title', 200), `Coordinator: ${title}`)
      : sanitizeSessionTitle(`Coordinator: ${title}`, 'Coordinator')
    const extraPrompt = coordinatorInput.prompt !== undefined && coordinatorInput.prompt !== null
      ? optionalString(coordinatorInput.prompt, 'coordinator.prompt', 20000)
      : ''
    const rawWorktreeMode = coordinatorInput.worktreeMode
    if (rawWorktreeMode !== undefined && rawWorktreeMode !== null && rawWorktreeMode !== 'new' && rawWorktreeMode !== 'dedicated' && rawWorktreeMode !== 'reuse') {
      throw validationError('coordinator.worktreeMode 取值不合法。', 'coordinator.worktreeMode is invalid.', { value: rawWorktreeMode })
    }
    const reuse = rawWorktreeMode === 'reuse'
    const basePrompt = this.composeCoordinatorPrompt(runId, title, goal)
    const prompt = truncateHard(extraPrompt ? `${basePrompt}\n\nAdditional instructions:\n${extraPrompt}` : basePrompt, 30000)
    const input: Record<string, unknown> = {
      spaceId,
      agentId,
      mode,
      title: sanitizeSessionTitle(requestedTitle, `Coordinator: ${title}`),
      prompt,
      runId,
      role: 'coordinator',
      dedicatedWorktree: !reuse,
      worktreeMode: reuse ? 'reuse' : 'new',
    }
    if (projectId) input.projectId = projectId
    if (profileId) input.profileId = profileId
    if (model) input.model = model
    if (effort) input.effort = effort
    const result = await this.sessions.createSession(input)
    const session = result?.session ?? result
    if (!session || typeof session.id !== 'string' || !session.id) {
      throw new ApiError(
        500,
        'INTERNAL_ERROR',
        '创建 Coordinator 会话未返回有效会话 ID。',
        'Coordinator session creation did not return a valid session id.',
      )
    }
    return { session, sessionId: session.id }
  }

  private composeCoordinatorPrompt(runId: string, title: string, goal: string): string {
    const lines = [
      `You are the coordinator for Matrix Collab run ${runId}: ${title}.`,
      goal ? `Run goal: ${goal}` : '',
      '',
      'Coordination rules:',
      '- Use the `matrix collab` CLI through your injected session environment (MATRIX_STUDIO_URL, MATRIX_AGENT_SESSION_ID, MATRIX_AGENT_TOKEN, MATRIX_COLLAB_RUN_ID, MATRIX_COLLAB_ROLE).',
      '- Never request, print, or look for operator credentials or other sessions\' tokens. Only your own session control token is available.',
      '- Inspect work with: matrix collab inbox --json; matrix collab task list --json; matrix collab dispatch list --json.',
      '- Create and update tasks with: matrix collab task create --title "<title>" [--description "<text>"] --json; matrix collab task update <taskId> --state in_progress|blocked|review|done --json.',
      '- Dispatch work with: matrix collab dispatch <taskId> --new --agent <agentId> --mode chat --json (or dispatch to an existing participant with --to <sessionId>).',
      '- Communicate with: matrix collab send --to @broadcast --kind info --body "<text>" --json; reply to messages with matrix collab reply <messageId> --body "<text>" --json.',
      '- Escalate blockers with a gate: matrix collab gate create --title "<title>" --description "<context>" --json.',
      '- Keep messages concise and avoid reply loops. Do not run destructive git operations without operator approval.',
    ]
    return lines.filter((line) => line !== '').join('\n')
  }

  getRun(runId: string): any {
    const row = this.getRunRow(runId)
    const participants = (
      this.db
        .prepare(
          `SELECT p.*, s.agent_id AS session_agent_id, s.state AS session_state, s.title AS session_title,
                  s.mode AS session_mode, s.model AS session_model, s.worktree_path AS session_worktree_path, s.pid AS session_pid
           FROM studio_collab_participants p
           LEFT JOIN studio_agent_sessions s ON s.id = p.session_id
           WHERE p.run_id = ?
           ORDER BY p.joined_at ASC, p.session_id ASC`,
        )
        .all(runId) as any[]
    ).map(mapParticipantRow)
    const tasks = (
      this.db
        .prepare('SELECT * FROM studio_collab_tasks WHERE run_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC')
        .all(runId) as any[]
    ).map(mapTaskRow)
    const dispatches = (
      this.db
        .prepare('SELECT * FROM studio_collab_dispatches WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(runId) as any[]
    ).map(mapDispatchRow)
    const gates = (
      this.db
        .prepare('SELECT * FROM studio_collab_gates WHERE run_id = ? ORDER BY created_at ASC, id ASC')
        .all(runId) as any[]
    ).map(mapGateRow)
    const openGates = gates.filter((gate) => gate.state === 'open')
    const unreadRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM studio_collab_messages
         WHERE run_id = ? AND state IN ('delivered','queued')
           AND from_kind != 'operator' AND read_at IS NULL`,
      )
      .get(runId) as any
    const pendingRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM studio_collab_messages WHERE run_id = ? AND state IN ('delivered','queued')")
      .get(runId) as any
    const summary = this.runSummary(row)
    return {
      run: summary,
      participants,
      tasks,
      taskSummary: summary.taskStats,
      dispatches,
      gates,
      openGates,
      unreadCount: Number(unreadRow?.count ?? 0),
      pendingMessageCount: Number(pendingRow?.count ?? 0),
    }
  }

  async updateRun(runId: string, input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can modify or close collab runs.')
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const run = this.getRunRow(runId)
    const allowedKeys = new Set(['title', 'goal', 'state', 'policy', 'expectedVersion'])
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw validationError(`未知字段 ${key}。`, `Unknown field ${key}.`, { field: key })
      }
    }
    let title: string | undefined
    let goal: string | undefined
    let nextState: string | undefined
    let policy: CollabPolicy | undefined
    if (input.title !== undefined) title = requireNonEmptyTrimmed(input.title, 'title', 200)
    if (input.goal !== undefined) goal = optionalString(input.goal, 'goal', 20000)
    if (input.state !== undefined) {
      if (typeof input.state !== 'string' || !RUN_STATES.has(input.state)) {
        throw validationError('state 取值不合法。', 'Run state is invalid.', { value: input.state })
      }
      nextState = input.state
    }
    if (input.policy !== undefined) {
      policy = mergePolicyFromJson(run.policy_json, input.policy)
    }
    let expectedVersion: number | undefined
    if (input.expectedVersion !== undefined) {
      if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        throw validationError('expectedVersion 必须是正整数。', 'expectedVersion must be a positive integer.')
      }
      expectedVersion = input.expectedVersion
      if (expectedVersion !== Number(run.version)) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          `Run 版本冲突：期望 ${expectedVersion}，当前 ${run.version}。`,
          `Run version conflict: expected ${expectedVersion}, actual ${run.version}.`,
          { expectedVersion, actualVersion: Number(run.version) },
        )
      }
    }

    const now = nowIso()
    const sets: string[] = []
    const params: Array<string | number | null> = []
    const changed: string[] = []
    if (title !== undefined && title !== run.title) {
      sets.push('title = ?')
      params.push(title)
      changed.push('title')
    }
    if (goal !== undefined && goal !== (run.goal ?? '')) {
      sets.push('goal = ?')
      params.push(goal)
      changed.push('goal')
    }
    if (nextState !== undefined && nextState !== run.state) {
      sets.push('state = ?')
      params.push(nextState)
      changed.push('state')
    }
    if (policy !== undefined) {
      sets.push('policy_json = ?')
      params.push(JSON.stringify(policy))
      changed.push('policy')
    }
    let nextClosedAt: string | null = run.closed_at ?? null
    if (nextState !== undefined) {
      if (nextState === 'completed' || nextState === 'canceled') {
        nextClosedAt = run.closed_at ?? now
      } else {
        nextClosedAt = null
      }
      if (nextClosedAt !== (run.closed_at ?? null)) {
        sets.push('closed_at = ?')
        params.push(nextClosedAt)
        changed.push('closedAt')
      }
    }
    sets.push('version = version + 1')
    sets.push('updated_at = ?')
    params.push(now)
    const result = this.db
      .prepare(`UPDATE studio_collab_runs SET ${sets.join(', ')} WHERE id = ? AND version = ?`)
      .run(...params, runId, Number(run.version))
    if (Number(result.changes) === 0) {
      const fresh = this.getRunRow(runId)
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `Run 版本冲突：当前 ${fresh.version}。`,
        `Run version conflict: current version is ${fresh.version}.`,
        { actualVersion: Number(fresh.version), ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
      )
    }
    const updated = this.getRunRow(runId)
    const runView = this.runSummary(updated)
    this.emitCollab(
      'studio.collab.run',
      {
        runId,
        action: 'updated',
        state: runView.state,
        title: runView.title,
        version: runView.version,
        changed,
      },
      { workspaceId: updated.space_id, runId },
    )
    return { run: runView }
  }

  async resetRun(runId: string, input: any = {}, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can reset collab runs.')
    const run = this.getRunRow(runId)
    if (!isPlainObject(input) || input.confirm !== true) {
      throw validationError(
        '重置 Run 必须显式传入 confirm: true。',
        'Resetting a run requires confirm: true.',
      )
    }
    const now = nowIso()
    const result = this.db.transaction(() => {
      const activeTasks = this.db
        .prepare(
          `SELECT id FROM studio_collab_tasks
           WHERE run_id = ? AND state NOT IN ('done','canceled')`,
        )
        .all(runId) as any[]
      for (const task of activeTasks) {
        this.db
          .prepare(
            `UPDATE studio_collab_tasks
             SET state = 'canceled', completed_at = NULL, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, task.id)
      }
      const activeDispatches = this.db
        .prepare(
          `SELECT id, fence_epoch FROM studio_collab_dispatches
           WHERE run_id = ? AND state IN ('queued','starting','running')`,
        )
        .all(runId) as any[]
      for (const dispatch of activeDispatches) {
        this.db
          .prepare(
            `UPDATE studio_collab_dispatches
             SET state = 'canceled', fence_epoch = fence_epoch + 1, settled_at = ?, error_json = ?
             WHERE id = ?`,
          )
          .run(now, JSON.stringify({ reason: 'run_reset' }), dispatch.id)
      }
      const activeParticipants = this.db
        .prepare('SELECT session_id FROM studio_collab_participants WHERE run_id = ? AND left_at IS NULL')
        .all(runId) as any[]
      this.db
        .prepare('UPDATE studio_collab_participants SET left_at = ? WHERE run_id = ? AND left_at IS NULL')
        .run(now, runId)
      this.db
        .prepare('UPDATE studio_collab_runs SET version = version + 1, updated_at = ? WHERE id = ?')
        .run(now, runId)
      return {
        taskIds: activeTasks.map((row) => String(row.id)),
        dispatchIds: activeDispatches.map((row) => String(row.id)),
        participantSessionIds: activeParticipants.map((row) => String(row.session_id)),
      }
    })
    for (const dispatchId of result.dispatchIds) {
      this.clearDispatchRuntime(dispatchId)
    }
    const updated = this.getRunRow(runId)
    for (const taskId of result.taskIds) {
      this.emitCollab(
        'studio.collab.task',
        { runId, taskId, action: 'canceled', state: 'canceled', reason: 'run_reset' },
        { workspaceId: run.space_id, runId },
      )
    }
    for (const dispatchId of result.dispatchIds) {
      this.emitCollab(
        'studio.collab.dispatch',
        { runId, dispatchId, action: 'canceled', state: 'canceled', reason: 'run_reset' },
        { workspaceId: run.space_id, runId },
      )
    }
    this.emitCollab(
      'studio.collab.run',
      {
        runId,
        action: 'reset',
        state: updated.state,
        version: Number(updated.version),
        canceledTasks: result.taskIds.length,
        canceledDispatches: result.dispatchIds.length,
        removedParticipants: result.participantSessionIds.length,
      },
      { workspaceId: run.space_id, runId },
    )
    return {
      run: this.runSummary(updated),
      canceledTasks: result.taskIds.length,
      canceledDispatches: result.dispatchIds.length,
      removedParticipants: result.participantSessionIds.length,
      canceledTaskIds: result.taskIds,
      canceledDispatchIds: result.dispatchIds,
      participantSessionIds: result.participantSessionIds,
    }
  }

  addParticipant(runId: string, input: any, actorInput?: any): any {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can add run participants.')
    const run = this.getRunRow(runId)
    if (run.state === 'completed' || run.state === 'canceled') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        'Run 已关闭，不能添加参与者。',
        'The run is closed; participants cannot be added.',
        { runId, state: run.state },
      )
    }
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const sessionId = requireNonEmptyTrimmed(input.sessionId, 'sessionId', 200)
    const role = input.role
    if (typeof role !== 'string' || !PARTICIPANT_ROLES.has(role)) {
      throw validationError('role 取值不合法。', 'Participant role is invalid.', { value: role })
    }
    const session = this.sessionRow(sessionId)
    if (!session) throw notFound('AgentSession', sessionId)
    if (session.space_id !== run.space_id) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '会话不属于该 Run 的工作区，不能加入。',
        'The session does not belong to the run workspace and cannot join.',
        { sessionId, sessionSpaceId: session.space_id ?? null, runSpaceId: run.space_id },
      )
    }
    const existing = this.participantRow(runId, sessionId)
    const isNewActive = !existing || Boolean(existing.left_at)
    if (isNewActive) {
      const policy = parseDbPolicy(run.policy_json)
      if (this.countActiveParticipants(runId) >= policy.maxParticipants) {
        throw new ApiError(409, 'RESOURCE_IN_USE', '参与者数量已达上限。', 'Participant limit reached.', {
          limit: policy.maxParticipants,
          maxParticipants: policy.maxParticipants,
        })
      }
    }
    const now = nowIso()
    this.upsertParticipantRow(runId, sessionId, role as CollabRole, now)
    if (role === 'coordinator' && run.coordinator_session_id !== sessionId) {
      this.db
        .prepare('UPDATE studio_collab_runs SET coordinator_session_id = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(sessionId, now, runId)
    }
    this.emitCollab(
      'studio.collab.run',
      { runId, action: 'participant_added', sessionId, role },
      { workspaceId: run.space_id, runId, sessionId },
    )
    return { participant: this.participantView(runId, sessionId) }
  }

  removeParticipant(runId: string, sessionId: string, actorInput?: any): any {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can remove run participants.')
    const run = this.getRunRow(runId)
    const existing = this.participantRow(runId, sessionId)
    if (!existing) throw notFound('Participant', sessionId)
    const now = nowIso()
    let removed = false
    if (!existing.left_at) {
      this.db
        .prepare('UPDATE studio_collab_participants SET left_at = ? WHERE run_id = ? AND session_id = ?')
        .run(now, runId, sessionId)
      removed = true
    }
    if (run.coordinator_session_id === sessionId) {
      this.db
        .prepare('UPDATE studio_collab_runs SET coordinator_session_id = NULL, version = version + 1, updated_at = ? WHERE id = ?')
        .run(now, runId)
    }
    if (removed) {
      this.emitCollab(
        'studio.collab.run',
        { runId, action: 'participant_removed', sessionId, role: existing.role },
        { workspaceId: run.space_id, runId, sessionId },
      )
    }
    return { participant: this.participantView(runId, sessionId), removed: true }
  }

  resolveSessionContext(
    sessionId: string,
    preferredRunId?: string | null,
  ): { runId: string; role: CollabRole; run: any; participant: any } {
    const session = this.sessionRow(sessionId)
    if (!session) throw notFound('AgentSession', sessionId)
    let participant: any
    if (preferredRunId) {
      participant = this.participantRow(preferredRunId, sessionId)
      if (!participant || participant.left_at) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该会话不是此 Run 的活跃参与者。',
          'The session is not an active participant of this run.',
          { runId: preferredRunId, sessionId },
        )
      }
    } else {
      participant = this.db
        .prepare(
          `SELECT * FROM studio_collab_participants
           WHERE session_id = ? AND left_at IS NULL
           ORDER BY joined_at DESC, run_id ASC LIMIT 1`,
        )
        .get(sessionId) as any
      if (!participant) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '该会话不是任何协作 Run 的活跃参与者。',
          'The session is not an active participant of any collab run.',
          { sessionId },
        )
      }
    }
    const runRow = this.getRunRow(participant.run_id)
    return {
      runId: participant.run_id,
      role: participant.role as CollabRole,
      run: this.runSummary(runRow),
      participant: mapParticipantRow(participant),
    }
  }

  // ---------------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------------

  listTasks(runId: string, query: any = {}): { items: any[]; nextCursor: null } {
    const q = isPlainObject(query) ? query : {}
    this.getRunRow(runId)
    const clauses = ['run_id = ?']
    const params: Array<string> = [runId]
    if (typeof q.state === 'string' && q.state) {
      if (!TASK_STATES.has(q.state)) {
        throw validationError('state 取值不合法。', 'Task state filter is invalid.', { field: 'state', value: q.state })
      }
      clauses.push('state = ?')
      params.push(q.state)
    }
    const assignee = typeof q.assignee === 'string' && q.assignee
      ? q.assignee
      : typeof q.assigneeSessionId === 'string' && q.assigneeSessionId
        ? q.assigneeSessionId
        : undefined
    if (assignee) {
      clauses.push('assignee_session_id = ?')
      params.push(assignee)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_collab_tasks
         WHERE ${clauses.join(' AND ')}
         ORDER BY sort_order ASC, created_at ASC, id ASC`,
      )
      .all(...params) as any[]
    return { items: rows.map(mapTaskRow), nextCursor: null }
  }

  getTask(taskId: string): { task: any } {
    const row = this.getTaskRow(taskId)
    if (!row) throw notFound('Task', taskId)
    return { task: mapTaskRow(row) }
  }

  private validateTaskFields(
    runId: string,
    input: Record<string, unknown>,
    options: { partial: boolean; selfTaskId?: string },
  ): {
    title?: string
    description?: string
    state?: string
    priority?: number
    labels?: string[]
    assigneeSessionId?: string | null
    parentTaskId?: string | null
  } {
    const out: {
      title?: string
      description?: string
      state?: string
      priority?: number
      labels?: string[]
      assigneeSessionId?: string | null
      parentTaskId?: string | null
    } = {}
    if (!options.partial || input.title !== undefined) {
      out.title = requireNonEmptyTrimmed(input.title, 'title', 240)
    }
    if (input.description !== undefined) {
      out.description = requireString(input.description ?? '', 'description', 0, 20000)
    } else if (!options.partial) {
      out.description = ''
    }
    if (input.state !== undefined) {
      if (typeof input.state !== 'string' || !TASK_STATES.has(input.state)) {
        throw validationError('任务状态取值不合法。', 'Task state is invalid.', { value: input.state })
      }
      out.state = input.state
    } else if (!options.partial) {
      out.state = 'todo'
    }
    if (input.priority !== undefined) {
      if (typeof input.priority !== 'number' || !Number.isInteger(input.priority) || input.priority < -1_000_000 || input.priority > 1_000_000) {
        throw validationError('priority 必须是整数。', 'priority must be an integer.', { value: input.priority })
      }
      out.priority = input.priority
    } else if (!options.partial) {
      out.priority = 0
    }
    if (input.labels !== undefined) {
      if (!Array.isArray(input.labels) || input.labels.length > 50) {
        throw validationError('labels 必须是最多 50 项的字符串数组。', 'labels must be an array of at most 50 strings.')
      }
      const labels: string[] = []
      for (const label of input.labels) {
        if (typeof label !== 'string' || label.length > 64) {
          throw validationError('labels 中每项必须是最多 64 字符的字符串。', 'Each label must be a string of at most 64 characters.')
        }
        labels.push(label)
      }
      out.labels = labels
    } else if (!options.partial) {
      out.labels = []
    }
    if (input.assigneeSessionId !== undefined) {
      if (input.assigneeSessionId === null || input.assigneeSessionId === '') {
        out.assigneeSessionId = null
      } else {
        if (typeof input.assigneeSessionId !== 'string') {
          throw validationError('assigneeSessionId 必须是字符串或 null。', 'assigneeSessionId must be a string or null.')
        }
        const sid = requireNonEmptyTrimmed(input.assigneeSessionId, 'assigneeSessionId', 200)
        const participant = this.participantRow(runId, sid)
        if (!participant || participant.left_at) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            '任务指派对象必须是该 Run 的活跃参与者。',
            'The task assignee must be an active participant of the run.',
            { sessionId: sid, runId },
          )
        }
        out.assigneeSessionId = sid
      }
    }
    if (input.parentTaskId !== undefined) {
      if (input.parentTaskId === null || input.parentTaskId === '') {
        out.parentTaskId = null
      } else if (typeof input.parentTaskId !== 'string') {
        throw validationError('parentTaskId 必须是字符串或 null。', 'parentTaskId must be a string or null.')
      } else {
        const parentId = requireNonEmptyTrimmed(input.parentTaskId, 'parentTaskId', 200)
        if (options.selfTaskId && parentId === options.selfTaskId) {
          throw validationError('任务不能以自身作为父任务。', 'A task cannot be its own parent.')
        }
        let cursor: string | null = parentId
        let guard = 0
        while (cursor && guard < 200) {
          const row = this.getTaskRow(cursor)
          if (!row || row.run_id !== runId) {
            throw validationError('parentTaskId 不在该 Run 中。', 'parentTaskId does not belong to this run.', { parentTaskId: parentId })
          }
          if (options.selfTaskId && row.id === options.selfTaskId) {
            throw validationError('任务父子关系不能成环。', 'Task parent relationship cannot contain a cycle.')
          }
          cursor = row.parent_task_id ?? null
          guard += 1
        }
        out.parentTaskId = parentId
      }
    }
    return out
  }

  createTask(runId: string, input: any, actorInput?: any): { task: any } {
    const actor = actorOf(actorInput)
    const run = this.getRunRow(runId)
    const role = this.resolveActorRole(runId, actor)
    const policy = parseDbPolicy(run.policy_json)
    if (role === 'observer') {
      throw new ApiError(403, 'FORBIDDEN', '只读观察者不能创建任务。', 'Observers cannot create tasks.')
    }
    if (run.state === 'completed' || run.state === 'canceled') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', 'Run 已关闭，不能创建任务。', 'The run is closed; tasks cannot be created.')
    }
    if (role === 'worker' && !policy.allowWorkerCreateTasks) {
      throw new ApiError(403, 'FORBIDDEN', '当前策略不允许 Worker 创建任务。', 'Policy does not allow workers to create tasks.')
    }
    this.assertAgentRunWritable(run, role)
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const allowedKeys = new Set(['title', 'description', 'parentTaskId', 'priority', 'labels', 'assigneeSessionId'])
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw validationError(`未知字段 ${key}。`, `Unknown field ${key}.`, { field: key })
      }
    }
    const fields = this.validateTaskFields(runId, input, { partial: false })
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM studio_collab_tasks WHERE run_id = ?')
      .get(runId) as any
    const now = nowIso()
    const taskId = makeId('CT')
    const sortOrder = Number(maxRow?.max_order ?? 0) + 1
    this.db
      .prepare(
        `INSERT INTO studio_collab_tasks(id, run_id, parent_task_id, title, description, state, priority, labels_json, assignee_session_id, created_by, sort_order, version, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        runId,
        fields.parentTaskId ?? null,
        fields.title!,
        fields.description ?? '',
        fields.state ?? 'todo',
        fields.priority ?? 0,
        JSON.stringify(fields.labels ?? []),
        fields.assigneeSessionId ?? null,
        actorLabel(actor),
        sortOrder,
        now,
        now,
      )
    const row = this.getTaskRow(taskId)
    this.emitCollab(
      'studio.collab.task',
      {
        runId,
        taskId,
        action: 'created',
        state: row.state,
        title: truncateHard(row.title, 120),
        priority: Number(row.priority ?? 0),
        assigneeSessionId: row.assignee_session_id ?? null,
        version: Number(row.version ?? 1),
        createdBy: row.created_by,
      },
      { workspaceId: run.space_id, runId, sessionId: fields.assigneeSessionId ?? actor.sessionId ?? null },
    )
    return { task: mapTaskRow(row) }
  }

  updateTask(taskId: string, input: any, actorInput?: any): { task: any } {
    const actor = actorOf(actorInput)
    const task = this.getTaskRow(taskId)
    if (!task) throw notFound('Task', taskId)
    const run = this.getRunRow(task.run_id)
    const role = this.resolveActorRole(task.run_id, actor)
    if (role === 'observer') {
      throw new ApiError(403, 'FORBIDDEN', '只读观察者不能修改任务。', 'Observers cannot modify tasks.')
    }
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const allowedKeys = new Set(['title', 'description', 'state', 'priority', 'labels', 'assigneeSessionId', 'expectedVersion', 'parentTaskId'])
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw validationError(`未知字段 ${key}。`, `Unknown field ${key}.`, { field: key })
      }
    }
    if (role === 'worker') {
      if (task.assignee_session_id !== actor.sessionId) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          'Worker 只能修改指派给自己的任务。',
          'Workers can only modify tasks assigned to themselves.',
          { taskId, sessionId: actor.sessionId },
        )
      }
      for (const key of Object.keys(input)) {
        if (input[key] === undefined) continue
        if (key !== 'state' && key !== 'description' && key !== 'expectedVersion') {
          throw new ApiError(
            403,
            'FORBIDDEN',
            'Worker 只能修改自己任务的状态和描述。',
            'Workers can only update the state and description of their own tasks.',
            { field: key },
          )
        }
      }
    }
    this.assertAgentRunWritable(run, role)
    let expectedVersion: number | undefined
    if (input.expectedVersion !== undefined) {
      if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        throw validationError('expectedVersion 必须是正整数。', 'expectedVersion must be a positive integer.')
      }
      expectedVersion = input.expectedVersion
      if (expectedVersion !== Number(task.version)) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          `任务版本冲突：期望 ${expectedVersion}，当前 ${task.version}。`,
          `Task version conflict: expected ${expectedVersion}, actual ${task.version}.`,
          { taskId, expectedVersion, actualVersion: Number(task.version) },
        )
      }
    }
    const fields = this.validateTaskFields(task.run_id, input, { partial: true, selfTaskId: taskId })
    const now = nowIso()
    const nextState = fields.state ?? task.state
    let nextCompletedAt: string | null = task.completed_at ?? null
    if (nextState === 'done') {
      if (task.state !== 'done' || !nextCompletedAt) nextCompletedAt = now
    } else {
      nextCompletedAt = null
    }
    const nextTitle = fields.title ?? task.title
    const nextDescription = fields.description ?? (task.description ?? '')
    const nextPriority = fields.priority ?? Number(task.priority ?? 0)
    const nextLabels = fields.labels ?? parseJson<string[]>(task.labels_json, [])
    const nextAssignee = fields.assigneeSessionId !== undefined ? fields.assigneeSessionId : (task.assignee_session_id ?? null)
    const nextParent = fields.parentTaskId !== undefined ? fields.parentTaskId : (task.parent_task_id ?? null)
    const reopened = ['done', 'review', 'canceled'].includes(task.state) && ['todo', 'in_progress', 'blocked'].includes(nextState)
    const result = this.db
      .prepare(
        `UPDATE studio_collab_tasks
         SET parent_task_id = ?, title = ?, description = ?, state = ?, priority = ?, labels_json = ?,
             assignee_session_id = ?, completed_at = ?, result_since = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        nextParent,
        nextTitle,
        nextDescription,
        nextState,
        nextPriority,
        JSON.stringify(nextLabels),
        nextAssignee,
        nextCompletedAt,
        reopened ? now : task.result_since,
        now,
        taskId,
        Number(task.version),
      )
    if (Number(result.changes) === 0) {
      const fresh = this.getTaskRow(taskId)
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `任务版本冲突：当前 ${fresh?.version ?? '?'}。`,
        `Task version conflict: current version is ${fresh?.version ?? '?'}.`,
        { taskId, actualVersion: fresh ? Number(fresh.version) : null, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
      )
    }
    const updated = this.getTaskRow(taskId)
    const changed = Object.keys(input).filter((key) => key !== 'expectedVersion' && input[key] !== undefined)
    this.emitCollab(
      'studio.collab.task',
      {
        runId: task.run_id,
        taskId,
        action: 'updated',
        state: updated.state,
        assigneeSessionId: updated.assignee_session_id ?? null,
        version: Number(updated.version ?? 1),
        changed,
      },
      { workspaceId: run.space_id, runId: task.run_id, sessionId: actor.sessionId ?? null },
    )
    return { task: mapTaskRow(updated) }
  }

  deleteTask(taskId: string, input: any = {}, actorInput?: any): any {
    const actor = actorOf(actorInput)
    this.requireOperator(actor, 'Only operators can delete tasks.')
    const task = this.getTaskRow(taskId)
    if (!task) throw notFound('Task', taskId)
    const run = this.getRunRow(task.run_id)
    const activeDispatches = this.db
      .prepare(
        `SELECT * FROM studio_collab_dispatches
         WHERE run_id = ? AND task_id = ? AND state IN ('queued','starting','running')`,
      )
      .all(task.run_id, taskId) as any[]
    const force = isPlainObject(input) ? input.force === true : false
    if (activeDispatches.length > 0 && !force) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '任务存在活动派发，需先停止或传入 force:true。',
        'The task has active dispatches; stop them first or pass force:true.',
        { taskId, dispatchIds: activeDispatches.map((row) => String(row.id)) },
      )
    }
    const now = nowIso()
    const canceledDispatchIds: string[] = []
    this.db.transaction(() => {
      for (const dispatch of activeDispatches) {
        this.db
          .prepare(
            `UPDATE studio_collab_dispatches
             SET state = 'canceled', fence_epoch = fence_epoch + 1, settled_at = ?, error_json = ?
             WHERE id = ?`,
          )
          .run(now, JSON.stringify({ reason: 'task_deleted' }), dispatch.id)
        canceledDispatchIds.push(String(dispatch.id))
      }
      this.db.prepare('DELETE FROM studio_collab_tasks WHERE id = ?').run(taskId)
    })
    for (const dispatchId of canceledDispatchIds) {
      this.clearDispatchRuntime(dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        { runId: task.run_id, dispatchId, action: 'canceled', state: 'canceled', reason: 'task_deleted' },
        { workspaceId: run.space_id, runId: task.run_id },
      )
    }
    this.emitCollab(
      'studio.collab.task',
      { runId: task.run_id, taskId, action: 'deleted', state: task.state, taskTitle: truncateHard(task.title, 120) },
      { workspaceId: run.space_id, runId: task.run_id },
    )
    return {
      deleted: true,
      id: taskId,
      task: mapTaskRow(task),
      canceledDispatchIds,
    }
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  private resolveMessageTarget(
    runRow: any,
    rawTo: unknown,
  ): { toKind: 'session' | 'coordinator' | 'broadcast'; toSessionId: string | null; deliverDefault: boolean } {
    let kindRaw: string
    let sessionIdRaw: string | undefined
    if (typeof rawTo === 'string') {
      const trimmed = rawTo.trim()
      if (!trimmed) throw validationError('消息目标不能为空。', 'Message target must not be empty.')
      if (trimmed === '@coordinator') {
        kindRaw = 'coordinator'
      } else if (trimmed === '@broadcast') {
        kindRaw = 'broadcast'
      } else {
        kindRaw = 'session'
        sessionIdRaw = trimmed
      }
    } else if (isPlainObject(rawTo)) {
      if (rawTo.kind !== 'session' && rawTo.kind !== 'coordinator' && rawTo.kind !== 'broadcast') {
        throw validationError('消息目标 kind 取值不合法。', 'Message target kind is invalid.', { value: rawTo.kind })
      }
      kindRaw = rawTo.kind
      if (rawTo.sessionId !== undefined && rawTo.sessionId !== null) {
        if (typeof rawTo.sessionId !== 'string') {
          throw validationError('消息目标 sessionId 必须是字符串。', 'Message target sessionId must be a string.')
        }
        sessionIdRaw = rawTo.sessionId.trim()
      }
    } else {
      throw validationError('to 必须是目标字符串或对象。', 'to must be a target string or object.')
    }
    if (kindRaw === 'session') {
      if (!sessionIdRaw) {
        throw validationError('发送给会话时必须提供 sessionId。', 'sessionId is required when sending to a session.')
      }
      const participant = this.participantRow(runRow.id, sessionIdRaw)
      if (!participant || participant.left_at) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '目标会话不是该 Run 的活跃参与者。',
          'The target session is not an active participant of this run.',
          { sessionId: sessionIdRaw, runId: runRow.id },
        )
      }
      return { toKind: 'session', toSessionId: sessionIdRaw, deliverDefault: true }
    }
    if (kindRaw === 'coordinator') {
      const coordinatorId = runRow.coordinator_session_id ? String(runRow.coordinator_session_id) : null
      return { toKind: 'coordinator', toSessionId: coordinatorId, deliverDefault: Boolean(coordinatorId) }
    }
    return { toKind: 'broadcast', toSessionId: null, deliverDefault: false }
  }

  private formatMessageBody(
    messageId: string,
    runRow: any,
    fromLabel: string,
    kind: string,
    body: string,
    taskId: string | null,
    replyTo: string | null,
  ): string {
    const header = `[Matrix Collab ${runRow.id}] ${fromLabel} -> ${kind}${taskId ? ` (task ${taskId})` : ''}${replyTo ? ` (replyTo ${replyTo})` : ''} [${messageId}]`
    const footer = `\n---\nReply with: matrix collab reply ${messageId} --body "<your reply>" (or ignore if no reply is needed).`
    return truncateHard(`${header}\n${body}${footer}`, 40000)
  }

  private async deliverToSession(
    runRow: any,
    targetSessionId: string,
    formattedBody: string,
    clientId: string,
    timing: 'auto' | 'steer',
    allowWake: boolean,
    options: { deliverWhenTerminal?: boolean } = {},
  ): Promise<DeliveryOutcome> {
    const session = this.sessionRow(targetSessionId)
    if (!session) {
      return { state: 'failed', attempted: false, reason: 'session_missing', error: 'target session missing' }
    }
    let sessionState = String(session.state ?? 'unknown')
    let woke = false
    if (TERMINAL_SESSION_STATES.has(sessionState) || sessionState === 'stopping') {
      if (allowWake && WAKEABLE_SESSION_STATES.has(sessionState)) {
        try {
          await this.sessions.action(targetSessionId, { action: 'restart' })
          const refreshed = this.sessionRow(targetSessionId)
          sessionState = String(refreshed?.state ?? 'idle')
          if (TERMINAL_SESSION_STATES.has(sessionState)) {
            return { state: 'queued', attempted: true, reason: 'session_offline', sessionState, woke: false }
          }
          woke = true
        } catch (error) {
          return {
            state: 'queued',
            attempted: true,
            reason: 'session_wake_failed',
            sessionState,
            error: redactCollabSecrets(errorMessageOf(error)),
            woke: false,
          }
        }
      } else {
        return { state: 'queued', attempted: false, reason: 'session_offline', sessionState }
      }
    }
    try {
      const result = await this.sessions.sendMessage(targetSessionId, {
        clientId,
        body: formattedBody,
        timing,
      })
      const messageState = result?.state ?? result?.message?.state
      const returnedSessionState = result?.sessionState ?? sessionState
      if (messageState === 'failed') {
        return { state: 'failed', attempted: true, error: 'session_send_failed', sessionState: returnedSessionState }
      }
      if (messageState === 'queued') {
        return { state: 'queued', attempted: true, sessionState: returnedSessionState, ...(woke ? { woke: true } : {}) }
      }
      return { state: 'delivered', attempted: true, sessionState: returnedSessionState, ...(woke ? { woke: true } : {}) }
    } catch (error) {
      const code = (error as any)?.code
      const message = errorMessageOf(error)
      if (
        code === 'AGENT_SESSION_NOT_RUNNING' ||
        /AGENT_SESSION_NOT_RUNNING|not running|not active/i.test(message)
      ) {
        return { state: 'queued', attempted: true, reason: 'session_offline', error: redactCollabSecrets(message), sessionState }
      }
      return {
        state: 'failed',
        attempted: true,
        error: redactCollabSecrets(message),
        errorObject: error,
        sessionState,
      }
    }
  }

  /**
   * Wait until target sessions settle to idle (or a terminal state) after a
   * delivered collab message. Used by agent-control messages `wait:true|seconds`.
   */
  async waitForSessionsIdle(
    sessionIds: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{
    waited: boolean
    timedOut: boolean
    aborted: boolean
    sessions: Array<{ sessionId: string; state: string }>
  }> {
    const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id))]
    if (ids.length === 0) {
      return { waited: true, timedOut: false, aborted: false, sessions: [] }
    }
    const terminalStates = new Set(['exited', 'failed', 'stopped', 'unknown'])
    const timeout = Math.max(0, Math.min(Math.trunc(Number.isFinite(timeoutMs) ? timeoutMs : 30_000), 65_000))
    const started = Date.now()
    const snapshotStates = () =>
      ids.map((sessionId) => {
        const row = this.sessionRow(sessionId)
        return { sessionId, state: row ? String(row.state) : 'unknown' }
      })
    while (true) {
      const states = snapshotStates()
      if (
        states.every(
          (entry) => entry.state === 'idle' || terminalStates.has(entry.state),
        )
      ) {
        return { waited: true, timedOut: false, aborted: false, sessions: states }
      }
      if (signal?.aborted) {
        return { waited: false, timedOut: false, aborted: true, sessions: states }
      }
      if (Date.now() - started >= timeout) {
        return { waited: false, timedOut: true, aborted: false, sessions: states }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100)
        timer.unref?.()
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  async sendMessage(runId: string, input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    const run = this.getRunRow(runId)
    const role = this.resolveActorRole(runId, actor)
    if (role === 'observer') {
      throw new ApiError(403, 'FORBIDDEN', '只读观察者不能发送消息。', 'Observers cannot send messages.')
    }
    if (run.state === 'completed' || run.state === 'canceled') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        'Run 已关闭，不能发送消息。',
        'The run is closed; messages cannot be sent.',
        { runId, state: run.state },
      )
    }
    if (actor.kind === 'session' && run.state === 'paused') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        'Run 已暂停，Agent 不能发送消息。',
        'The run is paused; agents cannot send messages.',
        { runId, state: run.state },
      )
    }
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const kind = input.kind === undefined || input.kind === null ? 'info' : input.kind
    if (typeof kind !== 'string' || !MESSAGE_KINDS.has(kind)) {
      throw validationError('消息 kind 取值不合法。', 'Message kind is invalid.', { value: kind })
    }
    if (typeof input.body !== 'string') {
      throw validationError('消息 body 必须是字符串。', 'Message body must be a string.')
    }
    if (!input.body.trim()) {
      throw validationError('消息 body 不能为空。', 'Message body must not be empty.')
    }
    const policy = parseDbPolicy(run.policy_json)
    if (input.body.length > policy.maxMessageBody) {
      throw validationError(
        `消息长度 ${input.body.length} 超过上限 ${policy.maxMessageBody}。`,
        `Message length ${input.body.length} exceeds maxMessageBody ${policy.maxMessageBody}.`,
        { length: input.body.length, maxMessageBody: policy.maxMessageBody },
      )
    }
    let taskId: string | null = null
    if (input.taskId !== undefined && input.taskId !== null && input.taskId !== '') {
      taskId = requireNonEmptyTrimmed(input.taskId, 'taskId', 200)
      const taskRow = this.getTaskRow(taskId)
      if (!taskRow || taskRow.run_id !== runId) throw notFound('Task', taskId)
    }
    let refs: unknown[] = []
    if (input.refs !== undefined && input.refs !== null) {
      if (!Array.isArray(input.refs) || input.refs.length > 50) {
        throw validationError('refs 必须是最多 50 项的数组。', 'refs must be an array of at most 50 entries.')
      }
      refs = input.refs
      if (JSON.stringify(refs).length > 20000) {
        throw validationError('refs 序列化后过大。', 'refs payload is too large.')
      }
    }
    let replyTo: string | null = null
    const rawReplyTo = input.replyTo ?? input.replyToMessageId
    if (rawReplyTo !== undefined && rawReplyTo !== null && rawReplyTo !== '') {
      replyTo = requireNonEmptyTrimmed(rawReplyTo, 'replyTo', 200)
    }
    let clientId: string | null = null
    const rawClientId = input.clientId ?? input.clientRequestId
    if (rawClientId !== undefined && rawClientId !== null && rawClientId !== '') {
      if (typeof rawClientId !== 'string') {
        throw validationError('clientId 必须是字符串。', 'clientId must be a string.')
      }
      const trimmed = rawClientId.trim()
      if (!trimmed || trimmed.length > 128 || !/^[\x21-\x7e]+$/.test(trimmed)) {
        throw validationError('clientId 必须是 1–128 个可见 ASCII 字符。', 'clientId must be 1–128 visible ASCII characters.')
      }
      clientId = trimmed
    }
    const fromSessionId = actor.kind === 'session' ? actor.sessionId! : null

    // Idempotent replay lookup before rate limit/hop guards so retries are safe.
    if (clientId) {
      const existing = fromSessionId
        ? (this.db
            .prepare(
              `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
               WHERE m.run_id = ? AND m.from_session_id = ? AND m.client_request_id = ?`,
            )
            .get(runId, fromSessionId, clientId) as any)
        : (this.db
            .prepare(
              `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
               WHERE m.run_id = ? AND m.from_kind = 'operator' AND m.from_session_id IS NULL AND m.client_request_id = ?`,
            )
            .get(runId, clientId) as any)
      if (existing) {
        return {
          message: mapMessageRow(existing),
          delivery: { attempted: false, replayed: true },
          idempotentReplay: true,
        }
      }
    }

    const target = this.resolveMessageTarget(run, input.to)
    let parentRow: any = null
    if (replyTo) {
      parentRow = this.getMessageRow(runId, replyTo)
      if (!parentRow) throw notFound('Message', replyTo)
    }
    if (kind === 'reply' && !replyTo) {
      throw validationError('reply 消息必须提供 replyTo。', 'A reply message requires replyTo.')
    }
    let hops = 0
    if (kind === 'reply' || kind === 'handoff') {
      hops = parentRow ? Number(parentRow.hops ?? 0) + 1 : 1
    }
    if (hops > policy.maxMessageHops) {
      this.emitCollab(
        'studio.collab.message',
        {
          runId,
          system: true,
          action: 'loop_guard',
          fromKind: actor.kind,
          fromSessionId,
          kind,
          hops,
          maxMessageHops: policy.maxMessageHops,
          replyTo,
        },
        { workspaceId: run.space_id, runId, sessionId: fromSessionId },
      )
      throw new ApiError(
        409,
        'COLLAB_LOOP_GUARD',
        `消息跳数 ${hops} 超过上限 ${policy.maxMessageHops}，已拒绝。`,
        `Message hop count ${hops} exceeds maxMessageHops ${policy.maxMessageHops}.`,
        { hops, maxMessageHops: policy.maxMessageHops, runId },
      )
    }
    if (fromSessionId) {
      const cutoff = new Date(Date.now() - 60_000).toISOString()
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM studio_collab_messages
           WHERE run_id = ? AND from_session_id = ? AND created_at >= ?`,
        )
        .get(runId, fromSessionId, cutoff) as any
      const count = Number(countRow?.count ?? 0)
      if (count >= policy.rateLimitPerMinute) {
        this.emitCollab(
          'studio.collab.message',
          {
            runId,
            system: true,
            action: 'rate_limited',
            fromSessionId,
            count,
            limit: policy.rateLimitPerMinute,
          },
          { workspaceId: run.space_id, runId, sessionId: fromSessionId },
        )
        throw new ApiError(
          429,
          'COLLAB_RATE_LIMITED',
          `发送过于频繁：最近 60 秒已发送 ${count} 条，上限 ${policy.rateLimitPerMinute}。`,
          `Rate limit exceeded: ${count} messages in the last 60s, limit ${policy.rateLimitPerMinute}.`,
          { count, limit: policy.rateLimitPerMinute, runId },
        )
      }
    }

    const deliv = input.deliver !== undefined ? Boolean(input.deliver) : target.deliverDefault
    const shouldDeliver = target.toKind === 'broadcast' ? input.deliver === true : deliv
    const initialMessageState: string =
      target.toKind === 'coordinator' && target.toSessionId == null
        ? 'queued'
        : shouldDeliver && target.toKind !== 'broadcast'
          ? 'queued'
          : 'delivered'
    const messageId = makeId('CMSG')
    const now = nowIso()
    // Delivery may yield while the operator cancels or reassigns work. Bind the
    // result to the original dispatch before notifying listeners or sending it.
    const matches = kind === 'result' && fromSessionId
      ? this.db.prepare(`SELECT id, fence_epoch FROM studio_collab_dispatches
          WHERE run_id = ? AND worker_session_id = ? AND state IN ('queued','starting','running')
            AND (? IS NULL OR task_id = ?) LIMIT 2`).all(runId, fromSessionId, taskId, taskId)
      : []
    const resultDispatch = matches.length === 1 ? matches[0] : null
    try {
      this.db
        .prepare(
          `INSERT INTO studio_collab_messages(id, run_id, from_kind, from_session_id, to_kind, to_session_id, kind, body, refs_json, task_id, reply_to_message_id, client_request_id, state, hops, created_at, read_at, replied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          messageId,
          runId,
          actor.kind,
          fromSessionId,
          target.toKind,
          target.toSessionId,
          kind,
          input.body,
          JSON.stringify(refs),
          taskId,
          replyTo,
          clientId,
          initialMessageState,
          hops,
          now,
        )
    } catch (error) {
      if (clientId) {
        const existing = fromSessionId
          ? (this.db
              .prepare(
                `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
                 WHERE m.run_id = ? AND m.from_session_id = ? AND m.client_request_id = ?`,
              )
              .get(runId, fromSessionId, clientId) as any)
          : (this.db
              .prepare(
                `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
                 WHERE m.run_id = ? AND m.from_kind = 'operator' AND m.from_session_id IS NULL AND m.client_request_id = ?`,
              )
              .get(runId, clientId) as any)
        if (existing) {
          return { message: mapMessageRow(existing), delivery: { attempted: false, replayed: true }, idempotentReplay: true }
        }
      }
      throw error
    }
    if (parentRow && kind === 'reply') {
      this.db
        .prepare("UPDATE studio_collab_messages SET state = 'replied', replied_at = ? WHERE id = ? AND run_id = ?")
        .run(now, replyTo, runId)
    }
    const fromLabel =
      actor.kind === 'operator'
        ? 'operator'
        : `${role}:${actor.sessionId}`
    const formattedBody = this.formatMessageBody(messageId, run, fromLabel, kind, input.body, taskId, replyTo)
    this.emitCollab(
      'studio.collab.message',
      {
        runId,
        messageId,
        action: 'created',
        fromKind: actor.kind,
        fromSessionId,
        toKind: target.toKind,
        toSessionId: target.toSessionId,
        kind,
        state: initialMessageState,
        taskId,
        replyTo,
        hops,
        summary: truncateHard(redactCollabSecrets(input.body), 200),
      },
      { workspaceId: run.space_id, runId, sessionId: target.toSessionId ?? fromSessionId },
    )

    let delivery: any
    let finalState = initialMessageState
    if (target.toKind === 'broadcast') {
      if (shouldDeliver) {
        const targets = this.db
          .prepare(
            `SELECT session_id FROM studio_collab_participants
             WHERE run_id = ? AND left_at IS NULL AND (? IS NULL OR session_id != ?)
             ORDER BY joined_at ASC, session_id ASC`,
          )
          .all(runId, fromSessionId, fromSessionId) as any[]
        const results: any[] = []
        for (const row of targets) {
          const sid = String(row.session_id)
          const outcome = await this.deliverToSession(
            run,
            sid,
            formattedBody,
            `collab:${messageId}`,
            'auto',
            policy.allowWorkerWakeAgents === true && actor.kind === 'operator',
          )
          results.push({
            sessionId: sid,
            state: outcome.state,
            attempted: outcome.attempted,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
            ...(outcome.sessionState ? { sessionState: outcome.sessionState } : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          })
        }
        delivery = { attempted: true, broadcast: true, targets: results }
      } else {
        delivery = { attempted: false, reason: 'deliver_disabled', state: 'delivered' }
      }
      finalState = 'delivered'
    } else if (shouldDeliver && target.toSessionId) {
      if (target.toSessionId === fromSessionId) {
        finalState = 'delivered'
        delivery = { attempted: false, state: 'delivered', reason: 'self' }
      } else {
        const allowInterrupt = input.interrupt === true && role !== 'worker'
        const timing: 'auto' | 'steer' = allowInterrupt ? 'steer' : 'auto'
        const allowWake = policy.allowWorkerWakeAgents === true && (actor.kind === 'operator' || role === 'coordinator')
        const outcome = await this.deliverToSession(
          run,
          target.toSessionId,
          formattedBody,
          `collab:${messageId}`,
          timing,
          allowWake,
        )
        finalState = outcome.state
        delivery = {
          attempted: outcome.attempted,
          targetSessionId: target.toSessionId,
          state: outcome.state,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(outcome.sessionState ? { sessionState: outcome.sessionState } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.woke !== undefined ? { woke: outcome.woke } : {}),
        }
      }
    } else {
      delivery = {
        attempted: false,
        state: finalState,
        reason: target.toKind === 'coordinator' && target.toSessionId == null ? 'no_coordinator' : 'deliver_disabled',
      }
    }

    if (finalState !== initialMessageState) {
      this.db.prepare('UPDATE studio_collab_messages SET state = ? WHERE id = ?').run(finalState, messageId)
      this.emitCollab(
        'studio.collab.message',
        { runId, messageId, action: 'delivery', state: finalState, toSessionId: target.toSessionId },
        { workspaceId: run.space_id, runId, sessionId: target.toSessionId ?? fromSessionId },
      )
    }

    if (resultDispatch) {
      await this.settleDispatch(String(resultDispatch.id), {
        reason: 'result',
        summary: input.body,
        resultMessageId: messageId,
        fenceEpoch: Number(resultDispatch.fence_epoch),
      })
    }

    const fresh = this.getMessageRow(runId, messageId)
    return {
      message: mapMessageRow(fresh),
      delivery,
      idempotentReplay: false,
    }
  }

  replyToMessage(runId: string, messageId: string, input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    const parent = this.getMessageRowById(messageId)
    if (!parent) throw notFound('Message', messageId)
    if (parent.run_id !== runId) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        '消息不属于该协作 Run。',
        'The message does not belong to this collab run.',
        { runId, messageId },
      )
    }
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    let target: any
    if (parent.from_session_id && parent.from_session_id !== actor.sessionId) {
      target = { kind: 'session', sessionId: parent.from_session_id }
    } else if (parent.from_session_id && !actor.sessionId) {
      target = { kind: 'session', sessionId: parent.from_session_id }
    } else {
      target = { kind: 'coordinator' }
    }
    const messageInput: Record<string, unknown> = {
      kind: 'reply',
      to: target,
      body: input.body,
      replyTo: messageId,
    }
    if (input.clientId !== undefined) messageInput.clientId = input.clientId
    if (input.clientRequestId !== undefined) messageInput.clientRequestId = input.clientRequestId
    if (input.taskId !== undefined) messageInput.taskId = input.taskId
    else if (parent.task_id) messageInput.taskId = parent.task_id
    if (input.deliver !== undefined) messageInput.deliver = input.deliver
    if (input.interrupt !== undefined) messageInput.interrupt = input.interrupt
    return this.sendMessage(runId, messageInput, actor)
  }

  getMessage(runId: string, messageId: string): { message: any } {
    const row = this.getMessageRow(runId, messageId)
    if (!row) throw notFound('Message', messageId)
    return { message: mapMessageRow(row) }
  }

  listMessages(runId: string, query: any = {}): { items: any[]; nextCursor: string | null } {
    this.getRunRow(runId)
    const q = isPlainObject(query) ? query : {}
    const limit = parseLimit(q.limit, 50, 200)
    const clauses = ['m.run_id = ?']
    const params: Array<string | number> = [runId]
    let afterRowId = 0
    if (q.after !== undefined && q.after !== null && q.after !== '') {
      if (typeof q.after === 'number') {
        afterRowId = parseNonNegativeCursor(q.after)
      } else if (typeof q.after === 'string' && /^\d+$/.test(q.after.trim())) {
        afterRowId = Number(q.after.trim())
      } else if (typeof q.after === 'string' && q.after.trim()) {
        const row = this.getMessageRow(runId, q.after.trim())
        if (!row) {
          throw validationError('after 消息游标不存在。', 'The after message cursor was not found.', { after: q.after })
        }
        afterRowId = Number(row.__rowid ?? 0)
      } else {
        throw validationError('after 游标格式不合法。', 'The after cursor is invalid.')
      }
    }
    if (afterRowId > 0) {
      clauses.push('m.rowid > ?')
      params.push(afterRowId)
    }
    if (typeof q.kind === 'string' && q.kind) {
      if (!MESSAGE_KINDS.has(q.kind)) {
        throw validationError('kind 过滤条件不合法。', 'Message kind filter is invalid.', { value: q.kind })
      }
      clauses.push('m.kind = ?')
      params.push(q.kind)
    }
    if (typeof q.to === 'string' && q.to) {
      const to = q.to.trim()
      if (to === '@coordinator' || to === 'coordinator') {
        clauses.push("m.to_kind = 'coordinator'")
      } else if (to === '@broadcast' || to === 'broadcast') {
        clauses.push("m.to_kind = 'broadcast'")
      } else {
        const run = this.getRunRow(runId)
        const isCoordinator = run.coordinator_session_id === to
        clauses.push(
          `(m.to_session_id = ? OR m.to_kind = 'broadcast'${isCoordinator ? " OR m.to_kind = 'coordinator'" : ''})`,
        )
        params.push(to)
      }
    }
    const rows = this.db
      .prepare(
        `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
         WHERE ${clauses.join(' AND ')}
         ORDER BY m.rowid ASC LIMIT ?`,
      )
      .all(...params, limit + 1) as any[]
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1]!.__rowid) : null
    return { items: page.map(mapMessageRow), nextCursor }
  }

  // ---------------------------------------------------------------------------
  // Dispatches / workers
  // ---------------------------------------------------------------------------

  private assertDispatchPermission(role: string, policy: CollabPolicy): void {
    if (role === 'operator' || role === 'coordinator') return
    if (role === 'worker') {
      if (!policy.allowWorkerDispatch) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '当前策略不允许 Worker 派发任务。',
          'Policy does not allow workers to dispatch tasks.',
        )
      }
      return
    }
    throw new ApiError(403, 'FORBIDDEN', '只读观察者不能派发任务。', 'Observers cannot dispatch tasks.')
  }

  private recordBaseline(dispatchId: string, taskRow: any | null): void {
    this.dispatchBaselines.set(dispatchId, {
      taskVersion: taskRow ? Number(taskRow.version ?? 1) : null,
      taskUpdatedAt: taskRow ? String(taskRow.updated_at ?? '') : null,
    })
  }

  private clearDispatchRuntime(dispatchId: string): void {
    const timer = this.dispatchTimers.get(dispatchId)
    if (timer) {
      clearTimeout(timer.timer)
      this.dispatchTimers.delete(dispatchId)
    }
    this.autoSettle.delete(dispatchId)
    this.dispatchBaselines.delete(dispatchId)
  }

  private scheduleDispatchTimeout(dispatchId: string, fenceEpoch: number): void {
    if (this.closed || this.dispatchTimeoutMs <= 0) return
    const existing = this.dispatchTimers.get(dispatchId)
    if (existing) clearTimeout(existing.timer)
    const timer = setTimeout(() => {
      this.dispatchTimers.delete(dispatchId)
      void this.onDispatchTimeout(dispatchId, fenceEpoch).catch(() => {
        // settlement failures must not crash timers
      })
    }, this.dispatchTimeoutMs)
    timer.unref?.()
    this.dispatchTimers.set(dispatchId, { timer, fenceEpoch })
  }

  private async onDispatchTimeout(dispatchId: string, fenceEpoch: number): Promise<void> {
    if (this.closed) return
    const row = this.getDispatchRow(dispatchId)
    if (!row) return
    if (!ACTIVE_DISPATCH_STATES.has(row.state)) return
    if (Number(row.fence_epoch ?? 0) !== fenceEpoch) return
    await this.settleDispatch(dispatchId, { reason: 'timeout', fenceEpoch })
  }

  private composeDispatchPrompt(input: {
    run: any
    task: any | null
    dispatchId: string
    extraPrompt: string
    mode: 'session' | 'spawn'
  }): string {
    const { run, task, dispatchId, extraPrompt, mode } = input
    const parts: string[] = [
      `[Matrix Collab Dispatch ${dispatchId}] (${mode})`,
      `Run: ${run.id} — ${run.title}`,
      run.goal ? `Goal: ${run.goal}` : '',
    ]
    if (task) {
      parts.push(`Task ${task.id}: ${task.title}`)
      if (task.description) parts.push(`Task description:\n${task.description}`)
    }
    if (extraPrompt) parts.push(`Instructions:\n${extraPrompt}`)
    parts.push(
      [
        'Working rules:',
        '- Work inside the assigned workspace/worktree and report results through Matrix Collab.',
        '- Never request or print operator credentials or other sessions\' tokens; only your own session token is injected.',
        '- Injected environment variables: MATRIX_STUDIO_URL, MATRIX_AGENT_SESSION_ID, MATRIX_AGENT_TOKEN, MATRIX_COLLAB_RUN_ID, MATRIX_COLLAB_ROLE, and (when present) MATRIX_COLLAB_TASK_ID / MATRIX_COLLAB_DISPATCH_ID.',
        '- Check inbox: matrix collab inbox --json',
        task
          ? `- Update task status: matrix collab task update ${task.id} --state in_progress|blocked|review|done --description "<note>" --json`
          : '- List tasks: matrix collab task list --json',
        `- Report completion/result: matrix collab send --to @coordinator --kind result${task ? ' --task ' + task.id : ''} --body "<summary>" --json`,
        '- Reply to messages with: matrix collab reply <messageId> --body "<text>" --json',
      ].join('\n'),
    )
    return truncateHard(parts.filter(Boolean).join('\n\n'), 30000)
  }

  listDispatches(runId: string, query: any = {}): { items: any[]; nextCursor: null } {
    const q = isPlainObject(query) ? query : {}
    this.getRunRow(runId)
    const clauses = ['run_id = ?']
    const params: string[] = [runId]
    if (typeof q.state === 'string' && q.state) {
      if (!DISPATCH_STATES.has(q.state)) {
        throw validationError('state 过滤条件不合法。', 'Dispatch state filter is invalid.', { value: q.state })
      }
      clauses.push('state = ?')
      params.push(q.state)
    }
    if (typeof q.taskId === 'string' && q.taskId) {
      clauses.push('task_id = ?')
      params.push(q.taskId)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_collab_dispatches
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...params) as any[]
    return { items: rows.map(mapDispatchRow), nextCursor: null }
  }

  getDispatch(dispatchId: string): { dispatch: any } {
    const row = this.getDispatchRow(dispatchId)
    if (!row) throw notFound('CollabDispatch', dispatchId)
    return { dispatch: mapDispatchRow(row) }
  }

  async createDispatch(runId: string, input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    const run = this.getRunRow(runId)
    if (run.state !== 'open' && run.state !== 'active') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `Run 当前状态为 ${run.state}，不能创建派发。`,
        `Run is ${run.state}; dispatches cannot be created.`,
        { runId, state: run.state },
      )
    }
    const role = this.resolveActorRole(runId, actor)
    const policy = parseDbPolicy(run.policy_json)
    this.assertDispatchPermission(role, policy)
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    let taskId: string | null = null
    let taskRow: any = null
    if (input.taskId !== undefined && input.taskId !== null && input.taskId !== '') {
      taskId = requireNonEmptyTrimmed(input.taskId, 'taskId', 200)
      taskRow = this.getTaskRow(taskId)
      if (!taskRow) throw notFound('Task', taskId)
      if (taskRow.run_id !== runId) {
        throw validationError('任务不属于该 Run。', 'The task does not belong to this run.', { taskId, runId })
      }
    }
    const modeRaw = input.mode ?? (input.recipientSessionId ? 'session' : input.spawn ? 'spawn' : undefined)
    if (modeRaw !== 'session' && modeRaw !== 'spawn') {
      throw validationError('mode 必须是 session 或 spawn。', 'Dispatch mode must be session or spawn.', { value: modeRaw })
    }
    const prompt = input.prompt === undefined || input.prompt === null ? '' : optionalString(input.prompt, 'prompt', 16000)
    const autoSettle =
      typeof input.autoSettle === 'boolean' ? input.autoSettle : policy.autoSettleOnIdle !== false

    if (taskRow) {
      const activeTaskDispatch = this.db
        .prepare(
          `SELECT id FROM studio_collab_dispatches
           WHERE run_id = ? AND task_id = ? AND state IN ('queued','starting','running') LIMIT 1`,
        )
        .get(runId, taskRow.id) as any
      if (activeTaskDispatch) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '该任务已有活动派发，不能重复派发。',
          'The task already has an active dispatch.',
          { taskId: taskRow.id, dispatchId: activeTaskDispatch.id },
        )
      }
    }
    const activeCount = this.countActiveDispatches(runId)
    if (activeCount >= policy.maxActiveDispatches) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `活动派发数量已达上限 ${policy.maxActiveDispatches}。`,
        `Active dispatch limit reached (${policy.maxActiveDispatches}).`,
        { limit: policy.maxActiveDispatches, active: activeCount },
      )
    }

    const dispatchId = makeId('DSP')
    const now = nowIso()
    const senderSessionId = actor.kind === 'session' ? actor.sessionId! : null

    if (input.recommendationId !== undefined) {
      this.requireOperator(actor)
      if (modeRaw !== 'session' || !taskId || !this.deps.advisor) {
        throw validationError('建议分工需要指定任务和成员会话。', 'A recommendation needs a task and participant.')
      }
      this.deps.advisor.assertAssignment(runId, taskId, String(input.recipientSessionId), String(input.recommendationId))
    }

    if (modeRaw === 'session') {
      const recipientSessionId = requireNonEmptyTrimmed(input.recipientSessionId, 'recipientSessionId', 200)
      const recipientParticipant = this.participantRow(runId, recipientSessionId)
      if (!recipientParticipant || recipientParticipant.left_at) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '目标会话不是该 Run 的活跃参与者。',
          'The target session is not an active participant of this run.',
          { sessionId: recipientSessionId, runId },
        )
      }
      if (recipientParticipant.role === 'observer') {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '不能向只读观察者派发工作。',
          'Cannot dispatch work to a read-only observer.',
          { sessionId: recipientSessionId },
        )
      }
      const targetSession = this.sessionRow(recipientSessionId)
      if (!targetSession) throw notFound('AgentSession', recipientSessionId)
      if (targetSession.space_id !== run.space_id) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '目标会话不属于同一工作区。',
          'The target session does not belong to the same workspace.',
          { sessionId: recipientSessionId, sessionSpaceId: targetSession.space_id ?? null, runSpaceId: run.space_id },
        )
      }
      this.db
        .prepare(
          `INSERT INTO studio_collab_dispatches(id, run_id, task_id, sender_session_id, recipient_session_id, worker_session_id, mode, prompt, state, fence_epoch, keep_open, result_message_id, created_at, delivered_at, settled_at, error_json)
           VALUES (?, ?, ?, ?, ?, ?, 'session', ?, 'starting', 0, 0, NULL, ?, NULL, NULL, NULL)`,
        )
        .run(dispatchId, runId, taskRow?.id ?? null, senderSessionId, recipientSessionId, recipientSessionId, prompt, now)
      this.recordBaseline(dispatchId, taskRow)
      const composed = this.composeDispatchPrompt({ run, task: taskRow, dispatchId, extraPrompt: prompt, mode: 'session' })
      // Persist the dispatch prompt as an auditable collab message row.
      const messageId = makeId('CMSG')
      const messageNow = nowIso()
      this.db
        .prepare(
          `INSERT INTO studio_collab_messages(id, run_id, from_kind, from_session_id, to_kind, to_session_id, kind, body, refs_json, task_id, reply_to_message_id, client_request_id, state, hops, created_at, read_at, replied_at)
           VALUES (?, ?, ?, ?, 'session', ?, 'info', ?, '[]', ?, NULL, ?, 'queued', 0, ?, NULL, NULL)`,
        )
        .run(
          messageId,
          runId,
          actor.kind,
          senderSessionId,
          recipientSessionId,
          composed,
          taskRow?.id ?? null,
          `dispatch:${dispatchId}`,
          messageNow,
        )
      this.emitCollab(
        'studio.collab.message',
        {
          runId,
          messageId,
          action: 'created',
          fromKind: actor.kind,
          fromSessionId: senderSessionId,
          toKind: 'session',
          toSessionId: recipientSessionId,
          kind: 'info',
          state: 'queued',
          taskId: taskRow?.id ?? null,
          dispatchId,
          hops: 0,
          summary: 'Dispatch prompt',
        },
        { workspaceId: run.space_id, runId, sessionId: recipientSessionId },
      )
      const outcome = await this.deliverDispatchPrompt(run, recipientSessionId, composed, dispatchId, policy, actor, role)
      // Delivery can race cancellation, reset, or a worker settling immediately.
      const latest = this.getDispatchRow(dispatchId)
      if (!latest || !ACTIVE_DISPATCH_STATES.has(latest.state) || Number(latest.fence_epoch) !== 0) {
        return { dispatch: this.dispatchView(dispatchId), message: mapMessageRow(this.getMessageRow(runId, messageId)), delivery: outcome }
      }
      const messageState =
        outcome.messageState ?? (outcome.state === 'failed' ? 'failed' : outcome.state === 'queued' ? 'queued' : 'delivered')
      this.db.prepare('UPDATE studio_collab_messages SET state = ? WHERE id = ?').run(messageState, messageId)
      if (outcome.state === 'failed') {
        const failedAt = nowIso()
        this.db
          .prepare("UPDATE studio_collab_dispatches SET state = 'failed', settled_at = ?, error_json = ? WHERE id = ?")
          .run(failedAt, JSON.stringify({ reason: 'dispatch_delivery_failed', error: outcome.error ?? null }), dispatchId)
        const failedRow = this.getDispatchRow(dispatchId)
        this.emitCollab(
          'studio.collab.dispatch',
          {
            runId,
            dispatchId,
            action: 'failed',
            state: 'failed',
            mode: 'session',
            workerSessionId: recipientSessionId,
            taskId: taskRow?.id ?? null,
            error: outcome.error ?? 'dispatch_delivery_failed',
          },
          { workspaceId: run.space_id, runId, sessionId: recipientSessionId },
        )
        if (outcome.errorObject) throw outcome.errorObject
        throw new ApiError(
          500,
          'INTERNAL_ERROR',
          '派发投递失败。',
          'Dispatch delivery failed.',
          { dispatchId, error: outcome.error ?? null },
        )
      }
      const dispatchState = outcome.state === 'running' ? 'running' : 'queued'
      const deliveredAt = dispatchState === 'running' ? nowIso() : null
      this.db
        .prepare('UPDATE studio_collab_dispatches SET state = ?, delivered_at = ?, error_json = ? WHERE id = ?')
        .run(
          dispatchState,
          deliveredAt,
          dispatchState === 'running' ? null : JSON.stringify({ reason: outcome.reason ?? 'session_offline' }),
          dispatchId,
        )
      if (input.recommendationId && taskRow) {
        // The operator accepted this suggestion. Preserve edits made while the
        // dispatch was being delivered and keep the original manual path intact.
        const assigned = this.db.prepare(`UPDATE studio_collab_tasks
          SET assignee_session_id = ?, state = 'in_progress', version = version + 1, updated_at = ?
          WHERE id = ? AND run_id = ? AND version = ? AND state IN ('todo','blocked','in_progress')
            AND EXISTS (SELECT 1 FROM studio_collab_dispatches WHERE id = ? AND state IN ('queued','running') AND fence_epoch = 0)`)
          .run(recipientSessionId, nowIso(), taskRow.id, runId, taskRow.version, dispatchId)
        if (assigned.changes) {
          this.recordBaseline(dispatchId, this.getTaskRow(taskRow.id))
          this.emitCollab('studio.collab.task', {
            runId, taskId: taskRow.id, action: 'updated', state: 'in_progress', assigneeSessionId: recipientSessionId,
            version: Number(taskRow.version) + 1, changed: ['assigneeSessionId', 'state'],
          }, { workspaceId: run.space_id, runId, sessionId: recipientSessionId })
        }
      }
      this.recordAutoSettle(dispatchId, autoSettle)
      this.scheduleDispatchTimeout(dispatchId, 0)
      const dispatchView = this.dispatchView(dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId,
          dispatchId,
          action: 'created',
          state: dispatchState,
          mode: 'session',
          taskId: taskRow?.id ?? null,
          senderSessionId,
          recipientSessionId,
          workerSessionId: recipientSessionId,
          fenceEpoch: 0,
        },
        { workspaceId: run.space_id, runId, sessionId: recipientSessionId },
      )
      if (messageState !== 'queued' || outcome.messageState !== 'queued') {
        this.emitCollab(
          'studio.collab.message',
          { runId, messageId, action: 'delivery', state: messageState, toSessionId: recipientSessionId, dispatchId },
          { workspaceId: run.space_id, runId, sessionId: recipientSessionId },
        )
      }
      return {
        dispatch: dispatchView,
        message: mapMessageRow({ ...this.getMessageRow(runId, messageId), state: messageState }),
        delivery: outcome,
      }
    }

    // mode === 'spawn'
    if (!isPlainObject(input.spawn)) {
      throw validationError('spawn 模式必须提供 spawn 对象。', 'mode=spawn requires a spawn object.')
    }
    const spawn = input.spawn
    const agentId = requireNonEmptyTrimmed(spawn.agentId, 'spawn.agentId', 200)
    const spawnMode = spawn.mode === undefined || spawn.mode === null ? 'chat' : spawn.mode
    if (spawnMode !== 'chat' && spawnMode !== 'terminal') {
      throw validationError('spawn.mode 取值不合法。', 'spawn.mode is invalid.', { value: spawn.mode })
    }
    const model = spawn.model !== undefined && spawn.model !== null
      ? requireNonEmptyTrimmed(spawn.model, 'spawn.model', 200)
      : undefined
    const effort = spawn.effort !== undefined && spawn.effort !== null
      ? requireNonEmptyTrimmed(spawn.effort, 'spawn.effort', 100)
      : undefined
    const profileId = spawn.profileId !== undefined && spawn.profileId !== null
      ? requireNonEmptyTrimmed(spawn.profileId, 'spawn.profileId', 200)
      : undefined
    const projectId = spawn.projectId !== undefined && spawn.projectId !== null
      ? requireNonEmptyTrimmed(spawn.projectId, 'spawn.projectId', 200)
      : this.resolveDefaultProjectId(run.space_id)
    const rawWorktreeMode = spawn.worktreeMode === undefined || spawn.worktreeMode === null ? 'dedicated' : spawn.worktreeMode
    if (rawWorktreeMode !== 'dedicated' && rawWorktreeMode !== 'new' && rawWorktreeMode !== 'reuse') {
      throw validationError('spawn.worktreeMode 取值不合法。', 'spawn.worktreeMode is invalid.', { value: spawn.worktreeMode })
    }
    const reuse = rawWorktreeMode === 'reuse'
    const activeParticipants = this.countActiveParticipants(runId)
    if (activeParticipants >= policy.maxParticipants) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `参与者数量已达上限 ${policy.maxParticipants}。`,
        `Participant limit reached (${policy.maxParticipants}).`,
        { limit: policy.maxParticipants, active: activeParticipants },
      )
    }
    const spawnTitle = spawn.title !== undefined && spawn.title !== null
      ? sanitizeSessionTitle(requireNonEmptyTrimmed(spawn.title, 'spawn.title', 200), taskRow?.title || `Worker: ${run.title}`)
      : sanitizeSessionTitle(taskRow?.title || `Worker: ${run.title}`, 'Worker')
    this.db
      .prepare(
        `INSERT INTO studio_collab_dispatches(id, run_id, task_id, sender_session_id, recipient_session_id, worker_session_id, mode, prompt, state, fence_epoch, keep_open, result_message_id, created_at, delivered_at, settled_at, error_json)
         VALUES (?, ?, ?, ?, NULL, NULL, 'spawn', ?, 'starting', 0, 0, NULL, ?, NULL, NULL, NULL)`,
      )
      .run(dispatchId, runId, taskRow?.id ?? null, senderSessionId, prompt, now)
    const composed = this.composeDispatchPrompt({ run, task: taskRow, dispatchId, extraPrompt: prompt, mode: 'spawn' })
    let createdSession: any
    let sessionId = ''
    try {
      const sessionInput: Record<string, unknown> = {
        spaceId: run.space_id,
        agentId,
        mode: spawnMode,
        title: sanitizeSessionTitle(spawnTitle, 'Worker'),
        prompt: composed,
        runId,
        role: 'worker',
        dispatchId,
        dedicatedWorktree: !reuse,
        worktreeMode: reuse ? 'reuse' : 'new',
      }
      if (projectId) sessionInput.projectId = projectId
      if (profileId) sessionInput.profileId = profileId
      if (model) sessionInput.model = model
      if (effort) sessionInput.effort = effort
      if (taskRow) sessionInput.taskId = taskRow.id
      const res = await this.sessions.createSession(sessionInput)
      createdSession = res?.session ?? res
      sessionId = createdSession && typeof createdSession.id === 'string' ? createdSession.id : ''
      if (!sessionId) {
        throw new ApiError(
          500,
          'INTERNAL_ERROR',
          '创建 Worker 会话未返回有效会话 ID。',
          'Worker session creation did not return a valid session id.',
        )
      }
    } catch (error) {
      const failedAt = nowIso()
      this.db
        .prepare("UPDATE studio_collab_dispatches SET state = 'failed', settled_at = ?, error_json = ? WHERE id = ?")
        .run(failedAt, JSON.stringify({ reason: 'spawn_failed', message: redactCollabSecrets(errorMessageOf(error)) }), dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId,
          dispatchId,
          action: 'failed',
          state: 'failed',
          mode: 'spawn',
          taskId: taskRow?.id ?? null,
          error: redactCollabSecrets(errorMessageOf(error)),
        },
        { workspaceId: run.space_id, runId },
      )
      throw error
    }
    const now2 = nowIso()
    let taskUpdated = false
    let updatedTaskView: any = null
    try {
      this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE studio_collab_dispatches
             SET worker_session_id = ?, recipient_session_id = ?, state = 'running', delivered_at = ?, error_json = NULL
             WHERE id = ?`,
          )
          .run(sessionId, sessionId, now2, dispatchId)
        this.upsertParticipantRow(runId, sessionId, 'worker', now2)
        if (taskRow) {
          const currentTask = this.getTaskRow(taskRow.id)
          if (currentTask) {
            const nextState = currentTask.state === 'todo' ? 'in_progress' : currentTask.state
            const nextAssignee =
              currentTask.assignee_session_id == null || currentTask.state === 'todo'
                ? sessionId
                : currentTask.assignee_session_id
            if (nextState !== currentTask.state || nextAssignee !== currentTask.assignee_session_id) {
              this.db
                .prepare(
                  `UPDATE studio_collab_tasks
                   SET state = ?, assignee_session_id = ?, version = version + 1, updated_at = ?
                   WHERE id = ?`,
                )
                .run(nextState, nextAssignee, now2, currentTask.id)
              taskUpdated = true
              updatedTaskView = mapTaskRow(this.getTaskRow(currentTask.id))
            }
          }
        }
      })
    } catch (error) {
      try {
        await this.sessions.action(sessionId, { action: 'close' })
      } catch {
        // best-effort cleanup
      }
      try {
        this.db
          .prepare("UPDATE studio_collab_dispatches SET state = 'failed', settled_at = ?, error_json = ? WHERE id = ?")
          .run(nowIso(), JSON.stringify({ reason: 'spawn_attach_failed', message: redactCollabSecrets(errorMessageOf(error)) }), dispatchId)
      } catch {
        // ignore
      }
      this.emitCollab(
        'studio.collab.dispatch',
        { runId, dispatchId, action: 'failed', state: 'failed', mode: 'spawn', taskId: taskRow?.id ?? null, error: redactCollabSecrets(errorMessageOf(error)) },
        { workspaceId: run.space_id, runId },
      )
      throw error
    }
    this.recordBaseline(dispatchId, taskUpdated && taskRow ? this.getTaskRow(taskRow.id) : taskRow)
    this.recordAutoSettle(dispatchId, autoSettle)
    this.scheduleDispatchTimeout(dispatchId, 0)
    const dispatchView = this.dispatchView(dispatchId)
    this.emitCollab(
      'studio.collab.dispatch',
      {
        runId,
        dispatchId,
        action: 'created',
        state: 'running',
        mode: 'spawn',
        taskId: taskRow?.id ?? null,
        senderSessionId,
        recipientSessionId: sessionId,
        workerSessionId: sessionId,
        fenceEpoch: 0,
      },
      { workspaceId: run.space_id, runId, sessionId },
    )
    this.emitCollab(
      'studio.collab.run',
      { runId, action: 'participant_added', sessionId, role: 'worker' },
      { workspaceId: run.space_id, runId, sessionId },
    )
    if (taskUpdated && updatedTaskView) {
      this.emitCollab(
        'studio.collab.task',
        {
          runId,
          taskId: updatedTaskView.id,
          action: 'updated',
          state: updatedTaskView.state,
          assigneeSessionId: updatedTaskView.assigneeSessionId,
          version: updatedTaskView.version,
          changed: ['state', 'assigneeSessionId'],
          reason: 'dispatch_spawned',
        },
        { workspaceId: run.space_id, runId, sessionId },
      )
    }
    return {
      dispatch: dispatchView,
      session: createdSession,
      ...(taskUpdated && updatedTaskView ? { task: updatedTaskView } : {}),
    }
  }

  private async deliverDispatchPrompt(
    run: any,
    recipientSessionId: string,
    composedPrompt: string,
    dispatchId: string,
    policy: CollabPolicy,
    actor: CollabActor,
    role: string,
  ): Promise<{
    state: 'running' | 'queued' | 'failed'
    attempted: boolean
    messageState?: string
    reason?: string
    sessionState?: string | null
    error?: string
    errorObject?: unknown
    woke?: boolean
  }> {
    const session = this.sessionRow(recipientSessionId)
    if (!session) {
      return { state: 'failed', attempted: false, reason: 'session_missing', messageState: 'failed', error: 'target session missing' }
    }
    let sessionState = String(session.state ?? 'unknown')
    const allowWake = policy.allowWorkerWakeAgents === true && (actor.kind === 'operator' || role === 'coordinator')
    if (TERMINAL_SESSION_STATES.has(sessionState) || sessionState === 'stopping') {
      if (allowWake && WAKEABLE_SESSION_STATES.has(sessionState)) {
        try {
          await this.sessions.action(recipientSessionId, { action: 'restart' })
          const refreshed = this.sessionRow(recipientSessionId)
          sessionState = String(refreshed?.state ?? 'idle')
          if (TERMINAL_SESSION_STATES.has(sessionState)) {
            return { state: 'queued', attempted: true, reason: 'session_offline', sessionState, messageState: 'queued', woke: false }
          }
        } catch (error) {
          return {
            state: 'queued',
            attempted: true,
            reason: 'session_wake_failed',
            sessionState,
            messageState: 'queued',
            error: redactCollabSecrets(errorMessageOf(error)),
            woke: false,
          }
        }
      } else {
        return { state: 'queued', attempted: false, reason: 'session_offline', sessionState, messageState: 'queued' }
      }
    }
    try {
      const result = await this.sessions.sendMessage(recipientSessionId, {
        clientId: `dispatch:${dispatchId}`,
        body: composedPrompt,
        timing: 'auto',
      })
      const messageState: string = result?.state === 'queued' ? 'queued' : result?.state === 'failed' ? 'failed' : 'delivered'
      if (messageState === 'failed') {
        return { state: 'failed', attempted: true, messageState: 'failed', error: 'session_send_failed', sessionState: result?.sessionState ?? sessionState }
      }
      return { state: 'running', attempted: true, messageState, sessionState: result?.sessionState ?? sessionState }
    } catch (error) {
      const code = (error as any)?.code
      const message = errorMessageOf(error)
      if (code === 'AGENT_SESSION_NOT_RUNNING' || /AGENT_SESSION_NOT_RUNNING|not running|not active/i.test(message)) {
        return {
          state: 'queued',
          attempted: true,
          reason: 'session_offline',
          messageState: 'queued',
          error: redactCollabSecrets(message),
          sessionState,
        }
      }
      return {
        state: 'failed',
        attempted: true,
        messageState: 'failed',
        error: redactCollabSecrets(message),
        errorObject: error,
        sessionState,
      }
    }
  }

  async dispatchAction(dispatchId: string, input: any, actorInput?: any): Promise<any> {
    const actor = actorOf(actorInput)
    const dispatch = this.getDispatchRow(dispatchId)
    if (!dispatch) throw notFound('CollabDispatch', dispatchId)
    const run = this.getRunRow(dispatch.run_id)
    const role = this.resolveActorRole(dispatch.run_id, actor)
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const action = input.action
    if (action !== 'stop' && action !== 'abandon' && action !== 'release' && action !== 'keep_open' && action !== 'retry') {
      throw validationError('action 取值不合法。', 'Dispatch action is invalid.', { value: action })
    }
    if (role === 'observer') {
      throw new ApiError(403, 'FORBIDDEN', '只读观察者不能操作派发。', 'Observers cannot operate dispatches.')
    }
    if (role === 'worker') {
      if (action !== 'stop' || actor.sessionId !== dispatch.worker_session_id) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          'Worker 只能请求停止自己的派发。',
          'Workers may only request stopping their own dispatch.',
          { dispatchId, action },
        )
      }
    }
    if (input.fenceEpoch !== undefined) {
      if (typeof input.fenceEpoch !== 'number' || !Number.isInteger(input.fenceEpoch) || input.fenceEpoch < 0) {
        throw validationError('fenceEpoch 必须是非负整数。', 'fenceEpoch must be a non-negative integer.')
      }
      const currentFence = Number(dispatch.fence_epoch ?? 0)
      if (input.fenceEpoch !== currentFence) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          `派发 fence 已变化：期望 ${input.fenceEpoch}，当前 ${currentFence}。`,
          `Dispatch fence changed: expected ${input.fenceEpoch}, actual ${currentFence}.`,
          { dispatchId, expectedFenceEpoch: input.fenceEpoch, fenceEpoch: currentFence },
        )
      }
    }
    const currentFence = Number(dispatch.fence_epoch ?? 0)
    if (action === 'stop') {
      if (!ACTIVE_DISPATCH_STATES.has(dispatch.state)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `派发当前状态为 ${dispatch.state}，不能停止。`,
          `Dispatch is ${dispatch.state}; it cannot be stopped.`,
          { dispatchId, state: dispatch.state },
        )
      }
      const now = nowIso()
      const result = this.db
        .prepare(
          `UPDATE studio_collab_dispatches
           SET fence_epoch = fence_epoch + 1, state = 'canceled', settled_at = ?, error_json = ?
           WHERE id = ? AND state IN ('queued','starting','running') AND fence_epoch = ?`,
        )
        .run(now, JSON.stringify({ reason: 'stopped' }), dispatchId, currentFence)
      if (Number(result.changes) === 0) {
        throw new ApiError(409, 'VERSION_CONFLICT', '派发状态已变化，停止失败。', 'Dispatch state changed; stop failed.', { dispatchId })
      }
      this.clearDispatchRuntime(dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId: dispatch.run_id,
          dispatchId,
          action: 'stopped',
          state: 'canceled',
          mode: dispatch.mode,
          taskId: dispatch.task_id ?? null,
          workerSessionId: dispatch.worker_session_id ?? null,
          fenceEpoch: currentFence + 1,
          reason: 'stopped',
        },
        { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
      )
      let session: any = null
      let sessionError: string | undefined
      if (dispatch.worker_session_id) {
        try {
          const res = await this.sessions.action(String(dispatch.worker_session_id), { action: 'stop' })
          session = res?.session ?? res ?? null
        } catch (error) {
          sessionError = redactCollabSecrets(errorMessageOf(error))
        }
      }
      return {
        dispatch: this.dispatchView(dispatchId),
        ...(session ? { session } : {}),
        ...(sessionError ? { sessionError } : {}),
      }
    }
    if (action === 'abandon') {
      if (!ACTIVE_DISPATCH_STATES.has(dispatch.state)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `派发当前状态为 ${dispatch.state}，不能放弃。`,
          `Dispatch is ${dispatch.state}; it cannot be abandoned.`,
          { dispatchId, state: dispatch.state },
        )
      }
      const now = nowIso()
      const result = this.db
        .prepare(
          `UPDATE studio_collab_dispatches
           SET fence_epoch = fence_epoch + 1, state = 'abandoned', settled_at = ?, error_json = ?
           WHERE id = ? AND state IN ('queued','starting','running') AND fence_epoch = ?`,
        )
        .run(now, JSON.stringify({ reason: 'abandoned' }), dispatchId, currentFence)
      if (Number(result.changes) === 0) {
        throw new ApiError(409, 'VERSION_CONFLICT', '派发状态已变化，放弃失败。', 'Dispatch state changed; abandon failed.', { dispatchId })
      }
      this.clearDispatchRuntime(dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId: dispatch.run_id,
          dispatchId,
          action: 'abandoned',
          state: 'abandoned',
          mode: dispatch.mode,
          taskId: dispatch.task_id ?? null,
          workerSessionId: dispatch.worker_session_id ?? null,
          fenceEpoch: currentFence + 1,
          reason: 'abandoned',
        },
        { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
      )
      return { dispatch: this.dispatchView(dispatchId) }
    }
    if (action === 'keep_open') {
      this.db.prepare('UPDATE studio_collab_dispatches SET keep_open = 1 WHERE id = ?').run(dispatchId)
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId: dispatch.run_id,
          dispatchId,
          action: 'keep_open',
          state: dispatch.state,
          mode: dispatch.mode,
          taskId: dispatch.task_id ?? null,
          workerSessionId: dispatch.worker_session_id ?? null,
          keepOpen: true,
        },
        { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
      )
      return { dispatch: this.dispatchView(dispatchId) }
    }
    if (action === 'release') {
      if (ACTIVE_DISPATCH_STATES.has(dispatch.state)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '派发仍处于活动状态，结算或停止后才能释放。',
          'The dispatch is still active; settle or stop it before releasing.',
          { dispatchId, state: dispatch.state },
        )
      }
      const workerSessionId = dispatch.worker_session_id ? String(dispatch.worker_session_id) : null
      if (!workerSessionId) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '派发没有关联的 Worker 会话，无法释放。',
          'The dispatch has no worker session to release.',
          { dispatchId },
        )
      }
      const now = nowIso()
      const result = dispatch.result_message_id && this.getMessageRow(run.id, dispatch.result_message_id)
      const summary = result?.body ?? this.latestWorkerSummary(dispatch)
      try {
        this.db
          .prepare(
            `INSERT INTO studio_agent_session_events(session_id, kind, role, payload_json, created_at)
             VALUES (?, 'status', 'system', ?, ?)`,
          )
          .run(
            workerSessionId,
            JSON.stringify({
              source: 'collab.release',
              runId: run.id,
              dispatchId,
              taskId: dispatch.task_id ?? null,
              summary: truncateHard(redactCollabSecrets(summary), 1024),
            }),
            now,
          )
      } catch {
        // archiving the summary must not block release
      }
      this.db.prepare('UPDATE studio_collab_dispatches SET keep_open = 0 WHERE id = ?').run(dispatchId)
      let session: any = null
      let sessionError: string | undefined
      try {
        const res = await this.sessions.action(workerSessionId, { action: 'close' })
        session = res?.session ?? res ?? null
      } catch (error) {
        sessionError = redactCollabSecrets(errorMessageOf(error))
      }
      const participant = this.participantRow(run.id, workerSessionId)
      let participantReleased = false
      if (participant && !participant.left_at && participant.role === 'worker') {
        this.db
          .prepare('UPDATE studio_collab_participants SET left_at = ? WHERE run_id = ? AND session_id = ?')
          .run(now, run.id, workerSessionId)
        participantReleased = true
        this.emitCollab(
          'studio.collab.run',
          { runId: run.id, action: 'participant_removed', sessionId: workerSessionId, role: 'worker', reason: 'dispatch_released' },
          { workspaceId: run.space_id, runId: run.id, sessionId: workerSessionId },
        )
      }
      this.emitCollab(
        'studio.collab.dispatch',
        {
          runId: dispatch.run_id,
          dispatchId,
          action: 'released',
          state: dispatch.state,
          mode: dispatch.mode,
          taskId: dispatch.task_id ?? null,
          workerSessionId,
          released: true,
        },
        { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: workerSessionId },
      )
      return {
        dispatch: this.dispatchView(dispatchId),
        released: true,
        participantReleased,
        ...(session ? { session } : {}),
        ...(sessionError ? { sessionError } : {}),
      }
    }

    // action === 'retry'
    if (dispatch.state !== 'failed' && dispatch.state !== 'abandoned' && dispatch.state !== 'canceled') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `派发当前状态为 ${dispatch.state}，只有失败/放弃/取消的派发可以重试。`,
        `Dispatch is ${dispatch.state}; only failed, abandoned or canceled dispatches can be retried.`,
        { dispatchId, state: dispatch.state },
      )
    }
    const sourceSessionId = dispatch.worker_session_id ?? dispatch.recipient_session_id
    const sourceSession = sourceSessionId ? this.sessionRow(String(sourceSessionId)) : null
    if (!sourceSession) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '原派发没有可复用的 Worker 会话配置，无法重试。',
        'The original dispatch has no reusable worker session configuration to retry.',
        { dispatchId },
      )
    }
    const taskRow = dispatch.task_id ? this.getTaskRow(dispatch.task_id) : null
    const projectId = sourceSession.project_id ?? this.resolveDefaultProjectId(run.space_id)
    const spawnTitle = sourceSession.title || taskRow?.title || `Worker: ${run.title}`
    const retryInput: Record<string, unknown> = {
      mode: 'spawn',
      spawn: {
        agentId: sourceSession.agent_id,
        mode: sourceSession.mode === 'terminal' ? 'terminal' : 'chat',
        worktreeMode: 'dedicated',
        title: spawnTitle,
        ...(sourceSession.model ? { model: sourceSession.model } : {}),
        ...(sourceSession.effort ? { effort: sourceSession.effort } : {}),
        ...(sourceSession.profile_id ? { profileId: sourceSession.profile_id } : {}),
        ...(projectId ? { projectId } : {}),
      },
      prompt: dispatch.prompt ?? '',
      autoSettle: this.autoSettleForDispatch(dispatchId),
    }
    if (dispatch.task_id) retryInput.taskId = dispatch.task_id
    const retried = await this.createDispatch(dispatch.run_id, retryInput, actor)
    let retriedTask: any = null
    const newWorkerId = retried.dispatch?.workerSessionId ? String(retried.dispatch.workerSessionId) : null
    if (dispatch.task_id && newWorkerId) {
      const task = this.getTaskRow(dispatch.task_id)
      if (task && (task.assignee_session_id !== newWorkerId || task.state === 'todo')) {
        const nextState = task.state === 'done' || task.state === 'canceled' ? task.state : 'in_progress'
        this.db
          .prepare(
            `UPDATE studio_collab_tasks
             SET assignee_session_id = ?, state = ?, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(newWorkerId, nextState, nowIso(), task.id)
        const updatedTask = this.getTaskRow(task.id)
        retriedTask = mapTaskRow(updatedTask)
        this.emitCollab(
          'studio.collab.task',
          {
            runId: dispatch.run_id,
            taskId: task.id,
            action: 'updated',
            state: updatedTask.state,
            assigneeSessionId: newWorkerId,
            version: Number(updatedTask.version ?? 1),
            changed: ['assigneeSessionId', 'state'],
            reason: 'dispatch_retry',
          },
          { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: newWorkerId },
        )
      }
    }
    this.emitCollab(
      'studio.collab.dispatch',
      {
        runId: dispatch.run_id,
        dispatchId,
        action: 'retried',
        state: dispatch.state,
        retiredTo: retried.dispatch.id,
        newDispatchId: retried.dispatch.id,
        taskId: dispatch.task_id ?? null,
      },
      { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
    )
    return {
      dispatch: retried.dispatch,
      ...(retried.session ? { session: retried.session } : {}),
      ...(retriedTask ? { task: retriedTask } : {}),
      retriedFrom: dispatchId,
      previousDispatch: this.dispatchView(dispatchId),
    }
  }

  private getWorkerItem(runId: string, sessionId: string): any | null {
    const row = this.db
      .prepare(
        `SELECT p.run_id, p.session_id, p.role AS participant_role, p.joined_at, p.left_at,
                r.space_id AS run_space_id, r.title AS run_title, r.state AS run_state, r.updated_at AS run_updated_at,
                s.agent_id, s.title AS session_title, s.state AS session_state, s.mode, s.model, s.worktree_path,
                s.pid, s.project_id, s.last_activity_at, s.updated_at AS session_updated_at
         FROM studio_collab_participants p
         JOIN studio_collab_runs r ON r.id = p.run_id
         LEFT JOIN studio_agent_sessions s ON s.id = p.session_id
         WHERE p.run_id = ? AND p.session_id = ?`,
      )
      .get(runId, sessionId) as any
    if (!row) return null
    const dispatchRows = this.db
      .prepare('SELECT * FROM studio_collab_dispatches WHERE run_id = ? AND (worker_session_id = ? OR recipient_session_id = ?) ORDER BY created_at DESC, rowid DESC')
      .all(runId, sessionId, sessionId) as any[]
    const dispatchViews = dispatchRows.map(mapDispatchRow)
    const activeViews = dispatchViews.filter((view) => ACTIVE_DISPATCH_STATES.has(view.state))
    const latestDispatch = dispatchViews[0] ?? null
    const currentDispatch = activeViews[0] ?? null
    const activeDispatchCount = activeViews.length
    return {
      sessionId: row.session_id,
      runId: row.run_id,
      runTitle: row.run_title ?? null,
      spaceId: row.run_space_id ?? null,
      role: row.participant_role,
      agentId: row.agent_id ?? null,
      title: row.session_title ?? '',
      state: row.session_state ?? 'unknown',
      mode: row.mode ?? null,
      model: row.model ?? null,
      worktreePath: row.worktree_path ?? null,
      pid: row.pid === undefined || row.pid === null ? null : Number(row.pid),
      joinedAt: row.joined_at,
      leftAt: row.left_at ?? null,
      lastActivityAt: row.last_activity_at ?? null,
      updatedAt: row.session_updated_at ?? row.joined_at,
      currentDispatch,
      latestDispatch,
      resource: {
        worktreePath: row.worktree_path ?? null,
        pid: row.pid === undefined || row.pid === null ? null : Number(row.pid),
        projectId: row.project_id ?? null,
        activeDispatchCount,
      },
    }
  }

  listWorkers(query: any = {}): { items: any[]; nextCursor: null } {
    const q = isPlainObject(query) ? query : {}
    const clauses: string[] = []
    const params: Array<string | number> = []
    const includeLeft = parseBoolean(q.includeLeft)
    if (!includeLeft) clauses.push('p.left_at IS NULL')
    if (typeof q.runId === 'string' && q.runId) {
      clauses.push('p.run_id = ?')
      params.push(q.runId)
    }
    if (typeof q.spaceId === 'string' && q.spaceId) {
      clauses.push('r.space_id = ?')
      params.push(q.spaceId)
    }
    if (typeof q.sessionId === 'string' && q.sessionId) {
      clauses.push('p.session_id = ?')
      params.push(q.sessionId)
    }
    if (typeof q.role === 'string' && q.role) {
      clauses.push('p.role = ?')
      params.push(q.role)
    } else {
      clauses.push(
        `(p.role = 'worker' OR EXISTS (SELECT 1 FROM studio_collab_dispatches d WHERE d.run_id = p.run_id AND d.worker_session_id = p.session_id))`,
      )
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT p.run_id, p.session_id
         FROM studio_collab_participants p
         JOIN studio_collab_runs r ON r.id = p.run_id
         ${where}
         ORDER BY r.updated_at DESC, p.joined_at ASC, p.session_id ASC`,
      )
      .all(...params) as any[]
    const items: any[] = []
    for (const row of rows) {
      const item = this.getWorkerItem(String(row.run_id), String(row.session_id))
      if (item) items.push(item)
    }
    return { items, nextCursor: null }
  }

  getWorker(sessionId: string, query: any = {}): { worker: any } {
    const q = isPlainObject(query) ? query : {}
    let participant: any
    if (typeof q.runId === 'string' && q.runId) {
      participant = this.participantRow(q.runId, sessionId)
    } else {
      participant = this.db
        .prepare('SELECT * FROM studio_collab_participants WHERE session_id = ? ORDER BY joined_at DESC, run_id ASC LIMIT 1')
        .get(sessionId) as any
    }
    if (!participant) throw notFound('Worker', sessionId)
    const item = this.getWorkerItem(participant.run_id, sessionId)
    if (!item) throw notFound('Worker', sessionId)
    return { worker: item }
  }

  readWorker(sessionId: string, query: any = {}, actorInput?: any): any {
    const q = isPlainObject(query) ? query : {}
    const session = this.sessionRow(sessionId)
    if (!session) throw notFound('AgentSession', sessionId)
    const targetRunId = typeof q.runId === 'string' && q.runId ? q.runId : undefined
    const participations = this.db
      .prepare(
        `SELECT p.*, r.space_id, r.title
         FROM studio_collab_participants p
         JOIN studio_collab_runs r ON r.id = p.run_id
         WHERE p.session_id = ?`,
      )
      .all(sessionId) as any[]
    const relevant = targetRunId ? participations.filter((row) => row.run_id === targetRunId) : participations
    if (relevant.length === 0) throw notFound('Worker', sessionId)
    const actor = actorOf(actorInput)
    if (actor.kind === 'session') {
      if (actor.sessionId === sessionId) {
        const active = relevant.find((row) => !row.left_at)
        if (!active) {
          throw new ApiError(
            403,
            'FORBIDDEN',
            '该会话已不是活跃参与者，不能读取 Worker 输出。',
            'The session is no longer an active participant and cannot read worker output.',
            { sessionId },
          )
        }
      } else {
        const actorRuns = this.db
          .prepare(
            `SELECT run_id FROM studio_collab_participants
             WHERE session_id = ? AND role = 'coordinator' AND left_at IS NULL`,
          )
          .all(actor.sessionId!) as any[]
        const actorRunIds = new Set(actorRuns.map((row) => String(row.run_id)))
        const allowed = relevant.some((row) => actorRunIds.has(String(row.run_id)))
        if (!allowed) {
          throw new ApiError(
            403,
            'FORBIDDEN',
            '只有操作员、本 Run 的 Coordinator 或 Worker 自身可以读取其输出。',
            'Only operators, the run coordinator, or the worker itself may read its output.',
            { sessionId, actorSessionId: actor.sessionId },
          )
        }
      }
    }
    const after = q.after === undefined || q.after === null || q.after === '' ? 0 : parseNonNegativeCursor(q.after)
    const limit = parseLimit(q.limit, 50, 200)
    const rows = this.db
      .prepare(
        `SELECT id, kind, role, payload_json, created_at
         FROM studio_agent_session_events
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(sessionId, after, limit + 1) as any[]
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const items = page.map((row) => ({
      seq: Number(row.id),
      kind: row.kind,
      role: row.role,
      summary: summarizePayload(row.payload_json),
      createdAt: row.created_at,
    }))
    const nextAfter = items.length > 0 ? items[items.length - 1]!.seq : after
    return { sessionId, items, nextAfter, hasMore }
  }

  // ---------------------------------------------------------------------------
  // Gates
  // ---------------------------------------------------------------------------

  listGates(runId: string, query: any = {}): { items: any[]; nextCursor: null } {
    const q = isPlainObject(query) ? query : {}
    this.getRunRow(runId)
    const clauses = ['run_id = ?']
    const params: string[] = [runId]
    if (typeof q.state === 'string' && q.state) {
      if (!GATE_STATES.has(q.state)) {
        throw validationError('state 过滤条件不合法。', 'Gate state filter is invalid.', { value: q.state })
      }
      clauses.push('state = ?')
      params.push(q.state)
    }
    const rows = this.db
      .prepare(`SELECT * FROM studio_collab_gates WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC`)
      .all(...params) as any[]
    return { items: rows.map(mapGateRow), nextCursor: null }
  }

  getGate(gateId: string): { gate: any } {
    const row = this.getGateRow(gateId)
    if (!row) throw notFound('CollabGate', gateId)
    return { gate: mapGateRow(row) }
  }

  private validateGateOptions(raw: unknown): unknown[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) {
      throw validationError('options 必须是数组。', 'options must be an array.')
    }
    if (raw.length > 50) {
      throw validationError('options 最多 50 项。', 'options may contain at most 50 entries.')
    }
    const options: unknown[] = []
    for (const entry of raw) {
      if (typeof entry === 'string') {
        if (entry.length > 500) {
          throw validationError('options 字符串项最多 500 字符。', 'Each string option must be at most 500 characters.')
        }
        options.push(entry)
      } else if (typeof entry === 'number' || typeof entry === 'boolean') {
        options.push(entry)
      } else if (isPlainObject(entry)) {
        let serialized = ''
        try {
          serialized = JSON.stringify(entry)
        } catch {
          throw validationError('options 对象项必须可序列化。', 'Object options must be JSON serializable.')
        }
        if (serialized.length > 2000) {
          throw validationError('options 对象项过大。', 'Object option is too large.')
        }
        options.push(entry)
      } else {
        throw validationError('options 项类型不合法。', 'Option entry type is invalid.')
      }
    }
    return options
  }

  createGate(runId: string, input: any, actorInput?: any): { gate: any } {
    const actor = actorOf(actorInput)
    const run = this.getRunRow(runId)
    const role = this.resolveActorRole(runId, actor)
    if (role === 'observer') {
      throw new ApiError(403, 'FORBIDDEN', '只读观察者不能创建决策门。', 'Observers cannot create gates.')
    }
    if (run.state === 'completed' || run.state === 'canceled') {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', 'Run 已关闭，不能创建决策门。', 'The run is closed; gates cannot be created.')
    }
    this.assertAgentRunWritable(run, role)
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const allowedKeys = new Set(['title', 'description', 'taskId', 'options'])
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw validationError(`未知字段 ${key}。`, `Unknown field ${key}.`, { field: key })
      }
    }
    const title = requireNonEmptyTrimmed(input.title, 'title', 240)
    const description = optionalString(input.description ?? '', 'description', 10000)
    let taskId: string | null = null
    if (input.taskId !== undefined && input.taskId !== null && input.taskId !== '') {
      taskId = requireNonEmptyTrimmed(input.taskId, 'taskId', 200)
      const taskRow = this.getTaskRow(taskId)
      if (!taskRow || taskRow.run_id !== runId) {
        throw validationError('taskId 不在该 Run 中。', 'taskId does not belong to this run.', { taskId })
      }
    }
    const options = this.validateGateOptions(input.options)
    const gateId = makeId('GATE')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_collab_gates(id, run_id, task_id, title, description, state, requested_by_session_id, options_json, resolution_json, created_at, resolved_at, resolved_by)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, NULL, ?, NULL, NULL)`,
      )
      .run(gateId, runId, taskId, title, description, actor.kind === 'session' ? actor.sessionId! : null, JSON.stringify(options), now)
    const row = this.getGateRow(gateId)
    this.emitCollab(
      'studio.collab.gate',
      {
        runId,
        gateId,
        action: 'created',
        state: 'open',
        taskId,
        title: truncateHard(title, 120),
        requestedBySessionId: actor.kind === 'session' ? actor.sessionId : null,
      },
      { workspaceId: run.space_id, runId, sessionId: actor.sessionId ?? null },
    )
    return { gate: mapGateRow(row) }
  }

  resolveGate(gateId: string, input: any, actorInput?: any): { gate: any } {
    const actor = actorOf(actorInput)
    const gate = this.getGateRow(gateId)
    if (!gate) throw notFound('CollabGate', gateId)
    const run = this.getRunRow(gate.run_id)
    const role = this.resolveActorRole(gate.run_id, actor)
    const policy = parseDbPolicy(run.policy_json)
    if (role !== 'operator') {
      const hasScope = Array.isArray(actor.scopes) && actor.scopes.includes('gate:resolve')
      const coordinatorAllowed = role === 'coordinator' && policy.allowCoordinatorResolveGates === true
      if (role === 'observer' || (!hasScope && !coordinatorAllowed)) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          '只有操作员、被授权的 Coordinator 或具备 gate:resolve 权限的会话可以解决决策门。',
          'Only operators, authorized coordinators, or sessions with the gate:resolve scope may resolve gates.',
          { gateId, role, actorSessionId: actor.sessionId ?? null },
        )
      }
    }
    if (!isPlainObject(input)) throw validationError('请求体必须是对象。', 'Request body must be an object.')
    const resolution = requireNonEmptyTrimmed(input.resolution, 'resolution', 4000)
    const note = input.note === undefined || input.note === null ? '' : optionalString(input.note, 'note', 4000)
    if (gate.state !== 'open') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `决策门当前状态为 ${gate.state}，不能重复解决。`,
        `Gate is ${gate.state}; it cannot be resolved again.`,
        { gateId, state: gate.state },
      )
    }
    const now = nowIso()
    const by = actorLabel(actor)
    const resolutionPayload = { resolution, note, by, at: now }
    const result = this.db
      .prepare(
        `UPDATE studio_collab_gates
         SET state = 'resolved', resolution_json = ?, resolved_at = ?, resolved_by = ?
         WHERE id = ? AND state = 'open'`,
      )
      .run(JSON.stringify(resolutionPayload), now, by, gateId)
    if (Number(result.changes) === 0) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '决策门状态已变化，解决失败。', 'Gate state changed; resolve failed.', { gateId })
    }
    const row = this.getGateRow(gateId)
    this.emitCollab(
      'studio.collab.gate',
      {
        runId: gate.run_id,
        gateId,
        action: 'resolved',
        state: 'resolved',
        taskId: gate.task_id ?? null,
        by,
        resolution: truncateHard(redactCollabSecrets(resolution), 200),
      },
      { workspaceId: run.space_id, runId: gate.run_id, sessionId: actor.sessionId ?? null },
    )
    return { gate: mapGateRow(row) }
  }

  // ---------------------------------------------------------------------------
  // Settlement / worker state observation
  // ---------------------------------------------------------------------------

  // Session output has no task ID. An overlapping dispatch in any run makes
  // that output ambiguous even after one of the worker's tasks has settled.
  private sharesWorker(dispatch: any): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM studio_collab_dispatches
      WHERE worker_session_id = ? AND id <> ? AND (settled_at IS NULL OR settled_at >= ?)
        AND created_at <= ? LIMIT 1`)
      .get(dispatch.worker_session_id, dispatch.id, dispatch.created_at, dispatch.settled_at ?? nowIso()))
  }

  private hasWorkerActivity(dispatch: any): boolean {
    if (this.sharesWorker(dispatch)) return false
    const since = String(dispatch.created_at ?? '')
    if (dispatch.task_id) {
      const task = this.getTaskRow(dispatch.task_id)
      if (task) {
        const baseline = this.dispatchBaselines.get(dispatch.id)
        if (baseline) {
          if (Number(task.version ?? 1) !== baseline.taskVersion) return true
          if (String(task.updated_at ?? '') !== baseline.taskUpdatedAt) return true
        } else if (String(task.updated_at ?? '') > since) {
          return true
        }
      }
    }
    if (dispatch.worker_session_id) {
      const outMessage = this.db
        .prepare(
          `SELECT 1 AS ok FROM studio_agent_messages
           WHERE session_id = ? AND direction = 'out' AND created_at >= ? LIMIT 1`,
        )
        .get(dispatch.worker_session_id, since) as any
      if (outMessage?.ok) return true
      const assistantEvent = this.db
        .prepare(
          `SELECT 1 AS ok FROM studio_agent_session_events
           WHERE session_id = ? AND role IN ('assistant','agent') AND created_at >= ? LIMIT 1`,
        )
        .get(dispatch.worker_session_id, since) as any
      if (assistantEvent?.ok) return true
      const collabMessage = this.db
        .prepare(
          `SELECT 1 AS ok FROM studio_collab_messages
           WHERE run_id = ? AND from_session_id = ? AND task_id IS ? AND created_at >= ? LIMIT 1`,
        )
        .get(dispatch.run_id, dispatch.worker_session_id, dispatch.task_id, since) as any
      if (collabMessage?.ok) return true
    }
    return false
  }

  private handleSessionStateChange(event: SessionStateChangeEvent): void {
    if (this.closed) return
    const sessionId = String(event?.sessionId ?? '')
    if (!sessionId) return
    try {
      const activeDispatches = this.db
        .prepare(
          `SELECT * FROM studio_collab_dispatches
           WHERE worker_session_id = ? AND state IN ('queued','starting','running')
           ${event.runId ? 'AND run_id = ?' : ''}
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(...(event.runId ? [sessionId, event.runId] : [sessionId])) as any[]
      if (activeDispatches.length === 0) return
      const state = String(event.state ?? '')
      for (const dispatch of activeDispatches) {
        const fenceEpoch = Number(dispatch.fence_epoch ?? 0)
        if (state === 'idle') {
          const auto = this.autoSettleForDispatch(String(dispatch.id))
          if (auto && this.hasWorkerActivity(dispatch)) {
            void this.settleDispatch(String(dispatch.id), { reason: 'idle', fenceEpoch }).catch(() => {})
          }
          continue
        }
        if (state === 'failed' || state === 'exited' || state === 'stopped') {
          const now = nowIso()
          const result = this.db
            .prepare(
              `UPDATE studio_collab_dispatches
               SET state = 'failed', settled_at = ?, error_json = ?
               WHERE id = ? AND state IN ('queued','starting','running') AND fence_epoch = ?`,
            )
            .run(now, JSON.stringify({ reason: `session_${state}`, sessionState: state }), dispatch.id, fenceEpoch)
          if (Number(result.changes) > 0) {
            this.clearDispatchRuntime(String(dispatch.id))
            const run = this.db.prepare('SELECT * FROM studio_collab_runs WHERE id = ?').get(dispatch.run_id) as any
            this.emitCollab(
              'studio.collab.dispatch',
              {
                runId: dispatch.run_id,
                dispatchId: dispatch.id,
                action: 'failed',
                state: 'failed',
                mode: dispatch.mode,
                taskId: dispatch.task_id ?? null,
                workerSessionId: sessionId,
                fenceEpoch,
                reason: `session_${state}`,
              },
              { workspaceId: run?.space_id ?? null, runId: dispatch.run_id, sessionId },
            )
          }
          continue
        }
        if (state === 'unknown') {
          const now = nowIso()
          const result = this.db
            .prepare(
              `UPDATE studio_collab_dispatches
               SET state = 'abandoned', settled_at = ?, error_json = ?
               WHERE id = ? AND state IN ('queued','starting','running') AND fence_epoch = ?`,
            )
            .run(now, JSON.stringify({ reason: 'session_unknown', sessionState: 'unknown' }), dispatch.id, fenceEpoch)
          if (Number(result.changes) > 0) {
            this.clearDispatchRuntime(String(dispatch.id))
            const run = this.db.prepare('SELECT * FROM studio_collab_runs WHERE id = ?').get(dispatch.run_id) as any
            this.emitCollab(
              'studio.collab.dispatch',
              {
                runId: dispatch.run_id,
                dispatchId: dispatch.id,
                action: 'abandoned',
                state: 'abandoned',
                mode: dispatch.mode,
                taskId: dispatch.task_id ?? null,
                workerSessionId: sessionId,
                fenceEpoch,
                reason: 'session_unknown',
              },
              { workspaceId: run?.space_id ?? null, runId: dispatch.run_id, sessionId },
            )
          }
          continue
        }
        if (state === 'running' || state === 'starting') {
          if (dispatch.state === 'queued' || dispatch.state === 'starting') {
            const now = nowIso()
            const result = this.db
              .prepare(
                `UPDATE studio_collab_dispatches
                 SET state = 'running', delivered_at = COALESCE(delivered_at, ?), error_json = NULL
                 WHERE id = ? AND state IN ('queued','starting') AND fence_epoch = ?`,
              )
              .run(now, dispatch.id, fenceEpoch)
            if (Number(result.changes) > 0) {
              const run = this.db.prepare('SELECT * FROM studio_collab_runs WHERE id = ?').get(dispatch.run_id) as any
              this.emitCollab(
                'studio.collab.dispatch',
                {
                  runId: dispatch.run_id,
                  dispatchId: dispatch.id,
                  action: 'updated',
                  state: 'running',
                  mode: dispatch.mode,
                  taskId: dispatch.task_id ?? null,
                  workerSessionId: sessionId,
                  fenceEpoch,
                },
                { workspaceId: run?.space_id ?? null, runId: dispatch.run_id, sessionId },
              )
            }
          }
        }
      }
    } catch {
      // state listener must never throw into the session runtime
    }
  }

  private latestWorkerSummary(dispatch: any): string {
    const sessionId = dispatch.worker_session_id
    if (!sessionId || this.sharesWorker(dispatch)) return ''
    const since = dispatch.created_at
    const until = dispatch.settled_at ?? nowIso()
    const outRow = this.db
      .prepare(
        `SELECT body FROM studio_agent_messages
         WHERE session_id = ? AND direction = 'out' AND created_at BETWEEN ? AND ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId, since, until) as any
    if (outRow?.body) return String(outRow.body)
    const eventRow = this.db
      .prepare(
        `SELECT payload_json FROM studio_agent_session_events
         WHERE session_id = ? AND role IN ('assistant','agent') AND created_at BETWEEN ? AND ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId, since, until) as any
    if (eventRow?.payload_json) {
      const parsed = parseJson<unknown>(eventRow.payload_json, null)
      if (isPlainObject(parsed)) {
        for (const key of ['text', 'message', 'summary', 'content', 'output', 'body', 'result']) {
          const candidate = parsed[key]
          if (typeof candidate === 'string' && candidate.trim()) return candidate
        }
        return JSON.stringify(parsed)
      }
      if (typeof parsed === 'string') return parsed
    }
    const task = dispatch.task_id ? this.getTaskRow(dispatch.task_id) : null
    return task ? `Task ${task.id} (${task.state}): ${task.title}` : ''
  }

  private updateMessageState(messageId: string, state: string): void {
    this.db.prepare('UPDATE studio_collab_messages SET state = ? WHERE id = ?').run(state, messageId)
  }

  async settleDispatch(
    dispatchId: string,
    options: { reason?: string; summary?: string; resultMessageId?: string; fenceEpoch?: number } = {},
  ): Promise<any> {
    const dispatch = this.getDispatchRow(dispatchId)
    if (!dispatch) return null
    if (!ACTIVE_DISPATCH_STATES.has(dispatch.state)) return null
    const currentFence = Number(dispatch.fence_epoch ?? 0)
    if (options.fenceEpoch !== undefined && options.fenceEpoch !== currentFence) return null
    const run = this.getRunRow(dispatch.run_id)
    const reason = options.reason ?? 'manual'
    const now = nowIso()
    const claim = this.db
      .prepare(
        `UPDATE studio_collab_dispatches
         SET state = 'settled', settled_at = ?, error_json = NULL
         WHERE id = ? AND state IN ('queued','starting','running') AND fence_epoch = ?`,
      )
      .run(now, dispatchId, currentFence)
    if (Number(claim.changes) === 0) return null
    this.clearDispatchRuntime(dispatchId)

    const taskRow = dispatch.task_id ? this.getTaskRow(dispatch.task_id) : null
    let summary = ''
    if (typeof options.summary === 'string' && options.summary.trim()) {
      summary = options.summary
    } else {
      summary = this.latestWorkerSummary(dispatch)
      if (!summary) {
        const taskBits = taskRow ? `Task ${taskRow.id} state=${taskRow.state}: ${taskRow.title}` : 'No task linked.'
        summary = `Dispatch ${dispatchId} settled (${reason}). ${taskBits}`
      }
    }
    const taskState = taskRow ? `${taskRow.state} (${taskRow.id}: ${taskRow.title})` : 'none'
    const resultBody = truncateHard(
      redactCollabSecrets(
        `Dispatch ${dispatchId} settled (${reason}).\nTask: ${taskState}\nWorker session: ${dispatch.worker_session_id ?? 'none'}\nResult:\n${summary}`,
      ),
      SETTLE_SUMMARY_MAX_CHARS,
    )
    const coordinatorId = run.coordinator_session_id ? String(run.coordinator_session_id) : null
    const resultMessageId = makeId('CMSG')
    this.db
      .prepare(
        `INSERT INTO studio_collab_messages(id, run_id, from_kind, from_session_id, to_kind, to_session_id, kind, body, refs_json, task_id, reply_to_message_id, client_request_id, state, hops, created_at, read_at, replied_at)
         VALUES (?, ?, 'system', NULL, 'coordinator', ?, 'result', ?, '[]', ?, ?, NULL, ?, 0, ?, NULL, NULL)`,
      )
      .run(
        resultMessageId,
        dispatch.run_id,
        coordinatorId,
        resultBody,
        dispatch.task_id ?? null,
        options.resultMessageId ?? null,
        coordinatorId ? 'queued' : 'queued',
        now,
      )
    this.db
      .prepare('UPDATE studio_collab_dispatches SET result_message_id = ? WHERE id = ?')
      .run(resultMessageId, dispatchId)
    this.emitCollab(
      'studio.collab.message',
      {
        runId: dispatch.run_id,
        messageId: resultMessageId,
        action: 'created',
        fromKind: 'system',
        fromSessionId: null,
        toKind: 'coordinator',
        toSessionId: coordinatorId,
        kind: 'result',
        state: 'queued',
        taskId: dispatch.task_id ?? null,
        summary: truncateHard(redactCollabSecrets(resultBody), 200),
      },
      { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
    )
    const dispatchView = this.dispatchView(dispatchId)
    this.emitCollab(
      'studio.collab.dispatch',
      {
        runId: dispatch.run_id,
        dispatchId,
        action: 'settled',
        state: 'settled',
        mode: dispatch.mode,
        taskId: dispatch.task_id ?? null,
        workerSessionId: dispatch.worker_session_id ?? null,
        fenceEpoch: currentFence,
        reason,
        resultMessageId,
      },
      { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: dispatch.worker_session_id ?? null },
    )

    // Deliver the system result message to the coordinator when one is bound.
    if (coordinatorId) {
      const formatted = this.formatMessageBody(
        resultMessageId,
        run,
        'system',
        'result',
        resultBody,
        dispatch.task_id ?? null,
        options.resultMessageId ?? null,
      )
      const outcome = await this.deliverToSession(run, coordinatorId, formatted, `collab:${resultMessageId}`, 'auto', false)
      const finalState = outcome.state === 'failed' ? 'failed' : outcome.state
      this.updateMessageState(resultMessageId, finalState)
      this.emitCollab(
        'studio.collab.message',
        { runId: dispatch.run_id, messageId: resultMessageId, action: 'delivery', state: finalState, toSessionId: coordinatorId },
        { workspaceId: run.space_id, runId: dispatch.run_id, sessionId: coordinatorId },
      )
      return { dispatch: this.dispatchView(dispatchId), delivery: outcome }
    }
    return { dispatch: dispatchView }
  }

  // ---------------------------------------------------------------------------
  // Inbox / long polling
  // ---------------------------------------------------------------------------

  private buildInbox(
    sessionId: string,
    query: any = {},
  ): { snapshot: any; signature: string; runId: string; runRow: any; participant: any } {
    const q = isPlainObject(query) ? query : {}
    const { runRow, participant } = this.resolveInboxContext(sessionId, q)
    const role = participant.role as CollabRole
    const afterProvided = q.after !== undefined && q.after !== null && q.after !== ''
    const after = afterProvided ? parseNonNegativeCursor(q.after) : 0
    const unreadOnly = parseBoolean(q.unread) || parseBoolean(q.unreadOnly)
    const limit = parseLimit(q.limit, 100, 200)
    const isCoordinator = runRow.coordinator_session_id === sessionId

    const msgClauses = [
      'm.run_id = ?',
      `(
        (m.to_kind = 'session' AND m.to_session_id = ?)
        OR (m.to_kind = 'coordinator' AND (m.to_session_id = ? OR (? = 1 AND m.to_session_id IS NULL)))
        OR (m.to_kind = 'broadcast' AND (m.from_session_id IS NULL OR m.from_session_id != ?))
      )`,
    ]
    const msgParams: Array<string | number> = [runRow.id, sessionId, sessionId, isCoordinator ? 1 : 0, sessionId]
    if (after > 0) {
      msgClauses.push('m.rowid > ?')
      msgParams.push(after)
    }
    if (unreadOnly) {
      msgClauses.push("m.state IN ('delivered','queued')")
    }
    const msgRowsDesc = this.db
      .prepare(
        `SELECT m.*, m.rowid AS __rowid FROM studio_collab_messages m
         WHERE ${msgClauses.join(' AND ')}
         ORDER BY m.rowid DESC LIMIT ?`,
      )
      .all(...msgParams, limit + 1) as any[]
    const hasMore = msgRowsDesc.length > limit
    const msgPage = msgRowsDesc.slice(0, limit).reverse()
    const messages = msgPage.map(mapMessageRow)
    const cursor =
      msgPage.length > 0
        ? Number(msgPage[msgPage.length - 1]!.__rowid)
        : afterProvided
          ? after
          : 0

    const taskRows = this.db
      .prepare('SELECT * FROM studio_collab_tasks WHERE run_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC')
      .all(runRow.id) as any[]
    const tasks = taskRows.map(mapTaskRow)

    let dispatchRows: any[]
    if (role === 'coordinator') {
      dispatchRows = this.db
        .prepare('SELECT * FROM studio_collab_dispatches WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(runRow.id) as any[]
    } else {
      dispatchRows = this.db
        .prepare(
          `SELECT * FROM studio_collab_dispatches
           WHERE run_id = ? AND (
             worker_session_id = ? OR recipient_session_id = ? OR state IN ('queued','starting','running')
           )
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(runRow.id, sessionId, sessionId) as any[]
    }
    const dispatches = dispatchRows.map(mapDispatchRow)

    const gateRows = this.db
      .prepare("SELECT * FROM studio_collab_gates WHERE run_id = ? AND state = 'open' ORDER BY created_at ASC, id ASC")
      .all(runRow.id) as any[]
    const gates = gateRows.map(mapGateRow)

    const runView = mapRunRow(runRow)
    const snapshot = {
      sessionId,
      runId: runRow.id,
      role,
      run: runView,
      cursor,
      messages,
      tasks,
      dispatches,
      gates,
      changed: Boolean(afterProvided && messages.length > 0),
      hasMore,
      serverTime: nowIso(),
    }
    const signature = JSON.stringify({
      cursor,
      messages: messages.map((m) => `${m.id}:${m.rowId}:${m.state}`).join(','),
      tasks: tasks.map((t) => `${t.id}:${t.version}:${t.updatedAt}:${t.state}:${t.assigneeSessionId ?? ''}`).join(','),
      dispatches: dispatches.map((d) => `${d.id}:${d.state}:${d.fenceEpoch}:${d.settledAt ?? ''}`).join(','),
      gates: gates.map((g) => `${g.id}:${g.state}:${g.resolvedAt ?? ''}`).join(','),
      run: `${runView.state}:${runView.version}:${runView.title}:${runView.goal}:${runView.coordinatorSessionId ?? ''}`,
    })
    return { snapshot, signature, runId: runRow.id, runRow, participant }
  }

  inbox(sessionId: string, query: any = {}): any {
    return this.buildInbox(sessionId, query).snapshot
  }

  async waitForInbox(
    sessionId: string,
    query: any = {},
    waitSec = 0,
    signal?: AbortSignal,
  ): Promise<any> {
    const q = isPlainObject(query) ? query : {}
    const parsedWait = Number(waitSec)
    const seconds = Number.isFinite(parsedWait) ? Math.max(0, Math.min(INBOX_WAIT_MAX_SEC, parsedWait)) : 0
    const baseline = this.buildInbox(sessionId, q)
    const afterProvided = q.after !== undefined && q.after !== null && q.after !== ''
    if (afterProvided && baseline.snapshot.messages.length > 0) {
      return { ...baseline.snapshot, changed: true, timedOut: false }
    }
    if (seconds <= 0) {
      return { ...baseline.snapshot, timedOut: false }
    }
    return await new Promise((resolve) => {
      let settled = false
      let interval: ReturnType<typeof setInterval> | undefined
      let timeout: ReturnType<typeof setTimeout> | undefined
      let unsubscribe: (() => void) | undefined
      let abortHandler: (() => void) | undefined
      let abortWaiter: (() => void) | undefined
      const cleanup = () => {
        if (interval) clearInterval(interval)
        if (timeout) clearTimeout(timeout)
        try {
          unsubscribe?.()
        } catch {
          // ignore
        }
        if (signal && abortHandler) {
          try {
            signal.removeEventListener('abort', abortHandler)
          } catch {
            // ignore
          }
        }
        if (abortWaiter) this.inboxWaiters.delete(abortWaiter)
      }
      const finish = (result: any) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }
      abortWaiter = () => finish({ ...baseline.snapshot, changed: false, timedOut: true, aborted: true })
      this.inboxWaiters.add(abortWaiter)
      const check = () => {
        if (settled) return
        try {
          const current = this.buildInbox(sessionId, q)
          if (current.signature !== baseline.signature) {
            finish({ ...current.snapshot, changed: true, timedOut: false })
          }
        } catch {
          finish({ ...baseline.snapshot, changed: false, timedOut: true })
        }
      }
      try {
        unsubscribe = this.events.subscribe((event) => {
          if (settled) return
          if (event.runId === baseline.runId) check()
        })
      } catch {
        unsubscribe = undefined
      }
      interval = setInterval(check, 250)
      interval.unref?.()
      timeout = setTimeout(
        () => finish({ ...baseline.snapshot, changed: false, timedOut: true }),
        Math.max(1, Math.round(seconds * 1000)),
      )
      timeout.unref?.()
      if (signal) {
        if (signal.aborted) {
          abortWaiter()
          return
        }
        abortHandler = () => abortWaiter?.()
        signal.addEventListener('abort', abortHandler, { once: true })
      }
      // Catch any change that raced between baseline capture and subscription.
      check()
    })
  }
}
