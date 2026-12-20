import { AlertTriangle, CheckCircle2, Clock3, Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useLocale } from '../../LocaleContext'
import type { Run, RunFinalizationState } from '../../types'
import { formatTimestamp } from '../../utils'
import { apiErrorMessage } from '../../api'
import { finalizationLabel } from './finalizationModel'
import '../../styles/finalization.css'

function StateIcon({ state }: { state: RunFinalizationState }) {
  if (state === 'running' || state === 'pending') return <Loader2 size={13} className="spin" aria-hidden="true" />
  if (state === 'retrying') return <AlertTriangle size={13} aria-hidden="true" />
  return <CheckCircle2 size={13} aria-hidden="true" />
}

export function RunFinalizationBadge({
  run,
  showCompleted = false,
}: {
  run: Pick<Run, 'finalization'>
  showCompleted?: boolean
}) {
  const { locale } = useLocale()
  const finalization = run.finalization
  if (!finalization || (finalization.state === 'completed' && !showCompleted)) return null
  const label = finalizationLabel(finalization.state, locale)
  return (
    <span
      className="run-finalization-badge"
      data-state={finalization.state}
      title={finalization.lastError}
      aria-label={label}
    >
      <StateIcon state={finalization.state} />
      {label}
    </span>
  )
}

export function RunFinalizationNotice({
  run,
  onRetry,
  busy = false,
}: {
  run: Pick<Run, 'id' | 'finalization'>
  onRetry?: (runId: string) => Promise<void>
  busy?: boolean
}) {
  const { t, locale } = useLocale()
  const [retrying, setRetrying] = useState(false)
  const [error, setError] = useState('')
  const finalization = run.finalization
  if (!finalization || finalization.state === 'completed') return null

  const retry = async () => {
    if (!onRetry || retrying || busy) return
    setRetrying(true)
    setError('')
    try {
      await onRetry(run.id)
    } catch (cause) {
      setError(apiErrorMessage(cause, locale))
    } finally {
      setRetrying(false)
    }
  }

  const attempts = finalization.attempts > 0
    ? t(`已尝试 ${finalization.attempts} 次`, `Attempt ${finalization.attempts}`)
    : t('等待首次归档', 'Waiting for first attempt')

  return (
    <section
      className="run-finalization-notice"
      data-state={finalization.state}
      role={finalization.state === 'retrying' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <header>
        <span className="run-finalization-icon"><StateIcon state={finalization.state} /></span>
        <div>
          <strong>{finalizationLabel(finalization.state, locale)}</strong>
          <small>{attempts}</small>
        </div>
        {onRetry && finalization.state === 'retrying' && (
          <button
            type="button"
            className="ins-btn ins-btn--retry"
            disabled={busy || retrying}
            onClick={() => void retry()}
          >
            {retrying ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
            {t('立即重试', 'Retry now')}
          </button>
        )}
      </header>
      <p>
        {finalization.state === 'retrying'
          ? t(
              onRetry
                ? '引擎已经结束，但协作结果与交付证据还没有完成归档。系统会自动重试，也可以立即手动重试。'
                : '引擎已经结束，但协作结果与交付证据还没有完成归档。系统会自动重试；打开本轮记录可立即重试。',
              onRetry
                ? 'The engine has finished, but collaboration results and delivery evidence are not archived yet. Matrix Agent retries automatically, or you can retry now.'
                : 'The engine has finished, but collaboration results and delivery evidence are not archived yet. Matrix Agent retries automatically; open this turn to retry now.',
            )
          : t(
              '引擎已经结束，Matrix Agent 正在整理最终结论、交接内容和交付证据，此状态会自动更新。',
              'The engine has finished. Matrix Agent is assembling the final summary, handoffs and delivery evidence; this status updates automatically.',
            )}
      </p>
      {finalization.lastError && (
        <div className="run-finalization-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <div>
            <small>{t('上次失败原因', 'Last failure')}</small>
            <code>{finalization.lastError}</code>
          </div>
        </div>
      )}
      {finalization.nextRetryAt && (
        <p className="run-finalization-retry">
          <Clock3 size={13} aria-hidden="true" />
          {t('下次自动重试', 'Next automatic retry')}: {formatTimestamp(finalization.nextRetryAt, locale)}
        </p>
      )}
      {error && <p className="run-finalization-error" role="alert">{error}</p>}
    </section>
  )
}
