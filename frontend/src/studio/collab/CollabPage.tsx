import { useCallback, useEffect, useRef, useState } from 'react'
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
  CfError,
  CfLoading,
  CfPill,
  CfSpinner,
} from '../components/ui'
import { listWorkspaces } from '../fleet/fleetApi'
import CollabBoard from './CollabBoard'
import CreateRunDialog, { type CollabWorkspaceOption } from './CreateRunDialog'
import { collabStore, useCollabStore } from './collabStore'
import {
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
  const [refreshing, setRefreshing] = useState(false)
  const initializedRef = useRef(false)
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
    setRefreshing(true)
    void collabStore
      .loadRuns({ state: stateFilter, spaceId: spaceFilter })
      .finally(() => setRefreshing(false))
  }

  const hasFilters = Boolean(stateFilter || spaceFilter)
  const runs = store.runs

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
                  多 Agent 协作 Run · 任务板 · 消息 · Workers / 派发 · 决策门
                </span>
              </div>
              <div className="cf-topbar-actions">
                {refreshing || store.runsLoading ? <CfSpinner label="加载中" /> : null}
                <button
                  type="button"
                  className="btn"
                  onClick={refreshRuns}
                  disabled={refreshing}
                >
                  <RefreshCw
                    size={14}
                    className={refreshing ? 'page-spin' : undefined}
                    aria-hidden="true"
                  />
                  刷新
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

            <div className={`cf-collab-layout ${collabRunId ? 'has-run' : ''}`}>
              <aside className="cf-collab-side" aria-label="协作 Run 列表">
                <div className="cf-ws-side-head">
                  <div className="stack">
                    <b>协作 Runs</b>
                    <small className="cf-muted">
                      {runs.length} 个{hasFilters ? '（已筛选）' : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="icon"
                    aria-label="刷新 Run 列表"
                    title="刷新 Run 列表"
                    onClick={refreshRuns}
                    disabled={store.runsLoading}
                  >
                    <RefreshCw
                      size={14}
                      className={store.runsLoading ? 'page-spin' : undefined}
                      aria-hidden="true"
                    />
                  </button>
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
                {store.runsError ? <CfError message={store.runsError} /> : null}
                {store.runsLoading && runs.length === 0 ? <CfLoading label="加载 Run…" /> : null}
                <div className="cf-runs-list">
                  {runs.map((run) => {
                    const openTasks = openTaskCountOfRun(run)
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
                          {openTasks != null ? <small>{openTasks} 待处理任务</small> : null}
                          <small>{formatRelativeTime(run.updatedAt || run.createdAt)}</small>
                        </span>
                      </button>
                    )
                  })}
                  {!store.runsLoading && runs.length === 0 && !store.runsError ? (
                    <p className="cf-muted cf-pad">
                      {hasFilters ? '没有符合筛选条件的协作 Run。' : '还没有协作 Run。'}
                    </p>
                  ) : null}
                </div>
              </aside>

              <main className={`cf-collab-main-pane ${collabRunId ? 'is-detail' : ''}`}>
                {collabRunId ? (
                  <CollabBoard runId={collabRunId} />
                ) : (
                  <div className="cf-collab-overview cf-scroll">
                    <div className="between cf-section-head">
                      <div>
                        <h3>协作 Run 总览</h3>
                        <p className="cf-muted">
                          选择左侧 Run 进入任务板、消息时间线、Workers/派发与决策门。
                          协作 Run 与旧版“编排（Orchestration）/ Workflow”独立并存，互不合并。
                        </p>
                      </div>
                    </div>
                    {store.runsLoading && runs.length === 0 ? (
                      <CfLoading label="加载协作 Run…" />
                    ) : store.runsLoaded && runs.length === 0 && !store.runsError ? (
                      <CfEmpty
                        icon={<Workflow size={26} aria-hidden="true" />}
                        title={hasFilters ? '没有符合筛选条件的 Run' : '还没有协作 Run'}
                        description={
                          hasFilters
                            ? '清除状态或工作区筛选，或新建一个协作 Run。'
                            : '创建一个协作 Run，可选启动 Coordinator Agent；然后创建任务、派发 Worker、在消息时间线中直接参与协作，并用决策门处理需要裁决的节点。'
                        }
                        action={
                          hasFilters ? (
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
                          ) : (
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => setCreateOpen(true)}
                            >
                              <Plus size={14} aria-hidden="true" />
                              新建 Run
                            </button>
                          )
                        }
                      />
                    ) : (
                      <div className="cf-run-grid">
                        {runs.map((run) => {
                          const openTasks = openTaskCountOfRun(run)
                          return (
                            <article key={run.id} className="cf-run-card">
                              <header className="between">
                                <div className="cf-row-wrap">
                                  <b>{run.title}</b>
                                  <CfPill tone={runStateTone(run.state)}>
                                    {runStateLabel(run.state)}
                                  </CfPill>
                                </div>
                                <small className="cf-mono cf-muted">{run.id}</small>
                              </header>
                              {run.goal ? <p className="cf-run-goal">{run.goal}</p> : null}
                              <div className="cf-row-wrap">
                                <CfPill tone="muted">{run.participantCount || 0} 参与者</CfPill>
                                <CfPill tone="muted">{run.activeWorkers || 0} 活动 Worker</CfPill>
                                {openTasks != null ? (
                                  <CfPill tone="info">{openTasks} 待处理任务</CfPill>
                                ) : null}
                                <small className="cf-muted">
                                  更新于 {formatRelativeTime(run.updatedAt || run.createdAt)}
                                </small>
                              </div>
                              <div className="between">
                                <small className="cf-muted">
                                  工作区 <span className="cf-mono">{run.spaceId}</span>
                                </small>
                                <button
                                  type="button"
                                  className="btn cf-btn-sm primary"
                                  onClick={() => actions.openCollabRun(run.id)}
                                >
                                  打开 Run
                                </button>
                              </div>
                            </article>
                          )
                        })}
                      </div>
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
          onCreated={(result) => {
            setCreateOpen(false)
            actions.showToast(
              '协作 Run 已创建',
              result.coordinatorSession
                ? `Coordinator 已启动 · ${result.coordinatorSession.id}`
                : result.run.title,
              'ok',
            )
            void collabStore.loadRuns().catch(() => undefined)
            actions.openCollabRun(result.run.id)
          }}
        />
      ) : null}
    </>
  )
}
