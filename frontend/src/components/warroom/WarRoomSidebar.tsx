import {
  AlertCircle,
  Bot,
  ChevronRight,
  FolderGit2,
  Moon,
  Network,
  PanelLeftClose,
  Pencil,
  Plus,
  Settings,
  Sun,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useLocale } from '../../LocaleContext'
import type { Locale, Mission, Runner, Space, ThemeMode } from '../../types'
import { BrandMark } from '../BrandMark'

interface WarRoomSidebarProps {
  collapsed: boolean
  spaces: Space[]
  missions: Mission[]
  selectedSpaceId: string
  selectedMissionId: string
  pendingDecisionsCount: number
  runners: Runner[]
  theme: ThemeMode
  locale: Locale
  onToggleCollapse: () => void
  onSelectSpace: (spaceId: string) => void
  onSelectMission: (missionId: string) => void
  onCreateSpace: () => void
  onEditSpace: (space: Space) => void
  onQuickNewTask: (spaceId: string) => void
  onOpenDecisions: () => void
  onOpenRepos: () => void
  onOpenAgents: () => void
  onOpenSettings: () => void
  onOpenPortfolio: () => void
  onToggleTheme: () => void
  onToggleLocale: () => void
}

function missionDotClass(mission: Mission): string {
  if (mission.status === 'blocked' || mission.phase === 'reworking') return 'wr-dot--warn'
  if (mission.status === 'completed' || mission.phase === 'completed') return 'wr-dot--done'
  if (mission.status === 'canceled' || mission.phase === 'canceled') return 'wr-dot--idle'
  if (
    mission.activeRuns > 0 ||
    mission.status === 'live' ||
    mission.phase === 'analyzing' ||
    mission.phase === 'implementing' ||
    mission.phase === 'verifying'
  ) {
    return 'wr-dot--live'
  }
  return 'wr-dot--idle'
}

function missionIntentLabel(mission: Mission, locale: 'zh' | 'en'): string {
  const zh = locale === 'zh'
  switch (mission.intent) {
    case 'ask':
      return zh ? '问答' : 'Ask'
    case 'research':
      return zh ? '调研' : 'Research'
    case 'test':
      return zh ? '测试' : 'Test'
    case 'review':
      return zh ? '审查' : 'Review'
    case 'coordinate':
      return zh ? '协调' : 'Coordinate'
    default:
      return zh ? '开发' : 'Build'
  }
}

