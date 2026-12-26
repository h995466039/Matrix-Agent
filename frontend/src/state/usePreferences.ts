import { useEffect, useState } from 'react'
import { applyUiScale, readStoredUiScale } from '../desktop'
import type { ThemeMode } from '../types'

function readStoredTheme(): ThemeMode {
  try {
    return window.localStorage.getItem('relay.theme') === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/**
 * Preference domain: theme, UI scale and the collapsed sidebar, including the
 * persistence and document side effects each one owns.
 */
export function usePreferences() {
  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.innerWidth <= 900
    } catch {
      return false
    }
  })
  const [uiScale, setUiScale] = useState(readStoredUiScale)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // ignore
    }
  }, [theme])

  useEffect(() => {
    applyUiScale(uiScale)
  }, [uiScale])

  return { theme, setTheme, sidebarCollapsed, setSidebarCollapsed, uiScale, setUiScale }
}
