import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  CircleStop,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  UserCog,
} from 'lucide-react'
import { PageDialog } from '../pages/ui'
import { useStudio, useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import { studioErrorText } from '../apiCore'
import { studioEventSource } from '../events'
import {
  CfEmpty,
  CfError,
  CfLoading,
  CfPill,
  CfSpinner,
  type CfTone,
} from '../components/ui'
import { listWorkspaces } from '../fleet/fleetApi'
import AgentLaunchDialog from './AgentLaunchDialog'
import AgentProfilesDialog from './AgentProfilesDialog'
import AgentSessionView from './AgentSessionView'
import {
  AGENT_SESSION_STATES,
  DEFAULT_AGENT_SESSION_FILTERS,
  agentCapabilitySummary,
  agentDisplayName,
  agentModeLabel,
  agentSessionTitle,
  agentStateLabel,
  agentStateTone,
  authStateLabel,
  buildAgentSessionsQuery,
  canStopAgentSession,
  filterAgentSessions,
  runtimeStatus,
  sessionNeedsAttention,
  type AgentSession,
  type AgentSessionFilters,
} from './agentModel'
import { agentStore, useAgentStore } from './agentStore'

function toneOf(state: string): CfTone {
  return agentStateTone(state)
}

function sourceLabel(source: string): string {
  if (source === 'builtin') return '内置'
  if (source === 'custom') return '自定义'
  return source || '内置'
}

function refreshAllData(): void {
  void agentStore.loadRuntimes({ refresh: true }).catch(() => undefined)
  void agentStore.loadSessions(undefined, { quiet: true }).catch(() => undefined)
}

function probeAllData(): void {
  void agentStore.probeRuntimes().catch(() => undefined)
}

export default function AgentsPage() {
  const actions = useStudioActions()
  const studioSpaces = useStudio((state) => state.spaces)
  const agentSessionId = useStudio((state) => state.agentSessionId)
  const store = useAgentStore((state) => state)
  const [workspaceOptions, setWorkspaceOptions] = useState<Array<{ id: string; name: string }>>([])
  const [launchOpen, setLaunchOpen] = useState(false)
  const [launchAgentId, setLaunchAgentId] = useState<string | undefined>(undefined)
  const [profilesOpen, setProfilesOpen] = useState(false)
  const [filters, setFilters] = useState<AgentSessionFilters>(() => ({
    ...DEFAULT_AGENT_SESSION_FILTERS,
    ...agentStore.getState().sessionFilters,
  }))
  const [stopBusyIds, setStopBusyIds] = useState<Record<string, boolean>>({})
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({})
  const filterQueryKey = buildAgentSessionsQuery(filters, 0)
  const lastFilterQueryRef = useRef(filterQueryKey)
  const refreshTimerRef = useRef<number | null>(null)
  const stopBusyRef = useRef<Set<string>>(new Set())
  const openActionRefs = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    void agentStore.loadRuntimes().catch(() => undefined)
    void agentStore.loadSessions(filters).catch(() => undefined)
    void listWorkspaces(false)
      .then((items) => {
        const map = new Map(items.map((item) => [item.id, item.name]))
        for (const space of studioSpaces) {
          if (!map.has(space.id)) map.set(space.id, space.name)
        }
        setWorkspaceOptions([...map.entries()].map(([id, name]) => ({ id, name })))
      })
      .catch(() => {
        setWorkspaceOptions(studioSpaces.map((space) => ({ id: space.id, name: space.name })))
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once on mount; filters applied below
  }, [])

  useEffect(() => {
    if (lastFilterQueryRef.current === filterQueryKey) return
    lastFilterQueryRef.current = filterQueryKey
    const timer = window.setTimeout(() => {
      void agentStore.loadSessions(filters).catch(() => undefined)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [filterQueryKey, filters])

  const scheduleListRefresh = useCallback(() => {
    if (refreshTimerRef.current != null) window.clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null
      void agentStore.loadSessions(undefined, { quiet: true }).catch(() => undefined)
    }, 350)
  }, [])

  useEffect(() => {
    const unsubscribe = studioEventSource.subscribe(
      (frame) => {
        agentStore.handleStreamEvent(frame)
        if (frame.type === 'studio.agent.session' || frame.type === 'studio.agent.message') {
          scheduleListRefresh()
        }
      },
      {
        types: ['studio.agent.session', 'studio.agent.message'],
        onOpen: (reconnected) => {
          if (reconnected) scheduleListRefresh()
        },
        onResync: () => {
          scheduleListRefresh()
          void agentStore.loadRuntimes({ quiet: true }).catch(() => undefined)
        },
      },
    )
    return () => {
      unsubscribe()
      if (refreshTimerRef.current != null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [scheduleListRefresh])

  // Fallback polling for the list when the page is visible.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (agentSessionId) return
      void agentStore.loadSessions(undefined, { quiet: true }).catch(() => undefined)
    }, 7000)
    return () => window.clearInterval(timer)
  }, [agentSessionId])

  const filteredSessions = useMemo(
    () => filterAgentSessions(store.sessions, filters),
    [store.sessions, filters],
  )
  const filtersApplied = filterQueryKey === buildAgentSessionsQuery(store.sessionFilters, 0)

  const agentFilterOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const runtime of store.runtimes) map.set(runtime.agentId, runtime.displayName)
    for (const session of store.sessions) {
      if (session.agentId && !map.has(session.agentId)) map.set(session.agentId, session.agentId)
    }
    return [...map.entries()].map(([agentId, name]) => ({ agentId, name }))
  }, [store.runtimes, store.sessions])

  const refreshAll = refreshAllData
  const probeAll = probeAllData

  const openLaunch = (agentId?: string) => {
    setLaunchAgentId(agentId)
    setLaunchOpen(true)
  }

  const stopSession = async (session: AgentSession) => {
    if (stopBusyRef.current.has(session.id)) return
    stopBusyRef.current.add(session.id)
    setStopBusyIds((current) => ({ ...current, [session.id]: true }))
    setStopErrors((current) => {
      const next = { ...current }
      delete next[session.id]
      return next
    })
    try {
      await agentStore.stop(session.id)
      actions.showToast('已请求停止', agentSessionTitle(session), 'ok')
      scheduleListRefresh()
    } catch (caught) {
      setStopErrors((current) => ({
        ...current,
        [session.id]: studioErrorText(caught),
      }))
    } finally {
      stopBusyRef.current.delete(session.id)
      setStopBusyIds((current) => {
        const next = { ...current }
        delete next[session.id]
        return next
      })
    }
  }

  const loadMoreSessions = async () => {
    const appended = await agentStore.loadMoreSessions()
    if (appended.length === 0 || agentStore.getState().sessionsNextCursor) return
    window.requestAnimationFrame(() => {
      openActionRefs.current.get(appended[0].id)?.focus()
    })
  }

  if (agentSessionId) {
    return (
      <PageDialog className="preferences cf-preferences" title="Agent 会话">
        <div className="modal-body">
          <div className="cf-page">
            <AgentSessionView sessionId={agentSessionId} />
          </div>
        </div>
      </PageDialog>
    )
  }

  return (
    <>
      <PageDialog className="preferences cf-preferences" title="Agents">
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
                <h2>Agents</h2>
                <span className="cf-muted">
                  本机 Agent CLI 目录 · 一等会话 · Chat / 终端双形态
                </span>
              </div>
              <div className="cf-topbar-actions">
                {store.sessionsLoading || store.runtimesLoading ? (
                  <CfSpinner label="加载中" />
                ) : null}
                <button
                  type="button"
                  className="btn"
                  onClick={() => setProfilesOpen(true)}
                  title="管理 Agent 配置档案（主目录、环境变量引用、凭据引用与默认项）"
                >
                  <UserCog size={14} aria-hidden="true" />
                  配置档案
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={probeAll}
                  disabled={store.runtimesLoading}
                  title="强制重新探测本机 Agent CLI"
                >
                  <RefreshCw
                    size={14}
                    className={store.runtimesLoading ? 'page-spin' : undefined}
                    aria-hidden="true"
                  />
                  重新探测
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => openLaunch()}
                  title="启动一个新的 Agent 会话"
                >
                  <Play size={14} aria-hidden="true" />
                  启动 Agent
                </button>
              </div>
            </header>

            <div className="cf-scroll cf-content" data-page="agents">
              <section className="cf-section" aria-label="Agent 运行时目录">
                <div className="between cf-section-head">
                  <div>
                    <h3>本机 Agent 目录</h3>
                    <p className="cf-muted">
                      自动探测已安装的 CLI、版本、认证状态与能力；缺失的运行时显示安装提示，不会自动安装或执行仓库内文件。
                      {store.runtimesRefreshedAt
                        ? ` 最近探测：${formatRelativeTime(store.runtimesRefreshedAt)}。`
                        : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn cf-btn-sm"
                    onClick={refreshAll}
                    disabled={store.runtimesLoading}
                  >
                    <RefreshCw
                      size={13}
                      className={store.runtimesLoading ? 'page-spin' : undefined}
                      aria-hidden="true"
                    />
                    刷新目录
                  </button>
                </div>
                {store.runtimesError ? (
                  <CfError message={`加载 Agent 目录失败：${store.runtimesError}`} />
                ) : null}
                {store.runtimesLoading && store.runtimes.length === 0 ? (
                  <CfLoading label="正在探测本机 Agent CLI…" />
                ) : null}
                {!store.runtimesLoading && store.runtimes.length === 0 && !store.runtimesError ? (
                  <CfEmpty
                    icon={<Bot size={26} aria-hidden="true" />}
                    title="未发现可用的 Agent 运行时"
                    description="请确认已安装任一受支持的 CLI（Pi / DeepSeek Harness / OpenCode / Claude Code / Codex / Gemini CLI）并位于 PATH，然后点击“重新探测”。"
                    action={
                      <button type="button" className="btn" onClick={probeAll}>
                        <RefreshCw size={14} aria-hidden="true" />
                        重新探测
                      </button>
                    }
                  />
                ) : null}
                {store.runtimes.length > 0 ? (
                  <div className="cf-runtime-grid">
                    {store.runtimes.map((runtime) => {
                      const status = runtimeStatus(runtime)
                      return (
                        <article
                          key={runtime.agentId}
                          className={`cf-runtime-card ${status.available ? '' : 'is-unavailable'}`}
                        >
                          <header className="between">
                            <div className="cf-row-wrap">
                              <span className="cf-avatar" aria-hidden="true">
                                <Bot size={15} />
                              </span>
                              <b>{runtime.displayName}</b>
                              <small className="cf-mono cf-muted">{runtime.agentId}</small>
                            </div>
                            <CfPill tone={status.available ? 'ok' : 'warn'}>
                              {status.label}
                            </CfPill>
                          </header>
                          <div className="cf-row-wrap">
                            <CfPill tone="muted">{sourceLabel(runtime.source)}</CfPill>
                            {runtime.version ? (
                              <CfPill tone="muted">v{runtime.version}</CfPill>
                            ) : null}
                            <CfPill
                              tone={
                                runtime.authState === 'ready'
                                  ? 'ok'
                                  : runtime.authState === 'needs_login'
                                    ? 'warn'
                                    : 'muted'
                              }
                            >
                              认证：{authStateLabel(runtime.authState)}
                            </CfPill>
                            {!runtime.enabled ? <CfPill tone="muted">已停用</CfPill> : null}
                          </div>
                          <div className="cf-row-wrap">
                            {agentCapabilitySummary(runtime).map((item) => (
                              <CfPill key={item} tone="info">
                                {item}
                              </CfPill>
                            ))}
                            {runtime.models.length > 0 ? (
                              <small className="cf-muted" title={runtime.models.map((m) => m.id).join(', ')}>
                                {runtime.models.length} 个模型
                                {runtime.defaultModel ? ` · 默认 ${runtime.defaultModel}` : ''}
                              </small>
                            ) : (
                              <small className="cf-muted">模型列表不可用时可手动输入模型 ID</small>
                            )}
                          </div>
                          {runtime.executablePath ? (
                            <code className="cf-break cf-muted cf-runtime-path">
                              {runtime.executablePath}
                            </code>
                          ) : null}
                          {!status.available ? (
                            <p className="cf-notice cf-notice--warn">
                              {runtime.remediation || status.detail}
                            </p>
                          ) : null}
                          {runtime.error && status.available ? (
                            <p className="cf-notice cf-notice--warn">探测信息：{runtime.error}</p>
                          ) : null}
                          <div className="cf-row-wrap cf-runtime-actions">
                            <button
                              type="button"
                              className="btn cf-btn-sm primary"
                              onClick={() => openLaunch(runtime.agentId)}
                              disabled={!status.available}
                              title={
                                status.available
                                  ? `使用 ${runtime.displayName} 启动会话`
                                  : '该运行时当前不可用'
                              }
                            >
                              <Play size={13} aria-hidden="true" />
                              启动
                            </button>
                          </div>
                        </article>
                      )
                    })}
                  </div>
                ) : null}
              </section>

              <section className="cf-section" aria-label="Agent 会话列表">
                <div className="between cf-section-head">
                  <div>
                    <h3>
                      Agent 会话
                      {store.sessionsLoaded
                        ? `（已载入 ${store.sessions.length} 条）`
                        : ''}
                    </h3>
                    <p className="cf-muted">
                      同一个会话可在 Chat 与终端视图之间切换；结束后的会话仍保留 transcript 只读查看。
                      {filtersApplied && filteredSessions.length !== store.sessions.length
                        ? ` 当前筛选显示 ${filteredSessions.length} 条。`
                        : ''}
                    </p>
                  </div>
                  <div className="cf-row-wrap">
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() =>
                        void agentStore.loadSessions(filters, { preservePages: true })
                      }
                      disabled={store.sessionsLoading || store.sessionsLoadingMore}
                    >
                      <RefreshCw
                        size={13}
                        className={store.sessionsLoading ? 'page-spin' : undefined}
                        aria-hidden="true"
                      />
                      刷新会话
                    </button>
                  </div>
                </div>

                <div className="cf-filters cf-session-filters" role="search" aria-label="会话筛选">
                  <label className="cf-search">
                    <Search size={14} aria-hidden="true" />
                    <span className="cf-sr-only">搜索会话标题或 ID</span>
                    <input
                      value={filters.q}
                      onChange={(event) =>
                        setFilters((current) => ({ ...current, q: event.target.value }))
                      }
                      placeholder="搜索标题 / 会话 ID / 工作树…"
                      aria-label="搜索会话"
                    />
                  </label>
                  <label className="cf-filter">
                    <span>Agent</span>
                    <select
                      className="cf-select"
                      value={filters.agentId}
                      onChange={(event) =>
                        setFilters((current) => ({ ...current, agentId: event.target.value }))
                      }
                    >
                      <option value="">全部 Agent</option>
                      {agentFilterOptions.map((agent) => (
                        <option key={agent.agentId} value={agent.agentId}>
                          {agent.name} · {agent.agentId}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="cf-filter">
                    <span>状态</span>
                    <select
                      className="cf-select"
                      value={filters.state}
                      onChange={(event) =>
                        setFilters((current) => ({ ...current, state: event.target.value }))
                      }
                    >
                      <option value="">全部状态</option>
                      {AGENT_SESSION_STATES.map((state) => (
                        <option key={state} value={state}>
                          {agentStateLabel(state)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="cf-filter">
                    <span>工作区</span>
                    <select
                      className="cf-select"
                      value={filters.spaceId}
                      onChange={(event) =>
                        setFilters((current) => ({ ...current, spaceId: event.target.value }))
                      }
                    >
                      <option value="">全部工作区</option>
                      {workspaceOptions.map((workspace) => (
                        <option key={workspace.id} value={workspace.id}>
                          {workspace.name} · {workspace.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  {Object.values(filters).some((value) => value.trim() !== '') ? (
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() => setFilters({ ...DEFAULT_AGENT_SESSION_FILTERS })}
                    >
                      重置筛选
                    </button>
                  ) : null}
                </div>

                {store.sessionsError ? (
                  <div className="cf-feedback-row">
                    <CfError
                      message={
                        store.sessions.length > 0
                          ? `刷新 Agent 会话失败，当前显示上次结果${
                              store.sessionsRefreshedAt
                                ? `（上次成功更新：${formatRelativeTime(store.sessionsRefreshedAt)}）`
                                : ''
                            }：${store.sessionsError}`
                          : `加载 Agent 会话失败：${store.sessionsError}`
                      }
                    />
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() =>
                        void agentStore.loadSessions(filters, {
                          preservePages: store.sessionsLoaded && store.sessions.length > 0,
                        })
                      }
                      disabled={store.sessionsLoading}
                    >
                      {store.sessionsLoading ? '重试中…' : '重试'}
                    </button>
                  </div>
                ) : null}
                {store.sessionsLoading && store.sessions.length === 0 ? (
                  <CfLoading label="加载 Agent 会话…" />
                ) : null}
                {store.sessionsLoaded &&
                filtersApplied &&
                filteredSessions.length === 0 &&
                !store.sessionsLoading &&
                !store.sessionsError ? (
                  <CfEmpty
                    icon={<Bot size={26} aria-hidden="true" />}
                    title={
                      store.sessions.length === 0 ? '还没有 Agent 会话' : '没有符合筛选条件的会话'
                    }
                    description={
                      store.sessions.length === 0
                        ? '从上方运行时目录或右上角“启动 Agent”创建一个会话；可选择 Chat 或终端形态，并为 Agent 分配独立工作树。'
                        : '尝试清除搜索词或放宽 Agent/状态/工作区筛选。'
                    }
                    action={
                      store.sessions.length === 0 ? (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => openLaunch()}
                        >
                          <Plus size={14} aria-hidden="true" />
                          启动 Agent
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setFilters({ ...DEFAULT_AGENT_SESSION_FILTERS })}
                        >
                          重置筛选
                        </button>
                      )
                    }
                  />
                ) : null}

                {filteredSessions.length > 0 ? (
                  <div className="cf-session-list">
                    {filteredSessions.map((session) => {
                      const attention = sessionNeedsAttention(session)
                      const stoppable = canStopAgentSession(session.state)
                      return (
                        <article
                          key={session.id}
                          className={`cf-session-card ${attention ? 'needs-attention' : ''}`}
                        >
                          <div className="cf-session-card-main">
                            <div className="cf-row-wrap">
                              <span className="cf-avatar" aria-hidden="true">
                                {session.mode === 'terminal' ? (
                                  <Terminal size={14} />
                                ) : (
                                  <MessageSquare size={14} />
                                )}
                              </span>
                              <b className="cf-session-card-title">
                                {agentSessionTitle(session)}
                              </b>
                              <CfPill tone={toneOf(session.state)}>
                                {agentStateLabel(session.state)}
                              </CfPill>
                              <CfPill tone="muted">{agentModeLabel(session.mode)}</CfPill>
                              {attention ? <CfPill tone="warn">需要关注</CfPill> : null}
                              {session.unread ? <CfPill tone="warn">未读</CfPill> : null}
                            </div>
                            <div className="cf-row-wrap cf-session-card-meta">
                              <span className="cf-meta-item">
                                {agentDisplayName(session, store.runtimes)}{' '}
                                <small className="cf-mono cf-muted">{session.agentId}</small>
                              </span>
                              {session.model ? (
                                <span className="cf-meta-item">
                                  模型 <code>{session.model}</code>
                                </span>
                              ) : null}
                              {session.worktreePath ? (
                                <span
                                  className="cf-meta-item cf-mono"
                                  title={session.worktreePath}
                                >
                                  {session.worktreePath}
                                </span>
                              ) : null}
                              {session.spaceId ? (
                                <span className="cf-meta-item">
                                  工作区 <code>{session.spaceId}</code>
                                </span>
                              ) : null}
                              <span className="cf-meta-item">
                                最后活动{' '}
                                {formatRelativeTime(session.lastActivityAt ?? session.updatedAt)}
                              </span>
                            </div>
                          </div>
                          <div className="cf-row-wrap cf-session-card-actions">
                            <button
                              type="button"
                              className="btn cf-btn-sm primary"
                              onClick={() => actions.openAgentSession(session.id)}
                              ref={(node) => {
                                if (node) openActionRefs.current.set(session.id, node)
                                else openActionRefs.current.delete(session.id)
                              }}
                            >
                              <MessageSquare size={13} aria-hidden="true" />
                              打开
                            </button>
                            <button
                              type="button"
                              className="btn cf-btn-sm"
                              onClick={() => void stopSession(session)}
                              disabled={!stoppable || Boolean(stopBusyIds[session.id])}
                              title={stoppable ? '停止 Agent 进程' : '当前状态不可停止'}
                              aria-describedby={
                                stopErrors[session.id] ? `agent-stop-error-${session.id}` : undefined
                              }
                            >
                              {stopBusyIds[session.id] ? (
                                <Loader2 size={13} className="page-spin" aria-hidden="true" />
                              ) : (
                                <CircleStop size={13} aria-hidden="true" />
                              )}
                              停止
                            </button>
                          </div>
                          {stopErrors[session.id] ? (
                            <div
                              className="cf-session-card-feedback"
                              id={`agent-stop-error-${session.id}`}
                              role="alert"
                            >
                              <CfError
                                message={`未能停止「${agentSessionTitle(session)}」：${stopErrors[session.id]}`}
                              />
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => void stopSession(session)}
                                disabled={!stoppable || Boolean(stopBusyIds[session.id])}
                              >
                                重试停止
                              </button>
                            </div>
                          ) : null}
                        </article>
                      )
                    })}
                  </div>
                ) : null}

                {filteredSessions.length > 0 ? (
                  <div
                    className="cf-session-paging"
                    aria-live="polite"
                    aria-atomic="true"
                    aria-busy={store.sessionsLoadingMore || undefined}
                  >
                    <div className="cf-session-paging-status">
                      <strong>已载入 {store.sessions.length} 条</strong>
                      <span
                        className={
                          filtersApplied &&
                          !store.sessionsLoading &&
                          !store.sessionsNextCursor &&
                          !store.sessionsLoadMoreError
                            ? 'cf-session-paging-end'
                            : undefined
                        }
                      >
                        {!filtersApplied || store.sessionsLoading
                          ? '正在更新会话列表…'
                          : store.sessionsNextCursor
                            ? '还有更早的会话'
                            : store.sessionsLoadMoreError
                              ? '加载更多会话失败'
                              : '已加载全部会话'}
                      </span>
                    </div>
                    {filtersApplied &&
                    !store.sessionsLoading &&
                    store.sessionsNextCursor ? (
                      <button
                        type="button"
                        className="btn cf-btn-sm cf-session-load-more"
                        onClick={() => void loadMoreSessions()}
                        disabled={store.sessionsLoadingMore}
                        aria-busy={store.sessionsLoadingMore || undefined}
                      >
                        {store.sessionsLoadingMore ? (
                          <Loader2 size={13} className="page-spin" aria-hidden="true" />
                        ) : store.sessionsLoadMoreError ? (
                          <RefreshCw size={13} aria-hidden="true" />
                        ) : (
                          <ChevronDown
                            size={14}
                            className="cf-session-load-more-icon"
                            aria-hidden="true"
                          />
                        )}
                        {store.sessionsLoadingMore
                          ? '正在加载更早会话…'
                          : store.sessionsLoadMoreError
                            ? '重试加载更多'
                            : '加载更多会话'}
                      </button>
                    ) : null}
                    {filtersApplied && store.sessionsLoadMoreError ? (
                      <div className="cf-session-paging-error" role="alert">
                        <CfError message={`加载更多会话失败：${store.sessionsLoadMoreError}`} />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>
            </div>
          </div>
        </div>
      </PageDialog>

      {profilesOpen ? (
        <AgentProfilesDialog onClose={() => setProfilesOpen(false)} />
      ) : null}
      {launchOpen ? (
        <AgentLaunchDialog
          initialAgentId={launchAgentId}
          onClose={() => setLaunchOpen(false)}
          onLaunched={(session) => {
            actions.openAgentSession(session.id)
          }}
        />
      ) : null}
    </>
  )
}
