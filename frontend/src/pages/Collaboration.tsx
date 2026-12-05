import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  GitBranch,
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
import type {
  CollaborationSnapshot,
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

const EDGE_STATE_LABEL: Record<MissionEdge['state'], [string, string]> = {
  waiting: ['等待上游', 'Waiting'],
  frozen: ['已冻结', 'Frozen'],
  active: ['执行中', 'Active'],
  completed: ['已完成', 'Completed'],
  blocked: ['受阻', 'Blocked'],
}

const MESSAGE_TYPE_LABEL: Record<MissionMessage['type'], [string, string]> = {
  handoff: ['交接', 'Handoff'],
  question: ['提问', 'Question'],
  answer: ['回答', 'Answer'],
  decision: ['裁决', 'Decision'],
  note: ['说明', 'Note'],
  escalation: ['升级', 'Escalation'],
}

function timeLabel(value: string, locale: 'zh' | 'en'): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function Collaboration({
  missions,
  projects,
  selectedMissionId,
  runs,
  onSelectMission,
  onOpenRun,
  onChanged,
}: CollaborationProps) {
  const { locale, t } = useLocale()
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
  const [escalationText, setEscalationText] = useState('')
  const [escalationDrafts, setEscalationDrafts] = useState<Record<string, string>>({})
  const reloadTimerRef = useRef<number | null>(null)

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
      return
    }
    setThreadRole(activeThread.role)
    setThreadInitialTask(activeThread.initialTask)
    setThreadGoal(activeThread.currentGoal)
    setThreadHarness(activeThread.harness)
  }, [activeThread?.id])
  const missionRuns = useMemo(
    () => runs.filter((run) => run.missionId === mission?.id).slice(0, 40),
    [runs, mission?.id],
  )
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
          <label className="collaboration-mission-select">
            <span>{t('任务', 'Mission')}</span>
            <select
              value={mission.id}
              onChange={(event) => onSelectMission(event.target.value)}
            >
              {missions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.code} · {locale === 'zh' ? item.name : item.nameEn || item.name}
                </option>
              ))}
            </select>
          </label>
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

      <div className="collaboration-grid">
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
              const label = THREAD_STATE_LABEL[thread.state] ?? ['', '']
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
                      <strong>{thread.role}</strong>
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
                  </button>
                </li>
              )
            })}
          </ul>
        </section>

        <section className="panel collaboration-timeline" aria-label={t('消息时间线', 'Message timeline')}>
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('时间线', 'Timeline')}</span>
              <h2>{t('跨仓协作消息', 'Cross-repo messages')}</h2>
            </div>
            <div className="collaboration-thread-filter">
              <select
                value={messageFilter}
                onChange={(event) => setMessageFilter(event.target.value)}
                aria-label={t('按线程过滤消息', 'Filter messages by thread')}
              >
                <option value="all">{t('全部线程', 'All threads')}</option>
                {threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>
                    {thread.role} ({thread.projectCode})
                  </option>
                ))}
              </select>
              <span className="chip">{filteredMessages.length}</span>
            </div>
          </div>
          <ol className="message-list">
            {filteredMessages.length === 0 ? (
              <li className="empty-state">
                <strong>{t('还没有协作消息', 'No messages yet')}</strong>
                <p>{t('派发一个回合并在 outbox 中产出 handoff 或问题。', 'Dispatch a turn and produce a handoff or question in its outbox.')}</p>
              </li>
            ) : (
              filteredMessages.map((message) => {
                const label = MESSAGE_TYPE_LABEL[message.type] ?? ['', '']
                const handoffEdge = edges.find((edge) => edge.id === message.topic)
                const handoffRun = message.artifactId
                  ? runs.find((run) => run.handoffArtifactId === message.artifactId)
                  : undefined
                return (
                  <li key={message.id} className={`message-card is-${message.type}`}>
                    <div className="message-card__head">
                      <span className="message-type">{t(label[0], label[1])}</span>
                      <strong>{message.authorName}</strong>
                      {message.toProjectCode ? (
                        <>
                          <ArrowRight size={12} aria-hidden="true" />
                          <span>{message.toProjectCode}</span>
                        </>
                      ) : null}
                      <time>{timeLabel(message.createdAt, locale)}</time>
                    </div>
                    {message.topic ? <span className="message-topic">#{message.topic}</span> : null}
                    <p>{message.body}</p>
                    {message.artifactId ? (
                      <span className="message-artifact">
                        <GitBranch size={12} aria-hidden="true" /> {message.artifactId}
                      </span>
                    ) : null}
                    {message.type === 'handoff' ? (
                      <span className="message-handoff">
                        {handoffEdge?.handoffTitle ? <strong>{handoffEdge.handoffTitle}</strong> : null}
                        {handoffEdge?.handoffChecksum ? (
                          <span className="mono">{handoffEdge.handoffChecksum.slice(0, 12)}…</span>
                        ) : null}
                        {handoffRun ? (
                          <button
                            className="text-button"
                            onClick={() => onOpenRun(handoffRun.id)}
                          >
                            {t('查看来源运行', 'Open source run')}
                          </button>
                        ) : null}
                      </span>
                    ) : null}
                  </li>
                )
              })
            )}
          </ol>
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
              <select value={messageTo} onChange={(event) => setMessageTo(event.target.value)}>
                <option value="">{t('广播到所有线程', 'Broadcast to all threads')}</option>
                {threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>
                    {thread.role} ({thread.projectCode})
                  </option>
                ))}
              </select>
              <select
                value={messageType}
                onChange={(event) => setMessageType(event.target.value as MissionMessage['type'])}
              >
                {(['note', 'question', 'answer', 'decision'] as const).map((type) => (
                  <option key={type} value={type}>
                    {t(MESSAGE_TYPE_LABEL[type][0], MESSAGE_TYPE_LABEL[type][1])}
                  </option>
                ))}
              </select>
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

        <aside className="panel collaboration-aside">
          <div className="panel-heading">
            <div>
              <span className="mono-label">{t('依赖与升级', 'Dependencies & escalations')}</span>
              <h2>{t('任务治理', 'Mission control')}</h2>
            </div>
          </div>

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
                    onClick={() =>
                      void runAction('edge-delete', () => deleteEdge(mission.id, edge.id), t('依赖边已删除。', 'Edge deleted.'))
                    }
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
              <select value={edgeFrom} onChange={(event) => setEdgeFrom(event.target.value)}>
                {threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>{thread.projectCode}</option>
                ))}
              </select>
              <ArrowRight size={13} aria-hidden="true" />
              <select value={edgeTo} onChange={(event) => setEdgeTo(event.target.value)}>
                <option value="">{t('选择下游', 'Select downstream')}</option>
                {threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>{thread.projectCode}</option>
                ))}
              </select>
              <button className="icon-button" type="submit" aria-label={t('添加依赖边', 'Add edge')}>
                <Plus size={14} />
              </button>
            </form>
          </div>

          <div className="aside-block">
            <h3>
              {t('待人工确认', 'Human inbox')} <span className="chip">{escalations.length}</span>
            </h3>
            {escalations.length === 0 ? (
              <p className="muted">{t('暂无升级。', 'No escalations.')}</p>
            ) : (
              escalations.map((escalation) => (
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
              ))
            )}
          </div>

          {activeThread ? (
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
                <label>
                  <span>{t('执行引擎', 'Harness')}</span>
                  <select
                    value={threadHarness || activeThread.harness}
                    onChange={(event) => setThreadHarness(event.target.value as Harness)}
                  >
                    {(['PI', 'DSH', 'OPENCODE'] as const).map((harness) => (
                      <option key={harness} value={harness}>
                        {harness}
                      </option>
                    ))}
                  </select>
                </label>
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
          ) : null}

          <div className="aside-block">
            <h3>{t('全部回合', 'All turns')}</h3>
            <ul className="turn-mini-list">
              {missionRuns.map((run) => (
                <li key={run.id}>
                  <button onClick={() => onOpenRun(run.id)}>
                    <span>{run.projectCode}</span>
                    <span className="mono-label">#{run.turnIndex ?? '?'}</span>
                    <span>{run.turnKind ?? 'work'}</span>
                    <span className={`state-pill is-${run.state}`}>{run.state}</span>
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
            <select
              value={turnHarness || activeThread.harness}
              onChange={(event) => setTurnHarness(event.target.value as Harness)}
            >
              {(['PI', 'DSH', 'OPENCODE'] as const).map((harness) => (
                <option key={harness} value={harness}>{harness}</option>
              ))}
            </select>
            <textarea
              value={turnPrompt}
              onChange={(event) => setTurnPrompt(event.target.value)}
              rows={3}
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
