/* Pure Fleet read-model helpers (no React / DOM / fetch / runtime imports) so
 * they can be unit-tested directly with `node --test`. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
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

export type FleetAgentState =
  | 'starting'
  | 'running'
  | 'idle'
  | 'exited'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'unknown'

export const FLEET_AGENT_STATES: FleetAgentState[] = [
  'starting',
  'running',
  'idle',
  'exited',
  'failed',
  'stopping',
  'stopped',
  'unknown',
]

export interface FleetRepo {
  projectId: string
  code: string
  worktreeId: string | null
  path: string
  worktreePath: string
  branch: string
  baseRef: string | null
  dirty: boolean | null
  ahead: number | null
  behind: number | null
  ports: number[]
  activeSessionIds: string[]
  stale?: boolean
}

export interface FleetAgent {
  sessionId: string
  title: string
  agentId: string
  agentName: string
  mode: string
  state: string
  model: string | null
  worktreePath: string | null
  lastUserMessage: string
  lastAssistantMessage: string
  unread: boolean
  needsAttention?: boolean
  updatedAt: string
  runId?: string | null
  role?: string | null
  hasActiveDispatch?: boolean
  activeDispatchId?: string | null
}

export interface FleetBrowser {
  browserId: string
  title: string
  url: string
  state: string
  tabCount: number
  runtime: string
  conversationId?: string | null
}

export interface FleetCollabRun {
  runId: string
  title: string
  state: string
  openTasks: number
  activeWorkers: number
}

export interface FleetWorkspace {
  id: string
  name: string
  kind: string
  updatedAt: string
  repos: FleetRepo[]
  agents: FleetAgent[]
  browsers: FleetBrowser[]
  collabRuns: FleetCollabRun[]
  archived?: boolean
}

export interface FleetTotals {
  workspaces: number
  activeAgents: number
  runningAgents: number
  openRuns: number
}

export interface FleetResponse {
  generatedAt: string
  workspaces: FleetWorkspace[]
  totals: FleetTotals
}

export interface FleetFilters {
  since: string
  projectId: string
  agentId: string
  state: string
  needsAttention: boolean
  includeArchived: boolean
}

export const DEFAULT_FLEET_FILTERS: FleetFilters = {
  since: '7d',
  projectId: '',
  agentId: '',
  state: '',
  needsAttention: false,
  includeArchived: false,
}

export const FLEET_SINCE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: '全部时间' },
  { value: '30m', label: '最近 30 分钟' },
  { value: '1h', label: '最近 1 小时' },
  { value: '6h', label: '最近 6 小时' },
  { value: '12h', label: '最近 12 小时' },
  { value: '24h', label: '最近 24 小时' },
  { value: '7d', label: '最近 7 天' },
]

export const TERMINAL_AGENT_STATES = new Set([
  'exited',
  'failed',
  'stopped',
  'unknown',
])

export function parseSinceToMs(since: string, now = Date.now()): number | null {
  const value = since.trim().toLowerCase()
  if (!value) return null
  const match = /^(\d+(?:\.\d+)?)\s*(m|h|d)$/.exec(value)
  if (!match) {
    const parsed = Date.parse(since)
    return Number.isFinite(parsed) ? parsed : null
  }
  const amount = Number(match[1])
  const unit = match[2]
  const unitMs = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
  return now - amount * unitMs
}

function normalizeRepo(raw: unknown): FleetRepo {
  const rec = asRecord(raw)
  return {
    projectId: str(rec.projectId ?? rec.project_id),
    code: str(rec.code ?? rec.projectCode ?? rec.projectId),
    worktreeId: nullableStr(rec.worktreeId ?? rec.worktree_id),
    path: str(rec.path),
    worktreePath: str(rec.worktreePath ?? rec.worktree_path ?? rec.path),
    branch: str(rec.branch),
    baseRef: nullableStr(rec.baseRef ?? rec.base_ref),
    dirty: typeof rec.dirty === 'boolean' ? rec.dirty : null,
    ahead: numOrNull(rec.ahead),
    behind: numOrNull(rec.behind),
    ports: asArray<unknown>(rec.ports)
      .map((port) => numOrNull(port))
      .filter((port): port is number => port != null),
    activeSessionIds: asArray<unknown>(rec.activeSessionIds ?? rec.active_session_ids).filter(
      (id): id is string => typeof id === 'string',
    ),
    ...(rec.stale === true ? { stale: true } : {}),
  }
}

function normalizeAgent(raw: unknown): FleetAgent {
  const rec = asRecord(raw)
  const sessionId = str(rec.sessionId ?? rec.session_id ?? rec.id)
  const agentId = str(rec.agentId ?? rec.agent_id)
  const agent: FleetAgent = {
    sessionId,
    title: str(rec.title),
    agentId,
    agentName: str(rec.agentName ?? rec.agent_name, agentId || 'Agent'),
    mode: str(rec.mode, 'chat'),
    state: str(rec.state, 'unknown'),
    model: nullableStr(rec.model),
    worktreePath: nullableStr(rec.worktreePath ?? rec.worktree_path),
    lastUserMessage: str(rec.lastUserMessage ?? rec.last_user_message),
    lastAssistantMessage: str(rec.lastAssistantMessage ?? rec.last_assistant_message),
    unread: rec.unread === true,
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    runId: nullableStr(rec.runId ?? rec.run_id),
    role: nullableStr(rec.role),
  }
  if (typeof rec.needsAttention === 'boolean') agent.needsAttention = rec.needsAttention
  if (typeof rec.hasActiveDispatch === 'boolean') {
    agent.hasActiveDispatch = rec.hasActiveDispatch
  }
  const dispatchId = nullableStr(rec.activeDispatchId ?? rec.active_dispatch_id)
  if (dispatchId) agent.activeDispatchId = dispatchId
  return agent
}

function normalizeBrowser(raw: unknown): FleetBrowser {
  const rec = asRecord(raw)
  return {
    browserId: str(rec.browserId ?? rec.browser_id ?? rec.id),
    title: str(rec.title),
    url: str(rec.url),
    state: str(rec.state, 'open'),
    tabCount: numOrNull(rec.tabCount ?? rec.tab_count) ?? 0,
    runtime: str(rec.runtime, 'system'),
    conversationId: nullableStr(rec.conversationId ?? rec.conversation_id),
  }
}

function normalizeCollabRun(raw: unknown): FleetCollabRun {
  const rec = asRecord(raw)
  return {
    runId: str(rec.runId ?? rec.run_id ?? rec.id),
    title: str(rec.title),
    state: str(rec.state, 'open'),
    openTasks: numOrNull(rec.openTasks ?? rec.open_tasks) ?? 0,
    activeWorkers: numOrNull(rec.activeWorkers ?? rec.active_workers) ?? 0,
  }
}

function normalizeWorkspace(raw: unknown): FleetWorkspace {
  const rec = asRecord(raw)
  return {
    id: str(rec.id ?? rec.workspaceId ?? rec.workspace_id),
    name: str(rec.name, '未命名工作区'),
    kind: str(rec.kind, 'workspace'),
    updatedAt: str(rec.updatedAt ?? rec.updated_at),
    repos: asArray<unknown>(rec.repos ?? rec.repositories).map(normalizeRepo),
    agents: asArray<unknown>(rec.agents).map(normalizeAgent),
    browsers: asArray<unknown>(rec.browsers).map(normalizeBrowser),
    collabRuns: asArray<unknown>(rec.collabRuns ?? rec.collab_runs ?? rec.runs).map(
      normalizeCollabRun,
    ),
    archived: Boolean(rec.archivedAt ?? rec.archived_at ?? rec.archived),
  }
}

export function computeFleetTotals(workspaces: FleetWorkspace[]): FleetTotals {
  let activeAgents = 0
  let runningAgents = 0
  let openRuns = 0
  for (const ws of workspaces) {
    for (const agent of ws.agents) {
      if (!TERMINAL_AGENT_STATES.has(agent.state)) activeAgents += 1
      if (agent.state === 'running') runningAgents += 1
    }
    for (const run of ws.collabRuns) {
      if (run.state !== 'completed' && run.state !== 'canceled') openRuns += 1
    }
  }
  return {
    workspaces: workspaces.length,
    activeAgents,
    runningAgents,
    openRuns,
  }
}

/** Normalize the `/studio/fleet` payload defensively (missing lists, totals). */
export function normalizeFleetResponse(raw: unknown): FleetResponse {
  const rec = asRecord(raw)
  const source = Array.isArray(rec.workspaces)
    ? rec.workspaces
    : Array.isArray(rec.items)
      ? rec.items
      : []
  const workspaces = source.map(normalizeWorkspace)
  const rawTotals = asRecord(rec.totals)
  const computed = computeFleetTotals(workspaces)
  const totals: FleetTotals = {
    workspaces:
      typeof rec.totals !== 'undefined' && numOrNull(rawTotals.workspaces) != null
        ? (numOrNull(rawTotals.workspaces) as number)
        : computed.workspaces,
    activeAgents: numOrNull(rawTotals.activeAgents) ?? computed.activeAgents,
    runningAgents: numOrNull(rawTotals.runningAgents) ?? computed.runningAgents,
    openRuns: numOrNull(rawTotals.openRuns) ?? computed.openRuns,
  }
  return {
    generatedAt: str(rec.generatedAt ?? rec.generated_at, new Date().toISOString()),
    workspaces,
    totals,
  }
}

