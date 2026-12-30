/* Pure Collab (multi-agent collaboration run) helpers: normalizers, labels,
 * task board grouping, message filtering, gate resolution display and stats.
 * Kept free of runtime imports so `node --test` can import it directly. */

import type { CollabAssistance } from '../../../../backend/src/types/collab-assistance'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function listFrom<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (isRecord(raw)) {
    if (Array.isArray(raw.items)) return raw.items as T[]
    if (Array.isArray(raw.data)) return raw.data as T[]
  }
  return []
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

export interface CollabRun {
  id: string
  spaceId: string
  title: string
  goal: string
  state: string
  coordinatorSessionId: string | null
  createdBy: string
  policy: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
  closedAt: string | null
  participantCount: number
  activeWorkers: number
  taskStats: Record<string, number>
}

export interface CollabParticipantSession {
  id: string
  agentId: string
  title: string
  state: string
  mode: string
  model: string | null
  worktreePath: string | null
  agentName: string | null
}

export interface CollabParticipant {
  sessionId: string
  role: string
  joinedAt: string
  leftAt: string | null
  active: boolean
  agentId: string
  title: string
  state: string
  mode: string
  model: string | null
  worktreePath: string | null
  agentName: string | null
  session: CollabParticipantSession
}

export interface CollabTask {
  id: string
  runId: string
  parentTaskId: string | null
  title: string
  description: string
  state: string
  priority: number
  labels: string[]
  assigneeSessionId: string | null
  createdBy: string
  sortOrder: number
  version: number
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface CollabMessage {
  id: string
  runId: string
  fromKind: string
  fromSessionId: string | null
  toKind: string
  toSessionId: string | null
  kind: string
  body: string
  refs: unknown[]
  taskId: string | null
  replyToMessageId: string | null
  clientRequestId: string | null
  state: string
  hops: number
  createdAt: string
  readAt: string | null
  repliedAt: string | null
}

export interface CollabDispatch {
  id: string
  runId: string
  taskId: string | null
  senderSessionId: string | null
  recipientSessionId: string | null
  workerSessionId: string | null
  mode: string
  prompt: string
  state: string
  fenceEpoch: number
  keepOpen: boolean
  resultMessageId: string | null
  createdAt: string
  deliveredAt: string | null
  settledAt: string | null
  error: string | null
}

export interface CollabGate {
  id: string
  runId: string
  taskId: string | null
  title: string
  description: string
  state: string
  requestedBySessionId: string | null
  options: unknown[]
  resolution: unknown
  createdAt: string
  resolvedAt: string | null
  resolvedBy: string | null
}

export interface CollabWorker {
  sessionId: string
  runId: string
  role: string
  agentId: string
  title: string
  state: string
  mode: string
  model: string | null
  worktreePath: string | null
  pid: number | null
  currentDispatch: CollabDispatch | null
  lastActivityAt: string | null
  updatedAt: string
  latestOutput: string | null
  agentName: string | null
}

export interface CollabRunDetail {
  run: CollabRun
  participants: CollabParticipant[]
  tasks: CollabTask[]
  taskSummary: Record<string, number>
  dispatches: CollabDispatch[]
  gates: CollabGate[]
  openGates: CollabGate[]
  unreadCount: number
}

export interface CollabRunList {
  items: CollabRun[]
  nextCursor: string | null
}

export interface CollabMessageList {
  items: CollabMessage[]
  nextCursor: string | null
}

export function normalizeCollabRun(raw: unknown): CollabRun {
  const rec = asRecord(raw)
  const stats = asRecord(rec.taskStats ?? rec.task_summary ?? rec.taskSummary)
  const taskStats: Record<string, number> = {}
  for (const [key, value] of Object.entries(stats)) {
    const numeric = numOrNull(value)
    if (numeric != null) taskStats[key] = numeric
  }
  return {
    id: str(rec.id ?? rec.runId ?? rec.run_id),
    spaceId: str(rec.spaceId ?? rec.space_id),
    title: str(rec.title, '未命名协作 Run'),
    goal: str(rec.goal),
    state: str(rec.state, 'open'),
    coordinatorSessionId: nullableStr(rec.coordinatorSessionId ?? rec.coordinator_session_id),
    createdBy: str(rec.createdBy ?? rec.created_by, 'operator'),
    policy: asRecord(rec.policy ?? rec.policy_json),
    version: numOrNull(rec.version) ?? 1,
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    closedAt: nullableStr(rec.closedAt ?? rec.closed_at),
    participantCount: numOrNull(rec.participantCount ?? rec.participant_count) ?? 0,
    activeWorkers: numOrNull(rec.activeWorkers ?? rec.active_workers) ?? 0,
    taskStats,
  }
}

export function normalizeCollabRunList(raw: unknown): CollabRunList {
  const rec = asRecord(raw)
  return {
    items: listFrom<unknown>(raw).map(normalizeCollabRun),
    nextCursor: nullableStr(rec.nextCursor ?? rec.next_cursor),
  }
}

export function normalizeCollabParticipant(raw: unknown): CollabParticipant {
  const rec = asRecord(raw)
  const sessionRec = asRecord(rec.session)
  const sessionId = str(rec.sessionId ?? rec.session_id ?? sessionRec.id)
  const agentId = str(rec.agentId ?? rec.agent_id ?? sessionRec.agentId ?? sessionRec.agent_id)
  const title = str(rec.title ?? sessionRec.title, '')
  const state = str(rec.state ?? sessionRec.state, 'unknown')
  const mode = str(rec.mode ?? sessionRec.mode, 'chat')
  const model = nullableStr(rec.model ?? sessionRec.model)
  const worktreePath = nullableStr(
    rec.worktreePath ?? rec.worktree_path ?? sessionRec.worktreePath ?? sessionRec.worktree_path,
  )
  const agentName = nullableStr(rec.agentName ?? rec.agent_name ?? sessionRec.agentName)
  const joinedAt = str(rec.joinedAt ?? rec.joined_at)
  const leftAt = nullableStr(rec.leftAt ?? rec.left_at)
  return {
    sessionId,
    role: str(rec.role, 'worker'),
    joinedAt,
    leftAt,
    active: rec.leftAt == null && rec.left_at == null && rec.active !== false,
    agentId,
    title,
    state,
    mode,
    model,
    worktreePath,
    agentName,
    session: {
      id: sessionId,
      agentId,
      title,
      state,
      mode,
      model,
      worktreePath,
      agentName,
    },
  }
}

export function normalizeCollabTask(raw: unknown): CollabTask {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.taskId),
    runId: str(rec.runId ?? rec.run_id),
    parentTaskId: nullableStr(rec.parentTaskId ?? rec.parent_task_id),
    title: str(rec.title, '未命名任务'),
    description: str(rec.description),
    state: str(rec.state, 'todo'),
    priority: numOrNull(rec.priority) ?? 0,
    labels: asArray<unknown>(rec.labels).filter((item): item is string => typeof item === 'string'),
    assigneeSessionId: nullableStr(rec.assigneeSessionId ?? rec.assignee_session_id),
    createdBy: str(rec.createdBy ?? rec.created_by, 'operator'),
    sortOrder: numOrNull(rec.sortOrder ?? rec.sort_order) ?? 0,
    version: numOrNull(rec.version) ?? 1,
    createdAt: str(rec.createdAt ?? rec.created_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    completedAt: nullableStr(rec.completedAt ?? rec.completed_at),
  }
}

