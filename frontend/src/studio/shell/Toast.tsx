import { useEffect, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from 'lucide-react'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { reveal } from './motion'

function toastDurationMs(toast: { tone: string; action?: unknown }): number {
  if (toast.action) return 7000
  return toast.tone === 'error' ? 6000 : 3600
}

export default function Toast() {
  const toast = useStudio((state) => state.toast)
  const actions = useStudioActions()
  const store = useStudioStore()
  const ref = useRef<HTMLDivElement | null>(null)
  const toastId = toast?.id ?? null
  const duration = toast ? toastDurationMs(toast) : 0
  const remainingRef = useRef(0)
  const startedAtRef = useRef(0)
  const [hovered, setHovered] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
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

  // Prototype `toast()` uses reveal(el, 'translateY(6px)') with the 360ms ease.
  useEffect(() => {
    if (!toast) return
    reveal(ref.current, 'translateY(6px)', 0, 360)
  }, [toast?.id])

  if (!toast) return null
  const Icon =
    toast.tone === 'ok'
      ? CircleCheck
      : toast.tone === 'warn'
        ? TriangleAlert
        : toast.tone === 'error'
          ? CircleAlert
          : Info

  return (
    <div
      id="toast"
      ref={ref}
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
}