export function emptyFleet(): FleetResponse {
  return {
    generatedAt: new Date().toISOString(),
    workspaces: [],
    totals: { workspaces: 0, activeAgents: 0, runningAgents: 0, openRuns: 0 },
  }
}

/** Whether an agent row should be highlighted/ordered first as needing attention. */
export function agentNeedsAttention(agent: Pick<FleetAgent, 'state' | 'unread' | 'needsAttention' | 'hasActiveDispatch'>): boolean {
  if (typeof agent.needsAttention === 'boolean') {
    if (agent.needsAttention) return true
    // Preserve explicit backend `false` for idle-with-active-dispatch, but never
    // hide failed/unknown or unread rows.
    if (agent.state === 'failed' || agent.state === 'unknown' || agent.unread) return true
    return false
  }
  if (agent.state === 'failed' || agent.state === 'unknown') return true
  if (agent.unread) return true
  if (agent.state === 'idle' && agent.hasActiveDispatch !== true) return true
  return false
}

export function attentionReasons(
  agent: Pick<FleetAgent, 'state' | 'unread' | 'needsAttention' | 'hasActiveDispatch'>,
): string[] {
  const reasons: string[] = []
  if (agent.state === 'failed') reasons.push('运行失败')
  else if (agent.state === 'unknown') reasons.push('状态未知')
  if (agent.unread) reasons.push('有未读消息')
  if (
    agent.state === 'idle' &&
    agentNeedsAttention(agent) &&
    !reasons.some((reason) => reason.includes('未读'))
  ) {
    reasons.push('空闲等待输入')
  }
  if (reasons.length === 0 && agentNeedsAttention(agent)) reasons.push('需要关注')
  return reasons
}

