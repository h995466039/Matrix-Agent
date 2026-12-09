import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Inbox,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Plus,
  Radio,
  ShieldAlert,
  Sparkles,
  Timer,
  Users,
} from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { useLocale } from '../LocaleContext'
import type {
  AgentAccent,
  Approval,
  CustomAgent,
  Mission,
  Project,
  Route,
  Run,
  RunState,
  TickerEvent,
} from '../types'
import { useCountUp } from '../useCountUp'
import { formatElapsed, formatTimestamp, getStepProgressCounts } from '../utils'
import { AgentBadge, agentPortrait } from './AgentBadge'
import { HarnessTag } from './HarnessTag'
import { MissionStatusPill, StatusPill } from './StatusPill'
import { RepoRelationGraph } from './RepoRelationGraph'

interface CommandCenterProps {
  mission?: Mission
  runs: Run[]
  projects: Project[]
  approvals: Approval[]
  inboxCount: number
  ticker: TickerEvent[]
  agents: CustomAgent[]
  theater: boolean
  onToggleTheater: () => void
  onNavigate: (route: Route) => void
  onOpenRun: (runId: string) => void
  onNewMission: () => void
  onDispatch: (agentId?: string) => void
}

const ACTIVE_STATES = new Set<RunState>(['running', 'queued'])
const REVIEW_STATES = new Set<RunState>(['waiting', 'paused'])
const ATTENTION_STATES = new Set<RunState>(['blocked', 'failed'])

const HARNESS_ACCENT: Record<Run['harness'], AgentAccent> = {
  PI: 'amber',
  DSH: 'mint',
  OPENCODE: 'sky',
}

function runAgentName(run: Run, locale: 'zh' | 'en') {
  if (run.agentName) return run.agentName
  return locale === 'zh' ? `${run.harness} 执行器` : `${run.harness} runner`
}

function sparkHeights(seed: number, value: number) {
  return Array.from({ length: 11 }, (_, index) => {
    const wave = Math.sin((index + 1) * 1.35 + seed * 1.7) * 0.5 + 0.5
    const lift = Math.min(0.42, value * 0.07)
    return Math.round(16 + wave * 46 + lift * 100)
  })
}

function MetricValue({ value }: { value: number }) {
  const display = useCountUp(value)
  return <strong className="command-kpi__value">{display}</strong>
}

function CommandKpi({
  icon,
  label,
  value,
  hint,
  tone,
  index,
}: {
  icon: ReactNode
  label: string
  value: number
  hint: string
  tone?: 'live' | 'danger'
  index: number
}) {
  return (
    <div
      className={`command-kpi${tone ? ` command-kpi--${tone}` : ''}`}
      style={{ '--i': index } as CSSProperties}
    >
      <span className="command-kpi__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="command-kpi__label">{label}</span>
      <MetricValue value={value} />
      <span className="command-kpi__hint">{hint}</span>
      <span className="command-kpi__spark" aria-hidden="true">
        {sparkHeights(index, value).map((height, bar) => (
          <i
            key={bar}
            style={{ '--h': `${height}%`, '--bar': bar } as CSSProperties}
          />
        ))}
      </span>
    </div>
  )
}