export function normalizeCollabMessage(raw: unknown): CollabMessage {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.messageId),
    runId: str(rec.runId ?? rec.run_id),
    fromKind: str(rec.fromKind ?? rec.from_kind, 'system'),
    fromSessionId: nullableStr(rec.fromSessionId ?? rec.from_session_id),
    toKind: str(rec.toKind ?? rec.to_kind, 'broadcast'),
    toSessionId: nullableStr(rec.toSessionId ?? rec.to_session_id),
    kind: str(rec.kind, 'info'),
    body: str(rec.body),
    refs: asArray<unknown>(rec.refs),
    taskId: nullableStr(rec.taskId ?? rec.task_id),
    replyToMessageId: nullableStr(rec.replyToMessageId ?? rec.reply_to_message_id),
    clientRequestId: nullableStr(rec.clientRequestId ?? rec.client_request_id),
    state: str(rec.state, 'delivered'),
    hops: numOrNull(rec.hops) ?? 0,
    createdAt: str(rec.createdAt ?? rec.created_at),
    readAt: nullableStr(rec.readAt ?? rec.read_at),
    repliedAt: nullableStr(rec.repliedAt ?? rec.replied_at),
  }
}

export function normalizeCollabMessageList(raw: unknown): CollabMessageList {
  const rec = asRecord(raw)
  return {
    items: listFrom<unknown>(raw).map(normalizeCollabMessage),
    nextCursor: nullableStr(rec.nextCursor ?? rec.next_cursor),
  }
}

