import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bot,
  Boxes,
  CircleStop,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Globe,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Workflow,
} from 'lucide-react'
import { PageDialog } from '../pages/ui'
import { useStudio, useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import { studioErrorText } from '../apiCore'
import { studioEventSource } from '../events'
import { agentSessionAction } from '../agents/agentApi'
import { canSendAgentMessage } from '../agents/agentModel'
import {
  CfEmpty,
  CfError,
  CfLoading,
  CfPill,
  CfSpinner,
  CfStat,
  type CfTone,
} from '../components/ui'
import { getFleet } from './fleetApi'
import BrowserDialog, { type FleetBrowserTarget } from './BrowserDialog'
import CreateWorkspaceDialog from './CreateWorkspaceDialog'
import { CleanupDialog, QuickMessageDialog, type QuickMessageTarget } from './FleetDialogs'
import {
  DEFAULT_FLEET_FILTERS,
  FLEET_AGENT_STATES,
  FLEET_SINCE_OPTIONS,
  agentNeedsAttention,
  attentionReasons,
  collectFleetAgents,
  collectFleetProjects,
  countAttentionAgents,
  dirtyLabel,
  emptyFleet,
  filterFleet,
  fleetAgentStateCounts,
  fleetAgentStateLabel,
  truncateSnippet,
  worktreeBaseName,
  type FleetAgent,
  type FleetFilters,
  type FleetResponse,
} from './fleetModel'

const FLEET_REFRESH_EVENTS = [
  'studio.agent.session',
  'studio.agent.message',
  'studio.collab.run',
  'studio.collab.task',
  'studio.collab.dispatch',
  'studio.collab.message',
  'studio.collab.gate',
  'studio.browser.session',
  'studio.browser.tab',
  'studio.fleet.updated',
  'studio.workspace.updated',
]

const FLEET_VIEW_STORAGE_KEY = 'matrix.studio.fleet.view.v1'

interface FleetViewSnapshot {
  filters: FleetFilters
  scrollTop: number
  anchorId: string | null
}

function readFleetViewSnapshot(): FleetViewSnapshot {
  const fallback: FleetViewSnapshot = {
    filters: { ...DEFAULT_FLEET_FILTERS },
    scrollTop: 0,
    anchorId: null,
  }
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.sessionStorage.getItem(FLEET_VIEW_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<FleetViewSnapshot>
    const stored = parsed.filters
    const since =
      typeof stored?.since === 'string' &&
      FLEET_SINCE_OPTIONS.some((option) => option.value === stored.since)
        ? stored.since
        : DEFAULT_FLEET_FILTERS.since
    const state =
      typeof stored?.state === 'string' &&
      FLEET_AGENT_STATES.includes(stored.state as (typeof FLEET_AGENT_STATES)[number])
        ? stored.state
        : DEFAULT_FLEET_FILTERS.state
    return {
      filters: {
        since,
        projectId: typeof stored?.projectId === 'string' ? stored.projectId : '',
        agentId: typeof stored?.agentId === 'string' ? stored.agentId : '',
        state,
        needsAttention:
          typeof stored?.needsAttention === 'boolean'
            ? stored.needsAttention
            : DEFAULT_FLEET_FILTERS.needsAttention,
        includeArchived:
          typeof stored?.includeArchived === 'boolean'
            ? stored.includeArchived
            : DEFAULT_FLEET_FILTERS.includeArchived,
      },
      scrollTop:
        typeof parsed.scrollTop === 'number' && Number.isFinite(parsed.scrollTop)
          ? Math.max(0, parsed.scrollTop)
          : 0,
      anchorId:
        typeof parsed.anchorId === 'string' && parsed.anchorId.trim()
          ? parsed.anchorId
          : null,
    }
  } catch {
    return fallback
  }
}

function stateTone(state: string): CfTone {
  if (state === 'running') return 'ok'
  if (state === 'starting' || state === 'stopping') return 'info'
  if (state === 'failed') return 'danger'
  if (state === 'idle' || state === 'unknown') return 'warn'
  return 'muted'
}

function dirtyTone(dirty: boolean | null): CfTone {
  if (dirty === true) return 'warn'
  if (dirty === false) return 'ok'
  return 'muted'
}

export default function FleetPage() {
  const actions = useStudioActions()
  const capabilities = useStudio((state) => state.capabilities)
  const workspacesEnabled = capabilities?.features?.workspaces === true
  const [initialView] = useState(readFleetViewSnapshot)
  const [filters, setFilters] = useState<FleetFilters>(() => ({ ...initialView.filters }))
  const [data, setData] = useState<FleetResponse>(() => emptyFleet())
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [optionProjects, setOptionProjects] = useState<Array<{ projectId: string; code: string }>>([])
  const [optionAgents, setOptionAgents] = useState<Array<{ agentId: string; name: string }>>([])
  const [stopBusyIds, setStopBusyIds] = useState<Record<string, boolean>>({})
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({})
  const [quickTarget, setQuickTarget] = useState<QuickMessageTarget | null>(null)
  const [cleanupTarget, setCleanupTarget] = useState<{ id: string; name: string } | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [browserTarget, setBrowserTarget] = useState<FleetBrowserTarget | null>(null)
  const [filtersStuck, setFiltersStuck] = useState(false)
  const [restoredWorkspaceId, setRestoredWorkspaceId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const filtersRef = useRef(filters)
  const persistFrameRef = useRef<number | null>(null)
  const restoreTimerRef = useRef<number | null>(null)
  const restorePendingRef = useRef(true)
  const requestSeq = useRef(0)
  const stopBusyRef = useRef<Set<string>>(new Set())
  filtersRef.current = filters

  const persistFleetView = useCallback(() => {
    if (typeof window === 'undefined') return
    const scroller = scrollRef.current
    if (!scroller) return
    const scrollerRect = scroller.getBoundingClientRect()
    const anchor = Array.from(
      scroller.querySelectorAll<HTMLElement>('[data-fleet-workspace]'),
    ).find((node) => {
      const rect = node.getBoundingClientRect()
      return rect.bottom > scrollerRect.top + 64 && rect.top < scrollerRect.bottom
    })
    const snapshot: FleetViewSnapshot = {
      filters: { ...filtersRef.current },
      scrollTop: Math.max(0, scroller.scrollTop),
      anchorId: anchor?.dataset.fleetWorkspace ?? null,
    }
    try {
      window.sessionStorage.setItem(FLEET_VIEW_STORAGE_KEY, JSON.stringify(snapshot))
    } catch {
      // Session storage is an enhancement; in-memory navigation still works.
    }
  }, [])

  useEffect(
    () => () => {
      if (persistFrameRef.current != null) {
        window.cancelAnimationFrame(persistFrameRef.current)
      }
      if (restoreTimerRef.current != null) {
        window.clearTimeout(restoreTimerRef.current)
      }
      if (!restorePendingRef.current) persistFleetView()
    },
    [persistFleetView],
  )

  const loadFleet = useCallback(
    async (quiet = false) => {
      const seq = ++requestSeq.current
      if (quiet) setRefreshing(true)
      else setLoading(true)
      try {
        const result = await getFleet(filters, 100)
        if (seq !== requestSeq.current) return
        setData(result)
        setLoaded(true)
        setError(null)
        setOptionProjects((current) => {
          const map = new Map(current.map((item) => [item.projectId, item]))
          for (const item of collectFleetProjects(result)) map.set(item.projectId, item)
          return [...map.values()]
        })
        setOptionAgents((current) => {
          const map = new Map(current.map((item) => [item.agentId, item]))
          for (const item of collectFleetAgents(result)) map.set(item.agentId, item)
          return [...map.values()]
        })
      } catch (caught) {
        if (seq !== requestSeq.current) return
        setError(studioErrorText(caught))
        setLoaded(true)
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [filters],
  )

  const loadFleetRef = useRef(loadFleet)
  loadFleetRef.current = loadFleet

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadFleet(false)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [loadFleet])

  // Real-time throttled refresh on agent / collab / browser / workspace events.
  useEffect(() => {
    let timer: number | null = null
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void loadFleetRef.current(true)
      }, 550)
    }
    const unsubscribe = studioEventSource.subscribe(() => schedule(), {
      types: FLEET_REFRESH_EVENTS,
      onOpen: (reconnected) => {
        if (reconnected) schedule()
      },
      onResync: () => schedule(),
    })
    return () => {
      unsubscribe()
      if (timer != null) window.clearTimeout(timer)
    }
  }, [])

  const filtered = useMemo(() => filterFleet(data, filters), [data, filters])
  const attentionCount = useMemo(() => countAttentionAgents(filtered), [filtered])
  const hasActiveFilters = Boolean(
    filters.since !== DEFAULT_FLEET_FILTERS.since ||
      filters.projectId ||
      filters.agentId ||
      filters.state ||
      filters.needsAttention ||
      filters.includeArchived,
  )
  const firstRunEmpty =
    loaded &&
    !error &&
    !hasActiveFilters &&
    data.workspaces.length === 0 &&
    filtered.workspaces.length === 0

  useLayoutEffect(() => {
    if (!restorePendingRef.current || !loaded || loading) return
    const scroller = scrollRef.current
    if (!scroller) return
    restorePendingRef.current = false
    const anchor = initialView.anchorId
      ? Array.from(
          scroller.querySelectorAll<HTMLElement>('[data-fleet-workspace]'),
        ).find((node) => node.dataset.fleetWorkspace === initialView.anchorId)
      : null
    if (anchor) {
      const scrollerRect = scroller.getBoundingClientRect()
      const anchorRect = anchor.getBoundingClientRect()
      const toolbarHeight =
        scroller.querySelector<HTMLElement>('.cf-filters')?.getBoundingClientRect().height ?? 0
      scroller.scrollTop = Math.max(
        0,
        scroller.scrollTop + anchorRect.top - scrollerRect.top - toolbarHeight - 12,
      )
      setRestoredWorkspaceId(initialView.anchorId)
      restoreTimerRef.current = window.setTimeout(() => {
        restoreTimerRef.current = null
        setRestoredWorkspaceId(null)
      }, 1800)
    } else {
      scroller.scrollTop = initialView.scrollTop
    }
    setFiltersStuck(scroller.scrollTop > 8)
  }, [filtered.workspaces.length, initialView, loaded, loading])

  const patchFilters = (patch: Partial<FleetFilters>) => {
    restorePendingRef.current = false
    setRestoredWorkspaceId(null)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    setFilters((current) => ({ ...current, ...patch }))
  }

  const resetFilters = () => {
    restorePendingRef.current = false
    setRestoredWorkspaceId(null)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    setFilters({ ...DEFAULT_FLEET_FILTERS })
  }

  useEffect(() => {
    if (!restorePendingRef.current) persistFleetView()
  }, [filters, persistFleetView])

  const handleFleetScroll = () => {
    const scroller = scrollRef.current
    if (!scroller) return
    const stuck = scroller.scrollTop > 8
    setFiltersStuck((current) => (current === stuck ? current : stuck))
    if (restorePendingRef.current || persistFrameRef.current != null) return
    persistFrameRef.current = window.requestAnimationFrame(() => {
      persistFrameRef.current = null
      persistFleetView()
    })
  }

  const stopAgent = async (agent: FleetAgent) => {
    if (stopBusyRef.current.has(agent.sessionId)) return
    stopBusyRef.current.add(agent.sessionId)
    setStopBusyIds((current) => ({ ...current, [agent.sessionId]: true }))
    setStopErrors((current) => {
      const next = { ...current }
      delete next[agent.sessionId]
      return next
    })
    try {
      await agentSessionAction(agent.sessionId, { action: 'stop' })
      actions.showToast(
        '已请求停止',
        `${agent.agentName} · ${agent.title || agent.sessionId}`,
        'ok',
      )
      void loadFleet(true)
    } catch (caught) {
      setStopErrors((current) => ({
        ...current,
        [agent.sessionId]: studioErrorText(caught),
      }))
    } finally {
      stopBusyRef.current.delete(agent.sessionId)
      setStopBusyIds((current) => {
        const next = { ...current }
        delete next[agent.sessionId]
        return next
      })
    }
  }

  const renderAgent = (agent: FleetAgent) => {
    const attention = agentNeedsAttention(agent)
    const reasons = attentionReasons(agent)
    const sendable = canSendAgentMessage(agent.state)
    const stoppable = ['starting', 'running', 'idle'].includes(agent.state)
    return (
      <article
        key={agent.sessionId}
        className={`cf-agent-card ${attention ? 'needs-attention' : ''}`}
        aria-label={`${agent.agentName} · ${agent.title || agent.sessionId}`}
      >
        <div className="cf-agent-main">
          <div className="cf-agent-head">
            <span className="cf-avatar" aria-hidden="true">
              <Bot size={15} />
            </span>
            <div className="cf-agent-title">
              <div className="cf-row-wrap">
                <b>{agent.agentName}</b>
                <small className="cf-mono cf-muted">{agent.agentId}</small>
                <CfPill tone={stateTone(agent.state)}>{fleetAgentStateLabel(agent.state)}</CfPill>
                <CfPill tone="muted">{agent.mode === 'terminal' ? '终端' : 'Chat'}</CfPill>
                {agent.model ? <CfPill tone="info">{agent.model}</CfPill> : null}
                {agent.unread ? <CfPill tone="warn">未读</CfPill> : null}
                {attention ? (
                  <CfPill tone="warn" title={reasons.join(' · ')}>
                    需要关注{reasons.length ? ` · ${reasons[0]}` : ''}
                  </CfPill>
                ) : null}
              </div>
              <span className="cf-agent-session-title">
                {agent.title || '未命名会话'}{' '}
                <small className="cf-mono cf-muted">{agent.sessionId}</small>
              </span>
            </div>
          </div>
          <div className="cf-agent-meta">
            <span className="cf-meta-item" title={agent.worktreePath ?? ''}>
              <GitBranch size={13} aria-hidden="true" />
              <code>{agent.worktreePath ? worktreeBaseName(agent.worktreePath) : '无工作树信息'}</code>
            </span>
            <span className="cf-meta-item">
              最后活动：{agent.updatedAt ? formatRelativeTime(agent.updatedAt) : '—'}
            </span>
            {agent.role ? <span className="cf-meta-item">Run 角色：{agent.role}</span> : null}
          </div>
          {agent.lastUserMessage || agent.lastAssistantMessage ? (
            <div className="cf-agent-snippets">
              {agent.lastUserMessage ? (
                <p>
                  <b>用户</b>
                  <span>{truncateSnippet(agent.lastUserMessage)}</span>
                </p>
              ) : null}
              {agent.lastAssistantMessage ? (
                <p>
                  <b>助手</b>
                  <span>{truncateSnippet(agent.lastAssistantMessage)}</span>
                </p>
              ) : null}
            </div>
          ) : (
            <p className="cf-muted cf-agent-no-msg">暂无消息摘要</p>
          )}
        </div>
        <div className="cf-agent-actions">
          <button
            type="button"
            className="btn cf-btn-sm primary"
            onClick={() => actions.openAgentSession(agent.sessionId)}
          >
            <MessageSquare size={13} aria-hidden="true" />
            打开会话
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() =>
              setQuickTarget({
                sessionId: agent.sessionId,
                title: agent.title,
                agentName: agent.agentName,
                state: agent.state,
              })
            }
            disabled={!sendable}
            title={sendable ? '快速发送消息' : '会话已结束，无法发送消息'}
          >
            <Send size={13} aria-hidden="true" />
            发消息
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void stopAgent(agent)}
            disabled={!stoppable || Boolean(stopBusyIds[agent.sessionId])}
            title={stoppable ? '停止 Agent 进程' : '当前状态不可停止'}
            aria-describedby={
              stopErrors[agent.sessionId] ? `fleet-stop-error-${agent.sessionId}` : undefined
            }
          >
            {stopBusyIds[agent.sessionId] ? (
              <Loader2 size={13} className="page-spin" aria-hidden="true" />
            ) : (
              <CircleStop size={13} aria-hidden="true" />
            )}
            停止
          </button>
          {agent.runId ? (
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => actions.openCollabRun(agent.runId ?? null)}
              title="打开所属 Collab Run"
            >
              <Workflow size={13} aria-hidden="true" />
              协作 Run
            </button>
          ) : null}
        </div>
        {stopErrors[agent.sessionId] ? (
          <div
            className="cf-agent-feedback"
            id={`fleet-stop-error-${agent.sessionId}`}
            role="alert"
          >
            <CfError
              message={`未能停止「${agent.title || agent.sessionId}」：${stopErrors[agent.sessionId]}`}
            />
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void stopAgent(agent)}
              disabled={!stoppable || Boolean(stopBusyIds[agent.sessionId])}
            >
              重试停止
            </button>
          </div>
        ) : null}
      </article>
    )
  }

  return (
    <>
      <PageDialog className="preferences cf-preferences" title="Agent 舰队">
        <div className="modal-body">
          <div className="cf-page">
            <header className="cf-topbar">
              <button
                type="button"
                className="btn cf-back"
                onClick={actions.closePage}
                title="返回会话"
              >
                <ArrowLeft size={15} aria-hidden="true" />
                返回
              </button>
              <div className="cf-topbar-title">
                <h2>Agent 舰队</h2>
                <span className="cf-muted">
                  {data.generatedAt ? `更新于 ${formatRelativeTime(data.generatedAt)}` : '跨工作区实时总览'}
                </span>
              </div>
              <div className="cf-topbar-actions">
                {refreshing ? <CfSpinner label="同步中" /> : null}
                {workspacesEnabled ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      persistFleetView()
                      actions.openPage('workspaces')
                    }}
                  >
                    <FolderGit2 size={14} aria-hidden="true" />
                    工作区
                  </button>
                ) : null}
                {workspacesEnabled && !firstRunEmpty ? (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setCreateOpen(true)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    新建工作区
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  onClick={() => void loadFleet(true)}
                  disabled={loading || refreshing}
                >
                  <RefreshCw
                    size={14}
                    className={loading || refreshing ? 'page-spin' : undefined}
                    aria-hidden="true"
                  />
                  刷新
                </button>
              </div>
            </header>

            <div
              className="cf-scroll cf-content"
              data-page="fleet"
              ref={scrollRef}
              onScroll={handleFleetScroll}
            >
              {!firstRunEmpty ? (
              <div
                className="cf-toolbar cf-filters"
                data-stuck={filtersStuck ? 'true' : undefined}
                role="search"
                aria-label="舰队筛选"
              >
                <label className="cf-filter">
                  <span>时间范围</span>
                  <select
                    className="cf-select"
                    value={filters.since}
                    onChange={(event) => patchFilters({ since: event.target.value })}
                  >
                    {FLEET_SINCE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="cf-filter">
                  <span>项目</span>
                  <select
                    className="cf-select"
                    value={filters.projectId}
                    onChange={(event) => patchFilters({ projectId: event.target.value })}
                  >
                    <option value="">全部项目</option>
                    {optionProjects.map((project) => (
                      <option key={project.projectId} value={project.projectId}>
                        {project.code} · {project.projectId}
                      </option>
                    ))}
                    {filters.projectId &&
                    !optionProjects.some((item) => item.projectId === filters.projectId) ? (
                      <option value={filters.projectId}>{filters.projectId}</option>
                    ) : null}
                  </select>
                </label>
                <label className="cf-filter">
                  <span>Agent</span>
                  <select
                    className="cf-select"
                    value={filters.agentId}
                    onChange={(event) => patchFilters({ agentId: event.target.value })}
                  >
                    <option value="">全部 Agent</option>
                    {optionAgents.map((agent) => (
                      <option key={agent.agentId} value={agent.agentId}>
                        {agent.name} · {agent.agentId}
                      </option>
                    ))}
                    {filters.agentId &&
                    !optionAgents.some((item) => item.agentId === filters.agentId) ? (
                      <option value={filters.agentId}>{filters.agentId}</option>
                    ) : null}
                  </select>
                </label>
                <label className="cf-filter">
                  <span>状态</span>
                  <select
                    className="cf-select"
                    value={filters.state}
                    onChange={(event) => patchFilters({ state: event.target.value })}
                  >
                    <option value="">全部状态</option>
                    {FLEET_AGENT_STATES.map((state) => (
                      <option key={state} value={state}>
                        {fleetAgentStateLabel(state)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="cf-check cf-filter-toggle">
                  <input
                    type="checkbox"
                    checked={filters.needsAttention}
                    onChange={(event) => patchFilters({ needsAttention: event.target.checked })}
                  />
                  只看需要关注
                </label>
                <label className="cf-check cf-filter-toggle">
                  <input
                    type="checkbox"
                    checked={filters.includeArchived}
                    onChange={(event) => patchFilters({ includeArchived: event.target.checked })}
                  />
                  包含归档工作区
                </label>
                {hasActiveFilters ? (
                  <button type="button" className="btn cf-btn-sm" onClick={resetFilters}>
                    重置筛选
                  </button>
                ) : null}
                {restoredWorkspaceId ? (
                  <span className="cf-restore-note" role="status">
                    已恢复筛选和上次位置
                  </span>
                ) : null}
              </div>
              ) : null}

              {!firstRunEmpty ? (
              <div className="cf-stats cf-fleet-stats">
                <CfStat label="工作区" value={filtered.totals.workspaces} hint={`总计 ${data.workspaces.length} 个`} />
                <CfStat label="活跃 Agent" value={filtered.totals.activeAgents} hint="非终态会话" />
                <CfStat label="运行中" value={filtered.totals.runningAgents} hint="正在执行" />
                <CfStat label="开放协作 Run" value={filtered.totals.openRuns} hint="未完成/未取消" />
                <CfStat
                  label="需要关注"
                  value={attentionCount}
                  hint={attentionCount > 0 ? '已优先排列' : '暂无'}
                />
              </div>
              ) : null}

              {error ? (
                <div className="cf-inline-alert" role="alert">
                  <CfError message={`加载舰队失败：${error}`} />
                  <button type="button" className="btn cf-btn-sm" onClick={() => void loadFleet(false)}>
                    重试
                  </button>
                </div>
              ) : null}

              {loading && !loaded ? <CfLoading label="正在加载舰队总览…" /> : null}

              {loaded && filtered.workspaces.length === 0 && !error ? (
                <CfEmpty
                  icon={<Boxes size={26} aria-hidden="true" />}
                  title={hasActiveFilters ? '没有符合筛选条件的工作区' : '还没有工作区'}
                  description={
                    hasActiveFilters
                      ? '尝试放宽时间范围、清除项目/Agent/状态筛选，或取消“只看需要关注”。'
                      : '创建第一个工作区，开始管理 Agent 会话与协作 Run。'
                  }
                  action={
                    hasActiveFilters ? (
                      <button type="button" className="btn" onClick={resetFilters}>
                        重置筛选
                      </button>
                    ) : workspacesEnabled ? (
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => setCreateOpen(true)}
                      >
                        <Plus size={14} aria-hidden="true" />
                        新建工作区
                      </button>
                    ) : null
                  }
                />
              ) : null}

              {filtered.workspaces.length > 0 ? (
                <div className="cf-ws-list">
                  {filtered.workspaces.map((ws) => {
                    const counts = fleetAgentStateCounts(ws.agents)
                    return (
                      <section
                        key={ws.id}
                        className={`cf-ws-card ${counts.attention > 0 ? 'has-attention' : ''}`}
                        aria-label={`工作区 ${ws.name}`}
                        data-fleet-workspace={ws.id}
                        data-restored={restoredWorkspaceId === ws.id ? 'true' : undefined}
                      >
                        <header className="cf-ws-head">
                          <div className="cf-ws-title">
                            <span className="cf-avatar" aria-hidden="true">
                              <Boxes size={16} />
                            </span>
                            <div className="stack">
                              <div className="cf-row-wrap">
                                <h3>{ws.name}</h3>
                                <CfPill tone={ws.kind === 'workspace' ? 'info' : 'muted'}>
                                  {ws.kind === 'workspace' ? '工作区' : ws.kind || '空间'}
                                </CfPill>
                                {ws.archived ? <CfPill tone="muted">已归档</CfPill> : null}
                                {counts.attention > 0 ? (
                                  <CfPill tone="warn">{counts.attention} 个需要关注</CfPill>
                                ) : null}
                              </div>
                              <small className="cf-muted">
                                <span className="cf-mono">{ws.id}</span> · 更新于{' '}
                                {ws.updatedAt ? formatRelativeTime(ws.updatedAt) : '—'}
                              </small>
                            </div>
                          </div>
                          <div className="cf-ws-head-right">
                            <div className="cf-row-wrap cf-ws-counts">
                              <CfPill tone={counts.running > 0 ? 'ok' : 'muted'}>
                                {counts.running} 运行中
                              </CfPill>
                              <CfPill tone={counts.idle > 0 ? 'warn' : 'muted'}>
                                {counts.idle} 空闲
                              </CfPill>
                              {counts.failed > 0 ? (
                                <CfPill tone="danger">{counts.failed} 失败/未知</CfPill>
                              ) : null}
                              <CfPill tone="muted">{ws.repos.length} 仓库</CfPill>
                              {ws.browsers.length > 0 ? (
                                <CfPill tone="info">{ws.browsers.length} 浏览器</CfPill>
                              ) : null}
                              {ws.collabRuns.length > 0 ? (
                                <CfPill tone="info">{ws.collabRuns.length} Run</CfPill>
                              ) : null}
                            </div>
                            <div className="cf-row-wrap cf-ws-actions">
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => {
                                  persistFleetView()
                                  actions.openWorkspace(ws.id)
                                }}
                                disabled={!workspacesEnabled}
                                title={
                                  workspacesEnabled
                                    ? '打开工作区详情'
                                    : '当前后端未启用工作区能力（capabilities.workspaces=false）'
                                }
                              >
                                <FolderOpen size={13} aria-hidden="true" />
                                打开工作区
                              </button>
                              {workspacesEnabled ? (
                                <button
                                  type="button"
                                  className="btn cf-btn-sm"
                                  onClick={() => setCleanupTarget({ id: ws.id, name: ws.name })}
                                  title="预览并清理受控工作树"
                                >
                                  <Trash2 size={13} aria-hidden="true" />
                                  清理
                                </button>
                              ) : null}
                            </div>
                          </div>
                        </header>

                        {ws.agents.length > 0 ? (
                          <div className="cf-agent-list">
                            {ws.agents.map((agent) => renderAgent(agent))}
                          </div>
                        ) : (
                          <p className="cf-ws-empty-line">该工作区暂无活跃 Agent 会话</p>
                        )}

                        {ws.repos.length > 0 ? (
                          <div className="cf-repo-table" role="table" aria-label={`${ws.name} 仓库工作树`}>
                            <div className="cf-repo-row cf-repo-row--head" role="row">
                              <span role="columnheader">项目 / 分支</span>
                              <span role="columnheader">工作树</span>
                              <span role="columnheader">状态</span>
                              <span role="columnheader">会话</span>
                            </div>
                            {ws.repos.map((repo) => (
                              <div
                                className="cf-repo-row"
                                role="row"
                                key={`${repo.projectId}:${repo.worktreeId ?? repo.worktreePath ?? repo.path}`}
                              >
                                <div className="cf-repo-cell" role="cell">
                                  <b>{repo.code || repo.projectId}</b>
                                  <span className="cf-repo-branch">
                                    <GitBranch size={12} aria-hidden="true" />
                                    <code>{repo.branch || 'HEAD'}</code>
                                    {repo.baseRef ? (
                                      <small className="cf-muted">← {repo.baseRef}</small>
                                    ) : null}
                                  </span>
                                </div>
                                <div className="cf-repo-cell cf-repo-path" role="cell" title={repo.worktreePath || repo.path}>
                                  <code>{repo.worktreePath || repo.path || '—'}</code>
                                  {repo.path && repo.worktreePath && repo.path !== repo.worktreePath ? (
                                    <small className="cf-muted">主路径 {repo.path}</small>
                                  ) : null}
                                </div>
                                <div className="cf-repo-cell cf-repo-status" role="cell">
                                  <CfPill tone={dirtyTone(repo.dirty)}>{dirtyLabel(repo.dirty)}</CfPill>
                                  {repo.stale ? <CfPill tone="warn">数据可能过期</CfPill> : null}
                                  {repo.ahead != null || repo.behind != null ? (
                                    <small className="cf-mono">
                                      ↑{repo.ahead ?? 0} ↓{repo.behind ?? 0}
                                    </small>
                                  ) : null}
                                  {repo.ports.length > 0 ? (
                                    <small className="cf-muted">端口 {repo.ports.join(', ')}</small>
                                  ) : null}
                                </div>
                                <div className="cf-repo-cell" role="cell">
                                  {repo.activeSessionIds.length > 0 ? (
                                    <div className="cf-row-wrap">
                                      {repo.activeSessionIds.slice(0, 3).map((sessionId) => (
                                        <button
                                          key={sessionId}
                                          type="button"
                                          className="cf-link-btn cf-mono"
                                          onClick={() => actions.openAgentSession(sessionId)}
                                          title={`打开 Agent 会话 ${sessionId}`}
                                        >
                                          {sessionId}
                                        </button>
                                      ))}
                                      {repo.activeSessionIds.length > 3 ? (
                                        <small className="cf-muted">
                                          +{repo.activeSessionIds.length - 3}
                                        </small>
                                      ) : null}
                                    </div>
                                  ) : (
                                    <small className="cf-muted">无活跃会话</small>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {ws.browsers.length > 0 || ws.collabRuns.length > 0 ? (
                          <div className="cf-ws-extras">
                            {ws.browsers.map((browser) => (
                              <button
                                key={browser.browserId}
                                type="button"
                                className="cf-chip-btn"
                                onClick={() =>
                                  setBrowserTarget({
                                    ...browser,
                                    workspaceId: ws.id,
                                    workspaceName: ws.name,
                                  })
                                }
                                title={`浏览器：${browser.url || browser.browserId}`}
                              >
                                <Globe size={13} aria-hidden="true" />
                                <span className="cf-ellipsis">
                                  {browser.title || browser.url || browser.browserId}
                                </span>
                                <small>{browser.runtime === 'managed' ? '托管' : '系统'}</small>
                              </button>
                            ))}
                            {ws.collabRuns.map((run) => (
                              <button
                                key={run.runId}
                                type="button"
                                className="cf-chip-btn"
                                onClick={() => actions.openCollabRun(run.runId)}
                                title={`打开 Collab Run：${run.title}`}
                              >
                                <Workflow size={13} aria-hidden="true" />
                                <span className="cf-ellipsis">{run.title || run.runId}</span>
                                <small>
                                  {run.openTasks} 待办 · {run.activeWorkers} Worker
                                </small>
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </section>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </PageDialog>

      {quickTarget ? (
        <QuickMessageDialog
          target={quickTarget}
          onClose={() => setQuickTarget(null)}
          onSent={() => void loadFleet(true)}
        />
      ) : null}
      {cleanupTarget ? (
        <CleanupDialog
          workspaceId={cleanupTarget.id}
          workspaceName={cleanupTarget.name}
          onClose={() => setCleanupTarget(null)}
          onDone={() => void loadFleet(true)}
        />
      ) : null}
      {createOpen ? (
        <CreateWorkspaceDialog
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            setCreateOpen(false)
            void loadFleet(true)
          }}
        />
      ) : null}
      {browserTarget ? (
        <BrowserDialog
          browser={browserTarget}
          onClose={() => setBrowserTarget(null)}
          onBrowserClosed={() => void loadFleet(true)}
        />
      ) : null}
    </>
  )
}
