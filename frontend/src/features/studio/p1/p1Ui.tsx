import { useRef, type ReactNode } from 'react'
import { newIdempotencyKey, type P1Locale } from './p1Api'

export type { P1Locale }

export function t(locale: P1Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

/** Stable Idempotency-Key per identical payload until the request succeeds. */
export function useWriteKey() {
  const ref = useRef<{ sig: string; key: string } | null>(null)
  return {
    keyFor(sig: string): string {
      if (!ref.current || ref.current.sig !== sig) {
        ref.current = { sig, key: newIdempotencyKey('p1') }
      }
      return ref.current.key
    },
    reset(): void {
      ref.current = null
    },
  }
}

export function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

export function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function formatStamp(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function shortHash(value: string | null | undefined): string {
  if (!value) return '—'
  return value.length > 12 ? `${value.slice(0, 12)}…` : value
}

export function prettyJson(value: unknown): string {
  if (value === undefined || value === null) return '—'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? '—'
  } catch {
    return String(value)
  }
}

export function compactPreview(value: string | null | undefined, max = 120): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

export function ErrorNotice({ message }: { message: string }) {
  if (!message) return null
  return (
    <div className="studio-p1-notice studio-p1-notice--error" role="alert">
      {message}
    </div>
  )
}

export function OkNotice({ message }: { message: string }) {
  if (!message) return null
  return (
    <div className="studio-p1-notice studio-p1-notice--ok" role="status">
      {message}
    </div>
  )
}

export function InfoNotice({ children }: { children: ReactNode }) {
  return <div className="studio-p1-notice studio-p1-notice--info">{children}</div>
}

export function LoadingLine({ children }: { children: ReactNode }) {
  return (
    <div className="studio-p1-loading" role="status">
      {children}
    </div>
  )
}

/** Wrapping label field for a single form control. */
export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string
  hint?: string
  children: ReactNode
  className?: string
}) {
  return (
    <label className={`studio-p1-field${className ? ` ${className}` : ''}`}>
      <span className="studio-p1-field-label">{label}</span>
      {children}
      {hint ? <span className="studio-p1-hint">{hint}</span> : null}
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
    <label className="studio-p1-check">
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

export function Section({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string
  subtitle?: string
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="studio-p1-section">
      <header className="studio-p1-section-head">
        <div className="studio-p1-section-copy">
          <h3>{title}</h3>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {actions ? <div className="studio-p1-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  )
}

export function StateBadge({ state }: { state: string }) {
  return <span className="studio-p1-badge">{state}</span>
}
