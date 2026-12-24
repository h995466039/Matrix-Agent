import { useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock,
  ListChecks,
  LoaderCircle,
  Lock,
  Pencil,
  RotateCcw,
  Shield,
  ShieldCheck,
  Sparkles,
  Undo2,
} from 'lucide-react'
import type {
  ConversationProjection,
  WorkConversationPlan,
  WorkConversationPlanStep,
} from '../../types'
import {
  newIdempotencyKey,
  performConversationAction,
  retryStudioAttempt,
  returnStudioPlan,
} from '../../features/studio/p1/p1Api'
import { EmptyCard, ProgressBar, ProjectChip, SectionCard, ToneBadge } from './SharedBits'
import { FailureNote } from '../failurePresentation'
import { useActionRunner, type ActionRunner } from './useActionRunner'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  accessLabel,
  attemptDuration,
  attemptOutcomeLabel,
  attemptOutcomeTone,
  formatDateTime,
  isReadOnlyConversation,
  planProgress,
  planStateLabel,
  planStateTone,
  shortHash,
  shortId,
  sortedSteps,
  stepStateLabel,
  stepStateTone,
  type Tone,
} from './viewUtils'

export interface PlanViewProps {
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
}

function chipTone(index: number): 'blue' | 'lilac' | 'green' {
  if (index % 3 === 0) return 'blue'
  if (index % 3 === 1) return 'lilac'
  return 'green'
}

function accessTone(access: string | undefined): Tone {
  return access === 'write' ? 'warn' : 'info'
}

