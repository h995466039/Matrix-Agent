import {
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from 'react'
import { Loader2, X } from 'lucide-react'
import { rememberTextSelection } from '../shell/utils'

export type CfTone = 'ok' | 'warn' | 'info' | 'muted' | 'danger'

const MODAL_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function modalFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.hidden || element.getAttribute('aria-hidden') === 'true') return false
    if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    if (element.closest('fieldset:disabled')) return false
    const style = window.getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
  })
}

export function CfPill({
  tone = 'muted',
  title,
  children,
}: {
  tone?: CfTone
  title?: string
  children: ReactNode
}) {
  return (
    <span className={`cf-pill cf-pill--${tone}`} title={title}>
      {children}
    </span>
  )
}

export function CfError({
  message,
  summary,
  className = '',
}: {
  message?: string | null
  summary?: string | null
  className?: string
}) {
  if (!message && !summary) return null
  if (!summary || !message || summary === message) {
    return (
      <p className={`cf-error ${className}`.trim()} role="alert">
        {summary ?? message}
      </p>
    )
  }
  return (
    <div className={`cf-error cf-error--detail ${className}`.trim()} role="alert">
      <p className="cf-error-summary">{summary}</p>
      <details className="cf-error-details">
        <summary>错误详情</summary>
        <code>{message}</code>
      </details>
    </div>
  )
}

export function CfLoading({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="cf-loading" role="status">
      <Loader2 size={15} className="page-spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  )
}

export function CfEmpty({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="cf-empty">
      {icon ? <span className="cf-empty-icon">{icon}</span> : null}
      <b>{title}</b>
      {description ? <span>{description}</span> : null}
      {action}
    </div>
  )
}

export interface ModalDialogProps {
  title: ReactNode
  subtitle?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  size?: 'default' | 'wide' | 'narrow'
  busy?: boolean
  className?: string
  labelledBy?: string
}

/** Accessible native modal dialog used for nested task/launch/confirm flows. */
export function ModalDialog({
  title,
  subtitle,
  onClose,
  children,
  footer,
  size = 'default',
  busy = false,
  className = '',
  labelledBy,
}: ModalDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const generatedId = useId()
  const titleId = labelledBy ?? `cf-dialog-title-${generatedId.replace(/[^a-zA-Z0-9_-]/g, '')}`

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const active = document.activeElement
    if (
      active instanceof HTMLElement &&
      active !== element &&
      !element.contains(active)
    ) {
      openerRef.current = active
    }
    const restoreSelection = rememberTextSelection()
    if (!element.open) {
      try {
        element.showModal()
      } catch {
        element.setAttribute('open', '')
      }
    }
    const focusables = modalFocusables(element)
    const initialFocus =
      focusables.find((focusable) => focusable.hasAttribute('data-initial-focus')) ??
      focusables.find((focusable) => focusable.matches('input, select, textarea')) ??
      focusables[0] ??
      element
    initialFocus?.focus({ preventScroll: true })
    return () => {
      if (element.open) {
        try {
          element.close()
        } catch {
          element.removeAttribute('open')
        }
        restoreSelection?.()
      }
      const opener = openerRef.current
      queueMicrotask(() => {
        if (
          opener?.isConnected &&
          !opener.hasAttribute('disabled') &&
          opener.getAttribute('aria-disabled') !== 'true'
        ) {
          opener.focus({ preventScroll: true })
        }
      })
    }
  }, [])

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`cf-dialog cf-dialog--${size} ${className}`.trim()}
      aria-labelledby={titleId}
      aria-modal="true"
      onKeyDown={(event) => {
        if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
        const focusables = modalFocusables(event.currentTarget)
        if (focusables.length === 0) {
          event.preventDefault()
          event.currentTarget.focus({ preventScroll: true })
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const focused = document.activeElement
        if (!(focused instanceof HTMLElement) || !event.currentTarget.contains(focused)) {
          event.preventDefault()
          ;(event.shiftKey ? last : first).focus({ preventScroll: true })
          return
        }
        if (event.shiftKey && focused === first) {
          event.preventDefault()
          last.focus({ preventScroll: true })
        } else if (!event.shiftKey && focused === last) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <header className="cf-dialog-head">
        <div className="cf-dialog-titles">
          <h2 id={titleId}>{title}</h2>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        <button
          type="button"
          className="icon cf-dialog-close"
          aria-label="关闭对话框"
          title="关闭 · Esc"
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="cf-dialog-body">{children}</div>
      {footer ? <footer className="cf-dialog-foot">{footer}</footer> : null}
    </dialog>
  )
}

export interface ConfirmDialogProps {
  title: ReactNode
  message?: ReactNode
  children?: ReactNode
  confirmLabel: string
  cancelLabel?: string
  tone?: 'primary' | 'danger'
  busy?: boolean
  error?: string | null
  errorDetail?: string | null
  onConfirm: () => void
  onClose: () => void
  disabled?: boolean
}

export function ConfirmDialog({
  title,
  message,
  children,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'primary',
  busy = false,
  error,
  errorDetail,
  onConfirm,
  onClose,
  disabled = false,
}: ConfirmDialogProps) {
  return (
    <ModalDialog
      title={title}
      size="narrow"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy} data-initial-focus>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn ${tone === 'danger' ? 'cf-btn-danger' : 'primary'}`}
            onClick={onConfirm}
            disabled={busy || disabled}
          >
            {busy ? <Loader2 size={14} className="page-spin" aria-hidden="true" /> : null}
            {confirmLabel}
          </button>
        </>
      }
    >
      {message ? <div className="cf-confirm-message">{message}</div> : null}
      {children}
      <div className="cf-confirm-feedback" aria-live="polite">
        <CfError summary={error} message={errorDetail} />
      </div>
    </ModalDialog>
  )
}

export function CfField({
  label,
  hint,
  htmlFor,
  error,
  errorId,
  children,
  className = '',
}: {
  label: ReactNode
  hint?: ReactNode
  htmlFor?: string
  error?: ReactNode
  errorId?: string
  children: ReactNode
  className?: string
}) {
  const hasErrorSlot = error !== undefined
  const hasError = Boolean(error)
  return (
    <label
      className={`cf-field${hasError ? ' is-invalid' : ''} ${className}`.trim()}
      htmlFor={htmlFor}
    >
      <span className="cf-field-label">{label}</span>
      {children}
      {hint ? <small className="cf-field-hint">{hint}</small> : null}
      {hasErrorSlot ? (
        <small
          id={errorId}
          className={`cf-field-error${hasError ? ' is-visible' : ''}`}
          aria-live="polite"
          aria-atomic="true"
          role={hasError ? 'alert' : undefined}
        >
          {error || '\u00a0'}
        </small>
      ) : null}
    </label>
  )
}

export function CfStat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="cf-stat">
      <small>{label}</small>
      <b>{value}</b>
      {hint ? <span>{hint}</span> : null}
    </div>
  )
}

export function CfSpinner({ label }: { label?: string }) {
  return (
    <span className="cf-spinner" role="status">
      <Loader2 size={13} className="page-spin" aria-hidden="true" />
      {label ? <span>{label}</span> : null}
    </span>
  )
}