export function normalizeCollabDispatch(raw: unknown): CollabDispatch {
  const rec = asRecord(raw)
  let error: string | null = null
  if (typeof rec.error === 'string') error = rec.error
  else if (isRecord(rec.error)) {
    error = str(rec.error.message ?? rec.error.reason ?? rec.error.code) || null
  }
  return {
    id: str(rec.id ?? rec.dispatchId),
    runId: str(rec.runId ?? rec.run_id),
    taskId: nullableStr(rec.taskId ?? rec.task_id),
    senderSessionId: nullableStr(rec.senderSessionId ?? rec.sender_session_id),
    recipientSessionId: nullableStr(rec.recipientSessionId ?? rec.recipient_session_id),
    workerSessionId: nullableStr(
      rec.workerSessionId ?? rec.worker_session_id ?? rec.recipientSessionId,
    ),
    mode: str(rec.mode, 'session'),
    prompt: str(rec.prompt),
    state: str(rec.state, 'queued'),
    fenceEpoch: numOrNull(rec.fenceEpoch ?? rec.fence_epoch) ?? 0,
    keepOpen: rec.keepOpen === true || rec.keepOpen === 1 || rec.keep_open === true || rec.keep_open === 1,
    resultMessageId: nullableStr(rec.resultMessageId ?? rec.result_message_id),
    createdAt: str(rec.createdAt ?? rec.created_at),
    deliveredAt: nullableStr(rec.deliveredAt ?? rec.delivered_at),
    settledAt: nullableStr(rec.settledAt ?? rec.settled_at),
    error,
  }
}

export function normalizeCollabGate(raw: unknown): CollabGate {
  const rec = asRecord(raw)
  let resolution: unknown = rec.resolution
  if (resolution === undefined && rec.resolution_json !== undefined) {
    resolution = rec.resolution_json
  }
  return {
    id: str(rec.id ?? rec.gateId),
    runId: str(rec.runId ?? rec.run_id),
    taskId: nullableStr(rec.taskId ?? rec.task_id),
    title: str(rec.title, '决策门'),
    description: str(rec.description),
    state: str(rec.state, 'open'),
    requestedBySessionId: nullableStr(
      rec.requestedBySessionId ?? rec.requested_by_session_id,
    ),
    options: asArray<unknown>(rec.options),
    resolution,
    createdAt: str(rec.createdAt ?? rec.created_at),
    resolvedAt: nullableStr(rec.resolvedAt ?? rec.resolved_at),
    resolvedBy: nullableStr(rec.resolvedBy ?? rec.resolved_by),
  }
}

export function normalizeCollabWorker(raw: unknown): CollabWorker {
  const rec = asRecord(raw)
  const current = rec.currentDispatch ?? rec.current_dispatch
  const latestOutput =
    nullableStr(rec.latestOutput) ??
    nullableStr(rec.latest_output) ??
    nullableStr(rec.latestOutputSummary) ??
    nullableStr(rec.latest_output_summary) ??
    nullableStr(rec.lastOutputSummary) ??
    nullableStr(rec.outputSummary)
  return {
    sessionId: str(rec.sessionId ?? rec.session_id ?? rec.id),
    runId: str(rec.runId ?? rec.run_id),
    role: str(rec.role, 'worker'),
    agentId: str(rec.agentId ?? rec.agent_id),
    title: str(rec.title),
    state: str(rec.state, 'unknown'),
    mode: str(rec.mode, 'chat'),
    model: nullableStr(rec.model),
    worktreePath: nullableStr(rec.worktreePath ?? rec.worktree_path),
    pid: numOrNull(rec.pid),
    currentDispatch: current ? normalizeCollabDispatch(current) : null,
    lastActivityAt: nullableStr(rec.lastActivityAt ?? rec.last_activity_at),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    latestOutput,
    agentName: nullableStr(rec.agentName ?? rec.agent_name ?? rec.displayName),
  }
}

