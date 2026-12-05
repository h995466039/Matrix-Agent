import { Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { ArtifactItem, ArtifactKind, Project, Run } from '../types'
import { useLocale } from '../LocaleContext'
import { getArtifactKindLabel } from '../utils'
import {
  ArtifactKindGlyph,
  ArtifactPreview,
} from '../components/ArtifactPreview'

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
        </div>
      </header>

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

      <div
        className="artifact-filter-bar"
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

        <label className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterKind}</span>
          <select
            className="select"
            value={kind}
            onChange={(event) =>
              setKind(event.target.value as ArtifactKind | 'all')
            }
          >
            <option value="all">{copy.artifacts.allKinds}</option>
            {artifactKinds.map((artifactKind) => (
              <option value={artifactKind} key={artifactKind}>
                {getArtifactKindLabel(artifactKind, locale)}
              </option>
            ))}
          </select>
        </label>

        <label className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterProject}</span>
          <select
            className="select"
            value={projectCode}
            onChange={(event) => setProjectCode(event.target.value)}
          >
            <option value="all">{copy.artifacts.allProjects}</option>
            {projectOptions.map((project) => (
              <option value={project.code} key={project.code}>
                {project.code} · {project.label}
              </option>
            ))}
          </select>
        </label>

        <label className="artifact-filter">
          <span className="field-label">{copy.artifacts.filterRun}</span>
          <select
            className="select"
            value={runId}
            onChange={(event) => setRunId(event.target.value)}
          >
            <option value="all">{copy.artifacts.allRuns}</option>
            {runOptions.map((run) => (
              <option value={run.id} key={run.id}>
                {run.label}
              </option>
            ))}
          </select>
        </label>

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

          {filteredArtifacts.length === 0 ? (
            <div className="empty-state artifact-browser__empty">
              <strong>{copy.emptyStates.artifacts.title}</strong>
              <p>{copy.emptyStates.artifacts.description}</p>
              <button
                type="button"
                className="button button--secondary button--sm"
                onClick={resetFilters}
              >
                {copy.actions.resetFilters}
              </button>
            </div>
          ) : (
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
                        <strong>{artifact.name}</strong>
                        <span className="mono">{artifact.size}</span>
                      </span>
                      <span className="artifact-list-item__meta mono">
                        {artifact.runId} · {artifact.projectCode} ·{' '}
                        {artifact.createdAt}
                      </span>
                      <span className="artifact-list-item__summary">{summary}</span>
                      <span className="artifact-list-item__checksum mono">
                        {getArtifactKindLabel(artifact.kind, locale)} ·{' '}
                        {artifact.checksum}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </aside>

        <section className="artifact-detail" aria-label={copy.artifacts.previewTitle}>
          <ArtifactPreview
            artifact={selectedArtifact}
            run={selectedRun}
            onOpenRun={onOpenRun}
          />
        </section>
      </section>

      <footer className="artifacts-page__footnote">
        <span className="mono-label">{t('运行产物', 'Run artifacts')}</span>
        <p>
          {t(
            '产物内容、校验和与来源节点来自后端存储；下载会直接读取本机产物文件。',
            'Artifact content, checksums, and source runs come from backend storage; downloads read the local artifact file.',
          )}
        </p>
      </footer>
    </div>
  )
}
