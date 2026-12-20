import {
  ArrowUpRight, Check, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CirclePause, Copy, Download,
  FolderGit2, ListChecks, MessageCircle, MessagesSquare, Rewind, UserRound,
} from 'lucide-react'
import { useId, useState } from 'react'
import { useLocale } from '../../LocaleContext'
import { copyText } from '../../desktop'
import { stationHash } from '../../state/stationRoute'
import { useTabState } from '../../state/useTabState'
import type { CollaborationSnapshot, Mission, MissionAction, Run } from '../../types'
import { formatClock, formatElapsed, formatTimestamp } from '../../utils'
import { DeliveryReview, TurnHistory, type ExecuteAction } from './MissionProgress'
import { PHASES, nodeToneFromState, phaseIndex, type PositionedNode } from './orbitLayout'
import { plainState, plainTurn } from './plainLanguage'
import { TaskIcon } from './WarRoomSidebar'
import { RoomSummary, type InterventionProps } from './CollaborationRoom'
import { isStartAction, MissionDispatch, stepLabel } from './MissionDispatch'
import { RunFinalizationBadge } from './RunFinalizationStatus'
import {
  agentResponse,
  answerRoundCollected,
  answerRoundRows,
  answerTargetLabel,
  finalizationNeedsAttention,
  finalizationTarget,
  pendingFinalizations,
} from './finalizationModel'

interface Props extends Pick<InterventionProps, 'onControl'> {
  mission: Mission
  snapshot: CollaborationSnapshot | null
  nodes: PositionedNode[]
  intentLabel: string
  busy: boolean
  attention: number
  onAction: (action: MissionAction) => void
  onOpenRoom: () => void
  onOpenCoordinator: () => void
  onOpenMessages: () => void
  onOpenDecisions: () => void
  onOpenRepoChat: (code: string) => void
  onSelectNode: (code: string, runId?: string, attempt?: number) => void
  execute: ExecuteAction
  onNotify: (message: string) => void
  onExport: () => void
  onReplay?: () => void
}