export function normalizeTaskSummary(raw: unknown, tasks: CollabTask[]): Record<string, number> {
  const summary: Record<string, number> = {}
  const source = asRecord(raw)
  for (const [key, value] of Object.entries(source)) {
    const numeric = numOrNull(value)
    if (numeric != null) summary[key] = numeric
  }
  if (Object.keys(summary).length === 0) {
    return taskStateCounts(tasks)
  }
  return summary
}

export function normalizeRunDetail(raw: unknown): CollabRunDetail {
  const outer = asRecord(raw)
  const rec = isRecord(outer.detail) ? outer.detail : outer
  const run = normalizeCollabRun(rec.run ?? rec)
  const tasks = asArray<unknown>(rec.tasks).map(normalizeCollabTask)
  const dispatches = asArray<unknown>(rec.dispatches).map(normalizeCollabDispatch)
  const gates = asArray<unknown>(rec.gates).map(normalizeCollabGate)
  const openGateSource = Array.isArray(rec.openGates)
    ? (rec.openGates as unknown[]).map(normalizeCollabGate)
    : gates.filter((gate) => gate.state === 'open')
  return {
    run,
    participants: asArray<unknown>(rec.participants).map(normalizeCollabParticipant),
    tasks,
    taskSummary: normalizeTaskSummary(rec.taskSummary ?? rec.task_summary, tasks),
    dispatches,
    gates,
    openGates: openGateSource,
    unreadCount:
      numOrNull(rec.unreadCount ?? rec.unread_count ?? rec.unread) ??
      asArray<unknown>(rec.messages).filter((item) => isMessageUnread(normalizeCollabMessage(item)))
        .length,
  }
}

/* -------------------------------- Labels -------------------------------- */

export function runStateLabel(state: string): string {
  switch (state) {
    case 'open':
      return '待开始'
    case 'active':
      return '进行中'
    case 'paused':
      return '已暂停'
    case 'completed':
      return '已完成'
    case 'canceled':
      return '已取消'
    default:
      return state || '未知'
  }
}

export type CollabTone = 'ok' | 'warn' | 'info' | 'muted' | 'danger'

export function runStateTone(state: string): CollabTone {
  switch (state) {
    case 'active':
      return 'ok'
    case 'open':
      return 'info'
    case 'paused':
      return 'warn'
    case 'canceled':
      return 'danger'
    default:
      return 'muted'
  }
}

export function taskStateLabel(state: string): string {
  switch (state) {
    case 'todo':
      return '待办'
    case 'in_progress':
      return '进行中'
    case 'blocked':
      return '阻塞'
    case 'review':
      return '待复核'
    case 'done':
      return '已完成'
    case 'canceled':
      return '已取消'
    default:
      return state || '未知'
  }
}

export function taskStateTone(state: string): CollabTone {
  switch (state) {
    case 'in_progress':
      return 'info'
    case 'review':
      return 'warn'
    case 'done':
      return 'ok'
    case 'blocked':
      return 'danger'
    default:
      return 'muted'
  }
}

export function dispatchStateLabel(state: string): string {
  switch (state) {
    case 'queued':
      return '排队中'
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'settled':
      return '已结算'
    case 'failed':
      return '失败'
    case 'canceled':
      return '已取消'
    case 'abandoned':
      return '已放弃'
    default:
      return state || '未知'
  }
}

export function dispatchStateTone(state: string): CollabTone {
  switch (state) {
    case 'running':
      return 'ok'
    case 'starting':
    case 'queued':
      return 'info'
    case 'settled':
      return 'muted'
    case 'failed':
      return 'danger'
    case 'abandoned':
      return 'warn'
    default:
      return 'muted'
  }
}

export function gateStateLabel(state: string): string {
  switch (state) {
    case 'open':
      return '待裁决'
    case 'resolved':
      return '已解决'
    case 'canceled':
      return '已取消'
    default:
      return state || '未知'
  }
}

export function gateStateTone(state: string): CollabTone {
  if (state === 'open') return 'warn'
  if (state === 'resolved') return 'ok'
  return 'muted'
}

