import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Columns3,
  ListTodo,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import {
  CfEmpty,
  CfError,
  CfField,
  CfPill,
  ConfirmDialog,
  ModalDialog,
} from '../components/ui'
import { collabStore, useCollabStore } from './collabStore'
import { DispatchDialog } from './DispatchPanel'
import TaskAssistance from './TaskAssistance'
import {
  TASK_STATE_OPTIONS,
  activeDispatchForTask,
  buildTaskBoard,
  computeTaskStats,
  dispatchIsActive,
  dispatchStateLabel,
  dispatchStateTone,
  filterTasks,
  formatLabelsInput,
  latestDispatchForTask,
  parseLabelsInput,
  participantRoleLabel,
  runCanOperate,
  sortTasks,
  taskStateLabel,
  taskStateTone,
  type CollabParticipant,
  type CollabRun,
  type CollabTask,
  type DispatchSuggestion,
} from './collabModel'

const COMPACT_TASK_QUERY = '(max-width: 1024px)'

function prefersCompactTaskView(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(COMPACT_TASK_QUERY).matches
  )
}

function priorityLabel(priority: number): string {
  if (priority >= 3) return '紧急'
  if (priority === 2) return '高'
  if (priority === 1) return '中'
  return '普通'
}

interface TaskDialogProps {
  runId: string
  task: CollabTask | null
  tasks: CollabTask[]
  participants: CollabParticipant[]
  defaultState?: string
  onClose: () => void
  onSaved: (task: CollabTask) => void
}

