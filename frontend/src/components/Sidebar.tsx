import {
  FolderGit2,
  Inbox,
  LayoutDashboard,
  MessageSquare,
  Milestone,
  PackageOpen,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  X,
} from 'lucide-react'
import { useRef } from 'react'
import type { Mission, Route, Runner } from '../types'
import { useFocusTrap, useMediaQuery } from '../hooks'
import { useLocale } from '../LocaleContext'
import { BrandMark } from './BrandMark'

interface SidebarProps {
  route: Route
  mission?: Mission
  approvalsCount: number
  inboxCount: number
  runners: Runner[]
  mobileOpen: boolean
  onNavigate: (route: Route) => void
  onCloseMobile: () => void
}

interface NavItem {
  route: Route
  icon: typeof LayoutDashboard
}

const navigationGroups: Array<{
  group: 'operations' | 'governance' | 'platform'
  items: NavItem[]
}> = [
  {
    group: 'operations',
    items: [
      { route: 'overview', icon: LayoutDashboard },
      { route: 'missions', icon: Milestone },
      { route: 'collaboration', icon: MessageSquare },
      { route: 'runs', icon: SquareTerminal },
      { route: 'artifacts', icon: PackageOpen },
    ],
  },
  {
    group: 'governance',
    items: [
      { route: 'approvals', icon: ShieldCheck },
      { route: 'inbox', icon: Inbox },
    ],
  },
  {
    group: 'platform',
    items: [
      { route: 'projects', icon: FolderGit2 },
      { route: 'settings', icon: SlidersHorizontal },
    ],
  },
]

export function Sidebar({
  route,
  mission,
  approvalsCount,
  inboxCount,
  runners,
  mobileOpen,
  onNavigate,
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
          <span className="sidebar-mission-name">
            {missionName ?? t('尚未选择任务', 'No mission selected')}
          </span>
          <span className="sidebar-mission-meta">
            {mission
              ? `${mission.code} · ${projectCount}`
              : t('创建任务后开始调度', 'Create a mission to begin')}
          </span>
        </div>

        <nav className="primary-nav" aria-label={copy.nav.workspaceAria}>
          {navigationGroups.map((group) => (
            <div className="nav-group" key={group.group}>
              <span className="nav-section-label">{copy.nav.groups[group.group]}</span>
              {group.items.map((item) => {
                const Icon = item.icon
                const active = route === item.route
                return (
                  <button
                    key={item.route}
                    className={`nav-link ${active ? 'is-active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onNavigate(item.route)}
                  >
                    <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                    <span>{copy.nav.routes[item.route]}</span>
                    {item.route === 'approvals' && approvalsCount > 0 ? (
                      <span
                        className="nav-badge"
                        aria-label={t(
                          `${approvalsCount} 项待审批`,
                          `${approvalsCount} ${copy.nav.pendingApprovalsLabel}`,
                        )}
                      >
                        {approvalsCount}
                      </span>
                    ) : null}
                    {item.route === 'collaboration' && inboxCount > 0 ? (
                      <span
                        className="nav-badge nav-badge--warning"
                        aria-label={t(
                          `${inboxCount} 项待人工裁决`,
                          `${inboxCount} pending human decisions`,
                        )}
                      >
                        {inboxCount}
                      </span>
                    ) : null}
                    {item.route === 'inbox' && inboxCount > 0 ? (
                      <span
                        className="nav-badge nav-badge--warning"
                        aria-label={t(
                          `${inboxCount} 项待人工裁决`,
                          `${inboxCount} pending human decisions`,
                        )}
                      >
                        {inboxCount}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          ))}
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
