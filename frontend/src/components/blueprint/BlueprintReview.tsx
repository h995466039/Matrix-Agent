import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, Check, CircleCheck, CircleDashed, FileClock, GitCompare, Layers3, Link2, ListChecks, PackageOpen, PencilLine, Radar, ShieldCheck } from 'lucide-react'
import { getCollaboration } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { Brief, CollaborationSnapshot, Mission, Proposal, WorkPackage } from '../../types'
import { formatTimestamp } from '../../utils'
import { useConfirm } from '../ui/ConfirmDialog'
import { PackageList, type Roster } from './BlueprintForms'
import { BriefProjection } from './BriefProjection'
import { proposalDiff } from './model'

interface ReviewProps extends Roster {
  brief: Brief
  latest: Brief
  proposal?: Proposal
  previous?: Proposal
  mission?: Mission
  historical: boolean
  disabled: boolean
  selected?: string
  onSelect: (id: string) => void
  onCopyVersion: () => void
  onCurrent: () => void
  onHistory: (revision: number, kind: 'brief' | 'proposal') => void
  onOpenMission: (id: string) => void
  onEditBrief: () => void
  onDraft: () => void
  onConfirm: () => void
  onAnalyze: () => void
}

function Facts({ label, lines, fallback }: { label: string; lines: string[]; fallback?: string }) {
  if (!lines.length && !fallback) return null
  return <div className="bp-fact"><strong>{label}</strong>
    {lines.length ? <ul>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul> : <p>{fallback}</p>}
  </div>
}

function PackageLinks({ active, packages, onSelect }: {
  active: WorkPackage; packages: WorkPackage[]; onSelect: (id: string) => void
}) {
  const { t: translate } = useLocale()
  const direct = packages.filter(item => item.dependsOn.includes(active.packageId))
  if (!active.dependsOn.length && !direct.length) {
    return <small className="bp-independent">{translate('无明确前置或直接下游', 'No direct prerequisites or dependents')}</small>
  }
  const groups = [
    { key: 'upstream', label: translate('硬前置', 'Prerequisites'), ids: active.dependsOn },
    { key: 'downstream', label: translate('直接下游', 'Direct dependents'), ids: direct.map(item => item.packageId) },
  ]
  return <div className="bp-links">
    {groups.map(group => group.ids.length > 0 && <div key={group.key} data-relation={group.key} role="group" aria-label={group.label}>
      <small>{group.label} · {group.ids.length}</small>
      {group.ids.map(id => {
        const index = packages.findIndex(item => item.packageId === id)
        return index < 0 ? <code key={id}>{id}</code> : <button key={id} type="button" onClick={() => onSelect(id)}>
          <code>{String(index + 1).padStart(2, '0')}</code><span>{packages[index].title}</span><ArrowUpRight size={14} />
        </button>
      })}
    </div>)}
  </div>
}

function PlanReview({ proposal, agents, projects, snapshot }: Roster & { proposal: Proposal; snapshot?: CollaborationSnapshot }) {
  const { t: translate } = useLocale()
  const steps = proposal.planSteps ?? []
  const contracts = snapshot?.interfaces.filter(contract => contract.planId === proposal.planId) ?? []
  const dependencies = snapshot?.edges.filter(edge => edge.gate === 'upstream_passed') ?? []
  const evidence = snapshot?.verifications.filter(record => record.planId === proposal.planId) ?? []
  return <section className="bp-panel bp-stack">
    <div className="bp-line"><h2><ListChecks size={17} />{translate('实际计划', 'Actual plan')} · v{proposal.planVersion}</h2><code>{proposal.planId}</code></div>
    <Facts label={translate('与提案的差异', 'Differences from proposal')} lines={proposal.differences} fallback={translate('未报告差异', 'No reported differences')} />
    {steps.map(step => {
      const project = projects.find(candidate => candidate.id === step.projectId)
      const agent = agents.find(candidate => candidate.id === step.agentId)
      const linked = snapshot?.steps.find(record => record.id === step.id && record.planId === proposal.planId)
      const turn = snapshot?.turns.find(record => record.id === linked?.runId)
      return <article className="bp-step" key={step.id}>
        <strong>{project?.code ?? step.projectId} · {step.title}</strong>
        <small>{step.role} · {agent ? translate(agent.name, agent.nameEn || agent.name) : step.agentId || translate('尚未指派', 'Unassigned')}</small>
        <p>{step.description}</p>
        <Facts label={translate('前置步骤', 'Prerequisites')} lines={step.dependsOn.map(id => steps.find(entry => entry.id === id)?.title ?? id)} />
        <Facts label={translate('验收', 'Acceptance')} lines={step.acceptance} />
        {turn && <code>{turn.id} / {turn.attempt ?? '—'} · {turn.state} · {turn.agentName || turn.agentId || '—'}</code>}
      </article>
    })}
    <Facts label={translate('实际契约', 'Plan contracts')} lines={contracts.map(contract => `${contract.ownerProjectCode} · ${contract.topic} v${contract.version} · ${contract.contractRef || contract.contractChecksum}`)} />
    <Facts label={translate('调度前置', 'Dispatch prerequisites')} lines={dependencies.map(edge => `${edge.fromProjectCode} → ${edge.toProjectCode}`)} />
    <Facts label={translate('当前计划的验证记录', 'Verification records for this plan')} lines={evidence.map(record => `${record.subject} · ${record.state} · ${record.summary}`)} />
  </section>
}

