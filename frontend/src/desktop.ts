// Optional desktop-shell bridge.
//
// The React console runs unchanged in a browser, but every browser-only
// capability is routed through this module so an optional host (for example a
// future Electron/WebView wrapper) can replace it with native shell APIs
// without touching the pages.

export interface DesktopDiagnostics {
  platform?: string
  version?: string
  logDir?: string | null
  backendLog?: string | null
}

export interface RelayDesktopBridge {
  isDesktop: true
  platform?: 'windows' | 'macos' | 'linux' | string
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  requestClose?: () => void
  setBusy?: (busy: boolean) => void
  confirmClose?: () => Promise<boolean>
  cancelClose?: () => void
  onCloseRequested?: (handler: () => void) => () => void
  copyText?: (text: string) => Promise<void>
  saveTextFile?: (name: string, content: string) => Promise<boolean>
  notify?: (title: string, body: string) => void
  diagnostics?: () => Promise<DesktopDiagnostics | null>
}

declare global {
  interface Window {
    relayDesktop?: RelayDesktopBridge
  }
}

export function desktopBridge(): RelayDesktopBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.relayDesktop
}

export function isDesktopShell() {
  return Boolean(desktopBridge()?.isDesktop)
}

export async function copyText(text: string): Promise<void> {
  const bridge = desktopBridge()
  if (bridge?.copyText) {
    await bridge.copyText(text)
    return
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fall through to the selection-based copy path.
  }

  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  const copied = document.execCommand('copy')
  area.remove()
  if (!copied) throw new Error('Clipboard unavailable')
}

export async function readClipboard(): Promise<string> {
  try {
    return (await navigator.clipboard?.readText?.()) ?? ''
  } catch {
    return ''
  }
}

export async function saveTextFile(
  name: string,
  content: string,
): Promise<boolean> {
  const bridge = desktopBridge()
  if (bridge?.saveTextFile) {
    return bridge.saveTextFile(name, content)
  }

  return saveBlob(name, new Blob([content], { type: 'text/plain;charset=utf-8' }))
}

export function saveBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
  return true
}

/**
 * Deliver a real system notification: the desktop host uses Tauri's native
 * notification plugin, the browser falls back to the Notification API only
 * when permission was already granted (otherwise stay silent). Returns whether
 * a notification was actually handed to the OS/browser.
 */
export function notifyHuman(
  title: string,
  body: string,
  onActivate?: () => void,
): boolean {
  const bridge = desktopBridge()
  if (bridge?.notify) {
    try {
      bridge.notify(title, body)
      return true
    } catch {
      // Fall through to the browser implementation.
    }
  }
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return false
  if (Notification.permission !== 'granted') return false
  try {
    const notification = new Notification(title, { body })
    notification.addEventListener('click', () => {
      try {
        window.focus()
        notification.close()
      } catch {
        // Best-effort focus/close.
      }
      onActivate?.()
    })
    return true
  } catch {
    return false
  }
}

/** Subscribe to native close requests that need foreground confirmation. */
export function onDesktopCloseRequested(handler: () => void): () => void {
  const bridge = desktopBridge()
  if (bridge?.onCloseRequested) {
    return bridge.onCloseRequested(handler)
  }
  if (typeof window === 'undefined') return () => {}
  const listener = () => handler()
  window.addEventListener('relay-desktop-close-requested', listener)
  return () => window.removeEventListener('relay-desktop-close-requested', listener)
}

export async function desktopDiagnostics(): Promise<DesktopDiagnostics | null> {
  const bridge = desktopBridge()
  if (!bridge?.diagnostics) return null
  try {
    return await bridge.diagnostics()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ zoom */

export const UI_SCALE_MIN = 0.85
export const UI_SCALE_MAX = 1.35
const UI_SCALE_STEP = 0.05
const UI_SCALE_KEY = 'relay.uiScale'

export function clampUiScale(value: number) {
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, Math.round(value * 100) / 100))
}

export function readStoredUiScale(): number {
  try {
    const raw = Number(window.localStorage.getItem(UI_SCALE_KEY))
    return Number.isFinite(raw) && raw > 0 ? clampUiScale(raw) : 1
  } catch {
    return 1
  }
}

