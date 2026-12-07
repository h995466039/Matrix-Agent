import { AlertTriangle, Check, ChevronRight, Pause, Play, Send, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocale } from '../LocaleContext'
import type { Capability, Run } from '../types'
import {
  formatElapsed,
  formatEngineOutputLine,
  formatTimestamp,
  getStepProgressCounts,
} from '../utils'
import { HarnessTag } from './HarnessTag'
import { StatusPill } from './StatusPill'

interface LivePanelProps {
  run: Run
  onOpenRun: (runId: string) => void
  onGuide: (runId: string, message: string) => void
  onTogglePause: (runId: string) => void
  onCancel: (runId: string) => void
}

const controlCapabilities: Capability[] = ['guide', 'pause', 'cancel']
const signalBars = [32, 54, 36, 72, 48, 88, 44, 62, 34, 78, 51, 68, 39, 58, 31, 83]

export function LivePanel({
  run,
  onOpenRun,
  onGuide,
  onTogglePause,
  onCancel,
}: LivePanelProps) {
  const { locale, copy, t } = useLocale()
  const [message, setMessage] = useState('')
  const [signalSent, setSignalSent] = useState(false)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const keepRunRef = useRef<HTMLButtonElement>(null)
  const confirmTitleId = `live-cancel-${run.id}`

  useEffect(() => {
    setMessage('')
    setSignalSent(false)
    setConfirmingCancel(false)
  }, [run.id])

  useEffect(() => {
    if (confirmingCancel) keepRunRef.current?.focus()
  }, [confirmingCancel])

  const canGuide =
    run.capabilities.includes('guide') && !['passed', 'canceled', 'failed'].includes(run.state)
  const canPause =
    run.capabilities.includes('pause') && ['running', 'paused'].includes(run.state)
  const canCancel =
    run.capabilities.includes('cancel') &&
    !['passed', 'canceled', 'failed'].includes(run.state)
  const task = locale === 'zh' ? run.task : run.taskEn
  const phase = locale === 'zh' ? run.phase : run.phaseEn
  const currentActivity =
    locale === 'zh' ? run.currentActivity : run.currentActivityEn
  const progress = getStepProgressCounts(run.steps)
  const activeStep = progress.activeLabel
    ? locale === 'zh'
      ? progress.activeLabel
      : progress.activeLabelEn
    : null
  const recentEvents = run.events.slice(-4).reverse()

  const sendGuide = () => {
    const clean = message.trim()
    if (!clean || !canGuide) return
    onGuide(run.id, clean)
    setMessage('')
    setSignalSent(true)
  }

  const confirmCancel = () => {
    if (!canCancel) return
    onCancel(run.id)
    setConfirmingCancel(false)
  }

  return (
    <section
      className={`live-panel live-panel--${run.state}`}
      aria-labelledby="live-panel-title"
    >
      <div className="live-signal-rail" aria-hidden="true">
        <span />
      </div>

      <header className="live-panel-header">
        <div>
          <span className="panel-kicker">{t('运行级观测', 'Run observability')}</span>
          <h2 id="live-panel-title">{copy.overview.livePanelTitle}</h2>
        </div>
        <StatusPill state={run.state} />
      </header>

      <div className="live-run-line">
        <span className="live-run-id">{run.id}</span>
        <span>{run.projectCode}</span>
        <span className="meta-separator" aria-hidden="true">
          /
        </span>
        <span>{run.projectName}</span>
        <span className="live-run-line-spacer" />
        <span className="mono live-elapsed">{formatElapsed(run.elapsedSeconds)}</span>
      </div>

      <div className="live-task-block">
        <div className="live-waveform" aria-hidden="true">
          {signalBars.map((height, index) => (
            <span key={index} style={{ height: `${height}%` }} />
          ))}
        </div>
        <h3>{task}</h3>
        <div className="live-task-meta">
          <HarnessTag harness={run.harness} />
          <span className="meta-separator" aria-hidden="true">
            ·
          </span>
          <span>{phase}</span>
        </div>
      </div>

      <div className="live-activity-block">
        <span className="mono-label">{t('当前活动', 'Current activity')}</span>
        <p>{currentActivity}</p>
      </div>

      <div className={`live-output-block ${run.stalled ? 'is-stalled' : ''}`}>
        <div className="live-output-head">
          <span className="mono-label">{t('最近输出', 'Latest output')}</span>
          <span className="mono">
            {run.stalled
              ? t(`已 ${run.idleSeconds ?? 0}s 无输出`, `No output for ${run.idleSeconds ?? 0}s`)
              : run.lastOutputAt
                ? t('实时回显', 'Live')
                : t('等待引擎输出…', 'Waiting for engine output…')}
          </span>
        </div>
        <pre className="live-output-line">
          {formatEngineOutputLine(run.lastOutput, locale)}
        </pre>
      </div>

      {['passed', 'completed', 'failed', 'canceled'].includes(run.state) &&
      run.result.summary ? (
        <div
          className={`live-failure is-${run.state}`}
          role={run.state === 'failed' ? 'alert' : 'status'}
        >
          {run.state === 'failed' ? (
            <AlertTriangle size={14} aria-hidden="true" />
          ) : (
            <Check size={14} aria-hidden="true" />
          )}
          <span>{run.result.summary}</span>
        </div>
      ) : null}

      <div className="live-readouts" aria-label={t('运行证据读数', 'Run evidence readouts')}>
        <span>
          <strong>{run.evidence.testsPassed}</strong>
          <span>{copy.drawer.labels.testsPassed}</span>
        </span>
        <span className={run.evidence.testsFailed > 0 ? 'is-coral' : ''}>
          <strong>{run.evidence.testsFailed}</strong>
          <span>{copy.drawer.labels.testsFailed}</span>
        </span>
        <span>
          <strong>{run.evidence.filesTouched}</strong>
          <span>{copy.drawer.labels.filesTouched}</span>
        </span>
        <span>
          <strong className="mono">{run.evidence.commit.sha}</strong>
          <span>{copy.drawer.labels.commit}</span>
        </span>
      </div>

      <div className="live-step-block">
        <div className="live-step-head">
          <span className="mono-label">{copy.overview.stepProgressSummary}</span>
          <span className="mono">
            {progress.done}/{progress.total}
          </span>
        </div>
        <div
          className="live-step-track"
          role="progressbar"
          aria-label={copy.overview.stepProgressSummary}
          aria-valuemin={0}
          aria-valuemax={Math.max(progress.total, 1)}
          aria-valuenow={progress.done}
        >
          {run.steps.length > 0 ? (
            run.steps.slice(0, 8).map((step) => (
              <span
                className={`live-step-tick live-step-tick--${step.state}`}
                key={step.id}
                data-tooltip={locale === 'zh' ? step.label : step.labelEn}
              />
            ))
          ) : (
            <span className="live-step-tick live-step-tick--pending" />
          )}
        </div>
        <p className="live-step-focus">
          {activeStep ??
            (progress.total > 0 &&
            progress.done === progress.total &&
            (run.state === 'passed' || run.state === 'completed')
              ? copy.overview.allStepsDone
              : currentActivity || copy.overview.pendingStart)}
        </p>
      </div>

      <div className="live-events">
        <div className="live-events-head">
          <span className="mono-label">{t('最近事件', 'Recent events')}</span>
          <button className="text-button" onClick={() => onOpenRun(run.id)}>
            {copy.actions.inspect}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
        {recentEvents.length > 0 ? (
          <ol className="live-event-list">
            {recentEvents.map((event) => (
              <li key={event.id}>
                <span
                  className={`event-kind-mark event-kind-mark--${event.kind}`}
                  aria-hidden="true"
                />
                <time className="mono">{formatTimestamp(event.time, locale)}</time>
                <span className="live-event-copy">
                  <strong>{locale === 'zh' ? event.text : event.textEn}</strong>
                  <span>
                    <span className="live-event-kind">
                      {copy.eventKinds[event.kind]}
                    </span>
                    {event.detail
                      ? ` · ${locale === 'zh' ? event.detail : event.detailEn ?? event.detail}`
                      : ''}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <div className="live-events-empty">
            <strong>{copy.emptyStates.events.title}</strong>
            <span>{copy.emptyStates.events.description}</span>
          </div>
        )}
      </div>

      <form
        className="live-guide"
        onSubmit={(event) => {
          event.preventDefault()
          sendGuide()
        }}
      >
        <label htmlFor={`live-guide-${run.id}`}>{copy.actions.guide}</label>
        <div className="live-guide-row">
          <input
            id={`live-guide-${run.id}`}
            className="input"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={
              canGuide
                ? copy.overview.guidePlaceholder
                : copy.tooltips.guideUnsupported
            }
            disabled={!canGuide}
            autoComplete="off"
          />
          <button
            type="submit"
            className="button button--primary button--sm live-send-button"
            disabled={!canGuide || !message.trim()}
            data-tooltip={canGuide ? copy.tooltips.guideSupported : copy.tooltips.guideUnsupported}
          >
            <Send size={14} aria-hidden="true" />
            {copy.actions.sendGuidance}
          </button>
        </div>
        <span className="live-guide-hint">{copy.drawer.controls.guideHint}</span>
      </form>

      {signalSent ? (
        <p className="live-signal-feedback" role="status">
          <Check size={14} aria-hidden="true" />
          {t(
            `信号已发送至 ${run.harness} · 已写入运行活动`,
            `Signal sent to ${run.harness} · added to run activity`,
          )}
        </p>
      ) : null}

      <div className="live-capabilities" aria-label={copy.drawer.labels.capabilities}>
        {controlCapabilities.map((capability) => {
          const supported = run.capabilities.includes(capability)
          return (
            <span
              className={supported ? 'live-capability is-supported' : 'live-capability'}
              key={capability}
              data-tooltip={
                capability === 'guide'
                  ? supported
                    ? copy.tooltips.guideSupported
                    : copy.tooltips.guideUnsupported
                  : capability === 'pause'
                    ? copy.tooltips.pauseUnsupported
                    : supported
                      ? copy.tooltips.cancelSupported
                      : copy.tooltips.cancelUnsupported
              }
            >
              {supported ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <X size={12} aria-hidden="true" />
              )}
              {copy.capabilities[capability]}
            </span>
          )
        })}
      </div>

      {confirmingCancel ? (
        <div
          className="live-cancel-confirm"
          role="group"
          aria-labelledby={confirmTitleId}
        >
          <div>
            <strong id={confirmTitleId}>{copy.drawer.controls.cancelConfirmTitle}</strong>
            <p>{copy.drawer.controls.cancelConfirmBody}</p>
          </div>
          <div className="live-cancel-actions">
            <button
              ref={keepRunRef}
              type="button"
              className="button button--ghost button--sm"
              onClick={() => setConfirmingCancel(false)}
            >
              {copy.actions.keepRunning}
            </button>
            <button
              type="button"
              className="button button--danger button--sm"
              onClick={confirmCancel}
            >
              {copy.actions.confirmCancel}
            </button>
          </div>
        </div>
      ) : null}

      <footer className="live-controls">
        <button
          type="button"
          className="button button--secondary button--sm"
          onClick={() => onTogglePause(run.id)}
          disabled={!canPause}
          data-tooltip={canPause ? copy.drawer.controls.pauseHint : copy.tooltips.pauseUnsupported}
        >
          {run.state === 'paused' ? (
            <Play size={14} aria-hidden="true" />
          ) : (
            <Pause size={14} aria-hidden="true" />
          )}
          {run.state === 'paused' ? copy.actions.resume : copy.actions.pause}
        </button>
        <button
          type="button"
          className="button button--ghost button--sm live-cancel-button"
          onClick={() => setConfirmingCancel((current) => !current)}
          disabled={!canCancel}
          data-tooltip={canCancel ? copy.tooltips.cancelSupported : copy.tooltips.cancelUnsupported}
          aria-expanded={confirmingCancel}
          aria-controls={confirmingCancel ? confirmTitleId : undefined}
        >
          <Square size={13} aria-hidden="true" />
          {copy.actions.cancel}
        </button>
        <span className="live-controls-spacer" />
        <button
          type="button"
          className="text-button live-open-button"
          onClick={() => onOpenRun(run.id)}
        >
          {copy.actions.openDrawer}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </footer>
    </section>
  )
}