export default function PlanView({ projection, conversationId, onChanged }: PlanViewProps) {
  const runner = useActionRunner(onChanged)
  const [returnOpen, setReturnOpen] = useState(false)
  const [returnReason, setReturnReason] = useState('')

  if (!projection || !conversationId) {
    return (
      <div className="ev-root" data-view="plan">
        <EmptyCard
          icon={<Sparkles size={20} />}
          title="还没有工程方案"
          hint="保存或打开一个会话后，这里会显示可审阅、可授权的执行方案与验收步骤。"
        />
      </div>
    )
  }

  const plan = projection.plan ?? null
  const readOnly = isReadOnlyConversation(projection)
  const busy = runner.busy !== null

  if (!plan) {
    const hint =
      projection.phase === 'investigate'
        ? 'Matrix 正在调查项目；调查完成后会生成带写入范围与验收标准的执行方案。'
        : projection.phase === 'direct-answer'
          ? '这是一次直接对话，尚未生成工程方案。需要改动项目时，请让 Matrix 先制定计划。'
          : '当前会话还没有方案。发送一条包含修改目标的请求后，方案会显示在这里。'
    return (
      <div className="ev-root" data-view="plan">
        <EmptyCard icon={<Sparkles size={20} />} title="还没有工程方案" hint={hint}>
          <div className="ev-empty-meta">
            <ToneBadge tone="info">阶段 · {projection.phaseLabel || projection.phase}</ToneBadge>
            <ToneBadge tone="idle">{projection.members.length} 个项目成员</ToneBadge>
          </div>
        </EmptyCard>
      </div>
    )
  }

  const steps = sortedSteps(plan)
  const progress = planProgress(plan)
  const progressPercent = progress.total > 0 ? (progress.done / progress.total) * 100 : 0
  const state = plan.state ?? ''
  const planActive =
    ['authorized', 'executing', 'verify', 'verifying'].includes(state) ||
    steps.some((step) => ['running', 'executing', 'in_progress'].includes(step.state ?? ''))

  const authorizeBlocked = plan.authorized
    ? '方案已授权'
    : ['superseded', 'canceled', 'returned', 'done'].includes(state)
      ? `方案${planStateLabel(state)}，不能再次授权`
      : readOnly
        ? '会话已取消或归档，只读'
        : !plan.digest
          ? '缺少方案摘要，无法授权'
          : busy
            ? '正在处理其他操作…'
            : null

  const returnBlocked = plan.authorized
    ? '方案已授权，不能退回'
    : ['superseded', 'canceled', 'done'].includes(state)
      ? `方案${planStateLabel(state)}，不能退回`
      : readOnly
        ? '会话已取消或归档，只读'
        : busy
          ? '正在处理其他操作…'
          : null

  const confirmReturnBlocked = returnBlocked ?? (!returnReason.trim() ? '请填写退回原因' : null)
  const showReturnForm =
    returnOpen && !plan.authorized && !['superseded', 'canceled', 'done'].includes(state) && !readOnly

  const onAuthorize = () => {
    void runner.run(
      'authorize',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'authorize',
            digest: plan.digest,
            planId: plan.id,
            planVersion: plan.version,
            expectedConversationRevision: projection.conversation.revision,
          },
          newIdempotencyKey('authorize-plan'),
        ),
      { success: '方案已授权', detail: `v${plan.version} · ${steps.length} 个步骤，执行将受写入范围约束。`, error: '授权失败' },
    )
  }

  const onReturn = () => {
    const reason = returnReason.trim()
    if (!reason) return
    void runner
      .run(
        'return',
        () =>
          returnStudioPlan(
            conversationId,
            plan.id,
            {
              expectedConversationRevision: projection.conversation.revision,
              planVersion: plan.version,
              digest: plan.digest,
              reason,
            },
            newIdempotencyKey('return-plan'),
          ),
        { success: '方案已退回', detail: `v${plan.version} 已退回只读调查。`, error: '退回方案失败' },
      )
      .then((result) => {
        if (result) {
          setReturnOpen(false)
          setReturnReason('')
        }
      })
  }

  const memberByProject = new Map(projection.members.map((member) => [member.projectId, member]))
  const permissions = projection.studio?.permissions ?? []
  const grantMap = new Map<
    string,
    {
      projectId: string
      code: string
      name: string
      write: boolean
      steps: WorkConversationPlanStep[]
      paths: string[]
    }
  >()
  for (const step of steps) {
    const member = memberByProject.get(step.projectId)
    const existing = grantMap.get(step.projectId) ?? {
      projectId: step.projectId,
      code: step.projectCode || member?.projectCode || shortId(step.projectId, 6),
      name: member?.projectName || step.projectCode || shortId(step.projectId, 6),
      write: false,
      steps: [],
      paths: [],
    }
    existing.steps.push(step)
    if (step.access === 'write') existing.write = true
    grantMap.set(step.projectId, existing)
  }
  for (const permission of permissions) {
    const member = memberByProject.get(permission.projectId)
    const existing = grantMap.get(permission.projectId) ?? {
      projectId: permission.projectId,
      code: member?.projectCode || shortId(permission.projectId, 6),
      name: member?.projectName || member?.projectCode || shortId(permission.projectId, 6),
      write: false,
      steps: [],
      paths: [],
    }
    if (permission.access === 'write') existing.write = true
    if (permission.allowedPaths?.length) {
      const seen = new Set(existing.paths)
      for (const path of permission.allowedPaths) {
        if (!seen.has(path)) {
          seen.add(path)
          existing.paths.push(path)
        }
      }
    }
    grantMap.set(permission.projectId, existing)
  }
  const grants = [...grantMap.values()]

  return (
    <div className="ev-root ev-plan-root" data-view="plan">
      <section className="ev-card ev-plan-head">
        <div className="ev-plan-top">
          <div className="ev-row ev-plan-badges">
            <span className="ev-card-icon">
              <ShieldCheck size={17} />
            </span>
            <h2>{plan.summary || '工程方案'}</h2>
            <small className="ev-plan-version">方案 v{plan.version}</small>
            <ToneBadge tone={planStateTone(plan.state)}>{planStateLabel(plan.state)}</ToneBadge>
            {plan.authorized ? (
              <ToneBadge tone="ok" icon={<ShieldCheck size={12} />}>
                已授权
              </ToneBadge>
            ) : (
              <ToneBadge tone="warn" icon={<Shield size={12} />}>
                待授权
              </ToneBadge>
            )}
          </div>
          <div className="ev-plan-progress" title={`${progress.done}/${progress.total} 个步骤已完成`}>
            <span className="ev-mono">
              {progress.done}/{progress.total}
            </span>
            <ProgressBar
              value={progressPercent}
              tone={progress.done === progress.total && progress.total > 0 ? 'ok' : 'active'}
              animated={planActive}
              label="方案步骤进度"
            />
          </div>
        </div>

        {grants.length > 0 ? (
          <div className="ev-grants" aria-label="授权范围">
            {grants.map((grant, index) => (
              <section key={grant.projectId} className="ev-grant">
                <div className="ev-grant-row">
                  <span className={`ev-avatar ev-avatar--${chipTone(index) === 'lilac' ? 'lilac' : ''}`} aria-hidden="true">
                    {grant.code.slice(0, 2)}
                  </span>
                  <strong>{grant.name}</strong>
                  <ProjectChip code={grant.code} tone={chipTone(index)} />
                  <span className={`ev-grant-boundary${grant.write ? ' is-write' : ''}`}>
                    {grant.write ? '仅授权范围可写' : '只读'}
                  </span>
                </div>
                {grant.paths.length > 0 ? (
                  <div className="ev-path-chips">
                    {grant.paths.slice(0, 6).map((path) => (
                      <code key={path} title={path}>
                        {path}
                      </code>
                    ))}
                    {grant.paths.length > 6 ? <span className="ev-muted">+{grant.paths.length - 6}</span> : null}
                  </div>
                ) : null}
                {grant.steps.length > 0 ? (
                  <div className="ev-grant-command">
                    {grant.steps.map((step) => (
                      <div key={step.id} className="ev-grant-step">
                        <code>{step.title || step.id}</code>
                        <span>{step.description || step.acceptance?.[0] || '—'}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            ))}
          </div>
        ) : null}

        {runner.error ? (
          <div className="ev-inline-error" role="alert">
            {runner.error}
          </div>
        ) : null}

        <div className="ev-plan-actions approval-actions">
          <button
            type="button"
            className="ev-btn ev-btn--primary ev-btn--lg"
            onClick={onAuthorize}
            disabled={busy || authorizeBlocked !== null}
            title={authorizeBlocked ?? '授权该方案并开始执行已规划的步骤'}
          >
            {runner.busy === 'authorize' ? <LoaderCircle size={15} className="ev-spin" /> : <ArrowRight size={15} />}
            {plan.authorized ? '已授权' : '审阅并授权'}
          </button>
          <button
            type="button"
            className="ev-btn"
            onClick={() => setReturnOpen((open) => !open)}
            disabled={busy || returnBlocked !== null}
            title={returnBlocked ?? '将方案退回只读调查并说明原因'}
            aria-expanded={returnOpen}
          >
            <Undo2 size={15} />
            退回补充调查
          </button>
          <span className="ev-muted ev-plan-hint">
            {plan.authorized
              ? '已授权方案不可退回；执行步骤只会按已授权范围运行。'
              : authorizeBlocked || returnBlocked || '授权后才会按上方范围写入；退回后会等待新的方案版本。'}
          </span>
        </div>

        {showReturnForm ? (
          <div className="ev-return-form">
            <label className="ev-field">
              <span>退回原因</span>
              <textarea
                rows={2}
                value={returnReason}
                placeholder="例如：请补充只读调查，确认退款回调的幂等边界后再生成方案…"
                autoFocus
                onChange={(event) => setReturnReason(event.target.value)}
              />
            </label>
            <div className="ev-form-actions">
              <button
                type="button"
                className="ev-btn ev-btn--primary"
                onClick={onReturn}
                disabled={busy || confirmReturnBlocked !== null}
                title={confirmReturnBlocked ?? '确认退回该方案'}
              >
                {runner.busy === 'return' ? <LoaderCircle size={14} className="ev-spin" /> : <Undo2 size={14} />}
                确认退回
              </button>
              <button
                type="button"
                className="ev-btn ev-btn--ghost"
                onClick={() => {
                  setReturnOpen(false)
                  setReturnReason('')
                }}
                disabled={runner.busy === 'return'}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}

        <details className="ev-details ev-plan-meta">
          <summary>方案明细 · 版本、摘要与授权记录</summary>
          <dl className="ev-meta-grid">
            <div>
              <dt>方案 ID</dt>
              <dd className="ev-mono" title={plan.id}>
                {plan.id}
              </dd>
            </div>
            <div>
              <dt>内容摘要</dt>
              <dd className="ev-mono" title={plan.digest}>
                {plan.digest || '—'}
              </dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{formatDateTime(plan.createdAt) || '—'}</dd>
            </div>
            <div>
              <dt>授权</dt>
              <dd>
                {plan.authorized
                  ? `${formatDateTime(plan.authorizedAt) || '已授权'}${plan.authorizationId ? ` · ${shortId(plan.authorizationId, 12)}` : ''}`
                  : '尚未授权'}
              </dd>
            </div>
          </dl>
        </details>
      </section>

      <SectionCard
        title="执行步骤"
        icon={<ListChecks size={15} />}
        extra={`${steps.length} 步 · ${progress.done} 步已完成`}
        className="ev-plan-steps-card"
      >
        {steps.length === 0 ? (
          <p className="ev-muted ev-inline-empty">该方案没有执行步骤。</p>
        ) : (
          <div className="ev-steps">
            {steps.map((step, index) => (
              <PlanStepCard
                key={step.id}
                step={step}
                index={index}
                plan={plan}
                projection={projection}
                conversationId={conversationId}
                runner={runner}
                onChanged={onChanged}
              />
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  )
}

function PlanStepCard({
  step,
  index,
  plan,
  projection,
  conversationId,
  runner,
  onChanged,
}: {
  step: WorkConversationPlanStep
  index: number
  plan: WorkConversationPlan
  projection: ConversationProjection
  conversationId: string
  runner: ActionRunner
  onChanged: () => void
}) {
  const [retryOpen, setRetryOpen] = useState(false)
  const [retryReason, setRetryReason] = useState('重试只读步骤')

  const attempt = step.attemptId
    ? (projection.attempts ?? []).find((entry) => entry.id === step.attemptId) ?? null
    : null
  const readOnlyConversation = isReadOnlyConversation(projection)
  const busy = runner.busy !== null
  const stepState = step.state ?? 'pending'
  const acceptTone = step.acceptanceState ? acceptanceStateTone(step.acceptanceState) : null
  const acceptance = step.acceptance ?? []
  const dependsOn = step.dependsOn ?? []
  const blockedBy = step.blockedBy ?? []
  const allSteps = sortedSteps(plan)
  const showRetry = step.access === 'read' && attempt?.outcome === 'failed'
  const retryOpenBlocked = !plan.authorized
    ? '方案尚未授权，无法重试只读步骤'
    : readOnlyConversation
      ? '会话已取消或归档，只读'
      : plan.state === 'superseded'
        ? '方案已被取代，无法重试'
        : projection.conversation.state !== 'active'
          ? '仅活动会话可以重试只读步骤'
          : !plan.digest
            ? '缺少方案摘要，无法重试'
            : busy
              ? '正在处理其他操作…'
              : null
  const retryConfirmBlocked = retryOpenBlocked ?? (!retryReason.trim() ? '请填写重试原因' : null)

  const onRetry = () => {
    if (!attempt) return
    const reason = retryReason.trim()
    if (!reason) return
    void runner
      .run(
        `retry:${step.id}`,
        () =>
          retryStudioAttempt(
            conversationId,
            attempt.id,
            {
              expectedConversationRevision: projection.conversation.revision,
              stepId: step.id,
              planId: plan.id,
              planVersion: plan.version,
              digest: plan.digest,
              reason,
            },
            newIdempotencyKey('retry-step'),
          ),
        { success: '只读步骤已重新排队', detail: `${step.projectCode || '项目'} · ${step.title || step.id}`, error: '重试失败' },
      )
      .then((result) => {
        if (result) {
          setRetryOpen(false)
          onChanged()
        }
      })
  }

  return (
    <article className={`ev-step ev-step--${stepState}`}>
      <div className="ev-step-order" aria-hidden="true">
        {(step.orderIndex ?? index) + 1}
      </div>
      <div className="ev-step-main">
        <header className="ev-step-head">
          <div className="ev-row ev-step-title-row">
            <ProjectChip code={step.projectCode || shortId(step.projectId, 6)} tone={chipTone(index)} />
            <h4>{step.title || step.id}</h4>
            <ToneBadge tone={accessTone(step.access)} icon={step.access === 'write' ? <Pencil size={11} /> : <Lock size={11} />}>
              {accessLabel(step.access)}
            </ToneBadge>
          </div>
          <div className="ev-row ev-step-states">
            <ToneBadge tone={stepStateTone(step.state)}>{stepStateLabel(step.state)}</ToneBadge>
            {step.acceptanceState ? (
              <ToneBadge tone={acceptTone ?? 'neutral'}>验收 · {acceptanceStateLabel(step.acceptanceState)}</ToneBadge>
            ) : null}
          </div>
        </header>

        {step.description ? <p className="ev-step-desc">{step.description}</p> : null}

        {acceptance.length > 0 || step.acceptanceNote ? (
          <div className="ev-step-acceptance">
            <span className="ev-field-label">验收标准</span>
            {acceptance.length > 0 ? (
              <ul className="ev-acceptance-list">
                {acceptance.map((item, itemIndex) => (
                  <li key={`${step.id}-acc-${itemIndex}`}>
                    {step.acceptanceState === 'accepted' || step.acceptanceState === 'passed' ? (
                      <CheckCircle2 size={13} className="ev-ic-ok" />
                    ) : (
                      <Circle size={13} className="ev-ic-muted" />
                    )}
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {step.acceptanceNote ? (
              <FailureNote className="ev-acceptance-note" text={step.acceptanceNote} />
            ) : null}
          </div>
        ) : null}

        {dependsOn.length > 0 || blockedBy.length > 0 ? (
          <div className="ev-step-relations">
            {dependsOn.length > 0 ? (
              <div className="ev-row ev-wrap">
                <span className="ev-field-label">依赖</span>
                {dependsOn.map((dep) => {
                  const target = allSteps.find((entry) => entry.id === dep)
                  return (
                    <span key={dep} className="ev-rel-chip" title={dep}>
                      {target?.title ? `${target.orderIndex != null ? `#${target.orderIndex + 1} ` : ''}${target.title}` : dep}
                    </span>
                  )
                })}
              </div>
            ) : null}
            {blockedBy.length > 0 ? (
              <div className="ev-blocked-list">
                {blockedBy.map((block, blockIndex) => (
                  <div key={`${step.id}-block-${blockIndex}`} className="ev-blocked-item">
                    <AlertTriangle size={13} />
                    <span>{block.reason}</span>
                    {block.sourceId ? <code>{shortId(block.sourceId, 12)}</code> : null}
                    {block.resolveWhen ? <small className="ev-muted">解除条件：{block.resolveWhen}</small> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="ev-step-attempt">
          {attempt ? (
            <>
              <div className="ev-row ev-wrap">
                <span className="ev-field-label">执行尝试</span>
                <strong className="ev-mono">#{attempt.attemptNo}</strong>
                <ToneBadge tone={attemptOutcomeTone(attempt.outcome)}>{attemptOutcomeLabel(attempt.outcome)}</ToneBadge>
                <code className="ev-muted" title={attempt.id}>
                  {shortId(attempt.id, 12)}
                </code>
                <span className="ev-muted ev-row-inline">
                  <Clock size={12} />
                  {formatDateTime(attempt.startedAt) || '—'}
                  {attempt.endedAt ? ` → ${formatDateTime(attempt.endedAt)}` : ''}
                  {attemptDuration(attempt) ? ` · ${attemptDuration(attempt)}` : ''}
                </span>
              </div>
              <div className="ev-row ev-wrap ev-step-attempt-meta">
                <span className="ev-muted">harness {attempt.harness || '—'}</span>
                <span className="ev-muted ev-mono">
                  {shortHash(attempt.baseCommit)} → {shortHash(attempt.headCommit)}
                </span>
                {attempt.recoveryState && attempt.recoveryState !== 'none' ? (
                  <ToneBadge tone="warn">恢复 · {attempt.recoveryState}</ToneBadge>
                ) : null}
              </div>
            </>
          ) : step.attemptId ? (
            <div className="ev-row">
              <span className="ev-field-label">执行尝试</span>
              <code className="ev-muted">{step.attemptId}</code>
              <span className="ev-muted">（投影中暂无尝试详情）</span>
            </div>
          ) : (
            <div className="ev-row">
              <span className="ev-field-label">执行尝试</span>
              <span className="ev-muted">尚未产生执行尝试</span>
            </div>
          )}

          {showRetry ? (
            <div className="ev-retry-area">
              {!retryOpen ? (
                <button
                  type="button"
                  className="ev-btn ev-btn--sm"
                  onClick={() => setRetryOpen(true)}
                  disabled={busy || retryOpenBlocked !== null}
                  title={retryOpenBlocked ?? '重试失败的只读步骤（仅只读步骤支持失败重试）'}
                >
                  <RotateCcw size={13} />
                  重试只读步骤
                </button>
              ) : (
                <div className="ev-retry-form">
                  <input
                    type="text"
                    value={retryReason}
                    aria-label="重试原因"
                    placeholder="填写重试原因"
                    onChange={(event) => setRetryReason(event.target.value)}
                  />
                  <button
                    type="button"
                    className="ev-btn ev-btn--primary ev-btn--sm"
                    onClick={onRetry}
                    disabled={busy || retryConfirmBlocked !== null}
                    title={retryConfirmBlocked ?? '确认重新排入只读重试'}
                  >
                    {runner.busy === `retry:${step.id}` ? <LoaderCircle size={13} className="ev-spin" /> : <RotateCcw size={13} />}
                    确认重试
                  </button>
                  <button
                    type="button"
                    className="ev-btn ev-btn--ghost ev-btn--sm"
                    onClick={() => setRetryOpen(false)}
                    disabled={runner.busy === `retry:${step.id}`}
                  >
                    取消
                  </button>
                </div>
              )}
              {retryOpenBlocked ? <small className="ev-muted">{retryOpenBlocked}</small> : null}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  )
}
