import { FileStack, Search, SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { ArtifactItem, ArtifactKind, Project, Run } from '../types'
import { useLocale } from '../LocaleContext'
import { formatTimestamp, getArtifactKindLabel } from '../utils'
import {
  ArtifactKindGlyph,
  ArtifactPreview,
} from '../components/ArtifactPreview'
import { Collapsible } from '../components/ui/Collapsible'
import { Picker } from '../components/ui/Picker'

export interface ArtifactsProps {
  artifacts: ArtifactItem[]
  projects: Project[]
  runs: Run[]
  onOpenRun: (runId: string) => void
}

const artifactKinds: ArtifactKind[] = [
  'patch',
  'test-report',
  'log',
  'contract',
  'capsule',
  'manifest',
  'handoff',
  'design',
]

export function Artifacts({
  artifacts,
  projects,
  runs,
  onOpenRun,
}: ArtifactsProps) {
  const { locale, copy, t } = useLocale()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<ArtifactKind | 'all'>('all')
  const [projectCode, setProjectCode] = useState('all')
  const [runId, setRunId] = useState('all')
  const [selectedId, setSelectedId] = useState<string | null>(
    artifacts[0]?.id ?? null,
  )
  const [filtersOpen, setFiltersOpen] = useState(false)
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())

  const projectOptions = useMemo(() => {
    const knownProjects = new Map(
      projects.map((project) => [
        project.code,
        locale === 'zh' ? project.name : project.nameEn || project.name,
      ]),
    )
    const codes = new Set(artifacts.map((artifact) => artifact.projectCode))

    return [...codes]
      .map((code) => ({
        code,
        label: knownProjects.get(code) || code,
      }))
      .sort((a, b) => a.code.localeCompare(b.code))
  }, [artifacts, locale, projects])

  const runOptions = useMemo(() => {
    const runIds = new Set(artifacts.map((artifact) => artifact.runId))
    return runs
      .filter((run) => runIds.has(run.id))
      .map((run) => ({
        id: run.id,
        label: `${run.id} · ${locale === 'zh' ? run.task : run.taskEn || run.task}`,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  }, [artifacts, locale, runs])

  const filteredArtifacts = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    return artifacts.filter((artifact) => {
      const summary =
        locale === 'zh' ? artifact.summary : artifact.summaryEn || artifact.summary
      const matchesQuery =
        normalized.length === 0 ||
        [
          artifact.name,
          artifact.summary,
          artifact.summaryEn,
          summary,
          artifact.checksum,
          artifact.runId,
          artifact.projectCode,
          artifact.id,
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(normalized)
      const matchesKind = kind === 'all' || artifact.kind === kind
      const matchesProject =
        projectCode === 'all' || artifact.projectCode === projectCode
      const matchesRun = runId === 'all' || artifact.runId === runId

      return matchesQuery && matchesKind && matchesProject && matchesRun
    })
  }, [artifacts, kind, locale, projectCode, query, runId])

  useEffect(() => {
    setSelectedId((current) => {
      if (current && filteredArtifacts.some((artifact) => artifact.id === current)) {
        return current
      }
      return filteredArtifacts[0]?.id ?? null
    })
  }, [filteredArtifacts])

  const selectedArtifact =
    filteredArtifacts.find((artifact) => artifact.id === selectedId) ??
    filteredArtifacts[0] ??
    null
  const selectedRun = selectedArtifact
    ? runs.find((run) => run.id === selectedArtifact.runId)
    : undefined
  const sourceProjectCount = new Set(artifacts.map((artifact) => artifact.projectCode))
    .size
  const kindCount = new Set(artifacts.map((artifact) => artifact.kind)).size
  const hasFilters =
    query.trim().length > 0 || kind !== 'all' || projectCode !== 'all' || runId !== 'all'
  const activeFilterCount = [
    query.trim().length > 0,
    kind !== 'all',
    projectCode !== 'all',
    runId !== 'all',
  ].filter(Boolean).length

  const resetFilters = () => {
    setQuery('')
    setKind('all')
    setProjectCode('all')
    setRunId('all')
  }

  const handleArtifactKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()

    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? filteredArtifacts.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + filteredArtifacts.length) %
            filteredArtifacts.length
    const nextArtifact = filteredArtifacts[nextIndex]
    if (!nextArtifact) return

    setSelectedId(nextArtifact.id)
    window.requestAnimationFrame(() => {
      const button = itemRefs.current.get(nextArtifact.id)
      button?.focus()
      button?.scrollIntoView({ block: 'nearest' })
    })
  }

  return (
    <div className="page artifacts-page">
      <header className="page-header artifacts-page__header">
        <div>
          <div className="page-kicker">{copy.pages.artifacts.kicker}</div>
          <h1 className="page-title">{copy.pages.artifacts.title}</h1>
          <p className="page-subtitle">{copy.pages.artifacts.subtitle}</p>
        </div>
        <div className="artifacts-page__header-meta">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <span className="page-meta">
            {t('可审计交付 · 后端产物', 'Auditable outputs · backend artifacts')}
          </span>
          <button
            type="button"
            className="button button--secondary button--sm artifact-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls="artifact-filters"
            onClick={() => setFiltersOpen((current) => !current)}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            {t('筛选', 'Filters')}
            {activeFilterCount > 0 ? (
              <span className="artifact-filter-toggle__count mono">
                {activeFilterCount}
              </span>
            ) : null}
          </button>
        </div>
      </header>

      <Collapsible
        className="artifact-summary-collapse"
        summary={t('统计与类型', 'Statistics and kinds')}
      >
        <section className="artifact-summary" aria-label={t('产物统计', 'Artifact summary')}>
          <div className="artifact-summary__primary">
            <span className="artifact-summary__label">{copy.artifacts.totalCountLabel}</span>
            <strong className="artifact-summary__value mono">{artifacts.length}</strong>
          </div>
          <div className="artifact-summary__stat">
            <span>{t('类型覆盖', 'Kinds covered')}</span>
            <strong className="mono">
              {kindCount} / {artifactKinds.length}
            </strong>
          </div>
          <div className="artifact-summary__stat">
            <span>{t('来源仓库', 'Source projects')}</span>
            <strong className="mono">{sourceProjectCount}</strong>
          </div>
          <div className="artifact-distribution" aria-label={t('类型分布', 'Kind distribution')}>
            {artifactKinds.map((artifactKind) => {
              const count = artifacts.filter(
                (artifact) => artifact.kind === artifactKind,
              ).length
              return (
                <span className="artifact-distribution__item" key={artifactKind}>
                  <ArtifactKindGlyph kind={artifactKind} size={13} />
                  <span>{getArtifactKindLabel(artifactKind, locale)}</span>
                  <strong className="mono">{count}</strong>
                </span>
              )
            })}
          </div>
        </section>
      </Collapsible>

      <div
        className={`artifact-filter-bar ${filtersOpen ? 'is-open' : 'is-collapsed'}`}
        id="artifact-filters"
        role="search"
        aria-label={t('筛选产物', 'Filter artifacts')}
      >
        <label className="artifact-filter artifact-filter--search">
          <span className="field-label">{t('搜索', 'Search')}</span>
          <span className="artifact-search-control">
            <Search size={15} aria-hidden="true" />
            <input
              className="input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={copy.artifacts.searchPlaceholder}
            />
            {query ? (
              <button
                type="button"
                className="artifact-search-clear"
                onClick={() => setQuery('')}
                aria-label={copy.actions.clearSearch}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </span>
        </label>

        <div className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterKind}</span>
          <Picker
            value={kind}
            onChange={(next) => setKind(next as ArtifactKind | 'all')}
            options={[
              { value: 'all', label: copy.artifacts.allKinds },
              ...artifactKinds.map((artifactKind) => ({
                value: artifactKind,
                label: getArtifactKindLabel(artifactKind, locale),
              })),
            ]}
            ariaLabel={copy.artifacts.filterKind}
          />
        </div>

        <div className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterProject}</span>
          <Picker
            value={projectCode}
            onChange={setProjectCode}
            options={[
              { value: 'all', label: copy.artifacts.allProjects },
              ...projectOptions.map((project) => ({
                value: project.code,
                label: project.code,
                description: project.label,
              })),
            ]}
            ariaLabel={copy.artifacts.filterProject}
          />
        </div>

        <div className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterRun}</span>
          <Picker
            value={runId}
            onChange={setRunId}
            options={[
              { value: 'all', label: copy.artifacts.allRuns },
              ...runOptions.map((run) => ({
                value: run.id,
                label: run.label,
              })),
            ]}
            ariaLabel={copy.artifacts.filterRun}
          />
        </div>

        <div className="artifact-filter__footer">
          <button
            type="button"
            className="button button--ghost button--sm"
            onClick={resetFilters}
            disabled={!hasFilters}
          >
            {copy.actions.resetFilters}
          </button>
          <span className="artifact-filter-count mono" aria-live="polite">
            {String(filteredArtifacts.length).padStart(2, '0')} /{' '}
            {String(artifacts.length).padStart(2, '0')}
          </span>
        </div>
      </div>

      {filteredArtifacts.length === 0 ? (
        <section className="artifact-empty-state" aria-live="polite">
          <span className="artifact-empty-state__mark" aria-hidden="true">
            <FileStack size={22} />
          </span>
          <span className="mono-label">
            {hasFilters ? t('筛选无结果', 'No matches') : t('等待首个产物', 'Waiting for first artifact')}
          </span>
          <h2>{copy.emptyStates.artifacts.title}</h2>
          <p>
            {hasFilters
              ? t(
                  '当前筛选条件没有匹配的产物。清除筛选即可查看全部交付物。',
                  'No artifact matches the current filters. Clear them to see every output.',
                )
              : copy.emptyStates.artifacts.description}
          </p>
          {hasFilters ? (
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={resetFilters}
            >
              {copy.actions.resetFilters}
            </button>
          ) : (
            <p className="artifact-empty-state__hint">
              {t(
                '运行节点写入补丁、测试报告或交接包后，产物会自动出现在这里。',
                'Artifacts appear here automatically when a run writes a patch, test report, or handoff.',
              )}
            </p>
          )}
        </section>
      ) : (
        <section className="artifact-workbench">
          <aside className="artifact-browser" aria-label={t('产物列表', 'Artifact list')}>
            <header className="artifact-browser__head">
              <div>
                <span className="mono-label">{t('索引', 'Index')}</span>
                <h2>{t('可审查交付物', 'Reviewable outputs')}</h2>
              </div>
              <span className="artifact-browser__count mono">
                {String(filteredArtifacts.length).padStart(2, '0')}
              </span>
            </header>

            <div
              className="artifact-list"
              role="listbox"
              aria-label={t('产物列表', 'Artifact list')}
              aria-orientation="vertical"
            >
              {filteredArtifacts.map((artifact, index) => {
                const isSelected = selectedArtifact?.id === artifact.id
                const summary =
                  locale === 'zh'
                    ? artifact.summary
                    : artifact.summaryEn || artifact.summary

                return (
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    className={`artifact-list-item ${
                      isSelected ? 'is-selected' : ''
                    }`}
                    data-kind={artifact.kind}
                    key={artifact.id}
                    onClick={() => setSelectedId(artifact.id)}
                    onKeyDown={(event) => handleArtifactKeyDown(event, index)}
                    ref={(node) => {
                      if (node) itemRefs.current.set(artifact.id, node)
                      else itemRefs.current.delete(artifact.id)
                    }}
                  >
                    <ArtifactKindGlyph kind={artifact.kind} size={16} />
                    <span className="artifact-list-item__body">
                      <span className="artifact-list-item__top">
                        <strong>{artifact.title || artifact.name}</strong>
                        <span className="mono">{artifact.size}</span>
                      </span>
                      <span className="artifact-list-item__meta mono">
                        {artifact.runId} · {artifact.projectCode} ·{' '}
                        {formatTimestamp(artifact.createdAt, locale)}
                      </span>
                      <span className="artifact-list-item__summary">{summary}</span>
                      <span className="artifact-list-item__checksum mono">
                        {getArtifactKindLabel(artifact.kind, locale)} ·{' '}
                        {artifact.checksum.slice(0, 12)}…
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </aside>

          <section className="artifact-detail" aria-label={copy.artifacts.previewTitle}>
            <ArtifactPreview
              artifact={selectedArtifact}
              run={selectedRun}
              onOpenRun={onOpenRun}
            />
          </section>
        </section>
      )}

      <footer className="artifacts-page__footnote">
        <span className="mono-label">{t('运行产物', 'Run artifacts')}</span>
        <p>
          {t(
            '产物内容、校验和与来源节点来自后端存储；导出会写入本机文件。',
            'Artifact content, checksums, and source runs come from backend storage; export writes a local file.',
          )}
        </p>
      </footer>
    </div>
  )
}
