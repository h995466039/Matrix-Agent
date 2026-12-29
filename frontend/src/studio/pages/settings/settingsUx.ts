/** Pure helpers shared by the settings UX (safe to import from node tests). */

export interface SettingsSearchItem {
  key: string
  label: string
  keywords: string
}

export interface SettingsSearchGroup<T extends SettingsSearchItem> {
  heading: string
  items: T[]
}

export function normalizeSettingsQuery(query: string): string {
  return query.trim().toLowerCase()
}

export function filterSettingsGroups<T extends SettingsSearchItem>(
  groups: Array<SettingsSearchGroup<T>>,
  query: string,
): Array<SettingsSearchGroup<T>> {
  const normalized = normalizeSettingsQuery(query)
  return groups
    .map((group) => ({
      heading: group.heading,
      items: normalized
        ? group.items.filter((item) =>
            `${item.label} ${item.keywords} ${item.key}`.toLowerCase().includes(normalized),
          )
        : group.items.slice(),
    }))
    .filter((group) => group.items.length > 0)
}

export function countSettingsMatches(groups: Array<{ items: unknown[] }>): number {
  return groups.reduce((total, group) => total + group.items.length, 0)
}

export function formatSettingsSearchStatus(query: string, count: number): string {
  if (!normalizeSettingsQuery(query)) return ''
  return count > 0 ? `${count} 项匹配` : '无匹配'
}

export interface EditableTargetLike {
  tagName?: string
  isContentEditable?: boolean
  getAttribute?: (name: string) => string | null
}

export function isTypingTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const element = target as EditableTargetLike
  const tag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if (element.isContentEditable === true) return true
  if (typeof element.getAttribute === 'function') {
    const editable = element.getAttribute('contenteditable')
    return editable === '' || editable === 'true' || editable === 'plaintext-only'
  }
  return false
}

export interface SettingsSearchShortcutEvent {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: unknown
}

export function isSettingsSearchShortcut(
  event: SettingsSearchShortcutEvent,
  inSettingsNav = false,
): boolean {
  if (event.altKey) return false
  if (isTypingTarget(event.target)) return false
  const key = event.key.toLowerCase()
  // Settings navigation owns a distinct shortcut. Ctrl/Cmd+F stays available
  // to the active settings pane (for example, filtering the shortcut list).
  if (key === 'f' && event.shiftKey && (event.ctrlKey || event.metaKey)) return true
  if (inSettingsNav && key === '/' && !event.shiftKey && !event.ctrlKey && !event.metaKey) return true
  return false
}

export function settingsSearchHitDetail(
  key: string,
  query: string,
  isMac: boolean,
): string {
  if (key !== 'keys') return ''
  const normalized = normalizeSettingsQuery(query)
  if (!normalized) return ''
  if (['发送', 'enter', '回车'].some((term) => normalized.includes(term))) {
    return '发送 Enter'
  }
  if (['插话', 'ctrl enter', 'cmd enter'].some((term) => normalized.includes(term))) {
    return `插话 ${isMac ? '⌘ Enter' : 'Ctrl Enter'}`
  }
  if (['搜索会话', '会话内搜索', 'ctrl f', 'cmd f'].some((term) => normalized.includes(term))) {
    return `会话内搜索 ${isMac ? '⌘ F' : 'Ctrl F'}`
  }
  return ''
}

export const SETTINGS_NAV_WIDTH_MIN = 212
export const SETTINGS_NAV_WIDTH_MAX = 368
export const SETTINGS_BENCH_WIDTH_MIN = 280
export const SETTINGS_BENCH_WIDTH_MAX = 740
export const SETTINGS_NAV_WIDTH_AUTO = 248
export const SETTINGS_BENCH_WIDTH_AUTO = 420
const STUDIO_RAIL_WIDTH = 44
const STUDIO_NAV_PREF_MIN = 244
const STUDIO_NAV_PREF_MAX = 268

export function clampSettingsWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function settingsWidthSliderValue(
  stored: number,
  min: number,
  max: number,
  autoPreview: number,
): number {
  if (Number.isFinite(stored) && stored > 0) return clampSettingsWidth(stored, min, max)
  return clampSettingsWidth(autoPreview, min, max)
}

export function formatSettingsWidth(stored: number): string {
  return Number.isFinite(stored) && stored > 0 ? `${Math.round(stored)} px` : '自动'
}

export interface StudioLayoutInput {
  viewportWidth: number
  navOpen: boolean
  benchOpen: boolean
  narrow: boolean
  compact: boolean
  benchExpanded?: boolean
  navWidth: number
  benchWidth: number
}