export function BlueprintReview(props: ReviewProps) {
  const { brief, latest, proposal, previous, agents, projects, mission, historical, disabled, onCurrent, onHistory, onEditBrief, onDraft, onOpenMission, onConfirm, onAnalyze } = props
  const { locale, t: translate } = useLocale()
  const confirm = useConfirm()
  const { selected, onSelect, onCopyVersion } = props
  const details = useRef<HTMLElement>(null)
  const roster = useRef<HTMLElement>(null)
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot>()
  const [failed, setFailed] = useState(false)
  const missionId = proposal?.missionId
  const planId = proposal?.planId
  const digest = proposal?.assignmentDigest
  const attempt = proposal?.confirmation
  const bound = attempt?.state === 'bound'
  const closed = mission?.phase === 'completed' || mission?.phase === 'canceled'
  const active = selected ? proposal?.workPackages.find(item => item.packageId === selected) : proposal?.workPackages[0]
  const inspected = snapshot?.assignment?.assignmentDigest === digest && snapshot?.plan?.id === planId && snapshot?.mission.id === missionId ? snapshot : undefined
  useEffect(() => {
    if (!missionId || !planId) return
    let current = true
    setFailed(false)
    void getCollaboration(missionId).then(data => {
      if (!current) return
      setSnapshot(data)
      if (data.assignment?.assignmentDigest !== digest || data.plan?.id !== planId) setFailed(true)
    }).catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [missionId, planId, digest, mission?.updated, proposal?.startedAt])
  const canConfirm = !!proposal && !historical && !closed && (!proposal.startedAt || attempt?.state === 'invalidated') && !bound &&
    (planId ? !!proposal.planSteps?.length : !missionId && attempt?.state !== 'unbound')
  const canAnalyze = !historical && !missionId && attempt?.state === 'unbound'
  const status = historical ? translate('历史版本 · 只读', 'History · Read only')
    : !proposal ? translate('需求已保存', 'Brief saved')
      : proposal.startedAt && bound ? translate('已记录开工', 'Start recorded')
        : bound ? translate('已绑定实际计划', 'Plan bound')
          : planId ? translate('需核对实际计划', 'Plan review needed')
            : missionId ? translate('等待分析结果', 'Awaiting analysis')
              : canAnalyze ? translate('已确认 · 待绑定', 'Confirmed · Unbound') : translate('分工待确认', 'Review proposal')
  const diff = previous && proposal ? proposalDiff(previous, proposal, translate) : []
  const engines = projects.map(project => {
    const owner = proposal?.workPackages.find(item => item.projectId === project.id)
    const agent = agents.find(candidate => candidate.id === owner?.agentId)
    return `${project.code} · ${agent?.harness || project.allowedHarnesses.join(' / ') || '—'}`
  })
  const analyze = async () => {
    if (await confirm({
      title: translate('生成任务并启动只读分析？', 'Create task and start read-only analysis?'),
      body: translate(`分析将消耗本机引擎额度，不会启动实施。空间内各仓库可用引擎：${engines.join('；')}。实际引擎以回合记录为准。`,
        `Analysis consumes engine quota and does not start implementation. Eligible engines: ${engines.join('; ')}. Check the turns for actual engine use.`),
      confirmLabel: translate('启动只读分析', 'Start read-only analysis'), cancelLabel: translate('取消', 'Cancel'),
    })) onAnalyze()
  }
  const stages = [translate('明确目标', 'Brief'), translate('确认分工', 'Assignment'), translate('只读分析', 'Analysis'), translate('绑定计划', 'Bind'), translate('显式开工', 'Start')]
  const progress = proposal?.startedAt && bound ? 5 : bound ? 4 : planId ? 3 : canAnalyze || missionId ? 2 : 1
  const showDetails = () => {
    details.current?.scrollTo({ top: 0 })
    if (details.current && getComputedStyle(details.current).position === 'static') {
      if (!details.current.closest('[data-drawer=true]')) details.current.focus({ preventScroll: true })
      details.current.scrollIntoView({ block: 'start' })
    }
  }
  const showSelection = () => {
    const target = roster.current?.querySelector<HTMLButtonElement>('.bp-package[aria-pressed=true]')
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center' })
  }
  useEffect(() => {
    if (selected) showDetails()
  }, [selected])
  return <div className="bp-columns bp-review">
    <div className="bp-stack">
      <section className="bp-panel bp-stack bp-overview">
        <div className="bp-line bp-versions">
          <span className="bp-tag" data-wait={!bound || historical}><FileClock size={14} />{status}</span>
          <label>{translate('需求', 'Brief')}<select value={brief.revision} onChange={event => onHistory(Number(event.target.value), 'brief')}>
            {Array.from({ length: latest.revision }, (_, index) => <option key={index} value={latest.revision - index}>v{latest.revision - index}</option>)}
          </select></label>
          {!!latest.proposalRevision && <label>{translate('分工', 'Proposal')}<select value={proposal?.revision ?? ''} onChange={event => onHistory(Number(event.target.value), 'proposal')}>
            {!proposal && <option disabled value="">—</option>}
            {Array.from({ length: latest.proposalRevision }, (_, index) => <option key={index} value={latest.proposalRevision! - index}>v{latest.proposalRevision! - index}</option>)}
          </select></label>}
        </div>
        <h2 className="bp-title">{brief.goal}</h2>
        <ol className="bp-orbit" aria-label={translate('推进阶段', 'Progress')}>{stages.map((label, index) => <li key={label} data-done={index < progress} aria-current={index === progress ? 'step' : undefined}>
          {index < progress ? <CircleCheck size={14} /> : <CircleDashed size={14} />}{label}</li>)}</ol>
        <div className="bp-grid">
          <Facts label={translate('已定约束', 'Constraints')} lines={brief.constraints} />
          <Facts label={translate('验收条件', 'Acceptance criteria')} lines={brief.acceptance} />
          <Facts label={translate('排除项', 'Out of scope')} lines={brief.exclusions} />
          <Facts label={translate('待决问题', 'Open questions')} lines={brief.openQuestions} />
        </div>
        <div className="bp-line bp-actions">
          <button className="bp-btn" onClick={onCopyVersion}><Link2 size={15} />{translate('复制版本链接', 'Copy version link')}</button>
          {historical ? <button className="bp-btn" onClick={onCurrent}>{translate('返回当前版本', 'Back to current version')}</button>
            : <><button className="bp-btn" onClick={onEditBrief}><PencilLine size={14} />{translate('修订需求', 'Revise brief')}</button>
              <button className={`bp-btn${proposal ? '' : ' bp-primary'}`} onClick={onDraft} disabled={!projects.length}><Layers3 size={15} />{proposal ? translate('修订分工', 'Revise proposal') : translate('拟定分工', 'Draft packages')}</button></>}
        </div>
      </section>
      {proposal && <section className="bp-panel bp-stack bp-assignments" ref={roster}>
        <div className="bp-line"><h2><PackageOpen size={17} />{translate('责任与交付', 'Responsibilities')} · {proposal.workPackages.length}</h2>
          <small>{translate('选择工作包查看依据', 'Select a package for details')}</small>
        </div>
        <PackageList items={proposal.workPackages} selected={active?.packageId} onSelect={id => id === selected ? showDetails() : onSelect(id)} projects={projects} agents={agents} />
        <Facts label={translate('契约引用', 'Contract references')} lines={proposal.contracts} />
        {proposal.rationale && <Facts label={translate('分工依据与取舍', 'Rationale')} lines={[proposal.rationale]} />}
        {(previous || !planId && proposal.differences.length > 0) && <details className="bp-diff" open={!!previous}>
          <summary><GitCompare size={16} />{translate('对比分工变更', 'Compare proposals')} {previous && `v${previous.revision} → v${proposal.revision}`}</summary>
          <Facts label={translate('变更记录', 'Changes')} lines={previous ? diff : proposal.differences} fallback={translate('未发现内容变化', 'No content changes')} />
        </details>}
      </section>}
      {proposal && planId && <PlanReview proposal={proposal} agents={agents} projects={projects} snapshot={inspected} />}
      {planId && !inspected && <p role="status">{failed ? translate('无法核对最新计划，请重新同步。', 'Cannot verify the latest plan. Refresh to retry.') : translate('核对计划与契约…', 'Checking plan and contracts…')}</p>}
      {proposal && <section className="bp-panel bp-stack bp-authorization">
        <h2><ShieldCheck size={17} />{translate('授权记录', 'Authorization')}</h2>
        <p>{attempt ? `${attempt.confirmedBy} · ${formatTimestamp(attempt.confirmedAt, locale)} · ${attempt.state}` : translate('仅确认分工，不启动实施。', 'Confirmation does not start implementation.')}</p>
        <code>{proposal.assignmentDigest}</code>
        {canAnalyze && <p>{translate('生成任务会调用本机引擎进行只读分析，并消耗额度。', 'Creating a task uses local engine quota for read-only analysis.')}</p>}
        {bound && !proposal.startedAt && <p>{translate('打开任务后仍需显式开工。恢复调度不会代替开工确认。', 'Start explicitly on the task page. Resuming dispatch is not authorization to start.')}</p>}
        {mission?.dispatchHold && <p>{translate('调度已暂缓', 'Dispatch on hold')} · {mission.dispatchHold.reason}</p>}
        <div className="bp-line bp-actions">
          {missionId && <button className={`bp-btn${bound ? ' bp-primary' : ''}`} onClick={() => onOpenMission(missionId)}>{translate('打开任务', 'Open task')}<ArrowUpRight size={15} /></button>}
          {canConfirm && <button className="bp-btn bp-primary" disabled={disabled || (!!planId && (!inspected || failed))} onClick={onConfirm}><Check size={15} />
            {planId ? translate('按实际计划重新确认分工', 'Confirm assignment against plan') : translate('确认分工', 'Confirm assignment')}</button>}
          {canAnalyze && <button className="bp-btn bp-primary" disabled={disabled} onClick={() => void analyze()}><Radar size={16} />{translate('生成任务并分析', 'Create task & analyze')}</button>}
        </div>
      </section>}
    </div>
    <aside className="bp-panel bp-stack bp-detail" ref={details} tabIndex={-1} aria-label={active?.title}>
      <span className="bp-scan" aria-hidden="true" key={active?.packageId} />
      <div className="bp-line">
        <h2><Radar size={17} />{translate('工作包详情', 'Package details')}</h2>
        {active && <button type="button" className="bp-back" onClick={showSelection}><ArrowLeft size={15} />{translate('返回列表', 'Back to list')}</button>}
      </div>
      {active && proposal ? <>
        <strong aria-live="polite">{active.title}</strong>
        <small>{projects.find(project => project.id === active.projectId)?.code ?? active.projectId} · {active.role}</small>
        <PackageLinks active={active} packages={proposal.workPackages} onSelect={id => {
          details.current?.focus({ preventScroll: true })
          onSelect(id)
        }} />
        <Facts label={translate('拟指派 Agent', 'Proposed agent')} lines={[active.agentId || translate('尚未指派', 'Unassigned')]} />
        <Facts label={translate('输入材料', 'Inputs')} lines={active.inputs} fallback={translate('未提供', 'Not specified')} />
        <Facts label={translate('自主决定范围', 'Autonomy')} lines={active.autonomy ? [active.autonomy] : []} fallback={translate('未指定', 'Not specified')} />
        <Facts label={translate('交回物', 'Deliverables')} lines={active.deliverables} />
        <Facts label={translate('验收条件', 'Acceptance criteria')} lines={active.acceptance} />
        <Facts label={translate('关联步骤', 'Linked steps')} lines={active.stepIds.map(id => proposal.planSteps?.find(step => step.id === id)?.title ?? id)} />
        <p>{translate('这里只记录拟分工，实际执行者与证据以任务回合为准。', 'Proposed assignment only. Check task turns for actual agents and evidence.')}</p>
      </> : <>
        <BriefProjection value={brief} />
        <p>{translate('从需求版本起草工作包，逐个仓库核对责任、硬前置与交回物。', 'Draft packages from this brief to review repository responsibilities, prerequisites and deliverables.')}</p>
      </>}
    </aside>
  </div>
}
