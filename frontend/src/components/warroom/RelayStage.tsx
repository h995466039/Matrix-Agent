import { useState } from 'react'
import { BookOpenText, GitCommitHorizontal, Route, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { useManagedSession } from '../../state/useManagedSession'
import type { CollaborationSnapshot, Mission } from '../../types'
import { formatTimestamp } from '../../utils'
import { linkPath, projectLinks, projectPositions } from './managedRelations'
import { plainState, runSummary } from './plainLanguage'
import { RelayLineGraphic, RelayTag } from './RelayFocus'
import { buildRelays } from './relayModel'

interface RelayStageProps {
  mission: Mission
  snapshot: CollaborationSnapshot
  busy: boolean
  onSelectNode: (projectCode: string, runId: string, attempt?: number) => void
  onOpenJournal: () => void
  onOpenCoordinator: () => void
}

export function RelayStage({ mission, snapshot, busy, onSelectNode, onOpenJournal, onOpenCoordinator }: RelayStageProps) {
  const { t: translate, locale } = useLocale()
  const zh = locale === 'zh'
  const { session } = useManagedSession(mission.id)
  const [selectedCode, setSelectedCode] = useState<string>()
  const [tab, setTab] = useState<'exchanges' | 'work'>('exchanges')
  const codes = (session?.selectedProjects ?? []).toSorted()
  const relays = buildRelays(session?.cases, snapshot.messages)
  const takeovers = session?.takeovers ?? []
  const turns = snapshot.turns.toSorted((left, right) => right.startedAt.localeCompare(left.startedAt))
  const links = session ? projectLinks(snapshot, session, locale) : []
  const visibleLinks = selectedCode ? links.filter(link => link.from === selectedCode || link.to === selectedCode) : links
  const visibleRelays = selectedCode
    ? relays.filter(relay => relay.from === selectedCode || relay.to === selectedCode)
    : relays
  const positions = projectPositions(codes)
  const graph = positions.length > 0
  const nodes = new Set(codes)
  const linkState = {
    proposed: translate('待确认', 'Proposed'), confirmed: translate('已确认', 'Confirmed'),
    conflict: translate('冲突', 'Conflict'), pending: translate('等待中', 'Pending'), history: translate('历史', 'History'),
  }
  const projectStatus = (code: string) => {
    const takeover = takeovers.find(item => item.projectCode === code)
    if (takeover?.active) return translate('已接管', 'Taken over')
    const projectTurns = turns.filter(turn => turn.projectCode === code)
    const live = projectTurns.find(turn => turn.state === 'running') ?? projectTurns.find(turn => turn.state === 'queued')
    const turn = live ?? projectTurns[0]
    return turn ? plainState(turn.state, locale) : translate('尚未派发', 'Not dispatched')
  }
  const projectRun = (code: string) => {
    const projectTurns = turns.filter(turn => turn.projectCode === code)
    return projectTurns.find(turn => turn.state === 'running') ?? projectTurns.find(turn => turn.state === 'queued') ?? projectTurns[0]
  }
  return <section className="relay-stage" aria-label={translate('接力现场', 'Relay site')} aria-busy={busy}>
    <header className="relay-stage__head">
      <div>
        <div className="relay-stage__kicker"><Route size={15} />{translate('接力现场', 'Relay site')}</div>
        <h2>{translate(mission.name, mission.nameEn || mission.name)}</h2>
        <p>{zh ? `${codes.length} 个参与项目 · ${relays.length} 项有据往来` : `${codes.length} projects · ${relays.length} sourced relays`}</p>
      </div>
      <div className="relay-stage__tools">
        {selectedCode && <button type="button" className="desk-outlined" onClick={() => setSelectedCode(undefined)}>{translate('全部项目', 'All projects')}</button>}
        <button type="button" className="desk-link" onClick={onOpenJournal}><BookOpenText size={14} />{translate('完整记录', 'Full records')}</button>
        <button type="button" className="desk-link" onClick={onOpenCoordinator}>{translate('回到主对话', 'Back to conversation')}</button>
      </div>
    </header>

    <div className="relay-stage__band" role="group" aria-label={translate('参与项目', 'Selected projects')}>
      <Users size={15} aria-hidden="true" />
      {codes.map(code => <button key={code} type="button" className="relay-member" data-state={projectStatus(code)}
        aria-pressed={selectedCode === code} onClick={() => setSelectedCode(selectedCode === code ? undefined : code)}>
        <strong>{code}</strong><span>{projectStatus(code)}</span>
      </button>)}
      {!codes.length && <span>{translate('尚未确认参与范围。', 'Project selection is not confirmed yet.')}</span>}
    </div>

    <div className="relay-stage__body">
      <section className="relay-stage__map" aria-label={translate('项目关系', 'Project relations')}>
        <header><strong>{translate('项目关系', 'Project relations')}</strong><span>{visibleLinks.length}</span></header>
        {graph && !selectedCode ? <div className="relay-stage__graph" role="group" aria-label={translate('项目关系图', 'Project relation graph')}>
          <svg viewBox="0 0 324 200" role="img" aria-label={translate('项目连线与方向', 'Project links and directions')}>
            {visibleLinks.map(link => {
              if (!nodes.has(link.from) || !nodes.has(link.to)) return null
              const path = linkPath(positions, link, false)
              return <path key={link.key} d={path} data-state={link.state} className="relay-edge"
                strokeDasharray={link.state === 'proposed' ? '4 4' : undefined} />
            })}
          </svg>
          {positions.map(point => {
            const turn = projectRun(point.code)
            const summary = turn ? runSummary(turn, locale) : undefined
            return <button type="button" key={point.code} className="relay-graph-node" data-state={projectStatus(point.code)}
              style={{ left: `${point.left / 324 * 100}%`, top: `${point.top / 200 * 100}%` }}
              aria-pressed={false} onClick={() => setSelectedCode(point.code)} title={summary || projectStatus(point.code)}>
              <strong>{point.code}</strong><span>{projectStatus(point.code)}</span>
            </button>
          })}
        </div> : <div className="relay-stage__map-list">
          {codes.length === 0 && <p>{translate('当前没有确定参与项目，不绘制关系线。', 'No selected projects yet; no links are drawn.')}</p>}
          {codes.length > 0 && codes.length <= 1 && <p>{translate('仅一个参与项目，不绘制跨项目连线。', 'Single project; no cross-project links.')}</p>}
          {selectedCode && visibleLinks.length === 0 && <p>{translate('当前未找到与该项目相关的有据关系。', 'No sourced relation touches this project yet.')}</p>}
          {!!visibleLinks.length && <ul className="relay-stage__link-list">
            {visibleLinks.map(link => <li key={link.key} data-state={link.state}>
              <button type="button" onClick={() => setSelectedCode(link.from)}>
                <strong>{link.from} {link.symmetric ? '↔' : '→'} {link.to}</strong>
                <span>{link.facts[0]?.type} · {linkState[link.state]}</span>
                {link.facts[0] && <small>{link.facts[0].source} · {formatTimestamp(link.facts[0].time, locale)} · {link.facts[0].title || link.facts[0].detail}</small>}
              </button>
            </li>)}
          </ul>}
        </div>}
        {graph && <details className="relay-stage__link-fold"><summary>{translate('关系列表', 'Relation list')} · {visibleLinks.length}</summary>
          {visibleLinks.length ? <ul className="relay-stage__link-list">
            {visibleLinks.map(link => <li key={link.key} data-state={link.state}>
              <button type="button" onClick={() => setSelectedCode(link.from)}>
                <strong>{link.from} {link.symmetric ? '↔' : '→'} {link.to}</strong>
                <span>{link.facts[0]?.type} · {linkState[link.state]}</span>
                {link.facts[0] && <small>{link.facts[0].source} · {link.facts[0].title || link.facts[0].detail}</small>}
              </button>
            </li>)}
          </ul> : <p>{translate('尚无有据可查的项目关系。', 'No sourced project relations yet.')}</p>}
        </details>}
      </section>

      <section className="relay-stage__exchanges">
        <div className="relay-stage__tabs" role="tablist" aria-label={translate('现场视图', 'Site view')}>
          <button type="button" role="tab" aria-selected={tab === 'exchanges'} onClick={() => setTab('exchanges')}>
            {translate('往来', 'Exchanges')} <span>{visibleRelays.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'work'} onClick={() => setTab('work')}>
            {translate('分工', 'Work')} <span>{snapshot.steps.filter(step => !selectedCode || step.projectCode === selectedCode).length}</span>
          </button>
        </div>
        {tab === 'exchanges' ? (visibleRelays.length ? <ol className="relay-stage__chat-list">
          {visibleRelays.map(relay => {
            const attempt = relay.evidence?.attempts.at(-1)
            return <li key={relay.caseId} className="relay-stage__chat" data-state={relay.phase}>
              <header><RelayTag relay={relay} /><code>{relay.caseId}</code></header>
              <RelayLineGraphic relay={relay} />
              <div className="relay-stage__quotes">
                {relay.quotes.map((quote, index) => <article key={`${quote.role}:${index}`} data-role={quote.role}>
                  <header><strong>{quote.projectCode}</strong><span>{quote.role === 'question' ? translate('请求', 'Question') : quote.role === 'answer' ? translate('答复', 'Answer') : quote.role === 'decision' ? translate('决定', 'Decision') : translate('落实', 'Resolution')}</span>
                    {quote.createdAt && <time dateTime={quote.createdAt}>{formatTimestamp(quote.createdAt, locale)}</time>}</header>
                  <p>{quote.body}</p>
                </article>)}
              </div>
              {!!relay.events.length && <details><summary>{translate('事件记录', 'Case events')} · {relay.events.length}</summary>
                <ol className="relay-stage__events">{relay.events.map(event => <li key={event.seq} data-kind={event.kind}>
                  <span>{zh ? event.label.zh : event.label.en}</span>
                  {event.projectCode && <code>{event.projectCode}</code>}
                  <time dateTime={event.createdAt}>{formatTimestamp(event.createdAt, locale)}</time>
                  {event.runId && <button type="button" className="desk-link" onClick={() => onSelectNode(event.projectCode ?? relay.requester, event.runId!, event.attempt)}>
                    <GitCommitHorizontal size={13} />{translate('查看尝试', 'Open attempt')} <code>{event.runId}{event.attempt ? ` / ${event.attempt}` : ''}</code>
                  </button>}
                </li>)}</ol>
              </details>}
              {attempt && <button type="button" className="desk-outlined" onClick={() => onSelectNode(attempt.projectCode, attempt.runId, attempt.attempt)}>
                {translate('查看对应尝试', 'Open attempt')} · {attempt.projectCode} {attempt.runId}{attempt.attempt ? ` / ${attempt.attempt}` : ''}
              </button>}
            </li>
          })}
        </ol> : <p className="relay-stage__empty">{selectedCode
          ? translate(`${selectedCode} 当前没有已核实的跨项目往来。不推测或补造通信。`, `No sourced relay involves ${selectedCode}. Nothing is invented.`)
          : translate('当前未找到有据可查的跨项目往来。', 'No sourced cross-project exchanges yet.')}</p>) : <div className="relay-stage__work">
          {codes.map(code => {
            const steps = snapshot.steps.filter(step => step.projectCode === code && (!selectedCode || code === selectedCode))
            if (!steps.length) return null
            const stepById = new Map(snapshot.steps.map(step => [step.id, step]))
            return <section key={code} className="relay-stage__work-project">
              <header><strong>{code}</strong><span>{steps.filter(step => step.state === 'done' && step.acceptanceState === 'accepted').length}/{steps.length} {translate('步已验收', 'accepted')}</span></header>
              <ol>{steps.map(step => <li key={step.id} data-state={step.state}>
                <strong>{step.title}</strong>
                <span>{plainState(step.state, locale)} · {plainState(step.acceptanceState, locale)}</span>
                {!!step.dependsOn.length && <small>{translate('前置', 'Requires')} · {step.dependsOn.map(id => stepById.get(id)?.title ?? id).join(' / ')}</small>}
                {!!step.acceptance.length && <small>{translate('验收', 'Acceptance')} · {step.acceptance.join(' / ')}</small>}
                {!!step.acceptanceChecks.length && <ul>{step.acceptanceChecks.map((check, index) => <li key={`${check.label}:${index}`} data-state={check.state}>
                  {check.required ? translate('必需', 'Required') : translate('可选', 'Optional')} · {plainState(check.state, locale)} · {check.label}
                </li>)}</ul>}
                {step.runId && <button type="button" className="desk-link" onClick={() => onSelectNode(code, step.runId!, undefined)}>
                  {translate('查看执行尝试', 'Open attempt')} · {step.runId}
                </button>}
              </li>)}</ol>
            </section>
          })}
          {!snapshot.steps.length && <p className="relay-stage__empty">{translate('尚无已确认的分工步骤。', 'No accepted work steps yet.')}</p>}
        </div>}
      </section>
    </div>
  </section>
}
