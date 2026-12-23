import { useState } from 'react'
import {
  performConversationAction,
  p1ErrorMessage,
  StudioP1ApiError,
  type P1ConversationActionBody,
  type P1JointTestStatus,
  type P1PendingDecision,
  type P1Projection,
  type P1ProjectionAttempt,
  type P1ProjectionPlan,
  type P1TakeoverTarget,
} from './p1Api'
import {
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  formatStamp,
  prettyJson,
  shortHash,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EMPTY_DECISIONS: P1PendingDecision[] = []
const EMPTY_RECOVERY: NonNullable<P1Projection['recovery']> = []
const EMPTY_DELIVERIES: NonNullable<P1Projection['deliveries']> = []
const EMPTY_STRINGS: string[] = []
const EMPTY_TARGETS: P1TakeoverTarget[] = []
const SUPPORTED_DECISION_KINDS = new Set(['case', 'message', 'decision', 'approval'])

type RecoveryFinding = 'no_side_effect' | 'changes_preserved' | 'cleanup_required'

const RECOVERY_FINDINGS: Array<{ value: RecoveryFinding; zh: string; en: string }> = [
  { value: 'no_side_effect', zh: '无副作用 no_side_effect', en: 'No side effect (no_side_effect)' },
  { value: 'changes_preserved', zh: '保留变更 changes_preserved', en: 'Changes preserved (changes_preserved)' },
  { value: 'cleanup_required', zh: '需要清理 cleanup_required', en: 'Cleanup required (cleanup_required)' },
]

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function summarizeResult(result: Record<string, unknown>): string {
  const parts: string[] = []
  const conversation = asRecord(result.conversation)
  if (conversation && typeof conversation.revision === 'number') parts.push(`rev ${conversation.revision}`)
  const auth = asRecord(result.authorization)
  if (auth && typeof auth.id === 'string') parts.push(`authorization ${auth.id}`)
  const decision = asRecord(result.decision)
  if (decision && typeof decision.decision === 'string') parts.push(`decision ${decision.decision}`)
  const attempt = asRecord(result.attempt)
  if (attempt && typeof attempt.id === 'string') {
    const state = typeof attempt.state === 'string' ? ` ${attempt.state}` : ''
    parts.push(`attempt ${attempt.id}${state}`)
  }
  const delivery = asRecord(result.delivery)
  if (delivery && typeof delivery.id === 'string') {
    const state = typeof delivery.state === 'string' ? ` ${delivery.state}` : ''
    parts.push(`delivery ${delivery.id}${state}`)
  }
  if (typeof result.holdId === 'string') parts.push(`hold ${result.holdId}`)
  if (result.resumed === true) parts.push('resumed')
  if (typeof result.retryId === 'string') parts.push(`retry ${result.retryId}`)
  if (typeof result.missionId === 'string') parts.push(`mission ${result.missionId}`)
  if (typeof result.episode === 'number') parts.push(`episode ${result.episode}`)
  if (typeof result.canceledInputs === 'number') parts.push(`canceledInputs ${result.canceledInputs}`)
  if (Array.isArray(result.affectedStepIds)) parts.push(`affected ${result.affectedStepIds.join(', ')}`)
  if (result.idempotent === true) parts.push('idempotent')
  return parts.length > 0 ? parts.join(' · ') : 'ok'
}

function ActionButton({
  label,
  busy,
  disabledReason,
  onClick,
  variant,
  showReason = true,
}: {
  label: string
  busy: boolean
  disabledReason: string
  onClick: () => void
  variant?: 'primary' | 'danger'
  showReason?: boolean
}) {
  const className = `studio-p1-btn${variant === 'primary' ? ' studio-p1-btn--primary' : variant === 'danger' ? ' studio-p1-btn--danger' : ''}`
  return (
    <span className="studio-p1-btn-wrap">
      <button
        type="button"
        className={className}
        disabled={busy || disabledReason !== ''}
        title={disabledReason !== '' ? disabledReason : undefined}
        onClick={onClick}
      >
        {busy ? '…' : label}
      </button>
      {showReason && disabledReason !== '' && !busy ? (
        <span className="studio-p1-hint">{disabledReason}</span>
      ) : null}
    </span>
  )
}

interface DeliveryTabProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
  revision: number
  onChanged: () => Promise<void>
}

