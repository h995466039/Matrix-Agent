import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  CircleStop,
  Clock3,
  HelpCircle,
  RefreshCw,
  RotateCcw,
  Square,
} from 'lucide-react'
import type { ConversationProjection, StudioGenerationState } from '../../types'
import { useStudioActions } from '../store'
import {
  ACTION_LABEL,
  GEN_STATE_LABEL,
  INPUT_STATE_LABEL,
  formatDuration,
  isReadOnlyProjection,
} from './helpers'

const NON_TERMINAL_STATES: StudioGenerationState[] = ['queued', 'streaming', 'stopping']
const REGENERABLE_STATES: StudioGenerationState[] = [
  'completed',
  'stopped',
  'failed',
  'interrupted',
]

export interface GenerationBarProps {
  projection: ConversationProjection | null
  tabKey: string | null
}

export function GenerationBar({ projection, tabKey }: GenerationBarProps) {
  const actions = useStudioActions()
  const [pending, setPending] = useState<'stop' | 'regen' | null>(null)
  const studio = projection?.studio
  const active = studio?.activeGeneration ?? null
  const latest = studio?.latestGeneration ?? null
  const generation = active ?? latest
  if (!projection || !generation || !tabKey || tabKey.startsWith('draft:')) return null

  const readOnly = isReadOnlyProjection(projection)
  const state: StudioGenerationState = active ? active.state : latest?.state ?? 'unknown'
  const activeLike = NON_TERMINAL_STATES.includes(state)
  const label = GEN_STATE_LABEL[state] ?? state
  const errorMessage = generation.error?.message?.trim() ?? ''
  const canStop = activeLike && !readOnly
  const canRegenerate =
    !active &&
    !readOnly &&
    Boolean(studio?.canRegenerate) &&
    REGENERABLE_STATES.includes(state)
  const duration =
    state === 'completed' && generation.usage?.generationMs != null
      ? formatDuration(generation.usage.generationMs)
      : ''

  const run = async (kind: 'stop' | 'regen') => {
    if (pending) return
    setPending(kind)
    try {
      if (kind === 'stop') await actions.stopGeneration()
      else await actions.regenerate(generation.id)
    } catch {
      // Store actions already surface errors as toasts.
    } finally {
      setPending(null)
    }
  }

  return (
    <div
      className={`conv-genbar${activeLike ? ' conv-genbar--active' : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className="conv-genbar-main">
        {activeLike ? (
          <span className="spinner" aria-hidden="true" />
        ) : state === 'completed' ? (
          <CheckCircle2 size={14} className="ok" aria-hidden="true" />
        ) : state === 'stopped' ? (
          <CircleStop size={14} className="conv-genbar-icon--warn" aria-hidden="true" />
        ) : state === 'unknown' ? (
          <HelpCircle size={14} className="conv-genbar-icon--warn" aria-hidden="true" />
        ) : (
          <AlertTriangle size={14} className="conv-genbar-icon--warn" aria-hidden="true" />
        )}
        <strong>{label}</strong>
        {errorMessage && (state === 'failed' || state === 'interrupted') ? (
          <span className="ellipsis" title={errorMessage}>
            {errorMessage}
          </span>
        ) : null}
        {duration ? <span className="conv-genbar-meta">用时 {duration}</span> : null}
      </div>
      <div className="conv-genbar-actions">
        {canStop ? (
          <button
            type="button"
            className="conv-stop"
            disabled={pending !== null || state === 'stopping'}
            title="停止生成"
            aria-label="停止生成"
            onClick={() => void run('stop')}
          >
            <Square size={11} aria-hidden="true" />
            {state === 'stopping' || pending === 'stop' ? '停止中…' : '停止'}
          </button>
        ) : null}
        {canRegenerate ? (
          <button
            type="button"
            disabled={pending !== null}
            title="按原问题和当前快照重新生成最新回答"
            aria-label="重新生成"
            onClick={() => void run('regen')}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {pending === 'regen' ? '生成中…' : '重新生成'}
          </button>
        ) : null}
        <button
          type="button"
          className="icon conv-gen-refresh"
          title="刷新会话"
          aria-label="刷新会话"
          onClick={() => void actions.refreshProjection(tabKey)}
        >
          <RefreshCw size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export interface QueueStripProps {
  projection: ConversationProjection | null
}

export function QueueStrip({ projection }: QueueStripProps) {
  const inputs = projection?.inputs
  const pending = useMemo(
    () => (inputs ?? []).filter((input) => input.state !== 'applied'),
    [inputs],
  )
  if (!pending.length) return null
  const shown = pending.slice(0, 4)
  const rest = pending.length - shown.length
  return (
    <div
      className="conv-queue"
      role="status"
      aria-label={`队列与待处理输入 ${pending.length} 条`}
    >
      <div className="conv-queue-head">
        <Clock3 size={12} aria-hidden="true" />
        <span>队列 · {pending.length} 条未应用</span>
      </div>
      {shown.map((input, index) => {
        const stateLabel = INPUT_STATE_LABEL[input.state] ?? input.state
        const meta = [
          input.queuePosition != null ? `#${input.queuePosition}` : '',
          ACTION_LABEL[input.requestedAction] ?? input.requestedAction ?? '',
          input.state === 'rejected' || input.state === 'unknown' ? input.reason ?? '' : '',
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <div className="conv-queue-row" key={input.id}>
            <span className="conv-queue-seq" aria-hidden="true">
              {index + 1}
            </span>
            <span className="conv-queue-body" title={input.body}>
              {input.body || '（空输入）'}
            </span>
            {meta ? (
              <small title={meta}>{meta}</small>
            ) : null}
            <span className={`conv-state-badge conv-state-badge--${input.state}`}>
              {stateLabel}
            </span>
          </div>
        )
      })}
      {rest > 0 ? <div className="conv-queue-more">还有 {rest} 条…</div> : null}
    </div>
  )
}
