import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from 'lucide-react'
import { useStudio, useStudioActions, useStudioStore } from '../store'

function toastDurationMs(toast: { tone: string; action?: unknown }): number {
  if (toast.action) return 7000
  return toast.tone === 'error' ? 6000 : 3600
}

function topModalDialog(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  let modalDialogs: HTMLDialogElement[] = []
  try {
    modalDialogs = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog:modal'))
  } catch {
    modalDialogs = []
  }
  if (modalDialogs.length > 0) return modalDialogs[modalDialogs.length - 1]
  const openDialogs = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]'))
  return openDialogs[openDialogs.length - 1] ?? null
}

export default function Toast() {
  const toast = useStudio((state) => state.toast)
  const actions = useStudioActions()
  const store = useStudioStore()
  const toastId = toast?.id ?? null
  const duration = toast ? toastDurationMs(toast) : 0
  const remainingRef = useRef(0)
  const startedAtRef = useRef(0)
  const [hovered, setHovered] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null)
  const paused = hovered || focusWithin

  // Give every fresh toast its full countdown.
  useEffect(() => {
    if (toastId == null) return
    remainingRef.current = duration
  }, [toastId, duration])

  // Auto-dismiss, pausing while hovered or focused (including the action and
  // close buttons) and resuming with the remaining time. Cleanup clears the
  // timer and banks the elapsed time so pausing never shortens the countdown.
  useEffect(() => {
    if (toastId == null || paused) return
    startedAtRef.current = Date.now()
    const timer = window.setTimeout(() => {
      actions.dismissToast()
    }, Math.max(0, remainingRef.current))
    return () => {
      window.clearTimeout(timer)
      const elapsed = Date.now() - startedAtRef.current
      remainingRef.current = Math.max(0, remainingRef.current - elapsed)
    }
  }, [toastId, paused, actions])

  // The toast element unmounts on dismissal, so mouseleave/blur may never fire;
  // reset pause flags so the next toast does not start paused.
  useEffect(() => {
    if (toastId != null) return
    setHovered(false)
    setFocusWithin(false)
  }, [toastId])

  // Native modal dialogs live in the browser top layer, above a toast rendered
  // by the shell. Move the active toast into the topmost modal while one is
  // open so feedback stays readable and its close/action buttons stay clickable.
  useLayoutEffect(() => {
    if (toastId == null) {
      setPortalHost(null)
      return
    }
    const syncHost = () => {
      const next = topModalDialog()
      setPortalHost((current) => (current === next ? current : next))
    }
    syncHost()
    const observer = new MutationObserver(syncHost)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    })
    return () => observer.disconnect()
  }, [toastId])

  if (!toast) return null
  const Icon =
    toast.tone === 'ok'
      ? CircleCheck
      : toast.tone === 'warn'
        ? TriangleAlert
        : toast.tone === 'error'
          ? CircleAlert
          : Info

  const content = (
    <div
      id="toast"
      className="studio-toast"
      role="status"
      aria-live="polite"
      data-tone={toast.tone}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocusWithin(true)}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          setFocusWithin(false)
        }
      }}
    >
      <span className="studio-toast__icon" data-tone={toast.tone}>
        <Icon size={16} aria-hidden="true" />
      </span>
      <span className="studio-toast__body">
        <strong>{toast.title}</strong>
        {toast.detail ? <span>{toast.detail}</span> : null}
      </span>
      {toast.action ? (
        <button
          type="button"
          className="studio-toast__action"
          onClick={() => {
            const action = toast.action
            if (!action) return
            action.onClick()
            // If the action surfaced a replacement toast, leave it visible.
            if (store.getState().toast?.id === toast.id) actions.dismissToast()
          }}
        >
          {toast.action.label}
        </button>
      ) : null}
      <button
        type="button"
        className="icon studio-toast__close"
        aria-label="关闭提示"
        title="关闭"
        onClick={() => actions.dismissToast()}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
  return portalHost ? createPortal(content, portalHost) : content
}
