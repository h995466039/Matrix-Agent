import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStudio } from '../store'
import {
  desktopBridge,
  isDesktopShell,
  notifyHuman,
  onDesktopCloseRequested,
} from '../../desktop'
import {
  DesktopNotificationTracker,
  collectActiveTasks,
  desktopNotificationsEnabled,
} from './desktopActivity'

function isWindowInBackground(): boolean {
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return true
  try {
    return typeof document.hasFocus === 'function' && !document.hasFocus()
  } catch {
    return false
  }
}

/**
 * Desktop shell integration shared by the Studio chrome:
 * - pushes the active generation/attempt summary to the Tauri close gate;
 * - shows the Studio-style close confirmation when a close request arrives
 *   while tasks are running (title bar, PageDialog, Alt+F4, OS close);
 * - emits real system notifications for background task transitions and
 *   clears the unread title marker when the window is focused/clicked.
 */
export function useDesktopActivity() {
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const sending = useStudio((state) => state.sending)
  const activeTab = useStudio((state) => state.activeTab)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const booted = useStudio((state) => state.booted)

  const tasks = useMemo(
    () => collectActiveTasks({ projections, conversations, sending, activeTab }),
    [projections, conversations, sending, activeTab],
  )

  const [closePromptOpen, setClosePromptOpen] = useState(false)
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks

  // Push busy state so Rust can decide whether CloseRequested must be gated.
  useLayoutEffect(() => {
    desktopBridge()?.setBusy?.(tasks.busy)
  }, [tasks.busy])

  useEffect(
    () => () => {
      desktopBridge()?.setBusy?.(false)
    },
    [],
  )

  useEffect(() => {
    const unsubscribe = onDesktopCloseRequested(() => {
      const bridge = desktopBridge()
      if (!tasksRef.current.busy) {
        // The host still had busy=true from a previous tick; let it close.
        if (bridge?.confirmClose) void bridge.confirmClose()
        else bridge?.close?.()
        return
      }
      setClosePromptOpen(true)
    })
    return unsubscribe
  }, [])

  // Tasks finished while the confirmation is visible: drop the stale prompt.
  useEffect(() => {
    if (!closePromptOpen || tasks.busy) return
    setClosePromptOpen(false)
    desktopBridge()?.cancelClose?.()
  }, [closePromptOpen, tasks.busy])

  // Browser fallback: let the browser show its own leave confirmation.
  useEffect(() => {
    if (!tasks.busy || isDesktopShell() || typeof window === 'undefined') return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [tasks.busy])

  const cancelClosePrompt = useCallback(() => {
    setClosePromptOpen(false)
    desktopBridge()?.cancelClose?.()
  }, [])

  const confirmClosePrompt = useCallback(() => {
    setClosePromptOpen(false)
    const bridge = desktopBridge()
    if (bridge?.confirmClose) {
      void bridge.confirmClose().then((closed) => {
        if (!closed) bridge.close?.()
      })
      return
    }
    bridge?.close?.()
  }, [])

  // Background notifications + unread title marker.
  const trackerRef = useRef<DesktopNotificationTracker | null>(null)
  if (!trackerRef.current) trackerRef.current = new DesktopNotificationTracker()
  const [unread, setUnread] = useState(false)
  const baseTitleRef = useRef(
    typeof document === 'undefined' ? '' : document.title.replace(/^●\s*/, ''),
  )

  useEffect(() => {
    if (!booted) return
    const notices =
      trackerRef.current?.sync({ projections, conversations, pendingToolCalls }) ?? []
    if (!notices.length) return
    if (!desktopNotificationsEnabled()) return
    if (!isWindowInBackground()) return
    let delivered = false
    for (const notice of notices) {
      if (notifyHuman(notice.title, notice.body, () => setUnread(false))) {
        delivered = true
      }
    }
    if (delivered) setUnread(true)
  }, [booted, projections, conversations, pendingToolCalls])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const base = baseTitleRef.current
    document.documentElement.dataset.desktopUnread = unread ? 'true' : 'false'
    if (unread) {
      document.title = `● ${base}`
    } else if (document.title.startsWith('● ')) {
      document.title = base
    }
    return () => {
      if (document.title.startsWith('● ')) document.title = base
    }
  }, [unread])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const clear = () => setUnread(false)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') clear()
    }
    window.addEventListener('focus', clear)
    window.addEventListener('pointerdown', clear, true)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', clear)
      window.removeEventListener('pointerdown', clear, true)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return {
    tasks,
    closePromptOpen,
    cancelClosePrompt,
    confirmClosePrompt,
  }
}
