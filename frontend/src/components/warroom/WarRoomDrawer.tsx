import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowDown,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  CircleCheck,
  Clock3,
  Crosshair,
  FileDiff,
  FileBox,
  GitBranch,
  GitFork,
  ListChecks,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Pause,
  Play,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  Square,
  Terminal,
  UserRound,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  apiErrorMessage,
  getEarlierMessages,
  getRun,
  getRunDiff,
  getRunLogs,
  requestAdversarialReview,
  subscribeToEvents,
} from '../../api'
import type { RunDiffPayload } from '../../api'
import { useFocusTrap } from '../../hooks'
import type { RequestTarget } from '../../state/stationRoute'
import { useTabState } from '../../state/useTabState'
import { matchesRun, pendingDecisions, type RunTarget } from '../../state/workspace'
import { headline, messageContext, messageMediation, messageStyle } from './conversation'
import { pickLatestRun } from './orbitLayout'
import { useLocale } from '../../LocaleContext'
import type {
  Approval,
  CockpitRequest,
  CollaborationSnapshot,
  Mission,
  MissionDecision,
  MissionMessage,
  Project,
  Run,
} from '../../types'
import {
  formatElapsed,
  formatEngineOutputLine,
  formatTimestamp,
  getCrossReviewLabel,
  getRiskLabel,
} from '../../utils'
import { UnifiedDiff } from '../ArtifactPreview'
import { RunArtifacts } from './RunArtifacts'
import { RunFinalizationBadge, RunFinalizationNotice } from './RunFinalizationStatus'
import { finalizationIncomplete } from './finalizationModel'
import { HarnessTag } from '../HarnessTag'
import {
  plainDecisionCategory,
  plainEventKind,
  plainInterfaceState,
  plainMessageType,
  plainPlanState,
  plainState,
  plainTurn,
  messageTopic,
  reviewInfo,
  runSummary,
} from './plainLanguage'
import '../../styles/inspector.css'

export type DrawerMode = 'node' | 'coordinator' | 'messages' | 'chat' | 'decisions' | null

interface WarRoomDrawerProps {
  mode: DrawerMode
  nodeCode: string | null
  inspectRun?: RunTarget
  currentRun?: RunTarget & Pick<Run, 'state'>
  onChangeRun: (run: RunTarget | undefined) => void
  mission?: Mission
  snapshot: CollaborationSnapshot | null
  projects: Project[]
  runs: Run[]
  pendingApprovals: Approval[]
  inbox: MissionMessage[]
  missions: Mission[]
  globalInbox: boolean
  globalRequests?: CockpitRequest[]
  requestTarget?: RequestTarget
  onFocusRequest: (item?: RequestTarget) => void
  onDelivery: (missionId: string) => void
  onRefreshRequests: () => void
  lockActionsDisabled: boolean
  onOpenMission: (missionId: string) => void
  busy: boolean
  onClose: () => void
  onOpenRepoChat: (code: string) => void
  onGuideRun: (runId: string, message: string) => Promise<void>
  onSendMessage: (toThreadId: string | undefined, body: string) => Promise<void>
  onAskRepo: (threadId: string, body: string) => Promise<void>
  onTogglePause: (runId: string, state: Run['state']) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onRetryRun: (runId: string) => Promise<void>
  onRetryRunFinalization: (runId: string) => Promise<void>
  onAcceptEvidence: (runId: string) => Promise<void>
  onApprovePlan: () => Promise<void>
  onStartAnalysis: () => Promise<void>
  onStartImplementation: () => Promise<void>
  onCancelMission: () => Promise<void>
  onAcceptStep: (stepId: string) => Promise<void>
  onReworkStep: (stepId: string, reason: string) => Promise<void>
  onRetryStep: (stepId: string) => Promise<void>
  onSkipStep: (stepId: string) => Promise<void>
  onReanalyze: () => Promise<void>
  onFreezeInterface: (interfaceId: string) => Promise<void>
  onResolveDecision: (missionId: string, decisionId: string) => Promise<void>
  onDecideApproval: (approvalId: string, decision: 'approved' | 'rejected') => Promise<void>
  onDecideEscalation: (messageId: string, decision: 'answer' | 'approve' | 'reject', body: string) => Promise<void>
}

function EmptyState({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <div className="ins-empty" role="status">
      <Icon size={24} aria-hidden="true" />
      <p>{children}</p>
    </div>
  )
}

function Timestamp({ value }: { value: string }) {
  const { locale } = useLocale()
  return <time dateTime={value}>{formatTimestamp(value, locale)}</time>
}

// Drafts survive dismissal, but must never travel from a private chat to a broadcast.
function useDrafts() {
  const [values, setValues] = useTabState<Record<string, { value: string; mission?: string }>>('drawer:drafts', {})
  return (key: string, mission?: string) => {
    const saved = values[key]
    return {
      value: !mission || saved?.mission === mission ? saved?.value ?? '' : '',
      update: (value: string) => setValues(previous => ({ ...previous, [key]: { value, mission } })),
      clear: () => setValues(previous => {
        if (previous[key]?.value !== saved?.value || previous[key]?.mission !== saved?.mission) return previous
        const next = { ...previous }
        delete next[key]
        return next
      }),
    }
  }
}

type DraftFor = ReturnType<typeof useDrafts>

function Composer({
  draft, placeholder, label, busy, send, hint, inline = false, fallback,
}: {
  draft: ReturnType<DraftFor>
  placeholder: string
  label: string
  busy: boolean
  send?: (text: string) => Promise<void>
  hint?: string
  inline?: boolean
  fallback?: string
}) {
  const { locale } = useLocale()
  const hintId = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const text = draft.value.trim() || fallback
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || sending || !send || !text) return
    field.current?.focus({ preventScroll: true })
    setSending(true)
    setError('')
    try {
      await send(text)
      draft.clear()
    } catch (cause) {
      setError(apiErrorMessage(cause, locale))
    } finally {
      setSending(false)
    }
  }

  return (
    <form className={inline ? 'ins-inline' : 'wr-drawer__footer'} onSubmit={submit}>
      <div className="ins-compose">
        <textarea
          ref={field}
          rows={1}
          value={draft.value}
          onChange={(event) => draft.update(event.target.value)}
          aria-label={placeholder}
          aria-describedby={hint ? hintId : undefined}
          placeholder={placeholder}
          disabled={!send}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
            if (window.matchMedia('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }}
        />
        <button
          type="submit"
          className="ins-btn ins-primary"
          aria-label={label}
          title={label}
          disabled={!text || !send || busy || sending}
        >
          {sending ? <Loader2 size={16} className="spin" /> : <Send size={16} />}
          {inline && label}
        </button>
      </div>
      {hint && <p id={hintId} className="ins-subtle">{hint}</p>}
      {error && <p role="alert" className="ins-danger">{error}</p>}
    </form>
  )
}

const MESSAGE_PAGE = 80

const MessageRow = memo(function MessageRow({ message, searching }: {
  message: MissionMessage
  searching: boolean
}) {
  const { locale, t } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const { authorType, authorName, toProjectCode, body, createdAt } = message
  const Icon = authorType === 'human' ? UserRound : authorType === 'system' ? GitFork : Bot
  const author = messageContext(message).origin === 'proposal' ? t('分析报告转发', 'Forwarded proposal') : authorType === 'system' ? t('协调中枢', 'Coordinator')
    : authorType === 'human' ? t('你', 'You') : authorName
  const preview = body.slice(0, 240).split('\n', 6).join('\n')
  const long = preview.length < body.length
  const style = messageStyle(message)
  const mediation = messageMediation(message)

  return (
    <li className="ins-message">
      <Icon size={17} className="ins-author" data-author={authorType} aria-hidden="true" />
      <div>
        <div className="ins-meta">
          <strong title={authorName}>{author}</strong>
          {toProjectCode && <><ArrowRight size={13} /><strong>{toProjectCode}</strong></>}
          <span>{headline(message, locale)}</span>
          <Timestamp value={createdAt} />
        </div>
        {mediation && <span className="ins-note" title={t('协作核心改写为白话，原文保留。', 'Restated by the collaboration core; the original is kept.')}>{t('已改写', 'Restated')}</span>}
        {!mediation && style?.removedCode && <span className="ins-warn" title={t('代码、堆栈和日志已被删除；语义未改写。', 'Code, stack traces and logs were removed; wording is unchanged.')}>{t('已删代码', 'Code stripped')}</span>}
        {!mediation && !!style?.jargon?.length && <span className="ins-warn" title={style.jargon.join(', ')}>{t('仍有技术词', 'Technical wording')}</span>}
        {message.topic && message.topic !== body && <strong className="ins-topic">{messageTopic(message.topic, locale)}</strong>}
        <p className="ins-copy">{long && !expanded && !searching ? `${preview.trimEnd()}…` : body}</p>
        {long && !searching && (
          <button
            className="ins-link"
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t('收起', 'Collapse') : t(`展开全文 (${body.length} 字)`, `Read full (${body.length})`)}
            <ChevronDown size={14} />
          </button>
        )}
      </div>
    </li>
  )
})

