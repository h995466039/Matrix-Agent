import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Circle,
  Clock,
  FolderTree,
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
import { restoredConversationTurn } from '../conversation/targetPolicy'
import { prefersReducedMotion } from '../shell/motion'
import { useStudio, useStudioActions } from '../store'
import { requestRecoveryFocus } from './reviewFocus'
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
  recoveryReviewLabel,
  recoveryReviewTone,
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
  onOpenReply: (itemId: string) => void
}

function chipTone(index: number): 'blue' | 'lilac' | 'green' {
  if (index % 3 === 0) return 'blue'
  if (index % 3 === 1) return 'lilac'
  return 'green'
}

function accessTone(access: string | undefined): Tone {
  return access === 'write' ? 'warn' : 'info'
}

function splitActionError(message: string): { summary: string; detail: string } {
  const match = message.match(/^(.*?)\s*\[([^\]]+)\]$/)
  return match
    ? { summary: match[1].trim(), detail: match[2].trim() }
    : { summary: message, detail: '' }
}

interface ReturnReceipt {
  planId: string
  version: number
  reason: string
}

function persistedReturnReceipt(
  projection: ConversationProjection,
  planId: string,
  version: number,
): ReturnReceipt | null {
  for (let index = projection.items.length - 1; index >= 0; index -= 1) {
    const payload = projection.items[index]?.payload
    if (payload?.returnedPlanId !== planId) continue
    const reason =
      typeof payload.returnedReason === 'string'
        ? payload.returnedReason.trim()
        : typeof payload.reason === 'string'
          ? payload.reason.trim()
          : ''
    if (reason) return { planId, version, reason }
  }
  return null
}

function revealActionTarget(target: HTMLElement | null) {
  if (!target) return
  target.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
  })
  target.focus({ preventScroll: true })
}

