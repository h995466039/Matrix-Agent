import { X } from 'lucide-react'
import { useLocale } from '../LocaleContext'

interface ToastProps {
  title: string
  detail?: string
  onClose: () => void
}

export function Toast({ title, detail, onClose }: ToastProps) {
  const { copy } = useLocale()

  return (
    <div className="toast" role="status" aria-live="polite">
      <span className="toast-mark" aria-hidden="true" />
      <div className="toast-copy">
        <strong>{title}</strong>
        {detail ? <span>{detail}</span> : null}
      </div>
      <button
        className="icon-button icon-button--small"
        onClick={onClose}
        aria-label={copy.actions.close}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
