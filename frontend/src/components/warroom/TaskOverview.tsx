import {
  ArrowUpRight, Check, ChevronRight, CircleCheck, CircleDashed, CirclePause, Copy, Download,
  FolderGit2, ListChecks, MessageCircle, MessagesSquare, Rewind, UserRound,
} from 'lucide-react'
import { useState } from 'react'
import { useLocale } from '../../LocaleContext'
import { copyText } from '../../desktop'
import type { CollaborationSnapshot, Mission, MissionAction } from '../../types'
import { formatClock, formatElapsed } from '../../utils'
import { DeliveryReview, TurnHistory, type ExecuteAction } from './MissionProgress'
import { PHASES, phaseIndex, type PositionedNode } from './orbitLayout'
import { plainState } from './plainLanguage'
import { TaskIcon } from './WarRoomSidebar'
import { RoomSummary, type InterventionProps } from './CollaborationRoom'
import { isStartAction, MissionDispatch, stepLabel } from './MissionDispatch'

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
  onSelectNode: (code: string, runId?: string) => void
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
  const current = phaseIndex(phase)
  const nextActions = actions.filter(action => !isStartAction(action) && !['new_task', 'open_messages', 'export_brief', 'replay', 'accept_delivery', 'rework_delivery'].includes(action.kind))
  const turns = (snapshot?.turns ?? []).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))
  const running = mission.runningTurns ?? turns.filter(turn => turn.state === 'running').length
  const queued = mission.queuedTurns ?? turns.filter(turn => turn.state === 'queued').length
  const stages = ['analysis', 'align', 'work', 'verify']
  const duration = (i: number) => {
    const runs = turns.filter(run => run.turnKind && run.turnKind === stages[i])
    if (!runs.length) return null
    const total = runs.reduce((sum, run) => sum + run.elapsedSeconds, 0)
    return <small title={t('本阶段所有仓库回合累计耗时', 'Combined duration across repositories')}>{total ? formatElapsed(total) : t('<1 秒', '<1s')}</small>
  }
  const invoke = (kind: MissionAction['kind'], otherwise: () => void) => {
    const action = actions.find(a => a.kind === kind && a.enabled)
    if (action) onAction(action)
    else otherwise()
  }
  return <div className="desk-scroll">
    <article className="task-summary desk-enter">
      <div className="task-meta"><span className="mono">{mission.code}</span><i />{intentLabel}<i />
        <span className="task-phase" data-state={phase}><TaskIcon mission={mission} />{phaseLabel}</span>
        {snapshot && <span className="task-turn-counts">{t(`${running} 回合运行中 · ${queued} 回合排队中`, `${running} running · ${queued} queued`)}</span>}
      </div>
      <h1>{title}</h1>
      {mission.brief && mission.brief !== title && <MessageBody body={mission.brief} />}
      <div className="task-toolbar">
        {attention > 0 && <button className="desk-attention" onClick={onOpenDecisions}><CirclePause size={16} />{t(`${attention} 项待处理`, `${attention} pending`)}</button>}
        {nextActions.map(a => <button key={a.id} className={a.tone === 'primary' ? 'desk-primary' : 'desk-outlined'}
          disabled={busy || !a.enabled} title={t(a.reason, a.reasonEn)} onClick={() => onAction(a)}>{t(a.label, a.labelEn)}</button>)}
        <button className="desk-outlined" onClick={onOpenCoordinator}><ListChecks size={16} />{t('计划与详情', 'Plan & details')}</button>
        <button className="desk-quiet" onClick={() => invoke('export_brief', onExport)}><Download size={15} />{t('导出简报', 'Export brief')}</button>
        {onReplay && <button className="desk-quiet" onClick={() => invoke('replay', onReplay)}><Rewind size={15} />{t('回放协作', 'Replay')}</button>}
        {!ask && branches.length > 0 && <button className="desk-quiet" onClick={() => void copyText(branches.join('\n')).then(() => onNotify(t('分支已复制', 'Branches copied')))}><Copy size={14} />{t('复制分支', 'Copy branches')}</button>}
      </div>
      <MissionDispatch mission={mission} snapshot={snapshot} busy={busy} onControl={onControl} onAction={onAction} />
      {!ask && phase !== 'canceled' && mission.intent === 'build' && <button className="task-stages" onClick={onOpenCoordinator}>
        {PHASES.map((step, i) => <span key={step.key} data-done={i < current || phase === 'completed'} data-now={i === current && phase !== 'draft' && phase !== 'completed'}>
          {i < current || phase === 'completed' ? <Check size={13} /> : <i />}
          <strong>{phase === 'planned' && step.key === 'implementing' ? t('待执行', 'Ready') : t(step.zh, step.en)}{duration(i)}</strong>
        </span>)}
      </button>}
      {!ask && <RoomSummary snapshot={snapshot} open={onOpenRoom} />}
      {snapshot?.delivery && <DeliveryReview key={actions.find(a => a.kind === 'rework_delivery')?.id ?? snapshot.delivery.state}
        snapshot={snapshot} busy={busy} execute={execute} onPlan={onOpenCoordinator} />}
      <div className="task-grid">
        <div className="task-stream">
          {!ask && (snapshot?.plan || steps.length > 0) && <section className="desk-panel task-plan">
            <header><h2>{t('执行计划', 'Implementation plan')}</h2><span className="desk-number">{steps.filter(s => s.state === 'done').length}/{steps.length}</span>
              <button className="desk-link" onClick={onOpenCoordinator}>{t('详情', 'Details')}<ArrowUpRight size={14} /></button>
            </header>
            {snapshot?.plan?.summary && <MessageBody body={snapshot.plan.summary} />}
            {steps.slice(0, 5).map(s => <button key={s.id} className="task-step" onClick={onOpenCoordinator}>
              {s.state === 'done' ? <CircleCheck size={15} className="is-good" /> : <CircleDashed size={15} />}<span>{s.title}</span><code>{s.projectCode}</code><small>{stepLabel(s, snapshot, locale)}</small>
            </button>)}
          </section>}
          {!ask && <TurnHistory runs={turns} onInspect={onSelectNode} />}
          <section className="desk-panel task-feed">
            <header><h2>{ask ? t('仓库回复', 'Repository replies') : t('协作动态', 'Activity')}</h2>
              <span className="desk-number">{ask ? replies.length : messages.length}{snapshot?.hasEarlierMessages ? '+' : ''}</span>
              <button className="desk-link" onClick={() => invoke('open_messages', onOpenMessages)}>{t('全部消息', 'All messages')}<ArrowUpRight size={14} /></button>
            </header>
            {!feed.length && <div className="desk-no-events" role="status"><MessagesSquare size={23} />{!snapshot ? t('正在同步任务…', 'Syncing task…') : ask ? t('尚未收到仓库回复', 'No replies yet') : t('还没有协作消息', 'No updates yet')}</div>}
            {feed.map(m => {
              const from = m.threadId && m.authorType !== 'human' ? thread.get(m.threadId) : undefined
              const destination = m.toProjectCode ?? (m.toThreadId ? thread.get(m.toThreadId)?.n.code : undefined)
              return <div className="task-entry" key={m.id}>
                <span className="repo-icon" data-tint={from ? from.i % 4 : 3}>{from ? <FolderGit2 size={16} /> : <UserRound size={16} />}</span>
                <div><div className="task-byline"><strong>{from?.n.name || (m.authorType === 'human' ? t('你', 'You') : t('协调员', 'Coordinator'))}</strong>
                  {from && <code>{from.n.code}</code>}{destination && <code>→ {destination}</code>}<time>{formatClock(new Date(m.createdAt))}</time></div>
                  <MessageBody body={m.body} />
                  {from && <button className="task-reply" onClick={() => onOpenRepoChat(from.n.code)}><MessageCircle size={13} />{t('单独对话', 'Chat')}</button>}
                </div>
              </div>
            })}
          </section>
        </div>
        <section className="desk-panel task-agents" aria-label={t('仓库进度', 'Repository status')}>
          <header><h2>{t('仓库进度', 'Repository status')}</h2><span className="desk-number">{nodes.length}</span></header>
          {nodes.map((n, i) => <button className="task-repo" key={n.code} title={t('点击查看仓库详情', 'Inspect repository')} onClick={() => onSelectNode(n.code)}>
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
