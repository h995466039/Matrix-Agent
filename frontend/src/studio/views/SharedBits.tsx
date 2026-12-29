import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CirclePause,
  CirclePlay,
  LoaderCircle,
  MessageSquare,
  Pause,
  Play,
  Send,
  Square,
  Wrench,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import {
  newIdempotencyKey,
  performConversationAction,
} from '../../features/studio/p1/p1Api'
import {
  activeAttempts,
  decisionKindLabel,
  findingLabel,
  formatDateTime,
  holdIdFor,
  isPausedConversation,
  isReadOnlyConversation,
  recoveryReviewLabel,
  recoveryReviewTone,
  shortHash,
  shortId,
  type Tone,
} from './viewUtils'
import { useActionRunner } from './useActionRunner'
import {
  buildDecideAction,
  decisionChoices,
  type ApprovalDecisionValue,
} from './decisionActions'
import { useRecoveryFocus } from './reviewFocus'
import { prefersReducedMotion } from '../shell/motion'

export function LocalTime({ value }: { value: string }) {
  const date = new Date(value)
  const title = Number.isFinite(date.getTime())
    ? date.toLocaleString('zh-CN', { dateStyle: 'long', timeStyle: 'long' })
    : value
  return <time className="ev-muted" dateTime={value} title={title}>{formatDateTime(value)}</time>
}

export function ToneBadge({
  tone,
  children,
  icon,
  title,
  className,
}: {
  tone: Tone
  children: ReactNode
  icon?: ReactNode
  title?: string
  className?: string
}) {
  return (
    <span className={`ev-badge ev-tone--${tone}${className ? ` ${className}` : ''}`} title={title}>
      {icon}
      {children}
    </span>
  )
}

export function ProjectChip({ code, tone }: { code: string; tone?: 'blue' | 'lilac' | 'green' | 'muted' }) {
  return <span className={`ev-project-chip${tone ? ` ev-project-chip--${tone}` : ''}`}>{code}</span>
}

