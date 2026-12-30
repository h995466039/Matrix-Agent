import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import {
  ArrowDown,
  Bot,
  CheckCircle2,
  CircleStop,
  Eye,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { useStudio, useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import {
  CfEmpty,
  CfError,
  CfField,
  CfLoading,
  CfPill,
  ModalDialog,
} from '../components/ui'
import { getWorkspace } from '../fleet/fleetApi'
import { agentStore, useAgentStore } from '../agents/agentStore'
import { collabStore, useCollabStore } from './collabStore'
import { useSuggestions } from './AssistanceProvider'
import { AlertText, ReviewResult } from './TaskAssistance'
import {
  activeDispatchForTask,
  dispatchIsActive,
  dispatchStateLabel,
  dispatchStateTone,
  participantRoleLabel,
  runCanOperate,
  sessionStateLabel,
  sessionStateTone,
  taskAssistance,
  workerDisplayName,
  workerLatestDispatch,
  type CollabDispatch,
  type CollabParticipant,
  type CollabRun,
  type CollabTask,
  type CollabWorker,
  type DispatchSuggestion,
} from './collabModel'
import type { CollabDispatchAction, CreateCollabDispatchInput } from './collabApi'

function actionLabel(action: CollabDispatchAction): string {
  switch (action) {
    case 'stop':
      return '停止'
    case 'abandon':
      return '放弃'
    case 'release':
      return '释放'
    case 'keep_open':
      return '保持打开'
    case 'retry':
      return '重试'
    default:
      return action
  }
}

function actionButtonLabel(action: CollabDispatchAction): string {
  switch (action) {
    case 'abandon':
      return '放弃并隔离旧输出'
    case 'release':
      return '释放 Worker'
    case 'retry':
      return '重试派发'
    default:
      return actionLabel(action)
  }
}

function dispatchRetryable(state: string): boolean {
  return state === 'failed' || state === 'abandoned' || state === 'canceled'
}

function compactId(id: string): string {
  return id.length > 24 ? `${id.slice(0, 11)}…${id.slice(-8)}` : id
}

type DispatchSurface = 'worker' | 'dispatch'

interface DispatchActionFailure {
  action: CollabDispatchAction
  surface: DispatchSurface
  message: string
}

function dispatchFailureNextStep(action: CollabDispatchAction): string {
  switch (action) {
    case 'stop':
      return '可重试停止。'
    case 'abandon':
      return '可重试放弃。'
    case 'release':
      return '可重试释放。'
    case 'keep_open':
      return '可重试设置保持打开。'
    case 'retry':
      return '可重试创建派发。'
    default:
      return '操作未生效，可重试。'
  }
}

function dispatchFailureState(action: CollabDispatchAction): string {
  switch (action) {
    case 'stop':
      return '派发仍保持活动状态'
    case 'abandon':
      return '派发状态未改变'
    case 'release':
      return 'Worker 会话尚未释放'
    case 'keep_open':
      return '保持打开设置未生效'
    case 'retry':
      return '未创建新的派发'
    default:
      return '操作未生效'
  }
}

function revealDispatchFeedback(dispatchId: string, surface: DispatchSurface): void {
  const feedback = document.getElementById(`cf-dispatch-feedback-${surface}-${dispatchId}`)
  const scroller = feedback?.closest<HTMLElement>('.cf-dispatch-panel')
  if (!feedback || !scroller) return
  const zone = feedback.closest<HTMLElement>('.cf-dispatch-action-zone') ?? feedback
  const zoneRect = zone.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  const pad = 10
  if (zoneRect.height >= scrollerRect.height - pad * 2) {
    scroller.scrollTop += zoneRect.top - (scrollerRect.top + pad)
  } else if (zoneRect.top < scrollerRect.top + pad) {
    scroller.scrollTop -= scrollerRect.top + pad - zoneRect.top
  } else if (zoneRect.bottom > scrollerRect.bottom - pad) {
    scroller.scrollTop += zoneRect.bottom - (scrollerRect.bottom - pad)
  }
  feedback
    .querySelector<HTMLButtonElement>('[data-dispatch-retry]')
    ?.focus({ preventScroll: true })
}

interface WorkerReadItem {
  seq: number
  kind: string
  role: string
  summary: string
  createdAt: string
}

function WorkerReadDialog({
  sessionId,
  title,
  onClose,
}: {
  sessionId: string
  title: string
  onClose: () => void
}) {
  const [items, setItems] = useState<WorkerReadItem[]>([])
  const [nextAfter, setNextAfter] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [lastAttemptAppend, setLastAttemptAppend] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const [newItemStartSeq, setNewItemStartSeq] = useState<number | null>(null)
  const [newItemCount, setNewItemCount] = useState(0)
  const itemsRef = useRef<WorkerReadItem[]>([])
  const listRef = useRef<HTMLDivElement | null>(null)
  const pendingScrollTopRef = useRef<number | null>(null)

  const load = useCallback(
    async (after?: number) => {
      const append = after != null && after > 0
      setLastAttemptAppend(append)
      if (append) setLoadingMore(true)
      else setLoading(true)
      setError(null)
      setErrorDetail(null)
      try {
        const result = await collabStore.readWorker(sessionId, {
          ...(after != null ? { after } : {}),
          limit: 80,
        })
        const current = append ? itemsRef.current : []
        const seen = new Set(current.map((item) => item.seq))
        const fresh = append
          ? result.items.filter((item) => item.seq === 0 || !seen.has(item.seq))
          : result.items
        const nextItems = append ? [...current, ...fresh] : result.items
        if (append) {
          pendingScrollTopRef.current = listRef.current?.scrollTop ?? 0
          setNewItemStartSeq(fresh.length > 0 ? fresh[0]!.seq : null)
          setNewItemCount(fresh.length)
        } else {
          pendingScrollTopRef.current = 0
          setNewItemStartSeq(null)
          setNewItemCount(0)
        }
        itemsRef.current = nextItems
        setItems(nextItems)
        setNextAfter(result.nextAfter)
        setHasMore(result.hasMore && result.items.length > 0)
        setLoadedOnce(true)
      } catch (caught) {
        setError(
          append
            ? '加载更多失败，已读取内容仍保留。请重试。'
            : '读取输出失败，可重试。',
        )
        setErrorDetail(studioErrorText(caught))
      } finally {
        setLoading(false)
        setLoadingMore(false)
      }
    },
    [sessionId],
  )

  useEffect(() => {
    void load()
  }, [load])

  useLayoutEffect(() => {
    const pending = pendingScrollTopRef.current
    if (pending == null) return
    pendingScrollTopRef.current = null
    if (listRef.current) listRef.current.scrollTop = pending
  }, [items])

  const jumpToNewItem = () => {
    if (newItemStartSeq == null) return
    const list = listRef.current
    const target = list?.querySelector<HTMLElement>(`[data-seq="${newItemStartSeq}"]`)
    if (!list || !target) return
    const reduceMotion =
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.hasAttribute('data-reduce-motion')
    const top =
      list.scrollTop +
      target.getBoundingClientRect().top -
      list.getBoundingClientRect().top -
      8
    list.scrollTo({
      top: Math.max(0, top),
      behavior: reduceMotion ? 'auto' : 'smooth',
    })
    target.focus({ preventScroll: true })
  }

  const retryAppend = Boolean(error && loadedOnce && lastAttemptAppend)
  const primaryLabel = error
    ? retryAppend
      ? '重试加载更多'
      : '重试读取'
    : hasMore && items.length > 0
      ? '加载更多'
      : '关闭'
  const primaryAction = error
    ? () => void load(retryAppend ? nextAfter : undefined)
    : hasMore && items.length > 0
      ? () => void load(nextAfter)
      : onClose
  const primaryBusy = loading || loadingMore

  return (
    <ModalDialog
      title="读取 Worker 输出"
      subtitle={`${title} · 有界读取（截断并脱敏的摘要）`}
      size="wide"
      onClose={onClose}
      footer={
        <>
          {loadedOnce ? (
            <button
              type="button"
              className="btn"
              onClick={() => void load()}
              disabled={loading || loadingMore}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
          ) : null}
          {primaryLabel !== '关闭' ? (
            <button
              type="button"
              className="btn"
              onClick={onClose}
              disabled={loading || loadingMore}
            >
              关闭
            </button>
          ) : null}
          <button
            type="button"
            className="btn primary"
            onClick={primaryAction}
            disabled={primaryBusy && !error}
          >
            {primaryBusy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : error ? (
              <RotateCcw size={14} aria-hidden="true" />
            ) : null}
            {primaryLabel}
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="cf-muted">
          仅展示截断并脱敏的输出摘要；完整终端内容不会在这里被改写为聊天消息。
        </p>
        <details className="cf-tech-details cf-worker-read-tech">
          <summary>读取范围与会话</summary>
          <div className="cf-tech-grid">
            <span>
              Worker 会话 <code>{sessionId}</code>
            </span>
            <span>每次最多读取 80 条；分页时保留当前阅读位置。</span>
          </div>
        </details>
        {loadedOnce ? (
          <div className="cf-worker-read-status" aria-live="polite">
            <span>已加载 {items.length} 条</span>
            {newItemStartSeq != null && newItemCount > 0 ? (
              <>
                <span className="cf-worker-read-new">
                  本次新增 {newItemCount} 条 · 首条 #{newItemStartSeq}
                </span>
                <button type="button" className="btn cf-btn-sm" onClick={jumpToNewItem}>
                  <ArrowDown size={12} aria-hidden="true" />
                  跳到新增首条 #{newItemStartSeq}
                </button>
              </>
            ) : null}
            {items.length > 0 && !hasMore ? (
              <span className="cf-muted">已到末尾</span>
            ) : null}
          </div>
        ) : null}
        {loading && items.length === 0 ? <CfLoading label="读取 Worker 输出摘要…" /> : null}
        <CfError summary={error} message={errorDetail} />
        {loadedOnce && !loading && items.length === 0 && !error ? (
          <CfEmpty title="暂无输出摘要" description="该 Worker 尚未产生可读事件/输出，或已被释放归档。" />
        ) : null}
        {items.length > 0 ? (
          <div
            className="cf-worker-read-list"
            ref={listRef}
            tabIndex={0}
            aria-label="Worker 输出摘要"
          >
            {items.map((item, index) => (
              <article
                key={`${item.seq}:${index}`}
                className="cf-worker-read-item"
                data-seq={item.seq}
                tabIndex={-1}
              >
                <header className="cf-row-wrap">
                  <span className="cf-mono cf-muted">#{item.seq}</span>
                  <CfPill tone="muted">{item.kind}</CfPill>
                  <CfPill tone="info">{item.role}</CfPill>
                  <time className="cf-muted">{formatRelativeTime(item.createdAt)}</time>
                </header>
                <pre className="cf-worker-read-summary">{item.summary || '（空摘要）'}</pre>
              </article>
            ))}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  )
}

interface DispatchDialogProps {
  run: CollabRun
  participants: CollabParticipant[]
  tasks: CollabTask[]
  initialSuggestion?: DispatchSuggestion
  onClose: () => void
  onCreated?: (sessionId: string | null) => void
}

export function DispatchDialog({ run, participants, tasks, initialSuggestion, onClose, onCreated }: DispatchDialogProps) {
  const actions = useStudioActions()
  const data = useSuggestions()
  const dispatches = useCollabStore((state) => state.dispatches)
  const studioProjects = useStudio((state) => state.projects)
  const agentState = useAgentStore((state) => state)
  const activeParticipants = participants.filter((participant) => !participant.leftAt)
  const [suggestion, setSuggestion] = useState(initialSuggestion)
  const [mode, setMode] = useState<'session' | 'spawn'>(
    initialSuggestion || activeParticipants.length > 0 ? 'session' : 'spawn',
  )
  const [taskId, setTaskId] = useState(initialSuggestion?.taskId ?? '')
  const [recipientSessionId, setRecipientSessionId] = useState(
    initialSuggestion?.recipientSessionId ?? activeParticipants[0]?.sessionId ?? '',
  )
  const [prompt, setPrompt] = useState('')
  const [autoSettle, setAutoSettle] = useState(true)
  const [agentId, setAgentId] = useState('')
  const [chatMode, setChatMode] = useState<'chat' | 'terminal'>('chat')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState<'' | 'low' | 'medium' | 'high'>('')
  const [profileId, setProfileId] = useState('')
  const [projectId, setProjectId] = useState('')
  const [worktreeMode, setWorktreeMode] = useState<'dedicated' | 'new' | 'reuse'>('dedicated')
  const [spawnTitle, setSpawnTitle] = useState('')
  const [workspaceProjects, setWorkspaceProjects] = useState<
    Array<{ id: string; code: string; name: string }>
  >([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)

  useEffect(() => {
    if (!agentState.runtimesLoaded) {
      void agentStore.loadRuntimes().catch(() => undefined)
    }
    let cancelled = false
    void getWorkspace(run.spaceId)
      .then((workspace) => {
        if (cancelled) return
        const options =
          workspace.repos.length > 0
            ? workspace.repos.map((repo) => ({
                id: repo.projectId,
                code: repo.projectCode || repo.projectId,
                name: repo.projectName || repo.projectCode || repo.projectId,
              }))
            : workspace.members.map((member) => ({
                id: member.projectId,
                code: member.projectCode || member.projectId,
                name: member.projectName || member.projectCode || member.projectId,
              }))
        setWorkspaceProjects(options)
        setProjectId((current) =>
          current && options.some((item) => item.id === current) ? current : options[0]?.id ?? '',
        )
      })
      .catch(() => {
        if (!cancelled) setWorkspaceProjects([])
      })
    return () => {
      cancelled = true
    }
  }, [run.spaceId, agentState.runtimesLoaded])

  useEffect(() => {
    if (agentId) return
    const installed = agentState.runtimes.find((runtime) => runtime.installed && runtime.enabled)
    const fallback = installed ?? agentState.runtimes[0]
    if (fallback) setAgentId(fallback.agentId)
  }, [agentId, agentState.runtimes])

  const selectedRuntime = useMemo(
    () => agentState.runtimes.find((runtime) => runtime.agentId === agentId) ?? null,
    [agentState.runtimes, agentId],
  )

  useEffect(() => {
    if (!agentId) return
    setProfileId('')
    setModel(selectedRuntime?.defaultModel ?? '')
    void agentStore.loadProfiles(agentId)
    // Only reset defaults when selecting another runtime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  const projectOptions =
    workspaceProjects.length > 0
      ? workspaceProjects
      : studioProjects.map((project) => ({
          id: project.id,
          code: project.code,
          name: project.name,
        }))
  const profiles = agentState.profiles.filter((profile) => profile.agentId === agentId)
  const models = selectedRuntime?.models.map((item) => item.id) ?? []
  const selectedTask = tasks.find((task) => task.id === taskId) ?? null
  const info = selectedTask && taskAssistance(selectedTask, data, activeDispatchForTask(dispatches, taskId))
  const current = info?.suggestion
  const stale = suggestion && (
    suggestion.recommendationId !== current?.recommendationId ||
    suggestion.taskVersion !== current.taskVersion ||
    suggestion.recipientSessionId !== current.recipientSessionId ||
    !activeParticipants.some((participant) => participant.sessionId === suggestion.recipientSessionId)
  )
  const agentInstalled = Boolean(selectedRuntime?.installed && selectedRuntime?.enabled)
  const canSubmit =
    !busy && !stale &&
    (mode === 'session'
      ? Boolean(recipientSessionId)
      : Boolean(agentId) && agentInstalled) &&
    runCanOperate(run.state) &&
    run.state !== 'paused'

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy || stale) return
    if (mode === 'session' && !recipientSessionId) {
      setError('请选择要接收派发的参与者会话。')
      setErrorDetail(null)
      return
    }
    if (mode === 'spawn' && !agentId) {
      setError('请选择用于启动 Worker 的 Agent 运行时。')
      setErrorDetail(null)
      return
    }
    if (mode === 'spawn' && !agentInstalled) {
      setError('所选 Agent 运行时未安装或已停用，无法启动 Worker。')
      setErrorDetail(null)
      return
    }
    const input: CreateCollabDispatchInput = {
      mode,
      ...(taskId ? { taskId } : {}),
      ...(suggestion ? { recommendationId: suggestion.recommendationId } : {}),
      ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
      autoSettle,
      ...(mode === 'session'
        ? { recipientSessionId }
        : {
            spawn: {
              agentId,
              mode: chatMode,
              ...(model.trim() ? { model: model.trim() } : {}),
              ...(effort ? { effort } : {}),
              ...(profileId ? { profileId } : {}),
              ...(projectId ? { projectId } : {}),
              worktreeMode,
              ...(spawnTitle.trim()
                ? { title: spawnTitle.trim() }
                : selectedTask
                  ? { title: selectedTask.title }
                  : {}),
            },
          }),
    }
    setBusy(true)
    setError(null)
    setErrorDetail(null)
    try {
      const result = await collabStore.createDispatch(run.id, input)
      actions.showToast(
        mode === 'spawn' ? 'Worker 派发已创建' : '派发已发送',
        result.sessionId
          ? `会话 ${result.sessionId} · 派发 ${result.dispatch.id}`
          : `派发 ${result.dispatch.id}`,
        'ok',
      )
      onCreated?.(result.sessionId)
      onClose()
    } catch (caught) {
      setError('派发创建失败，表单设置仍保留。请重试。')
      setErrorDetail(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建派发 / 启动 Worker"
      subtitle={`${run.title} · 任务：${selectedTask ? selectedTask.title : '不关联任务'}`}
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
            form="cf-dispatch-form"
            className="btn primary"
            disabled={!canSubmit}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {busy ? '提交中…' : mode === 'spawn' ? '启动并派发 Worker' : '发送派发'}
          </button>
        </>
      }
    >
      <form id="cf-dispatch-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        {run.state === 'paused' ? (
          <p className="cf-notice cf-notice--warn">Run 当前已暂停，需先恢复为进行中才能派发。</p>
        ) : null}
        <CfField label="任务（可选）">
          <select
            className="cf-select"
            value={taskId}
            onChange={(event) => {
              setSuggestion(undefined)
              setTaskId(event.target.value)
            }}
            disabled={busy}
          >
            <option value="">不关联任务</option>
            {tasks
              .toSorted((a, b) => a.sortOrder - b.sortOrder)
              .map((task) => (
                <option key={task.id} value={task.id}>
                  {task.title} · {task.id}
                </option>
              ))}
          </select>
        </CfField>

        {stale ? (
          <p className="cf-notice cf-notice--warn" role="alert">
            分工建议已失效，请重新选择接收者或返回任务卡重新匹配。
          </p>
        ) : mode === 'session' && current && info?.candidate ? (
          <div className="cf-row-wrap cf-so-status">
            <span>
              {info.assignment?.status === 'fallback' ? '规则推荐' : 'System One 建议'} · {info.candidate.title || info.candidate.agentId}
            </span>
            {suggestion ? (
              <span>已预填，发送后同步负责人和任务状态</span>
            ) : (
              <button type="button" className="cf-link-btn" disabled={busy} onClick={() => {
                setRecipientSessionId(current.recipientSessionId)
                setSuggestion(current)
              }}>使用建议</button>
            )}
          </div>
        ) : null}

        <fieldset className="cf-fieldset">
          <legend>派发模式</legend>
          <div className="cf-segmented" role="group" aria-label="派发模式">
            <button
              type="button"
              aria-pressed={mode === 'session'}
              className={mode === 'session' ? 'is-active' : ''}
              onClick={() => setMode('session')}
              disabled={busy || activeParticipants.length === 0}
              title={
                activeParticipants.length === 0
                  ? 'Run 内没有可接收派发的活跃参与者'
                  : '向 Run 内已有参与者会话发送派发指令'
              }
            >
              已有会话
            </button>
            <button
              type="button"
              aria-pressed={mode === 'spawn'}
              className={mode === 'spawn' ? 'is-active' : ''}
              onClick={() => {
                setSuggestion(undefined)
                setMode('spawn')
              }}
              disabled={busy}
            >
              启动新 Worker
            </button>
          </div>
        </fieldset>

        {mode === 'session' ? (
          <CfField label="接收者">
            <select
              className="cf-select"
              value={recipientSessionId}
              onChange={(event) => {
                setSuggestion(undefined)
                setRecipientSessionId(event.target.value)
              }}
              disabled={busy}
            >
              <option value="">请选择参与者会话</option>
              {activeParticipants.map((participant) => (
                <option key={participant.sessionId} value={participant.sessionId}>
                  {participant.title || participant.agentId || participant.sessionId} ·{' '}
                  {participantRoleLabel(participant.role)} · {participant.sessionId}
                </option>
              ))}
            </select>
          </CfField>
        ) : (
          <div className="cf-form-grid">
            <CfField label="Agent">
              <select
                className="cf-select"
                value={agentId}
                onChange={(event) => setAgentId(event.target.value)}
                disabled={busy || agentState.runtimesLoading}
              >
                {agentState.runtimes.length === 0 ? <option value="">（暂无探测结果）</option> : null}
                {agentState.runtimes.map((runtime) => (
                  <option key={runtime.agentId} value={runtime.agentId}>
                    {runtime.displayName} · {runtime.agentId}
                    {runtime.installed ? (runtime.enabled ? '' : '（已停用）') : '（未安装）'}
                  </option>
                ))}
              </select>
            </CfField>
            <CfField label="运行方式">
              <select
                className="cf-select"
                value={chatMode}
                onChange={(event) =>
                  setChatMode(event.target.value === 'terminal' ? 'terminal' : 'chat')
                }
                disabled={busy}
              >
                <option value="chat">Chat</option>
                <option value="terminal">终端</option>
              </select>
            </CfField>
            <CfField label="运行配置（可选）">
              <select
                className="cf-select"
                value={profileId}
                onChange={(event) => setProfileId(event.target.value)}
                disabled={busy}
              >
                <option value="">默认环境</option>
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.label}
                    {profile.isDefault ? '（默认）' : ''}
                  </option>
                ))}
              </select>
            </CfField>
            <CfField label="模型（可选，可手动输入）">
              <input
                className="cf-input cf-mono"
                list="cf-dispatch-models"
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder={selectedRuntime?.defaultModel || '留空使用默认模型'}
                disabled={busy}
              />
              <datalist id="cf-dispatch-models">
                {models.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </CfField>
            <CfField label="推理强度">
              <select
                className="cf-select"
                value={effort}
                onChange={(event) =>
                  setEffort(event.target.value as '' | 'low' | 'medium' | 'high')
                }
                disabled={busy}
              >
                <option value="">默认</option>
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </select>
            </CfField>
            <CfField label="项目（默认使用任务/工作区首仓）">
              <select
                className="cf-select"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                disabled={busy}
              >
                <option value="">自动选择</option>
                {projectOptions.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name || project.code} · {project.code}
                  </option>
                ))}
              </select>
            </CfField>
            <CfField label="工作树模式">
              <select
                className="cf-select"
                value={worktreeMode}
                onChange={(event) =>
                  setWorktreeMode(
                    event.target.value === 'reuse'
                      ? 'reuse'
                      : event.target.value === 'new'
                        ? 'new'
                        : 'dedicated',
                  )
                }
                disabled={busy}
              >
                <option value="dedicated">独立工作树（每个 Worker 一份）</option>
                <option value="new">新建工作树</option>
                <option value="reuse">复用现有工作树（可能冲突）</option>
              </select>
            </CfField>
            <CfField label="Worker 标题（可选，默认取任务标题）">
              <input
                className="cf-input"
                value={spawnTitle}
                onChange={(event) => setSpawnTitle(event.target.value)}
                placeholder={selectedTask?.title || 'Worker'}
                disabled={busy}
              />
            </CfField>
          </div>
        )}

        {mode === 'spawn' && selectedRuntime && !agentInstalled ? (
          <p className="cf-notice cf-notice--warn">
            未安装/已停用：{selectedRuntime.remediation || '请在 Agents 页面查看安装提示并重新探测。'}
          </p>
        ) : null}

        <CfField
          label="补充指令（可选）"
          hint="任务标题、描述、Run 目标与协作说明会自动组合为 Worker 的初始指令。"
        >
          <textarea
            className="cf-textarea"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={3}
            placeholder="补充给 Worker 的额外说明…"
            disabled={busy}
          />
        </CfField>
        <label className="cf-check">
          <input
            type="checkbox"
            checked={autoSettle}
            onChange={(event) => setAutoSettle(event.target.checked)}
            disabled={busy}
          />
          完成后自动结算
        </label>
        <details className="cf-tech-details cf-dispatch-advanced">
          <summary>高级参数与命名说明</summary>
          <dl className="cf-tech-list">
            <div>
              <dt>已有会话</dt>
              <dd>
                接口模式 <code>session</code>，接收者字段 <code>recipientSessionId</code>
              </dd>
            </div>
            <div>
              <dt>启动新 Worker</dt>
              <dd>
                接口模式 <code>spawn</code>，工作树模式 <code>dedicated / new / reuse</code>
              </dd>
            </div>
            <div>
              <dt>完成后自动结算</dt>
              <dd>
                参数 <code>autoSettle</code>：Worker 空闲且有输出后自动结束本次派发
              </dd>
            </div>
            <div>
              <dt>保持打开</dt>
              <dd>
                参数 <code>keepOpen / keep_open</code>：完成后保留 Worker 以继续接收消息
              </dd>
            </div>
          </dl>
        </details>
        <CfError summary={error} message={errorDetail} />
      </form>
    </ModalDialog>
  )
}

