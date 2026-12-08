import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
} from 'lucide-react'
import { useLocale } from '../LocaleContext'
import { CollaborationFlow, MESSAGE_TYPE_LABEL } from '../components/CollaborationFlow'
import { AgentBadge } from '../components/AgentBadge'
import { Collapsible } from '../components/ui/Collapsible'
import { Picker } from '../components/ui/Picker'
import { useConfirm } from '../components/ui/ConfirmDialog'
import type {
  CollaborationSnapshot,
  CustomAgent,
  Harness,
  Mission,
  MissionEdge,
  MissionMessage,
  MissionThread,
  Project,
  Run,
} from '../types'
import {
  completeThread,
  createEdge,
  createEscalation,
  createTurn,
  decideInbox,
  deleteEdge,
  getCollaboration,
  launchMission,
  reopenThread,
  sendMessage,
  subscribeToEvents,
  updateThread,
} from '../api'

interface CollaborationProps {
  missions: Mission[]
  projects: Project[]
  selectedMissionId?: string
  runs: Run[]
  agents: CustomAgent[]
  onSelectMission: (missionId: string) => void
  onOpenRun: (runId: string) => void
  onChanged: () => void
}

const THREAD_STATE_LABEL: Record<MissionThread['state'], [string, string]> = {
  idle: ['空闲', 'Idle'],
  active: ['执行中', 'Active'],
  review: ['待验收', 'Review'],
  waiting_dependency: ['等待上游', 'Waiting upstream'],
  waiting_reply: ['等待答复', 'Waiting reply'],
  escalated: ['待人工裁决', 'Escalated'],
  completed: ['已完成', 'Completed'],
  failed: ['失败', 'Failed'],
  canceled: ['已取消', 'Canceled'],
}

const COORDINATOR_DECISION_LABEL: Record<string, [string, string]> = {
  allow: ['允许下发', 'Dispatch allowed'],
  block: ['阻止下发', 'Dispatch blocked'],
  approve: ['通过验收', 'Accepted'],
  rework: ['要求返工', 'Rework required'],
  abstain: ['等待人工', 'Needs human review'],
}

const HARNESSES = ['PI', 'DSH', 'OPENCODE'] as const
const THREADS_WIDTH_KEY = 'relay.collab.threadsWidth'
const ASIDE_WIDTH_KEY = 'relay.collab.asideWidth'

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function readStoredWidth(key: string, fallback: number) {
  try {
    const value = Number(window.localStorage.getItem(key))
    return Number.isFinite(value) && value > 0 ? value : fallback
  } catch {
    return fallback
  }
}

const EDGE_STATE_LABEL: Record<MissionEdge['state'], [string, string]> = {
  waiting: ['等待上游', 'Waiting'],
  frozen: ['已冻结', 'Frozen'],
  active: ['执行中', 'Active'],
  completed: ['已完成', 'Completed'],
  blocked: ['受阻', 'Blocked'],
}

