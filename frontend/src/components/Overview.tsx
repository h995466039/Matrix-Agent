import { ArrowUpRight, ChevronRight, ShieldAlert } from 'lucide-react'
import { useLocale } from '../LocaleContext'
import { formatTimestamp } from '../utils'
import type {
  Approval,
  Mission,
  Project,
  Route,
  Run,
  RunState,
  TickerEvent,
} from '../types'
import { HarnessTag } from './HarnessTag'
import { Collapsible } from './ui/Collapsible'
import { LivePanel } from './LivePanel'
import { RailMap } from './RailMap'
import { RunsTable } from './RunsTable'
import { MissionStatusPill } from './StatusPill'

interface OverviewProps {
  mission: Mission
  missions: Mission[]
  runs: Run[]
  projects: Project[]
  liveRunId: string
  approvals: Approval[]
  ticker: TickerEvent[]
  onOpenRun: (runId: string) => void
  onNavigate: (route: Route) => void
  onGuide: (runId: string, message: string) => void
  onTogglePause: (runId: string) => void
  onCancel: (runId: string) => void
}

const activeStates = new Set<RunState>([
  'running',
  'paused',
  'waiting',
  'blocked',
  'queued',
])

export function Overview({
  mission,
  missions,
  runs,
  projects,
  liveRunId,
  approvals,
  ticker,
  onOpenRun,
  onNavigate,
  onGuide,
  onTogglePause,
  onCancel,
}: OverviewProps) {
  const { locale, copy, t } = useLocale()
  const missionRuns = runs.filter((run) => run.missionId === mission.id)
  const activeRuns = missionRuns.filter((run) => activeStates.has(run.state))
  const blockedRuns = missionRuns.filter((run) => run.state === 'blocked')
  const liveRun =
    missionRuns.find((run) => run.id === liveRunId) ??
    activeRuns.find((run) => run.state === 'running') ??
    activeRuns[0] ??
    missionRuns[0]
  const missionApprovals = approvals.filter(
    (approval) => approval.missionId === mission.id && approval.state === 'pending',
  )
  const pendingApprovals = approvals.filter((approval) => approval.state === 'pending')
  const activeMissionCount = missions.filter(
    (candidate) => candidate.status === 'live' || candidate.status === 'watching',
  ).length
  const runningNodeCount = runs.filter((run) => run.state === 'running').length
  const writerLockCount = projects.filter((project) => project.writerLock).length
  const harnessCounts = (['DSH', 'OPENCODE', 'PI'] as const)
    .map((harness) => ({
      harness,
      count: missionRuns.filter((run) => run.harness === harness).length,
    }))
    .filter((entry) => entry.count > 0)
  const missionName = locale === 'zh' ? mission.name : mission.nameEn
  const summary = locale === 'zh' ? mission.summary : mission.summaryEn

  const blockedRun = blockedRuns[0]
  const waitingHandoff = [...missionRuns]
    .reverse()
    .find((run) => run.state === 'waiting' && run.handoffArtifactId)
  const liveMissionRun =
    missionRuns.find((run) => run.state === 'running') ??
    missionRuns.find((run) => run.state === 'queued')
  const pendingApproval = pendingApprovals[0]

  const nextAction = blockedRun
    ? {
        tone: 'danger' as const,
        title: t(`${blockedRun.projectCode} 运行受阻`, `${blockedRun.projectCode} run is blocked`),
        detail: blockedRun.blockedReason || t('打开运行节点，查看阻塞原因并恢复。', 'Open the run to inspect the block and recover.'),
        cta: t('处理阻塞', 'Resolve block'),
        click: () => onOpenRun(blockedRun.id),
      }
    : pendingApproval
      ? {
          tone: 'warning' as const,
          title: t(`有 ${pendingApprovals.length} 项审批待处理`, `${pendingApprovals.length} approvals waiting`),
          detail: t('高风险操作正在等待你的裁决。', 'High-risk actions are waiting for your decision.'),
          cta: t('前往待办中心', 'Open action center'),
          click: () => onNavigate('approvals'),
        }
      : waitingHandoff
        ? {
            tone: 'success' as const,
            title: t(`${waitingHandoff.projectCode} 交接包待验收`, `${waitingHandoff.projectCode} handoff awaits acceptance`),
            detail: t('检查交接内容，验收后下游仓库会自动启动。', 'Review the handoff; accepting it releases downstream work.'),
            cta: t('验收交接包', 'Review handoff'),
            click: () => onOpenRun(waitingHandoff.id),
          }
        : liveMissionRun
          ? {
              tone: 'live' as const,
              title: t(`${liveMissionRun.projectCode} 正在执行`, `${liveMissionRun.projectCode} is running`),
              detail: liveMissionRun.task,
              cta: t('查看实时链路', 'Open live run'),
              click: () => onOpenRun(liveMissionRun.id),
            }
          : missionRuns.length === 0
            ? {
                tone: 'idle' as const,
                title: t('还没有派发任何回合', 'No turn dispatched yet'),
                detail: t('从协作房间选择仓库并派发首个回合。', 'Pick a repository in the collaboration room and dispatch the first turn.'),
                cta: t('派发首个回合', 'Dispatch first turn'),
                click: () => onNavigate('collaboration'),
              }
            : {
                tone: 'idle' as const,
                title: t('当前没有待处理动作', 'Nothing waiting right now'),
                detail: t('查看协作房间的消息或重新打开历史运行节点。', 'Review collaboration messages or reopen a past run.'),
                cta: t('进入协作房间', 'Open collaboration'),
                click: () => onNavigate('collaboration'),
              }

  return (
    <div className="overview-page">
      <header className="overview-hero">
        <div className="overview-hero-main">
          <span className="page-kicker">{copy.pages.overview.kicker}</span>
          <div className="overview-title-row">
            <h1>{missionName}</h1>
            <MissionStatusPill status={mission.status} />
            <span className="demo-badge">{copy.meta.demoTag}</span>
          </div>
          <p className="overview-summary">{summary}</p>
          <div className="overview-meta-row">
            <span className="mono" aria-label={t(`任务编号 ${mission.code}`, `Mission code ${mission.code}`)}>
              {mission.code}
            </span>
            <span className="meta-separator" aria-hidden="true">
              /
            </span>
            <span>
              {t(
                `${mission.projectIds.length} 个仓库`,
                `${mission.projectIds.length} ${
                  mission.projectIds.length === 1 ? 'repository' : 'repositories'
                }`,
              )}
            </span>
            <span className="meta-separator" aria-hidden="true">
              /
            </span>
            <span>
              {t(
                `${missionRuns.length} 个运行节点`,
                `${missionRuns.length} ${missionRuns.length === 1 ? 'run' : 'runs'}`,
              )}
            </span>
            <button className="text-button overview-brief-link" onClick={() => onNavigate('missions')}>
              {copy.missions.briefTitle}
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        <aside className="overview-hero-side">
          <div
            className="overview-counts"
            aria-label={t('当前任务状态摘要', 'Current mission status summary')}
          >
            <span>
              <strong>{activeRuns.length}</strong>
              <span>{t('活跃', 'active')}</span>
            </span>
            <span className={blockedRuns.length > 0 ? 'is-danger' : ''}>
              <strong>{blockedRuns.length}</strong>
              <span>{t('阻断', 'blocked')}</span>
            </span>
            <span className={missionApprovals.length > 0 ? 'is-amber' : ''}>
              <strong>{missionApprovals.length}</strong>
              <span>{t('待审批', 'awaiting')}</span>
            </span>
          </div>
          <div
            className="overview-harnesses"
            aria-label={copy.overview.harnessesInMission}
          >
            {harnessCounts.length > 0 ? (
              harnessCounts.map((entry) => (
                <HarnessTag
                  key={entry.harness}
                  harness={entry.harness}
                  count={entry.count}
                />
              ))
            ) : (
              <span className="overview-harness-empty">
                {t('尚无引擎接入', 'No harness attached')}
              </span>
            )}
          </div>
        </aside>
      </header>

      {missionRuns.length === 0 ? (
        <section className="overview-start-guide" aria-label={t('新手引导', 'Getting started')}>
          <span className="mono-label">{t('新手引导', 'Getting started')}</span>
          <h2>{t('三步开始跨仓协作', 'Start cross-repo work in three steps')}</h2>
          <ol>
            <li>
              <span>1</span>
              <div>
                <strong>{t('确认引擎与仓库', 'Check engines and repositories')}</strong>
                <p>{t('在“项目与引擎”确认本机 CLI、模型和仓库路径。', 'Confirm local CLIs, models and repository paths in Projects & engines.')}</p>
              </div>
            </li>
            <li>
              <span>2</span>
              <div>
                <strong>{t('派发上游契约', 'Dispatch the upstream contract')}</strong>
                <p>{t('在协作房间选择上游仓库，写清目标、约束和验收标准。', 'Pick an upstream repository and describe the goal, constraints and acceptance criteria.')}</p>
              </div>
            </li>
            <li>
              <span>3</span>
              <div>
                <strong>{t('验收并释放下游', 'Accept and release downstream')}</strong>
                <p>{t('交接包通过验收后，下游回合会自动启动。', 'Once the handoff is accepted, downstream turns start automatically.')}</p>
              </div>
            </li>
          </ol>
          <div className="overview-start-guide__actions">
            <button
              type="button"
              className="button button--sm button--ghost"
              onClick={() => onNavigate('projects')}
            >
              {t('检查引擎与仓库', 'Check engines and repositories')}
            </button>
            <button
              type="button"
              className="button button--primary button--sm"
              onClick={() => onNavigate('collaboration')}
            >
              {t('进入协作房间', 'Open collaboration')}
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
        </section>
      ) : (
        <section
          className={`overview-next-action overview-next-action--${nextAction.tone}`}
          aria-label={t('下一步', 'Next action')}
        >
          <div className="overview-next-action__copy">
            <span className="mono-label">{t('下一步', 'Next action')}</span>
            <strong>{nextAction.title}</strong>
            <p>{nextAction.detail}</p>
          </div>
          <button
            type="button"
            className="button button--primary button--sm overview-next-action__cta"
            onClick={nextAction.click}
          >
            {nextAction.cta}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </section>
      )}

      <Collapsible
        className="overview-metrics-collapse"
        summary={t('更多指标', 'More metrics')}
      >
        <dl className="overview-metrics" aria-label={t('控制平面关键指标', 'Control-plane metrics')}>
          <div className="overview-metric">
            <dt>{copy.overview.activeMissions}</dt>
            <dd>
              <strong>{String(activeMissionCount).padStart(2, '0')}</strong>
              <span>{t('跨仓队列', 'cross-repo')}</span>
            </dd>
          </div>
          <div className="overview-metric">
            <dt>{copy.overview.runningNodes}</dt>
            <dd>
              <strong>{String(runningNodeCount).padStart(2, '0')}</strong>
              <span>{t('实时执行', 'live execution')}</span>
            </dd>
          </div>
          <div className="overview-metric">
            <dt>{copy.overview.pendingApprovals}</dt>
            <dd>
              <strong className={pendingApprovals.length > 0 ? 'is-amber' : ''}>
                {String(pendingApprovals.length).padStart(2, '0')}
              </strong>
              <span>{t('等待人工裁决', 'operator authority')}</span>
            </dd>
          </div>
          <div className="overview-metric">
            <dt>{copy.overview.writerLocks}</dt>
            <dd>
              <strong className={writerLockCount > 0 ? 'is-coral' : ''}>
                {String(writerLockCount).padStart(2, '0')}
              </strong>
              <span>{t('单写者仓库', 'single-writer repos')}</span>
            </dd>
          </div>
        </dl>
      </Collapsible>

      <div className="overview-dispatch-grid">
        <RailMap
          mission={mission}
          runs={missionRuns}
          projects={projects}
          liveRunId={liveRun?.id ?? ''}
          onOpenRun={onOpenRun}
        />
        {liveRun ? (
          <LivePanel
            run={liveRun}
            onOpenRun={onOpenRun}
            onGuide={onGuide}
            onTogglePause={onTogglePause}
            onCancel={onCancel}
          />
        ) : (
          <section className="overview-live-empty" aria-labelledby="overview-live-empty-title">
            <span className="mono-label">{copy.overview.livePanelTitle}</span>
            <h2 id="overview-live-empty-title">{copy.overview.pendingStart}</h2>
            <p>
              {t(
                '该任务尚无运行节点。仓库轨道已就位，等待首个执行任务启动。',
                'This mission has no runs yet. Repository rails are ready for the first dispatch.',
              )}
            </p>
            <button className="button button--secondary button--sm" onClick={() => onNavigate('missions')}>
              {copy.missions.briefTitle}
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </section>
        )}
      </div>

      <Collapsible
        className="overview-secondary-collapse"
        summary={t('证据、审批与实时播报', 'Evidence, approvals & live ticker')}
        meta={t(
          `${missionRuns.length} 个节点 · ${missionApprovals.length} 项待审批`,
          `${missionRuns.length} runs · ${missionApprovals.length} pending`,
        )}
      >
        <div className="overview-lower-grid">
          <section className="overview-runs-section" aria-labelledby="overview-linked-runs-title">
            <div className="overview-section-head">
              <div>
                <span className="mono-label">{t('执行证据', 'Execution evidence')}</span>
                <h2 id="overview-linked-runs-title">{copy.missions.runsTitle}</h2>
                <p>{copy.overview.evidenceFirstNote}</p>
              </div>
              <button className="text-button" onClick={() => onNavigate('runs')}>
                {copy.actions.viewRuns}
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
            <RunsTable
              runs={missionRuns}
              onOpenRun={onOpenRun}
              emptyMessage={copy.emptyStates.runs.title}
            />
          </section>

          <ApprovalRail
            approvals={missionApprovals}
            onOpenRun={onOpenRun}
            onOpenApprovals={() => onNavigate('approvals')}
          />
        </div>

        <ActivityTicker events={ticker} onOpenRun={onOpenRun} />
      </Collapsible>
    </div>
  )
}

