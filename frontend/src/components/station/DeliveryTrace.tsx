import { useId, useState } from 'react'
import { ArrowUpRight, Boxes, ChevronDown, Cpu, GitCommitHorizontal, Pin, Radar } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { stationHash, type StationRoute } from '../../state/stationRoute'
import type { CockpitRun, CollaborationSnapshot, DeliveryEvidence } from '../../types'
import { StepFacts } from '../warroom/EvidenceTrail'
import { RunFinalizationBadge } from '../warroom/RunFinalizationStatus'
import './delivery-trace.css'

interface TraceProps {
  route: StationRoute
  snapshot: CollaborationSnapshot
  evidence: DeliveryEvidence
  onNavigate: (route: StationRoute) => void
  onOpenRun: (run: Pick<CockpitRun, 'id' | 'attempt' | 'missionId' | 'projectId' | 'projectCode'>) => void
}

function RevisionMark({ revision }: { revision: string }) {
  const { t: text } = useLocale()
  if (!/^[a-f\d]{24}$/i.test(revision)) return null
  const mark = Array.from(revision, (digit, index) => {
    const bits = Number.parseInt(digit, 16)
    const offset = index * 4 + Math.floor(index / 8) * 3
    return [8, 4, 2, 1].map((mask, row) => <rect key={`${index}:${mask}`} x={offset} y={row * 4}
      width="3" height="3" rx=".5" opacity={bits & mask ? 1 : .14} />)
  })
  const title = text(`证据修订：${revision}`, `Evidence revision: ${revision}`)
  return <svg className="revision-mark" role="img" aria-label={title} viewBox="0 0 101 15" fill="currentColor">
    <title>{title}</title>{mark}
  </svg>
}

export function DeliveryTrace({ route, snapshot, evidence, onNavigate, onOpenRun }: TraceProps) {
  const { t: text } = useLocale()
  const [expanded, setExpanded] = useState('')
  const detailsPrefix = useId()
  const { assignment, mission } = snapshot
  const bound = assignment && assignment.proposalId === evidence.assignment?.proposalId &&
    assignment.revision === evidence.assignment.proposalRevision && assignment.planId === evidence.planId ? assignment : undefined
  const destination = stationHash({ page: 'deliveries', mission: mission.id, space: route.space,
    deliveryRevision: route.deliveryRevision ? undefined : evidence.revision })
  return <section className="delivery-trace" aria-label={text('交付溯源', 'Delivery trace')}>
    <header><Radar size={17} /><h3>{text('交付溯源', 'Delivery trace')}</h3>
      <RevisionMark revision={evidence.revision} />
      <a href={destination} data-pinned={!!route.deliveryRevision}><Pin size={14} />{route.deliveryRevision ? text('解除修订固定', 'Unpin revision') : text('固定此修订', 'Pin revision')}<i aria-hidden="true" /></a>
    </header>
    {evidence.steps.map(step => {
      const linked = bound?.workPackages.find(item => item.packageId === step.packageId && item.stepIds.includes(step.id))
      const projectId = snapshot.steps.find(item => item.id === step.id && item.planId === evidence.planId)?.projectId
      const { runId, attempt, projectCode } = step
      const run = runId && attempt
        ? snapshot.turns.find(turn => turn.id === runId && (turn.attempt ?? 1) === attempt)
        : undefined
      const open = expanded === step.id
      const factsId = `${detailsPrefix}-facts-${step.id}`
      const identity = <><span><Boxes size={15} />{projectCode} · {linked ? text('工作包', 'Package') : text('步骤', 'Step')}{linked && <ArrowUpRight size={13} />}</span>
        <strong>{step.title}</strong></>
      return <div className="trace-lane" data-open={open} key={step.id}>
        {bound && linked ? <button className="trace-stop" onClick={() => onNavigate({ page: 'blueprint', space: bound.brief.spaceId,
          brief: bound.briefId, briefRevision: bound.briefRevision, proposalRevision: bound.revision, package: linked.packageId })}>{identity}</button>
          : <div className="trace-stop">{identity}</div>}
        <i aria-hidden="true" />
        {runId && attempt && projectId ? <button className="trace-stop" onClick={() => onOpenRun({ id: runId, attempt, projectCode, projectId, missionId: mission.id })}>
          <span><Cpu size={15} />{text('执行回合', 'Turn')}<ArrowUpRight size={13} /></span><code>{runId} / {attempt}</code>
          {run && <RunFinalizationBadge run={run} />}
        </button> : <div className="trace-stop"><span><Cpu size={15} />{text('执行回合', 'Turn')}</span>{text('未绑定尝试', 'No bound attempt')}</div>}
        <i aria-hidden="true" />
        <button className="trace-stop" aria-expanded={open} aria-controls={factsId} onClick={() => setExpanded(open ? '' : step.id)}>
          <span><GitCommitHorizontal size={15} />{text(`产物 ${step.artifacts.length}`, `Files ${step.artifacts.length}`)}<ChevronDown size={14} /></span>
          <code>{step.acceptanceState === 'waived' ? text('已豁免', 'Waived') : step.commit?.slice(0, 10) || text('未记录提交', 'No commit')}</code>
        </button>
        {open && <div className="evidence-step trace-facts" id={factsId}><StepFacts step={step} /></div>}
      </div>
    })}
  </section>
}
