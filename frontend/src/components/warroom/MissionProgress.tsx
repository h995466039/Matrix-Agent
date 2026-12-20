import { useState } from 'react'
import { ArrowUpRight, CheckCheck, ChevronDown, CircleAlert, History, RotateCcw, ShieldCheck } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { CollaborationSnapshot, MissionAction, Run } from '../../types'
import { formatClock, formatElapsed, formatTimestamp } from '../../utils'
import { nodeToneFromState } from './orbitLayout'
import { plainState, plainTurn, runSummary } from './plainLanguage'
import { RunFinalizationBadge, RunFinalizationNotice } from './RunFinalizationStatus'
import { buildMergeTrain } from './mergeTrain'
import '../../styles/progress.css'
import { JointChecks } from './JointChecks'
import { EvidenceTrail } from './EvidenceTrail'
import { deliveryTotals, downstreamReviews } from './deliveryModel'
import { ManagedDeliverySummary, useManagedReport } from './ManagedDeliverySummary'

export type ExecuteAction = (action: MissionAction, rework?: { stepId: string; reason: string }) => Promise<boolean>

interface DeliveryProps {
  snapshot: CollaborationSnapshot
  busy: boolean
  execute: ExecuteAction
  onPlan: () => void
}

export function DeliveryReview(props: DeliveryProps) {
  const { mission, delivery, steps } = props.snapshot
  if (!delivery || !steps.length) return null
  return <DeliveryPanel key={`${mission.id}:${delivery.state}`} {...props} />
}

function DeliveryPanel({ snapshot, busy, execute, onPlan }: DeliveryProps) {
  const { t, locale } = useLocale()
  const report = useManagedReport(snapshot)
  const [returning, setReturning] = useState(false)
  const [stepId, setStepId] = useState('')
  const [reason, setReason] = useState('')
  const [reviewed, setReviewed] = useState(snapshot.deliveryEvidence?.revision)
  const binding = snapshot.deliveryEvidence
  const { steps, verifications, delivery, interfaces, actions, turns } = snapshot
  if (!delivery || !steps.length) return null
  const eligible = steps.filter(step => step.state === 'done' && step.acceptanceState === 'accepted')
  const review = steps.filter(step => step.state === 'review')
  const target = steps.find(step => step.id === delivery.stepId)
  const accept = actions.find(action => action.kind === 'accept_delivery')
  const rework = actions.find(a => a.kind === 'rework_delivery' && a.enabled)
  const accepted = delivery.state === 'accepted'
  const reportMissing = snapshot.mission.managed && !report.current
  const reworking = delivery.state === 'reworking'
  const summary = accepted ? t('已接受交付', 'Delivery accepted') : reworking ? t('交付返工中', 'Rework in progress') : t('待确认交付', 'Delivery review')
  // Only count the current plan's work turns. Verification and earlier rework attempts
  // can repeat tests and artifacts, or have an unrelated empty branch.
  const ids = new Set(steps.map(step => step.runId).filter(Boolean))
  const work = turns.filter(turn => ids.has(turn.id))
  const { passed, failed, artifacts } = deliveryTotals(binding, work)
  const revisionChanged = !!binding && delivery.state === 'pending' && reviewed !== binding.revision
  const downstream = downstreamReviews(steps, stepId)
  const gates = interfaces.filter(item => item.state === 'conflict' || item.state === 'changed')
  const train = buildMergeTrain(snapshot, work)
  const samePaths = [...new Set(train.cars.flatMap(car => car.files.filter(f => f.otherRepos.length).map(f => f.path)))]
  const submitRework = async () => {
    if (!rework || !eligible.some(step => step.id === stepId) || !reason.trim() || busy || revisionChanged) return
    if (await execute(rework, { stepId, reason: reason.trim() })) setReturning(false)
  }
  return <section className="delivery-panel" data-state={delivery.state} aria-label={summary}>
    <header><ShieldCheck size={19} /><h2>{summary}</h2>
      {delivery.decidedAt && <time>{formatTimestamp(delivery.decidedAt, locale)}</time>}
      {reworking && <button className="desk-link" onClick={onPlan}>{review.length ? t(`重新验收 ${review.length} 个步骤`, `Review ${review.length} steps`) : t('查看计划', 'View plan')}<ArrowUpRight size={14} /></button>}
    </header>
    {reworking ? <p>{target?.projectCode} · {target?.title} — {delivery.reason}</p> : <>
      {snapshot.mission.managed && <ManagedDeliverySummary {...report} />}
      <dl>
        <div><dt>{t('已验收步骤', 'Steps accepted')}</dt><dd>{eligible.length}</dd></div>
        <div><dt>{t('测试通过', 'Tests passed')}</dt><dd>{passed + failed ? `${passed}/${passed + failed}` : '—'}</dd></div>
        <div><dt>{t('仓库与接口检查', 'Repo and interface checks')}</dt><dd>{verifications.some(v => v.scope !== 'integration') ? `${verifications.filter(v => v.scope !== 'integration' && v.state === 'passed').length}/${verifications.filter(v => v.scope !== 'integration').length}` : '—'}</dd></div>
        <div><dt>{t('执行产物', 'Artifacts')}</dt><dd>{artifacts}</dd></div>
      </dl>
      {binding && <EvidenceTrail evidence={binding} signed={accepted} />}
      {(!binding || binding.verification === 'legacy') && <p className="delivery-note">{t('早期记录未绑定完整验证摘要。', 'Legacy verification has no evidence digest.')}</p>}
      {!binding && work.length < ids.size && <p className="delivery-note">{t('部分执行记录不在当前快照中，统计仅含已加载回合。', 'Some work turns are outside this snapshot. Totals cover loaded turns only.')}</p>}
      {new Set(steps.map(s => s.projectId)).size > 1 && <JointChecks snapshot={snapshot} />}
      {!!failed && <p className="delivery-note">{t(`${failed} 个测试失败，请在仓库详情中核对。`, `${failed} tests failed. Review repository details.`)}</p>}
      {!!gates.length && <p className="delivery-note">{t('需复核契约：', 'Review contracts: ')}{gates.map(item => item.topic).join(' · ')}</p>}
      {!!samePaths.length && <details className="delivery-note"><summary><CircleAlert size={14} />{t(`${samePaths.length} 个路径在多个仓库有改动，请核对`, `Review ${samePaths.length} paths changed across repositories`)}</summary>
        {samePaths.map(path => <p key={path}><code>{path}</code> · {train.cars.filter(car => car.files.some(file => file.path === path)).map(car => car.repoCode).join(' / ')}</p>)}
      </details>}
      {accept && !accept.enabled && <p className="delivery-note" role="status">{t(accept.reason, accept.reasonEn)}</p>}
      {revisionChanged && binding.joint.state !== 'running' && <p className="delivery-note" role="status">
        {t('核对期间交付证据已更新。', 'Evidence changed during review. ')}
        <button className="desk-link" onClick={() => setReviewed(binding.revision)}>{t('已核对新修订', 'Reviewed new revision')}</button>
      </p>}
      <div className="delivery-actions">
        <span>{t(`涉及 ${interfaces.length} 个契约。接受交付只记录决定，不会合并分支。`, `${interfaces.length} contracts. Signing off does not merge any branches.`)}</span>
        {!returning && rework && <button className="desk-outlined" disabled={busy || revisionChanged} onClick={() => setReturning(true)}><RotateCcw size={15} />{t(rework.label, rework.labelEn)}</button>}
        {!returning && accept && <button className="desk-primary" disabled={busy || reportMissing || revisionChanged || !accept.enabled} onClick={() => void execute(accept)}><CheckCheck size={16} />{t(accept.label, accept.labelEn)}</button>}
      </div>
      {returning && rework && <form className="delivery-return" onSubmit={e => { e.preventDefault(); void submitRework() }}>
        <label>{t('返工步骤', 'Step to rework')}<select className="input" value={stepId} required disabled={busy} onChange={e => setStepId(e.target.value)}>
          <option value="" disabled>{t('选择要重新执行的步骤', 'Select an accepted step')}</option>
          {eligible.map(s => <option key={s.id} value={s.id}>{s.projectCode} · {s.title}</option>)}
        </select></label>
        {stepId && <output>{downstream.length ? t('需重新验收：', 'Requires another review: ') + downstream.map(step => `${step.projectCode} · ${step.title}`).join(' / ')
          : t('没有已完成的下游步骤需要重验。', 'No completed downstream steps need another review.')}</output>}
        <label>{t('返工原因', 'Reason for rework')}<textarea className="textarea" rows={3} value={reason} maxLength={2000} required readOnly={busy} onChange={e => setReason(e.target.value)} /></label>
        <div className="delivery-actions"><span>{t('提交后立即重新派发此步骤，下游依赖步骤需重新验收。', 'This step will run again. Dependent steps will need another review.')}</span>
          <button type="button" className="desk-quiet" disabled={busy} onClick={() => setReturning(false)}>{t('取消', 'Cancel')}</button>
          <button className="desk-primary" disabled={busy || revisionChanged || !stepId || !reason.trim()}>{t('确认退回并重新执行', 'Return and rerun')}</button>
        </div>
      </form>}
    </>}
  </section>
}

