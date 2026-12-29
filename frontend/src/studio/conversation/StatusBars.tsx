import { useEffect, useMemo, useState } from 'react'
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
import { deleteConversationInput } from '../../api'
import { useStudioActions } from '../store'
import { messageSender } from './conversationPresentation'
import { useActionRunner } from '../views/useActionRunner'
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
  const [completedHidden, setCompletedHidden] = useState(false)
  const studio = projection?.studio
  const active = studio?.activeGeneration ?? null
  const latest = studio?.latestGeneration ?? null
  const generation = active ?? latest
  const trackedId = generation?.id ?? null
  const trackedState = active ? active.state : latest?.state ?? null
  useEffect(() => {
    setCompletedHidden(false)
    if (!trackedId || trackedState !== 'completed') return
    // The reply action row keeps regenerate/copy available; auto-collapse the
    // redundant completed status row after a short confirmation window.
    const timer = window.setTimeout(() => setCompletedHidden(true), 5000)
    return () => window.clearTimeout(timer)
  }, [trackedId, trackedState])
  if (!projection || !generation || !tabKey || tabKey.startsWith('draft:')) return null

  const readOnly = isReadOnlyProjection(projection)
  const state: StudioGenerationState = active ? active.state : latest?.state ?? 'unknown'
  if (completedHidden && state === 'completed' && !active) return null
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
  const retryLabel = state === 'failed' || state === 'interrupted' ? '重试' : '重新生成'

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

  const isFailure = state === 'failed' || state === 'interrupted' || state === 'unknown'
  return (
    <div
      className={`conv-genbar${activeLike ? ' conv-genbar--active' : ''}${
        state === 'completed' ? ' conv-genbar--success' : ''
      }${state === 'stopped' ? ' conv-genbar--quiet' : ''}${isFailure ? ' conv-genbar--failure' : ''}`}
      role="status"
      aria-live="polite"
      title={errorMessage && isFailure ? errorMessage : undefined}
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
        {isFailure ? <span className="conv-genbar-hint">详情见下方消息</span> : null}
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
            title={`${retryLabel} · 按原问题和当前快照重新生成最新回答`}
            aria-label={`${retryLabel}（重新生成）`}
            onClick={() => void run('regen')}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {pending === 'regen' ? '生成中…' : retryLabel}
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

const OPEN_QUEUE_STATES = new Set(['accepted', 'queued', 'delivered'])

export function QueueStrip({ projection }: QueueStripProps) {
  const actions = useStudioActions()
  const runner = useActionRunner(() => {
    void actions.refreshProjection()
  })
  const [withdrawn, setWithdrawn] = useState<Set<string>>(() => new Set())
  const inputs = projection?.inputs
  const pending = useMemo(
    () =>
      (inputs ?? []).filter(
        (input) => OPEN_QUEUE_STATES.has(input.state) && !withdrawn.has(input.id),
      ),
    [inputs, withdrawn],
  )
  if (!pending.length) return null
  const replayReadOnly = projection?.replay?.mode === 'replay'
  const canEditConversation =
    !replayReadOnly && projection?.capabilities?.canEdit !== false
  const shown = pending.slice(0, 4)
  const rest = pending.length - shown.length
  const withdraw = (input: (typeof pending)[number]) => {
    if (runner.busy !== null) return
    void runner.run(
      `withdraw:${input.id}`,
      async () => {
        await deleteConversationInput(input.id, input.revision)
        setWithdrawn((prev) => new Set(prev).add(input.id))
        return true
      },
      {
        success: '已撤回排队输入',
        detail: input.body.length > 42 ? `${input.body.slice(0, 42)}…` : input.body,
        error: '撤回失败',
      },
    )
  }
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
      {runner.error ? (
        <div className="conv-queue-error" role="alert">
          {runner.error}
        </div>
      ) : null}
      {shown.map((input, index) => {
        const sender = messageSender(input.author)
        const stateLabel = INPUT_STATE_LABEL[input.state] ?? input.state
        const meta = [
          input.queuePosition != null ? `#${input.queuePosition}` : '',
          ACTION_LABEL[input.requestedAction] ?? input.requestedAction ?? '',
        ]
          .filter(Boolean)
          .join(' · ')
        const busy = runner.busy === `withdraw:${input.id}`
        const withdrawable =
          canEditConversation &&
          input.canEdit !== false &&
          (input.state === 'accepted' || input.state === 'queued')
        return (
          <div className="conv-queue-row" key={input.id}>
            <span className="conv-queue-seq" aria-hidden="true">
              {index + 1}
            </span>
            <span className="conv-queue-body" title={`${sender} · ${input.body}`}>
              {sender !== '我' ? <strong>{sender} · </strong> : null}
              {input.body || '（空输入）'}
            </span>
            {meta ? (
              <small title={meta}>{meta}</small>
            ) : null}
            <span className={`conv-state-badge conv-state-badge--${input.state}`}>
              {stateLabel}
            </span>
            {withdrawable ? (
              <button
                type="button"
                className="conv-queue-withdraw"
                disabled={runner.busy !== null}
                title={
                  replayReadOnly
                    ? '历史回放只读，返回实时后可撤回'
                    : '撤回这条尚未进入执行的排队输入'
                }
                aria-label={`撤回排队输入：${input.body.slice(0, 32)}`}
                onClick={() => withdraw(input)}
              >
                {busy ? '撤回中…' : '撤回'}
              </button>
            ) : null}
          </div>
        )
      })}
      {rest > 0 ? <div className="conv-queue-more">还有 {rest} 条…</div> : null}
    </div>
  )
}
