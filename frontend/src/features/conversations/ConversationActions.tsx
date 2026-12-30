import { useMemo, useState, type ReactNode } from 'react'
import {
  AlertTriangle, Check, CircleAlert, CircleCheck, Clock3, FileText, GitBranch,
  LoaderCircle, MessageSquare, Play, Plus, RefreshCw, RotateCcw, ShieldAlert,
  ShieldCheck, Users, X,
} from 'lucide-react'
import type {
  ConversationProjection,
  DeliveryRevision,
  JointTestStatusView,
  Locale,
  PendingDecision,
  Project,
  ProjectTakeover,
  RetryableJob,
  TakeoverTarget,
} from '../../types'

export type ConversationActionHandler = (
  label: string,
  payload: Record<string, unknown> & { action: string },
  successText?: string,
) => Promise<boolean>

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

function timeLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.valueOf())) return iso
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function shortDigest(value: string | null | undefined): string {
  if (!value) return '—'
  return value.length > 16 ? `${value.slice(0, 16)}…` : value
}

function deliveryStateLabel(state: DeliveryRevision['state'], locale: Locale): string {
  const labels: Record<DeliveryRevision['state'], [string, string]> = {
    draft: ['草稿', 'Draft'],
    pending: ['等待签收', 'Awaiting acceptance'],
    accepted: ['已签收', 'Accepted'],
    rework_requested: ['已请求返工', 'Rework requested'],
    superseded: ['已被替代', 'Superseded'],
  }
  return labels[state][locale === 'en' ? 1 : 0]
}

function jointStateLabel(state: JointTestStatusView['state'] | string, locale: Locale): string {
  const labels: Record<string, [string, string]> = {
    not_run: ['尚未联调', 'Not run'],
    queued: ['联调排队中', 'Queued'],
    running: ['联调中', 'Running'],
    passed: ['联调通过', 'Passed'],
    failed: ['联调未通过', 'Failed'],
    interrupted: ['联调中断', 'Interrupted'],
    unknown: ['联调结果未知', 'Unknown'],
    unconfigured: ['联调未配置', 'Not configured'],
    not_ready: ['联调未就绪', 'Not ready'],
    stale: ['联调结果已过期', 'Stale'],
  }
  return (labels[state] ?? [state, state])[locale === 'en' ? 1 : 0]
}

function decisionKindLabel(kind: PendingDecision['kind'], locale: Locale): string {
  const labels: Record<PendingDecision['kind'], [string, string]> = {
    case: ['协作事项', 'Case'],
    message: ['升级留言', 'Message'],
    decision: ['正式决定', 'Decision'],
    approval: ['写入审批', 'Approval'],
  }
  return labels[kind][locale === 'en' ? 1 : 0]
}

