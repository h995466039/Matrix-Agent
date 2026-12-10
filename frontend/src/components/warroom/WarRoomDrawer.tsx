import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  FileDiff,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  Square,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  apiErrorMessage,
  getRun,
  getRunDiff,
  getRunLogs,
  requestAdversarialReview,
  subscribeToEvents,
} from '../../api'
import type { RunDiffPayload } from '../../api'
import { useLocale } from '../../LocaleContext'
import type {
  Approval,
  CollaborationSnapshot,
  Mission,
  Project,
  Run,
} from '../../types'
import {
  formatElapsed,
  formatEngineOutputLine,
  formatTimestamp,
  getCrossReviewLabel,
} from '../../utils'
import { UnifiedDiff } from '../ArtifactPreview'
import { HarnessTag } from '../HarnessTag'
import {
  plainDecisionCategory,
  plainEventKind,
  plainInterfaceState,
  plainMessageType,
  plainPlanState,
  plainState,
} from './plainLanguage'

export type DrawerMode = 'node' | 'coordinator' | 'messages' | 'chat' | 'decisions' | null

interface WarRoomDrawerProps {
  mode: DrawerMode
  nodeCode: string | null
  mission?: Mission
  snapshot: CollaborationSnapshot | null
  projects: Project[]
  runs: Run[]
  pendingApprovals: Approval[]
  busy: boolean
  onClose: () => void
  onOpenRepoChat: (code: string) => void
  onGuideRun: (runId: string, message: string) => Promise<void>
  onSendMessage: (toThreadId: string | undefined, body: string) => Promise<void>
  onAskRepo: (threadId: string, body: string) => Promise<void>
  onTogglePause: (runId: string) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onRetryRun: (runId: string) => Promise<void>
  onAcceptEvidence: (runId: string) => Promise<void>
  onApprovePlan: () => Promise<void>
  onStartAnalysis: () => Promise<void>
  onStartImplementation: () => Promise<void>
  onCancelMission: () => Promise<void>
  onAcceptStep: (stepId: string) => Promise<void>
  onReworkStep: (stepId: string, reason: string) => Promise<void>
  onRetryStep: (stepId: string) => Promise<void>
  onReanalyze: () => Promise<void>
  onFreezeInterface: (interfaceId: string) => Promise<void>
  onResolveDecision: (decisionId: string) => Promise<void>
  onDecideApproval: (approvalId: string, decision: 'approved' | 'rejected') => Promise<void>
  onDecideEscalation: (messageId: string, decision: 'answer' | 'approve' | 'reject', body: string) => Promise<void>
}