export function WarRoomSidebar({
  collapsed,
  spaces,
  missions,
  selectedSpaceId,
  selectedMissionId,
  pendingDecisionsCount,
  runners,
  theme,
  locale,
  onToggleCollapse,
  onSelectSpace,
  onSelectMission,
  onCreateSpace,
  onEditSpace,
  onQuickNewTask,
  onOpenDecisions,
  onOpenRepos,
  onOpenAgents,
  onOpenSettings,
  onOpenPortfolio,
  onToggleTheme,
  onToggleLocale,
}: WarRoomSidebarProps) {
  const { t } = useLocale()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    selectedSpaceId ? new Set([selectedSpaceId]) : new Set(),
  )
  const cleanQuery = query.trim().toLowerCase()

  useEffect(() => {
    if (!selectedSpaceId) return
    setExpanded((current) => {
      if (current.has(selectedSpaceId)) return current
      const next = new Set(current)
      next.add(selectedSpaceId)
      return next
    })
  }, [selectedSpaceId])

  const tasksBySpace = useMemo(() => {
    const map = new Map<string, Mission[]>()
    for (const mission of missions) {
      if (!mission.spaceId) continue
      if (
        cleanQuery &&
        !mission.name.toLowerCase().includes(cleanQuery) &&
        !(mission.nameEn ?? '').toLowerCase().includes(cleanQuery) &&
        !mission.code.toLowerCase().includes(cleanQuery)
      ) {
        continue
      }
      const list = map.get(mission.spaceId) ?? []
      list.push(mission)
      map.set(mission.spaceId, list)
    }
    for (const list of map.values()) {
      list.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''))
    }
    return map
  }, [cleanQuery, missions])

  const unassignedMissions = useMemo(
    () =>
      missions
        .filter((mission) => {
          if (mission.spaceId) return false
          if (!cleanQuery) return true
          return (
            mission.name.toLowerCase().includes(cleanQuery) ||
            (mission.nameEn ?? '').toLowerCase().includes(cleanQuery) ||
            mission.code.toLowerCase().includes(cleanQuery)
          )
        })
        .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '')),
    [cleanQuery, missions],
  )

  const toggleExpand = (spaceId: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(spaceId)) next.delete(spaceId)
      else next.add(spaceId)
      return next
    })
  }

  return (
    <aside
      className={`wr-sidebar ${collapsed ? 'is-collapsed' : ''}`}
      aria-label={t('协作空间导航', 'Collaboration spaces navigation')}
    >
      <div className="wr-sidebar__header">
        <div className="wr-brand">
          <span className="wr-brand__icon" aria-hidden="true">
            <BrandMark size={18} />
          </span>
          <div className="wr-brand__text">
            <strong>RELAY</strong>
            <span>{t('多智能体作战室', 'Agent War Room')}</span>
          </div>
        </div>
        <div className="wr-sidebar__head-actions">
          <button
            type="button"
            className="wr-icon-btn wr-icon-btn--sm"
            onClick={onOpenPortfolio}
            title={t('空间全景：所有空间、任务与仓库', 'Fleet overview: all spaces, tasks and repositories')}
            aria-label={t('空间全景', 'Fleet overview')}
          >
            <Network size={15} />
          </button>
          <button
            type="button"
            className="wr-icon-btn wr-icon-btn--sm"
            onClick={onToggleCollapse}
            title={t('收起侧边栏', 'Collapse sidebar')}
            aria-label={t('收起侧边栏', 'Collapse sidebar')}
          >
            <PanelLeftClose size={15} />
          </button>
        </div>
      </div>

      <div className="wr-sidebar__cta">
        <button type="button" className="wr-new-btn" onClick={onCreateSpace}>
          <Plus size={15} />
          <span>{t('新建协作空间', 'New space')}</span>
        </button>
      </div>

      {missions.length > 5 ? (
        <div style={{ padding: '0 12px 8px' }}>
          <input
            className="input"
            style={{ height: 30, fontSize: 12 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('筛选历史需求…', 'Filter tasks…')}
            aria-label={t('筛选历史需求', 'Filter tasks')}
          />
        </div>
      ) : null}

      <div className="wr-sidebar__scroll">
        <div className="wr-sidebar__section-label">
          <span>{t('协作空间', 'Spaces')}</span>
          <span className="mono">{spaces.length}</span>
        </div>

        {spaces.length === 0 ? (
          <div className="wr-sidebar__empty">
            <span>{t('还没有协作空间', 'No spaces yet')}</span>
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={onCreateSpace}
            >
              <Plus size={13} />
              {t('创建空间', 'Create space')}
            </button>
          </div>
        ) : (
          spaces.map((space) => {
            const isOpen = expanded.has(space.id)
            const isSelected = space.id === selectedSpaceId
            const spaceTasks = tasksBySpace.get(space.id) ?? []
            const spaceTitle =
              locale === 'zh' ? space.name : space.nameEn || space.name

            return (
              <div className="wr-space-group" key={space.id}>
                <div className={`wr-space-row ${isSelected ? 'is-active' : ''}`}>
                  <button
                    type="button"
                    className={`wr-space-row__toggle ${isOpen ? 'is-open' : ''}`}
                    onClick={() => toggleExpand(space.id)}
                    aria-expanded={isOpen}
                    aria-label={t('展开或收起空间', 'Toggle space')}
                  >
                    <ChevronRight size={13} />
                  </button>
                  <button
                    type="button"
                    className="wr-space-row__main"
                    onClick={() => {
                      onSelectSpace(space.id)
                      setExpanded((current) => new Set(current).add(space.id))
                    }}
                    title={spaceTitle}
                  >
                    <span className="wr-space-row__name">{spaceTitle}</span>
                    <span className="wr-space-row__count">
                      {space.projectIds.length}
                    </span>
                  </button>
                  <div className="wr-space-row__actions">
                    <button
                      type="button"
                      className="wr-icon-btn wr-icon-btn--sm"
                      onClick={() => onEditSpace(space)}
                      title={t('编辑空间仓库', 'Edit space roster')}
                      aria-label={t('编辑空间仓库', 'Edit space roster')}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="wr-icon-btn wr-icon-btn--sm"
                      onClick={() => onQuickNewTask(space.id)}
                      title={t('在此空间新建需求', 'New task in space')}
                      aria-label={t('在此空间新建需求', 'New task in space')}
                    >
                      <Plus size={13} />
                    </button>
                  </div>
                </div>

                {isOpen ? (
                  <div className="wr-task-list">
                    {spaceTasks.map((mission) => {
                      const active = mission.id === selectedMissionId
                      const title =
                        locale === 'zh'
                          ? mission.name
                          : mission.nameEn || mission.name
                      return (
                        <button
                          key={mission.id}
                          type="button"
                          className={`wr-task-item ${active ? 'is-active' : ''}`}
                          onClick={() => onSelectMission(mission.id)}
                          title={`${mission.code} · ${title}`}
                        >
                          <span
                            className={`wr-dot ${missionDotClass(mission)}`}
                            aria-hidden="true"
                          />
                          <span className="wr-task-item__name">{title}</span>
                          <span className={`wr-task-item__intent is-${mission.intent}`}>
                            {missionIntentLabel(mission, locale)}
                          </span>
                          {mission.activeRuns > 0 ? (
                            <span className="wr-task-item__badge">
                              {mission.activeRuns}
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                    {spaceTasks.length === 0 ? (
                      <button
                        type="button"
                        className="wr-task-item"
                        onClick={() => onQuickNewTask(space.id)}
                      >
                        <Plus size={12} />
                        <span>{t('输入首个需求…', 'Start first task…')}</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })
        )}

        {unassignedMissions.length > 0 ? (
          <>
            <div className="wr-sidebar__section-label">
              <span>{t('其他任务', 'Other tasks')}</span>
              <span className="mono">{unassignedMissions.length}</span>
            </div>
            <div className="wr-task-list" style={{ paddingLeft: 4 }}>
              {unassignedMissions.map((mission) => {
                const active = mission.id === selectedMissionId
                const title =
                  locale === 'zh' ? mission.name : mission.nameEn || mission.name
                return (
                  <button
                    key={mission.id}
                    type="button"
                    className={`wr-task-item ${active ? 'is-active' : ''}`}
                    onClick={() => onSelectMission(mission.id)}
                  >
                    <span
                      className={`wr-dot ${missionDotClass(mission)}`}
                      aria-hidden="true"
                    />
                    <span className="wr-task-item__name">{title}</span>
                    <span className={`wr-task-item__intent is-${mission.intent}`}>
                      {missionIntentLabel(mission, locale)}
                    </span>
                  </button>
                )
              })}
            </div>
          </>
        ) : null}
      </div>

      <div className="wr-sidebar__footer">
        {pendingDecisionsCount > 0 ? (
          <button
            type="button"
            className="wr-attention-pill"
            onClick={onOpenDecisions}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <AlertCircle size={14} />
              {t('待人工裁决 / 审批', 'Needs attention')}
            </span>
            <span className="mono">{pendingDecisionsCount}</span>
          </button>
        ) : null}

        {runners.length > 0 ? (
          <button
            type="button"
            className="wr-engines-bar"
            onClick={onOpenSettings}
            title={t('点击配置本地执行引擎', 'Configure local engines')}
          >
            <span>{t('引擎', 'Engines')}</span>
            <span className="wr-engine-leds">
              {runners.map((runner) => (
                <span key={runner.harness} className="wr-engine-led">
                  <span
                    className={`wr-dot ${
                      runner.status === 'online'
                        ? 'wr-dot--done'
                        : runner.status === 'degraded'
                          ? 'wr-dot--warn'
                          : 'wr-dot--idle'
                    }`}
                  />
                  {runner.harness}
                </span>
              ))}
            </span>
          </button>
        ) : null}

        <div className="wr-footer-tools">
          <button
            type="button"
            className="wr-icon-btn"
            onClick={onOpenRepos}
            title={t('仓库管理', 'Repositories')}
            aria-label={t('仓库管理', 'Repositories')}
          >
            <FolderGit2 size={16} />
          </button>
          <button
            type="button"
            className="wr-icon-btn"
            onClick={onOpenAgents}
            title={t('公共智能体', 'Shared agents')}
            aria-label={t('公共智能体', 'Shared agents')}
          >
            <Bot size={16} />
          </button>
          <button
            type="button"
            className="wr-icon-btn"
            onClick={onOpenSettings}
            title={t('设置', 'Settings')}
            aria-label={t('设置', 'Settings')}
          >
            <Settings size={16} />
          </button>
          <button
            type="button"
            className="wr-icon-btn"
            onClick={onToggleTheme}
            title={theme === 'dark' ? t('切换浅色', 'Light theme') : t('切换深色', 'Dark theme')}
            aria-label={t('切换主题', 'Toggle theme')}
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button
            type="button"
            className="wr-icon-btn mono"
            style={{ fontSize: 11, fontWeight: 700 }}
            onClick={onToggleLocale}
            title={t('切换语言', 'Switch language')}
            aria-label={t('切换语言', 'Switch language')}
          >
            {locale === 'zh' ? 'EN' : '中'}
          </button>
        </div>
      </div>
    </aside>
  )
}