interface MessageArchive {
  earlier: boolean
  loading: boolean
  error: string
  load: () => Promise<void>
}

// Keep extra pages only while reading a conversation. Merge by message ID so
// new arrivals on the live page neither duplicate nor displace older results.
function useMessageArchive(snapshot: CollaborationSnapshot | null, reading: boolean) {
  const { locale } = useLocale()
  const [history, setHistory] = useState<MissionMessage[]>([])
  const [complete, setComplete] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const missionId = snapshot?.mission.id
  const page = snapshot?.messages
  useEffect(() => {
    setHistory([])
    setError('')
    setComplete(false)
    setLoading(false)
    return () => { generation.current++ }
  }, [missionId, reading])
  useEffect(() => {
    if (!reading || !page?.length || !snapshot?.hasEarlierMessages) return
    setHistory(previous => {
      const combined = new Map(previous.map(m => [m.id, m]))
      for (const item of page) combined.set(item.id, item)
      return [...combined.values()]
    })
  }, [reading, page, snapshot?.hasEarlierMessages])
  const messages = history.length && history[0].missionId === missionId ? history : page ?? []
  const earlier = !!snapshot?.hasEarlierMessages && !complete
  const load = async () => {
    if (!missionId || !messages.length || loading || !earlier) return
    const current = generation.current
    setLoading(true)
    setError('')
    try {
      const { items } = await getEarlierMessages(missionId, messages[0].seq, MESSAGE_PAGE + 1)
      if (generation.current !== current) return
      setHistory(previous => [...items.slice(-MESSAGE_PAGE), ...previous])
      setComplete(items.length <= MESSAGE_PAGE)
    } catch (cause) {
      if (generation.current === current) setError(apiErrorMessage(cause, locale))
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }
  return { messages, earlier, loading, error, load }
}

function MessageHistory({ messages, empty, archive }: { messages: MissionMessage[]; empty: string; archive: MessageArchive }) {
  const { locale, t } = useLocale()
  const [query, setQuery] = useState('')
  const [following, setFollowing] = useState(true)
  const [firstId, setFirstId] = useState<string>()
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const previousHeight = useRef(0)
  const term = query.trim().toLocaleLowerCase()
  const matches = term ? messages.filter((msg) => [
    msg.authorName, msg.toProjectCode, msg.topic, msg.body, plainMessageType(msg.type, locale),
    msg.authorType === 'system' && t('协调中枢', 'Coordinator'),
    msg.authorType === 'human' && t('你', 'You'),
  ].some((field) => field && field.toLocaleLowerCase().includes(term))) : messages
  const found = firstId ? matches.findIndex((message) => message.id === firstId) : -1
  const start = found >= 0 ? found : Math.max(0, matches.length - MESSAGE_PAGE)
  const latest = matches[matches.length - 1]?.id

  // Restore the first visible row after prepending. Incoming messages only scroll
  // the drawer while the reader is already at the end of the conversation.
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (previousHeight.current) {
      el.scrollTop += el.scrollHeight - previousHeight.current
      previousHeight.current = 0
    } else if (following) {
      el.scrollTop = el.scrollHeight
    }
  }, [term, latest, firstId, following])

  function changeQuery(value: string) {
    setQuery(value)
    setFirstId(undefined)
    setFollowing(true)
  }

  return (
    <>
      {(messages.length > 0 || query) && (
        <div className="ins-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={search}
            type="search"
            aria-label={t('搜索消息', 'Search messages')}
            placeholder={t('搜索消息或发送人', 'Search messages or senders')}
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
          />
          {query && (
            <>
              <span role="status">{matches.length} / {messages.length}</span>
              <button
                type="button"
                className="ins-icon"
                aria-label={t('清空搜索', 'Clear search')}
                title={t('清空搜索', 'Clear search')}
                onClick={() => { changeQuery(''); search.current?.focus() }}
              >
                <X size={15} />
              </button>
            </>
          )}
          {!following && (
            <button className="ins-link" type="button" onClick={() => setFollowing(true)}>
              <ArrowDown size={15} />{t('最新', 'Latest')}
            </button>
          )}
        </div>
      )}
      <div
        className="wr-drawer__body ins-history"
        ref={list}
        role="region"
        aria-label={t('消息记录', 'Message history')}
        tabIndex={0}
        onScroll={(event) => {
          const el = event.currentTarget
          const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 32
          if (!atEnd && following && !firstId) setFirstId(matches[start]?.id)
          if (atEnd !== following) setFollowing(atEnd)
        }}
      >
        {archive.error && <p role="alert" className="ins-danger">{archive.error}</p>}
        {archive.earlier && (start === 0 || term) && <button className="ins-link ins-older" disabled={archive.loading}
          onClick={() => void archive.load()}>
          {archive.loading ? t('载入中…', 'Loading…') : t('从服务器加载更早消息', 'Load earlier messages from server')}
        </button>}
        {start > 0 && (
          <button
            className="ins-link ins-older"
            type="button"
            onClick={() => {
              previousHeight.current = list.current?.scrollHeight ?? 0
              setFirstId(matches[Math.max(0, start - MESSAGE_PAGE)].id)
            }}
          >
            {t(`加载更早消息 (${start})`, `Load earlier (${start})`)}
          </button>
        )}
        {matches.length === 0 ? (
          <EmptyState icon={term ? Search : MessagesSquare}>
            {term ? t('没有匹配的消息。', 'No matching messages.') : empty}
          </EmptyState>
        ) : (
          <ol className="ins-list">
            {matches.slice(start).map((message) => (
              <MessageRow key={message.id} message={message} searching={!!term} />
            ))}
          </ol>
        )}
      </div>
    </>
  )
}