function ActionDialog({
  title,
  locale,
  busy,
  submitLabel,
  submitDisabled,
  error,
  onClose,
  onSubmit,
  children,
}: {
  title: string
  locale: Locale
  busy: boolean
  submitLabel: string
  submitDisabled?: boolean
  error?: string
  onClose: () => void
  onSubmit: () => void
  children: ReactNode
}) {
  return (
    <div
      className="v5-modal-backdrop"
      role="presentation"
      onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}
    >
      <div className="v5-modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
        {error && <div className="v5-inline-error" role="alert">{error}</div>}
        <div className="v5-modal-actions">
          <button type="button" className="v5-text-button" onClick={onClose} disabled={busy}>
            {t(locale, '取消', 'Cancel')}
          </button>
          <button type="button" className="v5-primary" onClick={onSubmit} disabled={busy || submitDisabled}>
            {busy ? <LoaderCircle size={14} className="v5-spin" /> : <Check size={14} />}
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function JointTestDetails({
  locale,
  jointTest,
  frozen,
}: {
  locale: Locale
  jointTest?: JointTestStatusView
  frozen?: DeliveryRevision['evidence']['joint']
}) {
  if (jointTest) {
    const latest = jointTest.latest
    const result = latest?.result
    return (
      <div className="v5-joint-detail">
        <div className="v5-joint-meta">
          <span className="v5-chip" data-state={jointTest.state}>{jointStateLabel(jointTest.state, locale)}</span>
          <span className="v5-chip">{jointTest.required ? t(locale, '必需联调', 'Required') : t(locale, '可选联调', 'Optional')}</span>
          {jointTest.requiredReason && <span className="v5-muted-line">{jointTest.requiredReason}</span>}
        </div>
        {jointTest.required && (
          <p className="v5-joint-runner">
            {t(locale, '联调 runner：', 'Joint runner: ')}
            {jointTest.runner.configured
              ? jointTest.runner.valid
                ? t(locale, `已配置并校验（${shortDigest(jointTest.runner.digest)}）`, `Configured and verified (${shortDigest(jointTest.runner.digest)})`)
                : t(locale, `配置无效：${jointTest.runner.reason ?? '未知原因'}`, `Invalid: ${jointTest.runner.reason ?? 'unknown'}`)
              : t(locale, `未配置${jointTest.runner.reason ? `：${jointTest.runner.reason}` : ''}`, `Not configured${jointTest.runner.reason ? `: ${jointTest.runner.reason}` : ''}`)}
          </p>
        )}
        {jointTest.projects.length > 0 && (
          <div className="v5-joint-projects">
            <span>{t(locale, '联调仓库', 'Projects')}</span>
            {jointTest.projects.map((project) => (
              <code key={`${project.code}:${project.attemptId}`} title={project.commit}>{project.code} · {shortDigest(project.commit)}</code>
            ))}
          </div>
        )}
        {jointTest.blockers.length > 0 && (
          <ul className="v5-blocker-list">
            {jointTest.blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}
          </ul>
        )}
        {jointTest.reason && <p className="v5-muted-line">{jointTest.reason}</p>}
        {latest && (
          <div className="v5-joint-latest" data-state={latest.state}>
            <div className="v5-joint-latest-head">
              <strong>{t(locale, `最新联调尝试 #${latest.attempt}`, `Latest joint attempt #${latest.attempt}`)}</strong>
              <span>{jointStateLabel(latest.state, locale)}</span>
              <code>{shortDigest(latest.resultDigest)}</code>
            </div>
            {latest.error && <p className="v5-inline-error">{latest.error}</p>}
            {result && (
              <>
                <p className="v5-joint-summary">{result.summary}</p>
                {result.failureProjects.length > 0 && (
                  <p className="v5-joint-failure">{t(locale, `失败仓库：${result.failureProjects.join('、')}`, `Failing projects: ${result.failureProjects.join(', ')}`)}</p>
                )}
                <ul className="v5-joint-checks">
                  {result.checks.map((check, index) => (
                    <li key={`${check.name}-${index}`} data-passed={check.passed}>
                      {check.passed ? <CircleCheck size={13} /> : <CircleAlert size={13} />}
                      <span>{check.name}</span>
                      {check.detail && <small>{check.detail}</small>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        {jointTest.history.length > 0 && (
          <details className="v5-joint-history">
            <summary>{t(locale, `联调历史（${jointTest.history.length} 次）`, `Joint history (${jointTest.history.length})`)}</summary>
            <ul>
              {jointTest.history.map((attempt) => (
                <li key={attempt.id}>
                  <strong>#{attempt.attempt}</strong>
                  <span data-state={attempt.state}>{jointStateLabel(attempt.state, locale)}</span>
                  <code>{shortDigest(attempt.resultDigest)}</code>
                  {attempt.failureProjects.length > 0 && <small>{attempt.failureProjects.join(' / ')}</small>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    )
  }
  if (!frozen) return <p className="v5-muted-line">{t(locale, '当前没有联调记录。', 'No joint test record is available.')}</p>
  return (
    <div className="v5-joint-detail">
      <div className="v5-joint-meta">
        <span className="v5-chip">{frozen.required ? t(locale, '必需联调', 'Required') : t(locale, '无需联调', 'Not required')}</span>
        <span className="v5-chip">{jointStateLabel(frozen.state, locale)}</span>
        {frozen.attemptId && <code>{frozen.attemptId}</code>}
        {frozen.resultDigest && <code title={frozen.resultDigest}>{shortDigest(frozen.resultDigest)}</code>}
      </div>
      {frozen.requiredReason && <p className="v5-muted-line">{frozen.requiredReason}</p>}
    </div>
  )
}

export function DeliveryCard({
  locale,
  view,
  delivery,
  itemBody,
  itemCreatedAt,
  busyAction,
  readOnly,
  onAction,
  onPrepareFollowup,
}: {
  locale: Locale
  view: ConversationProjection
  delivery: DeliveryRevision
  itemBody?: string | null
  itemCreatedAt: string
  busyAction: string
  readOnly: boolean
  onAction: ConversationActionHandler
  onPrepareFollowup: () => void
}) {
  const isCurrent = view.currentDelivery?.id === delivery.id
  const evidence = delivery.evidence
  const steps = evidence?.steps ?? []
  const contracts = evidence?.contracts ?? []
  const verification = evidence?.verification ?? { passed: 0, failed: 0, checks: [] }
  const frozenJoint = evidence?.joint
  const jointTest = isCurrent && delivery.state === 'pending' ? view.jointTest : undefined
  const blockers = isCurrent && delivery.state === 'pending' ? (view.deliveryGate?.blockers ?? []) : []
  const decisions = (view.deliveryDecisions ?? []).filter((decision) => decision.deliveryRevisionId === delivery.id)
  const activeTakeovers = (view.takeovers ?? []).filter((takeover) => takeover.active)
  const locked = readOnly || !view.capabilities.canEdit
  const canRunJoint = Boolean(jointTest && !locked && (jointTest.canRun || jointTest.canRerun))
  const canAccept = isCurrent && delivery.state === 'pending' && !locked && blockers.length === 0
  const canRework = isCurrent && delivery.state === 'pending' && !locked && steps.length > 0
  const canContinue = isCurrent && delivery.state === 'accepted' && !locked && activeTakeovers.length === 0
  const followupAvailable = view.deliveryFollowup?.available !== false
  const [dialog, setDialog] = useState<'accept' | 'rework' | 'continue' | null>(null)
  const [reason, setReason] = useState('')
  const [stepId, setStepId] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [actionError, setActionError] = useState('')

  const openDialog = (kind: 'accept' | 'rework' | 'continue') => {
    setDialog(kind)
    setReason('')
    setStepId(steps[0]?.stepId ?? '')
    setDialogError('')
  }

  const runJoint = async () => {
    if (!jointTest || !canRunJoint) return
    setActionError('')
    const ok = await onAction('run_joint_test', {
      action: 'run_joint_test',
      deliveryRevisionId: delivery.id,
      digest: delivery.digest,
      ...(jointTest.latest ? { previousAttemptId: jointTest.latest.id } : {}),
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, '已创建新的联调尝试；等待最新结果更新门禁。', 'A new joint attempt was queued; the gate will update with its latest result.'))
    if (!ok) setActionError(t(locale, '联调未能启动，请核对门禁和最新状态。', 'The joint test could not start; check the gate and latest state.'))
  }

  const submitDialog = async () => {
    if (!dialog) return
    const trimmed = reason.trim()
    if (dialog !== 'accept' && !trimmed) {
      setDialogError(t(locale, '请填写原因。', 'Please enter a reason.'))
      return
    }
    if (dialog === 'rework' && !stepId) {
      setDialogError(t(locale, '请选择需要返工的步骤。', 'Choose a step to rework.'))
      return
    }
    setDialogError('')
    let ok = false
    if (dialog === 'accept') {
      ok = await onAction('accept_delivery', {
        action: 'accept_delivery',
        deliveryRevisionId: delivery.id,
        digest: delivery.digest,
        actionId: delivery.actionId,
        reportSeq: delivery.reportSeq,
        expectedConversationRevision: view.conversation.revision,
        ...(trimmed ? { reason: trimmed } : {}),
      }, t(locale, `已签收交付 v${delivery.revision}；证据已冻结，可只读追问或显式继续修订。`, `Delivery v${delivery.revision} accepted; evidence is frozen for read-only follow-up or a new revision.`))
    } else if (dialog === 'rework') {
      ok = await onAction('rework', {
        action: 'rework',
        deliveryRevisionId: delivery.id,
        digest: delivery.digest,
        stepId,
        reason: trimmed,
        expectedConversationRevision: view.conversation.revision,
      }, t(locale, '已请求返工；受影响步骤将按原授权范围重新执行并生成新交付修订。', 'Rework requested; affected steps will run again within the authorized scope.'))
    } else {
      ok = await onAction('continue_revision', {
        action: 'continue_revision',
        deliveryRevisionId: delivery.id,
        digest: delivery.digest,
        reason: trimmed,
        expectedConversationRevision: view.conversation.revision,
      }, t(locale, '已创建下一交付修订草稿；已签收修订保持不可变，新范围需要重新授权。', 'Next delivery revision draft created; the accepted revision stays immutable and new scope needs authorization.'))
    }
    if (ok) {
      setDialog(null)
      setReason('')
      setDialogError('')
    } else {
      setDialogError(t(locale, '动作未生效，请核对最新门禁与版本后重试。', 'The action did not apply; review the latest gate and revision, then retry.'))
    }
  }

  const jointButtonTitle = jointTest
    ? jointTest.reason || jointTest.blockers[0] || (locked ? t(locale, '历史回放或只读状态不可操作。', 'Read-only state; actions are unavailable.') : undefined)
    : undefined

  return (
    <article
      className="v5-item v5-delivery-card"
      data-kind="delivery"
      data-testid="delivery-card"
      data-delivery-id={delivery.id}
      data-state={delivery.state}
      data-current={isCurrent}
    >
      <header className="v5-delivery-head">
        <div>
          <span className="v5-eyebrow">{t(locale, `交付修订 v${delivery.revision}`, `Delivery revision v${delivery.revision}`)}</span>
          <h2>{deliveryStateLabel(delivery.state, locale)}</h2>
        </div>
        <div className="v5-delivery-badges">
          <span className="v5-status-pill" data-tone={delivery.state === 'accepted' ? 'success' : delivery.state === 'rework_requested' ? 'warning' : 'running'}>
            {deliveryStateLabel(delivery.state, locale)}
          </span>
          <span className="v5-chip">{isCurrent ? t(locale, '当前修订', 'Current revision') : t(locale, '历史修订', 'Historical revision')}</span>
          <span className="v5-chip"><Clock3 size={11} /> {timeLabel(itemCreatedAt || delivery.createdAt)}</span>
        </div>
      </header>
      <p className="v5-delivery-summary">{itemBody || t(locale, `交付修订 v${delivery.revision} 已生成。`, `Delivery revision v${delivery.revision} is ready.`)}</p>
      <div className="v5-delivery-digest">
        <code title={delivery.digest}>digest {shortDigest(delivery.digest)}</code>
        <span>{t(locale, `报告 #${delivery.reportSeq}`, `Report #${delivery.reportSeq}`)}</span>
        <span>{t(locale, `方案 v${delivery.planVersion}`, `Plan v${delivery.planVersion}`)}</span>
        {delivery.decidedBy && <span>{t(locale, `决定人：${delivery.decidedBy}`, `Decided by ${delivery.decidedBy}`)}</span>}
      </div>
      {(evidence?.planSummary || evidence?.goal) && (
        <div className="v5-delivery-goal">
          {evidence.goal && <p>{evidence.goal}</p>}
          {evidence.planSummary && <small>{evidence.planSummary}</small>}
        </div>
      )}

      <section className="v5-delivery-section">
        <div className="v5-delivery-section-head">
          <h3><GitBranch size={14} /> {t(locale, `步骤证据（${steps.length}）`, `Step evidence (${steps.length})`)}</h3>
          <span className="v5-muted-line">{t(locale, '按原始验收条件逐项映射', 'Mapped to original acceptance criteria')}</span>
        </div>
        {steps.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '没有步骤证据。', 'No step evidence.')}</p>
        ) : (
          <div className="v5-delivery-steps">
            {steps.map((step) => (
              <article className="v5-delivery-step" data-state={step.acceptanceState} key={step.stepId}>
                <div className="v5-delivery-step-head">
                  <strong>{step.projectCode}</strong>
                  <span>{step.title}</span>
                  <span className="v5-chip" data-state={step.acceptanceState}>{step.acceptanceState}</span>
                </div>
                <div className="v5-delivery-step-meta">
                  <span>{step.access === 'write' ? t(locale, '可写', 'Write') : t(locale, '只读', 'Read')}</span>
                  {step.harness && <span>{step.harness}</span>}
                  {step.attemptId && <code>{step.attemptId}</code>}
                  {step.commit && <code title={step.commit}>commit {shortDigest(step.commit)}</code>}
                  {step.files.length > 0 && <span>{t(locale, `${step.files.length} 个文件`, `${step.files.length} files`)}</span>}
                  {step.tests.length > 0 && <span>{t(locale, `${step.tests.reduce((sum, test) => sum + test.passed, 0)} 项测试通过`, `${step.tests.reduce((sum, test) => sum + test.passed, 0)} tests passed`)}</span>}
                </div>
                {step.acceptanceNote && <p className="v5-delivery-note">{step.acceptanceNote}</p>}
                <details className="v5-delivery-step-details">
                  <summary>{t(locale, '展开验收、文件与测试', 'Show acceptance, files and tests')}</summary>
                  {step.description && <p>{step.description}</p>}
                  {step.acceptance.length > 0 && (
                    <ul className="v5-plan-acceptance">
                      {step.acceptance.map((line, index) => <li key={index}>{line}</li>)}
                    </ul>
                  )}
                  {step.files.length > 0 && (
                    <ul className="v5-change-files">
                      {step.files.map((file, index) => (
                        <li key={`${file.path}-${index}`}>
                          <code>{file.path}</code>
                          <span className="v5-add">+{file.additions}</span>
                          <span className="v5-del">-{file.deletions}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {step.tests.length > 0 && (
                    <ul className="v5-delivery-tests">
                      {step.tests.map((test, index) => (
                        <li key={index}>{test.passed}/{test.total} {t(locale, '通过', 'passed')}{test.summary ? ` · ${test.summary}` : ''}</li>
                      ))}
                    </ul>
                  )}
                  {step.evidenceItemSeqs.length > 0 && (
                    <div className="v5-evidence-refs">
                      {step.evidenceItemSeqs.map((seq) => <code key={seq}>#{seq}</code>)}
                    </div>
                  )}
                </details>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="v5-delivery-section">
        <div className="v5-delivery-section-head">
          <h3><CircleCheck size={14} /> {t(locale, '验证矩阵', 'Verification')}</h3>
          <span className="v5-delivery-counts">
            <span className="v5-add">{verification.passed} {t(locale, '通过', 'passed')}</span>
            <span className={verification.failed > 0 ? 'v5-del' : ''}>{verification.failed} {t(locale, '失败', 'failed')}</span>
          </span>
        </div>
        {verification.checks.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '没有验证检查记录。', 'No verification checks recorded.')}</p>
        ) : (
          <ul className="v5-delivery-checks">
            {verification.checks.map((check, index) => (
              <li key={`${check.name}-${index}`} data-passed={check.passed}>
                {check.passed ? <CircleCheck size={13} /> : <CircleAlert size={13} />}
                <span>{check.name}</span>
                {check.detail && <small>{check.detail}</small>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {contracts.length > 0 && (
        <section className="v5-delivery-section">
          <div className="v5-delivery-section-head">
            <h3><FileText size={14} /> {t(locale, '共享契约', 'Shared contracts')}</h3>
            <span className="v5-muted-line">{t(locale, '提供方交付与消费方核对均绑定尝试', 'Provider delivery and consumer verification are attempt-bound')}</span>
          </div>
          <ul className="v5-delivery-contracts">
            {contracts.map((contract) => (
              <li key={`${contract.id}:${contract.version}`}>
                <div>
                  <strong>{contract.topic || contract.id}</strong>
                  <span>{contract.fromProjectCode} → {contract.toProjectCode} · v{contract.version}</span>
                </div>
                <span className="v5-chip" data-state={contract.state}>{contract.state}</span>
                <code title={contract.checksum}>sha256 {shortDigest(contract.checksum)}</code>
                {contract.deliveredAttemptId && <code>{contract.deliveredAttemptId}</code>}
                {contract.verifiedAttemptId && <code>{contract.verifiedAttemptId}</code>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="v5-delivery-section v5-delivery-joint">
        <div className="v5-delivery-section-head">
          <h3><ShieldCheck size={14} /> {t(locale, '联调门禁', 'Joint test gate')}</h3>
          <div className="v5-delivery-joint-actions">
            {jointTest && isCurrent && delivery.state === 'pending' && (
              <button
                type="button"
                className="v5-primary v5-small"
                onClick={() => void runJoint()}
                disabled={!canRunJoint || busyAction === 'run_joint_test'}
                title={jointButtonTitle}
              >
                {busyAction === 'run_joint_test' ? <LoaderCircle size={13} className="v5-spin" /> : jointTest.latest ? <RotateCcw size={13} /> : <Play size={13} />}
                {jointTest.latest ? t(locale, '重新联调', 'Rerun joint test') : t(locale, '运行联调', 'Run joint test')}
              </button>
            )}
          </div>
        </div>
        <JointTestDetails locale={locale} jointTest={jointTest} frozen={frozenJoint} />
      </section>

      {isCurrent && delivery.state === 'pending' && (
        <section className={`v5-delivery-section v5-delivery-gate ${blockers.length ? 'has-blockers' : ''}`}>
          <div className="v5-delivery-section-head">
            <h3><ShieldAlert size={14} /> {t(locale, '签收门禁', 'Acceptance gate')}</h3>
            <span className="v5-chip">{blockers.length ? t(locale, `${blockers.length} 项阻塞`, `${blockers.length} blockers`) : t(locale, '已满足', 'Clear')}</span>
          </div>
          {blockers.length === 0 ? (
            <p className="v5-muted-line">{t(locale, '当前修订已满足门禁，可以签收。', 'The current revision satisfies all gates and can be accepted.')}</p>
          ) : (
            <ul className="v5-blocker-list">
              {blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}
            </ul>
          )}
        </section>
      )}

      {decisions.length > 0 && (
        <section className="v5-delivery-section">
          <div className="v5-delivery-section-head">
            <h3><MessageSquare size={14} /> {t(locale, '交付决定', 'Delivery decisions')}</h3>
          </div>
          <ul className="v5-delivery-decisions">
            {decisions.map((decision) => (
              <li key={decision.id}>
                <strong>{decision.action === 'accepted' ? t(locale, '签收', 'Accepted') : decision.action === 'rework' ? t(locale, '返工', 'Rework') : t(locale, '继续修订', 'Continue revision')}</strong>
                <span>{decision.reason}</span>
                <time>{timeLabel(decision.createdAt)}</time>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="v5-delivery-footer">
        <div className="v5-delivery-actions">
          {isCurrent && delivery.state === 'pending' && (
            <>
              <button
                type="button"
                className="v5-primary"
                disabled={!canAccept || busyAction === 'accept_delivery'}
                onClick={() => openDialog('accept')}
                title={blockers.length ? blockers.join('\n') : locked ? t(locale, '当前为只读状态。', 'Read-only state.') : undefined}
              >
                {busyAction === 'accept_delivery' ? <LoaderCircle size={14} className="v5-spin" /> : <ShieldCheck size={14} />}
                {t(locale, '签收交付', 'Accept delivery')}
              </button>
              <button
                type="button"
                className="v5-outline-button"
                disabled={!canRework || busyAction === 'rework'}
                onClick={() => openDialog('rework')}
                title={steps.length === 0 ? t(locale, '没有可返工步骤。', 'No reworkable step.') : undefined}
              >
                <RotateCcw size={14} /> {t(locale, '返工', 'Rework')}
              </button>
            </>
          )}
          {isCurrent && delivery.state === 'accepted' && (
            <>
              <button
                type="button"
                className="v5-outline-button"
                disabled={locked || !followupAvailable}
                onClick={onPrepareFollowup}
                title={!followupAvailable ? view.deliveryFollowup?.reason : undefined}
              >
                <MessageSquare size={14} /> {t(locale, `基于交付 v${delivery.revision} 只读追问`, `Read-only follow-up on delivery v${delivery.revision}`)}
              </button>
              <button
                type="button"
                className="v5-primary"
                disabled={!canContinue || busyAction === 'continue_revision'}
                onClick={() => openDialog('continue')}
                title={activeTakeovers.length ? t(locale, '请先交还被人工接管的仓库，再开启下一修订。', 'Hand back active project takeovers before starting a new revision.') : undefined}
              >
                <Plus size={14} /> {t(locale, '继续修订', 'Continue revision')}
              </button>
            </>
          )}
          {!isCurrent && (
            <span className="v5-muted-line">{t(locale, '历史交付修订只读保存，不会原地修改。', 'Historical delivery revisions are preserved read-only and are never edited in place.')}</span>
          )}
        </div>
        {isCurrent && delivery.state === 'accepted' && (
          <p className="v5-delivery-followup-hint">
            {followupAvailable
              ? t(locale, '只读追问仅使用冻结交付证据，不读取当前工作树、不启用工具；需要改动请点“继续修订”。', 'Read-only follow-up uses only frozen delivery evidence, with no current worktree access or tools. Use "Continue revision" for changes.')
              : (view.deliveryFollowup?.reason ?? t(locale, '当前无法基于交付只读追问。', 'Read-only follow-up is unavailable.'))}
          </p>
        )}
        {actionError && <div className="v5-inline-error" role="alert">{actionError}</div>}
      </footer>

      {dialog === 'accept' && (
        <ActionDialog
          title={t(locale, `签收交付 v${delivery.revision}`, `Accept delivery v${delivery.revision}`)}
          locale={locale}
          busy={busyAction === 'accept_delivery'}
          submitLabel={t(locale, '确认签收', 'Confirm acceptance')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitDialog()}
        >
          <p className="v5-modal-text">
            {t(locale, '签收后本次交付证据、报告与检查结果将冻结；后续只能只读追问，或显式开启下一修订并重新授权。', 'Acceptance freezes this delivery evidence, report and checks. Later questions are read-only; changes require an explicit next revision and new authorization.')}
          </p>
          <div className="v5-modal-quote">
            <div>digest <code>{delivery.digest}</code></div>
            <div>{t(locale, `报告序号 #${delivery.reportSeq} · 步骤 ${steps.length} 个 · 验证 ${verification.passed}/${verification.checks.length} 通过`, `Report #${delivery.reportSeq} · ${steps.length} steps · ${verification.passed}/${verification.checks.length} checks passed`)}</div>
          </div>
          <label className="v5-field">
            <span>{t(locale, '签收说明（可选）', 'Acceptance note (optional)')}</span>
            <textarea aria-label={t(locale, '签收说明', 'Acceptance note')} value={reason} onChange={(event) => setReason(event.target.value)} rows={3} maxLength={2000} />
          </label>
        </ActionDialog>
      )}
      {dialog === 'rework' && (
        <ActionDialog
          title={t(locale, `请求返工交付 v${delivery.revision}`, `Request rework for delivery v${delivery.revision}`)}
          locale={locale}
          busy={busyAction === 'rework'}
          submitLabel={t(locale, '确认返工', 'Confirm rework')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitDialog()}
        >
          <p className="v5-modal-text">
            {t(locale, '返工会保留当前交付修订作为历史证据，并按依赖关系重新执行受影响步骤，完成后生成新的交付修订。', 'Rework preserves this delivery revision as history, reruns affected steps within the existing authorization, and produces a new delivery revision.')}
          </p>
          <label className="v5-field">
            <span>{t(locale, '返工步骤', 'Step to rework')}</span>
            <select aria-label={t(locale, '返工步骤', 'Step to rework')} value={stepId} onChange={(event) => setStepId(event.target.value)}>
              {steps.map((step) => <option key={step.stepId} value={step.stepId}>{step.projectCode} · {step.title}</option>)}
            </select>
          </label>
          <label className="v5-field">
            <span>{t(locale, '返工原因', 'Rework reason')}</span>
            <textarea aria-label={t(locale, '返工原因', 'Rework reason')} value={reason} onChange={(event) => setReason(event.target.value)} rows={3} maxLength={2000} placeholder={t(locale, '说明需要修正的具体问题', 'Describe what must be corrected')} />
          </label>
        </ActionDialog>
      )}
      {dialog === 'continue' && (
        <ActionDialog
          title={t(locale, `继续修订交付 v${delivery.revision}`, `Continue delivery v${delivery.revision}`)}
          locale={locale}
          busy={busyAction === 'continue_revision'}
          submitLabel={t(locale, '创建下一修订', 'Create next revision')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitDialog()}
        >
          <p className="v5-modal-text">
            {t(locale, '已签收修订不可修改。继续修订会创建新的工作回合和交付修订草稿，随后重新生成方案并获得范围授权。', 'Accepted revisions are immutable. Continuing creates a new work episode and delivery draft, then requires a new plan and scope authorization.')}
          </p>
          <label className="v5-field">
            <span>{t(locale, '下一修订目标', 'Next revision goal')}</span>
            <textarea aria-label={t(locale, '继续修订原因', 'Continue revision reason')} value={reason} onChange={(event) => setReason(event.target.value)} rows={4} maxLength={4000} placeholder={t(locale, '描述下一轮需要补充或改进的内容', 'Describe what the next revision should change or add')} />
          </label>
        </ActionDialog>
      )}
    </article>
  )
}

type CoordinationDialog =
  | { type: 'include' }
  | { type: 'targets' }
  | { type: 'takeover'; target: TakeoverTarget }
  | { type: 'note'; takeover: ProjectTakeover }
  | { type: 'handback'; takeover: ProjectTakeover }
  | { type: 'decision'; decision: PendingDecision; decisionValue: 'accepted' | 'rejected' | 'approved' }
  | null

export function CoordinationPanels({
  locale,
  view,
  projects,
  busyAction,
  readOnly,
  onAction,
}: {
  locale: Locale
  view: ConversationProjection
  projects: Project[]
  busyAction: string
  readOnly: boolean
  onAction: ConversationActionHandler
}) {
  const decisions = view.decisions ?? []
  const retryableJobs = view.retryableJobs ?? []
  const activeTakeovers = (view.takeovers ?? []).filter((takeover) => takeover.active)
  const targets = view.takeoverTargets ?? []
  const includable = useMemo(
    () => projects.filter((project) => !view.members.some((member) => member.projectId === project.id)),
    [projects, view.members],
  )
  const locked = readOnly || !view.capabilities.canEdit
  const [dialog, setDialog] = useState<CoordinationDialog>(null)
  const [projectId, setProjectId] = useState('')
  const [purpose, setPurpose] = useState('')
  const [noteBody, setNoteBody] = useState('')
  const [resolution, setResolution] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [actionError, setActionError] = useState('')

  const open = (next: CoordinationDialog, defaultProjectId = '') => {
    setDialog(next)
    setProjectId(defaultProjectId)
    setPurpose('')
    setNoteBody('')
    setResolution('')
    setDialogError('')
    setActionError('')
  }

  const submitInclude = async () => {
    if (!projectId) {
      setDialogError(t(locale, '请选择要加入的项目。', 'Choose a project to include.'))
      return
    }
    if (!purpose.trim()) {
      setDialogError(t(locale, '请填写加入目的。', 'Please enter the purpose.'))
      return
    }
    const ok = await onAction('include_project', {
      action: 'include_project',
      projectId,
      purpose: purpose.trim(),
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, '项目已加入会话；仅扩大只读调查范围，写入仍需新方案授权。', 'Project included for scoped read-only work; writes still require plan authorization.'))
    if (ok) setDialog(null)
    else setDialogError(t(locale, '加入项目未生效，请刷新后重试。', 'The project was not included; refresh and retry.'))
  }

  const submitTakeover = async (target: TakeoverTarget) => {
    const ok = await onAction('takeover', {
      action: 'takeover',
      projectId: target.projectId,
      expectedImpactRevision: target.currentImpactRevision,
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, `已接管 ${target.projectCode}；交还前不会启动该仓库的新步骤、回合或联调。`, `${target.projectCode} is under manual takeover; no new steps, turns or joint tests will start there until handback.`))
    if (ok) setDialog(null)
    else setDialogError(t(locale, '接管未生效，影响版本可能已变化，请刷新后重试。', 'Takeover did not apply; the impact revision may have changed. Refresh and retry.'))
  }

  const submitNote = async (takeover: ProjectTakeover) => {
    if (!noteBody.trim()) {
      setDialogError(t(locale, '请填写项目说明。', 'Please enter a project note.'))
      return
    }
    const ok = await onAction('project_note', {
      action: 'project_note',
      projectId: takeover.projectId,
      token: takeover.token,
      body: noteBody.trim(),
    }, t(locale, '项目说明已记录到接管审计中。', 'Project note recorded in the takeover audit.'))
    if (ok) setDialog(null)
    else setDialogError(t(locale, '项目说明未记录，请核对接管状态。', 'The note was not recorded; check the takeover state.'))
  }

  const submitHandback = async (takeover: ProjectTakeover) => {
    const target = targets.find((entry) => entry.projectId === takeover.projectId)
    const ok = await onAction('handback', {
      action: 'handback',
      projectId: takeover.projectId,
      token: takeover.token,
      expectedImpactRevision: target?.currentImpactRevision ?? takeover.currentImpactRevision,
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, `已交还 ${takeover.projectCode}；后续调度将重新检查依赖、接管和授权门禁。`, `${takeover.projectCode} handed back; scheduling will re-check dependencies, takeover and authorization gates.`))
    if (ok) setDialog(null)
    else setDialogError(t(locale, '交还未生效，影响版本可能已变化，请刷新后重试。', 'Handback did not apply; the impact revision may have changed. Refresh and retry.'))
  }

  const submitDecision = async (decision: PendingDecision, decisionValue: 'accepted' | 'rejected' | 'approved') => {
    if (!resolution.trim()) {
      setDialogError(t(locale, '请填写处理说明。', 'Please enter a resolution.'))
      return
    }
    const ok = await onAction('decide', {
      action: 'decide',
      kind: decision.kind,
      targetId: decision.targetId,
      decision: decisionValue,
      resolution: resolution.trim(),
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, '决策已记录并应用到对应协作对象。', 'Decision recorded and applied to the related collaboration object.'))
    if (ok) setDialog(null)
    else setDialogError(t(locale, '决策未生效，目标可能已变化，请刷新后重试。', 'The decision did not apply; the target may have changed. Refresh and retry.'))
  }

  const retryJob = async (job: RetryableJob) => {
    setActionError('')
    const ok = await onAction('retry_job', {
      action: 'retry_job',
      jobId: job.id,
      kind: job.kind,
      expectedConversationRevision: view.conversation.revision,
    }, t(locale, '已重试指定失败作业；不会重放旧执行尝试。', 'The exact failed job was retried; old execution attempts are not replayed.'))
    if (!ok) setActionError(t(locale, '重试未生效，作业可能已被处理，请刷新。', 'Retry did not apply; the job may already be handled. Refresh.'))
  }

  if (
    decisions.length === 0 &&
    retryableJobs.length === 0 &&
    activeTakeovers.length === 0 &&
    targets.length === 0 &&
    includable.length === 0
  ) return null

  const activeDecision = dialog?.type === 'decision' ? dialog : null

  return (
    <section className="v5-coordination-panels" aria-label={t(locale, '协作与门禁', 'Collaboration and gates')}>
      <div className="v5-coordination-bar">
        <div className="v5-coordination-title">
          <ShieldAlert size={15} />
          <strong>{t(locale, '协作与门禁', 'Collaboration & gates')}</strong>
          <span>
            {t(
              locale,
              `${decisions.length} 项待决策 · ${retryableJobs.length} 个失败作业 · ${activeTakeovers.length} 个接管`,
              `${decisions.length} decisions · ${retryableJobs.length} failed jobs · ${activeTakeovers.length} takeovers`,
            )}
          </span>
        </div>
        <div className="v5-coordination-actions">
          <button
            type="button"
            className="v5-outline-button v5-small"
            disabled={locked || includable.length === 0}
            onClick={() => open({ type: 'include' }, includable[0]?.id ?? '')}
            title={includable.length === 0 ? t(locale, '所有已登记项目都在会话中。', 'All registered projects are already in this conversation.') : undefined}
          >
            <Plus size={13} /> {t(locale, '加入项目', 'Include project')}
          </button>
          <button
            type="button"
            className="v5-outline-button v5-small"
            disabled={locked || targets.length === 0}
            onClick={() => open({ type: 'targets' })}
          >
            <Users size={13} /> {t(locale, `人工接管${activeTakeovers.length ? ` (${activeTakeovers.length})` : ''}`, `Manual takeover${activeTakeovers.length ? ` (${activeTakeovers.length})` : ''}`)}
          </button>
        </div>
      </div>

      {decisions.length > 0 && (
        <div className="v5-coordination-section">
          <h3><MessageSquare size={14} /> {t(locale, `待你决策（${decisions.length}）`, `Pending decisions (${decisions.length})`)}</h3>
          <div className="v5-decision-pending-grid">
            {decisions.map((decision) => {
              const positive = decision.kind === 'approval' ? 'approved' : 'accepted'
              return (
                <article className="v5-decision-pending-card" data-testid="pending-decision" data-kind={decision.kind} key={decision.id}>
                  <div className="v5-decision-pending-head">
                    <span className="v5-chip">{decisionKindLabel(decision.kind, locale)}</span>
                    {decision.projectCode && <code>{decision.projectCode}</code>}
                    {decision.blocking && <span className="v5-chip is-warning">{t(locale, '阻塞', 'Blocking')}</span>}
                    <time>{timeLabel(decision.createdAt)}</time>
                  </div>
                  <strong>{decision.title}</strong>
                  <p>{decision.body}</p>
                  <div className="v5-decision-pending-actions">
                    <button type="button" className="v5-primary v5-small" disabled={locked} onClick={() => open({ type: 'decision', decision, decisionValue: positive })}>
                      <Check size={13} /> {decision.kind === 'approval' ? t(locale, '批准', 'Approve') : t(locale, '接受', 'Accept')}
                    </button>
                    <button type="button" className="v5-outline-button v5-small" disabled={locked} onClick={() => open({ type: 'decision', decision, decisionValue: 'rejected' })}>
                      <X size={13} /> {t(locale, '拒绝', 'Reject')}
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        </div>
      )}

      {retryableJobs.length > 0 && (
        <div className="v5-coordination-section">
          <h3><RefreshCw size={14} /> {t(locale, `失败作业可重试（${retryableJobs.length}）`, `Retryable failed jobs (${retryableJobs.length})`)}</h3>
          <div className="v5-retry-list">
            {retryableJobs.map((job) => (
              <article className="v5-retry-card" data-testid="retryable-job" data-kind={job.kind} key={`${job.kind}:${job.id}`}>
                <div>
                  <strong>{job.label}</strong>
                  <span>
                    {job.kind === 'coordinator_job'
                      ? t(locale, '协调员作业', 'Coordinator job')
                      : job.kind === 'v5_coordinator_job'
                        ? t(locale, '自动协调作业', 'Automatic coordination job')
                        : t(locale, '结果归档作业', 'Finalization job')}
                    {' · '}
                    {timeLabel(job.updatedAt)}
                  </span>
                  {job.error && <p>{job.error}</p>}
                </div>
                <button
                  type="button"
                  className="v5-outline-button v5-small"
                  disabled={locked || busyAction === 'retry_job'}
                  onClick={() => void retryJob(job)}
                >
                  {busyAction === 'retry_job' ? <LoaderCircle size={13} className="v5-spin" /> : <RotateCcw size={13} />}
                  {t(locale, '重试作业', 'Retry job')}
                </button>
              </article>
            ))}
          </div>
        </div>
      )}

      {activeTakeovers.length > 0 && (
        <div className="v5-coordination-section">
          <h3><ShieldAlert size={14} /> {t(locale, `人工接管中（${activeTakeovers.length}）`, `Active takeovers (${activeTakeovers.length})`)}</h3>
          <div className="v5-takeover-grid">
            {activeTakeovers.map((takeover) => (
              <article className="v5-takeover-card" data-testid="active-takeover" key={takeover.id}>
                <div className="v5-takeover-head">
                  <strong>{takeover.projectCode}</strong>
                  <span className="v5-chip is-warning">{t(locale, '人工接管中', 'Manual takeover')}</span>
                  <code title={takeover.currentImpactRevision}>{shortDigest(takeover.currentImpactRevision)}</code>
                </div>
                <p className="v5-takeover-warning">
                  <AlertTriangle size={13} /> {t(locale, '接管期间不会启动该仓库的新步骤、回合或联调。', 'No new steps, turns or joint tests will start for this project during takeover.')}
                </p>
                <div className="v5-takeover-meta">
                  <span>{t(locale, `运行中 ${takeover.runningAttemptIds.length}`, `${takeover.runningAttemptIds.length} running`)}</span>
                  <span>{t(locale, `排队输入 ${takeover.queuedInputCount}`, `${takeover.queuedInputCount} queued inputs`)}</span>
                  {takeover.blocked && <span>{t(locale, `当前阻塞：${takeover.blocked}`, `Blocked by ${takeover.blocked}`)}</span>}
                  {takeover.changed && <span className="v5-joint-failure">{t(locale, '仓库已发生变化', 'Worktree changed')}</span>}
                </div>
                {takeover.notes.length > 0 && (
                  <ul className="v5-takeover-notes">
                    {takeover.notes.map((note, index) => (
                      <li key={`${note.at}-${index}`}><time>{timeLabel(note.at)}</time><span>{note.body}</span></li>
                    ))}
                  </ul>
                )}
                <div className="v5-takeover-actions">
                  <button type="button" className="v5-outline-button v5-small" disabled={locked} onClick={() => open({ type: 'note', takeover })}>
                    <MessageSquare size={13} /> {t(locale, '记录说明', 'Add note')}
                  </button>
                  <button type="button" className="v5-primary v5-small" disabled={locked} onClick={() => open({ type: 'handback', takeover })}>
                    <RotateCcw size={13} /> {t(locale, '交还仓库', 'Hand back')}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {actionError && <div className="v5-inline-error" role="alert">{actionError}</div>}

      {dialog?.type === 'include' && (
        <ActionDialog
          title={t(locale, '加入项目', 'Include project')}
          locale={locale}
          busy={busyAction === 'include_project'}
          submitLabel={t(locale, '加入会话', 'Include in conversation')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitInclude()}
        >
          <p className="v5-modal-text">
            {t(locale, '加入项目只扩大本次会话的只读调查范围，不改变已有方案授权，也不会授予写入权限。', 'Including a project expands scoped read-only investigation only; it does not change plan authorization or grant write access.')}
          </p>
          <label className="v5-field">
            <span>{t(locale, '项目', 'Project')}</span>
            <select aria-label={t(locale, '要加入的项目', 'Project to include')} value={projectId} onChange={(event) => setProjectId(event.target.value)}>
              {includable.map((project) => <option key={project.id} value={project.id}>{project.code} · {project.name}</option>)}
            </select>
          </label>
          <label className="v5-field">
            <span>{t(locale, '加入目的', 'Purpose')}</span>
            <textarea aria-label={t(locale, '加入目的', 'Purpose')} value={purpose} onChange={(event) => setPurpose(event.target.value)} rows={3} maxLength={2000} placeholder={t(locale, '说明需要核对的接口、文件或问题', 'Describe the interface, file or question to inspect')} />
          </label>
        </ActionDialog>
      )}

      {dialog?.type === 'targets' && (
        <div
          className="v5-modal-backdrop"
          role="presentation"
          onKeyDown={(event) => { if (event.key === 'Escape') setDialog(null) }}
          onClick={(event) => { if (event.target === event.currentTarget) setDialog(null) }}
        >
          <div className="v5-modal" role="dialog" aria-modal="true" aria-label={t(locale, '选择接管仓库', 'Choose project for takeover')}>
            <h2>{t(locale, '人工接管仓库', 'Manual project takeover')}</h2>
            <p className="v5-modal-text">
              {t(locale, '接管后，在交还前不会启动该仓库的新步骤、回合或联调；接管令牌仅保存在服务端动作中，不写入链接或公开文本。', 'During takeover no new steps, turns or joint tests start for the project. The takeover token stays in server actions, never URLs or public text.')}
            </p>
            <ul className="v5-takeover-target-list">
              {targets.map((target) => (
                <li key={target.projectId}>
                  <div>
                    <strong>{target.projectCode}</strong>
                    <span>{target.displayName} · {t(locale, '影响版本', 'Impact revision')} {shortDigest(target.currentImpactRevision)}</span>
                  </div>
                  {target.activeTakeoverId ? (
                    <span className="v5-chip is-warning">{t(locale, '接管中', 'Active takeover')}</span>
                  ) : (
                    <button
                      type="button"
                      className="v5-outline-button v5-small"
                      disabled={locked}
                      onClick={() => open({ type: 'takeover', target })}
                    >
                      <ShieldAlert size={13} /> {t(locale, `接管 ${target.projectCode}`, `Take over ${target.projectCode}`)}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <div className="v5-modal-actions">
              <button type="button" className="v5-text-button" onClick={() => setDialog(null)}>{t(locale, '关闭', 'Close')}</button>
            </div>
          </div>
        </div>
      )}

      {dialog?.type === 'takeover' && (
        <ActionDialog
          title={t(locale, `确认接管 ${dialog.target.projectCode}`, `Confirm takeover of ${dialog.target.projectCode}`)}
          locale={locale}
          busy={busyAction === 'takeover'}
          submitLabel={t(locale, '确认接管', 'Confirm takeover')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitTakeover(dialog.target)}
        >
          <p className="v5-modal-text">
            {t(locale, '接管绑定当前影响版本；该仓库在交还前不会启动新的执行步骤、回合或联调。请记录你正在做的修改，完成后再交还。', 'Takeover binds the current impact revision and blocks new steps, turns and joint tests until handback. Record your manual work, then hand it back.')}
          </p>
          <div className="v5-modal-quote">
            <div><strong>{dialog.target.projectCode}</strong> · {dialog.target.projectName}</div>
            <div>{t(locale, '影响版本：', 'Impact revision: ')}<code>{dialog.target.currentImpactRevision}</code></div>
          </div>
        </ActionDialog>
      )}

      {dialog?.type === 'note' && (
        <ActionDialog
          title={t(locale, `记录 ${dialog.takeover.projectCode} 接管说明`, `Add takeover note for ${dialog.takeover.projectCode}`)}
          locale={locale}
          busy={busyAction === 'project_note'}
          submitLabel={t(locale, '保存说明', 'Save note')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitNote(dialog.takeover)}
        >
          <label className="v5-field">
            <span>{t(locale, '项目说明', 'Project note')}</span>
            <textarea aria-label={t(locale, '项目说明', 'Project note')} value={noteBody} onChange={(event) => setNoteBody(event.target.value)} rows={4} maxLength={2000} placeholder={t(locale, '例如：正在手动修正路由，请勿启动该仓库步骤', 'Example: manually fixing routing; do not start steps here')} />
          </label>
        </ActionDialog>
      )}

      {dialog?.type === 'handback' && (
        <ActionDialog
          title={t(locale, `交还 ${dialog.takeover.projectCode}`, `Hand back ${dialog.takeover.projectCode}`)}
          locale={locale}
          busy={busyAction === 'handback'}
          submitLabel={t(locale, '确认交还', 'Confirm handback')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitHandback(dialog.takeover)}
        >
          <p className="v5-modal-text">
            {t(locale, '交还会关闭本次接管，后续调度将重新计算仓库影响版本并检查依赖、授权与联调门禁。', 'Handback closes this takeover; scheduling will recompute the impact revision and re-check dependencies, authorization and joint gates.')}
          </p>
          <div className="v5-modal-quote">
            <div>{dialog.takeover.projectCode} · {t(locale, '已记录说明', 'Notes')} {dialog.takeover.notes.length} {t(locale, '条', 'items')}</div>
            {dialog.takeover.changed && <div className="v5-joint-failure">{t(locale, '接管期间仓库已发生变化，交还后将按新提交重新验证。', 'The worktree changed during takeover; new commits will be re-verified after handback.')}</div>}
          </div>
        </ActionDialog>
      )}

      {activeDecision && (
        <ActionDialog
          title={t(locale, `确认${activeDecision.decisionValue === 'rejected' ? '拒绝' : activeDecision.decision.kind === 'approval' ? '批准' : '接受'}`, `Confirm ${activeDecision.decisionValue === 'rejected' ? 'rejection' : activeDecision.decision.kind === 'approval' ? 'approval' : 'acceptance'}`)}
          locale={locale}
          busy={busyAction === 'decide'}
          submitLabel={t(locale, '提交决策', 'Submit decision')}
          error={dialogError}
          onClose={() => setDialog(null)}
          onSubmit={() => void submitDecision(activeDecision.decision, activeDecision.decisionValue)}
        >
          <div className="v5-modal-quote">
            <strong>{activeDecision.decision.title}</strong>
            <p>{activeDecision.decision.body}</p>
            <span>{decisionKindLabel(activeDecision.decision.kind, locale)}{activeDecision.decision.projectCode ? ` · ${activeDecision.decision.projectCode}` : ''}</span>
          </div>
          <label className="v5-field">
            <span>{t(locale, '处理说明', 'Resolution')}</span>
            <textarea aria-label={t(locale, '处理说明', 'Resolution')} value={resolution} onChange={(event) => setResolution(event.target.value)} rows={4} maxLength={4000} placeholder={t(locale, '说明你的决定与约束，供后续执行和审计使用', 'Explain the decision and constraints for later execution and audit')} />
          </label>
        </ActionDialog>
      )}
    </section>
  )
}

export function DeliveryDraftNotice({
  locale,
  body,
  state,
  revision,
  createdAt,
}: {
  locale: Locale
  body?: string | null
  state?: string
  revision?: number
  createdAt: string
}) {
  return (
    <article className="v5-item v5-delivery-card is-draft" data-kind="delivery" data-state={state ?? 'draft'}>
      <header className="v5-delivery-head">
        <div>
          <span className="v5-eyebrow">{t(locale, `交付修订${revision ? ` v${revision}` : ''}`, `Delivery revision${revision ? ` v${revision}` : ''}`)}</span>
          <h2>{deliveryStateLabel((state as DeliveryRevision['state']) ?? 'draft', locale)}</h2>
        </div>
        <span className="v5-chip"><Clock3 size={11} /> {timeLabel(createdAt)}</span>
      </header>
      <p className="v5-delivery-summary">{body || t(locale, '交付修订记录。', 'Delivery revision record.')}</p>
    </article>
  )
}