function MessageBody({ body }: { body: string }) {
  const { t } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const long = body.length > 420 || body.split('\n').length > 7
  return <>
    <p>{long && !expanded ? `${body.slice(0, 420).split('\n').slice(0, 7).join('\n').trimEnd()}…` : body}</p>
    {long && <button className="desk-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t('收起', 'Collapse') : t('展开全文', 'Read more')}</button>}
  </>
}

function PendingResults({ runs }: { runs: Run[] }) {
  const { t, locale } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const titleId = useId()
  const retrying = runs.some(finalizationNeedsAttention)
  return <section className="task-finalizations" data-retrying={retrying} aria-labelledby={titleId}>
    <h2 id={titleId} aria-live="polite">{t(`${runs.length} 个回合的结果尚未归档`, `${runs.length} ${runs.length === 1 ? 'turn' : 'turns'} awaiting finalization`)}</h2>
    {retrying && <small>{t('系统会自动重试。也可打开回合手动重试归档，不会重新运行 Agent。', 'Matrix Agent retries automatically. Open a turn to retry finalization without rerunning the agent.')}</small>}
    {(expanded ? runs : runs.slice(0, 3)).map(run => {
      const target = finalizationTarget(run)
      const response = agentResponse(run, locale)
      const next = run.finalization?.nextRetryAt
      return <div key={`${run.id}:${run.attempt}`} className="task-finalization">
        <strong>{run.projectCode} · {plainTurn(run.turnKind, locale)}</strong>
        <code>{run.id} / {run.attempt ?? '—'}</code>
        <RunFinalizationBadge run={run} />
        {next && <time dateTime={next}>{t('下次重试', 'Next retry')} {formatTimestamp(next, locale)}</time>}
        {target && <a className="desk-link" href={stationHash(target)} aria-label={t(
          `查看 ${run.projectCode} 回合 ${run.id} 第 ${run.attempt} 次尝试的结果与归档状态`,
          `Inspect results and finalization for ${run.projectCode} turn ${run.id}, attempt ${run.attempt}`,
        )}>
          {finalizationNeedsAttention(run) ? t('查看结果与重试选项', 'Results & retry options') : t('查看回合', 'Inspect turn')}<ArrowUpRight size={14} />
        </a>}
        {run.finalization?.lastError && <p className="ins-warn">{run.finalization.lastError}</p>}
        {response && <MessageBody body={response} />}
      </div>
    })}
    {runs.length > 3 && <button type="button" className="desk-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('收起', 'Collapse') : t(`另有 ${runs.length - 3} 个回合`, `Show ${runs.length - 3} more`)}
    </button>}
  </section>
}

function AskResultBoard({ snapshot, onSelectNode }: Pick<Props, 'snapshot' | 'onSelectNode'>) {
  const { t, locale } = useLocale()
  const answerRound = snapshot?.answerRound
  if (!snapshot || !answerRound) {
    return <section className="task-answer-board" aria-label={t('仓库回复状态', 'Repository reply status')}>
      <header><h2>{t('仓库回复状态', 'Repository reply status')}</h2></header>
      <p className="task-answer-board__empty" role="status">
        {!snapshot
          ? t('正在同步任务…', 'Syncing task…')
          : t('等待首次派发', 'Waiting for first dispatch')}
      </p>
    </section>
  }
  const rows = answerRoundRows(answerRound, snapshot.turns, locale)
  const collected = answerRoundCollected(answerRound)
  return <section className="task-answer-board" aria-label={t('仓库回复状态', 'Repository reply status')}>
    <header>
      <h2>{t('仓库回复状态', 'Repository reply status')}</h2>
      {rows.length > 0 && <small aria-live="polite">{t(`首轮已收到 ${collected}/${rows.length} 份回复`, `First round: ${collected}/${rows.length} replies`)}</small>}
    </header>
    {rows.length === 0
      ? <p className="task-answer-board__empty" role="status">{t('当前任务没有需要回复的仓库。', 'This task has no repositories to answer.')}</p>
      : <div className="task-answer-grid">
        {rows.map(({ target, run, reason }) => {
          const identity = run?.id ?? target.runId
          const attempt = run?.attempt ?? target.attempt
          const content = <>
            <span className="task-answer-card__head">
              <strong>{target.projectCode}</strong>
              <span>{answerTargetLabel(target.state, locale)}</span>
            </span>
            {run && <RunFinalizationBadge run={run} />}
            {target.state !== 'answered' && <p>{reason}</p>}
            {identity && <code>{identity} / {attempt ?? '—'}</code>}
          </>
          return target.runId
            ? <button type="button" className="task-answer-card" data-state={target.state} data-interactive="true"
              key={`${target.threadId}:${target.projectId}`} onClick={() => onSelectNode(target.projectCode, target.runId, target.attempt)}>
              {content}
            </button>
            : <div className="task-answer-card" data-state={target.state} data-interactive="false"
              key={`${target.threadId}:${target.projectId}`}>
              {content}
            </div>
        })}
      </div>}
  </section>
}

function AnalysisResults({ snapshot, onSelectNode }: Pick<Props, 'snapshot' | 'onSelectNode'>) {
  const { t, locale } = useLocale()
  if (!snapshot) return null
  const { mission, turns } = snapshot
  const { candidates, reports, state, reason, plan } = mission.analysis
  if (!candidates.length || (mission.intent === 'build' && mission.phase !== 'analyzing' && state !== 'blocked')) return null
  const received = reports.filter(report => report.state === 'reported' || report.state === 'skipped').length
  return <section className="task-answer-board" aria-label={t('仓库分析结果', 'Repository findings')}>
    <header>
      <h2>{t('仓库分析结果', 'Repository findings')}</h2>
      <small aria-live="polite">{t(`已收到 ${received}/${candidates.length} 份报告`, `${received}/${candidates.length} reports`)}</small>
    </header>
    {state === 'blocked' && reason && <p className="ins-warn">{reason}</p>}
    {plan?.warnings.map(warning => <p key={warning} className="ins-warn">{warning}</p>)}
    {candidates.map(({ projectCode }) => {
      const report = reports.find(item => item.projectCode.toUpperCase() === projectCode.toUpperCase())
      const active = turns.find(turn => turn.turnKind === 'analysis' && turn.projectCode === projectCode &&
        ['running', 'queued', 'paused', 'waiting', 'blocked'].includes(turn.state))
      const runId = active?.id ?? report?.runId
      const run = active ?? turns.find(turn => turn.id === runId)
      const details = !active && report ? [...report.risks, ...report.questions] : []
      return <div className="task-finding" key={projectCode}>
        <div><strong>{projectCode}</strong>
          {run && <RunFinalizationBadge run={run} />}
          {runId && <button type="button" className="desk-link" onClick={() => onSelectNode(projectCode, runId, run?.attempt)}>
            {t('查看回合', 'Inspect turn')}<ArrowUpRight size={14} /></button>}
        </div>
        <MessageBody body={active ? plainState(active.state, locale) : report?.summary || t('尚未收到报告', 'No report received yet')} />
        {details.length > 0 && <details><summary>{t(`风险与待确认问题（${details.length}）`, `Risks and questions (${details.length})`)}</summary>
          {details.map((detail, index) => <p key={index}>{detail}</p>)}</details>}
      </div>
    })}
  </section>
}

const phaseTurns = { analyzing: 'analysis', aligning: 'align', implementing: 'work', verifying: 'verify', completed: undefined } as const

function MissionPhases({ mission, turns, snapshot, onSelectNode, onOpenCoordinator }: Pick<Props, 'mission' | 'snapshot' | 'onSelectNode' | 'onOpenCoordinator'> & { turns: Run[] }) {
  const { t: translate, locale } = useLocale()
  const [expanded, setExpanded] = useState<number>()
  const [previewed, setPreviewed] = useState<number>()
  const detailId = useId()
  const current = phaseIndex(mission.phase)
  const delivery = snapshot?.delivery?.state ?? mission.deliveryState
  const stages = PHASES.map((stage, index) => {
    const kind = phaseTurns[stage.key]
    const runs = kind ? turns.filter(turn => turn.turnKind === kind) : []
    const elapsed = runs.reduce((sum, turn) => sum + turn.elapsedSeconds, 0)
    const done = index < current || (stage.key === 'completed' && delivery === 'accepted')
    const active = index === current && mission.phase !== 'draft' && !done
    const name = mission.phase === 'planned' && stage.key === 'implementing' ? translate('待执行', 'Ready') : translate(stage.zh, stage.en)
    const note = delivery === 'accepted' ? translate('已签收', 'Accepted') : delivery === 'pending' ? translate('待签收', 'Pending')
      : delivery === 'reworking' ? translate('返工中', 'Rework') : translate('未签收', 'Unsigned')
    const duration = elapsed ? formatElapsed(elapsed) : translate('<1 秒', '<1s')
    const value = !kind ? note : runs.length ? duration : '—'
    return { name, runs, done, active, value, key: stage.key }
  })
  const selectedIndex = previewed ?? expanded
  const selected = selectedIndex === undefined ? undefined : stages[selectedIndex]
  const activate = (index: number) => {
    setPreviewed(undefined)
    setExpanded(expanded === index ? undefined : index)
  }
  return <section className="mission-phases" aria-label={translate('任务阶段', 'Mission phases')} onKeyDown={event => {
    if (event.key !== 'Escape' || !selected || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    const restoreIndex = expanded ?? previewed
    setPreviewed(undefined)
    setExpanded(undefined)
    event.currentTarget.querySelectorAll<HTMLButtonElement>('.mission-phase-strip button')[restoreIndex ?? current]?.focus({ preventScroll: true })
  }}>
    <div className="mission-phase-strip" onKeyDown={event => {
      const buttons = [...event.currentTarget.querySelectorAll('button')]
      const index = buttons.indexOf(event.target as HTMLButtonElement)
      const next = { ArrowRight: (index + 1) % buttons.length, ArrowLeft: (index + buttons.length - 1) % buttons.length,
        Home: 0, End: buttons.length - 1 }[event.key]
      if (event.key === 'Enter' && index >= 0 && !event.altKey && !event.metaKey && !event.ctrlKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        activate(index)
        return
      }
      if (index < 0 || next === undefined || event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
      event.preventDefault()
      buttons[next].focus()
      setPreviewed(next)
    }}>
      {stages.map((stage, index) => <button key={stage.key} data-phase={stage.key} data-done={stage.done}
        data-wait={stage.active && (mission.phase === 'planned' || !!mission.dispatchHold || delivery === 'pending')}
        data-preview={previewed === index} aria-current={stage.active ? 'step' : undefined} aria-expanded={selectedIndex === index}
        aria-controls={selectedIndex === index ? detailId : undefined} onClick={() => activate(index)}>
        <span aria-hidden="true">{stage.done ? <Check size={14} /> : String(index + 1).padStart(2, '0')}</span>
        <strong>{stage.name}</strong><ChevronDown size={14} />
        <small title={stage.runs.length ? translate('本阶段所有仓库回合累计耗时', 'Combined duration across repositories') : undefined}>{stage.value}</small>
      </button>)}
    </div>
    {selected && <div className="mission-phase-detail" data-preview={previewed !== undefined} key={selected.key} id={detailId}>
      <header><strong>{selected.name}</strong>
        <small>{selected.key === 'completed' ? selected.value : translate(`${selected.runs.length} 个回合`, `${selected.runs.length} turns`)}</small>
        <button className="desk-link" onClick={onOpenCoordinator}>{translate('查看计划详情', 'Inspect plan')}<ArrowUpRight size={14} /></button>
      </header>
      {selected.key === 'completed' ? <p>{snapshot?.deliveryEvidence
        ? `${translate('证据修订', 'Evidence revision')} · ${snapshot.deliveryEvidence.revision}`
        : translate('暂无可核对的交付修订。', 'No evidence revision available.')}</p>
        : !snapshot ? <p>{translate('正在同步任务…', 'Syncing task…')}</p> : !selected.runs.length
          ? <p>{translate('当前记录中没有该阶段的回合。', 'No turns for this phase in the current snapshot.')}</p>
          : selected.runs.map(turn => <button className="mission-phase-run" key={`${turn.id}:${turn.attempt}`} onClick={() => onSelectNode(turn.projectCode, turn.id)}>
            <strong>{turn.projectCode}</strong><code>{turn.id} / {turn.attempt ?? '—'}</code>
            <span className="desk-state" data-state={turn.state === 'queued' ? 'warn' : nodeToneFromState(turn.state)}><i />{plainState(turn.state, locale)}</span>
            <RunFinalizationBadge run={turn} />
            <ArrowUpRight size={14} />
          </button>)}
    </div>}
  </section>
}

export function TaskOverview({
  mission, snapshot, nodes, intentLabel, busy, attention, onAction, onControl,
  onOpenRoom, onOpenCoordinator, onOpenMessages, onOpenDecisions, onOpenRepoChat, onSelectNode, onNotify,
  onExport, onReplay, execute,
}: Props) {
  const { t, locale } = useLocale()
  const phase = mission.phase ?? 'draft'
  const title = locale === 'zh' ? mission.name : mission.nameEn || mission.name
  const ask = mission.intent === 'ask'
  const phaseLabel = mission.deliveryState === 'pending' ? t('执行完成，待确认', 'Complete, awaiting sign-off')
    : phase === 'implementing' ? t('实施阶段', 'Implementation phase')
    : ask && phase === 'analyzing' ? t('等待回复', 'Awaiting replies') : plainState(phase, locale)
  const actions = snapshot?.actions ?? []
  const steps = snapshot?.steps ?? []
  const messages = snapshot?.messages ?? []
  const replies = messages.filter(m => m.authorType === 'agent')
  const updates = ask ? replies : messages
  const feed = Array.from({ length: Math.min(8, updates.length) }, (_, index) => updates[updates.length - 1 - index]!)
  const branches = nodes.filter(n => n.run?.branch).map(n => `${n.code}: ${n.run!.branch}`)
  const status = (n: PositionedNode) => n.alertCount ? t(`${n.alertCount} 项待处理`, `${n.alertCount} pending`) : n.statusLabel
  const thread = new Map(nodes.map((n, i) => [n.thread?.id, { n, i }]))
  const [preview, setPreview] = useState('')
  const [recipient] = useTabState(`mission:${mission.id}:recipient`, 'ALL')
  const highlight = (code: string) => ({
    'data-peer': preview === code,
    'data-recipient': recipient !== 'ALL' && recipient === code,
    onPointerEnter: () => setPreview(code), onPointerLeave: () => setPreview(''),
    onFocus: () => setPreview(code), onBlur: () => setPreview(''),
  })
  const nextActions = actions.filter(action => !isStartAction(action) && !['new_task', 'open_messages', 'export_brief', 'replay', 'accept_delivery', 'rework_delivery'].includes(action.kind)
    && !(mission.managed && ['open_repo_chat', 'start_analysis', 'start_research'].includes(action.kind)))
  const recovery = nextActions.find(action => ['resume_analysis', 'retry_answers', 'continue_mission'].includes(action.kind))
  const turns = (snapshot?.turns ?? []).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))
  const pending = pendingFinalizations(turns)
  const answerFinalizing = snapshot?.answerRound?.targets.some(target => target.state === 'finalizing') ?? false
  const running = mission.runningTurns ?? turns.filter(turn => turn.state === 'running').length
  const queued = mission.queuedTurns ?? turns.filter(turn => turn.state === 'queued').length
  const finalizing = pending.length > 0 && !running && !queued
  const incomplete = mission.status === 'blocked' && phase === 'analyzing'
  const invoke = (kind: MissionAction['kind'], otherwise: () => void) => {
    const action = actions.find(a => a.kind === kind && a.enabled)
    if (action) onAction(action)
    else otherwise()
  }
  return <div className="desk-scroll">
    <article className="task-summary desk-enter">
      <div className="task-meta"><span className="mono">{mission.code}</span><i />{intentLabel}<i />
        <span className="task-phase" data-state={finalizing ? 'finalizing' : phase}>{finalizing
          ? <><CircleDashed size={15} />{t('结果待归档', 'Awaiting finalization')}</>
          : <><TaskIcon mission={mission} />{incomplete ? t('结果未收齐', 'Results incomplete') : phaseLabel}</>}</span>
        {snapshot && <span className="task-turn-counts">{t(`${running} 回合运行中 · ${queued} 回合排队中`, `${running} running · ${queued} queued`)}</span>}
      </div>
      <h1>{title}</h1>
      {pending.length > 0 && <PendingResults runs={pending} />}
      {mission.brief && mission.brief !== title && <MessageBody body={mission.brief} />}
      {recovery && recovery.kind !== 'resume_analysis' && <p role="status" className="task-recovery-reason">{t(recovery.reason, recovery.reasonEn)}</p>}
      <div className="task-toolbar">
        {attention > 0 && <button className="desk-attention" onClick={onOpenDecisions}><CirclePause size={16} />{t(`${attention} 项待处理`, `${attention} pending`)}</button>}
        {nextActions.map(a => <button key={a.id} className={a.tone === 'primary' ? 'desk-primary' : 'desk-outlined'}
          disabled={busy || !a.enabled} title={t(a.reason, a.reasonEn)} onClick={() => onAction(a)}>{t(a.label, a.labelEn)}</button>)}
        <button className="desk-outlined" onClick={onOpenCoordinator}><ListChecks size={16} />{t('计划与详情', 'Plan & details')}</button>
        <button className="desk-quiet" onClick={() => invoke('export_brief', onExport)}><Download size={15} />{t('导出简报', 'Export brief')}</button>
        {onReplay && <button className="desk-quiet" onClick={() => invoke('replay', onReplay)}><Rewind size={15} />{t('回放协作', 'Replay')}</button>}
        {!ask && branches.length > 0 && <button className="desk-quiet" onClick={() => void copyText(branches.join('\n')).then(() => onNotify(t('分支已复制', 'Branches copied')))}><Copy size={14} />{t('复制分支', 'Copy branches')}</button>}
      </div>
      {ask ? <AskResultBoard snapshot={snapshot} onSelectNode={onSelectNode} />
        : <AnalysisResults snapshot={snapshot} onSelectNode={onSelectNode} />}
      <MissionDispatch mission={mission} snapshot={snapshot} busy={busy} onControl={onControl} onAction={onAction} />
      {phase !== 'canceled' && mission.intent === 'build' && <MissionPhases mission={mission} turns={turns} snapshot={snapshot}
        onSelectNode={onSelectNode} onOpenCoordinator={onOpenCoordinator} />}
      {!ask && <RoomSummary snapshot={snapshot} open={onOpenRoom} />}
      {snapshot?.delivery && <DeliveryReview
        snapshot={snapshot} busy={busy} execute={execute} onPlan={onOpenCoordinator} />}
      <div className="task-grid">
        <div className="task-stream">
          {!ask && (snapshot?.plan || steps.length > 0) && <section className="desk-panel task-plan">
            <header><h2>{t('执行计划', 'Implementation plan')}</h2><span className="desk-number">{steps.filter(s => s.state === 'done').length}/{steps.length}</span>
              <button className="desk-link" onClick={onOpenCoordinator}>{t('详情', 'Details')}<ArrowUpRight size={14} /></button>
            </header>
            {snapshot?.plan?.summary && <MessageBody body={snapshot.plan.summary} />}
            {steps.slice(0, 5).map(s => <button key={s.id} className="task-step" {...highlight(s.projectCode)} onClick={onOpenCoordinator}>
              {s.state === 'done' ? <CircleCheck size={15} className="is-good" /> : <CircleDashed size={15} />}<span>{s.title}</span><code>{s.projectCode}</code><small>{stepLabel(s, snapshot, locale)}</small>
            </button>)}
          </section>}
          {!ask && <TurnHistory runs={turns} onInspect={onSelectNode} />}
          <section className="desk-panel task-feed">
            <header><h2>{ask ? t('仓库回复', 'Repository replies') : t('协作动态', 'Activity')}</h2>
              <span className="desk-number">{ask ? replies.length : messages.length}{snapshot?.hasEarlierMessages ? '+' : ''}</span>
              <button className="desk-link" onClick={() => invoke('open_messages', onOpenMessages)}>{t('全部消息', 'All messages')}<ArrowUpRight size={14} /></button>
            </header>
            {!feed.length && <div className="desk-no-events" role="status"><MessagesSquare size={23} />{!snapshot ? t('正在同步任务…', 'Syncing task…')
              : ask && (pending.length || answerFinalizing) ? t('回复尚未归档，请查看上方回合。', 'Replies are not finalized yet. See the turns above.')
              : ask ? t('尚未收到仓库回复', 'No replies yet') : t('还没有协作消息', 'No updates yet')}</div>}
            {feed.map(m => {
              const from = m.threadId && m.authorType !== 'human' ? thread.get(m.threadId) : undefined
              const destination = m.toProjectCode ?? (m.toThreadId ? thread.get(m.toThreadId)?.n.code : undefined)
              return <div className="task-entry" key={m.id}>
                <span className="repo-icon" data-tint={from ? from.i % 4 : 3}>{from ? <FolderGit2 size={16} /> : <UserRound size={16} />}</span>
                <div><div className="task-byline"><strong>{from?.n.name || (m.authorType === 'human' ? t('你', 'You') : t('协调员', 'Coordinator'))}</strong>
                  {from && <code>{from.n.code}</code>}{destination && <code>→ {destination}</code>}<time>{formatClock(new Date(m.createdAt))}</time></div>
                  <MessageBody body={m.body} />
                  {!mission.managed && from && <button className="task-reply" onClick={() => onOpenRepoChat(from.n.code)}><MessageCircle size={13} />{t('单独对话', 'Chat')}</button>}
                </div>
              </div>
            })}
          </section>
        </div>
        <section className="desk-panel task-agents" aria-label={t('仓库进度', 'Repository status')}>
          <header><h2>{t('仓库进度', 'Repository status')}</h2><span className="desk-number">{nodes.length}</span></header>
          {nodes.map((n, i) => <button className="task-repo" key={n.code} {...highlight(n.code)} title={t('点击查看仓库详情', 'Inspect repository')} onClick={() => onSelectNode(n.code)}>
            <span className="repo-icon" data-tint={i % 4}><FolderGit2 size={17} /></span>
            <span><strong>{n.name}</strong><code>{n.code}</code></span>
            <span className="desk-state" data-state={n.tone}><i />{status(n)}</span><ChevronRight size={14} />
            {(n.tone !== 'done' || n.diffSummary) && <small>{/^\d+\/\d+$/.test(n.diffSummary)
              ? n.run?.state === 'queued' ? n.activity : t(`已完成 ${n.diffSummary} 步`, `${n.diffSummary} steps complete`) : n.diffSummary || n.activity}</small>}
          </button>)}
        </section>
      </div>
    </article>
  </div>
}