function ManagedRequestLink({ missionId, onOpenMission }: Pick<WarRoomDrawerProps, 'onOpenMission'> & { missionId: string }) {
  const { t: translate } = useLocale()
  const [, setView] = useTabState(`mission:${missionId}:view`, 'managed')
  return <button className="ins-link" onClick={() => { setView('managed'); onOpenMission(missionId) }}>
    {translate('前往协调员主会话决策', 'Decide in coordinator conversation')}<ArrowRight size={14} />
  </button>
}

function DecisionItems({
  approvals, escalations, decisions, draftFor, busy, missions, onOpenMission, onDecideApproval, onDecideEscalation, onResolveDecision, lockActionsDisabled,
}: Pick<WarRoomDrawerProps, 'busy' | 'onDecideApproval' | 'onDecideEscalation' | 'onResolveDecision' | 'missions' | 'onOpenMission' | 'lockActionsDisabled'> & {
  approvals: Approval[]
  escalations: MissionMessage[]
  decisions: Pick<MissionDecision, 'id' | 'missionId' | 'category' | 'decision' | 'reason' | 'createdAt'>[]
  draftFor: DraftFor
}) {
  const { locale, t } = useLocale()
  const source = (missionId: string) => {
    const mission = missions.find(item => item.id === missionId)
    return mission && <button className="ins-link" onClick={() => onOpenMission(missionId)}>
      <GitFork size={14} />{t(mission.name, mission.nameEn || mission.name)}<ArrowRight size={14} />
    </button>
  }
  return (
    <>
      {approvals.map((approval) => {
        const locked = lockActionsDisabled && approval.triggerType === 'lockRelease'
        const title = t(approval.title, approval.titleEn || approval.title)
        const action = t(approval.requestedAction, approval.requestedActionEn || approval.requestedAction)
        const evidence = locale === 'en' && approval.evidenceEn?.length ? approval.evidenceEn : approval.evidence
        return (
          <article className="ins-section" key={approval.id}>
            {source(approval.missionId)}
            <div className="ins-meta">
              <AlertTriangle size={15} className="ins-warn" />
              <strong>{approval.projectCode}</strong>
              <span>{t('待审批', 'Approval')}</span>
              <span>{getRiskLabel(approval.risk, locale)}</span>
              <Timestamp value={approval.requestedAt} />
            </div>
            <h3>{title}</h3>
            {action && action !== title && <p className="ins-copy">{action}</p>}
            <p className="ins-copy ins-subtle">{t(approval.rationale, approval.rationaleEn || approval.rationale)}</p>
            {!!evidence?.length && (
              <details>
                <summary>{t('审批依据', 'Evidence')} ({evidence.length})</summary>
                <ul>{evidence.map((item, index) => <li key={index}>{item}</li>)}</ul>
              </details>
            )}
            {locked && <p className="ins-warn">{t('等待同步持锁回合，暂不能裁决。', 'Waiting for a verified lock holder.')}</p>}
            <div className="ins-actions">
              <button type="button" className="ins-btn ins-primary" disabled={busy || locked}
                onClick={() => void onDecideApproval(approval.id, 'approved')}>
                <Check size={15} />{t('批准', 'Approve')}
              </button>
              <button type="button" className="ins-btn ins-danger" disabled={busy || locked}
                onClick={() => void onDecideApproval(approval.id, 'rejected')}>
                <X size={15} />{t('驳回', 'Reject')}
              </button>
            </div>
          </article>
        )
      })}
      {escalations.map((esc) => (
        <article className="ins-section" key={esc.id}>
          {source(esc.missionId)}
          <div className="ins-meta">
            <MessageSquare size={15} className="ins-warn" />
            <strong>{esc.authorName}</strong>
            <span>{t('等待答复', 'Needs your reply')}</span>
            <Timestamp value={esc.createdAt} />
          </div>
          <p className="ins-copy">{esc.body}</p>
          {missions.some(item => item.id === esc.missionId && item.managed)
            ? <ManagedRequestLink missionId={esc.missionId} onOpenMission={onOpenMission} /> : <Composer
            inline
            draft={draftFor(`reply:${esc.id}`, esc.missionId)}
            placeholder={t('输入答复或裁决意见…', 'Type your decision…')}
            label={t('回复', 'Reply')}
            busy={busy}
            send={(reply) => onDecideEscalation(esc.id, 'answer', reply)}
          />}
        </article>
      ))}
      {decisions.map((decision) => (
        <article className="ins-section" key={decision.id}>
          {source(decision.missionId)}
          <div className="ins-meta">
            <ListChecks size={16} />{plainDecisionCategory(decision.category, locale)}
            <Timestamp value={decision.createdAt} />
          </div>
          <h3>{decision.decision}</h3>
          <p className="ins-copy ins-subtle">{decision.reason}</p>
          <div className="ins-actions">
            {missions.some(item => item.id === decision.missionId && item.managed)
              ? <ManagedRequestLink missionId={decision.missionId} onOpenMission={onOpenMission} /> : <button type="button" className="ins-btn" disabled={busy}
              onClick={() => void onResolveDecision(decision.missionId, decision.id)}>
              <CircleCheck size={15} />{t('标记已处理', 'Resolve')}
            </button>}
          </div>
        </article>
      ))}
    </>
  )
}

function GlobalRequests(props: WarRoomDrawerProps & { draftFor: DraftFor }) {
  const { t } = useLocale()
  const { requestTarget: target, globalRequests: items } = props
  const selected = target && items?.find(item => item.kind === target.kind && item.id === target.id)
  const unsent = target?.kind === 'escalation' ? props.draftFor(`reply:${target.id}`) : undefined
  const byMission = new Map(props.missions.map(item => [item.id, item]))
  const byApproval = new Map(props.pendingApprovals.map(item => [item.id, item]))
  const byMessage = new Map(props.inbox.map(item => [item.id, item]))
  const render = (item: CockpitRequest) => {
    const mission = byMission.get(item.missionId)
    const approval = item.kind === 'approval' ? byApproval.get(item.id) : undefined
    const message = item.kind === 'escalation' ? byMessage.get(item.id) : undefined
    if (item.kind === 'delivery' && mission?.deliveryState === 'pending') {
      return <article className="ins-section">
        <div className="ins-meta"><ShieldCheck size={16} />{t('待确认交付', 'Ready for sign-off')}<Timestamp value={mission.updated} /></div>
        <h3>{t(mission.name, mission.nameEn || mission.name)}</h3>
        <button className="ins-link" onClick={() => props.onDelivery(mission.id)}>{t('核对交付结果', 'Review delivery')}<ArrowRight size={15} /></button>
      </article>
    }
    if (mission && (approval?.missionId === item.missionId || message?.missionId === item.missionId || item.decision?.missionId === item.missionId)) {
      return <DecisionItems {...props} approvals={approval ? [approval] : []} escalations={message ? [message] : []}
        decisions={item.decision ? [item.decision] : []} />
    }
    return <article className="ins-section">
      <h3>{t(item.title, item.titleEn || item.title)}</h3>
      <p className="ins-copy ins-subtle">{t('详情尚未同步，需核对后再处理。', 'Details unavailable. Sync before acting.')}</p>
      <button className="ins-link" onClick={props.onRefreshRequests}>{t('重新同步', 'Sync again')}</button>
    </article>
  }
  if (items === undefined) return <div className="ins-section" role="status">
    {t('尚未同步全局待办。', 'Global inbox not synced yet.')}
    <button className="ins-link" onClick={props.onRefreshRequests}>{t('重新同步', 'Sync again')}</button>
  </div>
  if (target) return <div className="ins-request" data-selected="true">
    <div className="ins-request-bar">
      <button className="ins-link" onClick={() => props.onFocusRequest()}><ArrowLeft size={15} />{t('全部待办', 'All requests')}</button>
      <code>{target.id}</code>
    </div>
    {selected ? render(selected) : <div className="ins-section">
      <p role="status">{t('这条待办已处理或不再可用。', 'This request has been handled or is no longer available.')}</p>
      {unsent?.value && <>
        <h3>{t('未发送的草稿 · 只读', 'Unsent draft · Read only')}</h3>
        <p className="ins-copy">{unsent.value}</p>
        <button className="ins-link" onClick={unsent.clear}>{t('丢弃草稿', 'Discard draft')}</button>
      </>}
    </div>}
  </div>
  if (!items.length) return <EmptyState icon={CircleCheck}>{t('当前没有待处理事项。', 'No pending decisions.')}</EmptyState>
  return items.map(item => <div className="ins-request" key={`${item.kind}:${item.missionId}:${item.id}`}>
    <div className="ins-request-bar">
      <button className="ins-link" onClick={() => props.onFocusRequest(item)}><Crosshair size={15} />{t('聚焦此项', 'Focus request')}</button>
      <code>{item.id}</code>
    </div>
    {render(item)}
  </div>)
}