export function applyUiScale(scale: number) {
  const next = clampUiScale(scale)
  document.documentElement.style.setProperty('--ui-scale', String(next))
  document.documentElement.dataset.uiScale = String(next)
  return next
}

export function storeUiScale(scale: number) {
  try {
    window.localStorage.setItem(UI_SCALE_KEY, String(scale))
  } catch {
    // Local persistence is best-effort.
  }
}

/* ------------------------------------------------------------- shell hook */

const SELECTABLE =
  'input, textarea, select, [contenteditable="true"], .selectable, .artifact-code-block, .diff-code, .drawer-raw-logs, .message-card p, pre, code'

function isSelectableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest(SELECTABLE))
}

export interface DesktopShellOptions {
  onFind: () => void
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomReset: () => void
}

const handleContextMenu = (event: MouseEvent) => {
  // The in-app context menu renders in React; the native browser menu is
  // always suppressed. Text fields still opt into copy/paste through it.
  event.preventDefault()
}

const handleSelectStart = (event: Event) => {
  if (!isSelectableTarget(event.target)) event.preventDefault()
}

const handleDragStart = (event: DragEvent) => {
  if (!isSelectableTarget(event.target)) event.preventDefault()
}

const handleAuxClick = (event: MouseEvent) => {
  // Mouse back/forward buttons are browser navigation, not product actions.
  if (event.button === 3 || event.button === 4) event.preventDefault()
}

const handleWheel = (event: WheelEvent) => {
  if (event.ctrlKey) event.preventDefault()
}

let shellInstalled = false

export function installDesktopShell(options: DesktopShellOptions): () => void {
  // Browser users keep native refresh, find, zoom, text selection and context menus.
  // Only an actual embedded host owns those shortcuts.
  if (!isDesktopShell() || shellInstalled) return () => {}
  shellInstalled = true

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform)
  const modifier = isMac ? (event: KeyboardEvent) => event.metaKey : (event: KeyboardEvent) => event.ctrlKey

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    const key = event.key
    const lower = key.toLowerCase()

    // Browser chrome and DevTools never belong to the product surface.
    if (
      key === 'F12' ||
      (modifier(event) && event.shiftKey && ['i', 'j', 'c'].includes(lower)) ||
      (modifier(event) && ['u', 'p', 's', 'r'].includes(lower)) ||
      key === 'F5' ||
      (event.altKey && (key === 'ArrowLeft' || key === 'ArrowRight'))
    ) {
      event.preventDefault()
      event.stopPropagation()
      return
    }

    if (modifier(event) && lower === 'f') {
      event.preventDefault()
      options.onFind()
      return
    }

    if (modifier(event) && ['=', '+', '-', '0'].includes(key)) {
      event.preventDefault()
      if (key === '0') options.onZoomReset()
      else if (key === '-') options.onZoomOut()
      else options.onZoomIn()
    }
  }

  document.addEventListener('keydown', handleKeyDown, true)
  document.addEventListener('contextmenu', handleContextMenu, true)
  document.addEventListener('selectstart', handleSelectStart, true)
  document.addEventListener('dragstart', handleDragStart, true)
  document.addEventListener('auxclick', handleAuxClick, true)
  window.addEventListener('wheel', handleWheel, { passive: false, capture: true })

  return () => {
    shellInstalled = false
    document.removeEventListener('keydown', handleKeyDown, true)
    document.removeEventListener('contextmenu', handleContextMenu, true)
    document.removeEventListener('selectstart', handleSelectStart, true)
    document.removeEventListener('dragstart', handleDragStart, true)
    document.removeEventListener('auxclick', handleAuxClick, true)
    window.removeEventListener('wheel', handleWheel, true)
  }
}

export function nextUiScale(current: number, direction: 1 | -1) {
  const next = clampUiScale(current + direction * UI_SCALE_STEP)
  storeUiScale(next)
  return applyUiScale(next)
}

export function resetUiScale() {
  storeUiScale(1)
  return applyUiScale(1)
}