export function Collaboration({
  missions,
  projects,
  selectedMissionId,
  runs,
  agents,
  onSelectMission,
  onOpenRun,
  onChanged,
}: CollaborationProps) {
  const { locale, copy, t } = useLocale()
  const confirm = useConfirm()
  const mission = missions.find((item) => item.id === selectedMissionId) ?? missions[0]
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [turnTask, setTurnTask] = useState('')
  const [turnPrompt, setTurnPrompt] = useState('')
  const [turnHarness, setTurnHarness] = useState<Harness | ''>('')
  const [edgeFrom, setEdgeFrom] = useState('')
  const [edgeTo, setEdgeTo] = useState('')
  const [messageTo, setMessageTo] = useState('')
  const [messageType, setMessageType] = useState<MissionMessage['type']>('note')
  const [messageBody, setMessageBody] = useState('')
  const [messageFilter, setMessageFilter] = useState('all')
  const [threadRole, setThreadRole] = useState('')
  const [threadInitialTask, setThreadInitialTask] = useState('')
  const [threadGoal, setThreadGoal] = useState('')
  const [threadHarness, setThreadHarness] = useState<Harness | ''>('')
  const [threadAgentId, setThreadAgentId] = useState('')
  const [escalationText, setEscalationText] = useState('')
  const [escalationDrafts, setEscalationDrafts] = useState<Record<string, string>>({})
  const [threadsWidth, setThreadsWidth] = useState(() =>
    readStoredWidth(THREADS_WIDTH_KEY, 260),
  )
  const [asideWidth, setAsideWidth] = useState(() =>
    readStoredWidth(ASIDE_WIDTH_KEY, 330),
  )
  const [resizing, setResizing] = useState<'threads' | 'aside' | null>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const resizeRef = useRef<{
    side: 'threads' | 'aside'
    startX: number
    startWidth: number
    gridWidth: number
  } | null>(null)
  const reloadTimerRef = useRef<number | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(THREADS_WIDTH_KEY, String(threadsWidth))
      window.localStorage.setItem(ASIDE_WIDTH_KEY, String(asideWidth))
    } catch {
      // Layout persistence is best-effort.
    }
  }, [threadsWidth, asideWidth])

  const maxColumnWidth = Math.max(
    220,
    (gridRef.current?.clientWidth ?? window.innerWidth) - 560,
  )

  const beginResize = (side: 'threads' | 'aside') => (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return
    const grid = gridRef.current
    if (!grid) return
    resizeRef.current = {
      side,
      startX: event.clientX,
      startWidth: side === 'threads' ? threadsWidth : asideWidth,
      gridWidth: grid.clientWidth,
    }
    setResizing(side)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = resizeRef.current
    if (!state) return
    const limit = Math.max(220, state.gridWidth - 560)
    const delta = event.clientX - state.startX
    if (state.side === 'threads') {
      setThreadsWidth(clamp(state.startWidth + delta, 200, limit))
    } else {
      setAsideWidth(clamp(state.startWidth - delta, 260, limit))
    }
  }

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeRef.current) return
    resizeRef.current = null
    setResizing(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const nudgeResize = (side: 'threads' | 'aside', direction: -1 | 1) => {
    const limit = maxColumnWidth
    if (side === 'threads') {
      setThreadsWidth((current) => clamp(current + direction * 16, 200, limit))
    } else {
      setAsideWidth((current) => clamp(current - direction * 16, 260, limit))
    }
  }

  const load = useCallback(async () => {
    if (!mission) {
      setSnapshot(null)
      return
    }
    setLoading(true)
    try {
      const data = await getCollaboration(mission.id)
      setSnapshot(data)
      setError(null)
      setActiveThreadId((current) => {
        if (current && data.threads.some((thread) => thread.id === current)) return current
        return data.threads[0]?.id ?? null
      })
      if (data.threads.length) {
        setEdgeFrom((current) => current || data.threads[0]!.id)
        setEdgeTo((current) => current || data.threads[1]?.id || '')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [mission])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!mission) return
    const unsubscribe = subscribeToEvents(
      {
        onEvent: () => {
          if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current)
          reloadTimerRef.current = window.setTimeout(() => {
            reloadTimerRef.current = null
            void load()
          }, 300)
        },
      },
      { missionId: mission.id },
    )
    return () => {
      unsubscribe()
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current)
        reloadTimerRef.current = null
      }
    }
  }, [mission, load])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const threadById = useMemo(
    () => new Map((snapshot?.threads ?? []).map((thread) => [thread.id, thread])),
    [snapshot],
  )
  const activeThread = activeThreadId ? threadById.get(activeThreadId) : undefined

  useEffect(() => {
    if (!activeThread) {
      setThreadRole('')
      setThreadInitialTask('')
      setThreadGoal('')
      setThreadHarness('')
      setThreadAgentId('')
      return
    }
    setThreadRole(activeThread.role)
    setThreadInitialTask(activeThread.initialTask)
    setThreadGoal(activeThread.currentGoal)
    setThreadHarness(activeThread.harness)
    setThreadAgentId(activeThread.agentId ?? '')
  }, [activeThread?.id])
  const missionRuns = useMemo(
    () => runs.filter((run) => run.missionId === mission?.id).slice(0, 40),
    [runs, mission?.id],
  )
  const lastThreadFailure = activeThread
    ? [...missionRuns]
        .reverse()
        .find(
          (run) =>
            run.threadId === activeThread.id &&
            run.state === 'failed' &&
            run.result.summary.trim(),
        )
    : undefined
  const threads = snapshot?.threads ?? []
  const messages = snapshot?.messages ?? []
  const edges = snapshot?.edges ?? []
  const escalations = snapshot?.escalations ?? []
  const filteredMessages =
    messageFilter === 'all'
      ? messages
      : messages.filter(
          (message) =>
            message.threadId === messageFilter ||
            message.toThreadId === messageFilter,
        )

  const runAction = async (key: string, action: () => Promise<unknown>, success: string) => {
    setBusy(key)
    setError(null)
    try {
      await action()
      setNotice(success)
      await load()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  if (!mission) {
    return (
      <div className="page">
        <div className="empty-state" role="status">
          <MessageSquare size={22} aria-hidden="true" />
          <strong>{t('还没有协作任务', 'No missions yet')}</strong>
          <p>{t('先创建协作任务，再进入协作房间。', 'Create a mission to open a collaboration room.')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="page collaboration-page">
      <header className="collaboration-hero">
        <div>
          <span className="mono-label">{t('协作房间', 'Collaboration room')}</span>
          <h1>{locale === 'zh' ? mission.name : mission.nameEn || mission.name}</h1>
          <p>{locale === 'zh' ? mission.brief : mission.briefEn || mission.brief}</p>
        </div>
        <div className="collaboration-hero__actions">
          <div className="collaboration-mission-select">
            <span>{t('任务', 'Mission')}</span>
            <Picker
              value={mission.id}
              onChange={onSelectMission}
              options={missions.map((item) => ({
                value: item.id,
                label: item.code,
                description: locale === 'zh' ? item.name : item.nameEn || item.name,
              }))}
              ariaLabel={t('选择协作任务', 'Select mission')}
            />
          </div>
          <button
            className="button button--primary"
            onClick={() =>
              void runAction(
                'launch',
                () => launchMission(mission.id),
                t('已启动首轮协作回合。', 'Initial collaboration turns launched.'),
              )
            }
            disabled={busy !== null}
          >
            {busy === 'launch' ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
            <span>{t('启动任务', 'Launch mission')}</span>
          </button>
          <button className="button" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            <span>{t('刷新', 'Refresh')}</span>
          </button>
        </div>
      </header>

      {error ? (
        <div className="inline-alert is-danger" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}
      {notice ? (
        <div className="inline-alert is-success" role="status">
          <Check size={16} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      ) : null}

      <div
        ref={gridRef}
        className={`collaboration-grid ${resizing ? 'is-resizing' : ''}`}
        style={
          {
            '--collab-threads-width': `${threadsWidth}px`,
            '--collab-aside-width': `${asideWidth}px`,
          } as CSSProperties
        }
      >
        <section className="panel collaboration-threads" aria-label={t('协作线程', 'Threads')}>
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('线程', 'Threads')}</span>
              <h2>{t('仓库参与者', 'Repository participants')}</h2>
            </div>
            <span className="chip">{threads.length}</span>
          </div>
          <ul className="thread-list">
            {threads.map((thread) => {
              const project = projects.find((item) => item.id === thread.projectId)
              const agent = agents.find((candidate) => candidate.id === thread.agentId)
              const agentName = agent
                ? locale === 'zh'
                  ? agent.name
                  : agent.nameEn || agent.name
                : ''
              const label = THREAD_STATE_LABEL[thread.state] ?? ['', '']
              const threadRuns = missionRuns.filter((run) => run.threadId === thread.id)
              const lastRun = threadRuns[threadRuns.length - 1]
              return (
                <li key={thread.id}>
                  <button
                    className={`thread-card ${thread.id === activeThreadId ? 'is-active' : ''}`}
                    onClick={() => {
                      setActiveThreadId(thread.id)
                      setTurnHarness(thread.harness)
                    }}
                  >
                    <div className="thread-card__top">
                      {agent ? (
                        <AgentBadge
                          name={agentName}
                          agentId={agent.id}
                          role={thread.role}
                          icon={agent.icon}
                          accent={agent.accent}
                          size="sm"
                        />
                      ) : (
                        <strong>{thread.role}</strong>
                      )}
                      <span className={`state-pill is-${thread.state}`}>{t(label[0], label[1])}</span>
                    </div>
                    <span className="thread-card__meta">
                      {thread.projectCode} · {thread.harness}
                      {project ? ` · ${project.branch}` : ''}
                    </span>
                    <span className="thread-card__goal">
                      {thread.currentGoal || thread.initialTask || t('尚未设置目标', 'No goal yet')}
                    </span>
                    <span className="thread-card__stats">
                      {t(`${thread.turnBudget + thread.roundGrants * 2} 回合预算`, `${thread.turnBudget + thread.roundGrants * 2} turn budget`)}
                      {' · '}
                      {t(`${thread.roundGrants} 次人工加轮`, `${thread.roundGrants} round grants`)}
                    </span>
                    {lastRun?.result.summary ? (
                      <span
                        className={`thread-card__result is-${lastRun.state}`}
                        data-tooltip={lastRun.result.summary}
                        data-tooltip-align="start"
                      >
                        {lastRun.state === 'failed'
                          ? t('失败：', 'Failed: ')
                          : lastRun.state === 'passed'
                            ? t('结果：', 'Result: ')
                            : t('最新：', 'Latest: ')}
                        {lastRun.result.summary}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>

        <div
          className="collab-resizer collab-resizer--threads"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('调整线程栏宽度', 'Resize thread column')}
          tabIndex={0}
          onPointerDown={beginResize('threads')}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault()
              nudgeResize('threads', -1)
            } else if (event.key === 'ArrowRight') {
              event.preventDefault()
              nudgeResize('threads', 1)
            }
          }}
        />

        <section className="panel collaboration-timeline" aria-label={t('消息时间线', 'Message timeline')}>
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('交互', 'Flow')}</span>
              <h2>{t('消息流转', 'Message flow')}</h2>
            </div>
            <div className="collaboration-thread-filter">
              <Picker
                value={messageFilter}
                onChange={setMessageFilter}
                options={[
                  { value: 'all', label: t('全部线程', 'All threads') },
                  ...threads.map((thread) => ({
                    value: thread.id,
                    label: `${thread.role} (${thread.projectCode})`,
                  })),
                ]}
                ariaLabel={t('按线程过滤消息', 'Filter messages by thread')}
              />
              <span className="chip">{filteredMessages.length}</span>
            </div>
          </div>
          <CollaborationFlow
            messages={filteredMessages}
            allMessages={messages}
            threads={threads}
            edges={edges}
            runs={runs}
            locale={locale}
            t={t}
            onOpenRun={onOpenRun}
            onClearFilter={() => setMessageFilter('all')}
          />
          <form
            className="message-composer"
            onSubmit={(event) => {
              event.preventDefault()
              if (!messageBody.trim()) return
              void runAction(
                'message',
                () => sendMessage(mission.id, {
                  ...(messageTo ? { toThreadId: messageTo } : {}),
                  type: messageType,
                  body: messageBody,
                }),
                t('消息已发送。', 'Message sent.'),
              ).then(() => setMessageBody(''))
            }}
          >
            <div className="message-composer__row">
              <Picker
                value={messageTo}
                onChange={setMessageTo}
                options={[
                  { value: '', label: t('广播到所有线程', 'Broadcast to all threads') },
                  ...threads.map((thread) => ({
                    value: thread.id,
                    label: `${thread.role} (${thread.projectCode})`,
                  })),
                ]}
                ariaLabel={t('消息接收线程', 'Message recipient')}
              />
              <Picker
                value={messageType}
                onChange={(next) => setMessageType(next as MissionMessage['type'])}
                options={(['note', 'question', 'answer', 'decision'] as const).map(
                  (type) => ({
                    value: type,
                    label: t(MESSAGE_TYPE_LABEL[type][0], MESSAGE_TYPE_LABEL[type][1]),
                  }),
                )}
                ariaLabel={t('消息类型', 'Message type')}
              />
            </div>
            <textarea
              value={messageBody}
              onChange={(event) => setMessageBody(event.target.value)}
              placeholder={t('给 Agent 或团队写一条消息…', 'Write a message to agents or the team…')}
              rows={2}
            />
            <button className="button" type="submit" disabled={busy !== null || !messageBody.trim()}>
              <Send size={14} />
              <span>{t('发送', 'Send')}</span>
            </button>
          </form>
        </section>

        <div
          className="collab-resizer collab-resizer--aside"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('调整治理栏宽度', 'Resize governance column')}
          tabIndex={0}
          onPointerDown={beginResize('aside')}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault()
              nudgeResize('aside', -1)
            } else if (event.key === 'ArrowRight') {
              event.preventDefault()
              nudgeResize('aside', 1)
            }
          }}
        />

        <aside className="panel collaboration-aside">
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('依赖与升级', 'Dependencies & escalations')}</span>
              <h2>{t('任务治理', 'Mission control')}</h2>
            </div>
          </div>

          {mission.coordinator ? (
            <div className="aside-block coordinator-panel">
              <div className="coordinator-panel__head">
                <div>
                  <span className="mono-label">
                    {t('默认协调员', 'Default coordinator')}
                  </span>
                  <h3>
                    <Bot size={15} aria-hidden="true" />
                    {mission.coordinator.harness}
                  </h3>
                </div>
                <span
                  className={`chip ${
                    mission.coordinator.enabled ? 'chip--amber' : ''
                  }`}
                >
                  {mission.coordinator.enabled
                    ? t('在线', 'Online')
                    : t('停用', 'Off')}
                </span>
              </div>
              <p className="coordinator-panel__model mono">
                {mission.coordinator.provider && mission.coordinator.model
                  ? `${mission.coordinator.provider}/${mission.coordinator.model}`
                  : mission.coordinator.lastDecision?.model ?? t('引擎默认', 'Engine default')}
                {mission.coordinator.reasoningEffort
                  ? ` · ${mission.coordinator.reasoningEffort}`
                  : ''}
              </p>
              {mission.coordinator.lastDecision ? (
                <div
                  className={`coordinator-decision is-${mission.coordinator.lastDecision.decision}`}
                >
                  <div className="coordinator-decision__head">
                    <span>
                      {t(
                        COORDINATOR_DECISION_LABEL[
                          mission.coordinator.lastDecision.decision
                        ]?.[0] ?? mission.coordinator.lastDecision.decision,
                        COORDINATOR_DECISION_LABEL[
                          mission.coordinator.lastDecision.decision
                        ]?.[1] ?? mission.coordinator.lastDecision.decision,
                      )}
                    </span>
                    <span className="mono">
                      {mission.coordinator.lastDecision.phase === 'dispatch'
                        ? t('下发前', 'Pre-dispatch')
                        : t('验收前', 'Pre-accept')}
                    </span>
                  </div>
                  <p>{mission.coordinator.lastDecision.reason}</p>
                  {mission.coordinator.lastDecision.guidance ? (
                    <p className="coordinator-decision__guidance">
                      {mission.coordinator.lastDecision.guidance}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="coordinator-panel__empty">
                  {t(
                    '任务下发和验收前会由协调员先做决定。',
                    'The coordinator decides before dispatch and acceptance.',
                  )}
                </p>
              )}
            </div>
          ) : null}

          <div className="aside-block">
            <h3>{t('依赖边', 'Edges')}</h3>
            <ul className="edge-list">
              {edges.map((edge) => (
                <li key={edge.id}>
                  <span>
                    {edge.fromProjectCode} <ArrowRight size={11} aria-hidden="true" /> {edge.toProjectCode}
                  </span>
                  <span className={`state-pill is-${edge.state}`}>
                    {t(EDGE_STATE_LABEL[edge.state][0], EDGE_STATE_LABEL[edge.state][1])}
                  </span>
                  <button
                    className="icon-button"
                    aria-label={t('删除依赖边', 'Delete edge')}
                    data-tooltip={t('删除依赖边', 'Delete edge')}
                    onClick={() => {
                      void (async () => {
                        const confirmed = await confirm({
                          title: t('删除依赖边', 'Delete edge'),
                          body: t(
                            `将删除 ${edge.fromProjectCode} → ${edge.toProjectCode} 的依赖关系，下游派发将不再等待它。此操作不会撤回已冻结的交接。`,
                            `This removes the ${edge.fromProjectCode} → ${edge.toProjectCode} dependency. Downstream dispatch will no longer wait for it; frozen handoffs are kept.`,
                          ),
                          confirmLabel: t('删除依赖边', 'Delete edge'),
                          cancelLabel: t('保留依赖边', 'Keep edge'),
                          danger: true,
                        })
                        if (!confirmed) return
                        await runAction(
                          'edge-delete',
                          () => deleteEdge(mission.id, edge.id),
                          t('依赖边已删除。', 'Edge deleted.'),
                        )
                      })()
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ul>
            <form
              className="edge-form"
              onSubmit={(event) => {
                event.preventDefault()
                if (!edgeFrom || !edgeTo || edgeFrom === edgeTo) return
                void runAction('edge-add', () => createEdge(mission.id, edgeFrom, edgeTo), t('依赖边已添加。', 'Edge added.'))
              }}
            >
              <Picker
                value={edgeFrom}
                onChange={setEdgeFrom}
                options={threads.map((thread) => ({
                  value: thread.id,
                  label: thread.projectCode,
                  description: thread.role,
                }))}
                ariaLabel={t('上游线程', 'Upstream thread')}
              />
              <ArrowRight size={13} aria-hidden="true" />
              <Picker
                value={edgeTo}
                onChange={setEdgeTo}
                options={[
                  { value: '', label: t('选择下游', 'Select downstream') },
                  ...threads.map((thread) => ({
                    value: thread.id,
                    label: thread.projectCode,
                    description: thread.role,
                  })),
                ]}
                ariaLabel={t('下游线程', 'Downstream thread')}
              />
              <button className="icon-button" type="submit" aria-label={t('添加依赖边', 'Add edge')}>
                <Plus size={14} />
              </button>
            </form>
          </div>

          {escalations.length > 0 ? (
            <div className="aside-block">
              <h3>
                {t('待人工确认', 'Human inbox')} <span className="chip">{escalations.length}</span>
              </h3>
              {escalations.map((escalation) => (
                <div key={escalation.id} className="escalation-card">
                  <strong>{escalation.body}</strong>
                  <span className="thread-card__meta">
                    {threadById.get(escalation.threadId ?? '')?.role ?? escalation.threadId}
                  </span>
                  <textarea
                    rows={2}
                    value={escalationDrafts[escalation.id] ?? ''}
                    onChange={(event) =>
                      setEscalationDrafts((current) => ({ ...current, [escalation.id]: event.target.value }))
                    }
                    placeholder={t('给出裁决或答复…', 'Provide a decision or answer…')}
                  />
                  <button
                    className="button button--primary"
                    disabled={busy !== null || !(escalationDrafts[escalation.id] ?? '').trim()}
                    onClick={() =>
                      void runAction(
                        `inbox-${escalation.id}`,
                        () => decideInbox(escalation.id, {
                          decision: 'answer',
                          body: escalationDrafts[escalation.id] ?? '',
                        }),
                        t('裁决已提交。', 'Decision submitted.'),
                      )
                    }
                  >
                    <Check size={14} />
                    <span>{t('提交裁决', 'Submit decision')}</span>
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {activeThread ? (
            <Collapsible
              className="aside-thread-settings"
              summary={t('线程设置（高级）', 'Thread settings (advanced)')}
            >
              <div className="aside-block">
                <h3>{t('当前线程', 'Active thread')}</h3>
              <p className="muted">
                {activeThread.role} · {activeThread.projectCode} · {activeThread.harness}
              </p>
              <p className="muted">
                {activeThread.branch ? `${t('分支', 'Branch')}: ${activeThread.branch}` : t('尚未创建分支', 'No branch yet')}
              </p>
              <div className="thread-editor">
                <label>
                  <span>{t('角色', 'Role')}</span>
                  <input
                    value={threadRole}
                    onChange={(event) => setThreadRole(event.target.value)}
                    placeholder={t('例如：前端', 'e.g. Frontend')}
                  />
                </label>
                <div className="thread-editor__field">
                  <span>{t('绑定 Agent', 'Agent binding')}</span>
                  <Picker
                    value={threadAgentId}
                    onChange={(next) => {
                      setThreadAgentId(next)
                      const agent = agents.find((candidate) => candidate.id === next)
                      if (agent) setThreadHarness(agent.harness)
                    }}
                    options={[
                      { value: '', label: t('不绑定 Agent', 'No agent binding') },
                      ...agents
                        .filter(
                          (agent) =>
                            agent.enabled || agent.id === activeThread.agentId,
                        )
                        .map((agent) => ({
                          value: agent.id,
                          label:
                            locale === 'zh'
                              ? agent.name
                              : agent.nameEn || agent.name,
                          description: `${locale === 'zh' ? agent.role : agent.roleEn || agent.role} · ${agent.harness}`,
                        })),
                    ]}
                    ariaLabel={t('绑定 Agent', 'Agent binding')}
                    searchable={agents.length > 6}
                  />
                </div>
                <div className="thread-editor__field">
                  <span>{t('执行引擎', 'Harness')}</span>
                  <Picker
                    value={threadHarness || activeThread.harness}
                    onChange={(next) => setThreadHarness(next as Harness)}
                    options={HARNESSES.map((harness) => ({
                      value: harness,
                      label: harness,
                    }))}
                    ariaLabel={t('执行引擎', 'Harness')}
                  />
                </div>
                <label>
                  <span>{t('首轮任务', 'Initial task')}</span>
                  <textarea
                    rows={2}
                    value={threadInitialTask}
                    onChange={(event) => setThreadInitialTask(event.target.value)}
                    placeholder={t('启动任务时自动派发的首轮目标', 'Goal dispatched when the mission launches')}
                  />
                </label>
                <label>
                  <span>{t('当前目标', 'Current goal')}</span>
                  <textarea
                    rows={2}
                    value={threadGoal}
                    onChange={(event) => setThreadGoal(event.target.value)}
                    placeholder={t('后续回合继续实现的目标', 'Goal continued by later turns')}
                  />
                </label>
                <button
                  className="button button--secondary button--sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction(
                      'thread-save',
                      () =>
                        updateThread(mission.id, activeThread.id, {
                          role: threadRole.trim() || undefined,
                          harness: threadHarness || undefined,
                          initialTask: threadInitialTask,
                          currentGoal: threadGoal,
                          agentId: threadAgentId || null,
                        }),
                      t('线程设置已保存。', 'Thread settings saved.'),
                    )
                  }
                >
                  <Check size={14} />
                  <span>{t('保存线程设置', 'Save thread settings')}</span>
                </button>
                <label>
                  <span>{t('人工升级说明', 'Manual escalation note')}</span>
                  <textarea
                    rows={2}
                    value={escalationText}
                    onChange={(event) => setEscalationText(event.target.value)}
                    placeholder={t('说明需要人工裁决的问题…', 'Describe the decision needed from a human…')}
                  />
                </label>
                <button
                  className="button button--danger button--sm"
                  disabled={busy !== null || !escalationText.trim()}
                  onClick={() =>
                    void runAction(
                      'human-escalate',
                      () => createEscalation(mission.id, activeThread.id, escalationText),
                      t('已升级到人工收件箱。', 'Escalated to the human inbox.'),
                    ).then(() => setEscalationText(''))
                  }
                >
                  <AlertTriangle size={14} />
                  <span>{t('升级给人工', 'Escalate to human')}</span>
                </button>
              </div>
              <div className="aside-actions">
                <button
                  className="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction(
                      'thread-complete',
                      () => completeThread(mission.id, activeThread.id),
                      t('线程已标记完成。', 'Thread completed.'),
                    )
                  }
                >
                  <Check size={14} /> <span>{t('标记完成', 'Complete')}</span>
                </button>
                <button
                  className="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction(
                      'thread-reopen',
                      () => reopenThread(mission.id, activeThread.id),
                      t('线程已重新开启。', 'Thread reopened.'),
                    )
                  }
                >
                  <RotateCcw size={14} /> <span>{t('重新开启', 'Reopen')}</span>
                </button>
              </div>
              </div>
            </Collapsible>
          ) : null}

          <div className="aside-block">
            <h3>{t('全部回合', 'All turns')}</h3>
            <ul className="turn-mini-list">
              {missionRuns.map((run) => (
                <li key={run.id}>
                  <button onClick={() => onOpenRun(run.id)}>
                    <span>{run.projectCode}</span>
                    <span className="mono-label">#{run.turnIndex ?? '?'}</span>
                    <span>
                      {t(
                        run.turnKind === 'reply' ? '答复' : run.turnKind === 'review' ? '复核' : '执行',
                        run.turnKind ?? 'work',
                      )}
                    </span>
                    <span className={`state-pill is-${run.state}`}>
                      {copy.states.run[run.state] ?? run.state}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>

      {activeThread ? (
        <section className="panel collaboration-dispatch" aria-label={t('派发回合', 'Dispatch turn')}>
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('派发回合', 'Dispatch turn')}</span>
              <h2>
                {activeThread.role} · {activeThread.projectCode}
              </h2>
            </div>
            <span className={`state-pill is-${activeThread.state}`}>
              {t(THREAD_STATE_LABEL[activeThread.state][0], THREAD_STATE_LABEL[activeThread.state][1])}
            </span>
          </div>
          <form
            className="dispatch-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (!turnTask.trim() || !turnPrompt.trim()) return
              void runAction(
                'turn',
                () => createTurn(mission.id, activeThread.id, {
                  kind: 'work',
                  task: turnTask,
                  prompt: turnPrompt,
                  ...(turnHarness ? { harness: turnHarness } : {}),
                }),
                t('回合已派发。', 'Turn dispatched.'),
              ).then(() => {
                setTurnTask('')
                setTurnPrompt('')
              })
            }}
          >
            <input
              value={turnTask}
              onChange={(event) => setTurnTask(event.target.value)}
              placeholder={t('本轮任务标题', 'Turn task title')}
              required
            />
            <Picker
              value={turnHarness || activeThread.harness}
              onChange={(next) => setTurnHarness(next as Harness)}
              options={HARNESSES.map((harness) => ({
                value: harness,
                label: harness,
              }))}
              ariaLabel={t('执行引擎', 'Harness')}
            />
            {lastThreadFailure ? (
              <p className="dispatch-warning" role="status">
                {t('上次失败：', 'Last failure: ')}
                {lastThreadFailure.result.summary.slice(0, 220)}
              </p>
            ) : null}
            {mission.coordinator?.lastDecision &&
            ['block', 'rework'].includes(
              mission.coordinator.lastDecision.decision,
            ) ? (
              <p className="dispatch-warning" role="status">
                {t('协调员：', 'Coordinator: ')}
                {mission.coordinator.lastDecision.reason}
              </p>
            ) : null}
            <textarea
              value={turnPrompt}
              onChange={(event) => setTurnPrompt(event.target.value)}
              rows={2}
              placeholder={t('描述本轮目标、约束和验收标准…', 'Describe this turn’s goal, constraints and acceptance criteria…')}
              required
            />
            <button className="button button--primary" type="submit" disabled={busy !== null}>
              {busy === 'turn' ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
              <span>{t('派发回合', 'Dispatch turn')}</span>
            </button>
          </form>
        </section>
      ) : null}
    </div>
  )
}
