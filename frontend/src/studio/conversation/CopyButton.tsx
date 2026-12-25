import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Check, Copy } from 'lucide-react'
import { copyTextToClipboard } from './clipboard'

export type CopyButtonStatus = 'idle' | 'copied' | 'failed'

export interface CopyButtonProps {
  text: string
  label?: string
  copiedLabel?: string
  failedLabel?: string
  title?: string
  ariaLabel?: string
  className?: string
  iconSize?: number
  disabled?: boolean
  /** Announce state through a hidden polite live region (for inline copy buttons without a toast). */
  announce?: boolean
  dataAction?: string
  onCopied?: () => void
  onFailed?: () => void
}

const RESET_DELAY_MS = 1800

export default function CopyButton({
  text,
  label = '复制',
  copiedLabel = '已复制',
  failedLabel = '复制失败',
  title,
  ariaLabel,
  className,
  iconSize = 14,
  disabled = false,
  announce = false,
  dataAction,
  onCopied,
  onFailed,
}: CopyButtonProps) {
  const [status, setStatus] = useState<CopyButtonStatus>('idle')
  const timerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const runningRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  const statusLabel =
    status === 'copied' ? copiedLabel : status === 'failed' ? failedLabel : label
  const Icon: ReactNode =
    status === 'copied' ? (
      <Check size={iconSize} aria-hidden="true" />
    ) : status === 'failed' ? (
      <AlertTriangle size={iconSize} aria-hidden="true" />
    ) : (
      <Copy size={iconSize} aria-hidden="true" />
    )

  const handleClick = async () => {
    if (disabled || runningRef.current) return
    runningRef.current = true
    try {
      const ok = await copyTextToClipboard(text)
      if (!mountedRef.current) return
      if (ok) {
        setStatus('copied')
        onCopied?.()
      } else {
        setStatus('failed')
        onFailed?.()
      }
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        if (mountedRef.current) setStatus('idle')
      }, RESET_DELAY_MS)
    } finally {
      runningRef.current = false
    }
  }

  const resolvedTitle =
    status === 'failed'
      ? '复制失败，请手动选择文本复制'
      : status === 'copied'
        ? copiedLabel
        : title ?? label

  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled}
        title={resolvedTitle}
        aria-label={ariaLabel ?? label}
        data-status={status}
        data-action={dataAction}
        data-copied={status === 'copied' ? 'true' : undefined}
        onClick={() => void handleClick()}
      >
        {Icon}
        {statusLabel}
      </button>
      {announce ? (
        <span className="conv-sr-only" role="status" aria-live="polite">
          {status === 'copied' ? copiedLabel : status === 'failed' ? failedLabel : ''}
        </span>
      ) : null}
    </>
  )
}
