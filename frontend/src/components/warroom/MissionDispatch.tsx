import { Pause, Play } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { isClosed } from '../../state/workspace'
import type { CollaborationSnapshot, Mission, MissionAction, MissionStep } from '../../types'
import type { InterventionProps } from './CollaborationRoom'
import { plainState } from './plainLanguage'
import '../../styles/intervention.css'

interface DispatchProps extends Pick<InterventionProps, 'onControl'> {
  mission: Mission
  snapshot: CollaborationSnapshot | null
  busy: boolean
  onAction: (action: MissionAction) => void
}

export function isStartAction(action: MissionAction) {
  return action.kind === 'approve_plan' || action.kind === 'start_implementation'
}

export function stepLabel(step: MissionStep, snapshot: CollaborationSnapshot | null, locale: 'zh' | 'en') {
  if (step.state !== 'running') return plainState(step.state, locale)
  const turn = step.runId && snapshot?.turns.find(candidate => candidate.id === step.runId)
  if (turn) return plainState(turn.state, locale)
  if (step.runId) return locale === 'zh' ? '已派发' : 'Dispatched'
  return locale === 'zh' ? '待调度' : 'Not dispatched'
}

export function MissionDispatch({ mission, snapshot, busy, onControl, onAction }: DispatchProps) {
  const { t } = useLocale()
  if (!snapshot || mission.intent !== 'build' || isClosed(mission)) return null
  const hold = mission.dispatchHold
  const start = !mission.managed && !hold && snapshot.actions.find(isStartAction)
  const assignment = snapshot.assignment
  const needsBinding = assignment && (!assignment.current || assignment.confirmation?.state !== 'bound'
    || !snapshot.plan || assignment.confirmation.planId !== snapshot.plan.id || assignment.confirmation.planVersion !== snapshot.plan.version)
  const beforeWork = mission.phase === 'planned' || mission.phase === 'aligning'
  const description = hold
    ? beforeWork
      ? t('恢复调度不会开工，仍需确认计划。', 'Resuming does not start work. Confirm the plan separately.')
      : t('当前回合继续运行。恢复后，已开工的任务可能继续派发。', 'Current turns continue. Resuming may dispatch more work on a started task.')
    : start && needsBinding ? t('请返回任务蓝图，核对实际计划并重新确认分工。', 'Review the actual plan and confirm the assignment in Blueprint before starting.')
    : start ? t(start.reason, start.reasonEn)
      : t('暂缓只拦截新的实施与验证，不中断当前回合。', 'A hold blocks new work and verification, not active turns.')
  return <section className="mission-dispatch" aria-label={t('调度控制', 'Dispatch controls')} data-held={!!hold}>
    <div>
      <strong>{hold ? t('已暂缓新执行与验证', 'Work and verification on hold') : start ? t('尚未开工', 'Not started') : t('任务调度', 'Dispatch')}</strong>
      <span>{description}</span>
    </div>
    <button className={hold ? 'desk-primary' : 'desk-outlined'} disabled={busy}
      onClick={() => void onControl(hold ? { action: 'resume', holdId: hold.id } : { action: 'hold' })}>
      {hold ? <Play size={15} /> : <Pause size={15} />}{hold ? t('恢复调度', 'Resume dispatch') : t('暂缓新执行', 'Hold new work')}
    </button>
    {start && <button className="desk-primary" disabled={busy || !start.enabled || needsBinding} onClick={() => onAction(start)}>
      <Play size={15} />{t(start.label, start.labelEn)}
    </button>}
  </section>
}
