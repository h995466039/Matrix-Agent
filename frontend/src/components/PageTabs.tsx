import { useLocale } from '../LocaleContext'
import { navGroupForRoute } from '../navigation'
import type { Route } from '../types'

interface PageTabsProps {
  route: Route
  approvalsCount: number
  inboxCount: number
  activeRuns: number
  onNavigate: (route: Route) => void
}

function tabCount(
  route: Route,
  approvalsCount: number,
  inboxCount: number,
  activeRuns: number,
) {
  if (route === 'approvals') return approvalsCount
  if (route === 'inbox') return inboxCount
  if (route === 'runs') return activeRuns
  return 0
}

export function PageTabs({
  route,
  approvalsCount,
  inboxCount,
  activeRuns,
  onNavigate,
}: PageTabsProps) {
  const { copy, t } = useLocale()
  const group = navGroupForRoute(route)
  if (group.routes.length < 2) return null

  return (
    <nav className="page-tabs" aria-label={t('页面分组', 'Page group')}>
      {group.routes.map((item) => {
        const count = tabCount(item, approvalsCount, inboxCount, activeRuns)
        const active = route === item
        return (
          <button
            key={item}
            type="button"
            data-route={item}
            className={`page-tab ${active ? 'is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => onNavigate(item)}
          >
            <span>{copy.nav.routes[item]}</span>
            {count > 0 ? (
              <span
                className={`page-tab__count ${
                  item === 'inbox' || item === 'approvals' ? 'is-warning' : ''
                }`}
                aria-label={t(`${count} 项`, `${count} items`)}
              >
                {count}
              </span>
            ) : null}
          </button>
        )
      })}
    </nav>
  )
}
