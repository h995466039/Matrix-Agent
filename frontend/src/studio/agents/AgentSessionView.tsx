import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Boxes,
  CircleStop,
  Copy,
  FolderOpen,
  GitBranch,
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Terminal,
  Workflow,
  X,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { studioEventSource } from '../events'
import { useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import {
  CfError,
  CfLoading,
  CfPill,
  CfSpinner,
  ConfirmDialog,
  type CfTone,
} from '../components/ui'
import AgentChat from './AgentChat'
import AgentTerminal from './AgentTerminal'
import {
  agentDisplayName,
  agentEffortLabel,
  agentModeLabel,
  agentSessionTitle,
  agentStateLabel,
  agentStateTone,
  canRestartAgentSession,
  canSendAgentMessage,
  canStopAgentSession,
  isAgentTerminal,
  runRoleLabel,
  sessionNeedsAttention,
} from './agentModel'
import { agentStore, useAgentStore } from './agentStore'

type SessionActionKind = 'stop' | 'restart' | 'interrupt' | 'close'

interface SessionActionFeedback {
  kind: SessionActionKind
  message: string
}

function pathLeaf(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) || value
}

function toneOf(state: string): CfTone {
  return agentStateTone(state)
}

export default function AgentSessionView({ sessionId }: { sessionId: string }) {
  const store = useAgentStore((state) => state)
  const actions = useStudioActions()
  const [view, setView] = useState<'chat' | 'terminal'>('chat')
  const [terminalEpoch, setTerminalEpoch] = useState(0)
  const [closeOpen, setCloseOpen] = useState(false)
  const [actionFeedback, setActionFeedback] = useState<SessionActionFeedback | null>(null)
  const [copiedPath, setCopiedPath] = useState(false)
  const initializedForRef = useRef<string | null>(null)

  const session = store.activeSession && store.activeSession.id === sessionId ? store.activeSession : null
  const agentName = agentDisplayName(session, store.runtimes)
  const actionBusy = store.actionBusy

  const refresh = useCallback(
    (quiet = true) => {
      void agentStore.refreshActive(sessionId, { includeSession: true, quiet })
    },
    [sessionId],
  )

  useEffect(() => {
    initializedForRef.current = null
    setCloseOpen(false)
    setActionFeedback(null)
    void agentStore.openSession(sessionId)
    return () => {
      if (agentStore.getState().activeSessionId === sessionId) agentStore.resetActive()
    }
  }, [sessionId])

  useEffect(() => {
    if (initializedForRef.current === sessionId) return
    if (!session) return
    initializedForRef.current = sessionId
    setView(session.mode === 'terminal' ? 'terminal' : 'chat')
  }, [sessionId, session])

  // SSE incremental updates for the open session.
  useEffect(() => {
    const unsubscribe = studioEventSource.subscribe(
      (frame) => agentStore.handleStreamEvent(frame),
      {
        types: ['studio.agent.session', 'studio.agent.message'],
        sessionId,
        onOpen: (reconnected) => {
          if (reconnected && agentStore.getState().activeSessionId === sessionId) refresh(true)
        },
        onResync: () => refresh(true),
      },
    )
    return unsubscribe
  }, [sessionId, refresh])

  // Fallback polling when SSE is unavailable or misses an event.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (agentStore.getState().activeSessionId !== sessionId) return
      void agentStore.refreshActive(sessionId, { includeSession: true, quiet: true })
    }, 3200)
    return () => window.clearInterval(timer)
  }, [sessionId])

  const performAction = async (
    kind: Exclude<SessionActionKind, 'close'>,
    label: string,
    run: () => Promise<unknown>,
  ) => {
    setActionFeedback(null)
    try {
      await run()
      actions.showToast(`${label}请求已完成`, agentName, 'ok')
      refresh(true)
    } catch (caught) {
      const message = studioErrorText(caught)
      setActionFeedback({ kind, message })
    }
  }

  const stopSession = () =>
    performAction('stop', '停止', () => agentStore.stop(sessionId))

  const restartSession = () =>
    performAction('restart', '重启', async () => {
      await agentStore.restart(sessionId)
      setTerminalEpoch((value) => value + 1)
    })

  const interruptSession = () =>
    performAction('interrupt', '中断', () => agentStore.interrupt(sessionId))

  const closeDialog = () => {
    if (actionBusy === 'close') return
    setCloseOpen(false)
    if (actionFeedback?.kind === 'close') setActionFeedback(null)
  }

  const confirmClose = async () => {
    setActionFeedback(null)
    try {
      await agentStore.closeSession(sessionId)
      setCloseOpen(false)
      actions.showToast('会话已关闭', '进程树已终止；记录与 transcript 已保留。', 'ok')
      refresh(true)
    } catch (caught) {
      setActionFeedback({ kind: 'close', message: studioErrorText(caught) })
    }
  }

  const copyWorktree = async () => {
    if (!session?.worktreePath) return
    try {
      await navigator.clipboard.writeText(session.worktreePath)
      setCopiedPath(true)
      window.setTimeout(() => setCopiedPath(false), 1600)
    } catch {
      // clipboard permission denied; path stays visible for manual copy
    }
  }

  if (!session) {
    return (
      <div className="cf-session-view cf-session-view--empty">
        <div className="cf-session-topline">
          <button type="button" className="btn cf-btn-sm" onClick={() => actions.openPage('agents')}>
            <ArrowLeft size={14} aria-hidden="true" />
            返回 Agents
          </button>
        </div>
        {store.activeLoading || store.activeSessionId !== sessionId ? (
          <CfLoading label="正在加载 Agent 会话…" />
        ) : (
          <div className="cf-empty" role="alert">
            <Bot size={26} aria-hidden="true" />
            <b>无法打开会话</b>
            <span>{store.activeError || '会话不存在或已无法访问。'}</span>
            <div className="cf-row-wrap">
              <button
                type="button"
                className="btn"
                onClick={() => void agentStore.openSession(sessionId)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                重试
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => actions.openPage('agents')}
              >
                返回 Agents
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  const attention = sessionNeedsAttention(session)
  const canSend = canSendAgentMessage(session.state)
  const canStop = canStopAgentSession(session.state)
  const canRestart = canRestartAgentSession(session.state)
  const terminal = isAgentTerminal(session.state)
  const topbarFeedback =
    actionFeedback?.kind === 'stop' || actionFeedback?.kind === 'restart'
      ? actionFeedback
      : null
  const topbarFeedbackLabel =
    topbarFeedback?.kind === 'stop'
      ? canStop
        ? '停止失败，仍在运行'
        : '停止失败'
      : '重启失败'

  return (
    <div className="cf-session-view">
      <div className="cf-session-topline">
        <div className="cf-session-topline-left">
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => actions.openPage('agents')}
            title="返回 Agents 列表"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            Agents
          </button>
        </div>
        <div className="cf-session-actions">
          {topbarFeedback ? (
            <span className="cf-action-feedback" role="alert" title={topbarFeedback.message}>
              <AlertTriangle size={13} aria-hidden="true" />
              <b>{topbarFeedbackLabel}</b>
              <span className="cf-action-feedback-detail">{topbarFeedback.message}</span>
              <button
                type="button"
                className="cf-link-btn"
                disabled={actionBusy != null}
                onClick={() =>
                  void (topbarFeedback.kind === 'stop' ? stopSession() : restartSession())
                }
              >
                重试
              </button>
            </span>
          ) : null}
          {canStop ? (
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void stopSession()}
              disabled={actionBusy != null}
              title="停止 Agent 进程"
            >
              {actionBusy === 'stop' ? (
                <Loader2 size={13} className="page-spin" aria-hidden="true" />
              ) : (
                <CircleStop size={13} aria-hidden="true" />
              )}
              停止
            </button>
          ) : null}
          {canRestart ? (
            <button
              type="button"
              className="btn cf-btn-sm"
              onClick={() => void restartSession()}
              disabled={actionBusy != null}
              title="重启会话进程（不会自动重放旧 prompt）"
            >
              {actionBusy === 'restart' ? (
                <Loader2 size={13} className="page-spin" aria-hidden="true" />
              ) : (
                <RotateCcw size={13} aria-hidden="true" />
              )}
              重启
            </button>
          ) : null}
          {!terminal ? (
            <button
              type="button"
              className="btn cf-btn-sm cf-btn-danger-outline"
              onClick={() => setCloseOpen(true)}
              disabled={actionBusy != null}
              title="关闭并终止会话进程树（保留记录与 transcript）"
            >
              <X size={13} aria-hidden="true" />
              关闭
            </button>
          ) : null}
        </div>
      </div>

      <header className="cf-session-header">
        <span className="cf-avatar cf-avatar--lg" aria-hidden="true">
          <Bot size={20} />
        </span>
        <div className="cf-session-headline">
          <div className="cf-session-title-row">
            <h3>{agentSessionTitle(session)}</h3>
            <CfPill tone={toneOf(session.state)}>{agentStateLabel(session.state)}</CfPill>
            <CfPill tone="muted">{agentModeLabel(session.mode)}</CfPill>
            {attention ? <CfPill tone="warn">需要关注</CfPill> : null}
            {session.unread ? <CfPill tone="warn">未读</CfPill> : null}
          </div>
          <div className="cf-session-summary">
            <span className="cf-meta-item">
              <Bot size={13} aria-hidden="true" />
              {agentName}
            </span>
            <span className="cf-meta-item" title={session.worktreePath || '未记录工作树路径'}>
              <GitBranch size={13} aria-hidden="true" />
              {session.worktreePath ? pathLeaf(session.worktreePath) : '未记录工作树'}
            </span>
            {session.spaceId ? <span className="cf-meta-item">工作区 {session.spaceId}</span> : null}
            {session.projectId ? <span className="cf-meta-item">项目 {session.projectId}</span> : null}
            <span className="cf-meta-item">
              更新于 {session.updatedAt ? formatRelativeTime(session.updatedAt) : '—'}
            </span>
          </div>
          <details className="cf-session-details">
            <summary>会话详情</summary>
            <div className="cf-session-detail-grid">
              <div className="cf-session-detail-item">
                <span>Agent</span>
                <b>{agentName}</b>
                <code>{session.agentId}</code>
              </div>
              {session.model ? (
                <div className="cf-session-detail-item">
                  <span>模型</span>
                  <code>{session.model}</code>
                </div>
              ) : null}
              {session.effort ? (
                <div className="cf-session-detail-item">
                  <span>推理强度</span>
                  <b>{agentEffortLabel(session.effort)}</b>
                </div>
              ) : null}
              {session.runId ? (
                <div className="cf-session-detail-item">
                  <span>Run 角色</span>
                  <button
                    type="button"
                    className="cf-link-btn"
                    onClick={() => actions.openCollabRun(session.runId ?? null)}
                    title="打开所属 Collab Run"
                  >
                    <Workflow size={12} aria-hidden="true" />
                    {runRoleLabel(session.role)} · {session.runId}
                  </button>
                </div>
              ) : null}
              {session.spaceId ? (
                <div className="cf-session-detail-item">
                  <span>工作区</span>
                  <button
                    type="button"
                    className="cf-link-btn cf-mono"
                    onClick={() => actions.openWorkspace(session.spaceId)}
                  >
                    <FolderOpen size={12} aria-hidden="true" />
                    {session.spaceId}
                  </button>
                </div>
              ) : null}
              {session.projectId ? (
                <div className="cf-session-detail-item">
                  <span>项目</span>
                  <code>{session.projectId}</code>
                </div>
              ) : null}
              {session.pid ? (
                <div className="cf-session-detail-item">
                  <span>PID</span>
                  <code>{session.pid}</code>
                </div>
              ) : null}
              {session.exitCode != null ? (
                <div className="cf-session-detail-item">
                  <span>退出码</span>
                  <code>{session.exitCode}</code>
                </div>
              ) : null}
              {session.worktreeId ? (
                <div className="cf-session-detail-item">
                  <span>工作树</span>
                  <code>{session.worktreeId}</code>
                </div>
              ) : null}
            </div>
            <div className="cf-session-detail-actions">
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => actions.openPage('fleet')}
                title="在 Fleet 中查看此 Agent 与工作树"
              >
                <Boxes size={13} aria-hidden="true" />
                Fleet
              </button>
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => actions.openWorkspace(session.spaceId)}
                disabled={!session.spaceId}
                title={session.spaceId ? '打开所属工作区' : '该会话未绑定工作区'}
              >
                <FolderOpen size={13} aria-hidden="true" />
                工作区
              </button>
              {session.worktreePath ? (
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={() => void copyWorktree()}
                  title="复制工作树路径"
                >
                  <Copy size={12} aria-hidden="true" />
                  {copiedPath ? '已复制' : '复制路径'}
                </button>
              ) : null}
            </div>
            <div className="cf-session-worktree">
              <GitBranch size={13} aria-hidden="true" />
              {session.worktreePath ? (
                <code className="cf-break">{session.worktreePath}</code>
              ) : (
                <span className="cf-muted">该会话未记录工作树路径</span>
              )}
            </div>
          </details>
        </div>
      </header>

      {view === 'terminal' && session.error ? (
        <CfError message={`会话错误：${session.error}`} className="cf-session-error" />
      ) : null}

      <div className="cf-session-tabs" role="tablist" aria-label="Agent 会话视图">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'chat'}
          className={view === 'chat' ? 'is-active' : ''}
          onClick={() => setView('chat')}
        >
          <MessageSquare size={14} aria-hidden="true" />
          Chat
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'terminal'}
          className={view === 'terminal' ? 'is-active' : ''}
          onClick={() => setView('terminal')}
        >
          <Terminal size={14} aria-hidden="true" />
          终端
        </button>
        <span className="cf-session-tabs-note cf-muted">
          {view === 'chat'
            ? session.mode === 'terminal'
              ? '终端模式会话的聊天视图为尽力解析'
              : 'PTY 输出标注为未结构化'
            : '直接读取 PTY 原始输出'}
        </span>
        <div className="cf-row-wrap cf-session-tabs-right">
          {store.sending ? <CfSpinner label="发送中" /> : null}
          {store.activeError ? (
            <span
              className="cf-session-refresh-note"
              role="status"
              title={store.activeError}
            >
              刷新失败 · 显示上次结果
            </span>
          ) : null}
          {!canSend ? (
            <CfPill tone="muted">
              {terminal ? '进程已终止 · 记录已保留' : '已结束 · 只读 transcript'}
            </CfPill>
          ) : null}
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => refresh(false)}
            disabled={store.activeLoading}
            title="立即刷新会话与事件"
          >
            <RefreshCw
              size={13}
              className={store.activeLoading ? 'page-spin' : undefined}
              aria-hidden="true"
            />
            刷新
          </button>
        </div>
      </div>

      <div className="cf-session-body">
        {view === 'chat' ? (
          <AgentChat
            session={session}
            events={store.events}
            messages={store.messages}
            agentName={agentName}
            sending={store.sending}
            onSend={async (body, timing) => {
              await agentStore.sendMessage(sessionId, body, timing)
              await agentStore.refreshActive(sessionId, { includeSession: true, quiet: true })
            }}
            onInterrupt={interruptSession}
            interruptError={
              actionFeedback?.kind === 'interrupt' ? actionFeedback.message : null
            }
            onRetryInterrupt={interruptSession}
            interruptBusy={actionBusy === 'interrupt'}
          />
        ) : (
          <AgentTerminal
            key={`${sessionId}:${terminalEpoch}`}
            session={session}
            onSessionHint={(nextState) => {
              if (nextState && nextState !== agentStore.getState().activeSession?.state) {
                agentStore.patchSession(sessionId, { state: nextState })
                window.setTimeout(() => {
                  if (agentStore.getState().activeSessionId === sessionId) {
                    void agentStore.refreshActive(sessionId, { includeSession: true, quiet: true })
                  }
                }, 200)
              }
            }}
          />
        )}
      </div>

      {closeOpen ? (
        <ConfirmDialog
          title="关闭 Agent 会话"
          tone="danger"
          confirmLabel={actionBusy === 'close' ? '关闭中…' : '关闭并终止进程'}
          busy={actionBusy === 'close'}
          error={actionFeedback?.kind === 'close' ? actionFeedback.message : null}
          onClose={closeDialog}
          onConfirm={() => void confirmClose()}
          message={
            <p>
              将终止会话 <b>{agentSessionTitle(session)}</b> 的进程树并撤销会话令牌，但会保留记录与
              transcript。关闭后不能继续发送消息；如仍需使用请重新启动会话。
            </p>
          }
        />
      ) : null}
    </div>
  )
}

export function useAgentSessionName(agentId: string, agentName?: string | null): string {
  const runtimes = useAgentStore((state) => state.runtimes)
  return useMemo(() => {
    if (agentName) return agentName
    return runtimes.find((runtime) => runtime.agentId === agentId)?.displayName || agentId || 'Agent'
  }, [agentId, agentName, runtimes])
}
