import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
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
import {
  dispatchIsActive,
  dispatchStateLabel,
  dispatchStateTone,
  participantRoleLabel,
  runCanOperate,
  sessionStateLabel,
  sessionStateTone,
  workerDisplayName,
  workerLatestDispatch,
  type CollabDispatch,
  type CollabParticipant,
  type CollabRun,
  type CollabTask,
  type CollabWorker,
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

function WorkerReadDialog({
  sessionId,
  title,
  onClose,
}: {
  sessionId: string
  title: string
  onClose: () => void
}) {
  const [items, setItems] = useState<
    Array<{ seq: number; kind: string; role: string; summary: string; createdAt: string }>
  >([])
  const [nextAfter, setNextAfter] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [exhausted, setExhausted] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(
    async (after?: number) => {
      const append = after != null && after > 0
      if (append) setLoadingMore(true)
      else setLoading(true)
      setError(null)
      try {
        const result = await collabStore.readWorker(sessionId, {
          ...(after != null ? { after } : {}),
          limit: 80,
        })
        setItems((current) => {
          if (!append) return result.items
          const seen = new Set(current.map((item) => item.seq))
          return [...current, ...result.items.filter((item) => item.seq === 0 || !seen.has(item.seq))]
        })
        setNextAfter(result.nextAfter)
        setHasMore(result.hasMore && result.items.length > 0)
        if (append && result.items.length === 0) setExhausted(true)
        else if (!append) setExhausted(false)
      } catch (caught) {
        setError(studioErrorText(caught))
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

  return (
    <ModalDialog
      title="读取 Worker 输出"
      subtitle={`${title} · ${sessionId} · 有界读取（截断并脱敏的摘要）`}
      size="wide"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={() => void load()}
            disabled={loading || loadingMore}
          >
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </button>
          {!exhausted && hasMore ? (
            <button
              type="button"
              className="btn"
              onClick={() => void load(nextAfter)}
              disabled={loading || loadingMore}
            >
              {loadingMore ? (
                <Loader2 size={14} className="page-spin" aria-hidden="true" />
              ) : null}
              加载更多（after {nextAfter}）
            </button>
          ) : null}
          <button type="button" className="btn primary" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="cf-muted">
          仅展示服务端返回的有界输出/转写摘要；未结构化终端输出不会在这里被伪造为聊天消息。
        </p>
        {loading ? <CfLoading label="读取 Worker 输出摘要…" /> : null}
        <CfError message={error} />
        {!loading && items.length === 0 && !error ? (
          <CfEmpty title="暂无输出摘要" description="该 Worker 尚未产生可读事件/输出，或已被释放归档。" />
        ) : null}
        {items.length > 0 ? (
          <div className="cf-worker-read-list">
            {items.map((item, index) => (
              <article key={`${item.seq}:${index}`} className="cf-worker-read-item">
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
  onClose: () => void
  onCreated: (sessionId: string | null) => void
}

function DispatchDialog({ run, participants, tasks, onClose, onCreated }: DispatchDialogProps) {
  const actions = useStudioActions()
  const studioProjects = useStudio((state) => state.projects)
  const agentState = useAgentStore((state) => state)
  const activeParticipants = participants.filter((participant) => !participant.leftAt)
  const [mode, setMode] = useState<'session' | 'spawn'>(
    activeParticipants.length > 0 ? 'session' : 'spawn',
  )
  const [taskId, setTaskId] = useState('')
  const [recipientSessionId, setRecipientSessionId] = useState(
    activeParticipants[0]?.sessionId ?? '',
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
  const agentInstalled = Boolean(selectedRuntime?.installed && selectedRuntime?.enabled)
  const canSubmit =
    !busy &&
    (mode === 'session'
      ? Boolean(recipientSessionId)
      : Boolean(agentId) && agentInstalled) &&
    runCanOperate(run.state) &&
    run.state !== 'paused'

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (mode === 'session' && !recipientSessionId) {
      setError('请选择要接收派发的参与者会话。')
      return
    }
    if (mode === 'spawn' && !agentId) {
      setError('请选择用于启动 Worker 的 Agent 运行时。')
      return
    }
    if (mode === 'spawn' && !agentInstalled) {
      setError('所选 Agent 运行时未安装或已停用，无法启动 Worker。')
      return
    }
    const input: CreateCollabDispatchInput = {
      mode,
      ...(taskId ? { taskId } : {}),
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
    try {
      const result = await collabStore.createDispatch(run.id, input)
      actions.showToast(
        mode === 'spawn' ? 'Worker 派发已创建' : '派发已发送',
        result.sessionId
          ? `会话 ${result.sessionId} · 派发 ${result.dispatch.id}`
          : `派发 ${result.dispatch.id}`,
        'ok',
      )
      onCreated(result.sessionId)
      onClose()
    } catch (caught) {
      setError(studioErrorText(caught))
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
            onChange={(event) => setTaskId(event.target.value)}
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
                  : '向 Run 内已有参与者会话发送派发 prompt'
              }
            >
              已有会话（session）
            </button>
            <button
              type="button"
              aria-pressed={mode === 'spawn'}
              className={mode === 'spawn' ? 'is-active' : ''}
              onClick={() => setMode('spawn')}
              disabled={busy}
            >
              启动新 Worker（spawn）
            </button>
          </div>
        </fieldset>

        {mode === 'session' ? (
          <CfField label="接收会话（recipientSessionId）">
            <select
              className="cf-select"
              value={recipientSessionId}
              onChange={(event) => setRecipientSessionId(event.target.value)}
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
            <CfField label="Agent 运行时">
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
            <CfField label="Worker 运行形态">
              <select
                className="cf-select"
                value={chatMode}
                onChange={(event) =>
                  setChatMode(event.target.value === 'terminal' ? 'terminal' : 'chat')
                }
                disabled={busy}
              >
                <option value="chat">Chat</option>
                <option value="terminal">终端（xterm PTY）</option>
              </select>
            </CfField>
            <CfField label="Profile（可选）">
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
            <CfField label="推理强度（effort）">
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
                <option value="dedicated">dedicated · 每个 Worker 独立工作树</option>
                <option value="new">new · 新建工作树</option>
                <option value="reuse">reuse · 复用现有工作树（可能冲突）</option>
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
          label="额外 Prompt（可选）"
          hint="后端会把任务标题/描述、Run 目标、派发 ID 与协作 CLI 说明组合成 Worker 初始 prompt。"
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
          Worker 空闲且有输出后自动结算（autoSettle）
        </label>
        <CfError message={error} />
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
  const store = useCollabStore((state) => state)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [readTarget, setReadTarget] = useState<CollabWorker | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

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

  const actOnDispatch = async (dispatch: CollabDispatch, action: CollabDispatchAction) => {
    const key = `${dispatch.id}:${action}`
    if (busyKey) return
    setBusyKey(key)
    setError(null)
    try {
      await collabStore.dispatchAction(dispatch.id, action, dispatch.fenceEpoch)
      actions.showToast(
        `派发已${actionLabel(action)}`,
        `${dispatch.id}${action === 'release' ? ' · Worker 输出已归档并释放会话' : ''}`,
        'ok',
      )
    } catch (caught) {
      const message = studioErrorText(caught)
      setError(message)
      actions.showToast(`派发${actionLabel(action)}失败`, message, 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const renderWorkerCard = (worker: CollabWorker) => {
    const latest = workerLatestDispatch(worker, store.dispatches)
    const active = latest ? dispatchIsActive(latest.state) : false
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
              {worker.agentId ? (
                <small className="cf-mono cf-muted">
                  {worker.agentName || worker.agentId} · {worker.agentId}
                </small>
              ) : null}
            </div>
            <small className="cf-muted cf-mono">
              {worker.sessionId}
              {worker.model ? ` · ${worker.model}` : ''}
              {worker.mode ? ` · ${worker.mode === 'terminal' ? '终端' : 'Chat'}` : ''}
            </small>
          </div>
        </header>
        <div className="cf-worker-meta">
          {worker.worktreePath ? (
            <span className="cf-meta-item cf-mono" title={worker.worktreePath}>
              <Layers size={12} aria-hidden="true" />
              {worker.worktreePath}
            </span>
          ) : (
            <span className="cf-muted">无工作树信息</span>
          )}
          {task ? (
            <span className="cf-meta-item">
              任务：<b>{task.title}</b> <small className="cf-mono cf-muted">{task.id}</small>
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
              <small className="cf-mono cf-muted">
                {latest.id} · fence #{latest.fenceEpoch}
              </small>
              {latest.keepOpen ? <CfPill tone="info">保持打开</CfPill> : null}
            </span>
          ) : null}
          {worker.pid ? <span className="cf-meta-item">PID {worker.pid}</span> : null}
          <span className="cf-meta-item">
            最后活动{' '}
            {formatRelativeTime(worker.lastActivityAt ?? worker.updatedAt)}
          </span>
        </div>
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
        <div className="cf-row-wrap cf-worker-actions">
          <button
            type="button"
            className="btn cf-btn-sm primary"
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
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => latest && void actOnDispatch(latest, 'stop')}
            disabled={!latest || !active || sessionBusy}
            title={active ? '停止 Worker（终止进程树并取消派发）' : '当前没有活动派发'}
          >
            <CircleStop size={12} aria-hidden="true" />
            停止
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => latest && void actOnDispatch(latest, 'release')}
            disabled={!latest || active || sessionBusy}
            title={!active ? '归档输出并关闭 Worker 会话' : '需先停止/结算后才能释放'}
          >
            <CheckCircle2 size={12} aria-hidden="true" />
            释放
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => latest && void actOnDispatch(latest, 'keep_open')}
            disabled={!latest || latest.keepOpen || sessionBusy}
            title="允许 Worker 完成后继续接收消息"
          >
            保持打开
          </button>
        </div>
      </article>
    )
  }

  const renderDispatchRow = (dispatch: CollabDispatch) => {
    const task = taskMap.get(dispatch.taskId ?? '') ?? null
    const active = dispatchIsActive(dispatch.state)
    const rowBusy = busyKey?.startsWith(`${dispatch.id}:`) ?? false
    return (
      <article key={dispatch.id} className="cf-dispatch-card">
        <header className="cf-row-wrap">
          <b className="cf-mono">{dispatch.id}</b>
          <CfPill tone={dispatchStateTone(dispatch.state)}>
            {dispatchStateLabel(dispatch.state)}
          </CfPill>
          <CfPill tone="muted">{dispatch.mode === 'spawn' ? 'spawn · 新 Worker' : 'session · 已有会话'}</CfPill>
          <CfPill tone="muted">fence #{dispatch.fenceEpoch}</CfPill>
          {dispatch.keepOpen ? <CfPill tone="info">keep_open</CfPill> : null}
          {task ? (
            <small className="cf-muted">
              任务：{task.title} <span className="cf-mono">{task.id}</span>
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
              >
                {dispatch.workerSessionId}
              </button>
            </span>
          ) : null}
          <span className="cf-muted">
            创建 {formatRelativeTime(dispatch.createdAt)}
            {dispatch.settledAt ? ` · 结算 ${formatRelativeTime(dispatch.settledAt)}` : ''}
          </span>
          {dispatch.error ? <span className="cf-error-inline">错误：{dispatch.error}</span> : null}
        </div>
        {dispatch.prompt ? (
          <p className="cf-dispatch-prompt">
            {dispatch.prompt.length > 260 ? `${dispatch.prompt.slice(0, 260)}…` : dispatch.prompt}
          </p>
        ) : null}
        <div className="cf-row-wrap cf-dispatch-actions">
          {active ? (
            <>
              <button
                type="button"
                className="btn cf-btn-sm cf-btn-danger-outline"
                onClick={() => void actOnDispatch(dispatch, 'stop')}
                disabled={rowBusy}
              >
                <CircleStop size={12} aria-hidden="true" />
                停止
              </button>
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void actOnDispatch(dispatch, 'abandon')}
                disabled={rowBusy}
                title="仅标记派发已放弃并 fence，不声称进程已停止"
              >
                <XCircle size={12} aria-hidden="true" />
                放弃（abandon）
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void actOnDispatch(dispatch, 'release')}
                disabled={rowBusy}
              >
                <CheckCircle2 size={12} aria-hidden="true" />
                释放（release）
              </button>
              {dispatch.state === 'failed' ||
              dispatch.state === 'abandoned' ||
              dispatch.state === 'canceled' ? (
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={() => void actOnDispatch(dispatch, 'retry')}
                  disabled={rowBusy}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  重试
                </button>
              ) : null}
            </>
          )}
          {!dispatch.keepOpen ? (
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void actOnDispatch(dispatch, 'keep_open')}
              disabled={rowBusy}
            >
              保持打开（keep_open）
            </button>
          ) : null}
        </div>
      </article>
    )
  }

  return (
    <div className="cf-dispatch-panel">
      <div className="cf-dispatch-toolbar">
        <div className="stack">
          <b>Workers 与派发</b>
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

      {error ? <CfError message={error} /> : null}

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
              fence epoch 用于防止旧 Worker 迟到事件覆盖新状态；停止/放弃后旧 epoch 输出会被丢弃。
            </p>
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