const STATE_SORT_RANK: Record<string, number> = {
  failed: 0,
  unknown: 1,
  idle: 2,
  running: 3,
  starting: 4,
  stopping: 5,
  exited: 6,
  stopped: 7,
}

function timestampOf(value: string | null | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function sortAgentsByAttention(agents: FleetAgent[]): FleetAgent[] {
  return agents.toSorted((left, right) => {
    const leftAttention = agentNeedsAttention(left) ? 0 : 1
    const rightAttention = agentNeedsAttention(right) ? 0 : 1
    if (leftAttention !== rightAttention) return leftAttention - rightAttention
    const leftRank = STATE_SORT_RANK[left.state] ?? 9
    const rightRank = STATE_SORT_RANK[right.state] ?? 9
    if (leftRank !== rightRank) return leftRank - rightRank
    const timeDiff = timestampOf(right.updatedAt) - timestampOf(left.updatedAt)
    if (timeDiff !== 0) return timeDiff
    return left.sessionId.localeCompare(right.sessionId)
  })
}

export function sortFleetWorkspaces(workspaces: FleetWorkspace[]): FleetWorkspace[] {
  let scored = workspaces.map((ws) => {
    const agents = sortAgentsByAttention(ws.agents)
    return {
      ws: { ...ws, agents },
      attention: agents.filter(agentNeedsAttention).length,
      running: agents.filter((agent) => agent.state === 'running').length,
      updated: timestampOf(ws.updatedAt),
    }
  })
  scored = scored.toSorted((left, right) => {
    if (left.attention !== right.attention) return right.attention - left.attention
    if (left.running !== right.running) return right.running - left.running
    if (left.updated !== right.updated) return right.updated - left.updated
    return left.ws.name.localeCompare(right.ws.name)
  })
  return scored.map((entry) => entry.ws)
}

function workspaceMatchesSince(ws: FleetWorkspace, cutoff: number | null): boolean {
  if (cutoff == null) return true
  if (timestampOf(ws.updatedAt) >= cutoff) return true
  return ws.agents.some((agent) => timestampOf(agent.updatedAt) >= cutoff)
}

/**
 * Apply Fleet filters client-side (mirroring server query parameters) and sort
 * workspaces/agents so attention-needing agents always surface first.
 */
export function filterFleet(fleet: FleetResponse, filters: Partial<FleetFilters> = {}): FleetResponse {
  const merged: FleetFilters = { ...DEFAULT_FLEET_FILTERS, ...filters }
  const cutoff = parseSinceToMs(merged.since)
  const agentFilterActive = Boolean(merged.agentId || merged.state || merged.needsAttention)
  const workspaces: FleetWorkspace[] = []

  for (const ws of fleet.workspaces) {
    if (merged.includeArchived === false && ws.archived === true) continue
    if (!workspaceMatchesSince(ws, cutoff)) continue
    let repos = ws.repos
    if (merged.projectId) {
      repos = ws.repos.filter((repo) => repo.projectId === merged.projectId)
      if (repos.length === 0) continue
    }
    let agents = ws.agents
    if (merged.projectId) {
      const allowedPaths = new Set<string>()
      for (const repo of repos) {
        if (repo.worktreePath) allowedPaths.add(repo.worktreePath)
        if (repo.path) allowedPaths.add(repo.path)
      }
      agents = agents.filter(
        (agent) => !agent.worktreePath || allowedPaths.has(agent.worktreePath),
      )
    }
    if (merged.agentId) agents = agents.filter((agent) => agent.agentId === merged.agentId)
    if (merged.state) agents = agents.filter((agent) => agent.state === merged.state)
    if (merged.needsAttention) agents = agents.filter(agentNeedsAttention)
    if (agentFilterActive && agents.length === 0) continue
    workspaces.push({ ...ws, repos, agents })
  }

  const sorted = sortFleetWorkspaces(workspaces)
  return {
    generatedAt: fleet.generatedAt,
    workspaces: sorted,
    totals: computeFleetTotals(sorted),
  }
}

export function countAttentionAgents(fleet: FleetResponse): number {
  let count = 0
  for (const ws of fleet.workspaces) {
    for (const agent of ws.agents) {
      if (agentNeedsAttention(agent)) count += 1
    }
  }
  return count
}

export function buildFleetQuery(filters: Partial<FleetFilters>, limit?: number): string {
  const merged: FleetFilters = { ...DEFAULT_FLEET_FILTERS, ...filters }
  const search = new URLSearchParams()
  const since = merged.since.trim()
  if (since) search.set('since', since)
  if (merged.projectId) search.set('projectId', merged.projectId)
  if (merged.agentId) search.set('agentId', merged.agentId)
  if (merged.state) search.set('state', merged.state)
  if (merged.includeArchived) search.set('includeArchived', '1')
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    search.set('limit', String(Math.trunc(limit)))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export interface FleetStateCounts {
  total: number
  running: number
  idle: number
  failed: number
  attention: number
}

export function fleetAgentStateCounts(agents: FleetAgent[]): FleetStateCounts {
  const counts: FleetStateCounts = {
    total: agents.length,
    running: 0,
    idle: 0,
    failed: 0,
    attention: 0,
  }
  for (const agent of agents) {
    if (agent.state === 'running') counts.running += 1
    if (agent.state === 'idle') counts.idle += 1
    if (agent.state === 'failed' || agent.state === 'unknown') counts.failed += 1
    if (agentNeedsAttention(agent)) counts.attention += 1
  }
  return counts
}

export function fleetAgentStateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'idle':
      return '空闲'
    case 'exited':
      return '已退出'
    case 'failed':
      return '失败'
    case 'stopping':
      return '停止中'
    case 'stopped':
      return '已停止'
    case 'unknown':
      return '未知'
    default:
      return state || '未知'
  }
}

export function truncateSnippet(value: string | null | undefined, max = 200): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

export function worktreeBaseName(path: string | null | undefined): string {
  if (!path) return ''
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

export function dirtyLabel(dirty: boolean | null | undefined): string {
  if (dirty === true) return '有未提交改动'
  if (dirty === false) return '干净'
  return '未知'
}

export function collectFleetProjects(fleet: FleetResponse): Array<{ projectId: string; code: string }> {
  const seen = new Map<string, string>()
  for (const ws of fleet.workspaces) {
    for (const repo of ws.repos) {
      if (repo.projectId && !seen.has(repo.projectId)) {
        seen.set(repo.projectId, repo.code || repo.projectId)
      }
    }
  }
  return [...seen.entries()].map(([projectId, code]) => ({ projectId, code }))
}

export function collectFleetAgents(fleet: FleetResponse): Array<{ agentId: string; name: string }> {
  const seen = new Map<string, string>()
  for (const ws of fleet.workspaces) {
    for (const agent of ws.agents) {
      if (agent.agentId && !seen.has(agent.agentId)) {
        seen.set(agent.agentId, agent.agentName || agent.agentId)
      }
    }
  }
  return [...seen.entries()].map(([agentId, name]) => ({ agentId, name }))
}