export function CommandCenter({
  mission,
  runs,
  projects,
  approvals,
  inboxCount,
  ticker,
  agents,
  theater,
  onToggleTheater,
  onNavigate,
  onOpenRun,
  onNewMission,
  onDispatch,
}: CommandCenterProps) {
  const { locale, t } = useLocale()
  const missionRuns = mission ? runs.filter((run) => run.missionId === mission.id) : runs
  const running = missionRuns.filter((run) => run.state === 'running')
  const queued = missionRuns.filter((run) => run.state === 'queued')
  const review = missionRuns.filter((run) => REVIEW_STATES.has(run.state))
  const attention = missionRuns.filter((run) => ATTENTION_STATES.has(run.state))
  const activeAgentIds = new Set(
    missionRuns
      .filter((run) => ACTIVE_STATES.has(run.state) || REVIEW_STATES.has(run.state))
      .map((run) => run.agentId)
      .filter((value): value is string => Boolean(value)),
  )
  const idleAgents = agents.filter(
    (agent) => agent.enabled && !activeAgentIds.has(agent.id),
  )
  const pendingApprovals = approvals.filter((approval) => approval.state === 'pending')
  const blockedRun = attention[0]
  const liveRun =
    running[0] ??
    queued[0] ??
    missionRuns.find((run) => REVIEW_STATES.has(run.state))
  const missionName = mission
    ? locale === 'zh'
      ? mission.name
      : mission.nameEn || mission.name
    : t('全局指挥台', 'Global command center')
  const missionProjects = mission
    ? mission.projectIds
        .map((id) => projects.find((project) => project.id === id))
        .filter((project): project is Project => Boolean(project))
    : projects
  const enabledAgents = agents.filter((agent) => agent.enabled)
  const missionCrew = Array.from(
    new Set(
      missionRuns
        .map((run) => run.agentId)
        .filter((agentId): agentId is string => Boolean(agentId)),
    ),
  )
    .map((agentId) => agents.find((agent) => agent.id === agentId))
    .filter((agent): agent is CustomAgent => Boolean(agent))
  const crew = (missionCrew.length > 0 ? missionCrew : enabledAgents).slice(0, 4)
  const deliveredRuns = missionRuns.filter(
    (run) => run.state === 'passed' || run.state === 'completed',
  ).length
  const deliveryPercent =
    missionRuns.length > 0 ? Math.round((deliveredRuns / missionRuns.length) * 100) : 0
  const dialPercent = useCountUp(deliveryPercent, 1200)
  const recentTicker = [...ticker].slice(-8).reverse()

  const focus = blockedRun
    ? {
        tone: 'danger',
        icon: ShieldAlert,
        title: t(
          `${blockedRun.projectCode} 运行受阻，等待人工处置`,
          `${blockedRun.projectCode} is blocked and needs a human`,
        ),
        detail:
          blockedRun.blockedReason ||
          t('打开运行详情查看阻塞原因。', 'Open the run to inspect the blocker.'),
        action: t('处理阻塞', 'Resolve blocker'),
        runId: blockedRun.id,
        route: undefined as Route | undefined,
      }
    : pendingApprovals.length > 0
      ? {
          tone: 'warning',
          icon: AlertTriangle,
          title: t(
            `${pendingApprovals.length} 项审批等待裁决`,
            `${pendingApprovals.length} approvals waiting`,
          ),
          detail: t(
            '高风险操作已暂停，等待你批准或驳回。',
            'High-risk actions are paused until you approve or reject them.',
          ),
          action: t('前往审批', 'Open approvals'),
          runId: undefined as string | undefined,
          route: 'approvals' as Route | undefined,
        }
      : review.length > 0
        ? {
            tone: 'success',
            icon: CheckCircle2,
            title: t(
              `${review.length} 个回合等待验收`,
              `${review.length} turns await acceptance`,
            ),
            detail: t(
              '检查测试证据与交接包，验收后释放下游依赖。',
              'Review test evidence and handoffs to release downstream dependencies.',
            ),
            action: t('打开运行节点', 'Open runs'),
            runId: undefined as string | undefined,
            route: 'runs' as Route | undefined,
          }
        : {
            tone: 'live',
            icon: Radio,
            title: mission
              ? t('任务链路运行正常', 'Mission chain is healthy')
              : t('控制平面已就绪', 'Control plane is ready'),
            detail: mission
              ? t(
                  `${missionProjects.length} 个仓库在线协作，${enabledAgents.length} 个 Agent 可调度。`,
                  `${missionProjects.length} repositories collaborating, ${enabledAgents.length} agents ready to dispatch.`,
                )
              : t('创建协作任务后开始编排。', 'Create a mission to begin orchestrating.'),
            action: mission ? t('派发运行', 'Dispatch run') : t('新建任务', 'New mission'),
            runId: undefined as string | undefined,
            route: undefined as Route | undefined,
          }

  const handleFocus = () => {
    if (focus.runId) onOpenRun(focus.runId)
    else if (focus.route) onNavigate(focus.route)
    else if (mission) onDispatch()
    else onNewMission()
  }
  const FocusIcon = focus.icon

  return (
    <div className={`page command-center ${theater ? 'command-center--theater' : ''}`}>
      <header className="command-hero">
        <div className="command-hero__scene" aria-hidden="true" />
        <div className="command-hero__copy">
          <span className="mono-label command-kicker">
            <Sparkles size={13} aria-hidden="true" />
            {t('多智能体指挥台', 'Multi-agent command center')}
          </span>
          <h1>{missionName}</h1>
          <div className="command-hero__meta">
            {mission ? <MissionStatusPill status={mission.status} /> : null}
            {mission ? <span className="chip mono">{mission.code}</span> : null}
            <span className="chip">
              {t(
                `${missionProjects.length} 个仓库`,
                `${missionProjects.length} ${missionProjects.length === 1 ? 'repo' : 'repos'}`,
              )}
            </span>
            <span className="chip">
              {t(
                `${enabledAgents.length} 个 Agent 在线`,
                `${enabledAgents.length} agents online`,
              )}
            </span>
          </div>
        </div>
        <div className="command-hero__deck">
          <div
            className="command-dial"
            role="img"
            aria-label={t(`运行交付率 ${deliveryPercent}%`, `Run delivery ${deliveryPercent}%`)}
          >
            <span className="command-dial__orbit" aria-hidden="true" />
            <svg viewBox="0 0 120 120" className="command-dial__svg" aria-hidden="true">
              <circle className="command-dial__track" cx="60" cy="60" r="52" />
              <circle
                className="command-dial__value"
                cx="60"
                cy="60"
                r="52"
                pathLength={100}
                strokeDasharray="100"
                strokeDashoffset={100 - dialPercent}
              />
            </svg>
            <span className="command-dial__core">
              <strong>{dialPercent}%</strong>
              <span>{t('交付率', 'delivery')}</span>
            </span>
          </div>
          <div className="command-hero__deck-body">
            {crew.length > 0 ? (
              <div className="command-crew" aria-label={t('任务编队', 'Mission crew')}>
                <div className="command-crew__stack" aria-hidden="true">
                  {crew.map((agent, index) => (
                    <span
                      key={agent.id}
                      className="command-crew__avatar"
                      style={{ '--i': index } as CSSProperties}
                    >
                      <AgentBadge
                        name={locale === 'zh' ? agent.name : agent.nameEn || agent.name}
                        agentId={agent.id}
                        icon={agent.icon}
                        accent={agent.accent}
                        size="lg"
                        showCopy={false}
                      />
                    </span>
                  ))}
                </div>
                <div className="command-crew__copy">
                  <span className="mono-label">{t('任务编队', 'Mission crew')}</span>
                  <strong>
                    {t(`${crew.length} 个 Agent 已编队`, `${crew.length} agents deployed`)}
                  </strong>
                  <span className="command-crew__runs">
                    {t(
                      `${missionRuns.length} 次运行 · ${deliveredRuns} 次已交付`,
                      `${missionRuns.length} runs · ${deliveredRuns} delivered`,
                    )}
                  </span>
                  <span className="command-crew__meter" aria-hidden="true">
                    <span style={{ width: `${deliveryPercent}%` }} />
                  </span>
                </div>
              </div>
            ) : null}
            <div className="command-hero__actions">
              <button
                type="button"
                className="button button--ghost"
                onClick={onToggleTheater}
                aria-pressed={theater}
                title={t('切换大屏模式（Shift+F）', 'Toggle theater mode (Shift+F)')}
              >
                {theater ? (
                  <Minimize2 size={15} aria-hidden="true" />
                ) : (
                  <Maximize2 size={15} aria-hidden="true" />
                )}
                <span>{theater ? t('退出大屏', 'Exit theater') : t('大屏模式', 'Theater')}</span>
              </button>
              <button type="button" className="button button--ghost" onClick={onNewMission}>
                <Plus size={15} aria-hidden="true" />
                <span>{t('新建任务', 'New mission')}</span>
              </button>
              <button
                type="button"
                className="button button--primary"
                onClick={() => onDispatch()}
                disabled={!mission}
              >
                <ArrowUpRight size={15} aria-hidden="true" />
                <span>{t('派发运行', 'Dispatch run')}</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <button
        type="button"
        className={`command-focus command-focus--${focus.tone}`}
        onClick={handleFocus}
      >
        <span className="command-focus__icon" aria-hidden="true">
          <FocusIcon size={18} />
        </span>
        <span className="command-focus__copy">
          <strong>{focus.title}</strong>
          <span>{focus.detail}</span>
        </span>
        <span className="command-focus__cta">
          {focus.action}
          <ArrowRight size={14} aria-hidden="true" />
        </span>
      </button>

      <section className="command-kpis" aria-label={t('指挥台指标', 'Command metrics')}>
        <CommandKpi
          tone="live"
          index={0}
          icon={<Activity size={16} />}
          label={t('执行中', 'Running')}
          value={running.length}
          hint={t(`另有 ${queued.length} 个排队`, `${queued.length} queued`)}
        />
        <CommandKpi
          index={1}
          icon={<Timer size={16} />}
          label={t('待验收', 'Review')}
          value={review.length}
          hint={t('等待证据检查', 'Evidence checks')}
        />
        <CommandKpi
          tone="danger"
          index={2}
          icon={<ShieldAlert size={16} />}
          label={t('需介入', 'Attention')}
          value={attention.length}
          hint={t(`${pendingApprovals.length} 项审批`, `${pendingApprovals.length} approvals`)}
        />
        <CommandKpi
          index={3}
          icon={<Users size={16} />}
          label={t('在线 Agent', 'Agents online')}
          value={enabledAgents.length}
          hint={t(`${idleAgents.length} 个待命`, `${idleAgents.length} idle`)}
        />
        <CommandKpi
          index={4}
          icon={<Inbox size={16} />}
          label={t('待确认', 'Inbox')}
          value={inboxCount}
          hint={t('人工裁决队列', 'Human decisions')}
        />
      </section>

      <div className="command-grid">
        <section className="panel command-kanban" aria-label={t('多 Agent 看板', 'Agent kanban')}>
          <div className="panel-heading command-panel-heading">
            <div>
              <span className="mono-label">{t('多 Agent 看板', 'Agent kanban')}</span>
              <h2>{t('按状态分流的执行队列', 'Execution queues by state')}</h2>
            </div>
            <button
              type="button"
              className="text-button"
              onClick={() => onNavigate('agents')}
            >
              <LayoutGrid size={14} aria-hidden="true" />
              <span>{t('管理档案', 'Manage profiles')}</span>
            </button>
          </div>

          <div className="command-columns">
            <div className="command-column command-column--idle">
              <header className="command-column__head">
                <span className="command-column__dot command-column__dot--idle" aria-hidden="true" />
                <strong>{t('待命', 'Idle')}</strong>
                <span className="chip">{idleAgents.length}</span>
              </header>
              <div className="command-column__body">
                {idleAgents.length === 0 ? (
                  <p className="command-column__empty">
                    {t('所有 Agent 都在执行任务。', 'Every agent is busy.')}
                  </p>
                ) : (
                  idleAgents.map((agent, index) => {
                    const name = locale === 'zh' ? agent.name : agent.nameEn || agent.name
                    const role = locale === 'zh' ? agent.role : agent.roleEn || agent.role
                    const portrait = agentPortrait(agent.id)
                    return (
                      <article
                        key={agent.id}
                        className={`command-agent-card agent-accent--${agent.accent}`}
                        style={{ '--i': index } as CSSProperties}
                      >
                        {portrait ? (
                          <span
                            className="command-agent-card__ghost"
                            style={{ backgroundImage: `url('${portrait}')` }}
                            aria-hidden="true"
                          />
                        ) : null}
                        <AgentBadge
                          name={name}
                          agentId={agent.id}
                          role={role}
                          icon={agent.icon}
                          accent={agent.accent}
                          size="sm"
                        />
                        <p>
                          {locale === 'zh'
                            ? agent.description
                            : agent.descriptionEn || agent.description}
                        </p>
                        <footer>
                          <span className="mono">{agent.harness}</span>
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => onDispatch(agent.id)}
                          >
                            {t('派发', 'Dispatch')}
                            <ArrowRight size={13} aria-hidden="true" />
                          </button>
                        </footer>
                      </article>
                    )
                  })
                )}
              </div>
            </div>

            <div className="command-column command-column--live">
              <header className="command-column__head">
                <span className="command-column__dot command-column__dot--live" aria-hidden="true" />
                <strong>{t('执行中', 'Running')}</strong>
                <span className="chip">{running.length + queued.length}</span>
              </header>
              <div className="command-column__body">
                {running.length + queued.length === 0 ? (
                  <p className="command-column__empty">
                    {t('暂无运行中的回合。', 'No active turns.')}
                  </p>
                ) : (
                  [...running, ...queued].map((run, index) => (
                    <RunCard
                      key={run.id}
                      run={run}
                      index={index}
                      locale={locale}
                      onOpenRun={onOpenRun}
                      agents={agents}
                    />
                  ))
                )}
              </div>
            </div>

            <div className="command-column command-column--review">
              <header className="command-column__head">
                <span className="command-column__dot command-column__dot--review" aria-hidden="true" />
                <strong>{t('待验收', 'Review')}</strong>
                <span className="chip">{review.length}</span>
              </header>
              <div className="command-column__body">
                {review.length === 0 ? (
                  <p className="command-column__empty">
                    {t('没有等待验收的回合。', 'Nothing awaiting acceptance.')}
                  </p>
                ) : (
                  review.map((run, index) => (
                    <RunCard
                      key={run.id}
                      run={run}
                      index={index}
                      locale={locale}
                      onOpenRun={onOpenRun}
                      agents={agents}
                    />
                  ))
                )}
              </div>
            </div>

            <div className="command-column command-column--danger">
              <header className="command-column__head">
                <span className="command-column__dot command-column__dot--danger" aria-hidden="true" />
                <strong>{t('需介入', 'Attention')}</strong>
                <span className="chip">{attention.length}</span>
              </header>
              <div className="command-column__body">
                {attention.length === 0 ? (
                  <p className="command-column__empty">
                    {t('没有受阻或失败的运行。', 'No blocked or failed runs.')}
                  </p>
                ) : (
                  attention.map((run, index) => (
                    <RunCard
                      key={run.id}
                      run={run}
                      index={index}
                      locale={locale}
                      onOpenRun={onOpenRun}
                      agents={agents}
                    />
                  ))
                )}
              </div>
            </div>
          </div>
        </section>

        <aside className="command-side">
          <section className="panel command-live" aria-label={t('实时态势', 'Live telemetry')}>
            <div className="panel-heading command-panel-heading">
              <div>
                <span className="mono-label">{t('实时态势', 'Live telemetry')}</span>
                <h2>{t('控制平面事件流', 'Control-plane stream')}</h2>
              </div>
              <span className="live-chip">
                <span className="live-dot" aria-hidden="true" />
                {t('实时', 'live')}
              </span>
            </div>
            {liveRun ? (
              <button
                type="button"
                className="command-live__focus"
                onClick={() => onOpenRun(liveRun.id)}
              >
                <span className="command-live__pulse" aria-hidden="true" />
                <span className="command-live__focus-copy">
                  <span className="mono-label">{liveRun.projectCode}</span>
                  <strong>{locale === 'zh' ? liveRun.task : liveRun.taskEn || liveRun.task}</strong>
                  <span>{locale === 'zh' ? liveRun.currentActivity : liveRun.currentActivityEn}</span>
                </span>
                <span className="command-live__wave" aria-hidden="true">
                  {[0, 1, 2, 3, 4].map((bar) => (
                    <i key={bar} style={{ '--bar': bar } as CSSProperties} />
                  ))}
                </span>
                <StatusPill state={liveRun.state} compact />
              </button>
            ) : null}
            <ul className="command-feed">
              {recentTicker.length === 0 ? (
                <li className="command-feed__empty">
                  {t('等待控制平面事件…', 'Waiting for control-plane events…')}
                </li>
              ) : (
                recentTicker.map((event, index) => (
                  <li key={`${event.code}-${event.time}-${index}`} style={{ '--i': index } as CSSProperties}>
                    <button
                      type="button"
                      className="command-feed__row"
                      onClick={() => (event.runId ? onOpenRun(event.runId) : undefined)}
                      disabled={!event.runId}
                    >
                      <time className="mono">{formatTimestamp(event.time, locale)}</time>
                      <span className="command-feed__code mono">{event.code}</span>
                      <span className="command-feed__text">
                        {locale === 'zh' ? event.text : event.textEn || event.text}
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </section>

          <section className="panel command-roster" aria-label={t('Agent 快速调度', 'Agent quick dispatch')}>
            <div className="panel-heading command-panel-heading">
              <div>
                <span className="mono-label">{t('快速调度', 'Quick dispatch')}</span>
                <h2>{t('Agent 名册', 'Agent roster')}</h2>
              </div>
              <button type="button" className="text-button" onClick={() => onNavigate('agents')}>
                <span>{t('全部', 'All')}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="command-roster__list">
              {enabledAgents.slice(0, 6).map((agent, index) => {
                const name = locale === 'zh' ? agent.name : agent.nameEn || agent.name
                const role = locale === 'zh' ? agent.role : agent.roleEn || agent.role
                return (
                  <div
                    key={agent.id}
                    className="command-roster__row"
                    style={{ '--i': index } as CSSProperties}
                  >
                    <AgentBadge
                      name={name}
                      agentId={agent.id}
                      role={role}
                      icon={agent.icon}
                      accent={agent.accent}
                      size="sm"
                    />
                    <span className="command-roster__meta mono">{agent.harness}</span>
                    <button
                      type="button"
                      className="icon-button command-roster__dispatch"
                      aria-label={t(`用 ${name} 派发运行`, `Dispatch with ${name}`)}
                      onClick={() => onDispatch(agent.id)}
                    >
                      <ArrowUpRight size={15} aria-hidden="true" />
                    </button>
                  </div>
                )
              })}
              {enabledAgents.length === 0 ? (
                <p className="command-column__empty">
                  {t('还没有启用的 Agent。', 'No enabled agents yet.')}
                </p>
              ) : null}
            </div>
          </section>
        </aside>

        <section className="panel command-topology" aria-label={t('跨仓拓扑', 'Cross-repo topology')}>
          <div className="panel-heading command-panel-heading">
            <div>
              <span className="mono-label">{t('跨仓拓扑', 'Cross-repo topology')}</span>
              <h2>{t('仓库层级、上下级与依赖关系', 'Hierarchy, authority and dependencies')}</h2>
            </div>
            {mission ? (
              <button
                type="button"
                className="text-button"
                onClick={() => onNavigate('collaboration')}
              >
                <span>{t('协作房间', 'Collab room')}</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {mission ? (
            <RepoRelationGraph
              mission={mission}
              projects={projects}
              threads={mission.threads ?? []}
              runs={runs}
              agents={agents}
              onOpenRun={onOpenRun}
              compact
              showHeader={false}
            />
          ) : (
            <p className="command-column__empty">
              {t('创建协作任务后显示跨仓拓扑。', 'Create a mission to see cross-repo topology.')}
            </p>
          )}
        </section>

        <section className="panel command-todos" aria-label={t('人工待办', 'Human action queue')}>
          <div className="panel-heading command-panel-heading">
            <div>
              <span className="mono-label">{t('人工待办', 'Human action queue')}</span>
              <h2>{t('审批、收件箱与阻塞', 'Approvals, inbox, and blockers')}</h2>
            </div>
            <span className="chip">{pendingApprovals.length + inboxCount + attention.length}</span>
          </div>
          <div className="command-todos__list">
            {pendingApprovals.slice(0, 3).map((approval) => (
              <button
                key={approval.id}
                type="button"
                className="command-todo"
                onClick={() => onNavigate('approvals')}
              >
                <span className={`command-todo__risk is-${approval.risk}`}>
                  {t(
                    { low: '低', medium: '中', high: '高' }[approval.risk],
                    approval.risk,
                  )}
                </span>
                <span className="command-todo__copy">
                  <strong>{locale === 'zh' ? approval.title : approval.titleEn || approval.title}</strong>
                  <span className="mono">{approval.id} · {approval.projectCode}</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ))}
            {inboxCount > 0 ? (
              <button
                type="button"
                className="command-todo command-todo--inbox"
                onClick={() => onNavigate('inbox')}
              >
                <span className="command-todo__risk is-inbox">{inboxCount}</span>
                <span className="command-todo__copy">
                  <strong>{t('待确认收件箱', 'Decision inbox')}</strong>
                  <span>{t('跨仓升级与轮次预算请求', 'Escalations and turn-budget requests')}</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : null}
            {attention.slice(0, 2).map((run) => (
              <button
                key={run.id}
                type="button"
                className="command-todo command-todo--danger"
                onClick={() => onOpenRun(run.id)}
              >
                <span className="command-todo__risk is-high">!</span>
                <span className="command-todo__copy">
                  <strong>{locale === 'zh' ? run.task : run.taskEn || run.task}</strong>
                  <span className="mono">{run.projectCode} · {run.id}</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ))}
            {pendingApprovals.length + inboxCount + attention.length === 0 ? (
              <p className="command-column__empty">
                {t('当前没有人工待办。', 'No human actions queued.')}
              </p>
            ) : null}
          </div>
          <footer className="command-todos__actions">
            <button type="button" className="button button--ghost button--sm" onClick={() => onNavigate('approvals')}>
              {t('审批中心', 'Approvals')}
            </button>
            <button type="button" className="button button--ghost button--sm" onClick={() => onNavigate('inbox')}>
              {t('收件箱', 'Inbox')}
            </button>
            <button type="button" className="button button--ghost button--sm" onClick={() => onNavigate('runs')}>
              {t('全部运行', 'All runs')}
            </button>
          </footer>
        </section>
      </div>
    </div>
  )
}

function RunCard({
  run,
  index,
  locale,
  onOpenRun,
  agents,
}: {
  run: Run
  index: number
  locale: 'zh' | 'en'
  onOpenRun: (runId: string) => void
  agents: CustomAgent[]
}) {
  const progress = getStepProgressCounts(run.steps)
  const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0
  const profile = run.agentId
    ? agents.find((agent) => agent.id === run.agentId)
    : undefined
  const accent = profile?.accent ?? run.agentAccent ?? HARNESS_ACCENT[run.harness]
  const portrait = agentPortrait(profile?.id ?? run.agentId ?? undefined)
  const agentName = profile
    ? locale === 'zh'
      ? profile.name
      : profile.nameEn || profile.name
    : runAgentName(run, locale)
  return (
    <button
      type="button"
      className={`command-run-card agent-accent--${accent}`}
      style={{ '--i': index } as CSSProperties}
      onClick={() => onOpenRun(run.id)}
    >
      {portrait ? (
        <span
          className="command-run-card__ghost"
          style={{ backgroundImage: `url('${portrait}')` }}
          aria-hidden="true"
        />
      ) : null}
      <span className="command-run-card__top">
        <AgentBadge
          name={agentName}
          agentId={profile?.id ?? run.agentId ?? undefined}
          icon={profile?.icon ?? run.agentIcon ?? 'cpu'}
          accent={accent}
          role={run.projectCode}
          size="sm"
        />
        <StatusPill state={run.state} compact />
      </span>
      <strong className="command-run-card__task">
        {locale === 'zh' ? run.task : run.taskEn || run.task}
      </strong>
      <span className="command-run-card__activity">
        {locale === 'zh' ? run.currentActivity : run.currentActivityEn}
      </span>
      <span className="command-run-card__progress" aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </span>
      <span className="command-run-card__meta">
        <HarnessTag harness={run.harness} />
        <span className="mono">{formatElapsed(run.elapsedSeconds)}</span>
        <span className="mono">{run.id}</span>
      </span>
    </button>
  )
}
