import { useCallback, useState, type ReactNode } from 'react'
import { p2ErrorText } from './p2Api'
import type { P2Locale } from './p2Api'

export interface P2TabProps {
  locale: P2Locale
  conversationId: string
  conversationRevision: number
  onChanged?: () => void | Promise<void>
}

export interface P2SectionProps {
  locale: P2Locale
  conversationId: string
  projectId: string
  onChanged?: () => void | Promise<void>
}

/** Host refresh callback, never allowed to break panel actions. */
export function useNotify(onChanged?: () => void | Promise<void>): () => void {
  return useCallback(() => {
    if (!onChanged) return
    try {
      void Promise.resolve(onChanged()).catch(() => undefined)
    } catch {
      // ignore host callback failures
    }
  }, [onChanged])
}

export interface ActionState {
  busy: string
  error: string
  notice: string
  setError: (message: string) => void
  setNotice: (message: string) => void
  run: (key: string, action: () => Promise<string | void>) => Promise<void>
}

/** One busy/error/notice slot per section; blocks concurrent mutations. */
export function useAction(locale: P2Locale): ActionState {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const run = useCallback(
    async (key: string, action: () => Promise<string | void>) => {
      if (busy) return
      setBusy(key)
      setError('')
      setNotice('')
      try {
        const message = await action()
        if (message) setNotice(message)
      } catch (caught) {
        setError(p2ErrorText(caught, locale))
      } finally {
        setBusy('')
      }
    },
    [busy, locale],
  )
  return { busy, error, notice, setError, setNotice, run }
}

export function ErrorNotice({ message }: { message: string }) {
  if (!message) return null
  return (
    <div className="studio-p2-error" role="alert">
      {message}
    </div>
  )
}

export function Notice({ message }: { message: string }) {
  if (!message) return null
  return (
    <div className="studio-p2-notice" role="status">
      {message}
    </div>
  )
}

export function Hint({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={className ? `studio-p2-hint ${className}` : 'studio-p2-hint'}>{children}</p>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="studio-p2-field">
      <span>{label}</span>
      {children}
    </label>
  )
}

export function CheckField({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className="studio-p2-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  )
}

export function JsonBlock({ value, label }: { value: unknown; label?: string }) {
  let text: string
  try {
    text = JSON.stringify(value, null, 2) ?? 'null'
  } catch {
    text = String(value)
  }
  return (
    <div className="studio-p2-json">
      {label ? <span className="studio-p2-json-label">{label}</span> : null}
      <pre className="studio-p2-pre">{text}</pre>
    </div>
  )
}

export function LoadingLine({ children }: { children: ReactNode }) {
  return (
    <div className="studio-p2-loading" role="status">
      {children}
    </div>
  )
}
