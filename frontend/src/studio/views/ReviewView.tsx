import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  CheckCircle2,
  Clock,
  FileText,
  Files,
  FlaskConical,
  History,
  LoaderCircle,
  Lock,
  MessageSquare,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import {
  newIdempotencyKey,
  p1ErrorMessage,
  performConversationAction,
} from '../../features/studio/p1/p1Api'
import {
  DecisionsSection,
  EmptyCard,
  InlineNotice,
  ProjectChip,
  RecoverySection,
  SectionCard,
  ToneBadge,
} from './SharedBits'
import { useStudioActions, useStudioStore } from '../store'
import { requestBenchFocus } from '../bench/benchFocus'
import { useFeatureFlag } from '../tools/shared'
import {
  buildReviewNotesDraftText,
  listReviewNotes,
  requestDiffFocus,
  reviewNoteRangeLabel,
  reviewNoteSideLabel,
  type ReviewNote,
  type ReviewNotesSummary,
} from '../reviewNotesApi'
import { FailureNote } from '../failurePresentation'
import HandoffCard from './HandoffCard'
import { useActionRunner } from './useActionRunner'
import { prefersReducedMotion } from '../shell/motion'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  accessLabel,
  activeAttempts,
  attemptOutcomeLabel,
  changeEvidenceForAttempt,
  decisionActionLabel,
  deliveryGateBlockers,
  deliveryStateLabel,
  deliveryStateTone,
  formatDateTime,
  isPausedConversation,
  isReadOnlyConversation,
  jointRequiredButNotPassed,
  jointStateLabel,
  jointStateTone,
  planStateLabel,
  shortHash,
  shortId,
  sortedAttempts,
  sortedDeliveries,
  sortedDeliveryDecisions,
  sortedSteps,
  type Tone,
} from './viewUtils'

export interface ReviewViewProps {
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
}

function CheckList({ checks }: { checks: Array<{ name?: string; passed?: boolean; detail?: string }> }) {
  return (
    <ul className="ev-check-list">
      {checks.map((check, index) => (
        <li key={`${check.name ?? 'check'}-${index}`} className={check.passed ? 'is-pass' : 'is-fail'}>
          {check.passed ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
          <span className="ev-check-name">{check.name || `检查 ${index + 1}`}</span>
          {check.detail ? <small className="ev-muted">{check.detail}</small> : null}
        </li>
      ))}
    </ul>
  )
}

function revealReviewTarget(target: HTMLElement | null) {
  if (!target) return
  target.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
  })
  target.focus({ preventScroll: true })
}