function ApprovalRail({
  approvals,
  onOpenRun,
  onOpenApprovals,
}: {
  approvals: Approval[]
  onOpenRun: (runId: string) => void
  onOpenApprovals: () => void
}) {
  const { locale, copy, t } = useLocale()

  return (
    <section className="overview-approval-rail" aria-labelledby="overview-awaiting-title">
      <div className="overview-approval-head">
        <span className="overview-approval-icon" aria-hidden="true">
          <ShieldAlert size={17} />
        </span>
        <div>
          <span className="mono-label">{t('需要你裁决', 'Awaiting you')}</span>
          <h2 id="overview-awaiting-title">
            {approvals.length > 0
              ? t(`${approvals.length} 项待审批`, `${approvals.length} pending`)
              : copy.emptyStates.approvals.title}
          </h2>
        </div>
      </div>

      <div className="overview-approval-list">
        {approvals.slice(0, 3).map((approval) => (
          <button
            key={approval.id}
            className="overview-approval-item"
            onClick={() => onOpenRun(approval.runId)}
          >
            <span className={`risk-mark risk-mark--${approval.risk}`}>
              {copy.risks[approval.risk]}
            </span>
            <span className="overview-approval-copy">
              <strong>{locale === 'zh' ? approval.title : approval.titleEn}</strong>
              <span>
                {approval.projectCode} · {approval.requestedBy} ·{' '}
                {formatTimestamp(approval.requestedAt, locale)}
              </span>
            </span>
            <ArrowUpRight size={14} aria-hidden="true" />
          </button>
        ))}
        {approvals.length === 0 ? (
          <div className="overview-approval-empty">
            <strong>{copy.emptyStates.approvals.title}</strong>
            <span>{copy.emptyStates.approvals.description}</span>
          </div>
        ) : null}
      </div>

      <button className="button button--secondary button--sm overview-approval-action" onClick={onOpenApprovals}>
        {t('进入审批队列', 'Open approval queue')}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </section>
  )
}

