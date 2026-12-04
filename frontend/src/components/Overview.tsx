import { ArrowUpRight, ChevronRight, ShieldAlert } from 'lucide-react'
import { useLocale } from '../LocaleContext'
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
                {approval.projectCode} · {approval.requestedBy} · {approval.requestedAt}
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
              <time className="mono">{event.time}</time>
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