interface DispatchPanelProps {
  run: CollabRun
  participants: CollabParticipant[]
  onOpenSession: (sessionId: string) => void
}

export default function DispatchPanel({ run, participants, onOpenSession }: DispatchPanelProps) {
  const actions = useStudioActions()
  const assistance = useSuggestions()
  const store = useCollabStore((state) => state)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [readTarget, setReadTarget] = useState<CollabWorker | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [actionFailures, setActionFailures] = useState<Record<string, DispatchActionFailure>>({})

  const taskMap = useMemo(() => new Map(store.tasks.map((task) => [task.id, task])), [store.tasks])
  const dispatches = useMemo(
    () =>
      store.dispatches.toSorted(
        (left, right) => (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0),
      ),
    [store.dispatches],
  )
  const workers = useMemo(
    () =>
      store.workers.toSorted((left, right) => {
        const leftActive = left.currentDispatch && dispatchIsActive(left.currentDispatch.state)
        const rightActive = right.currentDispatch && dispatchIsActive(right.currentDispatch.state)
        if (leftActive !== rightActive) return leftActive ? -1 : 1
        return (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0)
      }),
    [store.workers],
  )

  const actOnDispatch = async (
    dispatch: CollabDispatch,
    action: CollabDispatchAction,
    surface: DispatchSurface,
  ) => {
    const key = `${dispatch.id}:${action}`
    if (busyKey) return
    setBusyKey(key)
    setActionFailures((current) => {
      if (!current[dispatch.id]) return current
      const next = { ...current }
      delete next[dispatch.id]
      return next
    })
    try {
      await collabStore.dispatchAction(dispatch.id, action, dispatch.fenceEpoch)
      actions.showToast(
        `派发已${actionLabel(action)}`,
        `${dispatch.id}${action === 'release' ? ' · Worker 输出已归档并释放会话' : ''}`,
        'ok',
      )
    } catch (caught) {
      const message = studioErrorText(caught)
      const failure: DispatchActionFailure = { action, surface, message }
      setActionFailures((current) => ({ ...current, [dispatch.id]: failure }))
      actions.showToast(
        `${actionLabel(action)}失败`,
        `${dispatchFailureState(action)}，${dispatchFailureNextStep(action)} 详情见该派发卡片。`,
        'error',
      )
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => revealDispatchFeedback(dispatch.id, surface))
      })
    } finally {
      setBusyKey(null)
    }
  }

  const renderDispatchFailure = (dispatch: CollabDispatch, surface: DispatchSurface) => {
    const failure = actionFailures[dispatch.id]
    if (!failure || failure.surface !== surface) return null
    const label = actionLabel(failure.action)
    return (
      <div
        id={`cf-dispatch-feedback-${surface}-${dispatch.id}`}
        className="cf-dispatch-feedback"
        role="alert"
        data-dispatch-feedback={dispatch.id}
        data-dispatch-surface={surface}
      >
        <div className="cf-dispatch-feedback-copy">
          <strong>
            {label}失败，{dispatchFailureState(failure.action)}
          </strong>
          <span>{dispatchFailureNextStep(failure.action)}</span>
        </div>
        <button
          type="button"
          className="btn cf-btn-sm"
          data-dispatch-retry
          onClick={() => void actOnDispatch(dispatch, failure.action, surface)}
          disabled={Boolean(busyKey)}
        >
          {failure.action === 'retry' ? '再次尝试派发' : `重试${label}`}
        </button>
        <details>
          <summary>错误详情</summary>
          <code>{failure.message}</code>
        </details>
      </div>
    )
  }

  const renderWorkerCard = (worker: CollabWorker) => {
    const latest = workerLatestDispatch(worker, store.dispatches)
    const active = latest ? dispatchIsActive(latest.state) : false
    const retryable = latest ? dispatchRetryable(latest.state) : false
    const task = latest ? taskMap.get(latest.taskId ?? '') ?? null : null
    const workerName = workerDisplayName(worker)
    const sessionBusy = busyKey?.startsWith(`${latest?.id ?? ''}:`) ?? false
    return (
      <article key={worker.sessionId} className="cf-worker-card">
        <header className="cf-worker-card-head">
          <span className="cf-avatar" aria-hidden="true">
            <Bot size={15} />
          </span>
          <div className="cf-worker-title">
            <div className="cf-row-wrap">
              <b>{workerName}</b>
              <CfPill tone={sessionStateTone(worker.state)}>{sessionStateLabel(worker.state)}</CfPill>
              <CfPill tone="muted">{participantRoleLabel(worker.role)}</CfPill>
            </div>
            <small className="cf-muted">
              {worker.agentName || worker.agentId || 'Agent'}
              {worker.model ? ` · ${worker.model}` : ''}
              {worker.mode ? ` · ${worker.mode === 'terminal' ? '终端' : 'Chat'}` : ''}
            </small>
          </div>
        </header>
        <div className="cf-worker-meta">
          {task ? (
            <span className="cf-meta-item">
              任务：<b>{task.title}</b>
            </span>
          ) : (
            <span className="cf-muted">未关联任务</span>
          )}
          {latest ? (
            <span className="cf-meta-item">
              派发：
              <CfPill tone={dispatchStateTone(latest.state)}>
                {dispatchStateLabel(latest.state)}
              </CfPill>
              {latest.keepOpen ? <CfPill tone="info">保持打开</CfPill> : null}
            </span>
          ) : null}
          <span className="cf-meta-item">
            最后活动{' '}
            {formatRelativeTime(worker.lastActivityAt ?? worker.updatedAt)}
          </span>
        </div>
        {assistance?.alerts.filter((alert) => alert.dispatchId === latest?.id).map((alert) => (
          <AlertText key={alert.kind} alert={alert} />
        ))}
        {retryable && latest ? (
          <p className="cf-worker-retry-hint">
            <RotateCcw size={12} aria-hidden="true" />
            <span>
              上次派发 <code>{latest.id}</code> {dispatchStateLabel(latest.state)}，可直接重试
              {task ? `任务「${task.title}」` : '本次派发'}。
            </span>
          </p>
        ) : null}
        <details className="cf-tech-details cf-worker-details">
          <summary>
            <Layers size={12} aria-hidden="true" />
            技术详情
          </summary>
          <dl className="cf-tech-list">
            <div>
              <dt>Worker 会话</dt>
              <dd>
                <button
                  type="button"
                  className="cf-link-btn cf-mono"
                  onClick={() => onOpenSession(worker.sessionId)}
                >
                  {worker.sessionId}
                </button>
              </dd>
            </div>
            <div>
              <dt>Agent</dt>
              <dd>
                {worker.agentName || worker.agentId || '—'}
                {worker.agentId ? (
                  <>
                    {' '}
                    · <code>{worker.agentId}</code>
                  </>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>工作树</dt>
              <dd>{worker.worktreePath ? <code>{worker.worktreePath}</code> : '无'}</dd>
            </div>
            {worker.pid ? (
              <div>
                <dt>PID</dt>
                <dd>
                  <code>{worker.pid}</code>
                </dd>
              </div>
            ) : null}
            {latest ? (
              <div>
                <dt>当前派发</dt>
                <dd>
                  <code>{latest.id}</code> · 代次 #{latest.fenceEpoch}
                </dd>
              </div>
            ) : null}
          </dl>
        </details>
        <div className="cf-worker-output">
          <small className="cf-muted">最近输出摘要：</small>
          <p>
            {worker.latestOutput
              ? worker.latestOutput.length > 240
                ? `${worker.latestOutput.slice(0, 240)}…`
                : worker.latestOutput
              : '暂无摘要，点击“读取输出”查看有界事件/转写摘要。'}
          </p>
        </div>
        <div className="cf-dispatch-action-zone">
          {latest ? renderDispatchFailure(latest, 'worker') : null}
          <div className="cf-row-wrap cf-worker-actions">
            <button
              type="button"
              className={`btn cf-btn-sm${retryable ? '' : ' primary'}`}
              onClick={() => onOpenSession(worker.sessionId)}
            >
              <Eye size={12} aria-hidden="true" />
              打开会话
            </button>
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => setReadTarget(worker)}
            >
              读取输出
            </button>
            {retryable && latest ? (
              <button
                type="button"
                className="btn cf-btn-sm primary"
                onClick={() => void actOnDispatch(latest, 'retry', 'worker')}
                disabled={sessionBusy}
                title={`重试派发 ${latest.id}${task ? ` · ${task.title}` : ''}`}
              >
                <RotateCcw size={12} aria-hidden="true" />
                重试派发
              </button>
            ) : null}
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => latest && void actOnDispatch(latest, 'stop', 'worker')}
              disabled={!latest || !active || sessionBusy}
              title={active ? '停止 Worker（终止进程树并取消派发）' : '当前没有活动派发'}
            >
              <CircleStop size={12} aria-hidden="true" />
              停止
            </button>
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => latest && void actOnDispatch(latest, 'release', 'worker')}
              disabled={!latest || active || sessionBusy}
              title={!active ? '归档输出并释放 Worker 会话' : '需先停止/结算后才能释放'}
            >
              <CheckCircle2 size={12} aria-hidden="true" />
              {actionButtonLabel('release')}
            </button>
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => latest && void actOnDispatch(latest, 'keep_open', 'worker')}
              disabled={!latest || latest.keepOpen || sessionBusy}
              title="完成后继续保留 Worker，不自动释放"
            >
              保持打开
            </button>
          </div>
        </div>
      </article>
    )
  }

  const renderDispatchRow = (dispatch: CollabDispatch) => {
    const task = taskMap.get(dispatch.taskId ?? '') ?? null
    const review = assistance?.reviews.find((item) => item.dispatchId === dispatch.id)
    const worker = dispatch.workerSessionId
      ? store.workers.find((item) => item.sessionId === dispatch.workerSessionId) ?? null
      : null
    const active = dispatchIsActive(dispatch.state)
    const retryable = dispatchRetryable(dispatch.state)
    const rowBusy = busyKey?.startsWith(`${dispatch.id}:`) ?? false
    return (
      <article key={dispatch.id} id={`cf-dispatch-${dispatch.id}`} className="cf-dispatch-card">
        <header className="cf-row-wrap">
          <b className="cf-mono">{dispatch.id}</b>
          <CfPill tone={dispatchStateTone(dispatch.state)}>
            {dispatchStateLabel(dispatch.state)}
          </CfPill>
          <CfPill tone="muted">
            {dispatch.mode === 'spawn' ? '新 Worker' : '已有会话'}
          </CfPill>
          {dispatch.keepOpen ? <CfPill tone="info">保持打开</CfPill> : null}
          {task ? (
            <small className="cf-muted">
              任务：{task.title}
            </small>
          ) : (
            <small className="cf-muted">未关联任务</small>
          )}
        </header>
        <div className="cf-dispatch-meta">
          {dispatch.workerSessionId ? (
            <span className="cf-meta-item">
              Worker：
              <button
                type="button"
                className="cf-link-btn cf-mono"
                onClick={() => onOpenSession(dispatch.workerSessionId as string)}
                title={`打开 Worker 会话 ${dispatch.workerSessionId}`}
              >
                {worker ? workerDisplayName(worker) : compactId(dispatch.workerSessionId)}
              </button>
            </span>
          ) : null}
          <span className="cf-muted">
            创建 {formatRelativeTime(dispatch.createdAt)}
            {dispatch.settledAt ? ` · 结算 ${formatRelativeTime(dispatch.settledAt)}` : ''}
          </span>
          {dispatch.error ? <span className="cf-error-inline">错误：{dispatch.error}</span> : null}
        </div>
        {assistance?.alerts.filter((alert) => alert.dispatchId === dispatch.id).map((alert) => (
          <AlertText key={alert.kind} alert={alert} />
        ))}
        {review && <ReviewResult review={review} canRepeat={runCanOperate(run.state) && run.state !== 'paused'} />}
        <details className="cf-tech-details cf-dispatch-details">
          <summary>派发详情</summary>
          <dl className="cf-tech-list">
            <div>
              <dt>模式</dt>
              <dd>
                <code>{dispatch.mode}</code>（
                {dispatch.mode === 'spawn' ? '启动新 Worker' : '已有会话'}）
              </dd>
            </div>
            {dispatch.workerSessionId ? (
              <div>
                <dt>Worker 会话</dt>
                <dd>
                  <code>{dispatch.workerSessionId}</code>
                </dd>
              </div>
            ) : null}
            <div>
              <dt>隔离代次</dt>
              <dd>
                <code>fenceEpoch {dispatch.fenceEpoch}</code>
              </dd>
            </div>
            <div>
              <dt>保持打开</dt>
              <dd>
                <code>keepOpen / keep_open</code>：{dispatch.keepOpen ? '是' : '否'}
              </dd>
            </div>
            {dispatch.settledAt ? (
              <div>
                <dt>结算时间</dt>
                <dd>
                  <code>{dispatch.settledAt}</code>
                </dd>
              </div>
            ) : null}
          </dl>
        </details>
        {dispatch.prompt ? (
          <p className="cf-dispatch-prompt">
            {dispatch.prompt.length > 260 ? `${dispatch.prompt.slice(0, 260)}…` : dispatch.prompt}
          </p>
        ) : null}
        <div className="cf-dispatch-action-zone">
          {renderDispatchFailure(dispatch, 'dispatch')}
          <div className="cf-row-wrap cf-dispatch-actions">
            {active ? (
              <>
                <button
                  type="button"
                  className="btn cf-btn-sm cf-btn-danger-outline"
                  onClick={() => void actOnDispatch(dispatch, 'stop', 'dispatch')}
                  disabled={rowBusy}
                >
                  <CircleStop size={12} aria-hidden="true" />
                  停止
                </button>
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={() => void actOnDispatch(dispatch, 'abandon', 'dispatch')}
                  disabled={rowBusy}
                  title="仅标记派发已放弃并隔离旧输出，不终止 Worker 进程"
                >
                  <XCircle size={12} aria-hidden="true" />
                  {actionButtonLabel('abandon')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={() => void actOnDispatch(dispatch, 'release', 'dispatch')}
                  disabled={rowBusy}
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {actionButtonLabel('release')}
                </button>
                {retryable ? (
                  <button
                    type="button"
                    className="btn cf-btn-sm"
                    onClick={() => void actOnDispatch(dispatch, 'retry', 'dispatch')}
                    disabled={rowBusy}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    {actionButtonLabel('retry')}
                  </button>
                ) : null}
              </>
            )}
            {!dispatch.keepOpen ? (
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void actOnDispatch(dispatch, 'keep_open', 'dispatch')}
                disabled={rowBusy}
                title="完成后继续保留 Worker，不自动释放"
              >
                保持打开
              </button>
            ) : null}
          </div>
        </div>
      </article>
    )
  }

  return (
    <div className="cf-dispatch-panel">
      <div className="cf-dispatch-toolbar">
        <div className="stack">
          <b>Worker 与派发</b>
          <small className="cf-muted">
            共 {workers.length} 个 Worker · {dispatches.length} 条派发记录 · 活动派发{' '}
            {dispatches.filter((item) => dispatchIsActive(item.state)).length} 个
          </small>
        </div>
        <button
          type="button"
          className="btn primary cf-btn-sm"
          onClick={() => setDialogOpen(true)}
          disabled={!runCanOperate(run.state) || run.state === 'paused'}
          title={
            runIsClosedForDispatch(run.state)
              ? 'Run 已关闭'
              : run.state === 'paused'
                ? 'Run 已暂停，请先恢复'
                : '派发任务到已有会话或启动新 Worker'
          }
        >
          <Plus size={13} aria-hidden="true" />
          新建派发 / 启动 Worker
        </button>
      </div>

      {assistance && assistance.alerts.length > 0 && (
        <section className="cf-so-alerts" aria-label="执行提醒">
          {assistance.alerts.map((alert) => (
            <button type="button" key={alert.kind + alert.dispatchId} className="cf-link-btn"
              onClick={() => document.getElementById(`cf-dispatch-${alert.dispatchId}`)?.scrollIntoView({ block: 'center' })}>
              <AlertText alert={alert} />
              <span>{taskMap.get(alert.taskId ?? '')?.title ?? alert.dispatchId}</span>
            </button>
          ))}
        </section>
      )}

      <section aria-label="Worker 卡片">
        {workers.length === 0 ? (
          <CfEmpty
            icon={<Bot size={24} aria-hidden="true" />}
            title="暂无 Worker"
            description="派发任务到已有参与者会话，或启动一个新 Worker（默认独立工作树）。Worker 的状态与输出摘要会实时显示在这里。"
            action={
              <button
                type="button"
                className="btn primary"
                onClick={() => setDialogOpen(true)}
                disabled={!runCanOperate(run.state) || run.state === 'paused'}
              >
                <Plus size={14} aria-hidden="true" />
                新建派发
              </button>
            }
          />
        ) : (
          <div className="cf-worker-grid">{workers.map(renderWorkerCard)}</div>
        )}
      </section>

      <section aria-label="派发记录" className="cf-dispatch-section">
        <div className="between cf-section-head">
          <div>
            <h4>派发记录（{dispatches.length}）</h4>
            <p className="cf-muted">
              每次派发保留状态与隔离代次；停止或放弃后，旧 Worker 的迟到输出不会再覆盖当前记录。
            </p>
            <details className="cf-tech-details cf-dispatch-tech">
              <summary>参数与截断说明</summary>
              <dl className="cf-tech-list">
                <div>
                  <dt>隔离代次</dt>
                  <dd>
                    <code>fenceEpoch / fence epoch</code> 用于拒绝旧 Worker 的迟到事件
                  </dd>
                </div>
                <div>
                  <dt>保持打开</dt>
                  <dd>
                    <code>keepOpen / keep_open</code>：完成后保留 Worker 以继续接收消息
                  </dd>
                </div>
                <div>
                  <dt>读取与展示</dt>
                  <dd>输出按每次 80 条读取；提示词与摘要会截断展示，完整路径、PID 和 ID 收在技术详情中</dd>
                </div>
              </dl>
            </details>
          </div>
        </div>
        {dispatches.length === 0 ? (
          <p className="cf-muted">暂无派发记录。</p>
        ) : (
          <div className="cf-dispatch-list">{dispatches.map(renderDispatchRow)}</div>
        )}
      </section>

      {dialogOpen ? (
        <DispatchDialog
          run={run}
          participants={participants}
          tasks={store.tasks}
          onClose={() => setDialogOpen(false)}
          onCreated={(sessionId) => {
            if (sessionId) {
              // Keep the operator on the Workers tab; the new worker appears via resync.
              actions.showToast(
                'Worker 已创建',
                `${sessionId} · 可在 Worker 卡片中打开会话或读取输出`,
                'ok',
              )
            }
          }}
        />
      ) : null}
      {readTarget ? (
        <WorkerReadDialog
          sessionId={readTarget.sessionId}
          title={workerDisplayName(readTarget)}
          onClose={() => setReadTarget(null)}
        />
      ) : null}
    </div>
  )
}

function runIsClosedForDispatch(state: string): boolean {
  return state === 'completed' || state === 'canceled'
}
