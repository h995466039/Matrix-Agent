import type { CollaborationSnapshot, MissionAction, MissionStep, MissionVerification } from '../types.js'
import { ACTIVE_TURN_STATES, stepIsSettled } from './shared.js'

type RecoverySnapshot = Pick<
  CollaborationSnapshot,
  'mission' | 'steps' | 'plan' | 'turns' | 'escalations' | 'pendingQuestions' | 'assignment' | 'verifications' | 'decisions'
>

const activeRunStates = new Set(['queued', 'running', 'paused', 'waiting', 'blocked'])

export function verificationCoverage(steps: MissionStep[], verifications: MissionVerification[]) {
  const repositories = [...new Set(steps.map(step => step.projectCode.toUpperCase()))]
  const reports = new Map(verifications
    .filter(item => item.scope === 'repo')
    .map(item => [item.subject.toUpperCase(), item]))
  const missing = repositories.filter(code => !reports.has(code))
  return { repositories, reports, missing }
}

function blockedByHuman(snapshot: RecoverySnapshot): boolean {
  if (snapshot.mission.openQuestions || snapshot.pendingQuestions?.some((message) => message.state === 'pending')) return true
  if (snapshot.mission.threads?.some(thread => ['escalated', 'review', 'waiting_reply'].includes(thread.state))) return true
  if (snapshot.escalations.some((message) => message.state === 'pending')) return true
  if (snapshot.decisions.some((decision) => decision.state === 'needs_human')) return true
  if (snapshot.assignment && (!snapshot.assignment.startedAt || snapshot.assignment.confirmation?.state !== 'bound')) return true
  return false
}

function hasActiveRun(snapshot: RecoverySnapshot): boolean {
  return snapshot.mission.activeRuns > 0 || snapshot.turns.some((run) =>
    activeRunStates.has(run.state) ||
    (run.turnState && ACTIVE_TURN_STATES.includes(run.turnState)) ||
    (run.finalization && run.finalization.state !== 'completed'),
  )
}

function action(label: string, labelEn: string, reason: string, reasonEn: string): MissionAction {
  return {
    id: 'continue-mission',
    kind: 'continue_mission',
    label,
    labelEn,
    tone: 'primary',
    enabled: true,
    reason,
    reasonEn,
    source: 'coordinator',
  }
}

export function buildRecoveryAction(snapshot: RecoverySnapshot): MissionAction | undefined {
  const { mission, plan, steps } = snapshot
  if (mission.intent !== 'build' || !['implementing', 'verifying'].includes(mission.phase)) return undefined
  if (mission.status === 'blocked' || mission.status === 'canceled' || mission.status === 'completed') return undefined
  if (mission.dispatchHold || blockedByHuman(snapshot) || hasActiveRun(snapshot)) return undefined
  if (!plan || plan.state !== 'aligned' || steps.length === 0) return undefined
  const verifications = snapshot.verifications.filter(item => item.planId === plan.id)
  if (verifications.some(item => item.state !== 'passed')) return undefined

  const unsettled = steps.filter(step => !stepIsSettled(step))
  if (unsettled.some(step => step.state !== 'pending' && step.state !== 'ready')) return undefined

  if (mission.phase === 'implementing') {
    const settled = new Set(steps.filter(stepIsSettled).map(step => step.id))
    const ready = unsettled.filter(step => (step.dependsOn ?? []).every(id => settled.has(id)))
    if (ready.length > 0) {
      const repositories = [...new Set(ready.map((step) => step.projectCode))].join('、')
      return action(
        '继续派发未完成步骤',
        'Resume pending steps',
        `Agent 回合已停止，但 ${repositories} 仍有步骤未派发；继续后会保留已有结果并只推进当前依赖已满足的步骤。`,
        `Agent turns are idle, but ${repositories} still have undispatched steps. Resume keeps existing results and advances only ready dependencies.`,
      )
    }
    if (unsettled.length === 0) {
      return action(
        '继续协同验证',
        'Continue collaborative verification',
        '所有实施步骤已有结果，继续后只会启动或汇总协同验证，不会重复执行实现回合。',
        'All implementation steps have results. Continue starts or aggregates verification without rerunning implementation turns.',
      )
    }
    return undefined
  }

  if (unsettled.length > 0) return undefined
  const { missing } = verificationCoverage(steps, verifications)
  if (missing.length > 0) {
    return action(
      '补齐缺失的验证回合',
      'Resume missing verification turns',
      `还未收到 ${missing.join('、')} 的验证报告；继续后只补派缺失仓库。`,
      `Verification reports are missing for ${missing.join(', ')}. Resume dispatches only those repositories.`,
    )
  }
  return action(
    '重新汇总验证结果',
    'Reconcile verification results',
    '各仓库验证结果已存在，但任务还停在验证阶段；继续只重新汇总当前证据。',
    'Repository verification results exist, but the mission is still in verification. Continue only reconciles current evidence.',
  )
}
