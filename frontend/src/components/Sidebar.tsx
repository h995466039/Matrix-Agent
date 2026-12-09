import { ChevronRight, Compass, FolderGit2, Plus, ShieldCheck, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Mission, Route, Runner, Space } from '../types'
import { useLocale } from '../LocaleContext'
import { navGroupForRoute, navGroups, type NavGroupId } from '../navigation'
import { BrandMark } from './BrandMark'

interface SidebarProps {
  route: Route
  missions: Mission[]
  missionsWithoutSpace: Mission[]
  spaces: Space[]
  selectedSpaceId: string
  selectedMissionId: string
  approvalsCount: number
  inboxCount: number
  activeRuns: number
  runners: Runner[]
  mobileOpen: boolean
  onNavigate: (route: Route) => void
  onSelectMission: (missionId: string) => void
  onSelectSpace: (spaceId: string) => void
  onCreateSpace: () => void
  onCreateTask: (spaceId: string) => void
  onCloseMobile: () => void
}

const groupIcons: Record<NavGroupId, typeof Compass> = {
  workspace: Compass,
  decisions: ShieldCheck,
  platform: FolderGit2,
}

function taskTone(mission: Mission) {
  if (mission.status === 'blocked') return 'is-danger'
  if (mission.status === 'completed') return 'is-done'
  if (mission.status === 'canceled') return 'is-muted'
  if (mission.status === 'queued' || mission.status === 'planned') return 'is-queued'
  if (mission.status === 'live' || mission.status === 'watching') return 'is-live'
  return 'is-idle'
}

