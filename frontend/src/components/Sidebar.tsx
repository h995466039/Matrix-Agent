import {
  FolderGit2,
  LayoutDashboard,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useRef } from 'react'
import type { Mission, Route, Runner } from '../types'
import { useFocusTrap, useMediaQuery } from '../hooks'
import { useLocale } from '../LocaleContext'
import { navGroups } from '../navigation'
import { BrandMark } from './BrandMark'
import { Picker } from './ui/Picker'

interface SidebarProps {
  route: Route
  mission?: Mission
  missions: Mission[]
  selectedMissionId: string
  approvalsCount: number
  inboxCount: number
  activeRuns: number
  runners: Runner[]
  mobileOpen: boolean
  onNavigate: (route: Route) => void
  onSelectMission: (missionId: string) => void
  onCloseMobile: () => void
}

const primaryIcons = {
  workspace: LayoutDashboard,
  decisions: ShieldCheck,
  platform: FolderGit2,
}

export function Sidebar({
  route,
  mission,
  missions,
  selectedMissionId,
  approvalsCount,
  inboxCount,
  activeRuns,
  runners,
  mobileOpen,
  onNavigate,
  onSelectMission,
  onCloseMobile,
}: SidebarProps) {
  const { locale, copy, t } = useLocale()
  const asideRef = useRef<HTMLElement>(null)
  const isMobile = useMediaQuery('(max-width: 900px)')
  useFocusTrap(mobileOpen && isMobile, asideRef, onCloseMobile)

  const missionName = mission ? (locale === 'zh' ? mission.name : mission.nameEn) : null
  const projectCount = mission
    ? t(
        `${mission.projectIds.length} 个仓库`,
        `${mission.projectIds.length} ${
          mission.projectIds.length === 1 ? 'repo' : 'repos'
        }`,
      )
    : ''

  return (
    <>
      <button
        className={`sidebar-scrim ${mobileOpen ? 'is-visible' : ''}`}
        onClick={onCloseMobile}
        aria-label={copy.nav.closeNavAria}
        tabIndex={mobileOpen ? 0 : -1}
      />
      <aside
        ref={asideRef}
        className={`sidebar ${mobileOpen ? 'is-open' : ''}`}
        id="primary-navigation"
        aria-label={copy.nav.primaryAria}
        aria-hidden={isMobile && !mobileOpen ? true : undefined}
        inert={isMobile && !mobileOpen ? true : undefined}
        tabIndex={-1}
      >
        <div className="sidebar-top">
          <div className="brand-lockup">
            <span className="brand-rail" aria-hidden="true">
              <BrandMark size={27} />
            </span>
            <span className="brand-copy">
              <span className="wordmark">{copy.meta.appName}</span>
              <span className="brand-subtitle">{copy.meta.appSubtitle}</span>
            </span>
          </div>
          <button
            className="icon-button sidebar-close"
            onClick={onCloseMobile}
            aria-label={copy.nav.closeNavAria}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-mission" aria-live="polite">
          <span className="mono-label">{t('当前协作任务', 'Active mission')}</span>
          {missions.length > 0 ? (
            <Picker
              className="sidebar-mission-picker"
              value={selectedMissionId}
              options={missions.map((item) => ({
                value: item.id,
                label: locale === 'zh' ? item.name : item.nameEn,
                description: `${item.code} · ${t(
                  `${item.projectIds.length} 个仓库`,
                  `${item.projectIds.length} ${
                    item.projectIds.length === 1 ? 'repo' : 'repos'
                  }`,
                )}`,
              }))}
              onChange={onSelectMission}
              ariaLabel={t('切换协作任务', 'Switch mission')}
            />
          ) : (
            <span className="sidebar-mission-name">
              {missionName ?? t('尚未选择任务', 'No mission selected')}
            </span>
          )}
          <span className="sidebar-mission-meta">
            {mission
              ? `${mission.code} · ${projectCount}`
              : t('创建任务后开始调度', 'Create a mission to begin')}
          </span>
        </div>

        <nav className="primary-nav" aria-label={copy.nav.workspaceAria}>
          {navGroups.map((group) => {
            const Icon = primaryIcons[group.id]
            const active = group.routes.includes(route)
            const count =
              group.id === 'decisions'
                ? approvalsCount + inboxCount
                : group.id === 'workspace'
                  ? activeRuns
                  : 0
            return (
              <button
                key={group.id}
                type="button"
                data-nav-group={group.id}
                className={`nav-link ${active ? 'is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => onNavigate(group.defaultRoute)}
              >
                <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                <span>{copy.nav.primaryGroups[group.id]}</span>
                {count > 0 ? (
                  <span
                    className={`nav-badge ${
                      group.id === 'decisions' ? 'nav-badge--warning' : ''
                    }`}
                    aria-label={
                      group.id === 'decisions'
                        ? t(`${count} 项待办`, `${count} pending items`)
                        : t(`${count} 个活动节点`, `${count} active runs`)
                    }
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            )
          })}
        </nav>

        <div className="sidebar-bottom">
          <section className="runner-health" aria-labelledby="runner-health-title">
            <div className="section-line-row">
              <h2 id="runner-health-title" className="mono-label">
                {copy.nav.runnerHealthTitle}
              </h2>
              <span className="live-chip">
                <span className="live-dot" aria-hidden="true" />
                {t('实时', 'live')}
              </span>
            </div>
            <div className="runner-list">
              {runners.map((runner) => (
                <div className="runner-row" key={runner.harness}>
                  <span
                    className={`runner-dot runner-dot--${runner.status}`}
                    aria-hidden="true"
                  />
                  <span className="runner-name">{runner.harness}</span>
                  <span className={`runner-status runner-status--${runner.status}`}>
                    {copy.states.runner[runner.status]}
                  </span>
                  <span className="runner-meta">
                    <span>{runner.latency}</span>
                    <span className="runner-separator" aria-hidden="true" />
                    <span>{t(`队列 ${runner.queue}`, `queue ${runner.queue}`)}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>

          <div className="operator">
            <span className="operator-avatar" aria-hidden="true">
              {t('林', 'EK')}
            </span>
            <div className="operator-copy">
              <strong>{t('林若云', 'Eli Kwan')}</strong>
              <span>{copy.nav.operatorLabel}</span>
            </div>
            <span className="operator-state" aria-label={copy.nav.operatorOnline}>
              <span className="operator-status" aria-hidden="true" />
              {t('在线', 'online')}
            </span>
          </div>
        </div>
      </aside>
    </>
  )
}
