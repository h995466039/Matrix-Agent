import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { newClientKey } from '../../api'
import { useWindowControls } from '../shell/useWindowControls'
import { newIdempotencyKey, request } from '../../features/studio/p1/p1Api'
import StatusBar from '../shell/StatusBar'
import { useStudioActions } from '../store'

/** Writes that the page-level P1 helper has not wrapped yet (space edit/delete, automation edit/delete). */
export function pageWrite<T>(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  idempotencyKey = newIdempotencyKey('studio-page'),
): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(body ?? {}),
  })
}

export interface PageDialogProps {
  className?: string
  labelledBy?: string
  title?: ReactNode
  children: ReactNode
  /** Overrides the default `actions.closePage` for Escape, backdrop click and the top-right close button. */
  onRequestClose?: () => void
}

/** Full-page modal dialog used by every Studio page (settings, spaces, library, …). */
export function PageDialog({
  className = 'preferences',
  labelledBy = 'prefTitle',
  title,
  children,
  onRequestClose,
}: PageDialogProps) {
  const actions = useStudioActions()
  const ref = useRef<HTMLDialogElement>(null)
  const onRequestCloseRef = useRef(onRequestClose)
  onRequestCloseRef.current = onRequestClose
  const requestClose = useCallback(() => {
    if (onRequestCloseRef.current) onRequestCloseRef.current()
    else actions.closePage()
  }, [actions])

  // Open the modal in a layout effect so the shell's page entrance (also a
  // layout effect) sees `dialog#panel[open]` in the same commit before paint.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const handleCancel = (event: Event) => {
      event.preventDefault()
      requestClose()
    }
    element.addEventListener('cancel', handleCancel)
    if (!element.open) {
      try {
        element.showModal()
      } catch {
        element.setAttribute('open', '')
      }
    }
    return () => {
      element.removeEventListener('cancel', handleCancel)
      if (element.open) element.close()
    }
  }, [requestClose])

  const { onBarDoubleClick, windowControls } = useWindowControls(requestClose)

  return (
    <dialog
      id="panel"
      ref={ref}
      className={className}
      aria-labelledby={labelledBy}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <header
        className="modal-head desktop-title"
        data-tauri-drag-region
        onDoubleClick={onBarDoubleClick}
      >
        <div className="title-left" data-tauri-drag-region>
          <div className="title-brand" data-tauri-drag-region title="Matrix Agent">
            <img
              className="title-logo"
              src="/matrix-agent-mark.svg"
              width={20}
              height={20}
              alt=""
              draggable={false}
            />
            <strong data-tauri-drag-region>Matrix</strong>
          </div>
        </div>
        <h2 id="panel-title" data-tauri-drag-region>
          <span id={labelledBy}>{title}</span>
        </h2>
        <div className="chrome-right" data-tauri-drag-region>
          <button
            type="button"
            className="icon"
            title="返回工作区 · Esc"
            aria-label="返回工作区"
            onClick={requestClose}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
          {windowControls}
        </div>
      </header>
      {children}
      <StatusBar />
    </dialog>
  )
}

export function PrefSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      <div className="pref-group">{children}</div>
    </section>
  )
}

export function PrefRow({
  label,
  description,
  children,
}: {
  label: ReactNode
  description?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="pref-row">
      <div className="stack flex">
        <b>{label}</b>
        {description ? <small>{description}</small> : null}
      </div>
      {children}
    </div>
  )
}

export const PrefSwitch = forwardRef<
  HTMLButtonElement,
  {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
    title?: string
  }
>(function PrefSwitch({ checked, onChange, label, disabled, title }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className="pref-switch"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      title={title ?? label}
      onClick={(event) => {
        event.stopPropagation()
        onChange(!checked)
      }}
    >
      <span />
    </button>
  )
})

export type PillTone = 'ok' | 'warn' | 'muted' | 'info'

export function Pill({ tone = 'muted', title, children }: { tone?: PillTone; title?: string; children: ReactNode }) {
  return (
    <span className={`page-pill page-pill--${tone}`} title={title}>
      {children}
    </span>
  )
}

export function LoadingLine({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="page-loading" role="status">
      <Loader2 className="page-spin" size={15} aria-hidden="true" />
      <span>{label}</span>
    </div>
  )
}

export function ErrorLine({ message }: { message?: string | null }) {
  if (!message) return null
  return (
    <p className="page-notice page-notice--error" role="alert">
      {message}
    </p>
  )
}

export function NoticeLine({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warn' | 'ok'
  children: ReactNode
}) {
  return <p className={`page-notice page-notice--${tone}`}>{children}</p>
}

export interface EmptyStateProps {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}

export function EmptyState({ icon, title, description, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`page-empty ${className}`.trim()}>
      {icon}
      <b>{title}</b>
      {description ? <span>{description}</span> : null}
      {action}
    </div>
  )
}

/** Reuses the same idempotency key while the payload fingerprint is unchanged. */
export function useIdempotencyKey(prefix: string) {
  const ref = useRef<{ fingerprint: string; key: string } | null>(null)
  const keyFor = useCallback(
    (fingerprint: string) => {
      if (!ref.current || ref.current.fingerprint !== fingerprint) {
        ref.current = { fingerprint, key: newClientKey(prefix) }
      }
      return ref.current.key
    },
    [prefix],
  )
  const reset = useCallback(() => {
    ref.current = null
  }, [])
  return { keyFor, reset }
}

export function formatDateTime(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatClock(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

/** Small local boolean state persisted in localStorage; returns [value, setValue]. */
export function usePersistentBoolean(key: string, fallback: boolean): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw === '1') return true
      if (raw === '0') return false
    } catch {
      // storage unavailable
    }
    return fallback
  })
  const update = useCallback(
    (next: boolean) => {
      setValue(next)
      try {
        window.localStorage.setItem(key, next ? '1' : '0')
      } catch {
        // storage unavailable
      }
    },
    [key],
  )
  return [value, update]
}
