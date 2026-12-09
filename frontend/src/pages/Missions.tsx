import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock3,
  GitBranch,
  Play,
  Plus,
  ShieldCheck,
} from 'lucide-react'
import type {
  AcceptanceGateState,
  Mission,
  Project,
  Run,
  Space,
} from '../types'
import { HarnessTag } from '../components/HarnessTag'
import { useLocale } from '../LocaleContext'
import {
  formatTimestamp,
  getAcceptanceGateStateLabel,
  getDependencyStateLabel,
  getMissionStatusLabel,
  getRunStateLabel,
  getStepProgressCounts,
} from '../utils'

interface MissionsProps {
  missions: Mission[]
  projects: Project[]
  space?: Space
  selectedMissionId: string
  runs: Run[]
  onSelectMission: (missionId: string) => void
  onOpenRun: (runId: string) => void
  onNewMission: () => void
  onDispatchRun: () => void
}

const activeRunStates = new Set<Run['state']>([
  'running',
  'paused',
  'waiting',
  'blocked',
  'queued',
])

function localized(locale: 'zh' | 'en', zh: string, en?: string) {
  if (locale === 'en') return en || zh
  return zh || en || ''
}

export function Missions({
  missions,
  projects,
  space,
  selectedMissionId,
  runs,
  onSelectMission,
  onOpenRun,
  onNewMission,
  onDispatchRun,
}: MissionsProps) {
  const { locale, copy, t } = useLocale()
  const selectedMission =
    missions.find((mission) => mission.id === selectedMissionId) ?? missions[0]
  const selectedRuns = selectedMission
    ? runs.filter((run) => run.missionId === selectedMission.id)
    : []
  const selectedProgress = selectedRuns.reduce(
    (aggregate, run) => {
      const progress = getStepProgressCounts(run.steps)
      return {
        done: aggregate.done + progress.done,
        total: aggregate.total + progress.total,
      }
    },
    { done: 0, total: 0 },
  )
  const selectedProjects = selectedMission
    ? selectedMission.projectIds
        .map((projectId) =>
          projects.find((project) => project.id === projectId),
        )
        .filter((project): project is Project => Boolean(project))
    : []

  return (
    <div className="page missions-page">
      <header className="page-header missions-page-header">
        <div>
          <div className="page-kicker">{copy.pages.missions.kicker}</div>
          <h1 className="page-title">{copy.pages.missions.title}</h1>
          <p className="page-subtitle">{copy.pages.missions.subtitle}</p>
          <p className="missions-space-context">
            <GitBranch size={12} aria-hidden="true" />
            {space
              ? t(
                  `当前空间：${space.code} · ${space.name}。任务只在该空间内创建和分发。`,
                  `Current space: ${space.code} · ${space.nameEn || space.name}. Tasks are created and dispatched inside it.`,
                )
              : t(
                  '当前显示未归属空间的历史任务；新建协作请先进入协作空间。',
                  'Showing legacy tasks without a space. Create new work from a collaboration space.',
                )}
          </p>
        </div>
        <div className="missions-header-actions">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <button
            type="button"
            className="button button--secondary button--sm"
            onClick={onDispatchRun}
            disabled={!selectedMission || selectedProjects.length === 0}
          >
            <Play size={15} aria-hidden="true" />
            {t('派发运行', 'Dispatch run')}
          </button>
          <button type="button" className="button button--primary" onClick={onNewMission}>
            <Plus size={16} aria-hidden="true" />
            {space ? t('在空间内新建任务', 'New task in space') : copy.actions.newMission}
          </button>
        </div>
      </header>

      {missions.length === 0 ? (
        <div className="empty-state mission-empty-state">
          <strong>{copy.emptyStates.missions.title}</strong>
          <p>{copy.emptyStates.missions.description}</p>
          <button type="button" className="button button--primary" onClick={onNewMission}>
            <Plus size={15} aria-hidden="true" />
            {copy.actions.newMission}
          </button>
        </div>
      ) : (
        <div className="mission-workbench">
          <aside className="mission-index" aria-label={t('协作任务索引', 'Mission index')}>
            <div className="mission-index-head">
              <div>
                <span className="mono-label">{t('任务索引', 'Mission index')}</span>
                <p>
                  {t(
                    `${missions.length} 项在册 · 后端实时状态`,
                    `${missions.length} records · live backend state`,
                  )}
                </p>
              </div>
              <span className="mission-index-count mono">
                {String(missions.length).padStart(2, '0')}
              </span>
            </div>

            <div className="mission-selector">
              {missions.map((mission) => {
                const missionRuns = runs.filter(
                  (run) => run.missionId === mission.id,
                )
                const activeRuns = missionRuns.filter((run) =>
                  activeRunStates.has(run.state),
                ).length
                const blockedRuns = missionRuns.filter(
                  (run) => run.state === 'blocked',
                ).length
                const progress = missionRuns.reduce(
                  (aggregate, run) => {
                    const runProgress = getStepProgressCounts(run.steps)
                    return {
                      done: aggregate.done + runProgress.done,
                      total: aggregate.total + runProgress.total,
                    }
                  },
                  { done: 0, total: 0 },
                )
                const selected = selectedMission?.id === mission.id
                return (
                  <button
                    key={mission.id}
                    type="button"
                    className={`mission-index-item ${
                      selected ? 'is-selected' : ''
                    }`}
                    aria-pressed={selected}
                    onClick={() => onSelectMission(mission.id)}
                  >
                    <span className="mission-index-rail" aria-hidden="true" />
                    <span className="mission-index-topline">
                      <span className="mono">{mission.code}</span>
                      <span
                        className={`mission-state mission-state--${mission.status}`}
                      >
                        <span className={`dot dot--mission-${mission.status}`} aria-hidden="true" />
                        {getMissionStatusLabel(mission.status, locale)}
                      </span>
                    </span>
                    <span className="mission-index-name">
                      {localized(locale, mission.name, mission.nameEn)}
                    </span>
                    <span className="mission-index-summary">
                      {localized(locale, mission.summary, mission.summaryEn)}
                    </span>
                    <span className="mission-index-meta">
                      <span>
                        <strong>{activeRuns}</strong>/
                        {t(`${missionRuns.length} 运行`, `${missionRuns.length} runs`)}
                      </span>
                      <span>
                        {progress.done}/{progress.total}{' '}
                        {t('步骤', 'steps')}
                      </span>
                      <span
                        className={
                          blockedRuns > 0 || mission.blockedItems > 0
                            ? 'is-blocked'
                            : undefined
                        }
                      >
                        {Math.max(blockedRuns, mission.blockedItems)}
                        {' '}
                        {t('阻断', 'blocked')}
                      </span>
                    </span>
                    <ChevronRight
                      className="mission-index-chevron"
                      size={15}
                      aria-hidden="true"
                    />
                  </button>
                )
              })}
            </div>
          </aside>

          {selectedMission ? (
            <article
              className="mission-dossier"
              aria-labelledby="selected-mission-title"
            >
              <header className="mission-dossier-header">
                <div className="mission-dossier-topline">
                  <span className="mono mission-record-id">
                    {selectedMission.code}
                  </span>
                  <span
                    className={`mission-state mission-state--${selectedMission.status}`}
                  >
                    <span
                      className={`dot dot--mission-${selectedMission.status}`}
                      aria-hidden="true"
                    />
                    {getMissionStatusLabel(selectedMission.status, locale)}
                  </span>
                  <span className="mission-demo-note">{copy.meta.demoTag}</span>
                </div>
                <div className="mission-dossier-title-row">
                  <div>
                    <h2 id="selected-mission-title">
                      {localized(
                        locale,
                        selectedMission.name,
                        selectedMission.nameEn,
                      )}
                    </h2>
                    <p>
                      {localized(
                        locale,
                        selectedMission.summary,
                        selectedMission.summaryEn,
                      )}
                    </p>
                  </div>
                  <div className="mission-progress-orbit" aria-label={t('任务步骤进度', 'Mission step progress')}>
                    <span className="mission-progress-value mono">
                      {selectedProgress.done}
                      <span>/{selectedProgress.total}</span>
                    </span>
                    <span className="mono-label">{t('已验证步骤', 'verified steps')}</span>
                  </div>
                </div>
                <dl className="mission-meta-grid">
                  <div>
                    <dt>{copy.missions.ownerLabel}</dt>
                    <dd>
                      {localized(
                        locale,
                        selectedMission.owner,
                        selectedMission.ownerEn,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{copy.missions.updatedLabel}</dt>
                    <dd className="mono">{formatTimestamp(selectedMission.updated, locale)}</dd>
                  </div>
                  <div>
                    <dt>{copy.missions.activeRunsLabel}</dt>
                    <dd className="mono">
                      {selectedRuns.filter((run) => activeRunStates.has(run.state)).length}
                    </dd>
                  </div>
                  <div>
                    <dt>{copy.missions.blockedItemsLabel}</dt>
                    <dd
                      className={`mono ${
                        selectedMission.blockedItems > 0 ? 'text-danger' : ''
                      }`}
                    >
                      {selectedMission.blockedItems}
                    </dd>
                  </div>
                </dl>
              </header>

              <div className="mission-brief-band">
                <section aria-labelledby="mission-brief-title">
                  <div className="mission-section-label">
                    <span className="mono-label">{t('任务简报', 'Mission brief')}</span>
                    <span className="mission-section-rule" aria-hidden="true" />
                  </div>
                  <h3 id="mission-brief-title" className="sr-only">
                    {copy.missions.briefTitle}
                  </h3>
                  <p className="mission-brief-copy">
                    {localized(
                      locale,
                      selectedMission.brief,
                      selectedMission.briefEn,
                    )}
                  </p>
                </section>

                <aside className="mission-projects" aria-labelledby="mission-projects-title">
                  <div className="mission-section-label">
                    <span className="mono-label" id="mission-projects-title">
                      {copy.missions.projectsTitle}
                    </span>
                    <span className="mono mission-projects-count">
                      {selectedProjects.length}
                    </span>
                  </div>
                  <div className="mission-project-list">
                    {selectedProjects.map((project) => {
                      const projectRuns = selectedRuns.filter(
                        (run) => run.projectId === project.id,
                      )
                      return (
                        <div className="mission-project-row" key={project.id}>
                          <span className="project-code">{project.code}</span>
                          <span className="mission-project-copy">
                            <strong>
                              {localized(locale, project.name, project.nameEn)}
                            </strong>
                            <span className="mono">{project.branch}</span>
                          </span>
                          <span className="mission-project-runs mono">
                            {projectRuns.length}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </aside>
              </div>

              <section className="mission-section" aria-labelledby="mission-dependencies-title">
                <div className="mission-section-head">
                  <div>
                    <div className="mission-section-label">
                      <GitBranch size={14} aria-hidden="true" />
                      <span className="mono-label">
                        {copy.missions.dependenciesTitle}
                      </span>
                    </div>
                    <h3 id="mission-dependencies-title">
                      {t('契约信号沿仓库边界传递', 'Contract signals cross repository boundaries')}
                    </h3>
                  </div>
                  <span className="mission-section-count mono">
                    {String(selectedMission.dependencies.length).padStart(2, '0')}
                  </span>
                </div>

                {selectedMission.dependencies.length === 0 ? (
                  <div className="mission-inline-empty">
                    <span className="mono-label">
                      {t('暂无跨仓依赖', 'No cross-repo dependencies')}
                    </span>
                    <p>
                      {t(
                        '该任务尚未登记共享契约或写锁信号。',
                        'This mission has no shared contracts or writer-lock signals yet.',
                      )}
                    </p>
                  </div>
                ) : (
                  <ol className="mission-dependency-rail">
                    {selectedMission.dependencies.map((dependency) => (
                      <li
                        key={dependency.id}
                        className={`mission-dependency mission-dependency--${dependency.state}`}
                      >
                        <span className="mission-rail-node" aria-hidden="true">
                          <span />
                        </span>
                        <div className="mission-dependency-body">
                          <div className="mission-dependency-topline">
                            <strong>
                              {localized(
                                locale,
                                dependency.label,
                                dependency.labelEn,
                              )}
                            </strong>
                            <span
                              className={`mission-dep-state mission-dep-state--${dependency.state}`}
                            >
                              {getDependencyStateLabel(dependency.state, locale)}
                            </span>
                          </div>
                          <p>
                            {localized(
                              locale,
                              dependency.detail,
                              dependency.detailEn,
                            )}
                          </p>
                          <div
                            className="mission-route"
                            aria-label={`${dependency.from} → ${dependency.to}`}
                          >
                            <span className="project-code">{dependency.from}</span>
                            <span
                              className={`mission-route-line mission-route-line--${dependency.state}`}
                              aria-hidden="true"
                            >
                              <span className="mission-route-rule" />
                              <ArrowRight size={12} />
                            </span>
                            <span className="project-code">{dependency.to}</span>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </section>

              <section className="mission-section" aria-labelledby="mission-gates-title">
                <div className="mission-section-head">
                  <div>
                    <div className="mission-section-label">
                      <ShieldCheck size={14} aria-hidden="true" />
                      <span className="mono-label">{copy.missions.gatesTitle}</span>
                    </div>
                    <h3 id="mission-gates-title">
                      {t('验收门禁决定任务能否关闭', 'Acceptance gates decide mission closure')}
                    </h3>
                  </div>
                  <span className="mission-section-count mono">
                    {
                      selectedMission.gates.filter((gate) => gate.state === 'passed')
                        .length
                    }
                    /{selectedMission.gates.length}
                  </span>
                </div>

                <ol className="mission-gate-rail">
                  {selectedMission.gates.map((gate, index) => (
                    <li
                      key={gate.id}
                      className={`mission-gate mission-gate--${gate.state}`}
                    >
                      <span className="mission-gate-marker" aria-hidden="true">
                        <GateIcon state={gate.state} />
                      </span>
                      <span className="mission-gate-index mono">
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <div className="mission-gate-copy">
                        <strong>
                          {localized(locale, gate.label, gate.labelEn)}
                        </strong>
                        <span>
                          {localized(locale, gate.detail, gate.detailEn)}
                        </span>
                      </div>
                      <span
                        className={`mission-gate-state mission-gate-state--${gate.state}`}
                      >
                        {getAcceptanceGateStateLabel(gate.state, locale)}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>

              <section className="mission-section mission-runs-section" aria-labelledby="mission-runs-title">
                <div className="mission-section-head">
                  <div>
                    <div className="mission-section-label">
                      <ArrowUpRight size={14} aria-hidden="true" />
                      <span className="mono-label">{copy.missions.runsTitle}</span>
                    </div>
                    <h3 id="mission-runs-title">
                      {t('执行实例与证据入口', 'Execution instances and evidence entry points')}
                    </h3>
                  </div>
                  <span className="mission-section-count mono">
                    {String(selectedRuns.length).padStart(2, '0')}
                  </span>
                </div>

                {selectedRuns.length === 0 ? (
                  <div className="mission-inline-empty">
                    <span className="mono-label">
                      {t('尚无关联运行', 'No linked runs yet')}
                    </span>
                    <p>
                      {t(
                        '任务已登记，等待写锁和首批执行节点。',
                        'The mission is registered and waiting for a writer lock and first execution nodes.',
                      )}
                    </p>
                  </div>
                ) : (
                  <div className="mission-run-register">
                    <div className="mission-run-register-head" aria-hidden="true">
                      <span>{t('节点 / 子任务', 'Run / task')}</span>
                      <span>{t('引擎', 'Harness')}</span>
                      <span>{t('状态', 'State')}</span>
                      <span>{t('步骤', 'Steps')}</span>
                      <span />
                    </div>
                    {selectedRuns.map((run) => {
                      const progress = getStepProgressCounts(run.steps)
                      const percent =
                        progress.total > 0
                          ? Math.round((progress.done / progress.total) * 100)
                          : 0
                      return (
                        <button
                          key={run.id}
                          type="button"
                          className="mission-run-row"
                          onClick={() => onOpenRun(run.id)}
                        >
                          <span className="mission-run-task">
                            <span className="mono mission-run-id">{run.id}</span>
                            <strong>{localized(locale, run.task, run.taskEn)}</strong>
                            <span>
                              {run.projectCode} ·{' '}
                              {localized(locale, run.phase, run.phaseEn)}
                            </span>
                          </span>
                          <span className="mission-run-harness">
                            <HarnessTag harness={run.harness} />
                          </span>
                          <span
                            className={`mission-run-state mission-run-state--${run.state}`}
                          >
                            <span className={`dot dot--${run.state}`} aria-hidden="true" />
                            {getRunStateLabel(run.state, locale)}
                          </span>
                          <span className="mission-run-progress">
                            <span className="mission-run-progress-track" aria-hidden="true">
                              <span style={{ width: `${percent}%` }} />
                            </span>
                            <span className="mono">
                              {progress.done}/{progress.total}
                            </span>
                          </span>
                          <ArrowUpRight
                            className="mission-run-open"
                            size={15}
                            aria-hidden="true"
                          />
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            </article>
          ) : null}
        </div>
      )}
    </div>
  )
}

function GateIcon({ state }: { state: AcceptanceGateState }) {
  if (state === 'passed') {
    return <CheckCircle2 size={16} aria-hidden="true" />
  }
  if (state === 'blocked') {
    return <AlertCircle size={16} aria-hidden="true" />
  }
  if (state === 'observing') {
    return <Clock3 size={16} aria-hidden="true" />
  }
  return <Circle size={16} aria-hidden="true" />
}
