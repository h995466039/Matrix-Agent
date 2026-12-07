import {
  ChevronDown,
  ChevronUp,
  ChevronsUpDown,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Harness, Run, RunState } from '../types'
import { useLocale } from '../LocaleContext'
import { getStepProgressCounts } from '../utils'
import { RunsTable } from '../components/RunsTable'
import { Picker } from '../components/ui/Picker'

interface RunsProps {
  runs: Run[]
  onOpenRun: (runId: string) => void
}

type SortKey = 'state' | 'project' | 'task' | 'progress' | 'elapsed'
type SortDirection = 'asc' | 'desc'

const stateOrder: Record<RunState, number> = {
  running: 0,
  blocked: 1,
  waiting: 2,
  paused: 3,
  queued: 4,
  failed: 5,
  passed: 6,
  completed: 7,
  canceled: 7,
}

const runStates: RunState[] = [
  'running',
  'blocked',
  'waiting',
  'paused',
  'queued',
  'failed',
  'passed',
  'completed',
  'canceled',
]

const harnesses: Harness[] = ['DSH', 'OPENCODE', 'PI']

export function Runs({ runs, onOpenRun }: RunsProps) {
  const { locale, copy, t } = useLocale()
  const [query, setQuery] = useState('')
  const [harness, setHarness] = useState<Harness | 'all'>('all')
  const [state, setState] = useState<RunState | 'all'>('all')
  const [missionId, setMissionId] = useState<string>('all')
  const [sortKey, setSortKey] = useState<SortKey>('state')
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc')
  const [filtersOpen, setFiltersOpen] = useState(false)

  const missionOptions = useMemo(() => {
    const missions = new Map<string, { zh: string; en: string }>()
    for (const run of runs) {
      if (!missions.has(run.missionId)) {
        missions.set(run.missionId, {
          zh: run.missionName,
          en: run.missionNameEn || run.missionName,
        })
      }
    }

    return [...missions.entries()]
      .map(([id, names]) => ({
        id,
        label: locale === 'zh' ? names.zh : names.en,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, locale === 'zh' ? 'zh-CN' : 'en'))
  }, [locale, runs])

  const filteredRuns = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    const results = runs.filter((run) => {
      const matchesQuery =
        normalized.length === 0 ||
        [
          run.id,
          run.task,
          run.taskEn,
          run.projectId,
          run.projectCode,
          run.projectName,
          run.missionName,
          run.missionNameEn,
          run.branch,
          run.phase,
          run.phaseEn,
          run.lastEvent,
          run.lastEventEn,
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(normalized)

      const matchesHarness = harness === 'all' || run.harness === harness
      const matchesState = state === 'all' || run.state === state
      const matchesMission = missionId === 'all' || run.missionId === missionId
      return matchesQuery && matchesHarness && matchesState && matchesMission
    })

    return results.sort((a, b) => {
      let result = 0
      if (sortKey === 'state') result = stateOrder[a.state] - stateOrder[b.state]
      if (sortKey === 'project') {
        result = `${a.projectCode}-${a.id}`.localeCompare(`${b.projectCode}-${b.id}`)
      }
      if (sortKey === 'task') {
        const aTask = locale === 'zh' ? a.task : a.taskEn
        const bTask = locale === 'zh' ? b.task : b.taskEn
        result = aTask.localeCompare(bTask, locale === 'zh' ? 'zh-CN' : 'en')
      }
      if (sortKey === 'progress') {
        const aProgress = getStepProgressCounts(a.steps)
        const bProgress = getStepProgressCounts(b.steps)
        result =
          aProgress.done / Math.max(aProgress.total, 1) -
          bProgress.done / Math.max(bProgress.total, 1)
      }
      if (sortKey === 'elapsed') result = a.elapsedSeconds - b.elapsedSeconds

      if (result === 0) result = a.elapsedSeconds - b.elapsedSeconds
      return sortDirection === 'asc' ? result : result * -1
    })
  }, [harness, locale, missionId, query, runs, sortDirection, sortKey, state])

  const activeCount = runs.filter((run) =>
    ['running', 'waiting', 'paused', 'queued'].includes(run.state),
  ).length
  const blockedCount = runs.filter((run) => run.state === 'blocked').length
  const passedCount = runs.filter((run) => run.state === 'passed').length
  const hasFilters =
    query.trim().length > 0 || harness !== 'all' || state !== 'all' || missionId !== 'all'
  const activeFilterCount = [
    query.trim().length > 0,
    harness !== 'all',
    state !== 'all',
    missionId !== 'all',
  ].filter(Boolean).length

  const resetFilters = () => {
    setQuery('')
    setHarness('all')
    setState('all')
    setMissionId('all')
  }

  const sortLabels: Array<{ value: SortKey; label: string }> = [
    { value: 'state', label: copy.runs.columns.state },
    { value: 'project', label: copy.runs.columns.project },
    { value: 'task', label: copy.runs.columns.task },
    { value: 'progress', label: copy.runs.columns.progress },
    { value: 'elapsed', label: copy.runs.columns.elapsed },
  ]

  return (
    <div className="page runs-page">
      <header className="page-header runs-page__header">
        <div className="runs-page__title-block">
          <div className="page-kicker">{copy.pages.runs.kicker}</div>
          <h1 className="page-title">{copy.pages.runs.title}</h1>
          <p className="page-subtitle">{copy.pages.runs.subtitle}</p>
        </div>
        <div className="runs-page__header-meta">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <span className="page-meta">
            {t('实时状态 · 后端驱动', 'Live state · backend driven')}
          </span>
          <button
            type="button"
            className="button button--secondary button--sm runs-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls="runs-filters"
            onClick={() => setFiltersOpen((current) => !current)}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            {t('筛选', 'Filters')}
            {activeFilterCount > 0 ? (
              <span className="runs-filter-toggle__count mono">
                {activeFilterCount}
              </span>
            ) : null}
          </button>
        </div>
      </header>

      <section className="run-stat-strip" aria-label={t('运行节点总览', 'Run overview')}>
        <div className="run-stat">
          <span className="run-stat__label">{t('节点总数', 'Total runs')}</span>
          <strong className="run-stat__value mono">{runs.length}</strong>
        </div>
        <div className="run-stat">
          <span className="run-stat__label">{t('活跃节点', 'Active runs')}</span>
          <strong className="run-stat__value run-stat__value--active mono">{activeCount}</strong>
        </div>
        <div className="run-stat">
          <span className="run-stat__label">{copy.states.run.blocked}</span>
          <strong className="run-stat__value run-stat__value--danger mono">{blockedCount}</strong>
        </div>
        <div className="run-stat">
          <span className="run-stat__label">{copy.states.run.passed}</span>
          <strong className="run-stat__value run-stat__value--ok mono">{passedCount}</strong>
        </div>
        <p className="run-stat__note">
          {t(
            '进度按已核验步骤计数，不使用模型自报百分比。',
            'Progress counts verified steps; no model-reported percentages.',
          )}
        </p>
      </section>

      <div
        className={`runs-filter-bar ${filtersOpen ? 'is-open' : 'is-collapsed'}`}
        id="runs-filters"
        role="search"
        aria-label={t('筛选运行节点', 'Filter runs')}
      >
        <label className="runs-filter runs-filter--search">
          <span className="field-label">{t('搜索', 'Search')}</span>
          <span className="runs-search-control">
            <Search size={15} aria-hidden="true" />
            <input
              className="input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={copy.runs.searchPlaceholder}
            />
            {query ? (
              <button
                type="button"
                className="runs-search-clear"
                onClick={() => setQuery('')}
                aria-label={copy.actions.clearSearch}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </span>
        </label>

        <div className="runs-filter">
          <span className="field-label">{copy.runs.filterHarness}</span>
          <Picker
            value={harness}
            onChange={(next) => setHarness(next as Harness | 'all')}
            options={[
              { value: 'all', label: copy.runs.allHarnesses },
              ...harnesses.map((option) => ({ value: option, label: option })),
            ]}
            ariaLabel={copy.runs.filterHarness}
          />
        </div>

        <div className="runs-filter">
          <span className="field-label">{copy.runs.filterState}</span>
          <Picker
            value={state}
            onChange={(next) => setState(next as RunState | 'all')}
            options={[
              { value: 'all', label: copy.runs.allStates },
              ...runStates.map((runState) => ({
                value: runState,
                label: copy.states.run[runState],
              })),
            ]}
            ariaLabel={copy.runs.filterState}
          />
        </div>

        <div className="runs-filter">
          <span className="field-label">{copy.runs.filterMission}</span>
          <Picker
            value={missionId}
            onChange={setMissionId}
            options={[
              { value: 'all', label: copy.runs.allMissions },
              ...missionOptions.map((mission) => ({
                value: mission.id,
                label: mission.label,
              })),
            ]}
            ariaLabel={copy.runs.filterMission}
          />
        </div>

        <div className="runs-sort">
          <div className="runs-filter runs-filter--sort">
            <span className="field-label">{t('排序', 'Sort')}</span>
            <Picker
              value={sortKey}
              onChange={(next) => setSortKey(next as SortKey)}
              options={sortLabels.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
              ariaLabel={t('排序', 'Sort')}
            />
          </div>
          <button
            type="button"
            className="icon-button runs-sort__direction"
            onClick={() =>
              setSortDirection((current) => (current === 'asc' ? 'desc' : 'asc'))
            }
            aria-label={t('切换排序方向', 'Toggle sort direction')}
            data-tooltip={t('切换排序方向', 'Toggle sort direction')}
          >
            {sortDirection === 'asc' ? (
              <ChevronUp size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )}
          </button>
        </div>

        <div className="runs-filter__footer">
          <button
            type="button"
            className="button button--ghost button--sm"
            onClick={resetFilters}
            disabled={!hasFilters}
          >
            {copy.actions.resetFilters}
          </button>
          <span className="runs-filter-count mono" aria-live="polite">
            {String(filteredRuns.length).padStart(2, '0')} /{' '}
            {String(runs.length).padStart(2, '0')}
          </span>
        </div>
      </div>

      <section className="runs-register" aria-labelledby="all-runs-title">
        <div className="runs-register__heading">
          <div>
            <span className="mono-label">{t('执行实例登记', 'Execution register')}</span>
            <h2 id="all-runs-title">{t('运行节点清单', 'Run register')}</h2>
            <p>
              {t(
                '按步骤证据、异构审查与工作区隔离状态检查每个执行节点。',
                'Inspect every run through step evidence, heterogeneous review, and workspace isolation.',
              )}
            </p>
          </div>
          <div className="runs-register__meta">
            <span className="runs-register__count mono" aria-live="polite">
              {String(filteredRuns.length).padStart(2, '0')} /{' '}
              {String(runs.length).padStart(2, '0')}
            </span>
            <span className="chip">
              <ChevronsUpDown size={12} aria-hidden="true" />
              {t('可按列排序', 'Column sort')}
            </span>
          </div>
        </div>

        {filteredRuns.length === 0 ? (
          <div className="empty-state runs-page__empty">
            <strong>{copy.emptyStates.runs.title}</strong>
            <p>{copy.emptyStates.runs.description}</p>
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={resetFilters}
            >
              {copy.actions.resetFilters}
            </button>
          </div>
        ) : (
          <RunsTable
            runs={filteredRuns}
            onOpenRun={onOpenRun}
            emptyMessage={copy.emptyStates.runs.description}
          />
        )}
      </section>

      <footer className="runs-page__footnote">
        <span className="mono-label">{t('证据优先', 'Evidence first')}</span>
        <p>
          {t(
            '耗时、步骤、测试与产物均来自后端运行记录；详情抽屉会加载实时日志与证据。',
            'Elapsed times, steps, tests, and artifacts come from backend run records; the drawer loads live logs and evidence.',
          )}
        </p>
      </footer>
    </div>
  )
}