export function messageKindLabel(kind: string): string {
  switch (kind) {
    case 'ask':
      return '提问'
    case 'reply':
      return '回复'
    case 'handoff':
      return '交接'
    case 'escalate':
      return '升级'
    case 'info':
      return '通知'
    case 'result':
      return '结果'
    default:
      return kind || '消息'
  }
}

export function messageFromKindLabel(kind: string): string {
  switch (kind) {
    case 'operator':
      return '操作员'
    case 'system':
      return '系统'
    case 'session':
      return 'Agent'
    default:
      return kind || '未知'
  }
}

export function messageStateLabel(state: string): string {
  switch (state) {
    case 'delivered':
      return '已送达'
    case 'queued':
      return '排队中'
    case 'read':
      return '已读'
    case 'replied':
      return '已回复'
    case 'archived':
      return '已归档'
    case 'failed':
      return '失败'
    default:
      return state || '未知'
  }
}

export function participantRoleLabel(role: string): string {
  switch (role) {
    case 'coordinator':
      return '协调者'
    case 'worker':
      return 'Worker'
    case 'observer':
      return '观察者'
    default:
      return role || '参与者'
  }
}

export function sessionStateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'idle':
      return '空闲'
    case 'stopping':
      return '停止中'
    case 'stopped':
      return '已停止'
    case 'exited':
      return '已退出'
    case 'failed':
      return '失败'
    case 'unknown':
      return '未知'
    default:
      return state || '未知'
  }
}

export function sessionStateTone(state: string): CollabTone {
  if (state === 'running') return 'ok'
  if (state === 'starting' || state === 'stopping') return 'info'
  if (state === 'idle') return 'warn'
  if (state === 'failed') return 'danger'
  if (state === 'unknown') return 'warn'
  return 'muted'
}

export function runIsClosed(state: string): boolean {
  return state === 'completed' || state === 'canceled'
}

export function runCanOperate(state: string): boolean {
  return state !== 'completed' && state !== 'canceled'
}

export function dispatchIsActive(state: string): boolean {
  return state === 'queued' || state === 'starting' || state === 'running'
}

/* ------------------------------ Task board ------------------------------- */

export const TASK_BOARD_COLUMNS: Array<{ state: string; label: string }> = [
  { state: 'todo', label: '待办' },
  { state: 'in_progress', label: '进行中' },
  { state: 'blocked', label: '阻塞' },
  { state: 'review', label: '待复核' },
  { state: 'done', label: '已完成' },
]

export const TASK_STATE_OPTIONS: Array<{ value: string; label: string }> = [
  ...TASK_BOARD_COLUMNS.map((column) => ({ value: column.state, label: column.label })),
  { value: 'canceled', label: '已取消' },
]

export interface TaskBoardColumn {
  state: string
  label: string
  tasks: CollabTask[]
  count: number
}

export function sortTasks(tasks: CollabTask[]): CollabTask[] {
  return tasks.toSorted((left, right) => {
    if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder
    if (left.priority !== right.priority) return right.priority - left.priority
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    if (leftTime !== rightTime) return leftTime - rightTime
    return left.id.localeCompare(right.id)
  })
}

export function filterTasks(
  tasks: CollabTask[],
  filters: { state?: string; assignee?: string; search?: string } = {},
): CollabTask[] {
  const search = filters.search?.trim().toLowerCase() ?? ''
  return tasks.filter((task) => {
    if (filters.state && task.state !== filters.state) return false
    if (filters.assignee && task.assigneeSessionId !== filters.assignee) return false
    if (search) {
      const haystack = `${task.title} ${task.description} ${task.labels.join(' ')} ${task.id}`.toLowerCase()
      if (!haystack.includes(search)) return false
    }
    return true
  })
}

export function buildTaskBoard(tasks: CollabTask[]): TaskBoardColumn[] {
  const sorted = sortTasks(tasks)
  const columns = sorted.some((task) => task.state === 'canceled')
    ? [...TASK_BOARD_COLUMNS, { state: 'canceled', label: '已取消' }]
    : TASK_BOARD_COLUMNS
  return columns.map((column) => {
    const columnTasks = sorted.filter((task) => task.state === column.state)
    return {
      state: column.state,
      label: column.label,
      tasks: columnTasks,
      count: columnTasks.length,
    }
  })
}

