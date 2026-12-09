import {
  Inbox,
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  Plus,
  Search,
  Sun,
} from 'lucide-react'
import type { Locale, Route, ThemeMode } from '../types'
import { formatTimeOfDay } from '../utils'
import { useClock } from '../hooks'
import { useLocale } from '../LocaleContext'

interface TopbarProps {
  route: Route
  context?: string
  inboxCount: number
  theme: ThemeMode
  theater: boolean
  onOpenInbox: () => void
  onOpenPalette: () => void
  onNewMission: () => void
  onOpenMobileNav: () => void
  onLocaleChange: (locale: Locale) => void
  onToggleTheme: () => void
  onToggleTheater: () => void
}

export function Topbar({
  route,
  context,
  inboxCount,
  theme,
  theater,
  onOpenInbox,
  onOpenPalette,
  onNewMission,
  onOpenMobileNav,
  onLocaleChange,
  onToggleTheme,
  onToggleTheater,
}: TopbarProps) {
  const { locale, copy, t } = useLocale()
  const now = useClock()
  const shortcut = navigator.userAgent.includes('Mac') ? '⌘K' : 'Ctrl K'
  const routeTitle = copy.nav.routes[route]

  return (
    <header className="topbar">
      <div className="topbar-context">
        <button
          type="button"
          className="icon-button topbar-mobile-toggle"
          onClick={onOpenMobileNav}
          aria-label={t('打开导航', 'Open navigation')}
        >
          <Menu size={16} aria-hidden="true" />
        </button>
        <div className="breadcrumb" aria-label={copy.nav.breadcrumbAria}>
          <span className="breadcrumb-root">{copy.meta.appSubtitle}</span>
          <span className="breadcrumb-slash" aria-hidden="true">/</span>
          <span className="breadcrumb-current">{routeTitle}</span>
          {context && context !== routeTitle ? (
            <>
              <span className="breadcrumb-slash" aria-hidden="true">/</span>
              <span className="breadcrumb-context">{context}</span>
            </>
          ) : null}
        </div>
      </div>

      <div className="topbar-actions">
        <button
          type="button"
          className="topbar-pill-btn"
          onClick={onOpenPalette}
          aria-label={t('打开命令面板', 'Open command palette')}
        >
          <Search size={13} aria-hidden="true" />
          <span className="topbar-pill-btn__label">{t('命令', 'Command')}</span>
          <kbd>{shortcut}</kbd>
        </button>

        <button
          type="button"
          className={`topbar-pill-btn topbar-inbox ${inboxCount > 0 ? 'has-items' : ''}`}
          onClick={onOpenInbox}
          aria-label={t('待确认收件箱', 'Decision inbox')}
        >
          <Inbox size={13} aria-hidden="true" />
          {inboxCount > 0 ? (
            <span className="topbar-badge topbar-inbox__count">{inboxCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          className="topbar-pill-btn topbar-icon-only"
          onClick={onToggleTheater}
          aria-pressed={theater}
          aria-label={t('切换专注视野', 'Toggle theater mode')}
        >
          {theater ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="topbar-pill-btn topbar-icon-only"
          onClick={onToggleTheme}
          aria-label={t('切换主题', 'Toggle theme')}
        >
          {theme === 'dark' ? <Sun size={13} aria-hidden="true" /> : <Moon size={13} aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="topbar-pill-btn mono topbar-icon-only"
          onClick={() => onLocaleChange(locale === 'zh' ? 'en' : 'zh')}
          aria-label={t('切换语言', 'Switch language')}
        >
          {locale === 'zh' ? copy.meta.localeOptionEn : copy.meta.localeOptionZh}
        </button>

        <button
          type="button"
          className="button button--primary new-mission-button"
          onClick={onNewMission}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{copy.actions.newMission}</span>
        </button>
      </div>

      <span className="sr-only">
        {t(`今天 ${formatTimeOfDay(now)}，本地时间`, `Today, ${formatTimeOfDay(now)} local time`)}
      </span>
    </header>
  )
}