export function WarRoomDrawer({
  mode,
  nodeCode,
  mission,
  snapshot,
  projects,
  runs,
  pendingApprovals,
  busy,
  onClose,
  onOpenRepoChat,
  onGuideRun,
  onSendMessage,
  onAskRepo,
  onTogglePause,
  onCancelRun,
  onRetryRun,
  onAcceptEvidence,
  onApprovePlan,
  onStartAnalysis,
  onStartImplementation,
  onCancelMission,
  onAcceptStep,
  onReworkStep,
  onRetryStep,
  onReanalyze,
  onFreezeInterface,
  onResolveDecision,
  onDecideApproval,
  onDecideEscalation,
}: WarRoomDrawerProps) {
  const { locale, t } = useLocale()
  const [nodeTab, setNodeTab] = useState<'live' | 'diff' | 'chat'>('live')
  const [detailRun, setDetailRun] = useState<Run | null>(null)
  const [logLines, setLogLines] = useState<string[]>([])
  const [liveDiff, setLiveDiff] = useState<RunDiffPayload | null>(null)
  const [guideText, setGuideText] = useState('')
  const [msgText, setMsgText] = useState('')
  const [escalationReply, setEscalationReply] = useState<Record<string, string>>({})
  const [reworkDraft, setReworkDraft] = useState<Record<string, string>>({})
  const [reworkOpenId, setReworkOpenId] = useState<string | null>(null)
  const [expandedMessages, setExpandedMessages] = useState<Set<string>>(new Set())
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewFeedback, setReviewFeedback] = useState<string | null>(null)
  const [messageWindow, setMessageWindow] = useState(80)
  const logOffsetRef = useRef(0)
  const streamEndRef = useRef<HTMLSpanElement>(null)

  const upperCode = nodeCode?.toUpperCase() ?? ''
  const project = projects.find((p) => p.code.toUpperCase() === upperCode)
  const thread = (snapshot?.threads ?? []).find(
    (th) => th.projectCode.toUpperCase() === upperCode,
  )
  const nodeRuns = mission
    ? runs
        .filter(
          (r) =>
            r.missionId === mission.id &&
            r.projectCode.toUpperCase() === upperCode,
        )
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    : []
  const baseRun =
    nodeRuns.find((r) =>
      ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(r.state),
    ) ?? nodeRuns[nodeRuns.length - 1]
  const run = detailRun && baseRun && detailRun.id === baseRun.id ? detailRun : baseRun
  const chatMessages = thread
    ? (snapshot?.messages ?? []).filter(
        (message) => message.threadId === thread.id || message.toThreadId === thread.id,
      )
    : []
  const streamMessages = (snapshot?.messages ?? []).slice(-messageWindow)
  const visibleChatMessages = chatMessages.slice(-messageWindow)

  useEffect(() => {
    setMessageWindow(80)
  }, [mode])

  useEffect(() => {
    if (mode !== 'node' || !baseRun) {
      setDetailRun(null)
      setLogLines([])
      setLiveDiff(null)
      return
    }
    let cancelled = false
    const runId = baseRun.id
    logOffsetRef.current = 0

    void getRun(runId)
      .then((fresh) => {
        if (!cancelled) setDetailRun(fresh)
      })
      .catch(() => undefined)

    void getRunLogs(runId, 0, 400)
      .then((res) => {
        if (cancelled) return
        logOffsetRef.current = res.nextOffset
        setLogLines(res.lines.slice(-400))
      })
      .catch(() => undefined)

    void getRunDiff(runId)
      .then((diff) => {
        if (!cancelled) setLiveDiff(diff)
      })
      .catch(() => undefined)

    const unsub = subscribeToEvents(
      {
        onEvent: (type, payload) => {
          if (type === 'run.log.chunk' && payload && typeof payload === 'object') {
            const rec = payload as { runId?: string; offset?: number; lines?: string[] }
            if (rec.runId === runId && Array.isArray(rec.lines) && rec.lines.length > 0) {
              setLogLines((curr) => [...curr, ...rec.lines!].slice(-500))
            }
          }
          if (type === 'run.diff.updated' && payload && typeof payload === 'object') {
            const rec = payload as RunDiffPayload & { runId?: string }
            if (rec.runId === runId && Array.isArray(rec.diffFiles)) {
              setLiveDiff(rec)
            }
          }
        },
      },
      { runId },
    )

    return () => {
      cancelled = true
      unsub()
    }
  }, [mode, baseRun?.id])

  const reviewState = run?.result.crossReview.state
  useEffect(() => {
    if (mode !== 'node' || !run || reviewState !== 'reviewing') return
    let cancelled = false
    const timer = window.setInterval(() => {
      void getRun(run.id)
        .then((next) => {
          if (cancelled) return
          setDetailRun(next)
          if (next.result.crossReview.state !== 'reviewing') {
            window.clearInterval(timer)
          }
        })
        .catch(() => undefined)
    }, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [mode, reviewState, run?.id])

  useEffect(() => {
    if (mode !== 'messages' && mode !== 'chat') return
    streamEndRef.current?.scrollIntoView({ block: 'nearest' })
  }, [mode, snapshot?.messages?.length])

  useEffect(() => {
    if (!mode) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [mode, onClose])

  if (!mode) return null

  const handleGuideSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const text = guideText.trim()
    if (!text) return
    if (run && !['passed', 'failed', 'canceled'].includes(run.state)) {
      await onGuideRun(run.id, text)
    } else if (thread) {
      await onSendMessage(thread.id, text)
    }
    setGuideText('')
  }

  const handleGlobalMessage = async (event: FormEvent) => {
    event.preventDefault()
    const text = msgText.trim()
    if (!text) return
    await onSendMessage(undefined, text)
    setMsgText('')
  }

  const handleRepoMessage = async (event: FormEvent) => {
    event.preventDefault()
    const text = msgText.trim()
    if (!text || !thread) return
    await onAskRepo(thread.id, text)
    setMsgText('')
  }

  const canRequestReview =
    run !== undefined &&
    (!run.turnKind || run.turnKind === 'work') &&
    ['passed', 'completed', 'failed'].includes(run.state) &&
    run.result.crossReview.state !== 'reviewing'

  const handleAdversarialReview = async () => {
    if (!run || !canRequestReview || reviewBusy) return
    setReviewBusy(true)
    setReviewFeedback(null)
    try {
      const result = await requestAdversarialReview(run.missionId, run.id)
      setDetailRun(result.run)
      setReviewFeedback(
        t(
          `已交给 ${result.reviewer} 对抗审查 · ${result.review.id}`,
          `Handed to ${result.reviewer} for adversarial review · ${result.review.id}`,
        ),
      )
    } catch (error) {
      setReviewFeedback(
        t(
          `无法发起审查：${apiErrorMessage(error, 'zh')}`,
          `Unable to request review: ${apiErrorMessage(error, 'en')}`,
        ),
      )
    } finally {
      setReviewBusy(false)
    }
  }

  const diffFiles = liveDiff?.diffFiles ?? run?.evidence.diffFiles ?? []
  const filesTouched = liveDiff?.filesTouched ?? run?.evidence.filesTouched ?? 0
  const insertions = liveDiff?.insertions ?? run?.evidence.insertions ?? 0
  const deletions = liveDiff?.deletions ?? run?.evidence.deletions ?? 0

  const pendingEscalations = (snapshot?.escalations ?? []).filter(
    (e) => e.state === 'pending',
  )
  const openDecisions = (snapshot?.decisions ?? []).filter(
    (d) => d.state === 'needs_human',
  )
  const nodeApprovals = pendingApprovals.filter(
    (a) => a.projectCode.toUpperCase() === upperCode,
  )
  const nodeEscalations = pendingEscalations.filter((e) => e.threadId === thread?.id)
  const readableLogLines = logLines
    .map((line) => formatEngineOutputLine(line, locale))
    .filter((text2) => text2 && text2 !== '—')

  const toggleMessage = (id: string) => {
    setExpandedMessages((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <>
      <div className="wr-drawer-backdrop" onClick={onClose} />
      <aside className="wr-drawer" aria-label={t('详情抽屉', 'Inspector drawer')}>
        {/* NODE INSPECTOR MODE */}
        {mode === 'node' ? (
          <>
            <header className="wr-drawer__header">
              <div className="wr-drawer__top">
                <div>
                  <span className="mono-label">
                    {upperCode} {run ? `· ${run.harness}` : ''}
                  </span>
                  <h2 className="wr-drawer__title">
                    {project
                      ? locale === 'zh'
                        ? project.name
                        : project.nameEn || project.name
                      : upperCode}
                  </h2>
                </div>
                <button
                  type="button"
                  className="wr-icon-btn"
                  onClick={onClose}
                  aria-label={t('关闭', 'Close')}
                >
                  <X size={16} />
                </button>
              </div>

              <div className="wr-drawer__meta">
                {run ? (
                  <span className="pill pill--cyan">{plainState(run.state, locale)}</span>
                ) : (
                  <span className="pill">{t('待命中', 'Standby')}</span>
                )}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => upperCode && onOpenRepoChat(upperCode)}
                >
                  <MessageSquare size={11} />
                  {t('单独对话', 'Repo chat')}
                </button>
                {run?.branch ? <span className="chip mono">{run.branch}</span> : null}
                {run ? <span className="chip mono">{formatElapsed(run.elapsedSeconds)}</span> : null}
                {run && ['running', 'queued'].includes(run.state) ? (
                  <span className="wr-drawer__pulse">
                    <span className="wr-dot wr-dot--live" aria-hidden="true" />
                    {t('引擎正在输出…', 'Engine streaming…')}
                  </span>
                ) : null}
              </div>

              {run ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {['running', 'paused'].includes(run.state) ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      disabled={busy}
                      onClick={() => void onTogglePause(run.id)}
                    >
                      {run.state === 'paused' ? <Play size={12} /> : <Pause size={12} />}
                      {run.state === 'paused' ? t('恢复', 'Resume') : t('暂停', 'Pause')}
                    </button>
                  ) : null}
                  {['blocked', 'failed', 'canceled'].includes(run.state) ? (
                    <button
                      type="button"
                      className="button button--secondary button--sm"
                      disabled={busy}
                      onClick={() => void onRetryRun(run.id)}
                    >
                      <RotateCcw size={12} />
                      {t('重试', 'Retry')}
                    </button>
                  ) : null}
                  {run.state === 'waiting' ? (
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy}
                      onClick={() => void onAcceptEvidence(run.id)}
                    >
                      <Check size={12} />
                      {t('验收通过', 'Accept')}
                    </button>
                  ) : null}
                  {canRequestReview ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      disabled={busy || reviewBusy}
                      onClick={() => void handleAdversarialReview()}
                    >
                      {reviewBusy ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <ShieldAlert size={12} />
                      )}
                      {t('对抗审查', 'Challenge')}
                    </button>
                  ) : null}
                  {!['passed', 'failed', 'canceled', 'completed'].includes(run.state) ? (
                    <button
                      type="button"
                      className="button button--danger button--sm"
                      disabled={busy}
                      onClick={() => void onCancelRun(run.id)}
                    >
                      <Square size={11} />
                      {t('终止', 'Stop')}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </header>

            <div className="wr-drawer__tabs">
              <button
                type="button"
                className={`wr-drawer__tab ${nodeTab === 'live' ? 'is-active' : ''}`}
                onClick={() => setNodeTab('live')}
              >
                <Activity size={13} />
                {t('实时流', 'Live')}
              </button>
              <button
                type="button"
                className={`wr-drawer__tab ${nodeTab === 'diff' ? 'is-active' : ''}`}
                onClick={() => setNodeTab('diff')}
              >
                <FileDiff size={13} />
                {t('代码变更', 'Diff')} ({filesTouched})
              </button>
              <button
                type="button"
                className={`wr-drawer__tab ${nodeTab === 'chat' ? 'is-active' : ''}`}
                onClick={() => setNodeTab('chat')}
              >
                <MessageSquare size={13} />
                {t('消息', 'Messages')}
              </button>
            </div>

            <div className="wr-drawer__body">
              {nodeTab === 'live' ? (
                <>
                  {nodeApprovals.map((approval) => (
                    <div
                      className="wr-card"
                      key={approval.id}
                      style={{ borderColor: 'rgba(245, 158, 11, 0.45)' }}
                    >
                      <div className="wr-card__head">
                        <span className="wr-card__title">
                          <AlertTriangle
                            size={14}
                            style={{ color: 'var(--accent-amber)', marginRight: 6 }}
                          />
                          {locale === 'zh' ? approval.title : approval.titleEn || approval.title}
                        </span>
                        <span className="pill pill--warn">{t('等你批准', 'Approval')}</span>
                      </div>
                      <div className="muted" style={{ fontSize: 12.5 }}>
                        {locale === 'zh'
                          ? approval.rationale
                          : approval.rationaleEn || approval.rationale}
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          className="button button--primary button--sm"
                          disabled={busy}
                          onClick={() => void onDecideApproval(approval.id, 'approved')}
                        >
                          {t('批准继续', 'Approve')}
                        </button>
                        <button
                          type="button"
                          className="button button--danger button--sm"
                          disabled={busy}
                          onClick={() => void onDecideApproval(approval.id, 'rejected')}
                        >
                          {t('驳回', 'Reject')}
                        </button>
                      </div>
                    </div>
                  ))}

                  {nodeEscalations.map((esc) => (
                    <div
                      className="wr-card"
                      key={esc.id}
                      style={{ borderColor: 'rgba(245, 158, 11, 0.45)' }}
                    >
                      <div className="wr-card__head">
                        <span className="wr-card__title">
                          {t('Agent 向你求助', 'Needs your reply')}
                        </span>
                        <span className="pill pill--warn">{t('等你拍板', 'Escalation')}</span>
                      </div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{esc.body}</div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          className="input"
                          value={escalationReply[esc.id] ?? ''}
                          onChange={(e) =>
                            setEscalationReply((curr) => ({
                              ...curr,
                              [esc.id]: e.target.value,
                            }))
                          }
                          placeholder={t('直接告诉它怎么处理…', 'Type your decision…')}
                        />
                        <button
                          type="button"
                          className="button button--primary button--sm"
                          disabled={busy || !(escalationReply[esc.id] ?? '').trim()}
                          onClick={() => {
                            const reply = (escalationReply[esc.id] ?? '').trim()
                            if (!reply) return
                            void onDecideEscalation(esc.id, 'answer', reply)
                          }}
                        >
                          {t('回复', 'Reply')}
                        </button>
                      </div>
                    </div>
                  ))}

                  {run ? (
                    <>
                      <div className="wr-stats-row">
                        <div className="wr-stat-box">
                          <span>{t('改动文件', 'Files')}</span>
                          <strong>{filesTouched}</strong>
                        </div>
                        <div className="wr-stat-box">
                          <span>{t('增删行', 'Lines')}</span>
                          <strong style={{ color: 'var(--accent-emerald)' }}>
                            +{insertions} / -{deletions}
                          </strong>
                        </div>
                        <div className="wr-stat-box">
                          <span>{t('测试通过', 'Tests')}</span>
                          <strong>
                            {run.evidence.testsPassed}/{run.evidence.testsPassed + run.evidence.testsFailed}
                          </strong>
                        </div>
                      </div>

                      {run.result.summary ? (
                        <div className="wr-card">
                          <span className="mono-label">{t('当前结论', 'Summary')}</span>
                          <div style={{ fontSize: 13 }}>
                            {locale === 'zh' ? run.result.summary : run.result.summaryEn || run.result.summary}
                          </div>
                        </div>
                      ) : null}

                      {run.turnKind !== 'review' ? (
                        <div className="wr-card">
                          <div className="wr-card__head">
                            <span className="wr-card__title">
                              <ShieldCheck size={13} style={{ marginRight: 6 }} />
                              {t('异构审查', 'Heterogeneous review')}
                            </span>
                            <span
                              className={`pill ${
                                run.result.crossReview.state === 'approved'
                                  ? 'pill--ok'
                                  : run.result.crossReview.state === 'changes_requested'
                                    ? 'pill--danger'
                                    : 'pill--warn'
                              }`}
                            >
                              {getCrossReviewLabel(run.result.crossReview.state, locale)}
                            </span>
                          </div>
                          <div className="wr-review-brief">
                            <div>
                              <span className="mono-label">{t('审查方', 'Reviewer')}</span>
                              <HarnessTag harness={run.result.crossReview.reviewer} />
                            </div>
                            <div>
                              <span className="mono-label">{t('执行方', 'Implemented by')}</span>
                              <HarnessTag harness={run.harness} />
                            </div>
                          </div>
                          <div style={{ fontSize: 12.5 }}>
                            {locale === 'zh'
                              ? run.result.crossReview.note
                              : run.result.crossReview.noteEn || run.result.crossReview.note}
                          </div>
                          {reviewFeedback ? (
                            <div className="muted" style={{ fontSize: 12 }}>
                              {reviewFeedback}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {run.events.length > 0 ? (
                        <div>
                          <div className="mono-label" style={{ marginBottom: 6 }}>
                            {t('最近事件', 'Recent events')}
                          </div>
                          <ul className="wr-event-list">
                            {run.events.slice(-8).reverse().map((ev) => (
                              <li key={ev.id}>
                                <div className="wr-event-list__meta">
                                  <span>{plainEventKind(ev.kind, locale)}</span>
                                  <span className="mono">{formatTimestamp(ev.time, locale)}</span>
                                </div>
                                <span>{locale === 'zh' ? ev.text : ev.textEn || ev.text}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      <div>
                        <div className="mono-label" style={{ marginBottom: 6 }}>
                          {t('执行动态', 'Activity')}
                        </div>
                        <div className="wr-log-box wr-log-box--stream">
                          {readableLogLines.length > 0 ? (
                            readableLogLines.slice(-24).map((line, index, list) => (
                              <div
                                key={`${index}-${line.slice(0, 12)}`}
                                className={`wr-log-line ${
                                  index === list.length - 1 ? 'is-latest' : ''
                                }`}
                              >
                                {line}
                              </div>
                            ))
                          ) : (
                            <span className="muted">
                              {t('正在等待引擎输出…', 'Waiting for output…')}
                            </span>
                          )}
                          {run && ['running', 'queued'].includes(run.state) ? (
                            <div className="wr-log-line is-cursor" aria-hidden="true">
                              <span className="wr-caret" />
                            </div>
                          ) : null}
                        </div>
                        {logLines.length > 0 ? (
                          <details style={{ marginTop: 8 }}>
                            <summary className="text-button" style={{ cursor: 'pointer' }}>
                              {t(
                                `查看原始终端输出 (${logLines.length} 行)`,
                                `Raw terminal (${logLines.length})`,
                              )}
                            </summary>
                            <div className="wr-log-box" style={{ marginTop: 6 }}>
                              {logLines.join('\n')}
                            </div>
                          </details>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <div className="wr-card">
                      <span className="muted">
                        {mission
                          ? t(
                              '该仓库在当前任务中尚未启动执行回合。',
                              'No execution run started for this repository yet.',
                            )
                          : t(
                              '还没有开始任务。在底部输入需求后，这里会显示这个仓库的实时执行动态。',
                              'No task yet. Describe a requirement below and this repo’s live activity will appear here.',
                            )}
                      </span>
                    </div>
                  )}
                </>
              ) : null}

              {nodeTab === 'diff' ? (
                diffFiles.length > 0 ? (
                  diffFiles.map((file) => (
                    <div className="wr-card" key={file.path}>
                      <div className="wr-card__head">
                        <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                          {file.path}
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--accent-emerald)' }}>
                          +{file.additions} -{file.deletions}
                        </span>
                      </div>
                      <UnifiedDiff content={file.hunks} ariaLabel={file.path} />
                    </div>
                  ))
                ) : (
                  <div className="wr-card">
                    <span className="muted">{t('暂无代码差异。', 'No code diff yet.')}</span>
                  </div>
                )
              ) : null}

              {nodeTab === 'chat' ? (
                <ul className="wr-event-list wr-message-timeline">
                  {(snapshot?.messages ?? [])
                    .filter(
                      (m) =>
                        m.threadId === thread?.id ||
                        m.toThreadId === thread?.id ||
                        m.toProjectCode?.toUpperCase() === upperCode,
                    )
                    .map((msg) => (
                      <li key={msg.id}>
                        <div className="wr-event-list__meta">
                          <strong>{msg.authorType === 'system' ? t('协调中枢', 'Coordinator') : msg.authorName}</strong>
                          <span className="pill">{plainMessageType(msg.type, locale)}</span>
                        </div>
                        <span style={{ whiteSpace: 'pre-wrap' }}>{msg.body}</span>
                      </li>
                    ))}
                </ul>
              ) : null}
            </div>

            <form className="wr-drawer__footer" onSubmit={handleGuideSubmit}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  value={guideText}
                  onChange={(e) => setGuideText(e.target.value)}
                  placeholder={t(`给 ${upperCode} 发送中途引导或消息…`, `Guide ${upperCode}…`)}
                />
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={busy || !guideText.trim()}
                >
                  <Send size={13} />
                </button>
              </div>
            </form>
          </>
        ) : null}

        {/* COORDINATOR / PLAN MODE */}
        {mode === 'coordinator' ? (
          <>
            <header className="wr-drawer__header">
              <div className="wr-drawer__top">
                <div>
                  <span className="mono-label">{t('协调中枢', 'Coordinator')}</span>
                  <h2 className="wr-drawer__title">
                    {mission
                      ? locale === 'zh'
                        ? mission.name
                        : mission.nameEn || mission.name
                      : t('协作计划', 'Collaboration plan')}
                  </h2>
                </div>
                <button type="button" className="wr-icon-btn" onClick={onClose}>
                  <X size={16} />
                </button>
              </div>
              {mission ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {mission.phase === 'draft' ? (
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy}
                      onClick={() => void onStartAnalysis()}
                    >
                      {busy ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                      {t('启动仓库分析', 'Start analysis')}
                    </button>
                  ) : null}
                  {snapshot?.plan && snapshot.plan.state !== 'aligned' && snapshot.plan.state !== 'superseded' ? (
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy}
                      onClick={() => void onApprovePlan()}
                    >
                      <ShieldCheck size={13} />
                      {t('批准当前计划', 'Approve plan')}
                    </button>
                  ) : null}
                  {snapshot?.plan?.state === 'aligned' &&
                  !['implementing', 'verifying', 'completed', 'canceled'].includes(mission.phase) ? (
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy}
                      onClick={() => void onStartImplementation()}
                    >
                      <Play size={13} />
                      {t('启动实现', 'Start implementation')}
                    </button>
                  ) : null}
                  {mission.phase !== 'draft' && mission.phase !== 'canceled' ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      disabled={busy}
                      onClick={() => void onReanalyze()}
                    >
                      <RotateCcw size={12} />
                      {t('重新分析', 'Re-analyze')}
                    </button>
                  ) : null}
                  {mission.phase !== 'completed' && mission.phase !== 'canceled' ? (
                    <button
                      type="button"
                      className="button button--danger button--sm"
                      disabled={busy}
                      onClick={() => void onCancelMission()}
                    >
                      {t('取消任务', 'Cancel task')}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </header>

            <div className="wr-drawer__body">
              {!mission ? (
                <div className="wr-card">
                  <span className="mono-label">{t('协调中枢', 'Coordinator')}</span>
                  <div style={{ fontSize: 13, lineHeight: 1.6 }}>
                    {t(
                      '还没有正在进行的任务。在底部输入框描述一个需求，协调中枢会自动分析参与仓库、排出方案，并在这里展示计划与步骤。',
                      'No active task. Describe a requirement in the command bar below and the coordinator will analyse repos, draft a plan, and show it here.',
                    )}
                  </div>
                </div>
              ) : null}
              {mission?.brief ? (
                <div className="wr-card">
                  <span className="mono-label">{t('需求说明', 'Brief')}</span>
                  <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>
                    {locale === 'zh' ? mission.brief : mission.briefEn || mission.brief}
                  </div>
                </div>
              ) : null}

              {snapshot?.plan ? (
                <div className="wr-card">
                  <div className="wr-card__head">
                    <span className="wr-card__title">
                      <Bot size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
                      {t('协作方案', 'Plan')} v{snapshot.plan.version}
                    </span>
                    <span className="pill pill--cyan">{plainPlanState(snapshot.plan.state, locale)}</span>
                  </div>
                  <div style={{ fontSize: 13 }}>{snapshot.plan.summary}</div>
                </div>
              ) : null}

              {(snapshot?.steps ?? []).length > 0 ? (
                <div className="wr-card">
                  <span className="wr-card__title">
                    {t('执行步骤', 'Steps')} ({snapshot!.steps.length})
                  </span>
                  <ul className="wr-event-list">
                    {snapshot!.steps.map((step) => (
                      <li key={step.id}>
                        <div className="wr-event-list__meta">
                          <span className="mono">{step.projectCode}</span>
                          <span className="pill">{plainState(step.state, locale)} · {step.progress}%</span>
                        </div>
                        <strong>{step.title}</strong>
                        <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                          {step.state === 'review' ? (
                            <>
                              <button
                                type="button"
                                className="text-button"
                                disabled={busy}
                                onClick={() => void onAcceptStep(step.id)}
                              >
                                {t('接受', 'Accept')}
                              </button>
                              <button
                                type="button"
                                className="text-button"
                                disabled={busy}
                                onClick={() =>
                                  setReworkOpenId((curr) => (curr === step.id ? null : step.id))
                                }
                              >
                                {t('打回返工', 'Rework')}
                              </button>
                            </>
                          ) : null}
                          {step.state === 'failed' || step.state === 'blocked' ? (
                            <button
                              type="button"
                              className="text-button"
                              disabled={busy}
                              onClick={() => void onRetryStep(step.id)}
                            >
                              {t('重试', 'Retry')}
                            </button>
                          ) : null}
                        </div>
                        {reworkOpenId === step.id ? (
                          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                            <input
                              className="input"
                              value={reworkDraft[step.id] ?? ''}
                              onChange={(e) =>
                                setReworkDraft((curr) => ({
                                  ...curr,
                                  [step.id]: e.target.value,
                                }))
                              }
                              placeholder={t('说明哪里需要修改…', 'What should be changed?')}
                            />
                            <button
                              type="button"
                              className="button button--primary button--sm"
                              disabled={busy}
                              onClick={() => {
                                const reason =
                                  (reworkDraft[step.id] ?? '').trim() ||
                                  '请按需求重新检查并修改'
                                void onReworkStep(step.id, reason)
                                setReworkOpenId(null)
                              }}
                            >
                              {t('确认返工', 'Send')}
                            </button>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {mission && !snapshot?.plan && (snapshot?.steps ?? []).length === 0 ? (
                <div className="wr-card">
                  <span className="mono-label">{t('协调中枢', 'Coordinator')}</span>
                  <div style={{ fontSize: 13, lineHeight: 1.6 }}>
                    {t(
                      '这个任务还没有生成单独的计划记录。各仓库的执行结果与沟通记录都已经在画布上，点击节点即可查看；也可以在下方直接追加需求。',
                      'This mission has no standalone plan record. Each repository’s results and messages are on the canvas — click a node to inspect them, or add a follow-up below.',
                    )}
                  </div>
                </div>
              ) : null}

              {(snapshot?.interfaces ?? []).length > 0 ? (
                <div className="wr-card">
                  <span className="wr-card__title">{t('接口契约', 'Interfaces')}</span>
                  <ul className="wr-event-list">
                    {snapshot!.interfaces.map((iface) => (
                      <li key={iface.id}>
                        <div className="wr-event-list__meta">
                          <strong className="mono">
                            {iface.fromProjectCode} ↔ {iface.toProjectCode}
                          </strong>
                          <span className="pill">{plainInterfaceState(iface.state, locale)}</span>
                        </div>
                        <span>{iface.topic}</span>
                        {iface.contractChecksum && iface.state !== 'frozen' ? (
                          <button
                            type="button"
                            className="text-button"
                            disabled={busy}
                            onClick={() => void onFreezeInterface(iface.id)}
                          >
                            <Snowflake size={12} />
                            {t('冻结契约', 'Freeze')}
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {(snapshot?.actionLog ?? []).length > 0 ? (
                <div className="wr-card">
                  <div className="wr-card__head">
                    <span className="wr-card__title">
                      {t('协调员动作记录', 'Coordinator action log')}
                    </span>
                    <span className="mono-label">{snapshot?.actionLog?.length}</span>
                  </div>
                  <ul className="wr-event-list">
                    {(snapshot?.actionLog ?? []).slice(0, 8).map((entry) => (
                      <li key={entry.id}>
                        <div className="wr-event-list__meta">
                          <span
                            className={`pill ${
                              entry.status === 'completed'
                                ? 'pill--ok'
                                : entry.status === 'failed'
                                  ? 'pill--danger'
                                  : 'pill--warn'
                            }`}
                          >
                            {entry.status === 'completed'
                              ? t('已完成', 'Done')
                              : entry.status === 'failed'
                                ? t('失败', 'Failed')
                                : t('已请求', 'Requested')}
                          </span>
                          <span className="mono">
                            {formatTimestamp(entry.createdAt, locale)}
                          </span>
                        </div>
                        <strong>{locale === 'zh' ? entry.label : entry.labelEn}</strong>
                        <span className="muted" style={{ fontSize: 11 }}>
                          {entry.reason}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {/* REPOSITORY CHAT MODE */}
        {mode === 'chat' ? (
          <>
            <header className="wr-drawer__header">
              <div className="wr-drawer__top">
                <div>
                  <span className="mono-label">{t('仓库会话', 'Repository chat')}</span>
                  <h2 className="wr-drawer__title">
                    {upperCode ? t(`和 ${upperCode} 对话`, `Chat with ${upperCode}`) : t('仓库对话', 'Repository chat')}
                  </h2>
                  <div className="wr-drawer__meta">
                    {thread ? <span className="pill">{thread.role}</span> : null}
                    {run ? <span className="pill">{plainState(run.state, locale)}</span> : null}
                    {thread ? <span className="mono">{thread.projectCode}</span> : null}
                  </div>
                </div>
                <button type="button" className="wr-icon-btn" onClick={onClose}>
                  <X size={16} />
                </button>
              </div>
            </header>
            <div className="wr-drawer__body">
              {!thread ? (
                <div className="wr-card">
                  <span className="muted">
                    {t('该仓库还没有会话线程。', 'This repository has no conversation thread yet.')}
                  </span>
                </div>
              ) : chatMessages.length === 0 ? (
                <div className="wr-card">
                  <span className="muted">
                    {t('还没有消息，直接问这个仓库吧。', 'No messages yet. Ask this repository anything.')}
                  </span>
                </div>
              ) : (
                <>
                  {chatMessages.length > visibleChatMessages.length ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      onClick={() => setMessageWindow((current) => current + 80)}
                    >
                      {t(`加载更早消息 (${chatMessages.length - visibleChatMessages.length})`, `Load earlier (${chatMessages.length - visibleChatMessages.length})`)}
                    </button>
                  ) : null}
                  <ul className="wr-event-list wr-message-timeline">
                    {visibleChatMessages.map((msg) => {
                    const open = expandedMessages.has(msg.id)
                    const long = msg.body.length > 220
                    return (
                      <li key={msg.id}>
                        <div className="wr-event-list__meta wr-msg-meta">
                          <span
                            className={`wr-msg-avatar ${
                              msg.authorType === 'system' ? 'is-system' : ''
                            }`}
                            aria-hidden="true"
                          >
                            {msg.authorType === 'system' ? (
                              <Bot size={12} />
                            ) : (
                              msg.authorName.slice(0, 2)
                            )}
                          </span>
                          <strong className="wr-msg-sender">
                            {msg.authorType === 'human'
                              ? t('你', 'You')
                              : msg.authorType === 'system'
                                ? t('协调中枢', 'Coordinator')
                                : msg.authorName}
                          </strong>
                          <span className="pill">{plainMessageType(msg.type, locale)}</span>
                        </div>
                        <span
                          className={`wr-msg-body ${open ? 'is-open' : ''}`}
                          title={open ? undefined : msg.body}
                        >
                          {msg.body}
                        </span>
                        {long ? (
                          <button
                            type="button"
                            className="text-button wr-msg-toggle"
                            onClick={() => toggleMessage(msg.id)}
                          >
                            {open
                              ? t('收起', 'Collapse')
                              : t(`展开全文 (${msg.body.length} 字)`, `Read full (${msg.body.length})`)}
                          </button>
                        ) : null}
                      </li>
                    )
                  })}
                  <span ref={streamEndRef} />
                  </ul>
                </>
              )}
            </div>
            <form className="wr-drawer__footer" onSubmit={handleRepoMessage}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  value={msgText}
                  onChange={(e) => setMsgText(e.target.value)}
                  placeholder={
                    upperCode
                      ? t(`单独问 ${upperCode}…`, `Ask ${upperCode}…`)
                      : t('给这个仓库发消息…', 'Message this repository…')
                  }
                  disabled={!thread}
                />
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={busy || !thread || !msgText.trim()}
                >
                  <Send size={13} />
                </button>
              </div>
              <p className="muted" style={{ fontSize: 10.5, margin: 0 }}>
                {t(
                  '只发送给这个仓库；如果它正在执行，等当前回合结束后再问。',
                  'Sent only to this repository; wait for the current turn to finish if it is busy.',
                )}
              </p>
            </form>
          </>
        ) : null}

        {/* MESSAGES STREAM MODE */}
        {mode === 'messages' ? (
          <>
            <header className="wr-drawer__header">
              <div className="wr-drawer__top">
                <div>
                  <span className="mono-label">{t('协作通信', 'Communication')}</span>
                  <h2 className="wr-drawer__title">{t('Agent 消息流', 'Agent message stream')}</h2>
                </div>
                <button type="button" className="wr-icon-btn" onClick={onClose}>
                  <X size={16} />
                </button>
              </div>
            </header>
            <div className="wr-drawer__body">
              {(snapshot?.messages ?? []).length === 0 ? (
                <div className="wr-card">
                  <span className="muted">{t('暂无消息。', 'No messages yet.')}</span>
                </div>
              ) : (
                <>
                  {(snapshot?.messages ?? []).length > streamMessages.length ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      onClick={() => setMessageWindow((current) => current + 80)}
                    >
                      {t(
                        `加载更早消息 (${(snapshot?.messages ?? []).length - streamMessages.length})`,
                        `Load earlier (${(snapshot?.messages ?? []).length - streamMessages.length})`,
                      )}
                    </button>
                  ) : null}
                  <ul className="wr-event-list wr-message-timeline">
                    {streamMessages.map((msg) => {
                    const open = expandedMessages.has(msg.id)
                    const long = msg.body.length > 220
                    return (
                      <li key={msg.id}>
                        <div className="wr-event-list__meta wr-msg-meta">
                          <span
                            className={`wr-msg-avatar ${
                              msg.authorType === 'system' ? 'is-system' : ''
                            }`}
                            aria-hidden="true"
                          >
                            {msg.authorType === 'system' ? (
                              <Bot size={12} />
                            ) : (
                              msg.authorName.slice(0, 2)
                            )}
                          </span>
                          <strong className="wr-msg-sender">
                            {msg.authorType === 'system'
                              ? t('协调中枢', 'Coordinator')
                              : msg.authorName}
                            {msg.toProjectCode ? ` → ${msg.toProjectCode}` : ''}
                          </strong>
                          <span className="pill">{plainMessageType(msg.type, locale)}</span>
                        </div>
                        <span
                          className={`wr-msg-body ${open ? 'is-open' : ''}`}
                          title={open ? undefined : msg.body}
                        >
                          {msg.body}
                        </span>
                        {long ? (
                          <button
                            type="button"
                            className="text-button wr-msg-toggle"
                            onClick={() => toggleMessage(msg.id)}
                          >
                            {open
                              ? t('收起', 'Collapse')
                              : t(`展开全文 (${msg.body.length} 字)`, `Read full (${msg.body.length})`)}
                          </button>
                        ) : null}
                      </li>
                    )
                  })}
                  <span ref={streamEndRef} />
                  </ul>
                </>
              )}
            </div>
            <form className="wr-drawer__footer" onSubmit={handleGlobalMessage}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  value={msgText}
                  onChange={(e) => setMsgText(e.target.value)}
                  placeholder={t('广播一条消息给全部 Agent…', 'Broadcast a message to all agents…')}
                />
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={busy || !msgText.trim()}
                >
                  <Send size={13} />
                </button>
              </div>
            </form>
          </>
        ) : null}

        {/* DECISIONS & APPROVALS MODE */}
        {mode === 'decisions' ? (
          <>
            <header className="wr-drawer__header">
              <div className="wr-drawer__top">
                <div>
                  <span className="mono-label">{t('人工介入', 'Human in the loop')}</span>
                  <h2 className="wr-drawer__title">{t('待裁决与审批', 'Decisions & approvals')}</h2>
                </div>
                <button type="button" className="wr-icon-btn" onClick={onClose}>
                  <X size={16} />
                </button>
              </div>
            </header>
            <div className="wr-drawer__body">
              {pendingApprovals.map((approval) => (
                <div className="wr-card" key={approval.id}>
                  <div className="wr-card__head">
                    <span className="wr-card__title">
                      <AlertTriangle size={14} style={{ color: 'var(--accent-amber)', marginRight: 6 }} />
                      {locale === 'zh' ? approval.title : approval.titleEn || approval.title}
                    </span>
                    <span className="pill pill--warn">{approval.projectCode}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    {locale === 'zh' ? approval.rationale : approval.rationaleEn || approval.rationale}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy}
                      onClick={() => void onDecideApproval(approval.id, 'approved')}
                    >
                      {t('批准', 'Approve')}
                    </button>
                    <button
                      type="button"
                      className="button button--danger button--sm"
                      disabled={busy}
                      onClick={() => void onDecideApproval(approval.id, 'rejected')}
                    >
                      {t('驳回', 'Reject')}
                    </button>
                  </div>
                </div>
              ))}

              {pendingEscalations.map((esc) => (
                <div className="wr-card" key={esc.id}>
                  <div className="wr-card__head">
                    <span className="wr-card__title">{esc.authorName}</span>
                    <span className="pill pill--warn">{t('升级请求', 'Escalation')}</span>
                  </div>
                  <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{esc.body}</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      value={escalationReply[esc.id] ?? ''}
                      onChange={(e) =>
                        setEscalationReply((curr) => ({ ...curr, [esc.id]: e.target.value }))
                      }
                      placeholder={t('输入答复或裁决意见…', 'Type your decision…')}
                    />
                    <button
                      type="button"
                      className="button button--primary button--sm"
                      disabled={busy || !(escalationReply[esc.id] ?? '').trim()}
                      onClick={() => {
                        const reply = (escalationReply[esc.id] ?? '').trim()
                        if (!reply) return
                        void onDecideEscalation(esc.id, 'answer', reply)
                      }}
                    >
                      {t('回复', 'Reply')}
                    </button>
                  </div>
                </div>
              ))}

              {openDecisions.map((decision) => (
                <div className="wr-card" key={decision.id}>
                  <div className="wr-card__head">
                    <span className="wr-card__title">{decision.decision}</span>
                    <span className="pill">{plainDecisionCategory(decision.category, locale)}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12.5 }}>{decision.reason}</div>
                  <button
                    type="button"
                    className="button button--secondary button--sm"
                    disabled={busy}
                    onClick={() => void onResolveDecision(decision.id)}
                  >
                    {t('标记已处理', 'Resolve')}
                  </button>
                </div>
              ))}

              {pendingApprovals.length === 0 &&
              pendingEscalations.length === 0 &&
              openDecisions.length === 0 ? (
                <div className="wr-card">
                  <span className="muted">{t('当前没有待处理事项。', 'All clear — no pending decisions.')}</span>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </aside>
    </>
  )
}
