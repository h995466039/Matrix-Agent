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
import { CollaborationCockpit } from '../components/CollaborationCockpit'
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
  RelationType,
  Run,
  Space,
} from '../types'
import {
  acceptMissionStep,
  approveMissionPlan,
  cancelMission,
  completeThread,
  createEdge,
  createEscalation,
  createMissionRelation,
  createTurn,
  decideInbox,
  deleteEdge,
  deleteMissionRelation,
  freezeMissionInterface,
  getCollaboration,
  launchMission,
  reopenThread,
  resolveDecision,
  retryMissionStep,
  reworkMissionStep,
  sendMessage,
  skipMissionStep,
  startMissionAnalysis,
  startMissionImplementation,
  subscribeToEvents,
  updateThread,
} from '../api'

interface CollaborationProps {
  missions: Mission[]
  projects: Project[]
  space?: Space
  selectedMissionId?: string
  runs: Run[]
  agents: CustomAgent[]
  onSelectMission: (missionId: string) => void
  onOpenRun: (runId: string) => void
  onBackToSpace: () => void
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

const MISSION_PHASE_LABEL: Record<string, [string, string]> = {
  draft: ['待分析', 'Draft'],
  analyzing: ['仓库分析中', 'Analyzing repositories'],
  aligning: ['方案对齐中', 'Aligning plan'],
  planned: ['待启动实现', 'Ready to implement'],
  implementing: ['实现中', 'Implementing'],
  verifying: ['协同验证中', 'Verifying'],
  reworking: ['待返工/裁决', 'Rework required'],
  completed: ['已完成', 'Completed'],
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
const MAX_HUMAN_MESSAGE_CHARS = 4_000

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

/**
 * Older control planes only return the collaboration core (threads/edges/
 * messages/turns/escalations). The task cockpit added plan/steps/acks/
 * interfaces/decisions/verifications arrays; default every collection so a
 * version-skewed backend degrades to an empty board instead of crashing the
 * whole room with "x is not iterable".
 */
function normalizeSnapshot(raw: CollaborationSnapshot): CollaborationSnapshot {
  return {
    ...raw,
    threads: raw.threads ?? [],
    edges: raw.edges ?? [],
    messages: raw.messages ?? [],
    turns: raw.turns ?? [],
    escalations: raw.escalations ?? [],
    steps: raw.steps ?? [],
    acks: raw.acks ?? [],
    interfaces: raw.interfaces ?? [],
    decisions: raw.decisions ?? [],
    progress: raw.progress ?? [],
    verifications: raw.verifications ?? [],
    budget: raw.budget ?? { maxTurnsPerThread: 20, defaultRoundBudget: 4 },
  }
}

function readStoredWidth(key: string, fallback: number) {
  try {
    const value = Number(window.localStorage.getItem(key))
    return Number.isFinite(value) && value > 0 ? value : fallback
  } catch {
    return fallback
  }
}

const RELATION_LABEL: Record<RelationType, [string, string]> = {
  hierarchy: ['层级', 'Hierarchy'],
  authority: ['上下级', 'Authority'],
  dependency: ['依赖', 'Dependency'],
  interface: ['接口', 'Interface'],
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
  space,
  selectedMissionId,
  runs,
  agents,
  onSelectMission,
  onOpenRun,
  onBackToSpace,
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
  const [turnAgentId, setTurnAgentId] = useState('')
  const [edgeFrom, setEdgeFrom] = useState('')
  const [edgeTo, setEdgeTo] = useState('')
  const [relationFrom, setRelationFrom] = useState('')
  const [relationTo, setRelationTo] = useState('')
  const [relationType, setRelationType] = useState<RelationType>('dependency')
  const [relationTopic, setRelationTopic] = useState('')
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
      const data = normalizeSnapshot(await getCollaboration(mission.id))
      setSnapshot(data)
      setError(null)
      setActiveThreadId((current) => {
        if (current && data.threads.some((thread) => thread.id === current)) return current
        return data.threads[0]?.id ?? null
      })
      if (data.threads.length) {
        setEdgeFrom((current) => current || data.threads[0]!.id)
        setEdgeTo((current) => current || data.threads[1]?.id || '')
        setRelationFrom(
          (current) => current || data.threads[0]?.projectCode || '',
        )
        setRelationTo(
          (current) => current || data.threads[1]?.projectCode || '',
        )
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
        onEvent: (type) => {
          if (
            type === 'run.log.chunk' ||
            type === 'run.step.updated' ||
            type === 'run.event.appended' ||
            type === 'run.diff.updated'
          ) {
            return
          }
          if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current)
          reloadTimerRef.current = window.setTimeout(() => {
            reloadTimerRef.current = null
            void load()
          }, 800)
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
  const sharedAgentCalls = useMemo(() => {
    const grouped = new Map<
      string,
      { agentId: string; runs: Run[]; projects: Set<string> }
    >()
    for (const run of missionRuns) {
      if (!run.agentId) continue
      const entry = grouped.get(run.agentId) ?? {
        agentId: run.agentId,
        runs: [],
        projects: new Set<string>(),
      }
      entry.runs.push(run)
      entry.projects.add(run.projectCode)
      grouped.set(run.agentId, entry)
    }
    return [...grouped.values()]
      .map((entry) => {
        const agent = agents.find((candidate) => candidate.id === entry.agentId)
        const active = entry.runs.filter((run) =>
          ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(run.state),
        ).length
        return { ...entry, agent, active }
      })
      .sort(
        (left, right) =>
          right.active - left.active || right.runs.length - left.runs.length,
      )
  }, [agents, missionRuns])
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
  const relations = snapshot?.relations ?? []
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

  const phase = mission.phase ?? 'draft'
  // Bootstrap keeps a summarized analysis; the snapshot carries the full
  // reports and plan for the task cockpit.
  const analysis = snapshot?.mission.analysis ?? mission.analysis
  const analysisState = analysis?.state ?? 'idle'
  const analysisRunning = analysisState === 'planning' || analysisState === 'running'
  const planAligning =
    snapshot?.plan?.state === 'proposed' ||
    snapshot?.plan?.state === 'aligning' ||
    phase === 'aligning'
  const canImplement = snapshot?.plan?.state === 'aligned'
  const implementationStarted =
    phase === 'implementing' ||
    phase === 'verifying' ||
    phase === 'completed' ||
    phase === 'canceled'
  const primaryAction = !mission.spaceId
    ? 'launch'
    : canImplement && !implementationStarted
      ? 'implement'
      : 'analyze'
  const primaryActionLabel = !mission.spaceId
    ? implementationStarted
      ? phase === 'completed'
        ? t('任务已完成', 'Task completed')
        : phase === 'canceled'
          ? t('任务已取消', 'Task canceled')
          : phase === 'verifying'
            ? t('协同验证中…', 'Verifying…')
            : t('实现已启动', 'Implementation started')
      : t('启动任务', 'Launch mission')
    : implementationStarted
      ? phase === 'completed'
        ? t('任务已完成', 'Task completed')
        : phase === 'canceled'
          ? t('任务已取消', 'Task canceled')
          : phase === 'verifying'
            ? t('协同验证中…', 'Verifying…')
            : t('实现已启动', 'Implementation started')
      : planAligning
        ? t('方案对齐中…', 'Aligning plan…')
        : phase === 'reworking' && canImplement
          ? t('重试未完成步骤', 'Retry unfinished steps')
          : canImplement
            ? t('启动实现', 'Start implementation')
            : t('启动仓库分析', 'Start repository analysis')
  const primaryActionDisabled =
    busy !== null ||
    analysisRunning ||
    planAligning ||
    implementationStarted ||
    (Boolean(mission.spaceId) && !snapshot) ||
    (primaryAction === 'implement' && !canImplement)

  return (
    <div className="page collaboration-page">
      <header className="collaboration-hero">
        <div>
          <div className="collaboration-hero__context">
            {space ? (
              <button type="button" className="text-button" onClick={onBackToSpace}>
                {space.code} · {locale === 'zh' ? space.name : space.nameEn || space.name}
              </button>
            ) : null}
            <span className="mono-label">
              {t('空间内协作任务', 'Task inside space')}
            </span>
          </div>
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
                primaryAction,
                () =>
                  primaryAction === 'launch'
                    ? launchMission(mission.id)
                    : primaryAction === 'implement'
                      ? startMissionImplementation(mission.id)
                      : startMissionAnalysis(mission.id),
                primaryAction === 'launch'
                  ? t('已启动首轮协作回合。', 'Initial collaboration turns launched.')
                  : primaryAction === 'implement'
                    ? t('已按分析计划启动实现。', 'Implementation started from the analysis plan.')
                    : t('协调员已开始分发仓库分析。', 'The coordinator is dispatching repository analysis.'),
              )
            }
            disabled={primaryActionDisabled}
          >
            {busy === primaryAction || analysisRunning || planAligning ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <Play size={15} />
            )}
            <span>
              {analysisRunning
                ? t('分析进行中…', 'Analyzing…')
                : primaryActionLabel}
            </span>
          </button>
          <button className="button" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            <span>{t('刷新', 'Refresh')}</span>
          </button>
          {mission.phase !== 'completed' && mission.phase !== 'canceled' ? (
            <button
              className="button button--danger button--sm"
              disabled={busy !== null}
              onClick={() => {
                void (async () => {
                  const confirmed = await confirm({
                    title: t('取消协作任务', 'Cancel collaboration task'),
                    body: t(
                      '将终止该任务的活动运行并取消未完成步骤。此操作不会删除历史记录。',
                      'Active runs will be stopped and unfinished steps canceled. History is retained.',
                    ),
                    confirmLabel: t('取消任务', 'Cancel task'),
                    cancelLabel: t('继续任务', 'Keep task'),
                    danger: true,
                  })
                  if (!confirmed) return
                  await runAction(
                    'cancel-mission',
                    () => cancelMission(mission.id, '操作员取消协作任务。'),
                    t('协作任务已取消。', 'Collaboration task canceled.'),
                  )
                })()
              }}
            >
              {t('取消任务', 'Cancel task')}
            </button>
          ) : null}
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

      {snapshot ? (
        <CollaborationCockpit
          snapshot={snapshot}
          busy={busy !== null}
          onApprovePlan={() =>
            void runAction(
              'plan-approve',
              () => approveMissionPlan(mission.id),
              t('协作计划已批准，可以启动实现。', 'Plan approved; implementation can start.'),
            )
          }
          onResolveDecision={(decisionId) =>
            void runAction(
              `decision-${decisionId}`,
              () => resolveDecision(mission.id, decisionId, '操作员已标记处理。'),
              t('决策已标记为已处理。', 'Decision marked as resolved.'),
            )
          }
          onAcceptStep={(stepId) =>
            void runAction(
              `step-accept-${stepId}`,
              () => acceptMissionStep(mission.id, stepId),
              t('步骤结果已被接受。', 'Step result accepted.'),
            )
          }
          onReworkStep={(stepId) =>
            void runAction(
              `step-rework-${stepId}`,
              () => reworkMissionStep(mission.id, stepId, '操作员要求返工。'),
              t('步骤已退回执行队列。', 'Step returned to execution.'),
            )
          }
          onRetryStep={(stepId) =>
            void runAction(
              `step-retry-${stepId}`,
              () => retryMissionStep(mission.id, stepId),
              t('步骤已重新进入执行队列。', 'Step re-queued for execution.'),
            )
          }
          onSkipStep={(stepId) =>
            void runAction(
              `step-skip-${stepId}`,
              () => skipMissionStep(mission.id, stepId),
              t('步骤已跳过。', 'Step skipped.'),
            )
          }
          onFreezeInterface={(interfaceId) =>
            void runAction(
              `interface-freeze-${interfaceId}`,
              () => freezeMissionInterface(mission.id, interfaceId),
              t('接口契约已冻结。', 'Interface contract frozen.'),
            )
          }
          onOpenRun={onOpenRun}
        />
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
                      setTurnAgentId('')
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
              maxLength={MAX_HUMAN_MESSAGE_CHARS}
              aria-describedby="collab-message-guidance"
            />
            <div className="message-composer__guidance" id="collab-message-guidance">
              <span>
                {t(
                  '一条消息说一件事：先给结论或请求，细节放 handoff。',
                  'One point per message: lead with the result or request; put details in the handoff.',
                )}
              </span>
              <span
                className={`message-composer__count ${
                  messageBody.length > MAX_HUMAN_MESSAGE_CHARS * 0.9 ? 'is-near-limit' : ''
                }`}
              >
                {messageBody.length}/{MAX_HUMAN_MESSAGE_CHARS}
              </span>
            </div>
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

          <div className="aside-block analysis-panel">
            <div className="coordinator-panel__head">
              <div>
                <span className="mono-label">{t('仓库分析', 'Repository analysis')}</span>
                <h3>
                  <Bot size={15} aria-hidden="true" />
                  {t(MISSION_PHASE_LABEL[phase]?.[0] ?? phase, MISSION_PHASE_LABEL[phase]?.[1] ?? phase)}
                </h3>
              </div>
              <span className={`chip ${analysisRunning ? 'chip--amber' : ''}`}>
                {analysisRunning
                  ? t('进行中', 'Running')
                  : analysisState === 'blocked'
                    ? t('待裁决', 'Blocked')
                    : analysisState === 'complete'
                      ? t('已完成', 'Complete')
                      : t('未开始', 'Not started')}
              </span>
            </div>
            <p className="coordinator-panel__empty">
              {t(
                '协调员把任务分发给候选仓库；每个仓库自行判断是否参与、需要与谁对接。',
                'The coordinator fans the task out to candidate repositories; each one decides involvement and interfaces.',
              )}
            </p>
            {analysis?.reason ? (
              <p className="coordinator-decision__guidance">{analysis.reason}</p>
            ) : null}

            {(analysis?.reports ?? []).length > 0 ? (
              <div className="analysis-reports">
                {(analysis?.reports ?? []).map((report) => (
                  <div
                    className={`analysis-report ${report.involved ? 'is-involved' : 'is-skipped'}`}
                    key={report.projectCode}
                  >
                    <div className="analysis-report__head">
                      <strong>{report.projectCode}</strong>
                      <span className={`chip ${report.involved ? 'chip--amber' : ''}`}>
                        {report.state === 'failed'
                          ? t('分析失败', 'Failed')
                          : report.involved
                            ? t('参与', 'Involved')
                            : t('不参与', 'Not involved')}
                      </span>
                    </div>
                    <p>{report.summary}</p>
                    {report.scope.length ? (
                      <ul className="analysis-report__list">
                        {report.scope.slice(0, 5).map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    ) : null}
                    {report.interfaces.length ? (
                      <div className="analysis-report__interfaces">
                        {report.interfaces.map((item) => (
                          <span className="chip" key={`${item.projectCode}-${item.topic}`}>
                            {item.projectCode}
                            {item.topic ? ` · ${item.topic}` : ''}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {report.relations?.length ? (
                      <div className="analysis-report__relations">
                        {report.relations.map((item) => (
                          <span
                            className={`relation-chip relation-chip--${item.type}`}
                            key={`${item.type}-${item.fromProjectCode}-${item.toProjectCode}-${item.topic}`}
                            title={item.detail}
                          >
                            {t(
                              RELATION_LABEL[item.type]?.[0] ?? item.type,
                              RELATION_LABEL[item.type]?.[1] ?? item.type,
                            )}
                            <strong>
                              {item.fromProjectCode}→{item.toProjectCode}
                            </strong>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {report.questions.length ? (
                      <p className="analysis-report__question">
                        {t('待确认：', 'Needs: ')}
                        {report.questions.join('；')}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {analysis?.plan ? (
              <div className="analysis-plan">
                <strong>{t('协调员计划', 'Coordinator plan')}</strong>
                <p>{analysis.plan.summary}</p>
                <p className="muted">
                  {t('参与：', 'Participants: ')}
                  {analysis.plan.participants.join('、') || t('无', 'none')}
                </p>
                {analysis.plan.interfaces.length ? (
                  <ul className="analysis-report__list">
                    {analysis.plan.interfaces.map((item) => (
                      <li key={`${item.from}-${item.to}-${item.topic}`}>
                        {item.from} ↔ {item.to}
                        {item.topic ? ` · ${item.topic}` : ''}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {analysis.plan.warnings.length ? (
                  <ul className="analysis-report__warnings">
                    {analysis.plan.warnings.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                {canImplement && !implementationStarted ? (
                  <button
                    className="button button--primary button--sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void runAction(
                        'implement',
                        () => startMissionImplementation(mission.id),
                        t('已按分析计划启动实现。', 'Implementation started from the analysis plan.'),
                      )
                    }
                  >
                    <Play size={14} />
                    <span>{t('启动实现', 'Start implementation')}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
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

          <div className="aside-block shared-calls">
            <h3>
              {t('公共智能体调用', 'Shared agent calls')}
              <span className="chip">{sharedAgentCalls.length}</span>
            </h3>
            <p className="muted shared-calls__hint">
              {t(
                '仓库智能体按需拉起公共智能体；每次调用上下文隔离，可同时服务多个仓库。',
                'Repository agents pull up shared agents on demand. Every call has an isolated context and can serve several repositories at once.',
              )}
            </p>
            <ul className="shared-calls__list">
              {sharedAgentCalls.map((entry) => {
                const name = entry.agent
                  ? locale === 'zh'
                    ? entry.agent.name
                    : entry.agent.nameEn || entry.agent.name
                  : entry.agentId
                return (
                  <li key={entry.agentId}>
                    <div>
                      <strong>{name}</strong>
                      <span className="mono">
                        {[...entry.projects].join(' · ')}
                      </span>
                    </div>
                    <span className={`pill ${entry.active ? 'pill--ok' : ''}`}>
                      {entry.active
                        ? t(`${entry.active} 个并发`, `${entry.active} active`)
                        : t(`${entry.runs.length} 次调用`, `${entry.runs.length} calls`)}
                    </span>
                  </li>
                )
              })}
              {sharedAgentCalls.length === 0 ? (
                <li className="muted">
                  {t('尚未拉起公共智能体。', 'No shared agent has been pulled up yet.')}
                </li>
              ) : null}
            </ul>
          </div>

          <div className="aside-block relation-editor">
            <h3>
              {t('协作关系', 'Relationships')}
              <span className="chip">{relations.length}</span>
            </h3>
            <ul className="relation-editor__list">
              {relations.map((relation) => (
                <li key={relation.id}>
                  <span className={`relation-chip relation-chip--${relation.type}`}>
                    {t(
                      RELATION_LABEL[relation.type]?.[0] ?? relation.type,
                      RELATION_LABEL[relation.type]?.[1] ?? relation.type,
                    )}
                    <strong>
                      {relation.fromProjectCode}→{relation.toProjectCode}
                    </strong>
                  </span>
                  {relation.topic ? (
                    <span className="relation-editor__topic">{relation.topic}</span>
                  ) : null}
                  <span className="relation-editor__source">
                    {relation.source === 'analysis'
                      ? t('分析发现', 'Analysis')
                      : relation.source === 'human'
                        ? t('人工补充', 'Human')
                        : t('系统', 'System')}
                  </span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t('删除关系', 'Delete relationship')}
                    data-tooltip={t('删除关系', 'Delete relationship')}
                    onClick={() =>
                      void runAction(
                        `relation-delete-${relation.id}`,
                        () => deleteMissionRelation(mission.id, relation.id),
                        t('关系已删除。', 'Relationship deleted.'),
                      )
                    }
                  >
                    <Trash2 size={12} />
                  </button>
                </li>
              ))}
              {relations.length === 0 ? (
                <li className="muted">
                  {t(
                    '分析完成后，仓库关系会自动出现在这里。',
                    'Repository relationships appear here after analysis.',
                  )}
                </li>
              ) : null}
            </ul>
            <form
              className="relation-form"
              onSubmit={(event) => {
                event.preventDefault()
                if (!relationFrom || !relationTo || relationFrom === relationTo) return
                void runAction(
                  'relation-add',
                  () =>
                    createMissionRelation(mission.id, {
                      fromProjectCode: relationFrom,
                      toProjectCode: relationTo,
                      type: relationType,
                      ...(relationTopic.trim() ? { topic: relationTopic.trim() } : {}),
                    }),
                  t('关系已添加。', 'Relationship added.'),
                ).then(() => setRelationTopic(''))
              }}
            >
              <Picker
                value={relationType}
                onChange={(next) => setRelationType(next as RelationType)}
                options={(
                  ['hierarchy', 'authority', 'dependency', 'interface'] as RelationType[]
                ).map((type) => ({
                  value: type,
                  label: t(
                    RELATION_LABEL[type][0],
                    RELATION_LABEL[type][1],
                  ),
                }))}
                ariaLabel={t('关系类型', 'Relationship type')}
              />
              <Picker
                value={relationFrom}
                onChange={setRelationFrom}
                options={threads.map((thread) => ({
                  value: thread.projectCode,
                  label: thread.projectCode,
                  description: thread.role,
                }))}
                ariaLabel={t('关系起点', 'Relation source')}
              />
              <ArrowRight size={12} aria-hidden="true" />
              <Picker
                value={relationTo}
                onChange={setRelationTo}
                options={[
                  { value: '', label: t('选择目标', 'Select target') },
                  ...threads.map((thread) => ({
                    value: thread.projectCode,
                    label: thread.projectCode,
                    description: thread.role,
                  })),
                ]}
                ariaLabel={t('关系终点', 'Relation target')}
              />
              <input
                className="input"
                value={relationTopic}
                onChange={(event) => setRelationTopic(event.target.value)}
                placeholder={t('主题（可选）', 'Topic (optional)')}
                maxLength={120}
              />
              <button
                className="icon-button"
                type="submit"
                aria-label={t('添加关系', 'Add relationship')}
                disabled={busy !== null || !relationFrom || !relationTo || relationFrom === relationTo}
              >
                <Plus size={14} />
              </button>
            </form>
            <p className="relation-editor__hint">
              {t(
                '层级：父层→子层；上下级：上级→下级；依赖：下游→上游；接口为对等关系。',
                'Hierarchy: parent→child; authority: superior→subordinate; dependency: downstream→upstream; interface is peer-to-peer.',
              )}
            </p>
          </div>

          <div className="aside-block">
            <h3>{t('调度依赖边', 'Scheduling edges')}</h3>
            <ul className="edge-list">
              {edges.map((edge) => (
                <li key={edge.id}>
                  <span>
                    {edge.fromProjectCode} <ArrowRight size={11} aria-hidden="true" /> {edge.toProjectCode}
                    {edge.gate === 'interface' ? (
                      <span className="chip analysis-interface-chip">{t('对接', 'Interface')}</span>
                    ) : null}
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
                  <span>{t('仓库智能体', 'Agent binding')}</span>
                  <Picker
                    value={threadAgentId}
                    onChange={(next) => {
                      setThreadAgentId(next)
                      const agent = agents.find((candidate) => candidate.id === next)
                      if (agent) setThreadHarness(agent.harness)
                    }}
                    options={[
                      { value: '', label: t('使用仓库默认智能体', 'Repository default agent') },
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
                    ariaLabel={t('仓库智能体', 'Agent binding')}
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
                        run.turnKind === 'reply'
                          ? '答复'
                          : run.turnKind === 'review'
                            ? '复核'
                            : run.turnKind === 'analysis'
                              ? '分析'
                              : run.turnKind === 'align'
                                ? '对齐'
                                : run.turnKind === 'verify'
                                  ? '验证'
                                  : '执行',
                        run.turnKind === 'analysis'
                          ? 'Analysis'
                          : run.turnKind === 'align'
                            ? 'Alignment'
                            : run.turnKind === 'verify'
                              ? 'Verification'
                              : run.turnKind ?? 'work',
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
                  ...(turnAgentId ? { agentId: turnAgentId } : {}),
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
            <Picker
              value={turnAgentId}
              onChange={(next) => {
                setTurnAgentId(next)
                const agent = agents.find((candidate) => candidate.id === next)
                if (agent) setTurnHarness(agent.harness)
              }}
              options={[
                {
                  value: '',
                  label: t('由仓库智能体执行', 'Repository agent'),
                },
                ...agents
                  .filter((agent) => agent.enabled)
                  .map((agent) => ({
                    value: agent.id,
                    label: t(
                      `拉起公共智能体：${agent.name}`,
                      `Pull up: ${agent.nameEn || agent.name}`,
                    ),
                    description: `${agent.harness} · ${t(
                      `${agent.activeInvocations} 个并发调用`,
                      `${agent.activeInvocations} active calls`,
                    )}`,
                  })),
              ]}
              ariaLabel={t('公共智能体', 'Shared agent')}
              searchable={agents.length > 6}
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
