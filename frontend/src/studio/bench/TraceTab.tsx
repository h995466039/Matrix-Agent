import { useLayoutEffect, useRef, useState } from 'react'
import {
  Activity,
  Clock,
  FileText,
  FlaskConical,
  GitCompare,
  Info,
  LoaderCircle,
  MessagesSquare,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react'
import {
  getAttemptRecords,
  p1ErrorMessage,
  type P1AttemptRecord,
  type P1AttemptRecords,
} from '../../features/studio/p1/p1Api'
import {
  attemptDisplayName,
  attemptDuration,
  attemptOutcomeLabel,
  focusedAttempt,
  formatClock,
  formatDateTime,
  formatDurationMs,
  itemAttemptId,
  itemKindLabel,
  projectCodeForAttempt,
  shortId,
  sortedAttempts,
  sortedSteps,
  stepStateLabel,
} from '../views/viewUtils'
import type { BenchPaneProps } from './DetailsTab'
import { useAttemptFocus } from './benchFocus'

function outcomeTag(outcome: string | null | undefined): string {
  switch (outcome) {
    case 'pending':
      return 'info'
    case 'completed':
    case 'passed':
      return 'ok'
    case 'failed':
      return 'error'
    case 'canceled':
      return 'idle'
    default:
      return 'idle'
  }
}

function stepTag(state: string | null | undefined): string {
  switch (state) {
    case 'completed':
    case 'passed':
    case 'accepted':
    case 'done':
      return 'ok'
    case 'running':
    case 'executing':
    case 'in_progress':
      return 'info'
    case 'failed':
      return 'error'
    case 'blocked':
      return 'warn'
    default:
      return 'idle'
  }
}

function RecordKindIcon({ kind }: { kind: P1AttemptRecord['kind'] }) {
  if (kind === 'check') return <FlaskConical size={13} />
  if (kind === 'tool') return <Terminal size={13} />
  return <FileText size={13} />
}

function ActivityKindIcon({ kind }: { kind: string }) {
  switch (kind) {
    case 'change':
      return <GitCompare size={13} />
    case 'test':
      return <FlaskConical size={13} />
    case 'message':
    case 'collaboration':
      return <MessagesSquare size={13} />
    case 'delivery':
      return <ShieldCheck size={13} />
    case 'recovery':
      return <Wrench size={13} />
    case 'plan':
      return <FileText size={13} />
    case 'system':
      return <Info size={13} />
    default:
      return <Activity size={13} />
  }
}

export default function TraceTab({ projection, conversationId }: BenchPaneProps) {
  const attempts = sortedAttempts(projection?.attempts)
  const [focus, setFocus] = useAttemptFocus('trace', conversationId)
  const [records, setRecords] = useState<P1AttemptRecord[]>([])
  const [nextAfter, setNextAfter] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [complete, setComplete] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const seqRef = useRef(0)

  const selectedAttempt = focusedAttempt(attempts, focus, (attempt) => attempt.outcome === 'pending')
  const activeAttemptId = selectedAttempt?.id ?? null
  const activeProjectId = selectedAttempt?.projectId ?? null
  const activeRunId = selectedAttempt?.runId ?? null
  const checkPage = (result: P1AttemptRecords) => {
    if (result.attemptId !== activeAttemptId || result.projectId !== activeProjectId || result.runId !== activeRunId) {
      throw new Error('返回的记录与当前选择的项目或运行实例不一致，请重新加载。')
    }
  }

  useLayoutEffect(() => {
    const seq = ++seqRef.current
    setRecords([])
    setNextAfter(0)
    setHasMore(false)
    setLoadingMore(false)
    setComplete(false)
    setError(null)
    if (!conversationId || !selectedAttempt) {
      setLoading(false)
      return
    }
    setLoading(true)
    getAttemptRecords(conversationId, selectedAttempt.id, { limit: 100 })
      .then((result) => {
        if (seq !== seqRef.current) return
        checkPage(result)
        setRecords(result.records)
        setNextAfter(result.nextAfter)
        setHasMore(result.hasMore)
        setComplete(result.complete)
      })
      .catch((caught) => {
        if (seq === seqRef.current) setError(p1ErrorMessage(caught, 'zh'))
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false)
      })
  }, [conversationId, activeProjectId, activeRunId, activeAttemptId, reloadKey])

  const loadMore = () => {
    if (!conversationId || !selectedAttempt || !hasMore || loadingMore) return
    const seq = seqRef.current
    setError(null)
    setLoadingMore(true)
    getAttemptRecords(conversationId, selectedAttempt.id, { after: nextAfter, limit: 100 })
      .then((result) => {
        if (seq !== seqRef.current) return
        checkPage(result)
        setRecords((previous) => [...previous, ...result.records])
        setNextAfter(result.nextAfter)
        setHasMore(result.hasMore)
        setComplete(result.complete)
      })
      .catch((caught) => {
        if (seq === seqRef.current) setError(p1ErrorMessage(caught, 'zh'))
      })
      .finally(() => {
        if (seq === seqRef.current) setLoadingMore(false)
      })
  }

  if (!projection || !conversationId) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <Activity size={20} />
          </span>
          <strong>尚无执行轨迹</strong>
          <p>选择一个会话后，可以在这里查看各执行尝试的步骤时间线、工具调用与检查记录。</p>
        </div>
      </div>
    )
  }

  const toolbar = (
    <div className="bench-toolbar">
      {attempts.length > 0 ? (
        <label className="bench-select">
          <span>尝试</span>
          <select
            value={activeAttemptId ?? ''}
            onChange={(event) => setFocus({ conversationId, attemptId: event.target.value })}
          >
            {!selectedAttempt ? <option value="" disabled>请选择执行记录</option> : null}
            {attempts.map((attempt) => (
              <option key={attempt.id} value={attempt.id}>
                {attemptDisplayName(attempt, projection)} · {attemptOutcomeLabel(attempt.outcome)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <span className="bench-muted">尚无执行尝试</span>
      )}
      <button
        type="button"
        className="bench-icon-btn"
        onClick={() => setReloadKey((key) => key + 1)}
        title="刷新执行记录"
        aria-label="刷新执行记录"
      >
        <RefreshCw size={14} />
      </button>
    </div>
  )

  if (!selectedAttempt && (focus?.projectId || focus?.attemptId)) {
    return (
      <div className="bench-pane bench-trace">
        {toolbar}
        <div className="bench-empty" role="status">该项目的执行记录不可用，请重新选择。</div>
      </div>
    )
  }

  const planSteps = sortedSteps(projection.plan)
  const displaySteps = selectedAttempt
    ? planSteps.filter(
        (step) => step.projectId === selectedAttempt.projectId || step.attemptId === selectedAttempt.id,
      )
    : planSteps
  const projectCode = selectedAttempt
    ? projectCodeForAttempt(selectedAttempt, projection.members)
    : null

  const allItems = [...(projection.items ?? [])]
    .filter((item) => (item.body ?? '').trim().length > 0)
    .toReversed()
  const fallbackItems = (
    selectedAttempt
      ? allItems.filter((item) => itemAttemptId(item) === selectedAttempt.id)
      : allItems.filter((item) =>
          ['activity', 'change', 'test', 'message', 'collaboration', 'system', 'recovery'].includes(
            item.kind,
          ),
        )
  ).slice(0, 30)

  return (
    <div className="bench-pane bench-trace">
      {toolbar}
      {selectedAttempt ? (
        <div className="bench-trace-summary">
          <div className="bench-row bench-wrap">
            <span className="bench-code-chip">{projectCode}</span>
            <strong className="bench-mono">#{selectedAttempt.attemptNo}</strong>
            <span className={`bench-tag bench-tag--${outcomeTag(selectedAttempt.outcome)}`}>
              {attemptOutcomeLabel(selectedAttempt.outcome)}
            </span>
            <span className="bench-muted">
              {selectedAttempt.harness || 'agent'} · {shortId(selectedAttempt.id, 14)}
            </span>
          </div>
          <small className="bench-muted">
            运行 {shortId(selectedAttempt.runId, 14)} · {formatDateTime(selectedAttempt.startedAt) || '—'}
            {selectedAttempt.endedAt ? ` → ${formatDateTime(selectedAttempt.endedAt)}` : ' → 进行中'}
            {attemptDuration(selectedAttempt) ? ` · ${attemptDuration(selectedAttempt)}` : ''}
          </small>
        </div>
      ) : null}

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <Clock size={14} />
            步骤时间线
          </h3>
          <span className="bench-muted">{displaySteps.length} 步</span>
        </header>
        {displaySteps.length === 0 ? (
          <p className="bench-muted bench-note">方案尚无步骤时间线。</p>
        ) : (
          <ol className="bench-timeline">
            {displaySteps.map((step, index) => {
              const linked = step.attemptId
                ? (projection.attempts ?? []).find((entry) => entry.id === step.attemptId) ?? null
                : null
              const duration = linked ? attemptDuration(linked) : ''
              return (
                <li
                  key={step.id}
                  className={`bench-timeline-row bench-timeline-row--${step.state || 'pending'}`}
                >
                  <span className="bench-timeline-dot">{(step.orderIndex ?? index) + 1}</span>
                  <div className="bench-stack">
                    <strong>{step.title || step.id}</strong>
                    <small className="bench-muted">
                      {step.projectCode || shortId(step.projectId, 6)}
                      {linked
                        ? ` · 尝试 #${linked.attemptNo} · ${formatDateTime(linked.startedAt) || '—'}${
                            linked.endedAt ? ` → ${formatDateTime(linked.endedAt)}` : ''
                          }${duration ? ` · ${duration}` : ''}`
                        : step.attemptId
                          ? ` · 尝试 ${shortId(step.attemptId, 10)}`
                          : ' · 尚未执行'}
                    </small>
                  </div>
                  <span className={`bench-tag bench-tag--${stepTag(step.state)}`}>
                    {stepStateLabel(step.state)}
                  </span>
                </li>
              )
            })}
          </ol>
        )}
      </section>

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <Activity size={14} />
            执行记录
          </h3>
          <span className="bench-muted">
            {records.length > 0 ? `${records.length} 条${complete ? ' · 完整' : ' · 未完成'}` : ''}
          </span>
        </header>
        {error ? (
          <div className="bench-error">
            <span>{error}</span>
            <button
              type="button"
              className="bench-btn bench-btn--sm"
              onClick={hasMore ? loadMore : () => setReloadKey((key) => key + 1)}
            >
              重试
            </button>
          </div>
        ) : null}
        {loading ? (
          <div className="bench-loading">
            <LoaderCircle size={15} className="bench-spin" />
            正在读取执行记录…
          </div>
        ) : null}
        {!loading && !error && records.length === 0 ? (
          <p className="bench-muted bench-note">
            {selectedAttempt ? '该尝试尚未产生执行记录。' : '尚无执行尝试，以下展示投影中的活动记录。'}
          </p>
        ) : null}
        {records.length > 0 ? (
          <div className="bench-records">
            {records.map((record, index) => (
              <article
                key={`${record.seq}-${index}`}
                className={`bench-record bench-record--${record.kind}${
                  record.stream === 'stderr' ? ' is-stderr' : ''
                }`}
              >
                <header className="bench-record-head">
                  <span className="bench-record-seq">#{record.seq}</span>
                  <span className="bench-record-kind">
                    <RecordKindIcon kind={record.kind} />
                    {record.kind}
                  </span>
                  {record.tool ? <code className="bench-record-tool">{record.tool}</code> : null}
                  <time>{formatClock(record.at)}</time>
                </header>
                {record.command ? <div className="bench-record-cmd">{record.command}</div> : null}
                {record.text ? <pre>{record.text}</pre> : null}
                {record.exitCode != null || record.durationMs != null || record.stream ? (
                  <footer className="bench-record-foot">
                    {record.stream ? <span>{record.stream}</span> : null}
                    {record.exitCode != null ? (
                      <span className={record.exitCode === 0 ? 'bench-ok' : 'bench-warn'}>
                        exit {record.exitCode}
                      </span>
                    ) : null}
                    {record.durationMs != null ? (
                      <span>{formatDurationMs(record.durationMs)}</span>
                    ) : null}
                  </footer>
                ) : null}
              </article>
            ))}
            {hasMore ? (
              <div className="bench-more">
                <button
                  type="button"
                  className="bench-btn bench-btn--sm"
                  onClick={loadMore}
                  disabled={loadingMore}
                >
                  {loadingMore ? <LoaderCircle size={13} className="bench-spin" /> : null}
                  加载更多记录…
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {!loading && records.length === 0 && fallbackItems.length > 0 ? (
        <section className="bench-section">
          <header className="bench-section-head">
            <h3>
              <FileText size={14} />
              {selectedAttempt ? '本次执行的活动' : '会话活动'}
            </h3>
            <span className="bench-muted">{fallbackItems.length} 条</span>
          </header>
          <ul className="bench-activity-list">
            {fallbackItems.map((item) => (
              <li key={item.id ?? `seq-${item.seq}`}>
                <span className="bench-activity-icon">
                  <ActivityKindIcon kind={item.kind} />
                </span>
                <div className="bench-stack">
                  <small className="bench-muted">
                    #{item.seq} · {itemKindLabel(item.kind)} · {formatDateTime(item.createdAt)}
                  </small>
                  <p>{item.body}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
