import { Inbox, Menu, Plus, Search } from 'lucide-react'
import type { Locale, Route } from '../types'
import { formatClock, formatTimeOfDay } from '../utils'
import { useClock } from '../hooks'
import { useLocale } from '../LocaleContext'

interface TopbarProps {
  route: Route
  context?: string
  inboxCount: number
  onOpenInbox: () => void
  onOpenPalette: () => void
  onNewMission: () => void
  onOpenMobileNav: () => void
  onLocaleChange: (locale: Locale) => void
}

export function Topbar({
  route,
  context,
  inboxCount,
  onOpenInbox,
  onOpenPalette,
  onNewMission,
  onOpenMobileNav,
  onLocaleChange,
}: TopbarProps) {
  const { locale, copy, t } = useLocale()
  const now = useClock()
  const shortcut = navigator.userAgent.includes('Mac') ? '⌘ K' : 'Ctrl K'
  const routeTitle = copy.nav.routes[route]

  return (
    <header className="topbar">
      <div className="topbar-context">
        <button
          className="icon-button topbar-menu"
          onClick={onOpenMobileNav}
          aria-label={copy.nav.openNavAria}
          aria-controls="primary-navigation"
        >
          <Menu size={19} aria-hidden="true" />
        </button>
        <div className="breadcrumb" aria-label={copy.nav.breadcrumbAria}>
          <span className="breadcrumb-root">{copy.meta.appSubtitle}</span>
          <span className="breadcrumb-slash" aria-hidden="true">
            /
          </span>
          <span className="breadcrumb-current">{routeTitle}</span>
          {context && context !== routeTitle ? (
            <>
              <span
                className="breadcrumb-slash breadcrumb-context-slash"
                aria-hidden="true"
              >
                /
              </span>
              <span className="breadcrumb-context">{context}</span>
            </>
          ) : null}
        </div>
      </div>

      <div className="topbar-actions">
        <button
          className={`topbar-inbox ${inboxCount > 0 ? 'has-pending' : ''}`}
          onClick={onOpenInbox}
          aria-label={t(
            `待人工确认 ${inboxCount} 项，打开协作房间`,
            `${inboxCount} pending decisions, open collaboration room`,
          )}
        >
          <Inbox size={15} aria-hidden="true" />
          <span>{t('待确认', 'Inbox')}</span>
          {inboxCount > 0 ? <span className="topbar-inbox__count">{inboxCount}</span> : null}
        </button>

        <button
          className="command-trigger"
          onClick={onOpenPalette}
          aria-label={copy.nav.commandTriggerAria}
        >
          <Search size={15} aria-hidden="true" />
          <span className="command-trigger-label">{copy.nav.commandTrigger}</span>
          <kbd>{shortcut}</kbd>
        </button>

        <div
          className="clock-block"
          aria-label={t(`本地时间 ${formatClock(now)}`, `Local time ${formatClock(now)}`)}
        >
          <span className="mono-label clock-label">{t('本地', 'Local')}</span>
          <time className="clock-time">{formatClock(now)}</time>
        </div>

        <div className="locale-switch" role="group" aria-label={copy.meta.switchLocaleAria}>
          <button
            type="button"
            className={locale === 'zh' ? 'is-active' : ''}
            aria-pressed={locale === 'zh'}
            onClick={() => onLocaleChange('zh')}
          >
            {copy.meta.localeOptionZh}
          </button>
          <button
            type="button"
            className={locale === 'en' ? 'is-active' : ''}
            aria-pressed={locale === 'en'}
            onClick={() => onLocaleChange('en')}
          >
            {copy.meta.localeOptionEn}
          </button>
        </div>

        <div
          className="service-status"
          aria-label={copy.nav.serviceNominalAria}
          data-tooltip={copy.nav.serviceNominal}
          data-tooltip-align="end"
        >
          <span className="service-dot" aria-hidden="true" />
          <span className="service-copy">
            <span className="mono-label service-label">{copy.nav.serviceNominal}</span>
            <span className="service-value">{t('在线', 'Nominal')}</span>
          </span>
        </div>

        <button className="button button--primary new-mission-button" onClick={onNewMission}>
          <Plus size={16} aria-hidden="true" />
          <span>{copy.actions.newMission}</span>
        </button>
      </div>
      <span className="sr-only">
        {t(
          `今天 ${formatTimeOfDay(now)}，本地时间`,
          `Today, ${formatTimeOfDay(now)} local time`,
        )}
      </span>
    </header>
  )
}
