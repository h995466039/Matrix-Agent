import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpRight, CircleAlert, FileSearch, GitBranch, RefreshCw, Route, Send } from 'lucide-react'
import { apiErrorMessage, getMissionConversation } from '../../api'
import { useLocale } from '../../LocaleContext'
import { canSendManaged } from '../../state/managedSession'
import { useManagedSession } from '../../state/useManagedSession'
import { useSourceIndex } from '../../state/useSourceIndex'
import { useTabState } from '../../state/useTabState'
import type { ConversationEntry, ManagedCommand, ManagedSession, ManagedTakeover } from '../../types'
import { formatTimestamp } from '../../utils'
import { CoordinatorDock, useTimelineViewport } from './CoordinatorSession'
import { finalizationLabel, pendingFinalizations } from './finalizationModel'
import { ManagedPlan } from './ManagedPlan'
import { ManagedDecisionCard } from './ManagedDecisionCard'
import { ManagedMemberBand } from './ManagedMemberBand'
import { ManagedSituation, type SituationProps } from './ManagedSituation'
import { ConversationRecord } from './MissionConversation'
import { RelayTag } from './RelayFocus'
import { buildRelays, relayForEntry, sourceTagLabel, type RelayView } from './relayModel'
import { followTargetFromRun, type FollowRun, type FollowTarget } from './followModel'
import { DeliveryReview, type ExecuteAction } from './MissionProgress'
import { plainState } from './plainLanguage'
import './managed-conversation.css'

interface ManagedProps extends SituationProps {
  stale: boolean
  approvals: number
  onOpenDecisions: () => void
  execute: ExecuteAction
}

type FocusTarget =
  | { kind: 'relay'; caseId: string }
  | { kind: 'entry'; seq: number; entry?: ConversationEntry }
  | { kind: 'project'; code: string }

interface EvidenceSelection {
  entrySeq: number
  sourceSeq: number
  relay?: RelayView
  entry?: ConversationEntry
  triggerKey: string
}

function EntryEvidenceTags({ entry, sourceMap, relays, cases, focus, onSelect, registerTrigger, onPreview }: {
  entry: ConversationEntry
  sourceMap: Map<number, ConversationEntry>
  relays: RelayView[]
  cases?: NonNullable<ManagedSession['cases']>
  focus?: FocusTarget
  onSelect: (selection: EvidenceSelection) => void
  registerTrigger: (key: string, node: HTMLButtonElement | null) => void
  onPreview?: (item?: { relay?: RelayView; seq?: number }) => void
}) {
  const { t: translate, locale } = useLocale()
  const zh = locale === 'zh'
  const [showAll, setShowAll] = useState(false)
  const sequences = [...new Set(entry.evidenceSeqs ?? [])]
  if (!sequences.length) return null
  const items = sequences.map(seq => {
    const source = sourceMap.get(seq)
    const relay = source ? relayForEntry(source, relays, cases) : undefined
    return { seq, source, relay, key: `${entry.seq}:${seq}` }
  })
  const visible = showAll ? items : items.slice(0, 2)
  return <div className="pm-source-links pm-source-tags">
    <span className="pm-source-label"><FileSearch size={14} />{translate('来源', 'Sources')}</span>
    {visible.map(item => {
      const selected = item.relay && focus?.kind === 'relay'
        ? focus.caseId === item.relay.caseId
        : focus?.kind === 'entry' && focus.seq === item.seq
      const label = item.source
        ? sourceTagLabel(item.source, item.relay, zh)
        : zh ? `查看依据 #${item.seq}` : `View source #${item.seq}`
      return <RelayTag key={item.key} relay={item.relay} entry={item.source} label={label} selected={!!selected}
        triggerRef={node => registerTrigger(item.key, node)}
        onPreview={active => onPreview?.(active ? { relay: item.relay, seq: item.source?.seq ?? item.seq } : undefined)}
        onSelect={() => onSelect({ entrySeq: entry.seq, sourceSeq: item.seq, relay: item.relay, entry: item.source, triggerKey: item.key })} />
    })}
    {sequences.length > 2 && <button type="button" className="desk-link pm-more-sources" aria-expanded={showAll}
      onClick={() => setShowAll(!showAll)}>
      {showAll ? translate('收起其余依据', 'Hide extra sources') : translate(`另 ${sequences.length - 2} 条依据`, `${sequences.length - 2} more sources`)}
    </button>}
  </div>
}

