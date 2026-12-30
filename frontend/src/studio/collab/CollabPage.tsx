import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Plus,
  RefreshCw,
  Users,
  Workflow,
} from 'lucide-react'
import { PageDialog } from '../pages/ui'
import { useStudio, useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import { studioEventSource } from '../events'
import {
  CfEmpty,
  CfLoading,
  CfPill,
} from '../components/ui'
import { listWorkspaces } from '../fleet/fleetApi'
import CollabBoard from './CollabBoard'
import AssistanceProvider from './AssistanceProvider'
import CreateRunDialog, { type CollabWorkspaceOption } from './CreateRunDialog'
import { collabStore, useCollabStore } from './collabStore'
import {
  computeTaskStats,
  runStateLabel,
  runStateTone,
  type CollabRun,
} from './collabModel'

const RUN_STATES = ['open', 'active', 'paused', 'completed', 'canceled']

function openTaskCountOfRun(run: CollabRun): number | null {
  const stats = run.taskStats
  const keys = Object.keys(stats)
  if (keys.length === 0) return null
  const done = stats.done ?? stats.completed ?? 0
  const canceled = stats.canceled ?? stats.cancelled ?? 0
  const total = stats.total ?? Object.values(stats).reduce((sum, value) => sum + value, 0)
  return Math.max(0, total - done - canceled)
}

export default function CollabPage() {
  const actions = useStudioActions()
  const collabRunId = useStudio((state) => state.collabRunId)
  const studioSpaces = useStudio((state) => state.spaces)
  const store = useCollabStore((state) => state)
  const [workspaceOptions, setWorkspaceOptions] = useState<CollabWorkspaceOption[]>([])
  const [stateFilter, setStateFilter] = useState('')
  const [spaceFilter, setSpaceFilter] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const initializedRef = useRef(false)
  const filterHydratedRef = useRef(false)
  const refreshTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true
      void collabStore.loadRuns({ state: '', spaceId: '' }).catch(() => undefined)
    }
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once; filter effect below
  }, [])

  useEffect(() => {
    if (!initializedRef.current) return
    if (!filterHydratedRef.current) {
      filterHydratedRef.current = true
      return
    }
    const timer = window.setTimeout(() => {
      void collabStore.loadRuns({ state: stateFilter, spaceId: spaceFilter }).catch(() => undefined)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [stateFilter, spaceFilter])

  const scheduleRunsRefresh = useCallback(() => {
    if (refreshTimerRef.current != null) window.clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null
      void collabStore.loadRuns().catch(() => undefined)
    }, 650)
  }, [])

  useEffect(() => {
    const unsubscribe = studioEventSource.subscribe(() => scheduleRunsRefresh(), {
      prefixes: ['studio.collab.'],
      onOpen: (reconnected) => {
        if (reconnected) scheduleRunsRefresh()
      },
      onResync: () => scheduleRunsRefresh(),
    })
    return () => {
      unsubscribe()
      if (refreshTimerRef.current != null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [scheduleRunsRefresh])

  const refreshRuns = () => {
    void collabStore
      .loadRuns({ state: stateFilter, spaceId: spaceFilter })
      .catch(() => undefined)
  }

  const hasFilters = Boolean(stateFilter || spaceFilter)
  const runs = store.runs
  const overview = useMemo(
    () => ({
      open: runs.filter((run) => run.state === 'open').length,
      active: runs.filter((run) => run.state === 'active').length,
      paused: runs.filter((run) => run.state === 'paused').length,
      completed: runs.filter((run) => run.state === 'completed').length,
      canceled: runs.filter((run) => run.state === 'canceled').length,
    }),
    [runs],
  )
  const attentionCount = overview.open + overview.active + overview.paused
  const selectedRunSpaceId = runs.find((run) => run.id === collabRunId)?.spaceId
  const selectedWorkspaceName = workspaceOptions.find(
    (workspace) => workspace.id === selectedRunSpaceId,
  )?.name

  return (
    <>
      <PageDialog className="preferences cf-preferences" title="Collab 协作">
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
                <h2>Collab 协作</h2>
                <span className="cf-muted">
                  在同一工作区中组织任务、消息、Worker 与需要人工确认的决策门
                </span>
              </div>
              <div className="cf-topbar-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={refreshRuns}
                  disabled={store.runsLoading}
                  aria-label={store.runsLoading ? '正在刷新协作 Run 列表' : '刷新协作 Run 列表'}
                >
                  <RefreshCw
                    size={14}
                    className={store.runsLoading ? 'page-spin' : undefined}
                    aria-hidden="true"
                  />
                  {store.runsLoading ? '刷新中…' : '刷新'}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setCreateOpen(true)}
                  title="新建多 Agent 协作 Run"
                >
                  <Plus size={14} aria-hidden="true" />
                  新建 Run
                </button>
              </div>
            </header>
            {store.runsError ? (
              <div className="cf-inline-alert cf-inline-alert--error cf-list-alert" role="alert">
                <span>
                  协作 Run 列表刷新失败：{store.runsError}。
                  {store.runsSyncedAt
                    ? `当前保留 ${formatRelativeTime(store.runsSyncedAt)} 成功加载的内容。`
                    : '当前没有可用的列表缓存。'}
                </span>
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={refreshRuns}
                  disabled={store.runsLoading}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  重试
                </button>
              </div>
            ) : null}

            <div
              className={`cf-collab-layout ${collabRunId ? 'has-run' : ''}`}
              aria-busy={store.runsLoading}
            >
              <aside className="cf-collab-side" aria-label="协作 Run 列表">
                <div className="cf-ws-side-head">
                  <div className="stack">
                    <b>协作 Run</b>
                    {store.runsLoading && !store.runsLoaded ? (
                      <span className="cf-skeleton-line cf-skeleton-line--short" aria-hidden="true" />
                    ) : (
                      <small className="cf-muted">
                        {runs.length} 个{hasFilters ? '（已筛选）' : ''}
                      </small>
                    )}
                    <small className="cf-list-freshness">
                      {store.runsSyncedAt
                        ? `列表同步于 ${formatRelativeTime(store.runsSyncedAt)}`
                        : store.runsLoading
                          ? '正在首次同步…'
                          : '尚无成功同步记录'}
                    </small>
                  </div>
                </div>
                <div className="cf-collab-side-filters">
                  <label className="cf-filter">
                    <span>状态</span>
                    <select
                      className="cf-select"
                      value={stateFilter}
                      onChange={(event) => setStateFilter(event.target.value)}
                      aria-label="按状态筛选 Run"
                    >
                      <option value="">全部状态</option>
                      {RUN_STATES.map((state) => (
                        <option key={state} value={state}>
                          {runStateLabel(state)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="cf-filter">
                    <span>工作区</span>
                    <select
                      className="cf-select"
                      value={spaceFilter}
                      onChange={(event) => setSpaceFilter(event.target.value)}
                      aria-label="按工作区筛选 Run"
                    >
                      <option value="">全部工作区</option>
                      {workspaceOptions.map((workspace) => (
                        <option key={workspace.id} value={workspace.id}>
                          {workspace.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {hasFilters ? (
                    <button
                      type="button"
                      className="btn cf-btn-sm"
                      onClick={() => {
                        setStateFilter('')
                        setSpaceFilter('')
                      }}
                    >
                      清除筛选
                    </button>
                  ) : null}
                </div>
                <div className="cf-runs-list">
                  {store.runsLoading && runs.length === 0
                    ? [0, 1, 2].map((item) => (
                        <div key={item} className="cf-run-skeleton" aria-hidden="true">
                          <span className="cf-skeleton-line" />
                          <span className="cf-skeleton-line cf-skeleton-line--short" />
                          <span className="cf-skeleton-line cf-skeleton-line--tiny" />
                        </div>
                      ))
                    : null}
                  {runs.map((run) => {
                    const liveStats =
                      collabRunId === run.id && store.detail?.run.id === run.id
                        ? computeTaskStats(store.tasks)
                        : null
                    const openTasks = liveStats ? liveStats.open : openTaskCountOfRun(run)
                    const canceledTasks = liveStats
                      ? liveStats.canceled
                      : run.taskStats.canceled ?? run.taskStats.cancelled ?? 0
                    return (
                      <button
                        key={run.id}
                        type="button"
                        className={`cf-run-item ${collabRunId === run.id ? 'is-active' : ''}`}
                        aria-current={collabRunId === run.id}
                        onClick={() => actions.openCollabRun(run.id)}
                      >
                        <span className="cf-run-item-top">
                          <b className="cf-ellipsis">{run.title}</b>
                          <CfPill tone={runStateTone(run.state)}>
                            {runStateLabel(run.state)}
                          </CfPill>
                        </span>
                        {run.goal ? (
                          <span className="cf-run-item-goal">{run.goal}</span>
                        ) : null}
                        <span className="cf-run-item-meta">
                          <small>
                            <Users size={11} aria-hidden="true" /> {run.participantCount || 0}
                          </small>
                          <small>
                            <Workflow size={11} aria-hidden="true" /> {run.activeWorkers || 0}{' '}
                            Worker
                          </small>
                          {openTasks != null ? <small>{openTasks} 未完成任务</small> : null}
                          {canceledTasks > 0 ? <small>{canceledTasks} 已取消</small> : null}
                          <small title={run.updatedAt || run.createdAt || undefined}>
                            {formatRelativeTime(run.updatedAt || run.createdAt)}
                          </small>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </aside>

              <main className={`cf-collab-main-pane ${collabRunId ? 'is-detail' : ''}`}>
                {collabRunId ? (
                  <AssistanceProvider key={collabRunId} runId={collabRunId}>
                    <CollabBoard runId={collabRunId} workspaceName={selectedWorkspaceName} />
                  </AssistanceProvider>
                ) : (
                  <div className="cf-collab-overview cf-scroll">
                    <div className="between cf-section-head">
                      <div>
                        <h3>协作 Run 总览</h3>
                        <p className="cf-muted">
                          从左侧筛选并选择协作 Run，进入任务板、消息、Workers 与决策门。
                        </p>
                      </div>
                      <small className="cf-overview-freshness">
                        {store.runsSyncedAt
                          ? `数据同步于 ${formatRelativeTime(store.runsSyncedAt)}`
                          : '等待首次同步'}
                      </small>
                    </div>
                    {(store.runsLoading || !store.runsLoaded) &&
                    runs.length === 0 &&
                    !store.runsError ? (
                      <CfLoading label="正在加载协作 Run 列表…" />
                    ) : runs.length === 0 ? (
                      <CfEmpty
                        icon={<Workflow size={26} aria-hidden="true" />}
                        title={
                          store.runsError
                            ? '暂时无法加载协作 Run'
                            : hasFilters
                              ? '没有符合筛选条件的 Run'
                              : '还没有协作 Run'
                        }
                        description={
                          store.runsError
                            ? '请使用上方错误提示中的“重试”。已加载过的内容会继续保留。'
                            : hasFilters
                              ? '调整左侧状态或工作区筛选，或一次清除全部筛选。'
                              : '点击右上角“新建 Run”开始。创建后可安排任务、派发 Worker，并用决策门处理需要人工确认的节点。'
                        }
                        action={
                          hasFilters && !store.runsError ? (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                setStateFilter('')
                                setSpaceFilter('')
                              }}
                            >
                              清除筛选
                            </button>
                          ) : undefined
                        }
                      />
                    ) : (
                      <>
                        <div className="cf-overview-grid">
                          <article className="cf-overview-card">
                            <small>当前结果</small>
                            <b>{runs.length}</b>
                            <span>个协作 Run</span>
                          </article>
                          <article className="cf-overview-card">
                            <small>正在推进</small>
                            <b>{overview.active}</b>
                            <span>个进行中</span>
                          </article>
                          <article className="cf-overview-card">
                            <small>等待处理</small>
                            <b>{overview.open + overview.paused}</b>
                            <span>
                              {overview.open} 待开始 · {overview.paused} 已暂停
                            </span>
                          </article>
                          <article className="cf-overview-card">
                            <small>历史归档</small>
                            <b>{overview.completed + overview.canceled}</b>
                            <span>
                              {overview.completed} 已完成 · {overview.canceled} 已取消
                            </span>
                          </article>
                        </div>
                        <section className="cf-overview-attention" aria-label="待处理摘要">
                          <div className="between">
                            <div>
                              <h4>待处理摘要</h4>
                              <p className="cf-muted">
                                {hasFilters
                                  ? '以下统计仅包含当前筛选结果。'
                                  : '快速判断哪些协作 Run 还需要继续推进或归档。'}
                              </p>
                            </div>
                            <CfPill tone={attentionCount > 0 ? 'warn' : 'ok'}>
                              {attentionCount} 个待处理
                            </CfPill>
                          </div>
                          <div className="cf-overview-breakdown">
                            <div>
                              <b>{overview.open}</b>
                              <span>待开始</span>
                            </div>
                            <div>
                              <b>{overview.active}</b>
                              <span>进行中</span>
                            </div>
                            <div>
                              <b>{overview.paused}</b>
                              <span>已暂停</span>
                            </div>
                          </div>
                          <p className="cf-overview-guidance">
                            {attentionCount > 0
                              ? '从左侧列表选择对应 Run，继续处理任务、派发或待裁决决策门。'
                              : '当前结果中没有需要继续处理的 Run；可从左侧查看历史记录。'}
                          </p>
                        </section>
                      </>
                    )}
                  </div>
                )}
              </main>
            </div>
          </div>
        </div>
      </PageDialog>

      {createOpen ? (
        <CreateRunDialog
          workspaceOptions={workspaceOptions}
          onClose={() => setCreateOpen(false)}
          onOpenWorkspaces={() => actions.openWorkspace(null)}
          onCreated={(result) => {
            setCreateOpen(false)
            actions.showToast(
              '协作 Run 已创建',
              result.coordinatorSession
                ? `协调者已启动 · ${result.coordinatorSession.id}`
                : result.run.title,
              'ok',
            )
            actions.openCollabRun(result.run.id)
          }}
        />
      ) : null}
    </>
  )
}
