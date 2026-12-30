import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  CirclePause,
  CirclePlay,
  ListChecks,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Power,
  RefreshCw,
  RotateCcw,
  Shield,
  Users,
  Workflow,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import {
  CfEmpty,
  CfError,
  CfField,
  CfLoading,
  CfPill,
  ConfirmDialog,
} from '../components/ui'
import { collabStore, useCollabStore } from './collabStore'
import { AssistanceStatus } from './TaskAssistance'
import DispatchPanel from './DispatchPanel'
import GatePanel, { ParticipantsPanel } from './GatePanel'
import MessageFeed from './MessageFeed'
import TaskBoard from './TaskBoard'
import {
  activeDispatches,
  computeRunCounts,
  computeTaskStats,
  runCanOperate,
  runStateLabel,
  runStateTone,
} from './collabModel'

type BoardTab = 'tasks' | 'messages' | 'workers'

export default function CollabBoard({
  runId,
  workspaceName,
}: {
  runId: string
  workspaceName?: string
}) {
  const actions = useStudioActions()
  const store = useCollabStore((state) => state)
  const [tab, setTab] = useState<BoardTab>('tasks')
  const [asideOpen, setAsideOpen] = useState(false)
  const [actionBusy, setActionBusy] = useState<'start' | 'pause' | 'resume' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [closeOpen, setCloseOpen] = useState(false)
  const [closeTargetState, setCloseTargetState] = useState<'completed' | 'canceled'>('completed')
  const [closeBusy, setCloseBusy] = useState(false)
  const [closeError, setCloseError] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)
  const moreMenuRef = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    setTab('tasks')
    setAsideOpen(false)
    setActionError(null)
    setActionBusy(null)
    setCloseOpen(false)
    setResetOpen(false)
    void collabStore.openRun(runId)
    const stopRealtime = collabStore.startRealtime(runId)
    return () => {
      stopRealtime()
    }
  }, [runId])

  useEffect(() => {
    const closeMenu = (event: PointerEvent) => {
      const menu = moreMenuRef.current
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      const menu = moreMenuRef.current
      if (event.key === 'Escape' && menu?.open) {
        event.preventDefault()
        event.stopPropagation()
        menu.open = false
        menu.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true })
      }
    }
    document.addEventListener('pointerdown', closeMenu)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeMenu)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [])

  const refresh = useCallback(
    (quiet = true) => {
      void collabStore.resyncRun(runId, { quiet, activity: !quiet })
    },
    [runId],
  )

  const detail = store.detail && store.detail.run.id === runId ? store.detail : null
  const run = detail?.run ?? null
  const participants = detail?.participants ?? []
  const counts = useMemo(
    () => (detail ? computeRunCounts(detail, store.messages) : null),
    [detail, store.messages],
  )
  const taskStats = useMemo(() => computeTaskStats(store.tasks), [store.tasks])
  const activeDispatchCount = useMemo(
    () => activeDispatches(store.dispatches).length,
    [store.dispatches],
  )
  const activeWorkerCount = useMemo(
    () =>
      store.workers.filter((worker) =>
        ['starting', 'running', 'stopping'].includes(worker.state),
      ).length,
    [store.workers],
  )
  const openGatesCount = useMemo(
    () => store.gates.filter((gate) => gate.state === 'open').length,
    [store.gates],
  )

  if (!run || !detail) {
    return (
      <div className="cf-board-page cf-board-page--empty">
        <div className="cf-row-wrap">
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => actions.openCollabRun(null)}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            全部 Run
          </button>
        </div>
        {store.detailLoading ? <CfLoading label="正在加载协作 Run…" /> : null}
        {!store.detailLoading && store.detailError ? (
          <CfEmpty
            icon={<Workflow size={26} aria-hidden="true" />}
            title="无法加载协作 Run"
            description={store.detailError}
            action={
              <div className="cf-row-wrap">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void collabStore.openRun(runId)}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  重试
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => actions.openCollabRun(null)}
                >
                  返回 Run 列表
                </button>
              </div>
            }
          />
        ) : null}
      </div>
    )
  }

  const closed = !runCanOperate(run.state)
  const paused = run.state === 'paused'
  const mutationBusy = actionBusy != null || closeBusy || resetBusy

  const pauseRun = async () => {
    if (actionBusy) return
    setActionBusy('pause')
    setActionError(null)
    try {
      await collabStore.pauseRun(run.id)
      actions.showToast('Run 已暂停', run.title, 'ok')
    } catch (caught) {
      const message = studioErrorText(caught)
      setActionError(message)
      actions.showToast('暂停失败', message, 'error')
    } finally {
      setActionBusy(null)
    }
  }

  const resumeRun = async (mode: 'start' | 'resume' = run.state === 'open' ? 'start' : 'resume') => {
    if (actionBusy) return
    setActionBusy(mode)
    setActionError(null)
    try {
      await collabStore.resumeRun(run.id)
      actions.showToast(mode === 'start' ? '协作 Run 已启动' : '协作 Run 已恢复', run.title, 'ok')
    } catch (caught) {
      const message = studioErrorText(caught)
      setActionError(message)
      actions.showToast('恢复失败', message, 'error')
    } finally {
      setActionBusy(null)
    }
  }

  const confirmClose = async () => {
    if (closeBusy) return
    setCloseBusy(true)
    setCloseError(null)
    try {
      await collabStore.closeRun(run.id, closeTargetState)
      setCloseOpen(false)
      actions.showToast(
        closeTargetState === 'completed' ? 'Run 已标记完成' : 'Run 已取消',
        run.title,
        'ok',
      )
    } catch (caught) {
      setCloseError(studioErrorText(caught))
    } finally {
      setCloseBusy(false)
    }
  }

  const confirmReset = async () => {
    if (resetBusy) return
    setResetBusy(true)
    setResetError(null)
    try {
      const result = await collabStore.resetRun(run.id)
      setResetOpen(false)
      actions.showToast(
        '活动项已取消',
        `已取消 ${result.canceledTasks} 项任务、${result.canceledDispatches} 个派发；列表与详情已更新。`,
        'ok',
      )
    } catch (caught) {
      setResetError(studioErrorText(caught))
    } finally {
      setResetBusy(false)
    }
  }

  return (
    <div
      className="cf-board-page"
      aria-busy={store.detailLoading || store.detailRefreshing}
    >
      <header className="cf-run-header">
        <div className="cf-run-head-top">
          <div className="cf-run-title-block">
            <div className="cf-row-wrap">
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => actions.openCollabRun(null)}
                title="返回 Run 列表"
              >
                <ArrowLeft size={13} aria-hidden="true" />
                全部 Run
              </button>
              <h3>{run.title}</h3>
              <CfPill tone={runStateTone(run.state)}>{runStateLabel(run.state)}</CfPill>
              <CfPill
                tone={store.connected ? 'ok' : 'warn'}
                title={
                  store.connected
                    ? '已连接实时事件流，变更会主动推送到此视图'
                    : '实时连接不可用，当前通过定时同步保持数据更新'
                }
              >
                {store.connected ? '实时连接' : '轮询兜底'}
              </CfPill>
              <AssistanceStatus onOpenWorkers={() => setTab('workers')} />
            </div>
            {run.goal ? <p className="cf-run-goal">{run.goal}</p> : null}
            <div className="cf-row-wrap cf-run-meta">
              <span className="cf-meta-item">
                工作区：
                <button
                  type="button"
                  className={`cf-link-btn ${workspaceName ? '' : 'cf-mono'}`.trim()}
                  onClick={() => actions.openWorkspace(run.spaceId)}
                  title={`打开工作区 · ${run.spaceId}`}
                >
                  {workspaceName || run.spaceId}
                </button>
              </span>
              <span
                className="cf-meta-item"
                title={run.updatedAt || run.createdAt || undefined}
              >
                更新于 {formatRelativeTime(run.updatedAt || run.createdAt)}
              </span>
              <span className="cf-meta-item cf-muted cf-sync-freshness">
                {store.detailRefreshing ? (
                  <>
                    <Loader2 size={11} className="page-spin" aria-hidden="true" />
                    正在同步详情…
                  </>
                ) : store.lastSyncedAt ? (
                  `数据同步于 ${formatRelativeTime(store.lastSyncedAt)}`
                ) : (
                  '尚未成功同步数据'
                )}
              </span>
              <span className="cf-row-wrap">
                <CfPill tone={taskStats.open > 0 ? 'info' : 'muted'}>
                  任务 {taskStats.total} · 未完成 {taskStats.open} · 已完成 {taskStats.done}
                  {taskStats.canceled > 0 ? ` · 已取消 ${taskStats.canceled}` : ''}
                </CfPill>
                <CfPill tone={activeDispatchCount > 0 ? 'ok' : 'muted'}>
                  {activeDispatchCount} 活动派发
                </CfPill>
                <CfPill tone={openGatesCount > 0 ? 'warn' : 'muted'}>
                  {openGatesCount} 待裁决门
                </CfPill>
                <CfPill
                  tone={(counts?.unread ?? 0) > 0 ? 'warn' : 'muted'}
                  title="我未读：需要操作员查看的入站消息"
                >
                  {counts?.unread ?? 0} 条我未读
                </CfPill>
              </span>
              <details className="cf-run-tech-details">
                <summary>Run 详情</summary>
                <div className="cf-run-tech-grid">
                  <span>
                    Run ID <code>{run.id}</code>
                  </span>
                  <span>
                    协调者：
                    {run.coordinatorSessionId ? (
                      <button
                        type="button"
                        className="cf-link-btn cf-mono"
                        onClick={() => actions.openAgentSession(run.coordinatorSessionId)}
                      >
                        {run.coordinatorSessionId}
                      </button>
                    ) : (
                      <span className="cf-muted">未指定</span>
                    )}
                  </span>
                </div>
              </details>
            </div>
          </div>
          <div className="cf-row-wrap cf-run-actions">
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => refresh(false)}
              disabled={store.detailLoading || store.detailRefreshing}
              aria-label={store.detailRefreshing ? '正在同步 Run 详情' : '刷新 Run 详情'}
            >
              <RefreshCw
                size={13}
                className={
                  store.detailLoading || store.detailRefreshing ? 'page-spin' : undefined
                }
                aria-hidden="true"
              />
              {store.detailRefreshing ? '同步中…' : '刷新'}
            </button>
            {!closed && run.state === 'open' ? (
              <button
                type="button"
                className="btn cf-btn-sm primary"
                onClick={() => void resumeRun('start')}
                disabled={mutationBusy}
              >
                {actionBusy === 'start' ? (
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                ) : (
                  <CirclePlay size={13} aria-hidden="true" />
                )}
                {actionBusy === 'start' ? '启动中…' : '启动'}
              </button>
            ) : null}
            {!closed && run.state === 'active' ? (
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void pauseRun()}
                disabled={mutationBusy}
              >
                {actionBusy === 'pause' ? (
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                ) : (
                  <CirclePause size={13} aria-hidden="true" />
                )}
                {actionBusy === 'pause' ? '暂停中…' : '暂停'}
              </button>
            ) : null}
            {!closed && paused ? (
              <button
                type="button"
                className="btn cf-btn-sm primary"
                onClick={() => void resumeRun('resume')}
                disabled={mutationBusy}
              >
                {actionBusy === 'resume' ? (
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                ) : (
                  <CirclePlay size={13} aria-hidden="true" />
                )}
                {actionBusy === 'resume' ? '恢复中…' : '恢复'}
              </button>
            ) : null}
            {!closed ? (
              <button
                type="button"
                className="btn cf-btn-sm cf-btn-danger-outline"
                onClick={() => {
                  setCloseTargetState('completed')
                  setCloseError(null)
                  setCloseOpen(true)
                }}
                disabled={mutationBusy}
              >
                <Power size={13} aria-hidden="true" />
                关闭 Run
              </button>
            ) : null}
            {!closed ? (
              <details ref={moreMenuRef} className="cf-run-more">
                <summary
                  className="btn cf-btn-sm"
                  aria-label="更多 Run 操作"
                  aria-disabled={mutationBusy}
                  onClick={(event) => {
                    if (mutationBusy) event.preventDefault()
                  }}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                  更多
                </summary>
                <div className="cf-run-more-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    className="cf-run-more-danger"
                    disabled={mutationBusy}
                    onClick={() => {
                      setResetError(null)
                      setResetOpen(true)
                      if (moreMenuRef.current) moreMenuRef.current.open = false
                    }}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>
                      <b>重置活动项…</b>
                      <small>取消未完成任务与活动派发</small>
                    </span>
                  </button>
                </div>
              </details>
            ) : null}
          </div>
        </div>
        {actionError ? (
          <div className="cf-run-feedback" aria-live="polite">
            <CfError message={actionError} />
          </div>
        ) : null}
        {store.detailError ? (
          <div className="cf-inline-alert cf-inline-alert--error" role="alert">
            <span>
              刷新详情失败：{store.detailError}。当前显示上次成功同步的数据。
            </span>
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => refresh(false)}
              disabled={store.detailRefreshing}
            >
              <RefreshCw size={12} aria-hidden="true" />
              重试
            </button>
          </div>
        ) : null}
        {paused ? (
          <p className="cf-notice cf-notice--warn">
            协作 Run 已暂停：不能新建派发或启动 Worker。仍可查看任务与消息，确认后点击“恢复”。
          </p>
        ) : null}
        {closed ? (
          <p className="cf-notice cf-notice--warn">
            协作 Run 已{runStateLabel(run.state)}，当前只读；历史任务、消息和裁决结果会继续保留。
          </p>
        ) : null}
      </header>

      <div className="cf-board-tabs-row">
        <div className="cf-board-tabs" role="tablist" aria-label="协作 Run 视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            className={tab === 'tasks' ? 'is-active' : ''}
            onClick={() => setTab('tasks')}
          >
            <ListChecks size={14} aria-hidden="true" />
            任务板
            <small>
              未完成 {taskStats.open} · 已完成 {taskStats.done}/
              {Math.max(0, taskStats.total - taskStats.canceled)}
              {taskStats.canceled > 0 ? ` · 已取消 ${taskStats.canceled}` : ''}
            </small>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'messages'}
            className={tab === 'messages' ? 'is-active' : ''}
            onClick={() => setTab('messages')}
          >
            <MessageSquare size={14} aria-hidden="true" />
            消息
            {(counts?.unread ?? 0) > 0 ? (
              <small className="cf-tab-badge" title="我未读：需要操作员查看的入站消息">
                {counts?.unread}
              </small>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'workers'}
            className={tab === 'workers' ? 'is-active' : ''}
            onClick={() => setTab('workers')}
          >
            <Workflow size={14} aria-hidden="true" />
            Workers / 派发
            <small>
              {store.workers.length} Worker · {activeDispatchCount} 活动
            </small>
          </button>
        </div>
        <div className="cf-row-wrap cf-aside-toggles">
          <button
            type="button"
            className="btn cf-btn-sm"
            aria-expanded={asideOpen}
            aria-controls="cf-collab-aside"
            onClick={() => setAsideOpen((open) => !open)}
            title="展开或收起决策门与参与者侧栏"
          >
            <Shield size={13} aria-hidden="true" />
            决策门 {openGatesCount > 0 ? `(${openGatesCount})` : ''}
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            aria-expanded={asideOpen}
            aria-controls="cf-collab-aside"
            onClick={() => setAsideOpen((open) => !open)}
            title="展开或收起决策门与参与者侧栏"
          >
            <Users size={13} aria-hidden="true" />
            参与者 {participants.length > 0 ? `(${participants.length})` : ''}
          </button>
        </div>
      </div>

      <div className="cf-collab-body">
        <div className="cf-collab-main" role="tabpanel">
          {tab === 'tasks' ? (
            <TaskBoard
              run={run}
              participants={participants}
              onOpenSession={(sessionId) => actions.openAgentSession(sessionId)}
            />
          ) : null}
          {tab === 'messages' ? (
            <MessageFeed
              run={run}
              participants={participants}
              messages={store.messages}
              tasks={store.tasks}
            />
          ) : null}
          {tab === 'workers' ? (
            <DispatchPanel
              run={run}
              participants={participants}
              onOpenSession={(sessionId) => actions.openAgentSession(sessionId)}
            />
          ) : null}
        </div>
        <aside
          id="cf-collab-aside"
          className="cf-collab-aside"
          data-open={asideOpen}
          aria-label="决策门与参与者"
        >
          <GatePanel run={run} gates={store.gates} tasks={store.tasks} participants={participants} />
          <ParticipantsPanel run={run} participants={participants} />
        </aside>
      </div>

      {closeOpen ? (
        <ConfirmDialog
          title={`关闭协作 Run「${run.title}」`}
          tone="danger"
          cancelLabel="返回"
          confirmLabel={
            closeBusy
              ? '处理中…'
              : closeTargetState === 'completed'
                ? '将运行标记为已完成'
                : '将运行标记为已取消'
          }
          busy={closeBusy}
          error={closeError}
          onClose={() => {
            if (!closeBusy) setCloseOpen(false)
          }}
          onConfirm={() => void confirmClose()}
          message={
            <div className="stack">
              <p>
                关闭后不能继续新增任务、派发、发送消息或提交裁决；现有历史记录会保留。
              </p>
              <CfField label="关闭后的状态">
                <select
                  className="cf-select"
                  value={closeTargetState}
                  onChange={(event) =>
                    setCloseTargetState(
                      event.target.value === 'canceled' ? 'canceled' : 'completed',
                    )
                  }
                  disabled={closeBusy}
                >
                  <option value="completed">已完成</option>
                  <option value="canceled">已取消</option>
                </select>
              </CfField>
              {activeWorkerCount > 0 || activeDispatchCount > 0 ? (
                <div className="cf-close-warning">
                  <p>
                    当前仍有 <b>{activeWorkerCount}</b> 个活动 Worker、<b>{activeDispatchCount}</b>{' '}
                    个活动派发。关闭只标记运行状态，不会终止进程。
                  </p>
                  <button
                    type="button"
                    className="btn cf-btn-sm"
                    disabled={closeBusy}
                    onClick={() => {
                      setCloseOpen(false)
                      setTab('workers')
                      setAsideOpen(false)
                    }}
                  >
                    查看 Workers 并停止
                  </button>
                </div>
              ) : (
                <p className="cf-muted">当前没有活动 Worker 或派发，可以安全归档。</p>
              )}
            </div>
          }
        />
      ) : null}

      {resetOpen ? (
        <ConfirmDialog
          title={`重置协作 Run「${run.title}」`}
          tone="danger"
          cancelLabel="返回"
          confirmLabel={resetBusy ? '处理中…' : '将活动项标记为已取消'}
          busy={resetBusy}
          error={resetError}
          onClose={() => {
            if (!resetBusy) setResetOpen(false)
          }}
          onConfirm={() => void confirmReset()}
          message={
            <div className="stack">
              <p>
                此操作会取消未完成任务与活动派发，并让当前参与者离开协作；已完成任务、历史消息和记录会保留，且无法撤销。
              </p>
              <p className="cf-muted">
                当前：{taskStats.open} 个未完成任务 · {activeDispatchCount} 个活动派发 ·{' '}
                {counts?.participantActive ?? 0} 个活跃参与者
              </p>
            </div>
          }
        />
      ) : null}
    </div>
  )
}