export function taskStateCounts(tasks: CollabTask[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const task of tasks) {
    counts[task.state] = (counts[task.state] ?? 0) + 1
  }
  return counts
}

export interface CollabTaskStats {
  total: number
  todo: number
  inProgress: number
  blocked: number
  review: number
  done: number
  canceled: number
  open: number
  donePercent: number
}

export function computeTaskStats(tasks: CollabTask[]): CollabTaskStats {
  const counts = taskStateCounts(tasks)
  const total = tasks.length
  const done = counts.done ?? 0
  const canceled = counts.canceled ?? 0
  const todo = counts.todo ?? 0
  const inProgress = counts.in_progress ?? 0
  const blocked = counts.blocked ?? 0
  const review = counts.review ?? 0
  const effectiveTotal = Math.max(0, total - canceled)
  return {
    total,
    todo,
    inProgress,
    blocked,
    review,
    done,
    canceled,
    open: todo + inProgress + blocked + review,
    donePercent: effectiveTotal > 0 ? Math.round((done / effectiveTotal) * 100) : 0,
  }
}

export function openTaskCount(tasks: CollabTask[]): number {
  return computeTaskStats(tasks).open
}

export function activeDispatches(dispatches: CollabDispatch[]): CollabDispatch[] {
  return dispatches.filter((dispatch) => dispatchIsActive(dispatch.state))
}

export function latestDispatchForTask(
  dispatches: CollabDispatch[],
  taskId: string,
): CollabDispatch | null {
  const matched = dispatches.filter((dispatch) => dispatch.taskId === taskId)
  if (matched.length === 0) return null
  const sorted = matched.toSorted((left, right) => {
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    return rightTime - leftTime
  })
  return sorted[0] ?? null
}

export function activeDispatchForTask(
  dispatches: CollabDispatch[],
  taskId: string,
): CollabDispatch | null {
  const active = dispatches.filter(
    (dispatch) => dispatch.taskId === taskId && dispatchIsActive(dispatch.state),
  )
  if (active.length === 0) return null
  const sorted = active.toSorted((left, right) => {
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    return rightTime - leftTime
  })
  return sorted[0] ?? null
}

export function dispatchesForTask(dispatches: CollabDispatch[], taskId: string): CollabDispatch[] {
  return dispatches.filter((dispatch) => dispatch.taskId === taskId)
}

export interface DispatchSuggestion {
  taskId: string
  taskVersion: number
  recipientSessionId: string
  recommendationId: string
}

/** Match suggestions only to the currently actionable task and roster. A load
 * change can invalidate a candidate while the operator has the dialog open. */
export function taskAssistance(
  task: CollabTask,
  data: CollabAssistance | null,
  activeDispatch: CollabDispatch | null,
) {
  if (!data || data.mode !== 'assist' || data.runId !== task.runId || task.state === 'canceled') return null
  const matchable = !activeDispatch && ['todo', 'blocked', 'in_progress'].includes(task.state)
  const hasCandidates = data.agents.some((agent) =>
    agent.available && (!task.assigneeSessionId || task.assigneeSessionId === agent.sessionId),
  )
  const assignment = matchable ? data.assignments.find((item) => item.taskId === task.id) : null
  const candidate = assignment?.candidates.find((item) => item.sessionId === assignment.sessionId)
  let suggestion: DispatchSuggestion | null = null
  if (assignment && candidate && ['completed', 'fallback'].includes(assignment.status)
    && (!task.assigneeSessionId || task.assigneeSessionId === candidate.sessionId)
    && data.agents.some((item) => item.sessionId === candidate.sessionId && item.available)) {
    suggestion = {
      taskId: task.id,
      taskVersion: task.version,
      recipientSessionId: candidate.sessionId,
      recommendationId: assignment.id,
    }
  }
  const review = activeDispatch ? null : data.reviews.find((item) => item.taskId === task.id)
  const alerts = data.alerts.filter((item) =>
    item.taskId === task.id && (!activeDispatch || activeDispatch.id === item.dispatchId),
  )
  return { assignment, candidate, suggestion, review, alerts, matchable, hasCandidates }
}

