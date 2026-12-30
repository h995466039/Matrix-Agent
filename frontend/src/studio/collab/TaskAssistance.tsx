import { BrainCircuit, ChevronDown, CircleAlert, Loader2, RefreshCw, Send, ShieldCheck } from 'lucide-react'
import type {
  AgentProfile, Assignment, ExecutionAlert, TaskReview,
} from '../../../../backend/src/types/collab-assistance'
import { formatDuration } from '../conversation/helpers'
import { formatRelativeTime } from '../types'
import { systemOneReasons } from '../system-one'
import { useAssistance } from './AssistanceProvider'
import {
  runCanOperate, taskAssistance, type CollabDispatch, type CollabRun, type CollabTask, type DispatchSuggestion,
} from './collabModel'

const findings = {
  supported: '报告有依据', indirect: '证据不充分', missing: '缺少交付证据', conflict: '结果冲突', unknown: '尚待核实',
}
const checks = { coverage: '需求覆盖', evidence: '验证证据', consistency: '结果一致性' }

export function AssistanceStatus({ onOpenWorkers }: { onOpenWorkers: () => void }) {
  const { data, failed, refresh } = useAssistance()
  if (failed) return (
    <button type="button" className="cf-link-btn" onClick={refresh}>
      <RefreshCw size={12} aria-hidden="true" />System One 加载失败，重试
    </button>
  )
  if (!data || data.mode === 'off') return null
  return (
    <>
      <span className="cf-so-status">
        <BrainCircuit size={14} aria-hidden="true" />
        System One{data.profile && ` · ${data.profile}`}{data.mode === 'observe' && ' · 仅观察'}
      </span>
      {data.mode === 'assist' && data.alerts.length > 0 && (
        <button type="button" className="cf-link-btn cf-so-warning" onClick={onOpenWorkers}>
          <CircleAlert size={13} aria-hidden="true" />{data.alerts.length} 条执行提醒
        </button>
      )}
    </>
  )
}

export function AgentTraits({ agent }: { agent: AgentProfile }) {
  return (
    <div className="cf-so-traits">
      <span>{[agent.projectCode, ...agent.skills].filter(Boolean).join(' · ')}</span>
      <span className="cf-muted">
        {agent.available ? '可接单' : '暂不可接单'} · 活动 {agent.activeDispatches} · 已结算 {agent.settled} · 失败 {agent.failed}
      </span>
    </div>
  )
}

export function AlertText({ alert }: { alert: ExecutionAlert }) {
  const label = alert.kind === 'stalled' ? '执行停滞' : alert.kind === 'timeout' ? '派发超时' : `连续失败 ${alert.count} 次`
  return (
    <span className="cf-so-warning">
      <CircleAlert size={13} aria-hidden="true" />
      <span>{label}{alert.kind === 'stalled' && ` · 上次进展 ${formatRelativeTime(alert.lastActivityAt)}`}</span>
    </span>
  )
}

function AssessmentMeta({ result }: { result: Assignment | TaskReview }) {
  const reason = result.reason && (systemOneReasons[result.reason] ?? result.reason)
  const detail = [result.model, result.elapsedMs != null && formatDuration(result.elapsedMs), reason]
  return <span className="cf-muted">{detail.filter(Boolean).join(' · ')}</span>
}

function Reassess({ taskId, action }: { taskId: string; action: 'match' | 'review' }) {
  const { request, busy } = useAssistance()
  const label = action === 'match' ? '重新匹配' : '重新复核'
  return (
    <button type="button" className="cf-link-btn" title={label} aria-label={label} disabled={busy.has(taskId)}
      onClick={() => request(taskId, action)}>
      <RefreshCw size={12} aria-hidden="true" />{label}
    </button>
  )
}

function MatchDetails({ assignment }: { assignment: Assignment }) {
  return (
    <div className="cf-so-body">
      <AssessmentMeta result={assignment} />
      {assignment.probability != null && assignment.status === 'completed' && (
        <span>模型选择概率 {Number((assignment.probability * 100).toFixed(2))}%</span>
      )}
      {assignment.candidates.map((candidate) => (
        <div key={candidate.sessionId} className="cf-so-candidate" data-selected={candidate.sessionId === assignment.sessionId}>
          <b>{candidate.title || candidate.agentId}</b>
          {candidate.model && <span className="cf-muted">{candidate.model}</span>}
          <span className="cf-so-score">规则匹配 {candidate.score} / 100</span>
          <AgentTraits agent={candidate} />
          {candidate.reasons.length > 0 && <span>{candidate.reasons.join(' · ')}</span>}
        </div>
      ))}
    </div>
  )
}

