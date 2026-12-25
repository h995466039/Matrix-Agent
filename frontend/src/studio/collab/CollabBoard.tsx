import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  CirclePause,
  CirclePlay,
  ListChecks,
  Loader2,
  MessageSquare,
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
  CfSpinner,
  ConfirmDialog,
} from '../components/ui'
import { collabStore, useCollabStore } from './collabStore'
import DispatchPanel from './DispatchPanel'
import GatePanel, { ParticipantsPanel } from './GatePanel'
import MessageFeed from './MessageFeed'
import TaskBoard from './TaskBoard'
import {
  activeDispatches,
  computeRunCounts,
  computeTaskStats,
  runIsClosed,
  runStateLabel,
  runStateTone,
} from './collabModel'

type BoardTab = 'tasks' | 'messages' | 'workers'

export default function CollabBoard({ runId }: { runId: string }) {
  const actions = useStudioActions()
  const store = useCollabStore((state) => state)
  const [tab, setTab] = useState<BoardTab>('tasks')
  const [asideOpen, setAsideOpen] = useState(false)
  const [actionBusy, setActionBusy] = useState<'pause' | 'resume' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [closeOpen, setCloseOpen] = useState(false)
  const [closeTargetState, setCloseTargetState] = useState<'completed' | 'canceled'>('completed')
  const [closeBusy, setCloseBusy] = useState(false)
  const [closeError, setCloseError] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)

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

  const refresh = useCallback(
    (quiet = true) => {
      void collabStore.resyncRun(runId, { quiet })
    },
    [runId],
  )

  const detail = store.detail && store.detail.run.id === runId ? store.detail : null
  const run = detail?.run ?? null
  const participants = detail?.participants ?? []
  const counts = useMemo(() => (detail ? computeRunCounts(detail) : null), [detail])
  const taskStats = useMemo(() => computeTaskStats(store.tasks), [store.tasks])
  const activeDispatchCount = useMemo(
    () => activeDispatches(store.dispatches).length,
    [store.dispatches],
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

  const closed = runIsClosed(run.state)
  const paused = run.state === 'paused'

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

  const resumeRun = async () => {
    if (actionBusy) return
    setActionBusy('resume')
    setActionError(null)
    try {
      await collabStore.resumeRun(run.id)
      actions.showToast('Run 已恢复为进行中', run.title, 'ok')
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
      await collabStore.resetRun(run.id)
      setResetOpen(false)
      actions.showToast('Run 已重置', '活动任务/派发已取消，历史记录保留。', 'ok')
    } catch (caught) {
      setResetError(studioErrorText(caught))
    } finally {
      setResetBusy(false)
    }
  }

  return (
    <div className="cf-board-page">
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
              <CfPill tone={store.connected ? 'ok' : 'warn'}>
                {store.connected ? '实时' : '轮询中'}
              </CfPill>
              <small className="cf-mono cf-muted">{run.id}</small>
            </div>
            {run.goal ? <p className="cf-run-goal">{run.goal}</p> : null}
            <div className="cf-row-wrap cf-run-meta">
              <span className="cf-meta-item">
                工作区：
                <button
                  type="button"
                  className="cf-link-btn cf-mono"
                  onClick={() => actions.openWorkspace(run.spaceId)}
                >
                  {run.spaceId}
                </button>
              </span>
              <span className="cf-meta-item">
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
              <span className="cf-meta-item">
                更新于 {formatRelativeTime(run.updatedAt || run.createdAt)}
              </span>
              {store.lastSyncedAt ? (
                <span className="cf-meta-item cf-muted">
                  上次同步 {formatRelativeTime(store.lastSyncedAt)}
                </span>
              ) : null}
              <span className="cf-row-wrap">
                <CfPill tone="muted">{taskStats.total} 任务</CfPill>
                <CfPill tone={taskStats.open > 0 ? 'info' : 'muted'}>{taskStats.open} 待处理</CfPill>
                <CfPill tone={activeDispatchCount > 0 ? 'ok' : 'muted'}>
                  {activeDispatchCount} 活动派发
                </CfPill>
                <CfPill tone={openGatesCount > 0 ? 'warn' : 'muted'}>
                  {openGatesCount} 待裁决门
                </CfPill>
                <CfPill tone={(counts?.unread ?? 0) > 0 ? 'warn' : 'muted'}>
                  {counts?.unread ?? 0} 未读
                </CfPill>
              </span>
            </div>
          </div>
          <div className="cf-row-wrap cf-run-actions">
            {store.detailLoading ? <CfSpinner label="同步中" /> : null}
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => refresh(false)}
              disabled={store.detailLoading}
            >
              <RefreshCw
                size={13}
                className={store.detailLoading ? 'page-spin' : undefined}
                aria-hidden="true"
              />
              刷新
            </button>
            {!closed && (paused || run.state === 'open') ? (
              <button
                type="button"
                className="btn cf-btn-sm primary"
                onClick={() => void resumeRun()}
                disabled={actionBusy != null}
              >
                {actionBusy === 'resume' ? (
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                ) : (
                  <CirclePlay size={13} aria-hidden="true" />
                )}
                {paused ? '恢复' : '启动'}
              </button>
            ) : null}
            {!closed && !paused ? (
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void pauseRun()}
                disabled={actionBusy != null}
              >
                {actionBusy === 'pause' ? (
                  <Loader2 size={13} className="page-spin" aria-hidden="true" />
                ) : (
                  <CirclePause size={13} aria-hidden="true" />
                )}
                暂停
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
              >
                <Power size={13} aria-hidden="true" />
                关闭 Run
              </button>
            ) : null}
            <button
              type="button"
              className="btn cf-btn-sm cf-btn-danger-outline"
              onClick={() => {
                setResetError(null)
                setResetOpen(true)
              }}
              title="operator 重置活动任务/派发/参与者（保留历史）"
            >
              <RotateCcw size={13} aria-hidden="true" />
              重置
            </button>
          </div>
        </div>
        {actionError ? <CfError message={actionError} /> : null}
        {store.detailError ? (
          <p className="cf-notice cf-notice--warn">
            刷新 Run 详情失败：{store.detailError}（显示上次同步结果，可点击“刷新”重试）
          </p>
        ) : null}
        {paused ? (
          <p className="cf-notice cf-notice--warn">
            Run 已暂停：不能新建派发或启动 Worker；可继续查看消息/任务并由操作员恢复。
          </p>
        ) : null}
        {closed ? (
          <p className="cf-notice cf-notice--warn">Run 已{runStateLabel(run.state)}，当前为只读历史视图。</p>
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
              {taskStats.open}/{taskStats.total}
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
              <small className="cf-tab-badge">{counts?.unread}</small>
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
            aria-pressed={asideOpen}
            onClick={() => setAsideOpen((open) => !open)}
            title="查看决策门（窄屏抽屉）"
          >
            <Shield size={13} aria-hidden="true" />
            决策门 {openGatesCount > 0 ? `(${openGatesCount})` : ''}
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            aria-pressed={asideOpen}
            onClick={() => setAsideOpen((open) => !open)}
            title="查看参与者（窄屏抽屉）"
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
        <aside className="cf-collab-aside" data-open={asideOpen} aria-label="决策门与参与者">
          <GatePanel run={run} gates={store.gates} tasks={store.tasks} participants={participants} />
          <ParticipantsPanel run={run} participants={participants} />
        </aside>
      </div>

      {closeOpen ? (
        <ConfirmDialog
          title="关闭协作 Run"
          tone="danger"
          confirmLabel={
            closeBusy
              ? '提交中…'
              : closeTargetState === 'completed'
                ? '确认标记完成并关闭'
                : '确认取消并关闭'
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
                关闭 Run 后不能再新增任务、派发或发送消息；历史任务、消息、Worker 与决策门会保留供查看。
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
                  <option value="completed">已完成（completed）</option>
                  <option value="canceled">已取消（canceled）</option>
                </select>
              </CfField>
              <p className="cf-muted">关闭不会自动终止正在运行的 Worker 进程；如需停止请先在 Workers 页签操作。</p>
            </div>
          }
        />
      ) : null}

      {resetOpen ? (
        <ConfirmDialog
          title="重置协作 Run"
          tone="danger"
          confirmLabel={resetBusy ? '重置中…' : '确认重置 Run'}
          busy={resetBusy}
          error={resetError}
          onClose={() => {
            if (!resetBusy) setResetOpen(false)
          }}
          onConfirm={() => void confirmReset()}
          message={
            <div className="stack">
              <p>
                重置会取消所有活动任务与活动派发，并将当前参与者标记为已离开；历史消息与记录会保留。
                此操作由 operator 显式确认后执行，无法撤销。
              </p>
              <p className="cf-muted">
                当前：{taskStats.open} 个待处理任务 · {activeDispatchCount} 个活动派发 ·{' '}
                {counts?.participantActive ?? 0} 个活跃参与者
              </p>
            </div>
          }
        />
      ) : null}
    </div>
  )
}