export function TurnHistory({ runs, onInspect }: { runs: Run[]; onInspect: (code: string, runId: string) => void }) {
  const { t, locale } = useLocale()
  const [more, setMore] = useState(false)
  if (!runs.length) return null
  return <section className="desk-panel turn-history">
    <header><History size={16} /><h2>{t('执行时间线', 'Execution timeline')}</h2><span className="desk-number">{runs.length}</span>
      {runs.length > 5 && <button className="desk-link" onClick={() => setMore(!more)} aria-expanded={more}>{more ? t('收起', 'Show less') : t('查看全部', 'Show all')}</button>}
    </header>
    {runs.slice(0, more ? undefined : 5).map(run => {
      const time = new Date(run.startedAt)
      const detail = runSummary(run, locale)
      return <details key={run.id} className="turn-line">
        <summary><time dateTime={run.startedAt} title={formatTimestamp(run.startedAt, locale)}>{Number.isFinite(time.getTime()) ? formatClock(time) : '—'}</time>
          <code>{run.projectCode}</code><strong>{plainTurn(run.turnKind, locale)}</strong>
          <span className="desk-state" data-state={nodeToneFromState(run.state)}><i />{plainState(run.state, locale)}</span>
          <RunFinalizationBadge run={run} />
          <small>{run.elapsedSeconds ? formatElapsed(run.elapsedSeconds) : t('<1 秒', '<1s')}</small><ChevronDown size={14} /></summary>
        <div><span>{run.harness} · {run.id} · {formatTimestamp(run.startedAt, locale)}</span>
          <p>{detail}</p>
          <RunFinalizationNotice run={run} />
          <button className="desk-link" onClick={() => onInspect(run.projectCode, run.id)}>{t('查看本轮记录', 'Inspect this turn')}<ArrowUpRight size={14} /></button>
        </div>
      </details>
    })}
  </section>
}
