import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bot,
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
  runRoleLabel,
  sessionNeedsAttention,
} from './agentModel'
import { agentStore, useAgentStore } from './agentStore'

function toneOf(state: string): CfTone {
  return agentStateTone(state)
}

export default function AgentSessionView({ sessionId }: { sessionId: string }) {
  const store = useAgentStore((state) => state)
  const actions = useStudioActions()
  const [view, setView] = useState<'chat' | 'terminal'>('chat')
  const [terminalEpoch, setTerminalEpoch] = useState(0)
  const [closeOpen, setCloseOpen] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [copiedPath, setCopiedPath] = useState(false)
  const initializedForRef = useRef<string | null>(null)

  const session = store.activeSession && store.activeSession.id === sessionId ? store.activeSession : null
  const agentName = agentDisplayName(session, store.runtimes)

  const refresh = useCallback(
    (quiet = true) => {
      void agentStore.refreshActive(sessionId, { includeSession: true, quiet })
    },
    [sessionId],
  )

  useEffect(() => {
    initializedForRef.current = null
    setCloseOpen(false)
    setActionError(null)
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

  const performAction = async (label: string, run: () => Promise<unknown>) => {
    setActionError(null)
    try {
      await run()
      actions.showToast(`${label}请求已完成`, agentName, 'ok')
      refresh(true)
    } catch (caught) {
      const message = studioErrorText(caught)
      setActionError(message)
      actions.showToast(`${label}失败`, message, 'error')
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
  const actionBusy = store.actionBusy

  return (
    <div className="cf-session-view">
      <div className="cf-session-topline">
        <button
          type="button"
          className="btn cf-btn-sm"
          onClick={() => actions.openPage('agents')}
          title="返回 Agents 列表"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Agents
        </button>
        <div className="cf-row-wrap cf-session-actions">
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => actions.openPage('fleet')}
            title="在 Fleet 中查看此 Agent 与工作树"
          >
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
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void performAction('停止', () => agentStore.stop(sessionId))}
            disabled={!canStop || actionBusy != null}
            title={canStop ? '停止 Agent 进程' : '当前状态不可停止'}
          >
            {actionBusy === 'stop' ? (
              <Loader2 size={13} className="page-spin" aria-hidden="true" />
            ) : (
              <CircleStop size={13} aria-hidden="true" />
            )}
            停止
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() =>
              void performAction('重启', async () => {
                await agentStore.restart(sessionId)
                setTerminalEpoch((value) => value + 1)
              })
            }
            disabled={!canRestart || actionBusy != null}
            title="重启会话进程（不会自动重放旧 prompt）"
          >
            {actionBusy === 'restart' ? (
              <Loader2 size={13} className="page-spin" aria-hidden="true" />
            ) : (
              <RotateCcw size={13} aria-hidden="true" />
            )}
            重启
          </button>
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
        </div>
      </div>

      <header className="cf-session-header">
        <span className="cf-avatar cf-avatar--lg" aria-hidden="true">
          <Bot size={20} />
        </span>
        <div className="cf-session-headline">
          <div className="cf-row-wrap">
            <h3>{agentSessionTitle(session)}</h3>
            <CfPill tone={toneOf(session.state)}>{agentStateLabel(session.state)}</CfPill>
            <CfPill tone="muted">{agentModeLabel(session.mode)}</CfPill>
            {attention ? <CfPill tone="warn">需要关注</CfPill> : null}
            {session.unread ? <CfPill tone="warn">未读</CfPill> : null}
          </div>
          <div className="cf-row-wrap cf-session-meta">
            <span className="cf-meta-item">
              <Bot size={13} aria-hidden="true" />
              {agentName} <small className="cf-mono cf-muted">{session.agentId}</small>
            </span>
            {session.model ? (
              <span className="cf-meta-item">
                模型 <code>{session.model}</code>
              </span>
            ) : null}
            {session.effort ? (
              <span className="cf-meta-item">推理强度 {agentEffortLabel(session.effort)}</span>
            ) : null}
            {session.runId ? (
              <span className="cf-meta-item">
                Run 角色：{runRoleLabel(session.role)}
                <button
                  type="button"
                  className="cf-link-btn"
                  onClick={() => actions.openCollabRun(session.runId ?? null)}
                  title="打开所属 Collab Run"
                >
                  <Workflow size={12} aria-hidden="true" />
                  {session.runId}
                </button>
              </span>
            ) : null}
            {session.spaceId ? (
              <span className="cf-meta-item">
                工作区
                <button
                  type="button"
                  className="cf-link-btn cf-mono"
                  onClick={() => actions.openWorkspace(session.spaceId)}
                >
                  {session.spaceId}
                </button>
              </span>
            ) : null}
            {session.projectId ? (
              <span className="cf-meta-item">
                项目 <code>{session.projectId}</code>
              </span>
            ) : null}
            <span className="cf-meta-item">
              更新于 {session.updatedAt ? formatRelativeTime(session.updatedAt) : '—'}
            </span>
            {session.pid ? <span className="cf-meta-item">PID {session.pid}</span> : null}
            {session.exitCode != null ? (
              <span className="cf-meta-item">退出码 {session.exitCode}</span>
            ) : null}
          </div>
          <div className="cf-session-worktree">
            <GitBranch size={13} aria-hidden="true" />
            {session.worktreePath ? (
              <>
                <code className="cf-break">{session.worktreePath}</code>
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  onClick={() => void copyWorktree()}
                  title="复制工作树路径"
                >
                  <Copy size={12} aria-hidden="true" />
                  {copiedPath ? '已复制' : '复制路径'}
                </button>
              </>
            ) : (
              <span className="cf-muted">该会话未记录工作树路径</span>
            )}
            {session.worktreeId ? (
              <small className="cf-mono cf-muted">工作树 {session.worktreeId}</small>
            ) : null}
          </div>
        </div>
      </header>

      {session.error ? (
        <CfError message={`会话错误：${session.error}`} className="cf-session-error" />
      ) : null}
      {actionError ? <CfError message={actionError} className="cf-session-error" /> : null}
      {store.activeError ? (
        <p className="cf-notice cf-notice--warn">
          刷新会话失败：{store.activeError}（显示上次结果）
        </p>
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
              ? '终端模式会话的聊天视图为尽力解析，请以终端/原始输出为准'
              : 'PTY 输出会明确标注为未结构化；可随时切换到原始终端'
            : '原始终端视图直接读取 PTY 输出流，不伪造结构化消息'}
        </span>
        <div className="cf-row-wrap cf-session-tabs-right">
          {store.sending ? <CfSpinner label="发送中" /> : null}
          {!canSend ? <CfPill tone="muted">已结束 · 只读 transcript</CfPill> : null}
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
            onInterrupt={() => performAction('中断', () => agentStore.interrupt(sessionId))}
            interruptBusy={actionBusy === 'interrupt'}
            onOpenTerminal={() => setView('terminal')}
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
          error={actionError}
          onClose={() => setCloseOpen(false)}
          onConfirm={() => {
            void (async () => {
              setActionError(null)
              try {
                await agentStore.closeSession(sessionId)
                setCloseOpen(false)
                actions.showToast('会话已关闭', '进程树已终止；记录与 transcript 已保留。', 'ok')
                refresh(true)
              } catch (caught) {
                setActionError(studioErrorText(caught))
              }
            })()
          }}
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