export function ProgressBar({
  value,
  tone = 'ok',
  animated = false,
  label,
}: {
  value: number
  tone?: 'ok' | 'active' | 'warn' | 'error' | 'idle'
  animated?: boolean
  label?: string
}) {
  const width = Math.max(0, Math.min(100, value))
  const empty = width === 0
  return (
    <div
      className={`ev-progress ev-progress--${tone}${animated ? ' ev-progress--animated' : ''}${animated && empty ? ' ev-progress--empty' : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(width)}
    >
      <i style={{ transform: `scaleX(${width / 100})` }} />
      {animated && empty ? <span className="ev-progress__activity-dot" aria-hidden="true" /> : null}
    </div>
  )
}

export function SectionCard({
  title,
  icon,
  extra,
  children,
  className,
  actions,
}: {
  title: ReactNode
  icon?: ReactNode
  extra?: ReactNode
  children: ReactNode
  className?: string
  actions?: ReactNode
}) {
  return (
    <section className={`ev-card${className ? ` ${className}` : ''}`}>
      <header className="ev-card-head">
        <div className="ev-card-title">
          {icon ? <span className="ev-card-icon">{icon}</span> : null}
          <h3>{title}</h3>
          {extra ? <span className="ev-card-extra">{extra}</span> : null}
        </div>
        {actions ? <div className="ev-card-actions">{actions}</div> : null}
      </header>
      <div className="ev-card-body">{children}</div>
    </section>
  )
}

export function EmptyCard({
  icon,
  title,
  hint,
  children,
  compact = false,
}: {
  icon: ReactNode
  title: string
  hint?: string
  children?: ReactNode
  compact?: boolean
}) {
  return (
    <div className={`ev-empty${compact ? ' ev-empty--compact' : ''}`}>
      <span className="ev-empty-icon">{icon}</span>
      <strong>{title}</strong>
      {hint ? <p>{hint}</p> : null}
      {children}
    </div>
  )
}

/** Dispatch / run / cancel controls shared by the team views and the workbench. */
export function RunControls({
  projection,
  conversationId,
  onChanged,
  compact = false,
}: {
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
  compact?: boolean
}) {
  const runner = useActionRunner(onChanged)
  if (!projection || !conversationId) return null
  const revision = projection.conversation.revision
  const capabilities = projection.capabilities
  const readOnly = isReadOnlyConversation(projection)
  const replayReadOnly = projection.replay?.mode === 'replay'
  const readOnlyReason = replayReadOnly ? '历史回放 · 只读' : '会话已取消或归档，只读'
  const paused = isPausedConversation(projection)
  const holdId = holdIdFor(projection)
  const acting = activeAttempts(projection)
  const activeIds = acting.map((attempt) => attempt.id)
  const busy = runner.busy !== null
  const conversationState = projection.conversation.state
  const terminal =
    conversationState === 'canceled' || conversationState === 'archived'
  const phaseLabel = projection.phaseLabel || projection.phase
  const terminalLabel = conversationState === 'canceled' ? '已取消' : '已归档'
  const terminalHistoryLabel =
    conversationState === 'canceled' ? '取消前阶段' : '归档前阶段'
  const statusDotClass = terminal || replayReadOnly
    ? ' is-idle'
    : paused
      ? ' is-warn'
      : acting.length
        ? ' is-live'
        : ''

  const pauseReason = paused
    ? '调度已暂缓，需先恢复调度'
    : readOnly
      ? readOnlyReason
      : capabilities?.canPause === false
        ? capabilities.reason || '当前状态不可暂缓调度'
        : null
  const resumeReason = !holdId
    ? '当前没有可解除的暂缓记录'
    : readOnly
      ? readOnlyReason
      : capabilities?.canResume === false
        ? capabilities.reason || '当前状态不可恢复调度'
        : null
  const stopReason = readOnly
    ? readOnlyReason
    : !activeIds.length
      ? '当前没有在途尝试'
      : capabilities?.canStop === false
        ? capabilities.reason || '当前状态不可停止本轮'
        : null
  const cancelReason = readOnly
    ? replayReadOnly
      ? '历史回放 · 只读'
      : '会话已取消或归档'
    : capabilities?.canCancel === false
      ? capabilities.reason || '当前状态不可取消会话'
      : null

  const onPause = () => {
    void runner.run(
      'pause',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'pause_dispatch',
            expectedConversationRevision: revision,
            reason: '用户暂缓后续调度',
          },
          newIdempotencyKey('pause-dispatch'),
        ),
      { success: '已暂缓后续调度', detail: '当前尝试会继续自然结束；新的派发、回合与联调已暂缓。', error: '暂缓失败' },
    )
  }

  const onResume = () => {
    if (!holdId) return
    void runner.run(
      'resume',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'resume_dispatch',
            holdId,
            expectedConversationRevision: revision,
            reason: '用户恢复调度',
          },
          newIdempotencyKey('resume-dispatch'),
        ),
      { success: '已恢复调度', detail: '既有授权、依赖、容量与接管门禁仍然生效。', error: '恢复失败' },
    )
  }

  const onStop = () => {
    if (!activeIds.length) return
    void runner.run(
      'stop',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'stop_current_run',
            attemptIds: activeIds,
            expectedConversationRevision: revision,
            reason: '用户停止本轮',
          },
          newIdempotencyKey('stop-run'),
        ),
      { success: '已发送停止信号', detail: `目标尝试：${activeIds.map((id) => shortId(id, 10)).join('、')}`, error: '停止失败' },
    )
  }

  const onCancel = () => {
    const confirmed = typeof window !== 'undefined' && window.confirm('确认取消该会话？取消后会话只读，未完成的执行会被停止。')
    if (!confirmed) return
    void runner.run(
      'cancel',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'cancel',
            confirm: true,
            expectedConversationRevision: revision,
            reason: '用户取消会话',
          },
          newIdempotencyKey('cancel-conversation'),
        ),
      { success: '会话已取消', error: '取消失败' },
    )
  }

  return (
    <div
      className={`ev-run-controls${compact ? ' ev-run-controls--compact' : ''}`}
      data-run-state={
        terminal
          ? conversationState
          : replayReadOnly
            ? 'replay'
            : paused
              ? 'paused'
              : 'active'
      }
    >
      <div className="ev-run-status">
        <span className={`ev-status-dot${statusDotClass}`} />
        {terminal ? (
          <>
            <strong>{terminalLabel}</strong>
            <ToneBadge tone="idle">0 项运行中</ToneBadge>
            <span className="ev-muted ev-run-phase-history">
              {terminalHistoryLabel} · {phaseLabel}
            </span>
          </>
        ) : replayReadOnly ? (
          <>
            <strong>历史回放</strong>
            <ToneBadge tone="idle">只读</ToneBadge>
            <span className="ev-muted ev-run-phase-history">快照阶段 · {phaseLabel}</span>
          </>
        ) : paused ? (
          <>
            <strong>已暂停新任务</strong>
            <ToneBadge tone="warn">{acting.length} 项继续执行</ToneBadge>
            <span className="ev-muted ev-run-phase-history">当前阶段 · {phaseLabel}</span>
          </>
        ) : (
          <>
            <strong>{phaseLabel}</strong>
            {acting.length ? (
              <ToneBadge tone="active">{acting.length} 路在途</ToneBadge>
            ) : (
              <span className="ev-muted">无在途尝试</span>
            )}
          </>
        )}
      </div>
      <div className="ev-run-buttons">
        {paused ? (
          <button
            type="button"
            className="ev-btn ev-btn--primary"
            onClick={onResume}
            disabled={busy || resumeReason !== null}
            title={resumeReason ?? '解除暂缓，恢复后续派发'}
          >
            {runner.busy === 'resume' ? <LoaderCircle size={14} className="ev-spin" /> : <Play size={14} />}
            恢复调度
          </button>
        ) : (
          <button
            type="button"
            className="ev-btn"
            onClick={onPause}
            disabled={busy || pauseReason !== null}
            title={pauseReason ?? '暂缓后续派发与联调，当前尝试继续执行'}
          >
            {runner.busy === 'pause' ? <LoaderCircle size={14} className="ev-spin" /> : <Pause size={14} />}
            暂缓后续
          </button>
        )}
        <button
          type="button"
          className="ev-btn ev-btn--danger"
          onClick={onStop}
          disabled={busy || stopReason !== null}
          title={stopReason ?? `停止本轮全部在途尝试（${activeIds.length} 路）`}
        >
          {runner.busy === 'stop' ? <LoaderCircle size={14} className="ev-spin" /> : <Square size={13} />}
          停止本轮
        </button>
        <button
          type="button"
          className="ev-btn ev-btn--ghost"
          onClick={onCancel}
          disabled={busy || cancelReason !== null}
          title={cancelReason ?? '取消会话（不可恢复，会话变为只读）'}
        >
          {runner.busy === 'cancel' ? <LoaderCircle size={14} className="ev-spin" /> : <Ban size={14} />}
          取消会话
        </button>
      </div>
    </div>
  )
}

/** Pending decisions (case / message / decision / approval) with inline resolution. */
export function DecisionsSection({
  projection,
  conversationId,
  onChanged,
  showHeader = true,
}: {
  projection: ConversationProjection
  conversationId: string
  onChanged: () => void
  showHeader?: boolean
}) {
  const runner = useActionRunner(onChanged)
  const [resolutions, setResolutions] = useState<Record<string, string>>({})
  const decisions = projection.decisions ?? []
  const busy = runner.busy !== null
  const readOnly = isReadOnlyConversation(projection)
  const revision = projection.conversation.revision

  const submitDecision = (
    key: string,
    decision: { kind: string; targetId: string; title?: string },
    text: string,
    decisionValue?: ApprovalDecisionValue,
  ) => {
    const built = buildDecideAction({
      kind: decision.kind,
      targetId: decision.targetId,
      resolution: text,
      expectedConversationRevision: revision,
      ...(decisionValue ? { decision: decisionValue } : {}),
    })
    if (!built.ok) return
    const busyKey = `decide:${key}:${decisionValue ?? 'submit'}`
    const choice = decisionChoices(decision.kind).find((item) => item.decision === decisionValue)
    void runner
      .run(
        busyKey,
        () =>
          performConversationAction(
            conversationId,
            { ...built.body },
            newIdempotencyKey('decide'),
          ),
        {
          success: choice?.successTitle ?? '决定已提交',
          detail: decision.title || undefined,
          error: '提交决定失败',
        },
      )
      .then((result) => {
        if (result) setResolutions((prev) => ({ ...prev, [key]: '' }))
      })
  }

  const body = (
    <>
      {runner.error ? <div className="ev-inline-error">{runner.error}</div> : null}
      {decisions.length === 0 ? (
        <p className="ev-muted ev-inline-empty">暂无待决定事项。</p>
      ) : (
        <div className="ev-decisions">
          {decisions.map((decision) => {
            const key = `${decision.kind}:${decision.targetId}:${decision.id ?? ''}`
            const text = resolutions[key] ?? ''
            const isApproval = decision.kind === 'approval'
            const choices = decisionChoices(decision.kind)
            return (
              <article key={key} className={`ev-decision${decision.blocking ? ' is-blocking' : ''}`}>
                <div className="ev-decision-head">
                  <ToneBadge tone={decision.blocking ? 'warn' : 'info'}>
                    {decisionKindLabel(decision.kind)}
                  </ToneBadge>
                  {decision.projectCode ? <ProjectChip code={decision.projectCode} /> : null}
                  {decision.blocking ? <span className="ev-blocking-tag">阻塞推进</span> : null}
                  {decision.createdAt ? <LocalTime value={decision.createdAt} /> : null}
                </div>
                <strong className="ev-decision-title">{decision.title || decisionKindLabel(decision.kind)}</strong>
                {decision.body ? <p className="ev-decision-body">{decision.body}</p> : null}
                {decision.state ? <small className="ev-muted">状态：{decision.state}</small> : null}
                {isApproval ? (
                  <small className="ev-muted">审批需要明确选择批准或拒绝，并填写公开说明（必填）。</small>
                ) : null}
                <div className="ev-decision-form">
                  <textarea
                    rows={2}
                    value={text}
                    disabled={readOnly || busy}
                    placeholder={
                      readOnly
                        ? '历史回放/只读状态下不可提交决定…'
                        : isApproval
                          ? '填写审批说明（必填）…'
                          : '填写决定或处理结果…'
                    }
                    aria-label={`${isApproval ? '审批说明' : '处理'} ${decision.title || decisionKindLabel(decision.kind)}`}
                    onChange={(event) => setResolutions((prev) => ({ ...prev, [key]: event.target.value }))}
                  />
                  <div className="ev-decision-actions">
                    {choices.map((choice) => {
                      const busyKey = `decide:${key}:${choice.decision ?? 'submit'}`
                      const disabled = busy || readOnly || !text.trim()
                      const title = readOnly
                        ? '历史回放/只读状态下不可提交决定'
                        : busy
                          ? '正在处理其他操作'
                          : !text.trim()
                            ? isApproval
                              ? '先填写审批说明'
                              : '先填写处理结果'
                            : choice.decision
                              ? `${choice.label}（${choice.decision}）`
                              : '提交决定'
                      return (
                        <button
                          key={busyKey}
                          type="button"
                          className={`ev-btn${choice.tone === 'danger' ? ' ev-btn--danger' : ' ev-btn--primary'}`}
                          disabled={disabled}
                          title={title}
                          onClick={() =>
                            submitDecision(key, decision, text, choice.decision)
                          }
                        >
                          {runner.busy === busyKey ? (
                            <LoaderCircle size={14} className="ev-spin" />
                          ) : choice.decision === 'approved' ? (
                            <CheckCircle2 size={14} />
                          ) : choice.decision === 'rejected' ? (
                            <Ban size={14} />
                          ) : (
                            <Send size={14} />
                          )}
                          {runner.busy === busyKey ? choice.busyLabel : choice.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </>
  )

  if (!showHeader) return <div className="ev-decisions-wrap">{body}</div>
  return (
    <SectionCard
      title="待决定事项"
      icon={<MessageSquare size={15} />}
      extra={decisions.length ? `${decisions.length} 项` : undefined}
    >
      {body}
    </SectionCard>
  )
}

/** Interrupted / unknown attempts that require a human reconciliation finding. */
export function RecoverySection({
  projection,
  conversationId,
  onChanged,
}: {
  projection: ConversationProjection
  conversationId: string
  onChanged: () => void
}) {
  const runner = useActionRunner(onChanged)
  const [forms, setForms] = useState<Record<string, { finding: 'no_side_effect' | 'changes_preserved' | 'cleanup_required'; note: string }>>({})
  const recovery = projection.recovery ?? []
  const busy = runner.busy !== null
  const readOnly = isReadOnlyConversation(projection)
  const [focusTarget, clearFocusTarget] = useRecoveryFocus(conversationId)
  const recoveryListRef = useRef<HTMLDivElement>(null)
  const focusFlashTimer = useRef<number | null>(null)

  useEffect(() => {
    if (!focusTarget) return
    const list = recoveryListRef.current
    if (!list) return
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(focusTarget.attemptId)
        : focusTarget.attemptId.replace(/["\\]/g, '\\$&')
    const item = list.querySelector<HTMLElement>(
      `[data-recovery-attempt-id="${escaped}"]`,
    )
    if (!item) return

    item.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
    const control = item.querySelector<HTMLElement>(
      'select:not(:disabled), textarea:not(:disabled), input:not(:disabled), button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    )
    const focusNode = control ?? item
    focusNode.focus({ preventScroll: true })

    if (focusFlashTimer.current !== null) {
      window.clearTimeout(focusFlashTimer.current)
    }
    item.classList.remove('is-focus-target')
    void item.offsetWidth
    item.classList.add('is-focus-target')
    focusFlashTimer.current = window.setTimeout(() => {
      item.classList.remove('is-focus-target')
      focusFlashTimer.current = null
    }, 1600)
    clearFocusTarget()
  }, [clearFocusTarget, focusTarget, recovery])

  useEffect(
    () => () => {
      if (focusFlashTimer.current !== null) {
        window.clearTimeout(focusFlashTimer.current)
      }
    },
    [],
  )

  if (recovery.length === 0) {
    return (
      <SectionCard title="恢复核对" icon={<Wrench size={15} />}>
        <p className="ev-muted ev-inline-empty">当前没有需要核对的恢复记录。</p>
      </SectionCard>
    )
  }

  return (
    <SectionCard
      title="恢复核对"
      icon={<Wrench size={15} />}
      extra={`${recovery.length} 项`}
    >
      {runner.error ? <div className="ev-inline-error">{runner.error}</div> : null}
      <div className="ev-recovery-list" ref={recoveryListRef}>
        {recovery.map(({ attempt, records }) => {
          const reviewState = attempt.recoveryReviewState
          const reviewable = reviewState === 'unreviewed' || reviewState === 'cleanup_required'
          const resolved = reviewState === 'resolved'
          const latestRecord = records[records.length - 1]
          const incidentLabel =
            attempt.recoveryState === 'unknown' ? '状态未知' : '执行中断'
          const resolvedLabel =
            resolved && latestRecord?.result
              ? `已核对 · ${findingLabel(latestRecord.result)}`
              : recoveryReviewLabel(reviewState)
          const form = forms[attempt.id] ?? { finding: 'no_side_effect' as const, note: '' }
          const key = `recovery:${attempt.id}`
          const member = (projection.members ?? []).find(
            (entry) => entry.id === attempt.memberId || entry.projectId === attempt.projectId,
          )
          const projectCode = member?.projectCode ?? shortId(attempt.projectId, 6)
          return (
            <article
              key={attempt.id}
              className={`ev-recovery-item${resolved ? ' is-resolved' : ''}`}
              data-recovery-attempt-id={attempt.id}
              tabIndex={-1}
            >
              <div className="ev-recovery-head">
                <div className="ev-row">
                  <ProjectChip code={projectCode} />
                  <strong>执行尝试 #{attempt.attemptNo}</strong>
                  <code className="ev-muted">{shortId(attempt.id, 12)}</code>
                </div>
                <div className="ev-row">
                  {resolved ? null : (
                    <ToneBadge tone={attempt.recoveryState === 'unknown' ? 'warn' : 'error'}>
                      {incidentLabel}
                    </ToneBadge>
                  )}
                  <ToneBadge tone={recoveryReviewTone(reviewState)}>
                    {resolvedLabel}
                  </ToneBadge>
                </div>
              </div>
              <small className="ev-muted">
                {resolved ? `${incidentLabel}发生于恢复前 · ` : ''}
                harness {attempt.harness || '—'} · 恢复修订 r{attempt.recoveryRevision} · 基线 {shortHash(attempt.baseCommit)} → 头 {shortHash(attempt.headCommit)}
              </small>
              {records.length > 0 ? (
                <ul className="ev-recovery-records">
                  {records.map((record) => (
                    <li key={record.id}>
                      <span
                        className={`ev-record-kind${
                          resolved && record.id === latestRecord?.id ? ' is-final' : ''
                        }`}
                      >
                        {findingLabel(record.result)}
                      </span>
                      <span>{record.note || record.result}</span>
                      <span className="ev-muted">{record.actor || '系统'} · <LocalTime value={record.createdAt} /></span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {reviewable ? (
                <div className="ev-recovery-form">
                  <label className="ev-field">
                    <span>核对结论</span>
                    <select
                      value={form.finding}
                      disabled={readOnly}
                      onChange={(event) =>
                        setForms((prev) => ({
                          ...prev,
                          [attempt.id]: {
                            finding: event.target.value as 'no_side_effect' | 'changes_preserved' | 'cleanup_required',
                            note: prev[attempt.id]?.note ?? '',
                          },
                        }))
                      }
                    >
                      <option value="no_side_effect">无副作用（no_side_effect）</option>
                      <option value="changes_preserved">已保留改动（changes_preserved）</option>
                      <option value="cleanup_required">仍需清理（cleanup_required）</option>
                    </select>
                  </label>
                  <label className="ev-field">
                    <span>核对说明（必填）</span>
                    <textarea
                      rows={2}
                      value={form.note}
                      disabled={readOnly}
                      placeholder={readOnly ? '历史回放/只读状态下不可提交核对…' : '说明检查到的副作用、保留的改动或待清理内容…'}
                      onChange={(event) =>
                        setForms((prev) => ({
                          ...prev,
                          [attempt.id]: { finding: prev[attempt.id]?.finding ?? 'no_side_effect', note: event.target.value },
                        }))
                      }
                    />
                  </label>
                  <div className="ev-form-actions">
                    <button
                      type="button"
                      className="ev-btn ev-btn--primary"
                      disabled={busy || !form.note.trim() || readOnly}
                      title={
                        readOnly
                          ? '历史回放/只读状态下不可提交核对'
                          : busy
                            ? '正在处理其他操作'
                            : !form.note.trim()
                              ? '请填写核对说明'
                              : '提交人工核对结论'
                      }
                      onClick={() => {
                        const note = form.note.trim()
                        void runner
                          .run(
                            key,
                            () =>
                              performConversationAction(
                                conversationId,
                                {
                                  action: 'reconcile_recovery',
                                  attemptId: attempt.id,
                                  expectedRecoveryRevision: attempt.recoveryRevision,
                                  finding: form.finding,
                                  note,
                                },
                                newIdempotencyKey('reconcile-recovery'),
                              ),
                            { success: '恢复核对已记录', detail: `${projectCode} #${attempt.attemptNo} · ${findingLabel(form.finding)}`, error: '恢复核对失败' },
                          )
                          .then((result) => {
                            if (result) {
                              setForms((prev) => ({ ...prev, [attempt.id]: { finding: prev[attempt.id]?.finding ?? 'no_side_effect', note: '' } }))
                            }
                          })
                      }}
                    >
                      {runner.busy === key ? <LoaderCircle size={14} className="ev-spin" /> : <CheckCircle2 size={14} />}
                      提交核对
                    </button>
                  </div>
                </div>
              ) : (
                <p className="ev-muted ev-inline-empty">
                  {reviewState === 'resolved' ? '该恢复状态已核对完成，记录只读。' : '当前无需人工核对。'}
                </p>
              )}
            </article>
          )
        })}
      </div>
    </SectionCard>
  )
}

export function InlineNotice({
  tone = 'warn',
  children,
  icon,
}: {
  tone?: 'warn' | 'error' | 'info' | 'ok'
  children: ReactNode
  icon?: ReactNode
}) {
  return (
    <div className={`ev-notice ev-notice--${tone}`}>
      {icon ?? (tone === 'error' || tone === 'warn' ? <AlertTriangle size={15} /> : null)}
      <div>{children}</div>
    </div>
  )
}

export function HoldBanner({ projection }: { projection: ConversationProjection }) {
  if (!isPausedConversation(projection)) return null
  return (
    <InlineNotice tone="warn" icon={<CirclePause size={15} />}>
      <strong>调度已暂缓</strong>
      <span>
        {projection.dispatchControl?.reason ? `：${projection.dispatchControl.reason}` : '，当前尝试继续运行，新的派发与联调已暂缓。'}
      </span>
    </InlineNotice>
  )
}

export function ResumeHint({ projection }: { projection: ConversationProjection }) {
  if (isPausedConversation(projection)) return null
  if (projection.conversation.state === 'canceled') {
    return (
      <InlineNotice tone="info" icon={<CirclePlay size={15} />}>
        会话已取消，所有记录只读。
      </InlineNotice>
    )
  }
  return null
}