export function Sidebar({
  route,
  missions,
  missionsWithoutSpace,
  spaces,
  selectedSpaceId,
  selectedMissionId,
  approvalsCount,
  inboxCount,
  activeRuns,
  runners,
  mobileOpen,
  onNavigate,
  onSelectMission,
  onSelectSpace,
  onCreateSpace,
  onCreateTask,
  onCloseMobile,
}: SidebarProps) {
  const { locale, copy, t } = useLocale()
  const activeGroup = navGroupForRoute(route)
  const decisionTotal = approvalsCount + inboxCount
  const selectedSpace = spaces.find((space) => space.id === selectedSpaceId)
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    selectedSpaceId ? new Set([selectedSpaceId]) : new Set(),
  )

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
    const groups = new Map<string, Mission[]>()
    for (const mission of missions) {
      if (!mission.spaceId) continue
      const list = groups.get(mission.spaceId) ?? []
      list.push(mission)
      groups.set(mission.spaceId, list)
    }
    for (const list of groups.values()) {
      list.sort((left, right) => (right.updated ?? '').localeCompare(left.updated ?? ''))
    }
    return groups
  }, [missions])

  const legacyTasks = useMemo(
    () =>
      [...missionsWithoutSpace].sort((left, right) =>
        (right.updated ?? '').localeCompare(left.updated ?? ''),
      ),
    [missionsWithoutSpace],
  )

  const toggleSpace = (spaceId: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(spaceId)) next.delete(spaceId)
      else next.add(spaceId)
      return next
    })
  }

  const openTask = (missionId: string) => {
    onSelectMission(missionId)
    onNavigate('collaboration')
    onCloseMobile()
  }

  const groupLabel = (id: NavGroupId) => {
    if (id === 'workspace') return t('工作台', 'Workspace')
    if (id === 'decisions') return t('人工裁决', 'Decisions')
    return t('平台配置', 'Platform')
  }

  const renderTask = (mission: Mission) => {
    const active = mission.id === selectedMissionId
    return (
      <button
        key={mission.id}
        type="button"
        className={`sidebar-task ${active ? 'is-active' : ''}`}
        onClick={() => openTask(mission.id)}
        title={`${mission.code} · ${locale === 'zh' ? mission.name : mission.nameEn || mission.name}`}
        aria-current={active ? 'page' : undefined}
      >
        <span className={`sidebar-task__dot ${taskTone(mission)}`} aria-hidden="true" />
        <span className="sidebar-task__name">
          {locale === 'zh' ? mission.name : mission.nameEn || mission.name}
        </span>
        {mission.activeRuns > 0 ? (
          <span className="sidebar-task__runs mono">{mission.activeRuns}</span>
        ) : null}
      </button>
    )
  }

  return (
    <>
      <button
        type="button"
        className={`sidebar-scrim ${mobileOpen ? 'is-visible' : ''}`}
        onClick={onCloseMobile}
        aria-label={t('关闭导航', 'Close navigation')}
        tabIndex={mobileOpen ? 0 : -1}
      />
      <aside
        className={`sidebar aether-dock ${mobileOpen ? 'is-open' : ''}`}
        id="primary-navigation"
        aria-label={copy.nav.primaryAria}
      >
        <div className="sidebar-brand">
          <span className="sidebar-brand__mark" aria-hidden="true">
            <BrandMark size={22} />
          </span>
          <span className="sidebar-brand__copy">
            <strong>RELAY</strong>
            <span>{t('多智能体任务控制平面', 'Multi-agent mission control')}</span>
          </span>
          <button
            type="button"
            className="sidebar-close"
            onClick={onCloseMobile}
            aria-label={t('关闭导航', 'Close navigation')}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-create">
          <button
            type="button"
            className="sidebar-create__primary"
            onClick={() => {
              onCreateSpace()
              onCloseMobile()
            }}
          >
            <Plus size={14} aria-hidden="true" />
            {t('新建空间', 'New space')}
          </button>
          <button
            type="button"
            className="sidebar-create__secondary"
            onClick={() => {
              if (selectedSpace) onCreateTask(selectedSpace.id)
              onCloseMobile()
            }}
            disabled={!selectedSpace}
            title={
              selectedSpace
                ? t('在当前空间内新建任务', 'Create a task in the current space')
                : t('先创建或选择一个空间', 'Create or select a space first')
            }
          >
            <Plus size={14} aria-hidden="true" />
            {t('新建空间任务', 'New task')}
          </button>
        </div>

        <div className="sidebar-spaces">
          <div className="sidebar-section-head">
            <span className="mono-label">{t('空间 / 任务', 'Spaces / tasks')}</span>
            <span className="sidebar-section-head__count mono">{spaces.length}</span>
          </div>

          {spaces.length === 0 ? (
            <div className="sidebar-spaces__empty">
              <span>{t('还没有协作空间', 'No spaces yet')}</span>
              <button type="button" onClick={onCreateSpace}>
                {t('创建第一个空间', 'Create the first space')}
              </button>
            </div>
          ) : (
            <div className="sidebar-space-tree" aria-label={t('空间与任务', 'Spaces and tasks')}>
              {spaces.map((space) => {
                const tasks = tasksBySpace.get(space.id) ?? []
                const isOpen = expanded.has(space.id)
                const isCurrent = space.id === selectedSpaceId
                const hasActiveTask = tasks.some((task) => task.id === selectedMissionId)
                const tasksId = `sidebar-space-${space.id}`
                return (
                  <div
                    className={`sidebar-space ${isCurrent ? 'is-current' : ''} ${
                      hasActiveTask ? 'has-active-task' : ''
                    }`}
                    key={space.id}
                  >
                    <div className="sidebar-space__head">
                      <button
                        type="button"
                        className={`sidebar-space__toggle ${isOpen ? 'is-open' : ''}`}
                        onClick={() => toggleSpace(space.id)}
                        aria-expanded={isOpen}
                        aria-controls={tasksId}
                        aria-label={
                          isOpen
                            ? t(`收起 ${space.name}`, `Collapse ${space.name}`)
                            : t(`展开 ${space.name}`, `Expand ${space.name}`)
                        }
                      >
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="sidebar-space__main"
                        onClick={() => {
                          onSelectSpace(space.id)
                          onCloseMobile()
                        }}
                        aria-current={isCurrent && !selectedMissionId ? 'page' : undefined}
                        title={`${space.code} · ${locale === 'zh' ? space.name : space.nameEn || space.name}`}
                      >
                        <span className="sidebar-space__name">
                          {locale === 'zh' ? space.name : space.nameEn || space.name}
                        </span>
                        <span className="sidebar-space__meta">
                          <span className="sidebar-space__code mono">{space.code}</span>
                          {t(`${tasks.length} 个任务`, `${tasks.length} tasks`)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="sidebar-space__add"
                        onClick={() => {
                          onCreateTask(space.id)
                          onCloseMobile()
                        }}
                        aria-label={t(`在 ${space.name} 内新建任务`, `New task in ${space.name}`)}
                        title={t('在此空间内新建任务', 'New task in this space')}
                      >
                        <Plus size={13} aria-hidden="true" />
                      </button>
                    </div>

                    {isOpen ? (
                      <div
                        className="sidebar-space__tasks sidebar-mission-picker"
                        id={tasksId}
                        role="group"
                      >
                        {tasks.length > 0 ? (
                          tasks.map(renderTask)
                        ) : (
                          <button
                            type="button"
                            className="sidebar-task sidebar-task--empty"
                            onClick={() => {
                              onCreateTask(space.id)
                              onCloseMobile()
                            }}
                          >
                            <Plus size={12} aria-hidden="true" />
                            {t('还没有任务，创建一个', 'No tasks yet — create one')}
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}

          {legacyTasks.length > 0 ? (
            <div className="sidebar-space-tree sidebar-space-tree--legacy sidebar-mission-picker" aria-label={t('未归空间的历史任务', 'Legacy tasks')}>
              <div className="sidebar-legacy-label mono-label">
                {t('未归空间', 'Unassigned')}
              </div>
              {legacyTasks.map(renderTask)}
            </div>
          ) : null}
        </div>

        <nav className="primary-nav sidebar-nav" aria-label={copy.nav.primaryAria}>
          <span className="sidebar-nav__label mono-label">{t('前往', 'Go to')}</span>
          {navGroups.map((group) => {
            const Icon = groupIcons[group.id]
            const isActive = activeGroup.id === group.id
            const badge =
              group.id === 'decisions'
                ? decisionTotal
                : group.id === 'workspace'
                  ? activeRuns
                  : 0

            return (
              <button
                key={group.id}
                type="button"
                data-nav-group={group.id}
                className={`nav-link ${isActive ? 'is-active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  onNavigate(group.defaultRoute)
                  onCloseMobile()
                }}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{groupLabel(group.id)}</span>
                {badge > 0 ? (
                  <span className="aether-dock__badge">{badge}</span>
                ) : null}
              </button>
            )
          })}
        </nav>

        {runners.length > 0 ? (
          <div className="sidebar-runners" aria-label={t('本地引擎状态', 'Local runners')}>
            <span className="mono-label">{t('本地引擎', 'Engines')}</span>
            <div className="sidebar-runners__list">
              {runners.map((runner) => (
                <span
                  key={runner.harness}
                  className="aether-runner-led"
                  title={`${runner.harness}: ${copy.states.runner[runner.status]} (${runner.latency})`}
                >
                  <span
                    className={`aether-led-dot aether-led-dot--${runner.status}`}
                    aria-hidden="true"
                  />
                  <span>{runner.harness}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </aside>
    </>
  )
}