export function parseLabelsInput(text: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of text.split(/[,，\n]/)) {
    const label = raw.trim()
    if (!label || seen.has(label)) continue
    seen.add(label)
    result.push(label)
  }
  return result
}

export function formatLabelsInput(labels: string[]): string {
  return labels.join(', ')
}

/* ------------------------------- Messages -------------------------------- */

export function sortMessagesChronologically(messages: CollabMessage[]): CollabMessage[] {
  return messages.toSorted((left, right) => {
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    if (leftTime !== rightTime) return leftTime - rightTime
    return left.id.localeCompare(right.id)
  })
}

export function isMessageUnread(message: CollabMessage): boolean {
  if (message.fromKind === 'operator') return false
  if (message.readAt) return false
  return message.state === 'delivered' || message.state === 'queued'
}

export function countUnreadMessages(messages: CollabMessage[]): number {
  return messages.filter(isMessageUnread).length
}

export function filterMessages(
  messages: CollabMessage[],
  filters: {
    search?: string
    kind?: string
    fromKind?: string
    unreadOnly?: boolean
    toSessionId?: string
  } = {},
  participants: CollabParticipant[] = [],
): CollabMessage[] {
  const search = filters.search?.trim().toLowerCase() ?? ''
  return messages.filter((message) => {
    if (filters.kind && message.kind !== filters.kind) return false
    if (filters.fromKind && message.fromKind !== filters.fromKind) return false
    if (filters.unreadOnly && !isMessageUnread(message)) return false
    if (filters.toSessionId && message.toSessionId !== filters.toSessionId) return false
    if (search) {
      const haystack = [
        message.body,
        message.kind,
        message.taskId ?? '',
        message.fromSessionId ?? '',
        message.toSessionId ?? '',
        message.fromKind,
        message.toKind,
        messageAuthorLabel(message, participants),
        messageRecipientLabel(message, participants),
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(search)) return false
    }
    return true
  })
}

export function participantDisplayName(
  sessionId: string | null | undefined,
  participants: CollabParticipant[] = [],
): string {
  if (!sessionId) return '未知会话'
  const participant = participants.find((item) => item.sessionId === sessionId)
  if (!participant) return sessionId
  const label = participant.title.trim() || participant.agentName || participant.agentId
  return label ? `${label} · ${sessionId}` : sessionId
}

export function messageAuthorLabel(
  message: Pick<CollabMessage, 'fromKind' | 'fromSessionId'>,
  participants: CollabParticipant[] = [],
): string {
  if (message.fromKind === 'operator') return '操作员'
  if (message.fromKind === 'system') return '系统'
  return participantDisplayName(message.fromSessionId, participants)
}

export function messageRecipientLabel(
  message: Pick<CollabMessage, 'toKind' | 'toSessionId'>,
  participants: CollabParticipant[] = [],
  coordinatorSessionId?: string | null,
): string {
  if (message.toKind === 'broadcast') return '@broadcast · 广播'
  if (message.toKind === 'coordinator') {
    if (message.toSessionId) {
      return `@coordinator · ${participantDisplayName(message.toSessionId, participants)}`
    }
    return coordinatorSessionId
      ? `@coordinator · ${participantDisplayName(coordinatorSessionId, participants)}`
      : '@coordinator · 共享收件箱'
  }
  return `@session · ${participantDisplayName(message.toSessionId, participants)}`
}

export function replyParentOf(
  message: Pick<CollabMessage, 'replyToMessageId'>,
  messages: CollabMessage[],
): CollabMessage | null {
  if (!message.replyToMessageId) return null
  return messages.find((item) => item.id === message.replyToMessageId) ?? null
}

export function validateOperatorMessageInput(input: {
  body: string
  kind: string
  toKind: string
  toSessionId?: string | null
  replyTo?: string | null
}): string | null {
  if (!input.body.trim()) return '消息内容不能为空。'
  if (input.body.length > 16000) return '消息内容不能超过 16000 字符。'
  if (input.toKind === 'session' && !input.toSessionId) {
    return '发送给指定会话时必须选择目标参与者。'
  }
  if (input.kind === 'reply' && !input.replyTo) {
    return '回复消息必须关联一条原消息（请先点击消息上的“回复”）。'
  }
  return null
}