export function DeliveryTab({
  locale,
  conversationId,
  projection,
  revision,
  onChanged,
}: DeliveryTabProps) {
  const plan: P1ProjectionPlan | null = projection?.plan ?? null
  const steps = plan?.steps ?? []
  const decisions = projection?.decisions ?? EMPTY_DECISIONS
  const recovery = projection?.recovery ?? EMPTY_RECOVERY
  const currentDelivery = projection?.currentDelivery ?? null
  const deliveries = projection?.deliveries ?? EMPTY_DELIVERIES
  const gateBlockers = projection?.deliveryGate?.blockers ?? EMPTY_STRINGS
  const jointTest: P1JointTestStatus | null = projection?.jointTest ?? null
  const activeAttemptIds = projection?.activeAttemptIds ?? EMPTY_STRINGS
  const activeHoldId = projection?.activeHoldId ?? null
  const takeoverTargets = projection?.takeoverTargets ?? EMPTY_TARGETS
  const conversationState = projection?.conversation.state ?? ''
  const readOnlyConversation = conversationState === 'canceled' || conversationState === 'archived'

  // Shared action feedback.
  const [busyKey, setBusyKey] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionOk, setActionOk] = useState('')
  const [lastResult, setLastResult] = useState<Record<string, unknown> | null>(null)
  const writeKey = useWriteKey()

  // Inputs.
  const [decisionResolutions, setDecisionResolutions] = useState<Record<string, string>>({})
  const [recoveryNotes, setRecoveryNotes] = useState<Record<string, string>>({})
  const [reworkStepId, setReworkStepId] = useState('')
  const [reworkNote, setReworkNote] = useState('')
  const [acceptReason, setAcceptReason] = useState('')
  const [continueReason, setContinueReason] = useState('')
  const [flowReason, setFlowReason] = useState('')
  const [cancelConfirm, setCancelConfirm] = useState(false)

  async function runAction(
    key: string,
    label: string,
    body: P1ConversationActionBody,
  ): Promise<boolean> {
    if (busyKey) return false
    setBusyKey(key)
    setActionError('')
    setActionOk('')
    setLastResult(null)
    try {
      const result = await performConversationAction(
        conversationId,
        body,
        writeKey.keyFor(JSON.stringify([conversationId, body])),
      )
      writeKey.reset()
      setLastResult(result)
      setActionOk(`${label} ✓ ${summarizeResult(result)}`)
      try {
        await onChanged()
      } catch {
        // Projection refresh failures are reported by the host panel.
      }
      return true
    } catch (caught) {
      setActionError(`${label}: ${p1ErrorMessage(caught, locale)}`)
      if (caught instanceof StudioP1ApiError && caught.status === 409) {
        try {
          await onChanged()
        } catch {
          // Keep the original 409 error visible.
        }
      }
      return false
    } finally {
      setBusyKey('')
    }
  }

  const busyReason = busyKey !== '' ? t(locale, '有动作执行中…', 'Another action is running…') : ''

  // Plan authorize.
  const planDigest = plan?.digest?.trim() ?? ''
  const authorizeReason = busyReason
    || (!plan
      ? t(locale, '没有可授权的方案', 'No plan to authorize')
      : plan.authorized
        ? t(locale, '方案已授权', 'Plan is already authorized')
        : plan.state === 'superseded'
          ? t(locale, '方案已被取代', 'Plan is superseded')
          : planDigest.length < 16 || planDigest.length > 128
            ? t(locale, '计划 digest 长度需为 16–128', 'Plan digest must be 16–128 chars')
            : '')

  // Delivery basics.
  const deliveryId = currentDelivery?.id ?? ''
  const deliveryDigest = currentDelivery?.digest?.trim() ?? ''
  const deliveryState = currentDelivery?.state ?? ''
  const deliveryBaseReason = busyReason
    || (!currentDelivery ? t(locale, '没有当前交付修订 currentDelivery', 'No current delivery revision') : '')
    || (!deliveryId || deliveryDigest.length < 16 || deliveryDigest.length > 128
      ? t(locale, '交付 id 或 digest 无效', 'Delivery id or digest is invalid')
      : '')

  const activeAttemptCount = activeAttemptIds.length
  const activeTakeoverCount = takeoverTargets.filter(target => Boolean(target.activeTakeoverId)).length
  const effectiveReworkStepId = steps.some(step => step.id === reworkStepId) ? reworkStepId : ''

  // Joint test.
  const latestJoint = jointTest?.latest ?? null
  const jointAllowed = latestJoint ? jointTest?.canRerun === true : jointTest?.canRun === true
  const jointReason = deliveryBaseReason
    || (deliveryState !== 'pending' ? t(locale, '仅 pending 交付可运行联调', 'Joint test requires a pending delivery') : '')
    || (!jointTest ? t(locale, '投影没有 jointTest', 'No jointTest in projection') : '')
    || (!jointAllowed
      ? jointTest?.reason || jointTest?.blockers?.[0] || t(locale, '联调当前不可启动（canRun/canRerun=false）', 'Joint test cannot start (canRun/canRerun=false)')
      : '')

  // Rework.
  const reworkDisabledReason = deliveryBaseReason
    || (deliveryState !== 'pending' ? t(locale, '仅 pending 交付可请求返工', 'Rework requires a pending delivery') : '')
    || (activeAttemptCount > 0 ? t(locale, '仍有在途尝试，暂不能返工', 'Active attempts are still running') : '')
    || (!effectiveReworkStepId ? t(locale, '请选择返工步骤 stepId', 'Select a rework step') : '')
    || (reworkNote.trim() === '' ? t(locale, '请填写返工原因 reason', 'Enter a rework reason') : '')

  // Accept delivery.
  const acceptDisabledReason = deliveryBaseReason
    || (deliveryState !== 'pending' ? t(locale, '仅 pending 交付可签收', 'Accept requires a pending delivery') : '')
    || (gateBlockers.length > 0 ? t(locale, `门禁阻断 ${gateBlockers.length} 项未解决`, `${gateBlockers.length} gate blockers remain`) : '')

  // Continue revision.
  const continueDisabledReason = deliveryBaseReason
    || (deliveryState !== 'accepted' ? t(locale, '仅 accepted 交付可继续修订 continue_revision', 'continue_revision requires an accepted delivery') : '')
    || (activeAttemptCount > 0 ? t(locale, '仍有在途尝试', 'Active attempts are still running') : '')
    || (activeTakeoverCount > 0 ? t(locale, '存在活动接管，先交还', 'An active takeover must be handed back first') : '')
    || (continueReason.trim() === '' ? t(locale, '请填写新修订目标 reason', 'Enter a reason for the next revision') : '')

  // Dispatch flow controls.
  const projectionReason = busyReason || (!projection ? t(locale, '会话投影未加载', 'Conversation projection not loaded') : '')
  const readOnlyReason = readOnlyConversation ? t(locale, '会话已取消或归档，只读', 'Conversation is canceled/archived (read-only)') : ''
  const pauseDisabledReason = projectionReason || readOnlyReason
    || (activeHoldId ? t(locale, '已有活动暂停 activeHoldId，请先恢复', 'An active hold already exists; resume first') : '')
  const resumeDisabledReason = projectionReason || readOnlyReason
    || (!activeHoldId ? t(locale, '没有 activeHoldId 可恢复', 'No activeHoldId to resume') : '')
  const stopDisabledReason = projectionReason || readOnlyReason
    || (activeAttemptCount === 0 ? t(locale, '没有在途尝试 activeAttemptIds', 'No active attempts to stop') : '')
  const cancelDisabledReason = projectionReason || readOnlyReason
    || (!cancelConfirm ? t(locale, '先勾选确认取消（不可恢复）', 'Confirm cancellation first (irreversible)') : '')
  const trimmedFlowReason = flowReason.trim()
  const flowReasonField = trimmedFlowReason ? { reason: trimmedFlowReason } : {}

  async function handleDecide(decision: P1PendingDecision, decisionValue: string): Promise<void> {
    const key = `${decision.kind}:${decision.targetId}`
    const resolution = (decisionResolutions[key] ?? '').trim()
    if (!resolution) return
    const ok = await runAction(
      `decide:${key}:${decisionValue}`,
      `decide ${decision.kind}#${decision.targetId} → ${decisionValue}`,
      {
        action: 'decide',
        kind: decision.kind,
        targetId: decision.targetId,
        resolution,
        decision: decisionValue,
        expectedConversationRevision: revision,
      },
    )
    if (ok) setDecisionResolutions(prev => ({ ...prev, [key]: '' }))
  }

  async function handleRecovery(attempt: P1ProjectionAttempt, finding: RecoveryFinding): Promise<void> {
    const note = (recoveryNotes[attempt.id] ?? '').trim()
    if (!note) return
    const ok = await runAction(
      `recovery:${attempt.id}:${finding}`,
      `reconcile_recovery ${attempt.id} → ${finding}`,
      {
        action: 'reconcile_recovery',
        attemptId: attempt.id,
        expectedRecoveryRevision: attempt.recoveryRevision ?? 0,
        finding,
        note,
      },
    )
    if (ok) setRecoveryNotes(prev => ({ ...prev, [attempt.id]: '' }))
  }

  function submitAuthorize() {
    if (!plan) return
    void runAction('authorize', t(locale, '授权方案', 'Authorize plan'), {
      action: 'authorize',
      digest: plan.digest.trim(),
      planId: plan.id,
      planVersion: plan.version,
      expectedConversationRevision: revision,
    })
  }

  function submitJointTest() {
    if (!currentDelivery) return
    void runAction(
      'joint',
      latestJoint ? t(locale, '重新联调', 'Rerun joint test') : t(locale, '启动联调', 'Run joint test'),
      {
        action: 'run_joint_test',
        deliveryRevisionId: currentDelivery.id,
        digest: currentDelivery.digest.trim(),
        ...(latestJoint ? { previousAttemptId: latestJoint.id } : {}),
        expectedConversationRevision: revision,
      },
    )
  }

  function submitRework() {
    if (!currentDelivery || !effectiveReworkStepId) return
    void runAction('rework', t(locale, '请求返工', 'Request rework'), {
      action: 'rework',
      deliveryRevisionId: currentDelivery.id,
      digest: currentDelivery.digest.trim(),
      stepId: effectiveReworkStepId,
      reason: reworkNote.trim(),
      expectedConversationRevision: revision,
    }).then(ok => {
      if (ok) setReworkNote('')
    })
  }

  function submitAccept() {
    if (!currentDelivery) return
    const actionId = currentDelivery.actionId?.trim() || `ACT-${Date.now()}`
    const reportSeq = currentDelivery.reportSeq ?? projection?.deliveryGate?.reportSeq ?? 0
    const reason = acceptReason.trim()
    void runAction('accept', t(locale, '签收交付', 'Accept delivery'), {
      action: 'accept_delivery',
      deliveryRevisionId: currentDelivery.id,
      digest: currentDelivery.digest.trim(),
      actionId,
      reportSeq,
      expectedConversationRevision: revision,
      ...(reason ? { reason } : {}),
    }).then(ok => {
      if (ok) setAcceptReason('')
    })
  }

  function submitContinue() {
    if (!currentDelivery) return
    void runAction('continue', t(locale, '继续修订', 'Continue revision'), {
      action: 'continue_revision',
      deliveryRevisionId: currentDelivery.id,
      digest: currentDelivery.digest.trim(),
      reason: continueReason.trim(),
      expectedConversationRevision: revision,
    }).then(ok => {
      if (ok) setContinueReason('')
    })
  }

  function submitPause() {
    void runAction('pause', t(locale, '暂缓调度', 'Pause dispatch'), {
      action: 'pause_dispatch',
      expectedConversationRevision: revision,
      ...flowReasonField,
    })
  }

  function submitResume() {
    if (!activeHoldId) return
    void runAction('resume', t(locale, '恢复调度', 'Resume dispatch'), {
      action: 'resume_dispatch',
      holdId: activeHoldId,
      expectedConversationRevision: revision,
      ...flowReasonField,
    })
  }

  function submitStop() {
    if (activeAttemptIds.length === 0) return
    void runAction('stop', t(locale, '停止本轮', 'Stop current run'), {
      action: 'stop_current_run',
      attemptIds: [...activeAttemptIds],
      expectedConversationRevision: revision,
      ...flowReasonField,
    })
  }

  function submitCancel() {
    void runAction('cancel', t(locale, '取消会话', 'Cancel conversation'), {
      action: 'cancel',
      confirm: true,
      expectedConversationRevision: revision,
      ...flowReasonField,
    }).then(ok => {
      if (ok) setCancelConfirm(false)
    })
  }

  const fallbackActionIdNote = currentDelivery && !currentDelivery.actionId?.trim()
    ? t(locale, 'currentDelivery.actionId 为空，提交时将生成 ACT-<timestamp>。', 'currentDelivery.actionId is empty; ACT-<timestamp> will be generated on submit.')
    : ''

  return (
    <div className="studio-p1-stack">
      {actionError || actionOk || lastResult ? (
        <div className="studio-p1-feedback">
          <ErrorNotice message={actionError} />
          <OkNotice message={actionOk} />
          {lastResult ? (
            <details className="studio-p1-result-json">
              <summary>{t(locale, '最近动作响应 JSON', 'Last action response JSON')}</summary>
              <pre className="studio-p1-pre studio-p1-pre--short">{prettyJson(lastResult)}</pre>
            </details>
          ) : null}
        </div>
      ) : null}

      <Section
        title={t(locale, '方案与授权 Plan', 'Plan & authorization')}
        subtitle={t(
          locale,
          'authorize 绑定当前计划 digest、planId、planVersion 与会话修订。',
          'authorize binds the current plan digest, planId, planVersion and conversation revision.',
        )}
      >
        {!plan ? (
          <p className="studio-p1-empty">{t(locale, '当前会话投影没有方案 plan。', 'No plan in the current conversation projection.')}</p>
        ) : (
          <>
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">{plan.id} · v{plan.version}</span>
              <StateBadge state={plan.state} />
              <StateBadge state={plan.authorized ? t(locale, '已授权', 'authorized') : t(locale, '未授权', 'unauthorized')} />
              {plan.createdAt ? <span>created {formatStamp(plan.createdAt)}</span> : null}
              {plan.authorizationId ? <span className="studio-p1-mono">authorization {plan.authorizationId}</span> : null}
              {plan.authorizedAt ? <span>authorizedAt {formatStamp(plan.authorizedAt)}</span> : null}
            </div>
            {plan.summary ? <p className="studio-p1-goal">{plan.summary}</p> : null}
            <div className="studio-p1-kv">
              <span>digest</span>
              <span className="studio-p1-mono studio-p1-digest">{plan.digest || '—'}</span>
            </div>
            <div className="studio-p1-actions">
              <ActionButton
                label={t(locale, '授权方案 authorize', 'Authorize plan')}
                variant="primary"
                busy={busyKey === 'authorize'}
                disabledReason={authorizeReason}
                onClick={submitAuthorize}
              />
            </div>

            <h4 className="studio-p1-subhead">{t(locale, `步骤（${steps.length}）`, `Steps (${steps.length})`)}</h4>
            {steps.length === 0 ? (
              <p className="studio-p1-empty">{t(locale, '方案没有步骤。', 'The plan has no steps.')}</p>
            ) : (
              <ul className="studio-p1-list" aria-label={t(locale, '方案步骤', 'Plan steps')}>
                {steps.map((step, index) => (
                  <li key={step.id} className="studio-p1-card">
                    <div className="studio-p1-card-head">
                      <span>
                        <span className="studio-p1-mono">
                          {step.orderIndex !== undefined ? `${step.orderIndex}. ` : `${index + 1}. `}
                          {step.id}
                        </span>{' '}
                        <strong>{step.title || '—'}</strong>
                      </span>
                      <span className="studio-p1-actions">
                        <StateBadge state={step.access || 'write'} />
                        <StateBadge state={step.state || 'unknown'} />
                        {step.acceptanceState ? <StateBadge state={`acceptance:${step.acceptanceState}`} /> : null}
                      </span>
                    </div>
                    {step.description ? <p className="studio-p1-meta">{step.description}</p> : null}
                    <div className="studio-p1-kv">
                      <span>
                        project {step.projectCode || '—'}
                        {step.projectId ? ` (${step.projectId})` : ''}
                      </span>
                      {step.attemptId ? <span className="studio-p1-mono">attempt {step.attemptId}</span> : null}
                      {step.dependsOn && step.dependsOn.length > 0 ? (
                        <span>dependsOn {step.dependsOn.join(', ')}</span>
                      ) : (
                        <span>dependsOn —</span>
                      )}
                      {step.acceptanceNote ? <span>acceptanceNote {step.acceptanceNote}</span> : null}
                    </div>
                    {step.acceptance && step.acceptance.length > 0 ? (
                      <p className="studio-p1-meta">
                        {t(locale, '验收标准：', 'Acceptance: ')}
                        {step.acceptance.join('；')}
                      </p>
                    ) : null}
                    {step.blockedBy && step.blockedBy.length > 0 ? (
                      <ul className="studio-p1-blockers">
                        {step.blockedBy.map((blocker, blockerIndex) => (
                          <li key={blockerIndex}>
                            {blocker.reason || '—'}
                            {blocker.sourceId ? ` · ${blocker.sourceId}` : ''}
                            {blocker.resolveWhen ? ` → ${blocker.resolveWhen}` : ''}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Section>

      <Section
        title={t(locale, '待决事项与恢复核对', 'Pending decisions & recovery')}
        subtitle={t(
          locale,
          'decide 必须填写 resolution；reconcile_recovery 必须填写 note（或证据引用）。',
          'decide requires a resolution; reconcile_recovery requires a note (or evidence refs).',
        )}
      >
        <h4 className="studio-p1-subhead">{t(locale, `待决事项 decisions（${decisions.length}）`, `Pending decisions (${decisions.length})`)}</h4>
        {decisions.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '没有待决事项。', 'No pending decisions.')}</p>
        ) : (
          <ul className="studio-p1-list" aria-label={t(locale, '待决事项', 'Pending decisions')}>
            {decisions.map(decision => {
              const key = `${decision.kind}:${decision.targetId}`
              const resolution = decisionResolutions[key] ?? ''
              const supported = SUPPORTED_DECISION_KINDS.has(decision.kind)
              const approvalKind = decision.kind === 'approval'
              const disabledReason = busyReason
                || (!supported ? t(locale, '不支持的待决类型', 'Unsupported pending kind') : '')
                || (decision.targetId.trim() === '' ? t(locale, 'targetId 为空', 'targetId is empty') : '')
                || (resolution.trim() === '' ? t(locale, '填写 resolution 后才能决定', 'Enter resolution to decide') : '')
              const disabled = disabledReason !== ''
              const acceptValue = approvalKind ? 'approved' : 'accepted'
              const acceptLabel = approvalKind ? t(locale, '批准 approved', 'Approve (approved)') : t(locale, '接受 accepted', 'Accept (accepted)')
              return (
                <li key={key} className="studio-p1-card">
                  <div className="studio-p1-card-head">
                    <span>
                      <StateBadge state={decision.kind} />{' '}
                      <strong>{decision.title || decision.targetId}</strong>{' '}
                      <span className="studio-p1-mono studio-p1-meta">target {decision.targetId}</span>
                    </span>
                    <span className="studio-p1-actions">
                      {decision.state ? <StateBadge state={decision.state} /> : null}
                      {decision.blocking ? <StateBadge state={t(locale, '阻断', 'blocking')} /> : null}
                    </span>
                  </div>
                  <div className="studio-p1-kv">
                    {decision.projectCode ? <span>project {decision.projectCode}</span> : null}
                    {decision.actor ? <span>actor {decision.actor}</span> : null}
                    {decision.createdAt ? <span>{formatStamp(decision.createdAt)}</span> : null}
                    {decision.rejected !== undefined ? <span>{decision.rejected ? 'rejected' : 'accepted'}</span> : null}
                  </div>
                  {decision.body ? <p className="studio-p1-meta">{decision.body}</p> : null}
                  {decision.resolution ? (
                    <p className="studio-p1-meta">
                      {t(locale, '已记录说明：', 'Recorded resolution: ')}
                      {decision.resolution}
                    </p>
                  ) : null}
                  <Field
                    label={t(locale, 'resolution（必填，1–4000 字符）', 'resolution (required, 1–4000 chars)')}
                  >
                    <textarea
                      rows={2}
                      value={resolution}
                      onChange={event =>
                        setDecisionResolutions(prev => ({ ...prev, [key]: event.target.value }))
                      }
                      placeholder={t(locale, '公开说明 / 处理理由', 'Public explanation / resolution')}
                    />
                  </Field>
                  <div className="studio-p1-actions">
                    <button
                      type="button"
                      className="studio-p1-btn studio-p1-btn--primary"
                      disabled={disabled}
                      title={disabled ? disabledReason : undefined}
                      onClick={() => void handleDecide(decision, acceptValue)}
                    >
                      {busyKey === `decide:${key}:${acceptValue}` ? '…' : acceptLabel}
                    </button>
                    <button
                      type="button"
                      className="studio-p1-btn studio-p1-btn--danger"
                      disabled={disabled}
                      title={disabled ? disabledReason : undefined}
                      onClick={() => void handleDecide(decision, 'rejected')}
                    >
                      {busyKey === `decide:${key}:rejected` ? '…' : t(locale, '拒绝 rejected', 'Reject (rejected)')}
                    </button>
                  </div>
                  {disabledReason && !busyKey ? <p className="studio-p1-hint">{disabledReason}</p> : null}
                </li>
              )
            })}
          </ul>
        )}

        <h4 className="studio-p1-subhead">{t(locale, `恢复核对 recovery（${recovery.length}）`, `Recovery review (${recovery.length})`)}</h4>
        {recovery.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '没有需要核对的恢复事项。', 'No recovery items to review.')}</p>
        ) : (
          <ul className="studio-p1-list" aria-label={t(locale, '恢复核对', 'Recovery items')}>
            {recovery.map(item => {
              const attempt = item.attempt
              const records = item.records ?? []
              const note = recoveryNotes[attempt.id] ?? ''
              const reviewState = attempt.recoveryReviewState
              const reviewable = !reviewState || reviewState === 'unreviewed' || reviewState === 'cleanup_required'
              const disabledReason = busyReason
                || (!reviewable ? t(locale, `当前 recoveryReviewState=${reviewState}，不可再核对`, `recoveryReviewState=${reviewState} is not reviewable`) : '')
                || (note.trim() === '' ? t(locale, '填写 note 后才能核对', 'Enter a note to reconcile') : '')
              const disabled = disabledReason !== ''
              return (
                <li key={attempt.id} className="studio-p1-card">
                  <div className="studio-p1-card-head">
                    <span className="studio-p1-mono">
                      attempt {attempt.id} · #{attempt.attemptNo}
                    </span>
                    <span className="studio-p1-actions">
                      <StateBadge state={attempt.outcome} />
                      {attempt.recoveryState ? <StateBadge state={`recovery:${attempt.recoveryState}`} /> : null}
                      {reviewState ? <StateBadge state={`review:${reviewState}`} /> : null}
                    </span>
                  </div>
                  <div className="studio-p1-kv">
                    <span>project {attempt.projectId}</span>
                    <span>recoveryRevision {attempt.recoveryRevision ?? 0}</span>
                    {attempt.harness ? <span>harness {attempt.harness}</span> : null}
                    {attempt.startedAt ? <span>started {formatStamp(attempt.startedAt)}</span> : null}
                    {attempt.endedAt ? <span>ended {formatStamp(attempt.endedAt)}</span> : null}
                  </div>
                  {records.length > 0 ? (
                    <ul className="studio-p1-list">
                      {records.map((record, index) => (
                        <li key={record.id ?? index} className="studio-p1-msg">
                          <span className="studio-p1-meta">
                            {record.kind ?? 'record'}
                            {record.actor ? ` · ${record.actor}` : ''}
                            {record.createdAt ? ` · ${formatStamp(record.createdAt)}` : ''}
                          </span>
                          {record.note ? <span>{record.note}</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <Field label={t(locale, 'note（必填，公开处理说明）', 'note (required, public reconciliation note)')}>
                    <textarea
                      rows={2}
                      value={note}
                      onChange={event =>
                        setRecoveryNotes(prev => ({ ...prev, [attempt.id]: event.target.value }))
                      }
                      placeholder={t(locale, '例如：已确认无残留写入，可继续调度', 'e.g. Verified no residual writes; safe to continue')}
                    />
                  </Field>
                  <div className="studio-p1-actions">
                    {RECOVERY_FINDINGS.map(finding => {
                      const findingBusyKey = `recovery:${attempt.id}:${finding.value}`
                      return (
                        <button
                          key={finding.value}
                          type="button"
                          className="studio-p1-btn"
                          disabled={disabled}
                          title={disabled ? disabledReason : undefined}
                          onClick={() => void handleRecovery(attempt, finding.value)}
                        >
                          {busyKey === findingBusyKey ? '…' : t(locale, finding.zh, finding.en)}
                        </button>
                      )
                    })}
                  </div>
                  {disabledReason && !busyKey ? <p className="studio-p1-hint">{disabledReason}</p> : null}
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section
        title={t(locale, '交付与签收 Delivery', 'Delivery & sign-off')}
        subtitle={t(
          locale,
          '基于 currentDelivery 的 deliveryRevisionId 与 digest；门禁 blockers 为空且联调满足后才能签收。',
          'Uses currentDelivery deliveryRevisionId and digest; acceptance requires no gate blockers and satisfied joint test.',
        )}
      >
        {!currentDelivery ? (
          <p className="studio-p1-empty">{t(locale, '当前没有交付修订 currentDelivery。', 'No current delivery revision (currentDelivery is null).')}</p>
        ) : (
          <>
            <div className="studio-p1-kv">
              <span className="studio-p1-mono">{currentDelivery.id} · v{currentDelivery.revision}</span>
              <StateBadge state={currentDelivery.state} />
              {currentDelivery.planId ? (
                <span>plan {currentDelivery.planId}{currentDelivery.planVersion !== undefined ? ` v${currentDelivery.planVersion}` : ''}</span>
              ) : null}
              <span>reportSeq {currentDelivery.reportSeq ?? '—'}</span>
              <span className="studio-p1-mono">actionId {currentDelivery.actionId || '—'}</span>
              {currentDelivery.createdAt ? <span>created {formatStamp(currentDelivery.createdAt)}</span> : null}
              {currentDelivery.acceptedAt ? <span>acceptedAt {formatStamp(currentDelivery.acceptedAt)}</span> : null}
              {currentDelivery.decidedAt ? <span>decidedAt {formatStamp(currentDelivery.decidedAt)}</span> : null}
              {currentDelivery.decidedBy ? <span>decidedBy {currentDelivery.decidedBy}</span> : null}
            </div>
            <div className="studio-p1-kv">
              <span>digest</span>
              <span className="studio-p1-mono studio-p1-digest">{currentDelivery.digest || '—'}</span>
            </div>
          </>
        )}

        <h4 className="studio-p1-subhead">
          {t(locale, `交付门禁 deliveryGate.blockers（${gateBlockers.length}）`, `Delivery gate blockers (${gateBlockers.length})`)}
        </h4>
        {gateBlockers.length === 0 ? (
          <p className="studio-p1-hint">
            {projection?.deliveryGate
              ? t(locale, '0 个门禁阻断（blockers 为空）。', '0 gate blockers (blockers is empty).')
              : t(locale, '投影没有 deliveryGate 信息。', 'No deliveryGate in projection.')}
          </p>
        ) : (
          <ul className="studio-p1-blockers" aria-label={t(locale, '交付门禁阻断', 'Delivery gate blockers')}>
            {gateBlockers.map((blocker, index) => (
              <li key={index}>{blocker}</li>
            ))}
          </ul>
        )}

        <h4 className="studio-p1-subhead">{t(locale, '联调 jointTest', 'Joint test (jointTest)')}</h4>
        {!jointTest ? (
          <p className="studio-p1-hint">{t(locale, '投影没有 jointTest（可能尚无方案或交付）。', 'No jointTest in projection (possibly no plan or delivery yet).')}</p>
        ) : (
          <div className="studio-p1-card">
            <div className="studio-p1-kv">
              <span>
                required <strong>{String(Boolean(jointTest.required))}</strong>
              </span>
              <StateBadge state={jointTest.state} />
              <span>canRun {String(Boolean(jointTest.canRun))}</span>
              <span>canRerun {String(Boolean(jointTest.canRerun))}</span>
              <span>ready {String(Boolean(jointTest.ready))}</span>
              <span>deliveryRevisionId {jointTest.deliveryRevisionId ?? '—'}</span>
              {jointTest.revision ? (
                <span>
                  revision <span className="studio-p1-mono">{shortHash(jointTest.revision)}</span>
                </span>
              ) : null}
            </div>
            {jointTest.requiredReason ? <p className="studio-p1-meta">{jointTest.requiredReason}</p> : null}
            {jointTest.runner ? (
              <div className="studio-p1-kv">
                <span>runner configured {String(Boolean(jointTest.runner.configured))}</span>
                <span>valid {String(Boolean(jointTest.runner.valid))}</span>
                {jointTest.runner.digest ? (
                  <span>
                    digest <span className="studio-p1-mono">{shortHash(jointTest.runner.digest)}</span>
                  </span>
                ) : null}
                {jointTest.runner.reason ? <span>reason {jointTest.runner.reason}</span> : null}
              </div>
            ) : null}
            {jointTest.reason ? <p className="studio-p1-hint">{jointTest.reason}</p> : null}
            {jointTest.projects && jointTest.projects.length > 0 ? (
              <div className="studio-p1-chips">
                {jointTest.projects.map((project, index) => (
                  <span key={`${project.code ?? 'project'}-${index}`} className="studio-p1-chip studio-p1-mono">
                    {project.code ?? '—'} · {shortHash(project.commit)}
                  </span>
                ))}
              </div>
            ) : null}
            {jointTest.blockers && jointTest.blockers.length > 0 ? (
              <ul className="studio-p1-blockers" aria-label={t(locale, '联调阻断', 'Joint test blockers')}>
                {jointTest.blockers.map((blocker, index) => (
                  <li key={index}>{blocker}</li>
                ))}
              </ul>
            ) : null}
            {latestJoint ? (
              <div className="studio-p1-viewer">
                <div className="studio-p1-card-head">
                  <span className="studio-p1-mono">
                    latest {latestJoint.id}
                    {latestJoint.attempt !== undefined ? ` · #${latestJoint.attempt}` : ''}
                  </span>
                  <StateBadge state={latestJoint.state} />
                </div>
                <div className="studio-p1-kv">
                  {latestJoint.startedAt ? <span>started {formatStamp(latestJoint.startedAt)}</span> : null}
                  {latestJoint.endedAt ? <span>ended {formatStamp(latestJoint.endedAt)}</span> : null}
                  {latestJoint.revision ? (
                    <span>
                      revision <span className="studio-p1-mono">{shortHash(latestJoint.revision)}</span>
                    </span>
                  ) : null}
                  {latestJoint.failureProjects && latestJoint.failureProjects.length > 0 ? (
                    <span>failureProjects {latestJoint.failureProjects.join(', ')}</span>
                  ) : null}
                </div>
                {latestJoint.error ? <ErrorNotice message={latestJoint.error} /> : null}
                {latestJoint.result ? (
                  <>
                    <div className="studio-p1-kv">
                      {latestJoint.result.state ? <StateBadge state={latestJoint.result.state} /> : null}
                      {latestJoint.result.summary ? <span>{latestJoint.result.summary}</span> : null}
                      {latestJoint.result.resultDigest ? (
                        <span>
                          resultDigest <span className="studio-p1-mono">{shortHash(latestJoint.result.resultDigest)}</span>
                        </span>
                      ) : null}
                    </div>
                    {latestJoint.result.checks && latestJoint.result.checks.length > 0 ? (
                      <ul className="studio-p1-list">
                        {latestJoint.result.checks.map((check, index) => (
                          <li key={index} className="studio-p1-msg">
                            <span>
                              <StateBadge state={check.passed ? 'passed' : 'failed'} /> {check.name || 'check'}
                            </span>
                            {check.detail ? <span className="studio-p1-meta">{check.detail}</span> : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : (
              <p className="studio-p1-hint">{t(locale, '尚无联调尝试（latest=null）。', 'No joint test attempts yet (latest=null).')}</p>
            )}
            <div className="studio-p1-actions">
              <ActionButton
                label={latestJoint ? t(locale, '重新联调 run_joint_test', 'Rerun joint test (run_joint_test)') : t(locale, '启动联调 run_joint_test', 'Run joint test (run_joint_test)')}
                variant="primary"
                busy={busyKey === 'joint'}
                disabledReason={jointReason}
                onClick={submitJointTest}
              />
            </div>
          </div>
        )}

        <div className="studio-p1-action-block">
          <h4 className="studio-p1-subhead">{t(locale, '返工 rework', 'Rework')}</h4>
          <div className="studio-p1-grid">
            <Field label={t(locale, 'stepId（来自方案步骤）', 'stepId (from plan steps)')}>
              <select value={effectiveReworkStepId} onChange={event => setReworkStepId(event.target.value)}>
                <option value="">{t(locale, '选择返工步骤…', 'Select rework step…')}</option>
                {steps.map(step => (
                  <option key={step.id} value={step.id}>
                    {step.id} · {step.projectCode || step.projectId || '—'} · {step.title || ''} [{step.access || 'write'} · {step.state || 'unknown'}]
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t(locale, 'reason（必填，1–2000 字符）', 'reason (required, 1–2000 chars)')} className="studio-p1-field--wide">
              <input
                value={reworkNote}
                onChange={event => setReworkNote(event.target.value)}
                placeholder={t(locale, '返工原因（会重置该步骤及下游）', 'Rework reason (resets this step and downstream)')}
              />
            </Field>
          </div>
          <div className="studio-p1-actions">
            <ActionButton
              label={t(locale, '请求返工 rework', 'Request rework')}
              busy={busyKey === 'rework'}
              disabledReason={reworkDisabledReason}
              onClick={submitRework}
            />
          </div>
        </div>

        <div className="studio-p1-action-block">
          <h4 className="studio-p1-subhead">{t(locale, '签收 accept_delivery', 'Accept delivery')}</h4>
          <Field label={t(locale, 'reason（可选，≤2000 字符）', 'reason (optional, ≤2000 chars)')}>
            <input
              value={acceptReason}
              onChange={event => setAcceptReason(event.target.value)}
              placeholder={t(locale, '签收说明（可选）', 'Acceptance note (optional)')}
            />
          </Field>
          {fallbackActionIdNote ? <p className="studio-p1-hint">{fallbackActionIdNote}</p> : null}
          <div className="studio-p1-actions">
            <ActionButton
              label={t(locale, '签收交付 accept_delivery', 'Accept delivery (accept_delivery)')}
              variant="primary"
              busy={busyKey === 'accept'}
              disabledReason={acceptDisabledReason}
              onClick={submitAccept}
            />
          </div>
        </div>

        <div className="studio-p1-action-block">
          <h4 className="studio-p1-subhead">{t(locale, '继续修订 continue_revision', 'Continue revision')}</h4>
          <Field label={t(locale, 'reason（必填，1–4000 字符，新修改目标）', 'reason (required, 1–4000 chars, next goal)')}>
            <textarea
              rows={2}
              value={continueReason}
              onChange={event => setContinueReason(event.target.value)}
              placeholder={t(locale, '仅已签收交付可开启下一修订', 'Only an accepted delivery can start the next revision')}
            />
          </Field>
          <div className="studio-p1-actions">
            <ActionButton
              label={t(locale, '继续修订 continue_revision', 'Continue revision (continue_revision)')}
              busy={busyKey === 'continue'}
              disabledReason={continueDisabledReason}
              onClick={submitContinue}
            />
          </div>
        </div>
      </Section>

      <Section
        title={t(locale, '调度与生命周期控制', 'Dispatch & lifecycle controls')}
        subtitle={t(
          locale,
          'pause_dispatch / resume_dispatch（activeHoldId）/ stop_current_run（activeAttemptIds）/ cancel（confirm:true，不可恢复）。',
          'pause_dispatch / resume_dispatch (activeHoldId) / stop_current_run (activeAttemptIds) / cancel (confirm:true, irreversible).',
        )}
      >
        <div className="studio-p1-kv">
          <span>
            state <StateBadge state={conversationState || 'unknown'} />
          </span>
          <span className="studio-p1-mono">activeHoldId {activeHoldId ?? '—'}</span>
          <span>activeAttemptIds {activeAttemptCount > 0 ? activeAttemptIds.join(', ') : '—'}</span>
          {projection?.dispatchControl ? (
            <span>
              control {projection.dispatchControl.action ?? '—'}
              {projection.dispatchControl.reason ? ` · ${projection.dispatchControl.reason}` : ''}
              {projection.dispatchControl.createdAt ? ` · ${formatStamp(projection.dispatchControl.createdAt)}` : ''}
            </span>
          ) : null}
        </div>
        {takeoverTargets.length > 0 ? (
          <div className="studio-p1-chips" aria-label={t(locale, '接管目标 takeoverTargets', 'Takeover targets')}>
            {takeoverTargets.map(target => (
              <span key={target.projectId} className="studio-p1-chip studio-p1-mono">
                {target.projectCode || target.projectId} · impact {target.currentImpactRevision ?? '—'} ·{' '}
                {target.activeTakeoverId ? t(locale, '接管中', 'takeover active') : t(locale, '未接管', 'no takeover')}
              </span>
            ))}
          </div>
        ) : null}
        <Field label={t(locale, 'reason（可选，≤2000 字符，用于暂停/恢复/停止/取消）', 'reason (optional, ≤2000 chars, shared by pause/resume/stop/cancel)')}>
          <input
            value={flowReason}
            onChange={event => setFlowReason(event.target.value)}
            placeholder={t(locale, '操作原因（可选）', 'Reason (optional)')}
          />
        </Field>
        <div className="studio-p1-actions">
          <ActionButton
            label={t(locale, '暂缓 pause_dispatch', 'Pause dispatch')}
            busy={busyKey === 'pause'}
            disabledReason={pauseDisabledReason}
            onClick={submitPause}
          />
          <ActionButton
            label={t(locale, '恢复 resume_dispatch', 'Resume dispatch')}
            busy={busyKey === 'resume'}
            disabledReason={resumeDisabledReason}
            onClick={submitResume}
          />
          <ActionButton
            label={t(locale, '停止本轮 stop_current_run', 'Stop current run')}
            busy={busyKey === 'stop'}
            disabledReason={stopDisabledReason}
            onClick={submitStop}
          />
        </div>
        <div className="studio-p1-actions">
          <ActionButton
            label={t(locale, '取消会话 cancel', 'Cancel conversation')}
            variant="danger"
            busy={busyKey === 'cancel'}
            disabledReason={cancelDisabledReason}
            onClick={submitCancel}
          />
          <div className="studio-p1-check-wrap">
            <label className="studio-p1-check">
              <input
                type="checkbox"
                checked={cancelConfirm}
                onChange={event => setCancelConfirm(event.target.checked)}
              />
              <span>{t(locale, '确认取消会话（confirm:true，不可恢复）', 'Confirm cancel (confirm:true, irreversible)')}</span>
            </label>
            {readOnlyReason ? <span className="studio-p1-hint">{readOnlyReason}</span> : null}
          </div>
        </div>
      </Section>

      <Section
        title={t(locale, `交付历史 deliveries（${deliveries.length}）`, `Delivery history (${deliveries.length})`)}
        subtitle={t(locale, '展示投影中的全部交付修订。', 'All delivery revisions from the projection.')}
      >
        {deliveries.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '暂无交付历史。', 'No delivery history yet.')}</p>
        ) : (
          <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '交付历史', 'Delivery history')}>
            {deliveries.map(delivery => {
              const isCurrent = currentDelivery?.id === delivery.id
              return (
                <li key={delivery.id} className={`studio-p1-card${isCurrent ? ' is-selected' : ''}`}>
                  <div className="studio-p1-card-head">
                    <span className="studio-p1-mono">
                      {delivery.id} · v{delivery.revision}
                    </span>
                    <span className="studio-p1-actions">
                      <StateBadge state={delivery.state} />
                      {isCurrent ? <StateBadge state={t(locale, '当前', 'current')} /> : null}
                    </span>
                  </div>
                  <div className="studio-p1-kv">
                    <span>
                      digest <span className="studio-p1-mono">{shortHash(delivery.digest)}</span>
                    </span>
                    <span>created {formatStamp(delivery.createdAt)}</span>
                    {delivery.planId ? (
                      <span>plan {delivery.planId}{delivery.planVersion !== undefined ? ` v${delivery.planVersion}` : ''}</span>
                    ) : null}
                    {delivery.reportSeq !== undefined ? <span>reportSeq {delivery.reportSeq}</span> : null}
                    {delivery.actionId ? (
                      <span>
                        actionId <span className="studio-p1-mono">{delivery.actionId}</span>
                      </span>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      {!projection ? (
        <LoadingLine>{t(locale, '会话投影加载中；动作字段会在投影返回后可编辑。', 'Conversation projection loading; actions unlock once it arrives.')}</LoadingLine>
      ) : null}
    </div>
  )
}
