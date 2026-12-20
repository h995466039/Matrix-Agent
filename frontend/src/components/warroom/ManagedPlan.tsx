import { CheckCheck, GitFork, ShieldCheck } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { canSendManaged, reviewedAuthorization } from '../../state/managedSession'
import { isClosed } from '../../state/workspace'
import type { CollaborationSnapshot, ManagedCommand, ManagedSession } from '../../types'
import { stepLabel } from './MissionDispatch'
import { plainPlanState } from './plainLanguage'

interface PlanProps {
  snapshot: CollaborationSnapshot
  session?: ManagedSession
  busy: boolean
  approvals: number
  onSend: (command: ManagedCommand) => void
  onPlan: () => void
}

export function ManagedPlan({ snapshot, session, busy, approvals, onSend, onPlan }: PlanProps) {
  const { t: translate, locale } = useLocale()
  const { mission, plan, steps } = snapshot
  if (mission.intent !== 'build' || !plan) return null
  const authorization = reviewedAuthorization(snapshot, session)
  const pending = !isClosed(mission) && !authorization?.authorized
  const command = authorization && { kind: 'authorize' as const, digest: authorization.digest }
  const disabled = busy || !!approvals || !command || !canSendManaged(command, snapshot, session)
  const reason = mission.dispatchHold ? translate('先恢复调度，再确认计划。', 'Resume dispatch before confirming the plan.')
    : approvals ? translate('先处理待审批事项。', 'Resolve pending approvals first.')
    : session?.decisions?.length ? translate('请先处理协调员提请的决策。', 'Resolve coordinator requests before authorization.')
    : session?.job ? translate('请等待协调员汇报，或重试失败的调用。', 'Wait for the coordinator report or retry the failed turn.')
    : !authorization ? translate('正在等待计划对齐和最新汇报，暂不能授权。', 'Authorization requires an aligned plan and a current report.') : ''
  const byId = new Map(steps.map(step => [step.id, step]))
  if (authorization?.authorized && !authorization.renewal && !pending) {
    const projects = [...new Set(steps.map(step => step.projectCode))].join(' / ')
    return <section className="pm-plan pm-plan--compact" aria-label={translate('已授权计划', 'Authorized plan')}>
      <header><GitFork size={16} /><strong>{translate('执行计划', 'Execution plan')} v{plan.version}</strong>
        <span>{translate(`${projects} · ${steps.length} 步`, `${projects} · ${steps.length} steps`)}</span>
        <span className="pm-signed"><CheckCheck size={15} />{translate('已授权', 'Authorized')}</span>
        <button type="button" className="desk-link" onClick={onPlan}>{translate('核对计划', 'Review plan')}</button>
      </header>
    </section>
  }
  return <section className="pm-plan" aria-label={translate('托管计划', 'Managed plan')}>
    <header><GitFork size={17} /><strong>{translate('执行计划', 'Execution plan')} · v{plan.version}</strong>
      {authorization?.authorized ? <span className="pm-signed"><CheckCheck size={16} />{translate('已授权', 'Authorized')}</span>
        : <span>{plan.state === 'aligned' ? translate('已对齐', 'Aligned') : plainPlanState(plan.state, locale)}</span>}
      <button className="desk-link" onClick={onPlan}>{translate('计划详情', 'Plan details')}</button>
    </header>
    {authorization?.renewal && <p className="pm-warning">{translate('执行范围已变化，原授权不再适用。请重新核对当前计划。', 'The scope has changed. Review this plan again before resuming.')}</p>}
    <details key={`${plan.id}:${authorization?.digest ?? plan.version}:${pending}`}>
      <summary>{translate(`分工、依赖与验收 · ${steps.length} 步`, `Work, dependencies and acceptance · ${steps.length} steps`)}
        <span>{[...new Set(steps.map(step => step.projectCode))].join(' / ')}</span>
      </summary>
      {plan.summary && <p>{plan.summary}</p>}
      <ol>{steps.map(step => {
        const criteria = [...new Set([...step.acceptance, ...step.acceptanceChecks.filter(check => check.required).map(check => check.label)])]
        return <li key={step.id}>
          <strong>{step.projectCode} · {step.title}</strong><small>{stepLabel(step, snapshot, locale)}</small>
          {step.description && step.description !== step.title && <p>{step.description}</p>}
          {!!step.dependsOn.length && <p>{translate('前置：', 'Requires: ')}{step.dependsOn.map(dependency => {
            const predecessor = byId.get(dependency)
            return predecessor ? `${predecessor.projectCode} · ${predecessor.title}` : dependency
          }).join(' / ')}</p>}
          {!!criteria.length && <p>{translate('验收：', 'Acceptance: ')}{criteria.join(' / ')}</p>}
        </li>
      })}</ol>
      {authorization && <code>{translate('版本摘要', 'Revision')} · {authorization.digest}</code>}
    </details>
    {pending && <footer>
      <p>{translate('仅实施与验证当前计划，不合并、推送或发布。', 'Work and verification only. No merge, push or release.')}</p>
      {reason && <p role="status">{reason}</p>}
      <button className="desk-primary" disabled={disabled} onClick={() => command && onSend(command)}>
        <ShieldCheck size={16} />{translate('确认计划并托管执行', 'Confirm plan and delegate execution')}
      </button>
    </footer>}
  </section>
}
