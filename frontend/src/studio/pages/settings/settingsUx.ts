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

export function isSettingsSearchShortcut(event: SettingsSearchShortcutEvent): boolean {
  if (event.altKey || event.shiftKey) return false
  if (isTypingTarget(event.target)) return false
  const key = event.key.toLowerCase()
  if (key === 'f' && (event.ctrlKey || event.metaKey)) return true
  if (key === '/' && !event.ctrlKey && !event.metaKey) return true
  return false
}

export const SETTINGS_NAV_WIDTH_MIN = 212
export const SETTINGS_NAV_WIDTH_MAX = 368
export const SETTINGS_BENCH_WIDTH_MIN = 340
export const SETTINGS_BENCH_WIDTH_MAX = 740
export const SETTINGS_NAV_WIDTH_AUTO = 248
export const SETTINGS_BENCH_WIDTH_AUTO = 480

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

export interface SettingsLookState {
  themeChoice: 'light' | 'dark' | 'system'
  fontScale: 'compact' | 'standard' | 'large'
  reducedMotion: boolean
}

export function isDefaultLookSettings(state: SettingsLookState): boolean {
  return state.themeChoice === 'system' && state.fontScale === 'standard' && !state.reducedMotion
}

export interface ShortcutEntry {
  name: string
  keys: string[]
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
  return items.filter((item) => {
    const haystack = [
      item.name,
      ...item.keys,
      ...item.keys.map((key) => localizeShortcutKey(key, isMac)),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(normalized)
  })
}