/* --------------------------------- Gates --------------------------------- */

function gateSortRank(state: string): number {
  return state === 'open' ? 0 : state === 'resolved' ? 1 : 2
}

export function sortGates(gates: CollabGate[]): CollabGate[] {
  return gates.toSorted((left, right) => {
    const rankDiff = gateSortRank(left.state) - gateSortRank(right.state)
    if (rankDiff !== 0) return rankDiff
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    if (left.state === 'open') return leftTime - rightTime
    return rightTime - leftTime
  })
}

export function gateOptionLabel(option: unknown): string {
  if (typeof option === 'string') return option
  if (isRecord(option)) {
    return (
      nullableStr(option.label) ??
      nullableStr(option.title) ??
      nullableStr(option.value) ??
      nullableStr(option.id) ??
      JSON.stringify(option)
    )
  }
  return String(option ?? '')
}

export function gateOptionValue(option: unknown): string {
  if (typeof option === 'string') return option
  if (isRecord(option)) {
    return (
      nullableStr(option.value) ?? nullableStr(option.id) ?? nullableStr(option.label) ?? String(option)
    )
  }
  return String(option ?? '')
}

export interface GateResolutionDisplay {
  resolution: string
  note: string
  by: string
  at: string
  label: string
}

export function gateResolutionDisplay(gate: CollabGate): GateResolutionDisplay | null {
  if (gate.resolution == null) return null
  let resolution = ''
  let note = ''
  let by = gate.resolvedBy ?? ''
  let at = gate.resolvedAt ?? ''
  if (typeof gate.resolution === 'string') {
    resolution = gate.resolution
  } else if (isRecord(gate.resolution)) {
    resolution =
      nullableStr(gate.resolution.resolution) ??
      nullableStr(gate.resolution.choice) ??
      nullableStr(gate.resolution.value) ??
      ''
    note = nullableStr(gate.resolution.note) ?? ''
    by = nullableStr(gate.resolution.by) ?? by
    at = nullableStr(gate.resolution.at) ?? at
  } else {
    resolution = String(gate.resolution)
  }
  if (!resolution && !note) return null
  const label = [resolution, note].filter(Boolean).join(' · ')
  return { resolution, note, by, at, label }
}

/* ------------------------------- Run stats ------------------------------- */

export interface CollabRunCounts {
  participantTotal: number
  participantActive: number
  taskTotal: number
  openTasks: number
  doneTasks: number
  blockedTasks: number
  activeDispatches: number
  openGates: number
  unread: number
}

export function computeRunCounts(
  detail: CollabRunDetail,
  messages?: CollabMessage[],
): CollabRunCounts {
  const taskStats = computeTaskStats(detail.tasks)
  return {
    participantTotal: detail.participants.length,
    participantActive: detail.participants.filter((participant) => participant.active).length,
    taskTotal: taskStats.total,
    openTasks: taskStats.open,
    doneTasks: taskStats.done,
    blockedTasks: taskStats.blocked,
    activeDispatches: activeDispatches(detail.dispatches).length,
    openGates: detail.openGates.length,
    unread: messages ? countUnreadMessages(messages) : detail.unreadCount,
  }
}

export function findTask(tasks: CollabTask[], taskId: string | null | undefined): CollabTask | null {
  if (!taskId) return null
  return tasks.find((task) => task.id === taskId) ?? null
}

export function workerLatestDispatch(
  worker: CollabWorker,
  dispatches: CollabDispatch[],
): CollabDispatch | null {
  if (worker.currentDispatch) return worker.currentDispatch
  const matched = dispatches.filter(
    (dispatch) =>
      dispatch.workerSessionId === worker.sessionId ||
      dispatch.recipientSessionId === worker.sessionId,
  )
  if (matched.length === 0) return null
  const sorted = matched.toSorted((left, right) => {
    const leftTime = Date.parse(left.createdAt) || 0
    const rightTime = Date.parse(right.createdAt) || 0
    return rightTime - leftTime
  })
  return sorted[0] ?? null
}

export function workerDisplayName(worker: CollabWorker): string {
  const title = worker.title.trim()
  if (title) return title
  return `${worker.agentName || worker.agentId || 'Worker'} · ${worker.sessionId.slice(-8)}`
}
