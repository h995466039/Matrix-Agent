export type ThemeChoice = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

export interface ThemeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const THEME_CHOICE_KEY = 'matrix.studio.themeChoice'
export const LEGACY_THEME_KEY = 'relay.theme'
export const STUDIO_PREFS_KEY = 'relay.studio.ui.prefs.v2'
export const DEFAULT_THEME_CHOICE: ThemeChoice = 'light'

/** Monaco and xterm draw their own text outside the CSS cascade. */
export function studioCodeFont(): string {
  const fonts = getComputedStyle(document.documentElement).getPropertyValue('--studio-code-font')
  return fonts.trim().replace(/\s+/g, ' ') || 'monospace'
}

export function parseThemeChoice(value: unknown): ThemeChoice | null {
  return value === 'light' || value === 'dark' || value === 'system' ? value : null
}

export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): ResolvedTheme {
  if (choice === 'system') return prefersDark ? 'dark' : 'light'
  return choice
}

function parseLegacyTheme(value: unknown): ResolvedTheme | null {
  return value === 'light' || value === 'dark' ? value : null
}

function parsePrefsTheme(raw: string | null): ResolvedTheme | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parseLegacyTheme((parsed as Record<string, unknown>).theme)
  } catch {
    return null
  }
}

export function readThemeChoiceFromStorage(storage: ThemeStorage | null): ThemeChoice | null {
  if (!storage) return null
  try {
    return parseThemeChoice(storage.getItem(THEME_CHOICE_KEY))
  } catch {
    return null
  }
}

export function writeThemeChoiceToStorage(
  storage: ThemeStorage | null,
  choice: ThemeChoice,
): void {
  if (!storage) return
  try {
    storage.setItem(THEME_CHOICE_KEY, choice)
  } catch {
    // storage unavailable
  }
}

/** Resolve an old install (no explicit choice key) from legacy effective-theme keys. */
export function readLegacyThemeFromStorage(storage: ThemeStorage | null): ResolvedTheme | null {
  if (!storage) return null
  try {
    const prefs = parsePrefsTheme(storage.getItem(STUDIO_PREFS_KEY))
    if (prefs) return prefs
    return parseLegacyTheme(storage.getItem(LEGACY_THEME_KEY))
  } catch {
    return null
  }
}

/**
 * The explicit choice is the source of truth. Legacy installs without it keep
 * their previously effective theme; fresh installs default to light.
 */
export function resolveInitialThemeChoice(storage: ThemeStorage | null): ThemeChoice {
  return (
    readThemeChoiceFromStorage(storage) ??
    readLegacyThemeFromStorage(storage) ??
    DEFAULT_THEME_CHOICE
  )
}

function safeStorage(): ThemeStorage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

function prefersDarkScheme(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

function colorSchemeMedia(): MediaQueryList | null {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
    return window.matchMedia('(prefers-color-scheme: dark)')
  } catch {
    return null
  }
}

export function applyResolvedTheme(theme: ResolvedTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.theme = theme
  try {
    root.style.colorScheme = theme
  } catch {
    // ignore incomplete DOM stubs
  }
}

type ThemeListener = () => void

let initialized = false
let currentChoice: ThemeChoice = DEFAULT_THEME_CHOICE
let currentTheme: ResolvedTheme = 'light'
let media: MediaQueryList | null = null
let mediaListener: (() => void) | null = null
const listeners = new Set<ThemeListener>()

function notifyThemeListeners(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // a broken listener must not stop theme propagation
    }
  }
}

function ensureInitialized(): void {
  if (initialized) return
  initialized = true
  const storage = safeStorage()
  currentChoice = resolveInitialThemeChoice(storage)
  currentTheme = resolveTheme(currentChoice, prefersDarkScheme())
  media = colorSchemeMedia()
  if (media) {
    mediaListener = () => {
      if (currentChoice !== 'system') return
      const next = resolveTheme('system', Boolean(media?.matches))
      if (next === currentTheme) return
      currentTheme = next
      applyResolvedTheme(next)
      notifyThemeListeners()
    }
    try {
      media.addEventListener('change', mediaListener)
    } catch {
      try {
        media.addListener(mediaListener)
      } catch {
        // no system listener available
      }
    }
  }
  applyResolvedTheme(currentTheme)
}

/** Run before React renders so the first frame already has the resolved theme. */
export function initTheme(): ResolvedTheme {
  ensureInitialized()
  return currentTheme
}

export function getThemeChoice(): ThemeChoice {
  ensureInitialized()
  return currentChoice
}

export function getResolvedTheme(): ResolvedTheme {
  ensureInitialized()
  return currentTheme
}

export function subscribeTheme(listener: ThemeListener): () => void {
  ensureInitialized()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Persist an explicit choice or `system`. System mode follows the OS live while
 * keeping the choice itself persisted so it survives restarts.
 */
export function setStoredThemeChoice(choice: ThemeChoice): ResolvedTheme {
  ensureInitialized()
  const nextChoice = parseThemeChoice(choice)
  if (!nextChoice) return currentTheme
  const choiceChanged = currentChoice !== nextChoice
  currentChoice = nextChoice
  writeThemeChoiceToStorage(safeStorage(), nextChoice)
  const nextTheme = resolveTheme(nextChoice, prefersDarkScheme())
  const themeChanged = nextTheme !== currentTheme
  currentTheme = nextTheme
  if (choiceChanged || themeChanged) {
    applyResolvedTheme(nextTheme)
    notifyThemeListeners()
  }
  return currentTheme
}

export function resetThemeControllerForTests(): void {
  if (media && mediaListener) {
    try {
      media.removeEventListener('change', mediaListener)
    } catch {
      try {
        media.removeListener(mediaListener)
      } catch {
        // ignore
      }
    }
  }
  media = null
  mediaListener = null
  listeners.clear()
  initialized = false
  currentChoice = DEFAULT_THEME_CHOICE
  currentTheme = 'light'
}