function ActivityTicker({
  events,
  onOpenRun,
}: {
  events: TickerEvent[]
  onOpenRun: (runId: string) => void
}) {
  const { locale, copy, t } = useLocale()

  return (
    <section className="overview-ticker" aria-labelledby="overview-ticker-title">
      <div className="overview-ticker-head">
        <span className="live-chip">
          <span className="live-dot" aria-hidden="true" />
          {t('实时播报', 'Live ticker')}
        </span>
        <h2 id="overview-ticker-title">{copy.overview.tickerTitle}</h2>
        <span className="overview-ticker-note">
          {t('后端事件流', 'Backend event stream')}
        </span>
      </div>
      <div className="overview-ticker-viewport" tabIndex={0}>
        {events.map((event) => {
          const content = (
            <>
              <time className="mono">{formatTimestamp(event.time, locale)}</time>
              <span className="project-code">{event.code}</span>
              <span>{locale === 'zh' ? event.text : event.textEn}</span>
              {event.runId ? <ArrowUpRight size={13} aria-hidden="true" /> : null}
            </>
          )

          return event.runId ? (
            <button
              type="button"
              className="overview-ticker-event is-actionable"
              key={`${event.time}-${event.code}-${event.runId ?? 'global'}`}
              onClick={() => onOpenRun(event.runId!)}
              aria-label={t(
                `${event.text}。打开 ${event.runId}`,
                `${event.textEn}. Open ${event.runId}`,
              )}
            >
              {content}
            </button>
          ) : (
            <div
              className="overview-ticker-event"
              key={`${event.time}-${event.code}-global`}
            >
              {content}
            </div>
          )
        })}
      </div>
    </section>
  )
}