function Coordinator({
  mission, snapshot, busy, onStartAnalysis, onApprovePlan, onStartImplementation,
  onReanalyze, onCancelMission, onAcceptStep, onReworkStep, onRetryStep, onSkipStep, onFreezeInterface, draftFor,
}: WarRoomDrawerProps & { draftFor: DraftFor }) {
  const { t, locale } = useLocale()
  const [reworkId, setReworkId] = useState<string>()
  const [waiveId, setWaiveId] = useState<string>()
  const [allActions, setAllActions] = useState(false)
  const { steps = [], interfaces = [], plan, actionLog = [] } = snapshot ?? {}
  const phase = mission?.phase

  return (
    <div className="wr-drawer__body" tabIndex={0}>
      {!mission ? (
        <EmptyState icon={GitFork}>{t('当前没有进行中的任务。', 'No active task.')}</EmptyState>
      ) : (
        <section className="ins-section">
          <h3>{t(mission.name, mission.nameEn || mission.name)}</h3>
          {mission.brief && <p className="ins-copy">{t(mission.brief, mission.briefEn || mission.brief)}</p>}
          <div className="ins-actions">
            {!mission.managed && phase === 'draft' && mission.intent !== 'ask' && (
              <button type="button" className="ins-btn ins-primary" disabled={busy} onClick={() => void onStartAnalysis()}>
                {busy ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
                {t('启动仓库分析', 'Start analysis')}
              </button>
            )}
            {!mission.managed && plan && snapshot?.actions.some(a => a.kind === 'approve_plan' && a.enabled) && (
              <button type="button" className="ins-btn ins-primary" disabled={busy} onClick={() => void onApprovePlan()}>
                <ShieldCheck size={15} />{t('批准当前计划', 'Approve plan')}
              </button>
            )}
            {!mission.managed && snapshot?.actions.some(a => a.kind === 'start_implementation' && a.enabled) && (
              <button type="button" className="ins-btn ins-primary" disabled={busy} onClick={() => void onStartImplementation()}>
                <Play size={15} />{t('启动实现', 'Start implementation')}
              </button>
            )}
            {!mission.managed && phase !== 'draft' && phase !== 'canceled' && phase !== 'completed' && mission.intent !== 'ask' && !mission.activeRuns && (
              <button type="button" className="ins-btn" disabled={busy} onClick={() => void onReanalyze()}>
                <RotateCcw size={15} />{t('重新分析', 'Re-analyze')}
              </button>
            )}
            {phase !== 'completed' && phase !== 'canceled' && (
              <button type="button" className="ins-btn ins-danger" disabled={busy} onClick={() => void onCancelMission()}>
                <Square size={13} />{t('取消任务', 'Cancel task')}
              </button>
            )}
          </div>
        </section>
      )}
      {plan && (
        <section className="ins-section">
          <div className="ins-heading">
            <h3>{t('协作方案', 'Plan')} v{plan.version}</h3>
            <span data-state={plan.state}>{plainPlanState(plan.state, locale)}</span>
          </div>
          <p className="ins-copy">{plan.summary}</p>
        </section>
      )}
      {mission && !plan && !steps.length && (
        <p className="ins-section ins-subtle">{t('这个任务还没有独立的协作方案。', 'No separate plan for this task yet.')}</p>
      )}
      {steps.length > 0 && (
        <section className="ins-section">
          <h3><ListChecks size={17} />{t('执行步骤', 'Steps')} <span className="ins-count">{steps.length}</span></h3>
          <ol className="ins-list">
            {steps.map((step, index) => (
              <li className="ins-row" key={step.id}>
                <div className="ins-heading">
                  <strong>{index + 1}. {step.projectCode}</strong>
                  <span data-state={step.state}>{plainState(step.state, locale)} · {step.progress}%</span>
                </div>
                <p>{step.title}</p>
                {step.acceptanceNote && step.state !== 'done' && <p className="ins-subtle">{step.acceptanceNote}</p>}
                {!!step.acceptance?.length && (
                  <details>
                    <summary>{t('验收标准', 'Acceptance criteria')}</summary>
                    <ul>{step.acceptance.map((item, i) => <li key={i}>{item}</li>)}</ul>
                  </details>
                )}
                {step.acceptanceState === 'waived' && <p className="ins-warn">{t('已人工豁免', 'Manually waived')}</p>}
                {step.state === 'review' && phase !== 'canceled' && (
                  <>
                    <div className="ins-actions">
                      <button type="button" className="ins-btn ins-primary" disabled={busy} onClick={() => void onAcceptStep(step.id)}>
                        <Check size={15} />{t('接受', 'Accept')}
                      </button>
                      <button type="button" className="ins-btn" disabled={busy} aria-expanded={reworkId === step.id}
                        onClick={() => setReworkId(reworkId === step.id ? undefined : step.id)}>
                        <RotateCcw size={15} />{t('打回返工', 'Rework')}
                      </button>
                    </div>
                    {reworkId === step.id && (
                      <Composer
                        inline
                        draft={draftFor(`rework:${step.id}`)}
                        busy={busy}
                        placeholder={t('说明哪里需要修改…', 'What should change?')}
                        fallback={t('请按需求重新检查并修改', 'Recheck the requirements and revise this step.')}
                        label={t('确认返工', 'Send')}
                        send={async (reason) => {
                          await onReworkStep(step.id, reason)
                          setReworkId(undefined)
                        }}
                      />
                    )}
                  </>
                )}
                {phase !== 'canceled' && phase !== 'completed' && (step.state === 'failed' || step.state === 'blocked') && (
                  waiveId === step.id ? <div role="alert">
                    <p className="ins-warn">{t('跳过会记录人工豁免并可能释放下游步骤，不等于验收通过。', 'Skipping records a waiver and may release dependent steps. It is not a pass.')}</p>
                    <div className="ins-actions">
                      <button className="ins-btn" disabled={busy} onClick={() => setWaiveId(undefined)}>{t('取消', 'Cancel')}</button>
                      <button className="ins-btn ins-danger" disabled={busy} onClick={() => void onSkipStep(step.id)}>{t('确认跳过', 'Confirm skip')}</button>
                    </div>
                  </div> : <div className="ins-actions">
                    <button type="button" className="ins-link" disabled={busy} onClick={() => void onRetryStep(step.id)}>
                      <RotateCcw size={14} />{t('重试', 'Retry')}
                    </button>
                    <button type="button" className="ins-link" disabled={busy} onClick={() => setWaiveId(step.id)}>{t('跳过步骤', 'Skip step')}</button>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      {interfaces.length > 0 && (
        <section className="ins-section">
          <h3>{t('接口契约', 'Interfaces')} <span className="ins-count">{interfaces.length}</span></h3>
          <ul className="ins-list">
            {interfaces.map((iface) => (
              <li key={iface.id} className="ins-row">
                <div className="ins-heading">
                  <strong>{iface.fromProjectCode} ↔ {iface.toProjectCode}</strong>
                  <span data-state={iface.state}>{plainInterfaceState(iface.state, locale)}</span>
                </div>
                <p>{iface.topic}</p>
                {iface.contractContent && (
                  <details>
                    <summary>{t('契约内容', 'Contract')}</summary>
                    <p className="ins-copy">{iface.contractContent}</p>
                  </details>
                )}
                {iface.contractChecksum && iface.state !== 'frozen' && (
                  <button type="button" className="ins-link" disabled={busy} onClick={() => void onFreezeInterface(iface.id)}>
                    <Snowflake size={15} />{t('冻结契约', 'Freeze')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {actionLog.length > 0 && (
        <section className="ins-section">
          <h3>{t('协调员动作记录', 'Coordinator action log')} <span className="ins-count">{actionLog.length}</span></h3>
          <ol className="ins-list">
            {(allActions ? actionLog : actionLog.slice(0, 8)).map((entry) => (
              <li key={entry.id} className="ins-row">
                <div className="ins-meta">
                  <span data-state={entry.status}>
                    {entry.status === 'completed' ? t('已完成', 'Done')
                      : entry.status === 'failed' ? t('失败', 'Failed') : t('已请求', 'Requested')}
                  </span>
                  <Timestamp value={entry.createdAt} />
                </div>
                <strong>{t(entry.label, entry.labelEn || entry.label)}</strong>
                <p className="ins-subtle">{entry.reason}</p>
              </li>
            ))}
          </ol>
          {actionLog.length > 8 && (
            <button type="button" className="ins-link" aria-expanded={allActions} onClick={() => setAllActions(!allActions)}>
              {allActions ? t('收起', 'Collapse') : t('查看全部记录', 'Show all actions')}<ChevronDown size={14} />
            </button>
          )}
        </section>
      )}
    </div>
  )
}

function usePinnedRun(target: RunTarget | undefined, current: WarRoomDrawerProps['currentRun'], onChange: WarRoomDrawerProps['onChangeRun']) {
  const [result, setResult] = useState<{ target: RunTarget; run?: Run; failed?: boolean }>()
  const invalidate = useCallback(() => {
    if (target) setResult({ target })
  }, [target])
  const changed = target && current && !matchesRun(target, current)
  useEffect(() => {
    if (!target || changed) return
    let cancelled = false
    void getRun(target.id).then(run => {
      if (cancelled) return
      if (!matchesRun(target, run)) return invalidate()
      if (!target.attempt) return onChange({ ...target, attempt: run.attempt })
      setResult({ target, run })
    }).catch(() => {
      if (!cancelled) setResult({ target, failed: true })
    })
    return () => { cancelled = true }
  }, [target, current?.state, changed, invalidate, onChange])
  const checked = result?.target === target ? result : undefined
  const pinned = checked ? checked.run : target && 'capabilities' in target ? target as Run : undefined
  return { pinned: changed ? undefined : pinned, invalidate, checking: !changed && !checked, failed: checked?.failed }
}

function useRunDetail(baseRun: Run | undefined, invalidate: () => void) {
  const [detail, setDetail] = useState<Run>()
  const [logLines, setLogLines] = useState<string[]>([])
  const [diff, setDiff] = useState<RunDiffPayload>()
  const runId = baseRun?.id
  const run = detail ?? baseRun
  const reviewing = run?.result.crossReview.state === 'reviewing'
  const finalizing = Boolean(run?.finalization && run.finalization.state !== 'completed')
  const target = useRef(baseRun).current
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const acceptDetail = useCallback((fresh: Run) => {
    if (!mounted.current) return false
    if (!target || !matchesRun(target, fresh)) {
      invalidate()
      return false
    }
    setDetail(fresh)
    return true
  }, [target, invalidate])

  useEffect(() => {
    if (!runId) return
    let cancelled = false
    const refresh = () => void getRun(runId).then((fresh) => {
      if (!cancelled) acceptDetail(fresh)
    }).catch(() => undefined)
    if (target?.state !== baseRun?.state) refresh()
    if (!reviewing && !finalizing) return () => { cancelled = true }
    const timer = window.setInterval(refresh, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [runId, baseRun?.state, target?.state, reviewing, finalizing, acceptDetail])

  useEffect(() => {
    if (!runId) return
    let cancelled = false
    void Promise.all([getRunLogs(runId, 0, 400).catch(() => undefined), getRunDiff(runId).catch(() => undefined)])
      .then(async ([page, initial]) => {
        const fresh = await getRun(runId)
        if (cancelled || !acceptDetail(fresh)) return
        if (page) setLogLines((current) => [...page.lines.slice(-400), ...current].slice(-500))
        if (initial) setDiff((current) => current ?? initial)
      }).catch(() => undefined)

    let bufferedLines: string[] = []
    let bufferedDiff: RunDiffPayload | undefined
    let timer: number | undefined
    const flush = async () => {
      timer = undefined
      const lines = bufferedLines
      const diffUpdate = bufferedDiff
      bufferedLines = []
      bufferedDiff = undefined
      const fresh = await getRun(runId).catch(() => undefined)
      if (cancelled || !fresh || !acceptDetail(fresh)) return
      if (lines.length) setLogLines(previous => [...previous, ...lines].slice(-500))
      if (diffUpdate) setDiff(diffUpdate)
    }
    const unsub = subscribeToEvents({
      onEvent: (type, payload) => {
        if (!payload || typeof payload !== 'object') return
        const update = payload as RunDiffPayload & { runId?: string; lines?: string[] }
        if (cancelled || update.runId !== runId) return
        const lines = update.lines
        if (type === 'run.log.chunk' && Array.isArray(lines) && lines.length) {
          bufferedLines = [...bufferedLines, ...lines].slice(-500)
        } else if (type === 'run.diff.updated' && Array.isArray(update.diffFiles)) bufferedDiff = update
        else if (type === 'run.finalization.updated') timer ??= window.setTimeout(flush, 120)
        else if (type !== 'run.updated') return
        timer ??= window.setTimeout(flush, 1000)
      },
    }, { runId })
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      unsub()
    }
  }, [runId, acceptDetail])

  return { run, acceptDetail, diff, logLines }
}

const ActivityLog = memo(function ActivityLog({ lines, live }: { lines: string[]; live: boolean }) {
  const { t, locale } = useLocale()
  const output = lines.map((line) => formatEngineOutputLine(line, locale))
    .filter((line) => line && line !== '—').slice(-24)
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight
  }, [lines])

  return (
    <section className="ins-section">
      <h3><Terminal size={16} />{t('执行动态', 'Activity')}</h3>
      <div className="ins-output" ref={log} tabIndex={0} onScroll={(event) => {
        const el = event.currentTarget
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
      }}>
        {output.length ? output.map((line, i) => <div key={i}>{line}</div>)
          : live ? t('正在等待引擎输出…', 'Waiting for output…') : t('暂无输出。', 'No output recorded.')}
      </div>
      {lines.length > 0 && (
        <details>
          <summary>{t(`查看原始终端输出 (${lines.length} 行)`, `Raw terminal (${lines.length})`)}</summary>
          <pre className="ins-output" tabIndex={0}>{lines.join('\n')}</pre>
        </details>
      )}
    </section>
  )
})

function NodeView({
  baseRun, messages, archive, requests, mission, busy, runs, projects, onAcceptEvidence, onCancelRun, onRetryRun, onRetryRunFinalization, onTogglePause, onChangeRun, inspectRun, invalidate,
}: Pick<WarRoomDrawerProps, 'mission' | 'busy' | 'runs' | 'projects' | 'onAcceptEvidence' | 'onCancelRun' | 'onRetryRun' | 'onRetryRunFinalization' | 'onTogglePause' | 'onChangeRun' | 'inspectRun'> & {
  baseRun?: Run
  invalidate: () => void
  messages: MissionMessage[]
  archive: MessageArchive
  requests: ReactNode
}) {
  const { t, locale } = useLocale()
  const { run, acceptDetail, diff, logLines } = useRunDetail(baseRun, invalidate)
  const [tab, setTab] = useState<'live' | 'diff' | 'chat' | 'artifacts'>('live')
  const selectTab = (next: typeof tab) => {
    // An arriving verification turn must not replace the evidence being read.
    if (!inspectRun && baseRun && (next === 'artifacts' || next === 'diff')) onChangeRun(baseRun)
    setTab(next)
  }
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewFeedback, setReviewFeedback] = useState('')
  const [checkingAction, setCheckingAction] = useState(false)
  const withVerifiedRun = async (action: () => Promise<void>) => {
    if (!run || busy || checkingAction) return
    setCheckingAction(true)
    try {
      const fresh = await getRun(run.id)
      if (!acceptDetail(fresh)) return
      if (fresh.state !== run.state) {
        setReviewFeedback(t('回合状态已更新，请重新核对。', 'Turn state changed. Check again.'))
        return
      }
      await action()
    } catch (error) {
      setReviewFeedback(apiErrorMessage(error, locale))
    } finally {
      setCheckingAction(false)
    }
  }
  const tabId = useId()
  const files = diff?.diffFiles ?? run?.evidence.diffFiles ?? []
  const filesTouched = diff?.filesTouched ?? run?.evidence.filesTouched ?? 0
  const insertions = diff?.insertions ?? run?.evidence.insertions ?? 0
  const deletions = diff?.deletions ?? run?.evidence.deletions ?? 0
  const live = run?.state === 'running' || run?.state === 'queued'
  const review = run?.result.crossReview
  const policy = run ? reviewInfo(run, projects.find(p => p.id === run.projectId), runs, locale) : null
  const canRequestReview = policy?.available && run && !finalizationIncomplete(run) && (!run.turnKind || run.turnKind === 'work') &&
    ['passed', 'completed', 'failed'].includes(run.state) && review?.state !== 'reviewing'

  const requestReview = async () => {
    if (!run || !canRequestReview || reviewBusy) return
    setReviewBusy(true)
    setReviewFeedback('')
    try {
      const result = await requestAdversarialReview(run.missionId, run.id)
      if (!acceptDetail(result.run)) return
      setReviewFeedback(t(
        `已交给 ${result.reviewer} 对抗审查 · ${result.review.id}`,
        `Handed to ${result.reviewer} for adversarial review · ${result.review.id}`,
      ))
    } catch (error) {
      setReviewFeedback(`${t('无法发起审查：', 'Unable to request review: ')}${apiErrorMessage(error, locale)}`)
    } finally {
      setReviewBusy(false)
    }
  }

  const tabs = [
    { key: 'live', icon: Activity, label: t('实时流', 'Live') },
    { key: 'diff', icon: FileDiff, label: t('代码变更', 'Diff'), count: filesTouched },
    { key: 'artifacts', icon: FileBox, label: t('产物', 'Artifacts'), count: run?.evidence.artifacts.length ?? 0 },
    { key: 'chat', icon: MessageSquare, label: t('消息', 'Messages'), count: messages.length },
  ] as const

  return (
    <>
      <div className="wr-drawer__tabs" role="tablist" aria-label={t('仓库详情', 'Repository details')}>
        {tabs.map(({ key, icon: Icon, label }, index) => {
          const item = tabs[index]
          return (
            <button
              key={key}
              type="button"
              role="tab"
              id={`${tabId}-${key}`}
              aria-selected={tab === key}
              aria-controls={`${tabId}-panel`}
              tabIndex={tab === key ? 0 : -1}
              className="wr-drawer__tab"
              onClick={() => selectTab(key)}
              onKeyDown={(event) => {
                const target = {
                  ArrowLeft: (index + tabs.length - 1) % tabs.length,
                  ArrowRight: (index + 1) % tabs.length,
                  Home: 0,
                  End: tabs.length - 1,
                }[event.key]
                if (target === undefined) return
                event.preventDefault()
                selectTab(tabs[target].key)
                document.getElementById(`${tabId}-${tabs[target].key}`)?.focus()
              }}
            >
              <Icon size={15} />{label}
              {'count' in item && <span className="ins-count">{item.count}</span>}
            </button>
          )
        })}
      </div>
      <div className="ins-panel" role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${tab}`}>
        {tab === 'artifacts' ? <RunArtifacts items={run?.evidence.artifacts ?? []} /> : tab === 'chat' ? (
          <MessageHistory archive={archive} messages={messages} empty={t('该仓库还没有消息。', 'No messages for this repository yet.')} />
        ) : tab === 'diff' ? (
          <div key="diff" className="wr-drawer__body" tabIndex={0}>
            {files.length ? files.map((file) => (
              <details className="ins-section ins-file" key={file.path} open>
                <summary>
                  <span>{file.path}</span>
                  <span className="ins-added">+{file.additions}</span>{' '}
                  <span className="ins-danger">−{file.deletions}</span>
                </summary>
                <UnifiedDiff content={file.hunks} ariaLabel={file.path} />
              </details>
            )) : <EmptyState icon={FileDiff}>{t('暂无代码差异。', 'No code changes yet.')}</EmptyState>}
          </div>
        ) : (
          <div key="live" className="wr-drawer__body" tabIndex={0}>
            {run && (
              <section className="ins-section">
                <div className="ins-meta">
                  <strong data-state={run.state}>{plainState(run.state, locale)}</strong>
                  <RunFinalizationBadge run={run} showCompleted />
                  {live && <span>{t('引擎正在输出…', 'Engine streaming…')}</span>}
                  <span className="ins-detail"><Clock3 size={14} />{formatElapsed(baseRun?.elapsedSeconds ?? run.elapsedSeconds)}</span>
                  {run.branch && <span className="ins-detail"><GitBranch size={14} />{run.branch}</span>}
                </div>
                <div className="ins-actions">
                  {run.capabilities.includes('pause') && ['running', 'paused'].includes(run.state) && (
                    <button type="button" className="ins-btn" disabled={busy || checkingAction} onClick={() => void withVerifiedRun(() => onTogglePause(run.id, run.state))}>
                      {run.state === 'paused' ? <Play size={15} /> : <Pause size={15} />}
                      {run.state === 'paused' ? t('恢复', 'Resume') : t('暂停', 'Pause')}
                    </button>
                  )}
                  {['blocked', 'failed', 'canceled'].includes(run.state) && (
                    <button type="button" className="ins-btn" disabled={busy || checkingAction || finalizationIncomplete(run)} onClick={() => void withVerifiedRun(() => onRetryRun(run.id))}>
                      <RotateCcw size={15} />{t('重新运行 Agent', 'Rerun agent')}
                    </button>
                  )}
                  {run.state === 'waiting' && (
                    <button type="button" className="ins-btn ins-primary" disabled={busy || checkingAction || finalizationIncomplete(run)} onClick={() => void withVerifiedRun(() => onAcceptEvidence(run.id))}>
                      <Check size={15} />{t('验收通过', 'Accept')}
                    </button>
                  )}
                  {canRequestReview && (
                    <button type="button" className="ins-btn" disabled={busy || reviewBusy || checkingAction} onClick={() => void withVerifiedRun(requestReview)}>
                      {reviewBusy ? <Loader2 size={15} className="spin" /> : <ShieldAlert size={15} />}
                      {t('对抗审查', 'Challenge')}
                    </button>
                  )}
                  {!['passed', 'failed', 'canceled', 'completed'].includes(run.state) && (
                    <button type="button" className="ins-btn ins-danger" disabled={busy || checkingAction} onClick={() => void withVerifiedRun(() => onCancelRun(run.id))}>
                      <Square size={13} />{t('终止', 'Stop')}
                    </button>
                  )}
                </div>
                {reviewFeedback && <p role="status" className="ins-subtle">{reviewFeedback}</p>}
                <RunFinalizationNotice
                  run={run}
                  busy={busy || checkingAction}
                  onRetry={(runId) => withVerifiedRun(() => onRetryRunFinalization(runId))}
                />
              </section>
            )}
            {requests}
            {!run ? (
              <EmptyState icon={Activity}>
                {mission ? t('该仓库在当前任务中尚未开始执行。', 'No run for this repository yet.')
                  : t('当前没有进行中的任务。', 'No active task.')}
              </EmptyState>
            ) : (
              <>
                <section className="ins-section">
                  <dl className="ins-stats">
                    <div><dt>{t('改动文件', 'Files')}</dt><dd>{filesTouched}</dd></div>
                    <div>
                      <dt>{t('增删行', 'Lines')}</dt>
                      <dd><span className="ins-added">+{insertions}</span> <span className="ins-danger">−{deletions}</span></dd>
                    </div>
                    <div>
                      <dt>{t('测试通过', 'Tests passed')}</dt>
                      <dd>{run.evidence.testsPassed}/{run.evidence.testsPassed + run.evidence.testsFailed}</dd>
                    </div>
                  </dl>
                  {runSummary(run, locale) && (
                    <>
                      <h3>{t('当前结论', 'Summary')}</h3>
                      <p className="ins-copy">{runSummary(run, locale)}</p>
                    </>
                  )}
                </section>
                {live && <ActivityLog lines={logLines} live />}
                {review && policy && (!run.turnKind || run.turnKind === 'work') && (
                  <section className="ins-section">
                    <div className="ins-heading">
                      <h3><ShieldCheck size={16} />{t('异构审查', 'Cross-review')}</h3>
                      <span data-state={review.state}>{getCrossReviewLabel(review.state, locale)}</span>
                    </div>
                    <div className="ins-meta">
                      {policy.reviewer && <span className="ins-detail">{t('审查方', 'Reviewer')} <HarnessTag harness={policy.reviewer} /></span>}
                      <span className="ins-detail">{t('执行方', 'Implemented by')} <HarnessTag harness={run.harness} /></span>
                    </div>
                    <p className="ins-subtle">{policy.label} {review.updatedAt && formatTimestamp(review.updatedAt, locale)}</p>
                    {review.note && <p className="ins-copy">{policy.note}</p>}
                  </section>
                )}
                {run.events.length > 0 && (
                  <section className="ins-section">
                    <h3>{t('最近事件', 'Recent events')}</h3>
                    <ol className="ins-list">
                      {run.events.slice(-8).map((_, index, events) => {
                        const event = events[events.length - index - 1]
                        return (
                          <li className="ins-row" key={event.id}>
                            <div className="ins-meta">
                              <strong>{plainEventKind(event.kind, locale)}</strong>
                              <Timestamp value={event.time} />
                            </div>
                            <p>{t(event.text, event.textEn || event.text)}</p>
                          </li>
                        )
                      })}
                    </ol>
                  </section>
                )}
                {!live && <ActivityLog lines={logLines} live={false} />}
              </>
            )}
          </div>
        )}
      </div>
    </>
  )
}

export function WarRoomDrawer(props: WarRoomDrawerProps) {
  const {
    mode, nodeCode, mission, snapshot, projects, runs, pendingApprovals, busy, onClose,
    onOpenRepoChat, onSendMessage, onAskRepo, onGuideRun,
  } = props
  const { t, locale } = useLocale()
  const titleId = useId()
  const dialog = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const draftFor = useDrafts()
  const archive = useMessageArchive(snapshot, mode === 'node' || mode === 'messages' || mode === 'chat')
  useFocusTrap(!!mode, dialog, onClose)
  useEffect(() => {
    if (mode) closeButton.current?.focus({ preventScroll: true })
  }, [mode, nodeCode, props.requestTarget?.kind, props.requestTarget?.id])

  const code = nodeCode?.toUpperCase() ?? ''
  const project = projects.find((p) => p.code.toUpperCase() === code)
  const target = mode === 'node' ? props.inspectRun : undefined
  const listed = target && runs.find(item => item.id === target.id)
  const { pinned, invalidate, checking, failed } = usePinnedRun(target, props.currentRun ?? listed, props.onChangeRun)
  if (!mode) return null

  const thread = snapshot?.threads?.find((th) => th.projectCode.toUpperCase() === code)
  const history = runs.filter(item => item.missionId === mission?.id && item.projectCode.toUpperCase() === code)
    .toSorted((a, b) => a.startedAt.localeCompare(b.startedAt))
  const wrongScope = !!target && (mission?.id !== target.missionId || project?.id !== target.projectId
    || (pinned && pinned.projectCode.toUpperCase() !== code))
  const run = target ? wrongScope ? undefined : pinned : pickLatestRun(history, mission?.phase === 'completed')
  const unavailable = !!target && !run
  if (target && run && !history.some(item => item.id === run.id)) history.push(run)
  const active = run?.capabilities.includes('guide') && !['passed', 'failed', 'canceled', 'completed'].includes(run.state)
  const allMessages = archive.messages
  const messages = mode === 'messages' ? allMessages : allMessages.filter((msg) => (
    (thread && (msg.threadId === thread.id || msg.toThreadId === thread.id)) ||
    (mode === 'node' && msg.toProjectCode?.toUpperCase() === code)
  ))
  const global = mode === 'decisions' && props.globalInbox
  const approvals = pendingApprovals.filter(item => global || (item.missionId === mission?.id &&
    (mode !== 'node' || item.projectCode.toUpperCase() === code) &&
    (!target || (item.runId === target.id && (!item.holderAttempt || item.holderAttempt === target.attempt)))))
  const escalations = props.inbox.filter(item => global || (item.missionId === mission?.id &&
    (mode !== 'node' || (thread && item.threadId === thread.id)) && (!target || messageContext(item).runId === target.id)))
  const index = global ? props.globalRequests : undefined
  const decisions = mode === 'decisions' && !index ? pendingDecisions(snapshot, escalations) : []
  const deliveries = global ? props.missions.filter(item => item.deliveryState === 'pending') : []
  const pending = index?.length ?? (approvals.length + escalations.length + decisions.length + deliveries.length)
  const requests = (
    <DecisionItems {...props} approvals={approvals} escalations={escalations} decisions={decisions} draftFor={draftFor} />
  )
  const titles = {
    node: project ? t(project.name, project.nameEn || project.name) : code || t('仓库详情', 'Repository details'),
    coordinator: t('协调中枢', 'Coordinator'),
    decisions: t('待裁决与审批', 'Decisions & approvals'),
    messages: t('Agent 消息流', 'Agent message stream'),
    chat: code ? t(`和 ${code} 对话`, `Chat with ${code}`) : t('仓库对话', 'Repository chat'),
  }
  const Icon = { node: GitBranch, chat: MessageSquare, messages: MessagesSquare, coordinator: GitFork, decisions: ListChecks }[mode]
  const draftKey = `${mission?.id}:${mode}:${mode === 'messages' ? 'all' : code}:${active ? `guide:${run?.id}:${run?.attempt}` : 'note'}`
  const send = mode === 'messages' ? (mission ? (text: string) => onSendMessage(undefined, text) : undefined)
    : mode === 'chat' ? (thread ? (text: string) => onAskRepo(thread.id, text) : undefined)
      : unavailable ? undefined : active && run ? async (text: string) => {
          const fresh = await getRun(run.id)
          if (!matchesRun(run, fresh)) {
            invalidate()
            throw new Error(t('回合已变化，请重新选择。', 'Turn changed. Select it again.'))
          }
          await onGuideRun(run.id, text)
        }
        : thread ? (text: string) => onSendMessage(thread.id, text) : undefined

  return (
    <>
      <div className="wr-drawer-backdrop ins-backdrop" aria-hidden="true" onClick={onClose} />
      <aside
        ref={dialog}
        className="wr-drawer wr-inspector selectable"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (!event.nativeEvent.isComposing && !event.defaultPrevented) {
            event.preventDefault()
            onClose()
          }
        }}
      >
        <header className="wr-drawer__header">
          <div className="wr-drawer__top">
            <button
              ref={closeButton}
              type="button"
              className="ins-icon ins-close"
              onClick={onClose}
              aria-label={t('关闭', 'Close')}
              title={t('关闭', 'Close')}
            >
              <X size={18} />
            </button>
            <Icon className="ins-symbol" size={19} aria-hidden="true" />
            <h2 className="wr-drawer__title" id={titleId} title={titles[mode]}>{titles[mode]}</h2>
            {mode === 'decisions' && <span className="ins-count" aria-live="polite">{pending}</span>}
            {(mode === 'messages' || mode === 'chat') && <span className="ins-count">{messages.length}</span>}
          </div>
          {mode === 'node' && (
            <div className="ins-meta">
              {code !== titles.node && <strong>{code}</strong>}
              {run ? <span>{run.harness} · {run.id} / {run.attempt}</span> : <span>{target ? `${target.id} / ${target.attempt ?? '—'}` : t('待命中', 'Standby')}</span>}
              {run && <RunFinalizationBadge run={run} />}
              {!unavailable && (history.length > 1 || target) && <select className="turn-picker" aria-label={t('选择执行回合', 'Select turn')}
                value={target?.id ?? ''} onChange={event => props.onChangeRun(history.find(item => item.id === event.target.value))}>
                <option value="">{t('自动跟随', 'Auto')} · {plainTurn(pickLatestRun(history, mission?.phase === 'completed')?.turnKind, locale)}</option>
                {history.toReversed().map(item => <option key={item.id} value={item.id}>{plainTurn(item.turnKind, locale)} · {formatTimestamp(item.startedAt, locale)} · {item.id} / {item.attempt}</option>)}
              </select>}
              {!mission?.managed && <button type="button" className="ins-link" disabled={!code || unavailable} onClick={() => onOpenRepoChat(code)}>
                <MessageSquare size={15} />{t('单独对话', 'Repo chat')}
              </button>}
            </div>
          )}
          {mode === 'chat' && thread && (
            <div className="ins-meta">
              <span>{thread.role}</span>
              {run && <span data-state={run.state}>{plainState(run.state, locale)}</span>}
            </div>
          )}
        </header>
        {mode === 'coordinator' && <Coordinator key={mission?.id} {...props} draftFor={draftFor} />}
        {mode === 'decisions' && (
          <div className="wr-drawer__body" tabIndex={0} key={props.requestTarget ? `${props.requestTarget.kind}:${props.requestTarget.id}` : 'all'}>
            {global ? <GlobalRequests {...props} draftFor={draftFor} /> : pending ? requests
              : <EmptyState icon={CircleCheck}>{t('当前没有待处理事项。', 'No pending decisions.')}</EmptyState>}
          </div>
        )}
        {mode === 'node' && (unavailable ? (
          <div className="wr-drawer__body" role={checking && !wrongScope ? 'status' : 'alert'}>
            {wrongScope || (!checking && !failed)
              ? t('指定回合的任务、仓库或尝试已变化。请关闭后重新选择。', 'Mission, repository or attempt changed. Close and select again.')
              : failed ? t('无法核对指定回合。请关闭后重新打开。', 'Cannot verify this turn. Close and reopen.')
                : t('正在核对指定回合…', 'Checking selected turn…')}
          </div>
        ) : (
          <NodeView key={run ? `${run.missionId}:${run.projectId}:${run.id}:${run.attempt}` : code} {...props}
            baseRun={run} invalidate={invalidate} archive={archive} messages={messages} requests={requests} />
        ))}
        {(mode === 'messages' || mode === 'chat') && (
          <MessageHistory
            key={draftKey}
            archive={archive}
            messages={messages}
            empty={mode === 'chat' && !thread ? t('该仓库还没有会话线程。', 'No conversation for this repository yet.')
              : t('暂无消息。', 'No messages yet.')}
          />
        )}
        {!mission?.managed && (mode === 'messages' || mode === 'chat' || (mode === 'node' && !unavailable)) && (
          <Composer
            key={`compose:${draftKey}`}
            draft={draftFor(draftKey)}
            busy={busy}
            send={send}
            label={mode === 'messages' ? t('广播消息', 'Broadcast message') : active && mode === 'node' ? t('发送引导', 'Guide') : t('发送', 'Send')}
            placeholder={mode === 'messages' ? t('广播一条消息给全部 Agent…', 'Broadcast a message to all agents…')
              : mode === 'chat' ? t(`单独问 ${code}…`, `Ask ${code}…`)
                : active ? t(`给 ${code} 发送中途引导…`, `Guide ${code}…`)
                  : t(`给 ${code} 发送消息…`, `Message ${code}…`)}
            hint={mode === 'node' && active ? t(`直接引导当前回合 ${run?.id}，不是仓库留言。`, `Guide turn ${run?.id} directly. This is not a note.`) : mode === 'chat' && thread
              ? t('仅发送至此仓库。执行中请等当前回合结束。', 'Only this repository receives your message. If busy, wait for its turn to finish.')
              : t('留言不启动新回合。要约束后续执行，请到协作现场调整方向。', 'Notes do not start a turn. Set direction in the live room to steer future work.')}
          />
        )}
      </aside>
    </>
  )
}