function TaskDialog({
  runId,
  task,
  tasks,
  participants,
  defaultState = 'todo',
  onClose,
  onSaved,
}: TaskDialogProps) {
  const [title, setTitle] = useState(task?.title ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  const [state, setState] = useState(task?.state ?? defaultState)
  const [priority, setPriority] = useState(task?.priority ?? 0)
  const [labels, setLabels] = useState(formatLabelsInput(task?.labels ?? []))
  const [assigneeSessionId, setAssigneeSessionId] = useState(task?.assigneeSessionId ?? '')
  const [parentTaskId, setParentTaskId] = useState(task?.parentTaskId ?? '')
  const [busy, setBusy] = useState(false)
  const [titleError, setTitleError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitErrorDetail, setSubmitErrorDetail] = useState<string | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)

  const parentOptions = tasks.filter((item) => item.id !== task?.id)
  const clearSubmitError = () => {
    if (submitError) setSubmitError(null)
    if (submitErrorDetail) setSubmitErrorDetail(null)
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!title.trim()) {
      setTitleError('任务标题不能为空。')
      setSubmitError(null)
      setSubmitErrorDetail(null)
      titleInputRef.current?.focus()
      return
    }
    setBusy(true)
    setTitleError(null)
    setSubmitError(null)
    setSubmitErrorDetail(null)
    try {
      const saved = task
        ? await collabStore.updateTask(task.id, {
            expectedVersion: task.version,
            title: title.trim(),
            description: description.trim(),
            state,
            priority,
            labels: parseLabelsInput(labels),
            assigneeSessionId: assigneeSessionId || null,
          })
        : await collabStore.createTask(runId, {
            title: title.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(priority ? { priority } : {}),
            ...(parseLabelsInput(labels).length > 0 ? { labels: parseLabelsInput(labels) } : {}),
            ...(assigneeSessionId ? { assigneeSessionId } : {}),
            ...(parentTaskId ? { parentTaskId } : {}),
          })
      onSaved(saved)
    } catch (caught) {
      setSubmitError('保存任务失败，已填写内容仍保留。请重试。')
      setSubmitErrorDetail(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title={task ? '编辑任务' : '新建任务'}
      subtitle={task ? `${task.id} · v${task.version}` : '任务会立即出现在任务板上，可随时编辑或分配'}
      size="wide"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-task-form"
            className="btn primary"
            disabled={busy}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : task ? (
              <Pencil size={14} aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '保存中…' : task ? '保存修改' : '创建任务'}
          </button>
        </>
      }
    >
      <form
        id="cf-task-form"
        className="cf-form"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <CfField
          label={
            <>
              标题
              <span className="cf-field-required">必填</span>
            </>
          }
          htmlFor="cf-task-title"
          error={titleError}
          errorId="cf-task-title-error"
        >
          <input
            id="cf-task-title"
            ref={titleInputRef}
            data-initial-focus
            className="cf-input"
            value={title}
            onChange={(event) => {
              const next = event.target.value
              setTitle(next)
              if (titleError && next.trim()) setTitleError(null)
              clearSubmitError()
            }}
            placeholder="例如：核对支付回调重试逻辑"
            maxLength={240}
            disabled={busy}
            aria-invalid={Boolean(titleError)}
            aria-describedby="cf-task-title-error"
          />
        </CfField>
        <CfField label="描述（可选）">
          <textarea
            className="cf-textarea"
            value={description}
            onChange={(event) => {
              setDescription(event.target.value)
              clearSubmitError()
            }}
            rows={4}
            placeholder="补充上下文、验收标准或注意事项…"
            disabled={busy}
          />
        </CfField>
        <div className="cf-form-grid">
          {task ? (
            <CfField label="状态">
              <select
                className="cf-select"
                value={state}
                onChange={(event) => {
                  setState(event.target.value)
                  clearSubmitError()
                }}
                disabled={busy}
              >
                {TASK_STATE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </CfField>
          ) : null}
          <CfField label="优先级">
            <select
              className="cf-select"
              value={priority}
              onChange={(event) => {
                setPriority(Number(event.target.value))
                clearSubmitError()
              }}
              disabled={busy}
            >
              <option value={0}>普通</option>
              <option value={1}>中</option>
              <option value={2}>高</option>
              <option value={3}>紧急</option>
            </select>
          </CfField>
          <CfField label="负责人（assignee）">
            <select
              className="cf-select"
              value={assigneeSessionId}
              onChange={(event) => {
                setAssigneeSessionId(event.target.value)
                clearSubmitError()
              }}
              disabled={busy}
            >
              <option value="">未分配</option>
              {participants.map((participant) => (
                <option key={participant.sessionId} value={participant.sessionId}>
                  {participant.title || participant.agentId || participant.sessionId} ·{' '}
                  {participantRoleLabel(participant.role)} · {participant.sessionId}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="标签（逗号分隔，可选）">
            <input
              className="cf-input"
              value={labels}
              onChange={(event) => {
                setLabels(event.target.value)
                clearSubmitError()
              }}
              placeholder="api, tests"
              disabled={busy}
            />
          </CfField>
          {!task ? (
            <CfField label="父任务（可选）">
              <select
                className="cf-select"
                value={parentTaskId}
                onChange={(event) => {
                  setParentTaskId(event.target.value)
                  clearSubmitError()
                }}
                disabled={busy}
              >
                <option value="">无父任务</option>
                {parentOptions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title} · {item.id}
                  </option>
                ))}
              </select>
            </CfField>
          ) : null}
        </div>
        <div className="cf-form-feedback">
          <CfError summary={submitError} message={submitErrorDetail} />
        </div>
      </form>
    </ModalDialog>
  )
}

interface TaskBoardProps {
  run: CollabRun
  participants: CollabParticipant[]
  onOpenSession: (sessionId: string) => void
}

export default function TaskBoard({ run, participants, onOpenSession }: TaskBoardProps) {
  const actions = useStudioActions()
  const store = useCollabStore((state) => state)
  const [view, setView] = useState<'board' | 'list'>(() =>
    !runCanOperate(run.state) || prefersCompactTaskView() ? 'list' : 'board',
  )
  const viewChosenRef = useRef(false)
  const lastRunIdRef = useRef(run.id)
  const [search, setSearch] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState('')
  const [dialog, setDialog] = useState<{ task: CollabTask | null } | null>(null)
  const [suggestion, setSuggestion] = useState<DispatchSuggestion | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CollabTask | null>(null)
  const [forceDelete, setForceDelete] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteErrorDetail, setDeleteErrorDetail] = useState<string | null>(null)
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const closed = !runCanOperate(run.state)
  const stats = useMemo(() => computeTaskStats(store.tasks), [store.tasks])
  const hasFilters = Boolean(search.trim() || assigneeFilter)
  const filteredTasks = useMemo(
    () => filterTasks(store.tasks, { search, assignee: assigneeFilter || undefined }),
    [store.tasks, search, assigneeFilter],
  )
  const noTasks = store.tasks.length === 0
  const filteredEmpty = !noTasks && filteredTasks.length === 0
  const columns = useMemo(() => buildTaskBoard(filteredTasks), [filteredTasks])
  const listed = useMemo(() => {
    const order = new Map(TASK_STATE_OPTIONS.map((option, index) => [option.value, index]))
    return sortTasks(filteredTasks).toSorted(
      (left, right) => (order.get(left.state) ?? 99) - (order.get(right.state) ?? 99),
    )
  }, [filteredTasks])
  const activeParticipants = useMemo(
    () => participants.filter((participant) => !participant.leftAt),
    [participants],
  )
  const tasksWithResults = useMemo(
    () => new Set(store.messages
      .filter((message) => message.kind === 'result' && message.fromKind !== 'system')
      .map((message) => message.taskId)),
    [store.messages],
  )
  const preferList =
    closed ||
    (stats.total > 0 && stats.open === 0 && stats.canceled > 0)
  const deleteActiveDispatches = deleteTarget
    ? store.dispatches.filter(
        (dispatch) => dispatch.taskId === deleteTarget.id && dispatchIsActive(dispatch.state),
      )
    : []
  const deleteWithDispatches = deleteActiveDispatches.length > 0 && forceDelete

  useEffect(() => {
    if (preferList) setView('list')
  }, [preferList])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(COMPACT_TASK_QUERY)
    const onChange = () => {
      if (!viewChosenRef.current) setView(query.matches ? 'list' : 'board')
    }
    query.addEventListener?.('change', onChange)
    return () => query.removeEventListener?.('change', onChange)
  }, [])

  useEffect(() => {
    if (lastRunIdRef.current === run.id) return
    lastRunIdRef.current = run.id
    viewChosenRef.current = false
    setView(!runCanOperate(run.state) || prefersCompactTaskView() ? 'list' : 'board')
  }, [run.id, run.state])

  const chooseView = (next: 'board' | 'list') => {
    viewChosenRef.current = true
    setView(next)
  }

  const changeState = async (task: CollabTask, nextState: string) => {
    if (closed || busyTaskId) return
    setBusyTaskId(task.id)
    setError(null)
    collabStore.patchTaskInState({ ...task, state: nextState })
    try {
      await collabStore.updateTask(task.id, {
        expectedVersion: task.version,
        state: nextState,
      })
    } catch (caught) {
      collabStore.patchTaskInState(task)
      const message = studioErrorText(caught)
      setError(message)
      actions.showToast('更新任务状态失败', message, 'error')
    } finally {
      setBusyTaskId(null)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError(null)
    setDeleteErrorDetail(null)
    try {
      await collabStore.deleteTask(deleteTarget.id, {
        expectedVersion: deleteTarget.version,
        ...(forceDelete ? { force: true } : {}),
      })
      actions.showToast('任务已删除', deleteTarget.title, 'ok')
      setDeleteTarget(null)
      setForceDelete(false)
    } catch (caught) {
      setDeleteError('删除失败，任务仍保留。请检查活动派发后重试。')
      setDeleteErrorDetail(studioErrorText(caught))
    } finally {
      setDeleteBusy(false)
    }
  }

  const renderTaskCard = (task: CollabTask, compact = false) => {
    const assignee = participants.find((item) => item.sessionId === task.assigneeSessionId)
    const activeDispatch = activeDispatchForTask(store.dispatches, task.id)
    const latestDispatch = latestDispatchForTask(store.dispatches, task.id) ?? activeDispatch
    const busy = busyTaskId === task.id
    return (
      <article
        key={task.id}
        className={`cf-task-card cf-task-card--${task.state}${compact ? ' cf-task-card--compact' : ''}`}
      >
        <header className="cf-task-card-head">
          <b className="cf-task-title" title={task.title}>
            {task.title}
          </b>
          {task.priority > 0 ? (
            <CfPill tone={task.priority >= 2 ? 'warn' : 'muted'}>
              {priorityLabel(task.priority)}
            </CfPill>
          ) : null}
        </header>
        {task.description ? (
          <p className="cf-task-desc">{task.description}</p>
        ) : null}
        {!compact && task.labels.length > 0 ? (
          <div className="cf-row-wrap cf-task-labels">
            {task.labels.map((label) => (
              <CfPill key={label} tone="muted">
                #{label}
              </CfPill>
            ))}
          </div>
        ) : null}
        <div className="cf-task-meta">
          <span className="cf-meta-item">
            负责人：
            {assignee ? (
              <button
                type="button"
                className="cf-link-btn"
                onClick={() => onOpenSession(assignee.sessionId)}
                title={`打开 ${assignee.sessionId}`}
              >
                {assignee.title || assignee.agentId || assignee.sessionId}
              </button>
            ) : (
              <span className="cf-muted">未分配</span>
            )}
          </span>
          {latestDispatch ? (
            <span className="cf-meta-item">
              派发：
              <CfPill tone={dispatchStateTone(latestDispatch.state)}>
                {dispatchStateLabel(latestDispatch.state)}
              </CfPill>
              {latestDispatch.keepOpen ? <CfPill tone="info">保持打开</CfPill> : null}
            </span>
          ) : null}
        </div>
        <TaskAssistance
          run={run}
          task={task}
          latestDispatch={latestDispatch}
          activeDispatch={activeDispatch}
          hasResult={tasksWithResults.has(task.id)}
          onSuggest={setSuggestion}
        />
        <div className="cf-task-actions">
          <label className="cf-inline-field">
            <span className="cf-sr-only">任务状态</span>
            <select
              className="cf-select cf-select-sm"
              value={task.state}
              aria-label={`修改任务 ${task.title} 的状态`}
              onChange={(event) => void changeState(task, event.target.value)}
              disabled={closed || busy}
            >
              {TASK_STATE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => setDialog({ task })}
            disabled={closed}
          >
            <Pencil size={12} aria-hidden="true" />
            编辑
          </button>
          <details className="cf-task-more">
            <summary className="btn cf-btn-sm" aria-label={`更多任务操作：${task.title}`}>
              更多
            </summary>
            <div className="cf-task-more-body">
              <span>
                任务 ID <code>{task.id}</code> · v{task.version}
              </span>
              <span>
                更新于{' '}
                <time title={task.updatedAt || task.createdAt}>
                  {formatRelativeTime(task.updatedAt || task.createdAt)}
                </time>
              </span>
              {latestDispatch ? (
                <span>
                  派发 <code>{latestDispatch.id}</code> ·{' '}
                  {dispatchStateLabel(latestDispatch.state)}
                  {latestDispatch.workerSessionId ? (
                    <button
                      type="button"
                      className="cf-link-btn cf-mono"
                      onClick={() => onOpenSession(latestDispatch.workerSessionId as string)}
                      title={`打开 Worker 会话 ${latestDispatch.workerSessionId}`}
                    >
                      {latestDispatch.workerSessionId}
                    </button>
                  ) : null}
                </span>
              ) : (
                <span>尚无派发记录</span>
              )}
              {compact && task.labels.length > 0 ? (
                <span className="cf-task-more-labels">
                  {task.labels.map((label) => (
                    <CfPill key={label} tone="muted">
                      #{label}
                    </CfPill>
                  ))}
                </span>
              ) : null}
              <button
                type="button"
                className="btn cf-btn-sm cf-btn-danger-outline"
                onClick={() => {
                  setDeleteTarget(task)
                  setForceDelete(false)
                  setDeleteError(null)
                  setDeleteErrorDetail(null)
                }}
                disabled={closed}
                title="删除任务"
              >
                <Trash2 size={12} aria-hidden="true" />
                删除
              </button>
            </div>
          </details>
        </div>
      </article>
    )
  }

  return (
    <div className="cf-taskboard">
      <div className="cf-taskboard-toolbar">
        <div className="cf-row-wrap">
          <label className="cf-search">
            <Search size={14} aria-hidden="true" />
            <span className="cf-sr-only">搜索任务</span>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索任务标题、描述、标签…"
              aria-label="搜索任务"
            />
          </label>
          <label className="cf-filter">
            <span>负责人</span>
            <select
              className="cf-select"
              value={assigneeFilter}
              onChange={(event) => setAssigneeFilter(event.target.value)}
            >
              <option value="">全部</option>
              {activeParticipants.map((participant) => (
                <option key={participant.sessionId} value={participant.sessionId}>
                  {participant.title || participant.agentId || participant.sessionId}
                </option>
              ))}
            </select>
          </label>
          <div className="cf-segmented" role="group" aria-label="任务视图">
            <button
              type="button"
              aria-pressed={view === 'board'}
              className={view === 'board' ? 'is-active' : ''}
              onClick={() => chooseView('board')}
            >
              <Columns3 size={13} aria-hidden="true" />
              看板
            </button>
            <button
              type="button"
              aria-pressed={view === 'list'}
              className={view === 'list' ? 'is-active' : ''}
              onClick={() => chooseView('list')}
            >
              <ListTodo size={13} aria-hidden="true" />
              列表
            </button>
          </div>
        </div>
        <div className="cf-row-wrap">
          <span className="cf-muted cf-task-stats" aria-live="polite">
            {hasFilters
              ? `筛选 ${filteredTasks.length} / ${stats.total} · `
              : `共 ${stats.total} · `}
            未完成 {stats.open} · 已完成 {stats.done}
            {stats.canceled > 0 ? ` · 已取消 ${stats.canceled}` : ''}
            {stats.blocked > 0 ? ` · 阻塞 ${stats.blocked}` : ''} · 完成率 {stats.donePercent}%
          </span>
          <button
            type="button"
            className="btn primary cf-btn-sm"
            onClick={() => setDialog({ task: null })}
            disabled={closed}
            title={closed ? 'Run 已关闭，不能新建任务' : '新建任务'}
          >
            <Plus size={13} aria-hidden="true" />
            新建任务
          </button>
        </div>
      </div>

      <div
        className="cf-progress"
        role="progressbar"
        aria-label="任务完成进度（不含已取消）"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={stats.donePercent}
      >
        <span style={{ width: `${stats.donePercent}%` }} />
      </div>

      {error ? <CfError message={error} /> : null}

      {noTasks ? (
        <CfEmpty
          icon={<ListTodo size={24} aria-hidden="true" />}
          title="暂无任务"
          description={
            closed
              ? '此 Run 已关闭，没有留下任务记录。'
              : '当前 Run 还没有任务。创建第一项任务后，可按状态、负责人和关键词筛选。'
          }
          action={closed ? undefined : (
            <button
              type="button"
              className="btn primary"
              onClick={() => setDialog({ task: null })}
            >
              <Plus size={13} aria-hidden="true" />
              新建任务
            </button>
          )}
        />
      ) : filteredEmpty ? (
        <CfEmpty
          icon={<Search size={24} aria-hidden="true" />}
          title="没有匹配的任务"
          description={`当前筛选匹配 0 条，共 ${store.tasks.length} 条任务。调整关键词或负责人，或一次清除全部筛选。`}
          action={
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSearch('')
                setAssigneeFilter('')
              }}
            >
              清除筛选
            </button>
          }
        />
      ) : view === 'board' ? (
        <div className="cf-board">
          {columns.map((column) => (
            <section key={column.state} className="cf-board-column" aria-label={column.label}>
              <header
                className="cf-board-column-head"
                style={{
                  borderColor: `color-mix(in srgb, var(--cf-col-${column.state}, var(--line)) 55%, var(--line))`,
                }}
              >
                <span>{column.label}</span>
                <small>{column.count}</small>
              </header>
              <div className="cf-board-column-body">
                {column.tasks.length === 0 ? (
                  <span className="cf-board-empty" aria-label="此列暂无任务" title="此列暂无任务">
                    —
                  </span>
                ) : (
                  column.tasks.map((task) => renderTaskCard(task))
                )}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="cf-task-list">
          {listed.map((task) => (
            <div key={task.id} className="cf-task-list-row">
              <CfPill tone={taskStateTone(task.state)}>{taskStateLabel(task.state)}</CfPill>
              <div className="cf-task-list-body">{renderTaskCard(task, true)}</div>
            </div>
          ))}
        </div>
      )}

      {suggestion && (
        <DispatchDialog
          run={run}
          participants={participants}
          tasks={store.tasks}
          initialSuggestion={suggestion}
          onClose={() => setSuggestion(null)}
        />
      )}

      {dialog ? (
        <TaskDialog
          runId={run.id}
          task={dialog.task}
          tasks={store.tasks}
          participants={participants}
          onClose={() => setDialog(null)}
          onSaved={(saved) => {
            setDialog(null)
            actions.showToast(dialog.task ? '任务已更新' : '任务已创建', saved.title, 'ok')
          }}
        />
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title="删除任务"
          tone="danger"
          confirmLabel={
            deleteBusy
              ? '删除中…'
              : deleteWithDispatches
                ? '删除任务并取消派发'
                : '确认删除'
          }
          busy={deleteBusy}
          error={deleteError}
          errorDetail={deleteErrorDetail}
          onClose={() => {
            if (!deleteBusy) setDeleteTarget(null)
          }}
          onConfirm={() => void confirmDelete()}
          message={
            <div className="stack">
              <p>
                将删除任务 <b>{deleteTarget.title}</b>（<code>{deleteTarget.id}</code>）。此操作不可恢复。
              </p>
              {deleteActiveDispatches.length > 0 ? (
                <div className="cf-notice cf-notice--warn">
                  <p>
                    该任务有 <b>{deleteActiveDispatches.length}</b> 个活动派发；默认会拒绝删除。勾选下方选项后将同时取消这些派发：
                  </p>
                  <ul className="cf-delete-dispatch-list">
                    {deleteActiveDispatches.map((dispatch) => (
                      <li key={dispatch.id}>
                        <code>{dispatch.id}</code>
                        <CfPill tone={dispatchStateTone(dispatch.state)}>
                          {dispatchStateLabel(dispatch.state)}
                        </CfPill>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {deleteActiveDispatches.length > 0 ? (
                <label className="cf-check">
                  <input
                    type="checkbox"
                    checked={forceDelete}
                    onChange={(event) => {
                      setForceDelete(event.target.checked)
                      if (event.target.checked) {
                        setDeleteError(null)
                        setDeleteErrorDetail(null)
                      }
                    }}
                    disabled={deleteBusy}
                  />
                  同时取消关联派发并强制删除
                </label>
              ) : null}
              {deleteWithDispatches ? (
                <p className="cf-delete-force-note">
                  确认后将删除任务并取消上述活动派发，操作不可恢复。
                </p>
              ) : null}
            </div>
          }
        />
      ) : null}
    </div>
  )
}