function Pending({ label }: { label: string }) {
  return (
    <span className="cf-so-status" role="status">
      <Loader2 size={13} className="page-spin" aria-hidden="true" />{label}
    </span>
  )
}

export function ReviewResult({ review, canRepeat }: { review: TaskReview; canRepeat: boolean }) {
  const { busy } = useAssistance()
  if (review.status === 'pending' || busy.get(review.taskId) === 'review') return <Pending label="正在复核结果…" />
  const supported = review.finding === 'supported'
  const incomplete = review.finding === 'missing' && review.checks.some(({ kind, passed }) => kind === 'coverage' && passed === false)
  const finding = incomplete ? '需求覆盖不全' : findings[review.finding]
  return (
    <details className="cf-so-result" data-tone={supported ? 'ok' : 'warn'}>
      <summary>
        <ShieldCheck size={14} aria-hidden="true" />
        <span>复核 · {review.status === 'unknown' ? '已中断' : finding}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </summary>
      <div className="cf-so-body">
        {review.status === 'fallback' && <span>模型复核未完成</span>}
        <AssessmentMeta result={review} />
        {review.checks.map(({ kind, passed, source }) => (
          <span key={kind} className="cf-so-check">
            {checks[kind]}<b>{source === 'report' ? '有记录' : passed == null ? '待确认' : passed ? '通过' : '待补充'}</b>
          </span>
        ))}
        {canRepeat && <Reassess taskId={review.taskId} action="review" />}
      </div>
    </details>
  )
}

interface TaskAssistanceProps {
  run: CollabRun
  task: CollabTask
  activeDispatch: CollabDispatch | null
  latestDispatch: CollabDispatch | null
  hasResult: boolean
  onSuggest: (suggestion: DispatchSuggestion) => void
}

function MatchResult({ task, info, onSuggest }: {
  task: CollabTask
  info: NonNullable<ReturnType<typeof taskAssistance>>
  onSuggest: (suggestion: DispatchSuggestion) => void
}) {
  const { request, busy } = useAssistance()
  const { assignment, candidate, suggestion, hasCandidates } = info
  if (!hasCandidates) {
    return <span className="cf-muted">{task.assigneeSessionId ? '负责人暂不可接单' : '暂无可接单的 Agent'}</span>
  }
  if (assignment?.status === 'pending' || busy.get(task.id) === 'match') return <Pending label="正在匹配 Agent…" />
  if (!assignment) {
    return (
      <button type="button" className="cf-link-btn" disabled={busy.has(task.id)} onClick={() => request(task.id, 'match')}>
        <BrainCircuit size={13} aria-hidden="true" />建议分工
      </button>
    )
  }
  let label = assignment.status === 'unknown' ? '匹配已中断' : '暂无合适人选'
  if (candidate && suggestion) {
    const source = assignment.status === 'fallback' ? '规则推荐' : '建议'
    label = `${source} · ${candidate.title || candidate.agentId}`
  }
  return (
    <>
      <details className="cf-so-result" data-tone={suggestion ? 'ok' : 'warn'}>
        <summary>
          <BrainCircuit size={14} aria-hidden="true" />
          <span>{label}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </summary>
        <MatchDetails assignment={assignment} />
      </details>
      <div className="cf-row-wrap cf-so-actions">
        {suggestion && (
          <button type="button" className="cf-link-btn" onClick={() => onSuggest(suggestion)}>
            <Send size={12} aria-hidden="true" />按建议派发
          </button>
        )}
        <Reassess taskId={task.id} action="match" />
      </div>
    </>
  )
}

export default function TaskAssistance({ run, task, activeDispatch, latestDispatch, hasResult, onSuggest }: TaskAssistanceProps) {
  const { data, request, busy } = useAssistance()
  const info = taskAssistance(task, data, activeDispatch)
  if (!info) return null
  const { review, alerts, matchable } = info
  const canOperate = runCanOperate(run.state) && run.state !== 'paused'
  const canMatch = canOperate && matchable
  const canReview = canOperate && (
    latestDispatch ? ['settled', 'failed'].includes(latestDispatch.state)
      : task.state === 'done' || task.state === 'review' || hasResult || Boolean(review)
  )
  if (!canMatch && !canReview && !review && !alerts.length) return null
  return (
    <div className="cf-so-task">
      {alerts.map((alert) => <AlertText key={alert.kind + alert.dispatchId} alert={alert} />)}
      {canMatch && <MatchResult task={task} info={info} onSuggest={onSuggest} />}
      {review ? <ReviewResult review={review} canRepeat={canReview} /> : canReview && (
        <button type="button" className="cf-link-btn" disabled={busy.has(task.id)} onClick={() => request(task.id, 'review')}>
          <ShieldCheck size={13} aria-hidden="true" />复核结果
        </button>
      )}
    </div>
  )
}