export default function PlanView({ projection, conversationId, onChanged, onOpenReply }: PlanViewProps) {
  const runner = useActionRunner(onChanged)
  const actions = useStudioActions()
  const activeTab = useStudio((state) => state.activeTab)
  const activeDraftBody = useStudio((state) =>
    state.activeTab ? state.drafts[state.activeTab]?.body ?? '' : '',
  )
  const plan = projection?.plan ?? null
  const [returnOpen, setReturnOpen] = useState(false)
  const [returnReason, setReturnReason] = useState('')
  const [expandedGrants, setExpandedGrants] = useState<Set<string>>(() => new Set())
  const [returnReceipt, setReturnReceipt] = useState<ReturnReceipt | null>(null)
  const [failedAction, setFailedAction] = useState<'authorize' | 'return' | null>(null)
  const actionAreaRef = useRef<HTMLDivElement | null>(null)
  const authorizeButtonRef = useRef<HTMLButtonElement | null>(null)
  const returnButtonRef = useRef<HTMLButtonElement | null>(null)
  const clearActionError = runner.clearError

  const focusActionAfterRender = (selector: string) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        revealActionTarget(
          actionAreaRef.current?.querySelector<HTMLElement>(selector) ?? null,
        )
      })
    })
  }

  useEffect(() => {
    setExpandedGrants(new Set())
    setFailedAction(null)
    clearActionError()
    setReturnReceipt((current) =>
      current && current.planId === plan?.id && current.version === plan?.version ? current : null,
    )
  }, [plan?.id, plan?.version, clearActionError])

  const startPlanDraft = () => {
    if (!activeTab) return
    const prompt = '请先调查当前项目，制定实施计划，列出改动范围、验证步骤和验收标准。'
    const body = activeDraftBody.trimEnd()
    actions.setConversationView('chat', activeTab)
    actions.updateDraft(activeTab, {
      body: !body ? prompt : body.endsWith(prompt) ? activeDraftBody : `${activeDraftBody}\n\n${prompt}`,
      intent: 'plan',
    })
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLTextAreaElement>('#message')?.focus()
      })
    })
  }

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

  const readOnly = isReadOnlyConversation(projection)
  const busy = runner.busy !== null

  if (!plan) {
    const lastTurn = restoredConversationTurn(projection)
    const replyPlan = lastTurn.intent === 'plan' && lastTurn.route === 'reply'
    if (replyPlan) {
      const turnId = projection.studio?.latestTurnId
      const reply = projection.items.findLast((item) =>
        item.sourceType === 'studio_reply' && (!turnId || item.payload?.turnId === turnId),
      )
      const openReply = () => {
        if (reply) onOpenReply(reply.id)
        else actions.setConversationView('chat', conversationId)
      }
      return (
        <div className="ev-root" data-view="plan">
          <EmptyCard
            icon={<ListChecks size={20} />}
            title="本轮使用了对话计划"
            hint="文字计划会显示在对话中。要审阅写入范围并授权，请在项目中选择支持工程任务的执行者。"
          >
            <button type="button" className="ev-btn ev-btn--primary" onClick={openReply}>
              回到这轮对话 <ArrowRight size={14} aria-hidden="true" />
            </button>
          </EmptyCard>
        </div>
      )
    }
    const directAnswer = projection.phase === 'direct-answer' || lastTurn.route === 'reply'
    const investigating = !directAnswer && projection.phase === 'investigate'
    const title = investigating
      ? `正在调查 ${projection.members.length} 个项目`
      : directAnswer
        ? '当前是直接对话'
        : '还没有工程方案'
    const hint = investigating
      ? '调查完成后，这里会显示带写入范围与验收标准的执行方案。'
      : directAnswer
        ? '起草计划会把请求填入输入框。选择支持工程任务的执行者后，可在这里审阅方案和授权。'
        : '工程任务生成方案后，可在这里核对写入范围和验收标准。'
    return (
      <div className="ev-root" data-view="plan">
        <EmptyCard icon={<Sparkles size={20} />} title={title} hint={hint}>
          {directAnswer && !readOnly ? (
            <button
              type="button"
              className="ev-btn ev-btn--primary ev-plan-empty-action"
              onClick={startPlanDraft}
            >
              <Sparkles size={14} aria-hidden="true" />
              起草计划
            </button>
          ) : null}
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
  const persistedReceipt = persistedReturnReceipt(projection, plan.id, plan.version)
  const activeReturnReceipt =
    returnReceipt?.planId === plan.id && returnReceipt.version === plan.version
      ? returnReceipt
      : persistedReceipt
  const planReturned = state === 'returned' || activeReturnReceipt !== null
  const planStatusLabel = planReturned
    ? '已退回'
    : plan.authorized
      ? '已授权'
      : planStateLabel(state)
  const planStatusToneValue: Tone = planReturned
    ? 'idle'
    : plan.authorized
      ? 'ok'
      : planStateTone(state)
  const authorizing = runner.busy === 'authorize'
  const returning = runner.busy === 'return'
  const busyMessage = authorizing
    ? `正在授权方案 v${plan.version}…`
    : returning
      ? `正在退回方案 v${plan.version}…`
      : runner.busy?.startsWith('retry:')
        ? '正在重试只读步骤…'
        : '正在处理其他操作…'

  const authorizeBlocked = plan.authorized
    ? '方案已授权'
    : planReturned
      ? '该版本已退回，等待新方案版本'
      : ['superseded', 'canceled', 'done'].includes(state)
        ? `方案${planStateLabel(state)}，不能再次授权`
        : readOnly
          ? '会话已取消或归档，只读'
          : !plan.digest
            ? '缺少方案摘要，无法授权'
            : busy
              ? busyMessage
              : null

  const returnBlocked = plan.authorized
    ? '方案已授权，不能退回'
    : planReturned
      ? '该版本已退回，等待新方案版本'
      : ['superseded', 'canceled', 'done'].includes(state)
        ? `方案${planStateLabel(state)}，不能退回`
        : readOnly
          ? '会话已取消或归档，只读'
          : busy
            ? busyMessage
            : null

  const confirmReturnBlocked = returnBlocked ?? (!returnReason.trim() ? '请填写退回原因' : null)
  const showReturnForm =
    returnOpen &&
    !plan.authorized &&
    !planReturned &&
    !['superseded', 'canceled', 'done'].includes(state) &&
    !readOnly

  const onAuthorize = () => {
    setFailedAction(null)
    void runner
      .run(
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
        {
          success: '方案已授权',
          detail: `v${plan.version} · ${steps.length} 个步骤，执行将受写入范围约束。`,
          error: '授权失败',
        },
        { inlineError: true },
      )
      .then((result) => {
        if (!result) {
          setFailedAction('authorize')
          focusActionAfterRender('[data-plan-action-error]')
        }
      })
  }

  const onReturn = () => {
    const reason = returnReason.trim()
    if (!reason) return
    setFailedAction(null)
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
        { inlineError: true },
      )
      .then((result) => {
        if (result) {
          setReturnReceipt({ planId: plan.id, version: plan.version, reason })
          setReturnOpen(false)
          setReturnReason('')
          focusActionAfterRender('[data-plan-return-receipt]')
        } else {
          setFailedAction('return')
          focusActionAfterRender('[data-plan-action-error]')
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
  const writeGrants = grants.filter((grant) => grant.write)
  const readOnlyProjectCount = grants.length - writeGrants.length
  const writePathCount = new Set(writeGrants.flatMap((grant) => grant.paths)).size
  const scopeSummary =
    writeGrants.length > 0
      ? `允许 ${writeGrants.length} 个项目写入 ${writePathCount} 个文件`
      : grants.length > 0
        ? `只读方案 · ${grants.length} 个项目`
        : '尚未列出项目范围'
  const scopeDetail =
    writeGrants.length > 0
      ? readOnlyProjectCount > 0
        ? `另有 ${readOnlyProjectCount} 个只读项目，授权前可展开完整文件清单`
        : '授权前可展开完整文件清单，所有写入仅限该范围'
      : grants.length > 0
        ? '所有步骤只读取项目内容，不会写入文件'
        : '方案未声明额外项目范围'
  const actionError = runner.error ? splitActionError(runner.error) : null

  const toggleGrantPaths = (projectId: string) => {
    setExpandedGrants((current) => {
      const next = new Set(current)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }

  const focusAuthorization = () => {
    const area = actionAreaRef.current
    if (!area) return
    const target = planReturned
      ? area.querySelector<HTMLElement>('[data-plan-return-receipt]')
      : authorizeButtonRef.current && !authorizeButtonRef.current.disabled
        ? authorizeButtonRef.current
        : area
    revealActionTarget(target)
  }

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
            <ToneBadge
              tone={planStatusToneValue}
              icon={
                planReturned ? (
                  <Undo2 size={12} aria-hidden="true" />
                ) : plan.authorized ? (
                  <ShieldCheck size={12} aria-hidden="true" />
                ) : (
                  <Shield size={12} aria-hidden="true" />
                )
              }
            >
              {planStatusLabel}
            </ToneBadge>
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

        <div className="ev-plan-scope-summary">
          <div className="ev-plan-scope-copy">
            <span className="ev-plan-scope-icon" aria-hidden="true">
              <FolderTree size={15} />
            </span>
            <span>
              <strong>{scopeSummary}</strong>
              <small>{scopeDetail}</small>
            </span>
          </div>
          <button
            type="button"
            className="ev-scope-link"
            aria-controls="plan-authorization"
            onClick={focusAuthorization}
          >
            {planReturned ? '查看退回记录' : '查看范围与授权'}
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>

        <div
          ref={actionAreaRef}
          id="plan-authorization"
          className="ev-plan-authorization"
          tabIndex={-1}
        >
          {grants.length > 0 ? (
            <div className="ev-grants" aria-label="授权范围">
              {grants.map((grant, index) => {
                const expanded = expandedGrants.has(grant.projectId)
                const visiblePaths = expanded ? grant.paths : grant.paths.slice(0, 6)
                const hiddenPathCount = grant.paths.length - visiblePaths.length
                const pathListId = `plan-grant-paths-${grant.projectId.replace(/[^a-zA-Z0-9_-]/g, '-')}`
                return (
                  <section key={grant.projectId} className="ev-grant">
                    <div className="ev-grant-row">
                      {grant.name && grant.name !== grant.code ? <strong>{grant.name}</strong> : null}
                      <ProjectChip code={grant.code} tone={chipTone(index)} />
                      <span className={`ev-grant-boundary${grant.write ? ' is-write' : ''}`}>
                        {grant.write ? (
                          <Pencil size={11} aria-hidden="true" />
                        ) : (
                          <Lock size={11} aria-hidden="true" />
                        )}
                        {grant.write
                          ? grant.paths.length > 0
                            ? `${grant.paths.length} 个可写文件`
                            : '可写范围'
                          : '只读'}
                      </span>
                    </div>
                    {grant.paths.length > 0 ? (
                      <>
                        <div
                          id={pathListId}
                          className={`ev-path-chips${expanded ? ' is-expanded' : ''}`}
                        >
                          {visiblePaths.map((path) => (
                            <code key={path} title={path}>
                              {path}
                            </code>
                          ))}
                        </div>
                        {grant.paths.length > 6 ? (
                          <button
                            type="button"
                            className="ev-path-toggle"
                            aria-expanded={expanded}
                            aria-controls={pathListId}
                            onClick={() => toggleGrantPaths(grant.projectId)}
                          >
                            <ChevronDown
                              size={13}
                              className={expanded ? 'is-open' : undefined}
                              aria-hidden="true"
                            />
                            {expanded ? '收起文件清单' : `查看其余 ${hiddenPathCount} 个文件`}
                          </button>
                        ) : null}
                      </>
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
                )
              })}
            </div>
          ) : null}

          {actionError ? (
            <div
              className="ev-plan-error"
              data-plan-action-error
              role="alert"
              tabIndex={-1}
            >
              <AlertTriangle size={15} aria-hidden="true" />
              <div className="ev-plan-error__body">
                <strong>
                  {failedAction === 'authorize'
                    ? '未能授权方案'
                    : failedAction === 'return'
                      ? '未能退回方案'
                      : '操作未完成'}
                </strong>
                <p>{actionError.summary}</p>
                {actionError.detail ? (
                  <details>
                    <summary>技术详情</summary>
                    <code>{actionError.detail}</code>
                  </details>
                ) : null}
              </div>
            </div>
          ) : null}

          {planReturned ? (
            <div
              className="ev-plan-return-receipt"
              data-plan-return-receipt
              role="status"
              tabIndex={-1}
            >
              <span className="ev-plan-return-icon" aria-hidden="true">
                <Undo2 size={15} />
              </span>
              <div>
                <strong>已退回，等待新版本</strong>
                <p>
                  {activeReturnReceipt?.reason
                    ? `最近退回原因：${activeReturnReceipt.reason}`
                    : '该版本不再接受授权或重复退回，请等待新的方案版本。'}
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="ev-plan-actions approval-actions">
                <button
                  ref={authorizeButtonRef}
                  type="button"
                  className="ev-btn ev-btn--primary ev-btn--lg"
                  onClick={onAuthorize}
                  disabled={busy || authorizeBlocked !== null}
                  aria-busy={authorizing}
                  title={busy ? busyMessage : authorizeBlocked ?? '授权该方案并开始执行已规划的步骤'}
                >
                  {authorizing ? (
                    <LoaderCircle size={15} className="ev-spin" aria-hidden="true" />
                  ) : plan.authorized ? (
                    <CheckCircle2 size={15} aria-hidden="true" />
                  ) : (
                    <ArrowRight size={15} aria-hidden="true" />
                  )}
                  {authorizing
                    ? '正在授权…'
                    : plan.authorized
                      ? '已授权'
                      : failedAction === 'authorize'
                        ? '重新提交授权'
                        : '审阅并授权'}
                </button>
                <button
                  ref={returnButtonRef}
                  type="button"
                  className="ev-btn"
                  onClick={() => setReturnOpen((open) => !open)}
                  disabled={busy || returnBlocked !== null}
                  aria-busy={returning}
                  title={busy ? busyMessage : returnBlocked ?? '将方案退回只读调查并说明原因'}
                  aria-expanded={returnOpen}
                >
                  {returning ? (
                    <LoaderCircle size={15} className="ev-spin" aria-hidden="true" />
                  ) : (
                    <Undo2 size={15} aria-hidden="true" />
                  )}
                  {returning ? '正在退回…' : '退回补充调查'}
                </button>
                <span className="ev-muted ev-plan-hint">
                  {authorizing
                    ? `${busyMessage} 服务端确认前不会重复提交。`
                    : returning
                      ? `${busyMessage} 服务端确认前不会重复提交。`
                      : plan.authorized
                        ? '已授权方案不可退回；执行步骤只会按已授权范围运行。'
                        : authorizeBlocked ||
                          returnBlocked ||
                          '授权后才会按上方范围写入；退回后会等待新的方案版本。'}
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
                      aria-busy={returning}
                      title={returning ? busyMessage : confirmReturnBlocked ?? '确认退回该方案'}
                    >
                      {returning ? (
                        <LoaderCircle size={14} className="ev-spin" aria-hidden="true" />
                      ) : (
                        <Undo2 size={14} aria-hidden="true" />
                      )}
                      {returning ? '正在退回…' : '确认退回'}
                    </button>
                    <button
                      type="button"
                      className="ev-btn ev-btn--ghost"
                      onClick={() => {
                        setReturnOpen(false)
                        setReturnReason('')
                        window.requestAnimationFrame(() => {
                          returnButtonRef.current?.focus({ preventScroll: true })
                        })
                      }}
                      disabled={returning}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>

        <details className="ev-details ev-plan-meta">
          <summary>方案明细 · 版本、创建与授权记录</summary>
          <dl className="ev-meta-grid ev-plan-meta-primary">
            <div>
              <dt>方案版本</dt>
              <dd>
                v{plan.version} · {planStatusLabel}
              </dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{formatDateTime(plan.createdAt) || '—'}</dd>
            </div>
            <div>
              <dt>授权时间</dt>
              <dd>{plan.authorized ? formatDateTime(plan.authorizedAt) || '已授权' : '尚未授权'}</dd>
            </div>
            <div>
              <dt>授权记录</dt>
              <dd className="ev-mono" title={plan.authorizationId}>
                {plan.authorizationId ? shortId(plan.authorizationId, 16) : '—'}
              </dd>
            </div>
          </dl>
          <details className="ev-plan-technical">
            <summary>技术标识与内容校验值</summary>
            <dl className="ev-meta-grid">
              <div>
                <dt>方案 ID</dt>
                <dd className="ev-mono" title={plan.id}>
                  {plan.id}
                </dd>
              </div>
              <div>
                <dt>内容校验值</dt>
                <dd className="ev-mono" title={plan.digest}>
                  {plan.digest || '—'}
                </dd>
              </div>
            </dl>
          </details>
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
                onOpenRecovery={(attemptId) => {
                  requestRecoveryFocus({
                    conversationId: projection.conversation.id,
                    attemptId,
                  })
                  actions.setConversationView('review', activeTab ?? projection.conversation.id)
                }}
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
  onOpenRecovery,
}: {
  step: WorkConversationPlanStep
  index: number
  plan: WorkConversationPlan
  projection: ConversationProjection
  conversationId: string
  runner: ActionRunner
  onChanged: () => void
  onOpenRecovery: (attemptId: string) => void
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
  const recoveryEntry = attempt
    ? (projection.recovery ?? []).find((entry) => entry.attempt.id === attempt.id) ?? null
    : null
  const recoveryReviewable =
    Boolean(recoveryEntry) &&
    (attempt?.recoveryReviewState === 'unreviewed' ||
      attempt?.recoveryReviewState === 'cleanup_required')
  const projectCode = step.projectCode || shortId(step.projectId, 6)
  const recoveryActionLabel = `${readOnlyConversation ? '查看' : '核对'} ${projectCode} #${attempt?.attemptNo ?? ''}`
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
                  <ToneBadge tone={recoveryReviewTone(attempt.recoveryReviewState)}>
                    恢复核对 · {recoveryReviewLabel(attempt.recoveryReviewState)}
                  </ToneBadge>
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

          {recoveryReviewable && attempt ? (
            <div className="ev-step-recovery-link">
              <button
                type="button"
                className="ev-btn ev-btn--sm"
                onClick={() => onOpenRecovery(attempt.id)}
              >
                <ArrowRight size={13} aria-hidden="true" />
                {recoveryActionLabel}
              </button>
              <small className="ev-muted">
                {readOnlyConversation ? '打开只读核对记录。' : '在评审页定位到对应恢复表单。'}
              </small>
            </div>
          ) : null}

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