function SourceRecord({ missionId, seq, onSelectNode, onOpenJournal }: Pick<SituationProps, 'onSelectNode' | 'onOpenJournal'> & {
  missionId: string
  seq: number
}) {
  const { t: translate } = useLocale()
  const [evidence, setEvidence] = useState<ConversationEntry | null>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void getMissionConversation(missionId, { before: seq + 1 }, signal).then(page => {
      if (!signal.aborted) setEvidence(page.missionId === missionId ? page.entries.find(entry => entry.seq === seq) ?? null : null)
    }).catch(() => { if (!signal.aborted) setEvidence(null) })
    return () => controller.abort()
  }, [missionId, seq])
  return <div className="pm-evidence">
    {evidence ? <ol><ConversationRecord entry={evidence} onSelectNode={onSelectNode} /></ol>
      : evidence === null ? <p role="alert">{translate('未能核对这条原始记录。', 'Could not verify this source record.')}</p>
      : <p role="status">{translate('正在核对原文…', 'Loading original…')}</p>}
    <button className="desk-link" onClick={onOpenJournal}>{translate('查看完整记录', 'Full history')}<ArrowUpRight size={14} /></button>
  </div>
}

function SourceLinks({ sequences, sourceKey, missionId, onOpenJournal, onSelectNode }: Pick<SituationProps, 'onSelectNode' | 'onOpenJournal'> & {
  sequences?: number[]
  sourceKey: string
  missionId: string
}) {
  const { t: translate } = useLocale()
  const [choice, setChoice] = useTabState<{ key: string; seq: number } | undefined>(`mission:${missionId}:coordinator-source`, undefined)
  const source = choice?.key === sourceKey ? choice.seq : undefined
  if (!sequences?.length) return null
  return <>
    <div className="pm-source-links"><FileSearch size={15} />{translate('依据', 'Sources')}
      {sequences.map(sequence => <button className="desk-link" key={sequence} aria-expanded={source === sequence}
        onClick={() => setChoice(source === sequence ? undefined : { key: sourceKey, seq: sequence })}>#{sequence}</button>)}
    </div>
    {source !== undefined && sequences.includes(source) && <SourceRecord key={source} missionId={missionId} seq={source} onSelectNode={onSelectNode} onOpenJournal={onOpenJournal} />}
  </>
}

function ManagedEntry({ entry, sourceMap, relays, cases, focus, onSelectEvidence, registerTrigger, onPreviewEvidence }: {
  entry: ConversationEntry
  sourceMap: Map<number, ConversationEntry>
  relays: RelayView[]
  cases?: NonNullable<ManagedSession['cases']>
  focus?: FocusTarget
  onSelectEvidence: (selection: EvidenceSelection) => void
  registerTrigger: (key: string, node: HTMLButtonElement | null) => void
  onPreviewEvidence?: (item?: { relay?: RelayView; seq?: number }) => void
}) {
  const { t: translate, locale } = useLocale()
  const { actor, kind, state, createdAt, body, topic, seq, evidenceSeqs } = entry
  const name = actor === 'human' ? translate('你', 'You') : actor === 'coordinator' ? translate('协调员', 'Coordinator')
    : actor === 'agent' ? entry.projectCode || entry.author : translate('系统记录', 'System')
  const label = kind === 'goal' ? translate('任务目标', 'Goal') : kind === 'delivery' ? translate('交付记录', 'Delivery record')
    : state === 'route' ? translate('项目分工', 'Assignment') : state === 'report' ? translate('进展汇报', 'Report')
    : state === 'ask' ? actor === 'human' ? translate('追问', 'Question') : translate('答复', 'Answer')
    : state === 'authorize' ? translate('计划授权', 'Plan authorization') : state === 'retry' ? translate('重试', 'Retry')
    : state === 'decision' || state === 'decide' ? translate('决策记录', 'Decision record')
    : state === 'error' ? translate('调用失败', 'Call failed') : ''
  return <li className="pm-entry" data-actor={actor} data-state={state} data-seq={seq}>
    <header><strong>{name}</strong><span>{label}</span>
      <time dateTime={createdAt} title={createdAt}>{formatTimestamp(createdAt, locale)}</time><code>#{seq}</code>
    </header>
    {topic && topic !== label && topic !== body && <h3>{topic}</h3>}
    <p>{body}</p>
    {!!evidenceSeqs?.length && <EntryEvidenceTags entry={entry} sourceMap={sourceMap} relays={relays} cases={cases}
      focus={focus} onSelect={onSelectEvidence} registerTrigger={registerTrigger} onPreview={onPreviewEvidence} />}
  </li>
}

type ActiveTakeover = ManagedTakeover & { active: NonNullable<ManagedTakeover['active']> }

function TakeoverDock({ draftKey, takeovers, takeover, busy, readOnly, sending, error, reading, onLatest, onSend, onTarget }: {
  draftKey: string
  takeovers: ActiveTakeover[]
  takeover: ActiveTakeover
  busy: boolean
  readOnly?: string
  sending: boolean
  error?: unknown
  reading: boolean
  onLatest: () => void
  onSend: (command: Extract<ManagedCommand, { kind: 'project_note' }>) => Promise<boolean>
  onTarget: (projectId: string) => void
}) {
  const { t: translate, locale } = useLocale()
  const [draft, setDraft] = useTabState(draftKey, '')
  const command = { kind: 'project_note' as const, projectId: takeover.projectId, token: takeover.active.token, text: draft.trim() }
  const canNote = !busy && !readOnly && !!command.text && command.text.length <= 2000
  const submit = async () => {
    if (!canNote) return
    if (await onSend(command)) {
      setDraft(current => current.trim() === command.text ? '' : current)
      onLatest()
    }
  }
  return <div className="pm-dock pm-takeover-dock" data-project={takeover.projectCode}>
    <div className="pm-status" role="status">
      <span>{translate(`已接管 ${takeover.projectCode} · 给项目的公开说明`, `Taken over ${takeover.projectCode} · public note`)}</span>
      {takeovers.length > 1 && takeovers.map(item => <button key={item.projectId} className="desk-link" aria-pressed={item.projectId === takeover.projectId}
        onClick={() => onTarget(item.projectId)}>{item.projectCode}</button>)}
      {reading && <button className="desk-link" onClick={onLatest}><ArrowDown size={15} />{translate('回到最新', 'Latest')}</button>}
    </div>
    {!!error && <p role="alert">{apiErrorMessage(error, locale)}</p>}
    {readOnly ? <p>{readOnly}</p> : <form onSubmit={event => { event.preventDefault(); void submit() }}>
      <textarea value={draft} onChange={event => setDraft(event.target.value)} maxLength={2000} rows={2} readOnly={sending}
        aria-label={translate(`给 ${takeover.projectCode} 的公开说明`, `Public note to ${takeover.projectCode}`)}
        placeholder={translate(`给 ${takeover.projectCode} 的公开补充说明，不会启动项目回合…`, `Public note to ${takeover.projectCode}; does not start a turn…`)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (canNote) void submit()
        }} />
      <footer><small>{translate('仅公开补充说明，不等于 Agent 已读或接受；向协调员提问已暂停', 'Public note only; not read or accepted yet · Coordinator chat is paused')} · {draft.length}/2000</small>
        <button className="desk-primary" disabled={!canNote} type="submit"><Send size={15} />{translate(`发送给 ${takeover.projectCode}`, `Send to ${takeover.projectCode}`)}</button>
      </footer>
    </form>}
  </div>
}

export function ManagedConversation(props: ManagedProps) {
  const { t: translate, locale } = useLocale()
  const { mission, snapshot, stale, approvals, onSelectNode, onOpenJournal, onOpenDecisions, onPlan, execute } = props
  const { session, loading, failed, sending, send, error, load } = useManagedSession(mission.id)
  const [showProjects, setShowProjects] = useState(false)
  const [noteTarget, setNoteTarget] = useState<string>()
  const [focus, setFocus] = useState<FocusTarget>()
  const [follow, setFollow] = useState<FollowTarget>()
  const [preview, setPreview] = useState<{ relayId?: string; seq?: number }>()
  const [origin, setOrigin] = useState<{ entrySeq: number; triggerKey: string }>()
  const triggers = useRef(new Map<string, HTMLButtonElement | null>())
  const activeTakeovers = (session?.takeovers ?? []).filter((item): item is ActiveTakeover => !!item.active)
  const activeTakeover = activeTakeovers.find(item => item.projectId === noteTarget) ?? activeTakeovers[0]
  const entries = session?.entries
  const job = session?.job
  const { sourceMap } = useSourceIndex(mission.id, entries)
  const relays = useMemo(() => buildRelays(session?.cases, snapshot?.messages), [session?.cases, snapshot?.messages])
  const focusedRelay = focus?.kind === 'relay' ? relays.find(item => item.caseId === focus.caseId) : undefined
  const focusEntrySeq = focus?.kind === 'entry' ? focus.seq : undefined
  const focusEntry = focus?.kind === 'entry' ? focus.entry : undefined
  const focusProjectCode = focus?.kind === 'project' ? focus.code : undefined
  const focusActive = focus !== undefined
  const selectedRelay = focusedRelay ?? (!focus && !follow ? relays[0] : undefined)
  const followRuns = snapshot?.turns ?? []
  const registerTrigger = (key: string, node: HTMLButtonElement | null) => {
    if (node) triggers.current.set(key, node)
    else triggers.current.delete(key)
  }
  const selectEvidence = ({ entrySeq, sourceSeq, relay, entry, triggerKey }: EvidenceSelection) => {
    setOrigin({ entrySeq, triggerKey })
    setFocus(relay ? { kind: 'relay', caseId: relay.caseId } : { kind: 'entry', seq: sourceSeq, entry })
  }
  const selectRelay = (caseId: string) => {
    setFocus({ kind: 'relay', caseId })
  }
  const selectMember = (code: string) => {
    const normalized = code.toUpperCase()
    setFocus(current => current?.kind === 'project' && current.code.toUpperCase() === normalized ? undefined : { kind: 'project', code: normalized })
  }
  const followAttempt = (attempt: { projectCode: string; runId: string; attempt: number; startedAt?: string }) => {
    const run = followRuns.find(item => item.id === attempt.runId && item.projectCode.toUpperCase() === attempt.projectCode.toUpperCase() &&
      (item.attempt ?? 1) === attempt.attempt)
    const projectId = run?.projectId ?? snapshot?.threads.find(thread => thread.projectCode.toUpperCase() === attempt.projectCode.toUpperCase())?.projectId
    if (!projectId) return
    const next: FollowTarget = run ? followTargetFromRun(run) : {
      projectCode: attempt.projectCode, projectId, runId: attempt.runId, attempt: attempt.attempt, startedAt: attempt.startedAt,
    }
    setFollow(next)
  }
  const stopFollow = () => setFollow(undefined)
  const switchFollow = (run: FollowRun) => setFollow(followTargetFromRun(run))
  const selectNode = (code: string, runId: string, attempt?: number) => {
    if (follow && !(code.toUpperCase() === follow.projectCode.toUpperCase() && runId === follow.runId &&
      (attempt ?? follow.attempt) === follow.attempt)) setFollow(undefined)
    onSelectNode(code, runId, attempt)
  }
  const returnToOrigin = () => {
    const current = origin
    setFocus(undefined)
    requestAnimationFrame(() => {
      if (current) triggers.current.get(current.triggerKey)?.focus({ preventScroll: true })
    })
  }
  const busy = props.busy || sending || failed === 'latest' || stale || !snapshot || !session
  const canceled = mission.status === 'canceled' || mission.phase === 'canceled'
  const decisions = canceled ? [] : session?.decisions ?? []
  const decisionPanel = useRef<HTMLElement>(null)
  const openDecisions = () => {
    setShowProjects(false)
    requestAnimationFrame(() => {
      decisionPanel.current?.scrollIntoView({ block: 'start' })
      decisionPanel.current?.focus({ preventScroll: true })
    })
  }
  const finalizing = pendingFinalizations(snapshot?.turns ?? [])[0]
  const delivery = snapshot?.delivery?.state ?? mission.deliveryState
  const headlineRelay = focusedRelay ?? relays[0]
  const headline = headlineRelay ? headlineRelay.status[locale === 'zh' ? 'zh' : 'en']
    : canceled ? translate('任务已取消，只保留公开记录。', 'Canceled. Public records remain available.')
      : translate('等待协调员下一步汇报。', 'Waiting for the coordinator’s next report.')
  const phase = canceled ? translate('任务已取消', 'Canceled') : finalizing?.finalization ? finalizationLabel(finalizing.finalization.state, locale)
    : mission.status === 'blocked' ? translate('任务受阻', 'Blocked') : delivery === 'accepted' ? translate('已签收', 'Signed off')
    : delivery === 'pending' ? translate('执行结束，待签收', 'Execution ended · Review delivery')
    : mission.phase === 'completed' ? translate('执行结束', 'Execution ended') : plainState(mission.phase, locale)
  const { viewport, reading, onScroll, latest } = useTimelineViewport(`mission:${mission.id}`, entries,
    `${job?.state}:${snapshot?.plan?.id}:${snapshot?.managedDigest}:${delivery}:${showProjects}:${decisions.length}`)
  const submit = async (command: ManagedCommand) => {
    if (busy || (command.kind === 'authorize' && approvals) || !canSendManaged(command, snapshot, session)) return false
    const accepted = await send(command)
    if (accepted) latest()
    return accepted
  }

  return <section className="pm-workspace" aria-label={translate('协调员主会话', 'Coordinator conversation')} data-projects={showProjects}>
    <div className="pm-columns">
    <div className="pm-center">
      <header className="pm-heading">
        <div><img width="40" height="40" src="/matrix-agent-mark.svg" alt="" /><h1>{translate(mission.name, mission.nameEn || mission.name)}</h1>
          <span>{phase}</span>
          <button className="desk-icon" disabled={!!loading || sending} aria-label={translate('刷新主会话', 'Refresh conversation')} onClick={() => load('latest')}><RefreshCw size={16} /></button>
        </div>
        <div className="pm-meta">
          {session && <code>{session.harness} · {session.harness === 'DSH' ? translate('本机配置', 'Local profile') : session.model || translate('默认模型', 'Default model')}</code>}
          {mission.dispatchHold && <span className="pm-warning">{translate('已暂缓新执行', 'New work on hold')}</span>}
          {!!decisions.length && <button className="desk-attention" onClick={openDecisions}><CircleAlert size={15} />{translate(`${decisions.length} 项待决策`, `${decisions.length} decisions`)}</button>}
          {approvals > 0 && <button className="desk-attention" onClick={onOpenDecisions}>{translate(`${approvals} 项风险审批`, `${approvals} approvals`)}</button>}
          <button className="desk-link pm-toggle" aria-expanded={showProjects} onClick={() => setShowProjects(!showProjects)}>
            <GitBranch size={15} />{showProjects ? translate('回到对话', 'Return to chat') : translate('项目现场', 'Activity')}
          </button>
        </div>
        {stale && <p role="status">{translate('正在重新同步任务。暂时只读。', 'Resyncing task. Read-only for now.')}</p>}
        {failed && <p role="alert">{failed === 'latest' ? translate('主会话同步失败，已保留上次记录。', 'Sync failed. Showing the last known conversation.')
          : translate('加载早期记录失败。', 'Could not load older entries.')}
          <button className="desk-link" disabled={!!loading} onClick={() => load(failed)}>{translate('重试', 'Retry')}</button>
        </p>}
        <p className="pm-headline-note"><Route size={14} aria-hidden="true" /><span>{headline}</span></p>
        <ManagedMemberBand codes={session?.selectedProjects ?? []} runs={followRuns} steps={snapshot?.steps ?? []}
          takeovers={session?.takeovers ?? []} selectedCode={focusProjectCode} onSelect={selectMember} />
      </header>
      <div className="pm-history desk-scroll" ref={viewport} onScroll={onScroll}>
        {!entries && !failed && <p role="status">{translate('正在读取主会话…', 'Loading conversation…')}</p>}
        {session?.hasMore && <button className="desk-link pm-earlier" disabled={!!loading || sending} onClick={() => load('earlier')}>
          <ArrowUp size={15} />{translate('加载更早对话', 'Load earlier messages')}
        </button>}
        <ol className="pm-timeline">{entries?.map(entry => <ManagedEntry key={entry.seq} entry={entry}
          sourceMap={sourceMap} relays={relays}
          cases={session?.cases} focus={focus} onSelectEvidence={selectEvidence} registerTrigger={registerTrigger}
          onPreviewEvidence={item => setPreview(item ? { relayId: item.relay?.caseId, seq: item.seq } : undefined)} />)}</ol>
        {snapshot && <ManagedPlan snapshot={snapshot} session={session} busy={busy} approvals={approvals} onSend={submit} onPlan={onPlan} />}
        {snapshot?.delivery && <DeliveryReview snapshot={snapshot} busy={busy || !!job || !!decisions.length} execute={execute} onPlan={onPlan} />}
        {!!decisions.length && <section className="pm-decisions" ref={decisionPanel} tabIndex={-1} aria-label={translate('待我决策', 'Decisions needed')}>
          {decisions.map(request => <ManagedDecisionCard key={request.id} missionId={mission.id} request={request}
            busy={busy || !!job} sending={sending} error={error} onSend={submit}>
            <SourceLinks missionId={mission.id} sourceKey={`decision:${request.id}`} sequences={request.evidenceSeqs} onOpenJournal={onOpenJournal} onSelectNode={onSelectNode} />
          </ManagedDecisionCard>)}
        </section>}
      </div>
      {decisions.length ? <div className="pm-dock pm-dock--decision" role="status">
        <strong>{translate('请先回应上方决策', 'Respond to the decision above first')}</strong>
        <p>{translate('正式决策使用独立编辑器；处理完成或拒绝前，不启用普通追问输入。', 'Formal decisions use their own editor; regular questions stay closed until it is resolved.')}</p>
      </div> : activeTakeover ? <TakeoverDock key={activeTakeover.projectId} draftKey={`mission:${mission.id}:takeover-note:${activeTakeover.projectId}`}
        takeovers={activeTakeovers} takeover={activeTakeover} busy={busy} sending={sending} error={error} reading={reading} onLatest={latest}
        onTarget={setNoteTarget} onSend={submit}
        readOnly={canceled ? translate('任务已取消，主会话只读。', 'Canceled. Conversation is read-only.') : undefined} />
        : <CoordinatorDock draftKey={`mission:${mission.id}:coordinator-draft`} busy={busy} sending={sending} error={error} job={job}
          readOnly={canceled ? translate('任务已取消，主会话只读。', 'Canceled. Conversation is read-only.') : undefined}
          reading={reading} onLatest={latest} selectedProjects={session?.selectedProjects ?? []}
          canSend={command => canSendManaged(command, snapshot, session)} onSend={send} />}
    </div>
    <ManagedSituation {...props} busy={busy} session={session} sending={sending} onSend={submit} stale={stale}
      relays={relays} focusRelay={selectedRelay} focusEntrySeq={focusEntrySeq} focusActive={focusActive}
      focusEntry={focusEntry}
      focusProjectCode={focusProjectCode} onSelectProject={selectMember} onSelectNode={selectNode}
      follow={follow} onFollowAttempt={followAttempt} onStopFollow={stopFollow} onSwitchFollow={switchFollow}
      previewRelayId={preview?.relayId} previewSeq={preview?.seq}
      canReturnOrigin={focusActive && !!origin} onReturnOrigin={returnToOrigin} onSelectRelay={selectRelay} />
    </div>
  </section>
}
