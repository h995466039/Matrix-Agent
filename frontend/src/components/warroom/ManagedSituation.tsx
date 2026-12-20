import { useState } from 'react'
import { ArrowUpRight, BookOpenText, Radio, Route, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { canSendManaged } from '../../state/managedSession'
import type { CollaborationSnapshot, ConversationEntry, ManagedCommand, ManagedSession, Mission, MissionAction } from '../../types'
import { formatTimestamp } from '../../utils'
import type { InterventionProps } from './CollaborationRoom'
import { projectLinks } from './managedRelations'
import { MissionDispatch, stepLabel } from './MissionDispatch'
import { FollowPanel } from './FollowPanel'
import type { FollowRun, FollowTarget } from './followModel'
import { plainState, plainTurn, runSummary } from './plainLanguage'
import { RelayFocusPanel, RelayTag } from './RelayFocus'
import type { RelayView } from './relayModel'
import { RunFinalizationBadge } from './RunFinalizationStatus'

export interface SituationProps extends Pick<InterventionProps, 'onControl'> {
  mission: Mission
  snapshot: CollaborationSnapshot | null
  busy: boolean
  onSelectNode: (projectCode: string, runId: string, attempt?: number) => void
  onOpenRoom: () => void
  onOpenJournal: () => void
  onPlan: () => void
  onAction: (action: MissionAction) => void
}

function blockedLabel(blocked: string, translate: (zh: string, en: string) => string) {
  if (blocked === 'decision') return translate('仍有待处理决策或审批，交还后暂不续派', 'Pending decision or approval; handback will not resume yet')
  if (blocked === 'hold') return translate('任务仍处于调度暂缓，交还后暂不续派', 'Dispatch is still on hold; handback will not resume yet')
  if (blocked === 'authorization') return translate('计划尚未授权或已变化，交还后暂不续派', 'Plan is unauthorized or changed; handback will not resume yet')
  return translate(`交还后仍受阻：${blocked}`, `Still blocked after handback: ${blocked}`)
}

export function ManagedSituation({ mission, snapshot, session, busy, sending, onSend, onOpenRoom, onOpenJournal, onSelectNode,
  onPlan, onControl, onAction, relays, focusRelay, focusEntry, focusEntrySeq, focusActive, canReturnOrigin, onReturnOrigin, onSelectRelay,
  focusProjectCode, onSelectProject, follow, onFollowAttempt, onStopFollow, onSwitchFollow, stale, previewRelayId, previewSeq }:
  SituationProps & {
    session?: ManagedSession
    sending?: boolean
    onSend?: (command: ManagedCommand) => Promise<boolean>
    relays: RelayView[]
    focusRelay?: RelayView
    focusEntrySeq?: number
    focusEntry?: ConversationEntry
    focusProjectCode?: string
    focusActive: boolean
    canReturnOrigin: boolean
    onReturnOrigin: () => void
    onSelectRelay: (caseId: string) => void
    onSelectProject?: (code: string) => void
    follow?: FollowTarget
    onFollowAttempt?: (attempt: { projectCode: string; runId: string; attempt: number; startedAt?: string }) => void
    onStopFollow?: () => void
    onSwitchFollow?: (run: FollowRun) => void
    stale?: boolean
    previewRelayId?: string
    previewSeq?: number
  }) {
  const { t: translate, locale } = useLocale()
  const [showRelations, setShowRelations] = useState(false)
  const codes = session?.selectedProjects ?? []
  const turns = (snapshot?.turns ?? []).toSorted((left, right) => right.startedAt.localeCompare(left.startedAt))
  const steps = snapshot?.steps ?? []
  const cases = session?.cases?.filter(item => item.missionId === mission.id) ?? []
  const represented = new Set(cases.map(item => item.questionMessageId))
  const questions = snapshot?.pendingQuestions?.filter(question => !represented.has(question.id)) ?? []
  const takeovers = session?.takeovers ?? []
  const links = session && snapshot ? projectLinks(snapshot, session, locale) : []
  const normalizedFocusProject = focusProjectCode?.toUpperCase()
  const focusProject = normalizedFocusProject && codes.some(code => code.toUpperCase() === normalizedFocusProject)
    ? (() => {
        const projectTurns = turns.filter(turn => turn.projectCode.toUpperCase() === normalizedFocusProject)
        const latestTurn = projectTurns.find(turn => turn.state === 'running') ?? projectTurns.find(turn => turn.state === 'queued') ?? projectTurns[0]
        const takeover = takeovers.find(item => item.projectCode.toUpperCase() === normalizedFocusProject)
        const projectSteps = steps.filter(step => step.projectCode.toUpperCase() === normalizedFocusProject)
        return {
          code: focusProjectCode!,
          status: takeover?.active ? translate('已接管', 'Taken over') : plainState(latestTurn?.state ?? 'idle', locale),
          executor: takeover?.executor || (latestTurn ? `${latestTurn.agentName || latestTurn.harness}${latestTurn.turnKind ? ` · ${plainTurn(latestTurn.turnKind, locale)}` : ''}` : undefined),
          latestTurn,
          steps: projectSteps,
        }
      })()
    : undefined
  const linkState = {
    proposed: translate('待确认', 'Proposed'), confirmed: translate('已确认', 'Confirmed'),
    conflict: translate('冲突', 'Conflict'), pending: translate('等待中', 'Pending'), history: translate('历史', 'History'),
  }
  return <aside className="pm-situation desk-scroll" aria-label={translate('项目现场', 'Project activity')}>
    {follow && <FollowPanel missionId={mission.id} target={follow} runs={snapshot?.turns ?? []} messages={snapshot?.messages ?? []}
      stale={!!stale} onStop={onStopFollow ?? (() => undefined)} onSwitch={onSwitchFollow ?? (() => undefined)}
      onOpen={target => onSelectNode(target.projectCode, target.runId, target.attempt)} />}
    {(!follow || focusActive) && <RelayFocusPanel missionId={mission.id} relay={focusRelay} entry={focusEntry} entrySeq={focusEntrySeq} steps={steps}
      canReturn={focusActive && canReturnOrigin} onReturn={onReturnOrigin} onSelectNode={onSelectNode} onOpenJournal={onOpenJournal}
      projectFocus={!focusRelay && focusEntrySeq === undefined ? focusProject : undefined}
      follow={follow} onFollowAttempt={onFollowAttempt} onStopFollow={onStopFollow}
      preview={(!!previewRelayId && previewRelayId === focusRelay?.caseId) || (previewSeq !== undefined && previewSeq === focusEntrySeq)} />}
    {relays.length > 0 && (relays.length > 1 || focusActive) && <section className="pm-relay-list" aria-label={translate('本任务接力', 'Task relays')}>
      <header><Route size={15} /><strong>{translate('相关接力', 'Related relays')}</strong><span>{relays.length}</span></header>
      <ol>{relays.map(relay => <li key={relay.caseId}>
        <RelayTag relay={relay} compact selected={focusRelay?.caseId === relay.caseId} preview={previewRelayId === relay.caseId} onSelect={() => onSelectRelay(relay.caseId)} />
      </li>)}</ol>
    </section>}
    <header className="pm-parties-head"><Users size={16} /><h2>{translate('参与项目', 'Selected projects')}</h2><span>{codes.length}</span></header>
    {!codes.length && <p>{translate('尚未确认参与范围。', 'Project selection is not confirmed yet.')}</p>}
    {codes.map(code => {
      const projectTurns = turns.filter(turn => turn.projectCode === code)
      const turn = projectTurns.find(run => run.state === 'running') ?? projectTurns.find(run => run.state === 'queued') ?? projectTurns[0]
      const projectSteps = steps.filter(step => step.projectCode === code)
      const summary = turn && runSummary(turn, locale)
      const takeover = takeovers.find(item => item.projectCode === code)
      const takeoverCommand = takeover && (takeover.active
        ? { kind: 'handback' as const, projectId: takeover.projectId, token: takeover.active.token, revision: takeover.revision }
        : { kind: 'takeover' as const, projectId: takeover.projectId, revision: takeover.revision })
      const canTakeover = !!takeoverCommand && canSendManaged(takeoverCommand, snapshot, session)
      const running = takeover ? takeover.running.length : projectTurns.filter(run => ['running', 'waiting', 'paused', 'blocked'].includes(run.state)).length
      const queued = takeover ? takeover.queued.length : projectTurns.filter(run => run.state === 'queued').length
      const executor = takeover?.executor || (turn ? `${turn.agentName || turn.harness}${turn.turnKind ? ` · ${plainTurn(turn.turnKind, locale)}` : ''}` : undefined)
      const followingThis = !!turn && follow?.runId === turn.id && follow.attempt === (turn.attempt ?? 1)
      return <section className={`pm-project${normalizedFocusProject === code.toUpperCase() ? ' is-selected' : ''}`} key={code}
        data-state={turn?.state} data-selected={normalizedFocusProject === code.toUpperCase()}>
        <header>
          <strong>{code}</strong>
          <span className="pm-project__status">
            {takeover?.active ? translate('已接管', 'Taken over') : plainState(turn?.state ?? 'idle', locale)}
          </span>
          {onSelectProject && <button type="button" className="desk-link pm-project__focus-btn"
            aria-label={translate(`查看 ${code} 项目详情`, `Open ${code} project details`)}
            aria-pressed={normalizedFocusProject === code.toUpperCase()} onClick={() => onSelectProject(code)}>
            {translate('详情', 'Details')}
          </button>}
        </header>
        <div className="pm-project__facts">
          <small>{translate('执行者', 'Executor')} · {executor || translate('尚未派发', 'Not dispatched')}</small>
          <small>{translate('已运行', 'Running')} {running ? running : translate('无', 'None')} · {translate('排队', 'Queued')} {queued ? queued : translate('无', 'None')}</small>
          {!!takeover?.dependencies.length && <small>{translate('关联依赖', 'Dependencies')} · {takeover.dependencies.join('、')}</small>}
          {takeover?.blocked && <small role="status" className="pm-waiting">{blockedLabel(takeover.blocked, translate)}</small>}
        </div>
        {turn ? <button className="desk-link pm-project__turn" onClick={() => onSelectNode(code, turn.id, turn.attempt)}>
          {plainTurn(turn.turnKind, locale)} · {turn.id} / {turn.attempt ?? '—'}<ArrowUpRight size={14} />
        </button> : <small className="pm-project__nostep">{translate('未载入回合', 'No turn loaded')}</small>}
        {turn && onFollowAttempt && (followingThis && onStopFollow
          ? <button type="button" className="desk-link pm-project__follow" onClick={onStopFollow}>{translate('停止跟随', 'Stop following')}</button>
          : <button type="button" className="desk-link pm-project__follow" onClick={() => onFollowAttempt({ projectCode: code, runId: turn.id, attempt: turn.attempt ?? 1, startedAt: turn.startedAt })}>
            {translate('跟随本次尝试', 'Follow this attempt')}</button>)}
        {turn && <><code>{turn.harness} · {turn.id} / {turn.attempt ?? '—'}</code><RunFinalizationBadge run={turn} /></>}
        {turn?.blockedReason && <small className="pm-waiting">{translate('等待原因', 'Waiting')} · {turn.blockedReason}</small>}
        {summary && <p>{summary.length > 160 ? `${summary.slice(0, 160)}…` : summary}</p>}
        {!!projectSteps.length && <details className="pm-steps">
          <summary>{translate(`分工与验收 · ${projectSteps.length} 步`, `Work and checks · ${projectSteps.length} steps`)}</summary>
          {projectSteps.map(step => <div key={step.id} className="pm-dependency">
            <small>{stepLabel(step, snapshot, locale)} · {step.title}</small>
            {step.dependsOn.map(dependency => {
              const source = steps.find(candidate => candidate.id === dependency)
              return <small key={dependency}>{translate('前置', 'Requires')} · {source ? `${source.projectCode} / ${source.title}` : dependency}</small>
            })}
          </div>)}
        </details>}
        {takeover && <div className="pm-takeover" data-active={!!takeover.active}>
          {takeover.active ? <>
            <small>{translate(`已接管 · 公开说明 ${takeover.active.notes} 条`, `Taken over · ${takeover.active.notes} public notes`)}
              {' · '}{takeover.active.changed
                ? translate('期间有变化，交还时将重新核对', 'Changed during takeover; handback rechecks')
                : translate('期间未发现变化，交还时核对版本', 'No change detected; handback rechecks revision')}</small>
          </> : <small>{translate('尚未接管；接管后暂停该项目的自动新回合，已运行任务不会停止', 'Not taken over; takeover pauses new automatic turns but keeps running work')}</small>}
          {takeoverCommand && <button className="desk-outlined" disabled={busy || !!sending || !onSend || !canTakeover}
            onClick={() => { if (onSend) void onSend(takeoverCommand) }}>
            {takeover.active ? translate('交还协调员', 'Return to coordinator') : translate('接管此项目', 'Take over project')}
          </button>}
        </div>}
      </section>
    })}
    {!!questions.length && <section className="pm-questions"><strong>{translate(`${questions.length} 项待答`, `${questions.length} open questions`)}</strong>
      {questions.slice(0, 3).map(question => {
        const author = snapshot?.threads.find(thread => thread.id === question.threadId)?.projectCode
        return <button className="desk-link" key={question.id} onClick={onOpenRoom}>
          {author}{question.toProjectCode && ` → ${question.toProjectCode}`} · {question.topic || question.body.slice(0, 90)}
        </button>
      })}
    </section>}
    {!!links.length && <details className="pm-relations-fold" open={showRelations} onToggle={event => setShowRelations((event.target as HTMLDetailsElement).open)}>
      <summary>{translate(`项目关系与依据 · ${links.length}`, `Project relationships and sources · ${links.length}`)}</summary>
      <section className="pm-relations" aria-label={translate('项目关系', 'Project relationships')}>
        {links.map(link => <article key={link.key} className="pm-relation" data-state={link.state}>
          <header>
            <strong>{link.from} {link.symmetric ? '↔' : '→'} {link.to}</strong>
            <span>{link.facts[0]?.type} · {linkState[link.state]}</span>
          </header>
          {link.facts.slice(0, 3).map(fact => <small key={fact.key} data-state={fact.state}>
            {fact.state === 'history' ? translate('历史', 'History') : linkState[fact.state]} · {fact.source}
            {fact.title ? ` · ${fact.title}` : ''}
            {fact.time ? ` · ${formatTimestamp(fact.time, locale)}` : ''}
            {fact.detail ? ` — ${fact.detail.slice(0, 120)}` : ''}
          </small>)}
        </article>)}
      </section>
    </details>}
    <nav><button className="desk-link" onClick={onOpenRoom}><Radio size={15} />{translate('查看协作现场', 'Open live room')}</button>
      <button className="desk-link" onClick={onOpenJournal}><BookOpenText size={15} />{translate('完整记录与产物', 'Records and artifacts')}</button>
      <button className="desk-link" onClick={onPlan}>{translate('任务详情与控制', 'Task details and controls')}<ArrowUpRight size={15} /></button>
    </nav>
    <MissionDispatch mission={mission} snapshot={snapshot} busy={busy} onControl={onControl} onAction={onAction} />
  </aside>
}
