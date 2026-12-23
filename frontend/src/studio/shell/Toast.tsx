import { useEffect } from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from 'lucide-react'
import { useStudio, useStudioActions } from '../store'

export default function Toast() {
  const toast = useStudio((state) => state.toast)
  const actions = useStudioActions()

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => actions.dismissToast(), toast.tone === 'error' ? 6000 : 3600)
    return () => window.clearTimeout(timer)
  }, [toast, actions])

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
    <div id="toast" className="studio-toast" role="status" aria-live="polite" data-tone={toast.tone}>
      <span className="studio-toast__icon" data-tone={toast.tone}>
        <Icon size={16} aria-hidden="true" />
      </span>
      <span className="studio-toast__body">
        <strong>{toast.title}</strong>
        {toast.detail ? <span>{toast.detail}</span> : null}
      </span>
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