export interface StudioLayoutResult {
  navDocked: boolean
  benchDocked: boolean
  minCenter: number
  navLimit: number
  navPreferred: number
  effNav: number
  benchMax: number
  benchPreferred: number
  effBench: number
  navMax: number
  deskWidth: number
  navConstrained: boolean
  benchConstrained: boolean
}

/**
 * Shared by the shell and the layout settings pane. Keeping both consumers on
 * one calculation prevents the settings copy from drifting away from the
 * widths actually used by the docked panes.
 */
export function computeStudioLayout(input: StudioLayoutInput): StudioLayoutResult {
  const viewportWidth = Number.isFinite(input.viewportWidth)
    ? Math.max(0, input.viewportWidth)
    : 1440
  const clampNumber = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, value))
  const navDocked = input.navOpen && !input.narrow
  const benchDocked = input.benchOpen && !input.compact
  const benchExpanded = input.benchExpanded === true && benchDocked
  const minCenter = clampNumber(viewportWidth - 560, 480, 560)
  const navLimit = clampNumber(
    viewportWidth - minCenter - (benchDocked ? SETTINGS_BENCH_WIDTH_MIN : STUDIO_RAIL_WIDTH),
    SETTINGS_NAV_WIDTH_MIN,
    SETTINGS_NAV_WIDTH_MAX,
  )
  const navPreferred =
    Number.isFinite(input.navWidth) && input.navWidth > 0
      ? input.navWidth
      : clampNumber(viewportWidth * 0.18, STUDIO_NAV_PREF_MIN, STUDIO_NAV_PREF_MAX)
  const effNav = Math.round(clampNumber(navPreferred, SETTINGS_NAV_WIDTH_MIN, navLimit))
  const benchMax = Math.min(
    SETTINGS_BENCH_WIDTH_MAX,
    Math.max(
      SETTINGS_BENCH_WIDTH_MIN,
      viewportWidth - (navDocked ? effNav : STUDIO_RAIL_WIDTH) - minCenter,
    ),
  )
  const benchPreferred =
    Number.isFinite(input.benchWidth) && input.benchWidth > 0
      ? input.benchWidth
      : Math.min(SETTINGS_BENCH_WIDTH_AUTO, viewportWidth * 0.3)
  const effBench = Math.round(
    clampNumber(benchPreferred, SETTINGS_BENCH_WIDTH_MIN, benchMax),
  )
  const navMax =
    benchDocked && !benchExpanded
      ? Math.min(navLimit, viewportWidth - minCenter - effBench)
      : navLimit
  const navOccupied = navDocked ? effNav : STUDIO_RAIL_WIDTH
  const benchOccupied = benchDocked ? effBench : STUDIO_RAIL_WIDTH

  return {
    navDocked,
    benchDocked,
    minCenter,
    navLimit,
    navPreferred: Math.round(navPreferred),
    effNav,
    benchMax,
    benchPreferred: Math.round(benchPreferred),
    effBench,
    navMax,
    deskWidth: Math.max(0, Math.round(viewportWidth - navOccupied - benchOccupied)),
    navConstrained: Math.round(navPreferred) > effNav,
    benchConstrained: Math.round(benchPreferred) > effBench,
  }
}

export interface SettingsLookState {
  themeChoice: 'light' | 'dark' | 'system'
  fontScale: 'compact' | 'standard' | 'large'
  reducedMotion: boolean
  wallpaperEnabled?: boolean
  wallpaperOpacity?: number
}

export function isDefaultLookSettings(state: SettingsLookState): boolean {
  return (
    state.themeChoice === 'light' &&
    state.fontScale === 'standard' &&
    !state.reducedMotion &&
    !state.wallpaperEnabled &&
    (state.wallpaperOpacity === undefined || state.wallpaperOpacity === 55)
  )
}

export interface ShortcutEntry {
  name: string
  keys: string[]
  hint?: string
}

export function isMacShortcutPlatform(platform: string, userAgent: string): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(`${platform} ${userAgent}`)
}

export function localizeShortcutKey(key: string, isMac: boolean): string {
  return isMac ? key.replaceAll('Ctrl', '⌘').replaceAll('Alt', '⌥') : key
}

export function filterSettingsShortcuts<T extends ShortcutEntry>(
  items: T[],
  query: string,
  isMac: boolean,
): T[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return items.slice()
  if (normalized.startsWith('/')) {
    return items.filter((item) => item.keys.some((key) => key.startsWith(normalized)))
  }
  return items.filter((item) => {
    const localized = item.keys.map((key) => localizeShortcutKey(key, isMac))
    const haystack = [
      item.name,
      item.hint,
      ...item.keys,
      ...localized,
      item.keys.join('+'),
      localized.join('+'),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(normalized)
  })
}