function ReviewNotesCard({
  notes,
  summary,
  loading,
  error,
  onRefresh,
  onOpen,
  onQuote,
}: {
  notes: ReviewNote[]
  summary: ReviewNotesSummary | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  onOpen: (note?: ReviewNote) => void
  onQuote: () => void
}) {
  const unresolved = notes.filter((note) => note.state === 'open')
  return (
    <SectionCard
      className="ev-notes-card"
      title="Diff 批注"
      icon={<MessageSquare size={15} />}
      extra={
        summary
          ? `${summary.unresolved} 未解决 · ${summary.total} 条${summary.stale ? ` · ${summary.stale} 已过期` : ''}`
          : undefined
      }
      actions={
        <div className="ev-note-actions">
          <button
            type="button"
            className="ev-btn ev-btn--sm ev-btn--ghost"
            onClick={onRefresh}
            disabled={loading}
            title="刷新批注"
          >
            <RefreshCw size={13} className={loading ? 'ev-spin' : undefined} />
            刷新
          </button>
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={() => onOpen()}
            title="在右侧工作台打开 Diff 标签"
          >
            <FileText size={13} />
            打开 Diff
          </button>
          <button
            type="button"
            className="ev-btn ev-btn--sm ev-btn--primary"
            onClick={onQuote}
            disabled={unresolved.length === 0}
            title="把全部未解决批注加入草稿（不会自动发送）"
          >
            <MessageSquare size={13} />
            全部加入草稿
          </button>
        </div>
      }
    >
      {error ? (
        <div className="ev-inline-error" role="alert">
          {error}
          <button type="button" className="ev-btn ev-btn--sm ev-btn--ghost" onClick={onRefresh}>
            重试
          </button>
        </div>
      ) : null}
      {loading && notes.length === 0 ? (
        <p className="ev-muted ev-inline-empty">正在加载 Diff 批注…</p>
      ) : unresolved.length === 0 ? (
        <p className="ev-muted ev-inline-empty">
          {summary && summary.resolved > 0
            ? `共 ${summary.resolved} 条已解决批注，当前没有未解决项。`
            : '尚无 Diff 行内批注。可在 Diff 标签选择代码行后添加批注。'}
        </p>
      ) : (
        <>
          {summary && summary.stale > 0 ? (
            <p className="ev-note-stale-summary">
              <AlertTriangle size={12} aria-hidden="true" />
              其中 {summary.stale} 条基于旧版本（已过期），原文保留，请重新核对。
            </p>
          ) : null}
          <ul className="ev-note-list">
            {unresolved.map((note) => (
              <li key={note.id} className={`ev-note-item${note.stale ? ' is-stale' : ''}`}>
                <div className="ev-note-meta">
                  <button
                    type="button"
                    className="ev-note-jump"
                    onClick={() => onOpen(note)}
                    title="在 Diff 标签打开对应位置"
                  >
                    <FileText size={12} aria-hidden="true" />
                    <code>{note.path}</code>
                    <span className="ev-note-range">
                      {reviewNoteSideLabel(note.side)} {reviewNoteRangeLabel(note)}
                    </span>
                  </button>
                  {note.stale ? (
                    <ToneBadge tone="warn" icon={<AlertTriangle size={11} />}>
                      已过期，基于旧版本
                    </ToneBadge>
                  ) : (
                    <ToneBadge tone="info">未解决</ToneBadge>
                  )}
                </div>
                <p>{note.body}</p>
              </li>
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  )
}

export default function ReviewView({ projection, conversationId, onChanged }: ReviewViewProps) {
  const runner = useActionRunner(onChanged)
  const actions = useStudioActions()
  const store = useStudioStore()
  const gitEnabled = useFeatureFlag('git')
  const [reworkStepId, setReworkStepId] = useState('')
  const [reworkReason, setReworkReason] = useState('')
  const [revisionReason, setRevisionReason] = useState('')
  const [notes, setNotes] = useState<ReviewNote[]>([])
  const [notesSummary, setNotesSummary] = useState<ReviewNotesSummary | null>(null)
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesError, setNotesError] = useState<string | null>(null)
  const [notesRefreshKey, setNotesRefreshKey] = useState(0)
  const notesRequestSeq = useRef(0)
  const notesAnchorRef = useRef<HTMLDivElement>(null)
  const gateAnchorRef = useRef<HTMLDivElement>(null)
  const verificationAnchorRef = useRef<HTMLDivElement>(null)

  const loadNotes = useCallback(async () => {
    const seq = ++notesRequestSeq.current
    if (!conversationId) {
      setNotes([])
      setNotesSummary(null)
      setNotesError(null)
      setNotesLoading(false)
      return
    }
    setNotesLoading(true)
    setNotesError(null)
    try {
      const data = await listReviewNotes(conversationId)
      if (seq !== notesRequestSeq.current) return
      setNotes(data.notes)
      setNotesSummary(data.summary)
    } catch (caught) {
      if (seq !== notesRequestSeq.current) return
      setNotesError(p1ErrorMessage(caught, 'zh'))
    } finally {
      if (seq === notesRequestSeq.current) setNotesLoading(false)
    }
  }, [conversationId])

  useEffect(() => {
    void loadNotes()
  }, [loadNotes, notesRefreshKey])

  const appendUnresolvedNotesToDraft = () => {
    if (!conversationId) return
    const unresolved = notes.filter((note) => note.state === 'open')
    if (unresolved.length === 0) return
    const text = buildReviewNotesDraftText(unresolved)
    const currentBody = store.getState().drafts[conversationId]?.body ?? ''
    const trimmed = currentBody.replace(/\s+$/, '')
    actions.updateDraft(conversationId, { body: trimmed ? `${trimmed}\n\n${text}` : text })
    actions.showToast(
      '已引用批注到草稿',
      `${unresolved.length} 条未解决批注 · 不会自动发送`,
      'ok',
    )
  }

  const openNoteInDiff = (note?: ReviewNote) => {
    if (!conversationId) return
    const target = note ?? notes.find((entry) => entry.state === 'open')
    requestDiffFocus({
      conversationId,
      attemptId: target?.attemptId ?? null,
      projectId: target?.projectId ?? null,
      path: target?.path ?? null,
    })
    actions.setBenchTab('diff')
  }

  const notesCard = (
    <ReviewNotesCard
      notes={notes}
      summary={notesSummary}
      loading={notesLoading}
      error={notesError}
      onRefresh={() => setNotesRefreshKey((key) => key + 1)}
      onOpen={openNoteInDiff}
      onQuote={appendUnresolvedNotesToDraft}
    />
  )

  if (!projection || !conversationId) {
    return (
      <div className="ev-root" data-view="review">
        <EmptyCard
          icon={<ShieldCheck size={20} />}
          title="尚无交付可审阅"
          hint="打开一个会话后，交付修订、门禁阻塞、联调测试与验收证据会显示在这里。"
        />
      </div>
    )
  }

  const delivery = projection.currentDelivery ?? null
  const plan = projection.plan ?? null
  const hasChangeEvidence = sortedAttempts(projection.attempts).some((attempt) =>
    Boolean(changeEvidenceForAttempt(projection, attempt.id)),
  )
  const hasNotes = notes.length > 0 || (notesSummary?.total ?? 0) > 0
  const isEmptyReview =
    !notesLoading && !notesError && !hasNotes && !hasChangeEvidence
  const showLocalGit =
    isEmptyReview && projection.members.length > 0 && gitEnabled && projection.replay?.mode !== 'replay'
  const readOnly = isReadOnlyConversation(projection)
  const busy = runner.busy !== null
  const revision = projection.conversation.revision
  const active = activeAttempts(projection)
  const hasActiveTakeover =
    (projection.takeovers ?? []).some((takeover) => takeover.active) ||
    (projection.takeoverTargets ?? []).some((target) => Boolean(target.activeTakeoverId))
  const gate = projection.deliveryGate
  const blockers = deliveryGateBlockers(gate)
  const gateEnabled = gate?.enabled === true
  const joint = projection.jointTest
  const planSteps = sortedSteps(plan)
  const pendingDecisions = projection.decisions ?? []
  const pendingRecovery = projection.recovery ?? []
  const hasReviewTodos = pendingDecisions.length > 0 || pendingRecovery.length > 0
  const reviewTodoSections = (
    <>
      {pendingDecisions.length > 0 ? (
        <DecisionsSection
          projection={projection}
          conversationId={conversationId}
          onChanged={onChanged}
        />
      ) : null}
      {pendingRecovery.length > 0 ? (
        <RecoverySection
          projection={projection}
          conversationId={conversationId}
          onChanged={onChanged}
        />
      ) : null}
    </>
  )

  if (!delivery) {
    return (
      <div className="ev-root" data-view="review">
        {hasReviewTodos ? (
          <div className="ev-review-todos" aria-label="决定与恢复核对">
            {reviewTodoSections}
          </div>
        ) : null}
        <EmptyCard
          icon={<ShieldCheck size={20} />}
          title="尚无交付修订"
          hint={
            plan?.authorized
              ? '方案已授权。执行与验证完成后，这里会生成交付修订，供你核对证据、门禁与联调结果并签收。'
              : '方案授权并执行完成后，交付修订、验证结果与门禁状态会显示在这里。'
          }
        >
          <div className="ev-empty-meta">
            <ToneBadge tone="info">阶段 · {projection.phaseLabel || projection.phase}</ToneBadge>
            {plan ? (
              <ToneBadge tone="info">
                方案 v{plan.version} · {planStateLabel(plan.state)}
              </ToneBadge>
            ) : null}
            <ToneBadge tone={!gateEnabled ? 'idle' : blockers.length ? 'warn' : 'idle'}>
              交付门禁 · {gateEnabled ? (blockers.length ? `${blockers.length} 项阻塞` : '已启用') : '未启用'}
            </ToneBadge>
          </div>
          {showLocalGit ? (
            <div className="ev-empty-git">
              <p className="ev-muted">交付前可先查看并核对本地未提交的 Git 改动。</p>
              <button
                type="button"
                className="ev-btn ev-btn--sm"
                onClick={() => actions.setBenchTab('git')}
              >
                查看本地 Git 改动
              </button>
            </div>
          ) : null}
        </EmptyCard>
        {isEmptyReview ? null : notesCard}
        {!hasReviewTodos && !isEmptyReview ? (
          <p className="ev-review-quiet-line">当前没有待决定事项或恢复核对。</p>
        ) : null}
      </div>
    )
  }

  const actionId = delivery.actionId || gate?.actionId || ''
  const reportSeq = delivery.reportSeq ?? gate?.reportSeq ?? 0
  const jointLatestId = joint?.latest?.id ?? null
  const jointBlockedList = joint?.blockers ?? []
  const evidence = delivery.evidence
  const verification = evidence?.verification
  const evidenceSteps = evidence?.steps ?? []
  const contracts = evidence?.contracts ?? []
  const deliveries = sortedDeliveries(projection)
  const deliveryDecisions = sortedDeliveryDecisions(projection)

  // ------------------------------------------------------------------ gating
  const acceptBlocked = !delivery
    ? '没有当前交付修订'
    : delivery.state !== 'pending'
      ? `交付状态为「${deliveryStateLabel(delivery.state)}」，仅待签收的交付可以签收`
      : readOnly
        ? '会话已取消或归档，只读'
        : blockers.length > 0
          ? `交付门禁未满足：${blockers.join('；')}`
          : jointRequiredButNotPassed(joint)
            ? `联调测试${jointStateLabel(joint?.state)}，尚未通过`
            : !actionId
              ? '缺少签收动作标识（actionId），请刷新投影'
              : delivery.reportSeq == null && gate?.reportSeq == null
                ? '缺少交付报告序号（reportSeq）'
                : !delivery.digest
                  ? '缺少交付摘要，无法签收'
                  : busy
                    ? '正在处理其他操作…'
                    : null

  const jointBlocked = !joint
    ? '当前没有联调测试配置'
    : delivery.state !== 'pending'
      ? `交付状态为「${deliveryStateLabel(delivery.state)}」，仅待签收的交付可以运行联调`
      : readOnly
        ? '会话已取消或归档，只读'
        : isPausedConversation(projection)
          ? '调度已暂缓，恢复调度后才能启动新的联调'
          : ['queued', 'running'].includes(joint.state)
            ? '已有联调正在排队或执行，请等待本轮结束'
            : jointBlockedList.length > 0
              ? `联调门禁未满足：${jointBlockedList.join('；')}`
              : joint.runner && !joint.runner.valid
                ? joint.runner.reason || '联调运行器配置无效'
                : joint.ready === false
                  ? joint.reason || '联调尚未就绪'
                  : !(joint.canRun || joint.canRerun)
                    ? joint.reason || '当前不满足联调启动条件'
                    : busy
                      ? '正在处理其他操作…'
                      : null

  const effectiveReworkStepId = reworkStepId || planSteps[0]?.id || ''
  const reworkBlocked = !delivery
    ? '没有当前交付修订'
    : delivery.state !== 'pending'
      ? '仅待签收的交付可以请求返工'
      : readOnly
        ? '会话已取消或归档，只读'
        : active.length > 0
          ? '仍有在途执行尝试，暂不能返工'
          : planSteps.length === 0
            ? '当前交付方案没有可返工的步骤'
            : !effectiveReworkStepId
              ? '请选择需要返工的步骤'
              : !reworkReason.trim()
                ? '请填写返工原因'
                : busy
                  ? '正在处理其他操作…'
                  : null

  const continueBlocked = !delivery
    ? '没有当前交付修订'
    : delivery.state !== 'accepted'
      ? '只有当前已签收的交付可以开启下一修订'
      : readOnly
        ? '会话已取消或归档，只读'
        : active.length > 0
          ? '仍有在途尝试，请等待结束后再开启下一修订'
          : hasActiveTakeover
            ? '仍有项目处于用户接管中，请先交还后再开启下一修订'
            : !revisionReason.trim()
              ? '请填写下一修订的修改目标'
              : busy
                ? '正在处理其他操作…'
                : null

  // ----------------------------------------------------------------- actions
  const onAccept = () => {
    void runner.run(
      'accept',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'accept_delivery',
            deliveryRevisionId: delivery.id,
            digest: delivery.digest,
            actionId,
            reportSeq,
            expectedConversationRevision: revision,
          },
          newIdempotencyKey('accept-delivery'),
        ),
      {
        success: '交付已签收',
        detail: `交付 v${delivery.revision} · ${shortHash(delivery.digest, 12)}`,
        error: '签收失败',
      },
    )
  }

  const onRunJointTest = () => {
    if (!joint) return
    const previousAttemptId = jointLatestId ?? undefined
    void runner.run(
      'joint-test',
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'run_joint_test',
            deliveryRevisionId: delivery.id,
            digest: delivery.digest,
            ...(previousAttemptId ? { previousAttemptId } : {}),
            expectedConversationRevision: revision,
          },
          newIdempotencyKey('run-joint-test'),
        ),
      {
        success: previousAttemptId ? '已重新发起联调测试' : '联调测试已排队',
        detail: `交付 v${delivery.revision}`,
        error: '启动联调失败',
      },
    )
  }

  const onRework = () => {
    const reason = reworkReason.trim()
    if (!reason || !effectiveReworkStepId) return
    const step = planSteps.find((entry) => entry.id === effectiveReworkStepId)
    void runner
      .run(
        'rework',
        () =>
          performConversationAction(
            conversationId,
            {
              action: 'rework',
              deliveryRevisionId: delivery.id,
              digest: delivery.digest,
              stepId: effectiveReworkStepId,
              reason,
              expectedConversationRevision: revision,
            },
            newIdempotencyKey('request-rework'),
          ),
        {
          success: '已请求返工',
          detail: `${step?.projectCode || '步骤'} · ${step?.title || effectiveReworkStepId}`,
          error: '请求返工失败',
        },
      )
      .then((result) => {
        if (result) setReworkReason('')
      })
  }

  const onContinueRevision = () => {
    const reason = revisionReason.trim()
    if (!reason) return
    void runner
      .run(
        'revision',
        () =>
          performConversationAction(
            conversationId,
            {
              action: 'continue_revision',
              deliveryRevisionId: delivery.id,
              digest: delivery.digest,
              reason,
              expectedConversationRevision: revision,
            },
            newIdempotencyKey('continue-revision'),
          ),
        {
          success: '已开启下一修订',
          detail: `基于交付 v${delivery.revision}，新修订目标已提交。`,
          error: '开启下一修订失败',
        },
      )
      .then((result) => {
        if (result) setRevisionReason('')
      })
  }

  const latestJoint = joint?.latest ?? null
  const unresolvedNoteCount = notesSummary?.unresolved ?? 0
  const staleNoteCount = notesSummary?.stale ?? 0
  const failedVerificationCount = verification?.failed ?? 0
  const hasReviewPriorities =
    (gateEnabled && blockers.length > 0) ||
    unresolvedNoteCount > 0 ||
    failedVerificationCount > 0

  const heroTitleSource = evidence?.planSummary || plan?.summary || ''
  const summaryParts: string[] = []
  const goalText = evidence?.goal || plan?.summary || ''
  if (goalText && goalText !== heroTitleSource) summaryParts.push(goalText.replace(/[。.!！]+$/, ''))
  if (verification) summaryParts.push(`验证 ${verification.passed} 通过、${verification.failed} 失败`)
  if (joint) summaryParts.push(`联调${jointStateLabel(joint.state)}`)
  const heroSummary = summaryParts.length
    ? `${summaryParts.join('；')}。`
    : delivery.state === 'accepted'
      ? '交付已签收，记录冻结。'
      : '核对门禁、验证与步骤证据后签收，或请求返工。'

  const resultRows = evidenceSteps.map((step) => {
    const files = step.files ?? []
    const tests = step.tests ?? []
    const additions = files.reduce((total, file) => total + (file.additions || 0), 0)
    const deletions = files.reduce((total, file) => total + (file.deletions || 0), 0)
    const testPassed = tests.reduce((total, test) => total + (test.passed || 0), 0)
    const testFailed = tests.reduce((total, test) => total + (test.failed || 0), 0)
    const hasFiles = files.length > 0
    const hasTests = tests.length > 0
    let status = `验收 · ${acceptanceStateLabel(step.acceptanceState)}`
    let tone: Tone = acceptanceStateTone(step.acceptanceState)
    if (hasTests) {
      status = `${testPassed} 通过${testFailed ? ` · ${testFailed} 失败` : ''}`
      tone = testFailed ? 'warn' : 'ok'
    } else if (hasFiles) {
      status = `+${additions} −${deletions}`
      tone = 'info'
    }
    const detail = hasFiles
      ? `${files
          .slice(0, 2)
          .map((file) => file.path)
          .join('、')}${files.length > 2 ? ` +${files.length - 2}` : ''}`
      : step.attemptId
        ? `${attemptOutcomeLabel(step.attemptOutcome)} · 尝试 ${shortId(step.attemptId, 10)}`
        : step.description || '无执行尝试'
    return {
      id: step.stepId,
      projectId: step.projectId,
      attemptId: step.attemptId,
      path: files[0]?.path,
      title: `${step.projectCode || shortId(step.projectId, 6)} · ${step.title || step.stepId}`,
      detail,
      icon: hasTests ? FlaskConical : hasFiles ? Files : FileText,
      tone,
      status,
      benchTab: (hasFiles ? 'diff' : hasTests ? 'checks' : 'trace') as 'diff' | 'checks' | 'trace',
      benchLabel: hasFiles ? 'Diff' : hasTests ? '检查' : '轨迹',
    }
  })

  return (
    <div className="ev-root" data-view="review">
      {isPausedConversation(projection) ? (
        <InlineNotice tone="warn" icon={<Clock size={15} />}>
          <strong>调度已暂缓</strong>
          <span> · {projection.dispatchControl?.reason || '恢复调度后才能启动新的联调或继续执行。'}</span>
        </InlineNotice>
      ) : null}

      {hasReviewTodos ? (
        <div className="ev-review-todos" aria-label="决定与恢复核对">
          {reviewTodoSections}
        </div>
      ) : null}

      <div className="ev-review-layout">
        <div className="ev-review-main">
          <section className="ev-card ev-review-head">
            <div className="ev-plan-top">
              <div className="ev-row ev-wrap ev-plan-badges">
                <span className="ev-card-icon">
                  <ShieldCheck size={17} />
                </span>
                <h2>{evidence?.planSummary || plan?.summary || '交付审阅'}</h2>
                <ToneBadge tone={deliveryStateTone(delivery.state)}>{deliveryStateLabel(delivery.state)}</ToneBadge>
                <ToneBadge tone="info">交付 v{delivery.revision}</ToneBadge>
                <ToneBadge tone="info">
                  方案 v{delivery.planVersion}
                  {plan?.state ? ` · ${planStateLabel(plan.state)}` : ''}
                </ToneBadge>
                {joint ? (
                  <ToneBadge tone={jointStateTone(joint.state)}>联调 · {jointStateLabel(joint.state)}</ToneBadge>
                ) : null}
              </div>
            </div>

            <p className="ev-plan-summary">{heroSummary}</p>

            {resultRows.length > 0 ? (
              <div className="ev-result-list" aria-label="交付结果">
                {resultRows.map((row) => {
                  const Icon = row.icon
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className="ev-result"
                      onClick={() => {
                        const target = { conversationId, projectId: row.projectId, attemptId: row.attemptId }
                        if (row.benchTab === 'diff') requestDiffFocus({ ...target, path: row.path })
                        if (row.benchTab === 'trace') requestBenchFocus({ kind: 'trace', ...target })
                        actions.setBenchTab(row.benchTab)
                      }}
                      title={`在右侧工作台查看${row.benchLabel}`}
                    >
                      <span className="ev-result-icon">
                        <Icon size={16} aria-hidden="true" />
                      </span>
                      <span className="ev-result-main">
                        <strong>{row.title}</strong>
                        {row.detail ? <small>{row.detail}</small> : null}
                      </span>
                      <span className={`ev-result-status ev-tone-text--${row.tone}`}>{row.status}</span>
                      <ArrowRight size={14} aria-hidden="true" />
                    </button>
                  )
                })}
              </div>
            ) : null}

            {runner.error ? (
              <div className="ev-inline-error" role="alert">
                {runner.error}
              </div>
            ) : null}

            <div className={`ev-decision-bar${acceptBlocked && delivery.state === 'pending' ? ' is-blocked' : ''}`}>
              <span>
                {delivery.state === 'accepted'
                  ? '交付记录已冻结，可继续查看报告、证据与修订历史。'
                  : delivery.state === 'rework_requested'
                    ? '已请求返工，等待新的交付修订。'
                    : acceptBlocked
                      ? `暂不可签收：${acceptBlocked}`
                      : '证据与门禁已就绪，可签收本次交付或请求返工。'}
              </span>
              {delivery.state === 'pending' ? (
                <button
                  type="button"
                  className="ev-btn ev-btn--primary ev-btn--lg"
                  onClick={onAccept}
                  disabled={busy || acceptBlocked !== null}
                  title={acceptBlocked ?? '签收交付并冻结交付证据'}
                >
                  {runner.busy === 'accept' ? (
                    <LoaderCircle size={15} className="ev-spin" />
                  ) : (
                    <ShieldCheck size={15} />
                  )}
                  签收本次交付
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <details className="ev-details ev-review-meta">
              <summary>交付明细 · 修订、摘要与动作</summary>
              <dl className="ev-meta-grid">
                <div>
                  <dt>交付修订</dt>
                  <dd>
                    v{delivery.revision} · episode {delivery.episode} · <code>{shortId(delivery.id, 14)}</code>
                  </dd>
                </div>
                <div>
                  <dt>内容摘要</dt>
                  <dd className="ev-mono" title={delivery.digest}>
                    {delivery.digest || '—'}
                  </dd>
                </div>
                <div>
                  <dt>方案</dt>
                  <dd>
                    <code>{delivery.planId || '—'}</code> · v{delivery.planVersion}
                    {evidence?.planDigest ? ` · ${shortHash(evidence.planDigest, 12)}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>报告 / 动作</dt>
                  <dd>
                    报告 #{delivery.reportSeq ?? '—'} · 动作 <code>{shortId(delivery.actionId || gate?.actionId, 14)}</code>
                  </dd>
                </div>
                <div>
                  <dt>生成时间</dt>
                  <dd>{formatDateTime(delivery.createdAt) || '—'}</dd>
                </div>
                <div>
                  <dt>决定</dt>
                  <dd>
                    {delivery.decidedAt
                      ? `${formatDateTime(delivery.decidedAt)}${delivery.decidedBy ? ` · ${delivery.decidedBy}` : ''}`
                      : '尚未决定'}
                    {delivery.acceptedAt ? ` · 签收 ${formatDateTime(delivery.acceptedAt)}` : ''}
                  </dd>
                </div>
              </dl>
            </details>
          </section>

          {hasReviewPriorities ? (
            <nav className="ev-review-priority" aria-label="审阅待办摘要">
              <span className="ev-review-priority-label">先处理</span>
              <div className="ev-review-priority-list">
                {gateEnabled && blockers.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => revealReviewTarget(gateAnchorRef.current)}
                  >
                    <ShieldCheck size={14} aria-hidden="true" />
                    <span>
                      <strong>交付门禁</strong>
                      <small>{blockers.length} 项阻塞</small>
                    </span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                ) : null}
                {unresolvedNoteCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => revealReviewTarget(notesAnchorRef.current)}
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                    <span>
                      <strong>Diff 批注</strong>
                      <small>
                        {unresolvedNoteCount} 条未解决
                        {staleNoteCount > 0 ? ` · ${staleNoteCount} 条已过期` : ''}
                      </small>
                    </span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                ) : null}
                {failedVerificationCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => revealReviewTarget(verificationAnchorRef.current)}
                  >
                    <FlaskConical size={14} aria-hidden="true" />
                    <span>
                      <strong>验证结果</strong>
                      <small>{failedVerificationCount} 项失败</small>
                    </span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </nav>
          ) : null}

          <div
            ref={notesAnchorRef}
            className="ev-review-anchor"
            tabIndex={-1}
          >
            {notesCard}
          </div>

          <HandoffCard
            key={`${conversationId}:${delivery.id}`}
            projection={projection}
            delivery={delivery}
            conversationId={conversationId}
          />

          <div className="ev-two-col">
            <div
              ref={gateAnchorRef}
              className="ev-review-anchor"
              tabIndex={-1}
            >
              <SectionCard
                title="交付门禁"
                icon={<ShieldCheck size={15} />}
                extra={
                  <ToneBadge tone={!gateEnabled ? 'idle' : blockers.length ? 'warn' : 'ok'}>
                    {!gateEnabled ? '未启用' : blockers.length ? `${blockers.length} 项阻塞` : '门禁通过'}
                  </ToneBadge>
                }
              >
                <div className="ev-kv-grid">
                  <div>
                    <span className="ev-field-label">状态</span>
                    <span>{gate ? (gateEnabled ? '已启用' : '未启用') : '投影未提供'}</span>
                  </div>
                  <div>
                    <span className="ev-field-label">报告序号</span>
                    <span className="ev-mono">#{gate?.reportSeq ?? delivery.reportSeq ?? '—'}</span>
                  </div>
                  <div>
                    <span className="ev-field-label">签收动作</span>
                    <span className="ev-mono" title={actionId}>
                      {shortId(actionId, 14)}
                    </span>
                  </div>
                </div>
                {!gateEnabled ? (
                  <p className="ev-muted">
                    {gate ? '交付门禁未启用，不参与交付签收校验。' : '当前投影没有交付门禁信息。'}
                  </p>
                ) : blockers.length > 0 ? (
                  <ul className="ev-blocker-list">
                    {blockers.map((blocker, index) => (
                      <li key={`blocker-${index}`} className="ev-blocker">
                        <AlertTriangle size={13} />
                        <span>{blocker}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ev-ok-text">
                    <CheckCircle2 size={14} />
                    全部门禁条件已满足，可以签收本次交付。
                  </p>
                )}
              </SectionCard>
            </div>

            <div
              ref={verificationAnchorRef}
              className="ev-review-anchor"
              tabIndex={-1}
            >
              <SectionCard
                title="验证结果"
                icon={<BadgeCheck size={15} />}
                extra={
                  verification ? (
                    <span className="counts">
                      <b>{verification.passed} 通过</b>
                      <b>{verification.failed} 失败</b>
                    </span>
                  ) : undefined
                }
              >
                {verification ? (
                  verification.checks?.length ? (
                    <CheckList checks={verification.checks} />
                  ) : (
                    <p className="ev-muted ev-inline-empty">验证汇总没有逐项检查明细。</p>
                  )
                ) : (
                  <p className="ev-muted ev-inline-empty">本次交付证据未附带验证结果汇总。</p>
                )}
              </SectionCard>
            </div>
          </div>

          <SectionCard
            title="联调测试"
            icon={<FlaskConical size={15} />}
            extra={joint ? <ToneBadge tone={jointStateTone(joint.state)}>{jointStateLabel(joint.state)}</ToneBadge> : '未配置'}
          >
            {!joint ? (
              <p className="ev-muted ev-inline-empty">当前会话没有联调测试配置（通常单项目或无需联调时不需要）。</p>
            ) : (
              <>
                <div className="ev-kv-grid">
                  <div>
                    <span className="ev-field-label">是否必需</span>
                    <span>
                      {joint.required
                        ? `必需${joint.requiredReason ? ` · ${joint.requiredReason}` : ''}`
                        : '非必需'}
                    </span>
                  </div>
                  <div>
                    <span className="ev-field-label">运行器</span>
                    <span>
                      {joint.runner
                        ? `${joint.runner.configured ? '已配置' : '未配置'} · ${joint.runner.valid ? '有效' : '无效'}${joint.runner.reason ? ` · ${joint.runner.reason}` : ''}`
                        : '—'}
                    </span>
                  </div>
                  <div>
                    <span className="ev-field-label">修订 / 摘要</span>
                    <span className="ev-mono">
                      {shortHash(joint.revision, 12)}
                      {joint.runner?.digest ? ` · runner ${shortHash(joint.runner.digest, 10)}` : ''}
                    </span>
                  </div>
                  <div>
                    <span className="ev-field-label">交付摘要</span>
                    <span className="ev-mono" title={joint.deliveryDigest}>
                      {shortHash(joint.deliveryDigest, 14)}
                    </span>
                  </div>
                </div>

                {joint.projects?.length ? (
                  <div className="ev-row ev-wrap ev-joint-projects">
                    {joint.projects.map((project) => (
                      <span key={`${project.code}-${project.attemptId}`} className="ev-rel-chip">
                        <ProjectChip code={project.code || '—'} />
                        <span>{shortId(project.attemptId, 10)}</span>
                        <code className="ev-muted">{shortHash(project.commit, 8)}</code>
                      </span>
                    ))}
                  </div>
                ) : null}

                {jointBlockedList.length > 0 ? (
                  <ul className="ev-blocker-list">
                    {jointBlockedList.map((blocker, index) => (
                      <li key={`joint-blocker-${index}`} className="ev-blocker">
                        <AlertTriangle size={13} />
                        <span>{blocker}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {latestJoint ? (
                  <div className="ev-joint-latest">
                    <div className="ev-row ev-wrap">
                      <span className="ev-field-label">最新尝试</span>
                      <strong className="ev-mono">#{latestJoint.attempt ?? 1}</strong>
                      <ToneBadge tone={jointStateTone(latestJoint.state)}>
                        {jointStateLabel(latestJoint.state)}
                      </ToneBadge>
                      <code className="ev-muted" title={latestJoint.id}>
                        {shortId(latestJoint.id, 12)}
                      </code>
                      <span className="ev-muted ev-row-inline">
                        <Clock size={12} />
                        {formatDateTime(latestJoint.startedAt || latestJoint.createdAt) || '—'}
                        {latestJoint.endedAt ? ` → ${formatDateTime(latestJoint.endedAt)}` : ''}
                      </span>
                    </div>
                    {latestJoint.error ? <div className="ev-inline-error">{latestJoint.error}</div> : null}
                    {latestJoint.failureProjects?.length ? (
                      <p className="ev-warn-text">失败项目：{latestJoint.failureProjects.join('、')}</p>
                    ) : null}
                    {latestJoint.result?.summary ? (
                      <p className="ev-joint-summary">{latestJoint.result.summary}</p>
                    ) : null}
                    {latestJoint.result?.checks?.length ? (
                      <CheckList checks={latestJoint.result.checks} />
                    ) : null}
                  </div>
                ) : (
                  <p className="ev-muted ev-inline-empty">尚未运行联调测试。</p>
                )}

                {joint.history && joint.history.length > 1 ? (
                  <details className="ev-details">
                    <summary>历史联调（{joint.history.length}）</summary>
                    <ul className="ev-joint-history">
                      {joint.history.map((item) => (
                        <li key={item.id}>
                          <span className="ev-mono">#{item.attempt ?? '—'}</span>
                          <ToneBadge tone={jointStateTone(item.state)}>{jointStateLabel(item.state)}</ToneBadge>
                          <code className="ev-muted">{shortId(item.id, 10)}</code>
                          <time className="ev-muted">{formatDateTime(item.createdAt)}</time>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}

                <div className="ev-form-actions">
                  <button
                    type="button"
                    className="ev-btn ev-btn--primary"
                    onClick={onRunJointTest}
                    disabled={busy || jointBlocked !== null}
                    title={jointBlocked ?? (jointLatestId ? '基于最新联调尝试重新运行' : '运行联调测试')}
                  >
                    {runner.busy === 'joint-test' ? (
                      <LoaderCircle size={14} className="ev-spin" />
                    ) : jointLatestId ? (
                      <RotateCcw size={14} />
                    ) : (
                      <Play size={14} />
                    )}
                    {jointLatestId ? '重新运行联调' : '运行联调测试'}
                  </button>
                  {jointBlocked ? <small className="ev-muted">{jointBlocked}</small> : null}
                </div>
              </>
            )}
          </SectionCard>

          <SectionCard
            title="步骤证据与验收"
            icon={<Files size={15} />}
            extra={`${evidenceSteps.length} 步`}
          >
            {evidenceSteps.length === 0 ? (
              <p className="ev-muted ev-inline-empty">交付证据没有步骤明细。</p>
            ) : (
              <div className="ev-evidence-steps">
                {evidenceSteps.map((step) => (
                  <article key={step.stepId} className="ev-evidence-step">
                    <header className="ev-evidence-step-head">
                      <div className="ev-row ev-wrap">
                        <ProjectChip code={step.projectCode || shortId(step.projectId, 6)} tone="lilac" />
                        <strong>{step.title || step.stepId}</strong>
                        <ToneBadge tone={step.access === 'write' ? 'warn' : 'info'}>
                          {step.access === 'write' ? <Pencil size={11} /> : <Lock size={11} />}
                          {accessLabel(step.access)}
                        </ToneBadge>
                        <ToneBadge tone={acceptanceStateTone(step.acceptanceState)}>
                          验收 · {acceptanceStateLabel(step.acceptanceState)}
                        </ToneBadge>
                      </div>
                      <small className="ev-muted">
                        {step.attemptId
                          ? `尝试 ${shortId(step.attemptId, 12)} · ${attemptOutcomeLabel(step.attemptOutcome)}`
                          : '无执行尝试'}
                        {step.harness ? ` · harness ${step.harness}` : ''}
                      </small>
                    </header>

                    {step.description ? <p className="ev-evidence-desc">{step.description}</p> : null}
                    {step.acceptanceNote ? (
                      <FailureNote className="ev-acceptance-note" text={step.acceptanceNote} />
                    ) : null}

                    {step.acceptance?.length ? (
                      <ul className="ev-acceptance-list">
                        {step.acceptance.map((item, index) => (
                          <li key={`${step.stepId}-accept-${index}`}>
                            {step.acceptanceState === 'accepted' || step.acceptanceState === 'passed' ? (
                              <CheckCircle2 size={13} className="ev-ic-ok" />
                            ) : (
                              <XCircle size={13} className="ev-ic-muted" />
                            )}
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    <div className="ev-evidence-meta-grid">
                      <div>
                        <span className="ev-field-label">提交</span>
                        <code>
                          {shortHash(step.baseCommit)} → {shortHash(step.commit)}
                        </code>
                      </div>
                      <div>
                        <span className="ev-field-label">补丁摘要</span>
                        <code title={step.patchHash ?? ''}>{shortHash(step.patchHash, 14)}</code>
                      </div>
                      <div>
                        <span className="ev-field-label">证据条目</span>
                        <span>
                          {step.evidenceItemSeqs?.length
                            ? step.evidenceItemSeqs.map((seq) => `#${seq}`).join(' · ')
                            : '—'}
                        </span>
                      </div>
                    </div>

                    {step.files?.length ? (
                      <ul className="ev-file-list">
                        {step.files.map((file) => (
                          <li key={file.path}>
                            <FileText size={12} />
                            <code className="ellipsis" title={file.path}>
                              {file.path}
                            </code>
                            <ToneBadge
                              tone={
                                file.status === 'added'
                                  ? 'ok'
                                  : file.status === 'deleted'
                                    ? 'error'
                                    : 'info'
                              }
                            >
                              {file.status}
                            </ToneBadge>
                            <span className="counts">
                              <b>+{file.additions}</b>
                              <b>−{file.deletions}</b>
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    {step.tests?.length ? (
                      <ul className="ev-test-list">
                        {step.tests.map((test, index) => (
                          <li key={`${step.stepId}-test-${index}`}>
                            <FlaskConical size={12} />
                            <span className="ev-test-summary">{test.summary || '测试'}</span>
                            <span className="counts">
                              <b>{test.passed} 通过</b>
                              <b>{test.failed} 失败</b>
                            </span>
                            <small className="ev-muted">共 {test.total}</small>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </SectionCard>

          {contracts.length > 0 ? (
            <SectionCard title="契约交接" icon={<Sparkles size={15} />} extra={`${contracts.length} 个`}>
              <ul className="ev-contract-list">
                {contracts.map((contract) => (
                  <li key={contract.id}>
                    <div className="ev-row ev-wrap">
                      <strong>{contract.topic || contract.id}</strong>
                      <ToneBadge
                        tone={
                          contract.state === 'verified' || contract.state === 'passed'
                            ? 'ok'
                            : contract.state === 'failed'
                              ? 'error'
                              : 'info'
                        }
                      >
                        {contract.state || '—'}
                      </ToneBadge>
                      <span className="ev-muted">v{contract.version}</span>
                    </div>
                    <div className="ev-contract-route">
                      <ProjectChip code={contract.fromProjectCode} tone="blue" />
                      <ArrowRight size={12} />
                      <ProjectChip code={contract.toProjectCode} tone="lilac" />
                      <code className="ev-muted" title={contract.checksum}>
                        {shortHash(contract.checksum, 10)}
                      </code>
                    </div>
                    {contract.deliveryEvidence ? (
                      <p className="ev-contract-evidence">{contract.deliveryEvidence}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </SectionCard>
          ) : null}
        </div>

        <aside className="ev-review-side">
          <SectionCard title="交付操作" icon={<Play size={15} />} className="ev-action-card">
            <div className="ev-action-block">
              <strong>请求返工</strong>
              <label className="ev-field">
                <span>返工步骤</span>
                <select
                  value={effectiveReworkStepId}
                  onChange={(event) => setReworkStepId(event.target.value)}
                  disabled={planSteps.length === 0 || delivery.state !== 'pending'}
                >
                  {planSteps.length === 0 ? (
                    <option value="">（方案没有步骤）</option>
                  ) : (
                    planSteps.map((step) => (
                      <option key={step.id} value={step.id}>
                        {(step.orderIndex ?? 0) + 1}. {step.projectCode || shortId(step.projectId, 6)} ·{' '}
                        {step.title || step.id}
                      </option>
                    ))
                  )}
                </select>
              </label>
              <label className="ev-field">
                <span>返工原因</span>
                <textarea
                  rows={2}
                  value={reworkReason}
                  placeholder="描述需要返工的问题与期望结果…"
                  onChange={(event) => setReworkReason(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="ev-btn ev-btn--block"
                onClick={onRework}
                disabled={busy || reworkBlocked !== null}
                title={reworkBlocked ?? '请求步骤返工并等待新的交付修订'}
              >
                {runner.busy === 'rework' ? <LoaderCircle size={14} className="ev-spin" /> : <RotateCcw size={14} />}
                请求返工
              </button>
              {reworkBlocked ? <small className="ev-muted ev-action-hint">{reworkBlocked}</small> : null}
            </div>

            <div className="ev-action-block">
              <strong>继续修订</strong>
              <label className="ev-field">
                <span>下一修订目标</span>
                <textarea
                  rows={2}
                  value={revisionReason}
                  placeholder="说明下一修订要完成的修改目标…"
                  onChange={(event) => setRevisionReason(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="ev-btn ev-btn--block"
                onClick={onContinueRevision}
                disabled={busy || continueBlocked !== null}
                title={continueBlocked ?? '基于当前已签收交付开启下一修订'}
              >
                {runner.busy === 'revision' ? <LoaderCircle size={14} className="ev-spin" /> : <ArrowRight size={14} />}
                开启下一修订
              </button>
              {continueBlocked ? <small className="ev-muted ev-action-hint">{continueBlocked}</small> : null}
            </div>
          </SectionCard>

          <SectionCard title="交付历史" icon={<History size={15} />} extra={`${deliveries.length} 个修订`}>
            {deliveries.length === 0 ? (
              <p className="ev-muted ev-inline-empty">尚无历史交付。</p>
            ) : (
              <ul className="ev-history-list">
                {deliveries.map((item) => (
                  <li key={item.id} className={item.id === delivery.id ? 'is-current' : ''}>
                    <div className="ev-row ev-wrap">
                      <ToneBadge tone={deliveryStateTone(item.state)}>{deliveryStateLabel(item.state)}</ToneBadge>
                      <strong>v{item.revision}</strong>
                      {item.id === delivery.id ? <span className="ev-current-tag">当前</span> : null}
                      <time className="ev-muted">{formatDateTime(item.createdAt)}</time>
                    </div>
                    <div className="ev-history-meta">
                      <span className="ev-mono" title={item.digest}>
                        {shortHash(item.digest, 14)}
                      </span>
                      <span>报告 #{item.reportSeq ?? '—'}</span>
                      {item.acceptedAt ? <span>签收 {formatDateTime(item.acceptedAt)}</span> : null}
                      {item.decidedAt && !item.acceptedAt ? (
                        <span>决定 {formatDateTime(item.decidedAt)}</span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard
            title="决定记录"
            icon={<BadgeCheck size={15} />}
            extra={deliveryDecisions.length ? `${deliveryDecisions.length} 条` : undefined}
          >
            {deliveryDecisions.length === 0 ? (
              <p className="ev-muted ev-inline-empty">尚无交付决定记录。</p>
            ) : (
              <ul className="ev-decision-history">
                {deliveryDecisions.map((decision) => (
                  <li key={decision.id}>
                    <div className="ev-row ev-wrap">
                      <ToneBadge
                        tone={
                          decision.action === 'accepted'
                            ? 'ok'
                            : decision.action === 'rework'
                              ? 'warn'
                              : 'info'
                        }
                      >
                        {decisionActionLabel(decision.action)}
                      </ToneBadge>
                      {decision.stepId ? <code className="ev-muted">{shortId(decision.stepId, 12)}</code> : null}
                      <time className="ev-muted">{formatDateTime(decision.createdAt)}</time>
                    </div>
                    <p>{decision.reason || '（无说明）'}</p>
                    <small className="ev-muted">
                      {decision.actor || 'user'} · 报告 #{decision.reportSeq ?? '—'} ·{' '}
                      {shortHash(decision.revisionDigest)}
                    </small>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </aside>
      </div>

      {!hasReviewTodos ? (
        <p className="ev-review-quiet-line">当前没有待决定事项或恢复核对。</p>
      ) : null}
    </div>
  )
}
