import { createHmac, randomBytes } from 'node:crypto'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { MissionInterface, MissionStep } from '../types.js'
import type { DirectionInput, DirectionPreview, DirectionStepImpact, DirectionSubmission } from './direction-types.js'
import type { MissionRowLite } from './shared.js'
import { loadDeliveries } from './delivery.js'
import { getDispatchHold } from './dispatch-control.js'
import { currentPlan, listInterfaces, listSteps, listVerifications } from './steps-store.js'

// Stateless, short-lived previews. Restarting the service requires a new preview,
// but never loses a committed direction. The same inputs must still match at commit.
const previewKey = randomBytes(32)
const previewLifetime = 10 * 60_000

function expandScope(targets: string[], steps: MissionStep[], interfaces: MissionInterface[]) {
  const impacts = new Map<string, DirectionStepImpact>()
  const affected = new Set<string>()
  const add = (code: string, reason: DirectionStepImpact['reason'], detail: string, trigger?: string) => {
    if (affected.has(code)) return
    affected.add(code)
    const own = steps.filter(step => step.projectCode === code)
    const first = trigger ?? own[0]?.id
    for (const step of own) {
      const sameProject = step.id !== first
      impacts.set(step.id, {
        stepId: step.id, projectCode: code, title: step.title, state: step.state,
        acceptanceState: step.acceptanceState,
        needsReview: step.state === 'done' || step.acceptanceState === 'accepted',
        reason: sameProject ? 'same_project' : reason,
        detail: sameProject ? `${code} 共用工作区，同仓步骤一并重验。` : detail,
      })
    }
  }
  for (const code of targets) add(code, 'target', `指定调整 ${code}。`)
  // Set iteration visits additions. A downstream step reopens its repository,
  // which can itself have further dependents and bidirectional contracts.
  for (const code of affected) {
    const upstream = new Set(steps.filter(s => s.projectCode === code).map(s => s.id))
    for (const step of steps) {
      if (step.dependsOn.some(id => upstream.has(id))) {
        add(step.projectCode, 'dependency', `依赖 ${code} 的步骤结果。`, step.id)
      }
    }
    for (const edge of interfaces) {
      if (edge.state === 'deprecated') continue
      const [from, to] = [edge.fromProjectCode.toUpperCase(), edge.toProjectCode.toUpperCase()]
      if (from !== code && to !== code) continue
      add(from === code ? to : from, 'interface', `与 ${code} 共用接口「${edge.topic || '未命名'}」。`)
    }
  }
  return { affectedProjectCodes: [...affected], steps: steps.flatMap(s => impacts.get(s.id) ?? []) }
}

/** Read-only even for legacy missions without materialized threads or plans. */
export function previewDirection(db: RelayDatabase, mission: MissionRowLite, input: DirectionInput, revision?: string) {
  const id = mission.id
  if (input.messageId && !db.prepare('SELECT id FROM mission_messages WHERE id = ? AND mission_id = ?').get(input.messageId, id)) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', '引用消息不属于当前任务。', 'Referenced message is not in this mission.')
  }
  const roster = db.prepare(`SELECT p.code, p.id, t.id AS threadId, t.state, t.turn_budget, t.round_grants,
    t.agent_id, t.harness, t.updated_at, p.writer_lock FROM projects p
    LEFT JOIN mission_threads t ON t.mission_id = ? AND t.project_id = p.id
    WHERE p.id IN (SELECT value FROM json_each(?)) ORDER BY p.code`).all(id, mission.project_ids_json) as Array<{
      id: string; code: string; threadId: string | null; state: string | null; writer_lock: string | null
    }>
  const codes = roster.map(t => t.code)
  const projectCodes = [...new Set(input.projectCodes?.map(c => c.trim().toUpperCase()) ?? codes)].sort()
  if (projectCodes.length === 0 || projectCodes.some(code => !codes.includes(code))) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择当前任务中的仓库。', 'Choose repositories in the current mission.')
  }
  const plan = currentPlan(db, id)
  const planId = db.prepare('SELECT plan_id FROM missions WHERE id = ?').get(id)?.plan_id
  const steps = plan ? listSteps(db, id).filter(s => s.planId === plan.id) : []
  const interfaces = plan ? listInterfaces(db, id).filter(i => i.planId === plan.id) : []
  const verifications = plan ? listVerifications(db, id).filter(v => v.planId === plan.id) : []
  const acks = plan ? db.prepare('SELECT project_id, state, updated_at FROM mission_plan_acks WHERE plan_id = ? ORDER BY project_id').all(plan.id) : []
  const scope = expandScope(projectCodes, steps, interfaces)
  const affectedSteps = steps.filter(s => scope.affectedProjectCodes.includes(s.projectCode))
  const delivery = loadDeliveries(db, [id]).get(id)
  const hold = getDispatchHold(db, id)
  const runs = db.prepare(`SELECT r.id, r.rowid AS ordinal, r.state, r.turn_kind, r.turn_state,
    r.attempt, r.started_at, p.code FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE r.mission_id = ? ORDER BY r.rowid`).all(id) as Array<{
      id: string; ordinal: number; state: string; turn_state: string; code: string
    }>
  const pending = db.prepare(`SELECT id, type FROM mission_messages WHERE mission_id = ? AND state = 'pending'
    AND type IN ('question','escalation') ORDER BY seq`).all(id)
  const approvals = db.prepare(`SELECT id, state FROM approvals WHERE mission_id = ? ORDER BY id`).all(id)
  const decisions = db.prepare(`SELECT MAX(rowid) AS latest, COUNT(*) FILTER (WHERE state = 'needs_human') AS pending
    FROM mission_decisions WHERE mission_id = ?`).get(id)!
  const blockers = new Set<string>()
  const warnings: string[] = []
  const closed = mission.status === 'completed' || mission.phase === 'completed'
  const canceled = mission.phase === 'canceled' || mission.status === 'canceled'
  const canNotify = mission.intent === 'build' && !closed && !canceled
  if (mission.intent !== 'build' || canceled) blockers.add('仅未取消的开发任务可调整方向。')
  if (closed) {
    if (delivery?.state !== 'pending') blockers.add(delivery?.state === 'accepted' ? '交付已接受，不能再调整方向。' : '任务已结束且没有待确认的交付。')
    else warnings.push('将退回本轮待交付结果，按原计划重新调度并验证。')
  } else if (mission.phase !== 'implementing' && mission.phase !== 'reworking') {
    blockers.add('仅执行中、返工中或已完成且待交付的任务可重验。')
  }
  if (!plan || plan.id !== planId || plan.state !== 'aligned' || acks.some(ack => ack.state !== 'accepted')) {
    blockers.add('当前计划尚未完成对齐和确认。')
  }
  if (mission.status === 'blocked' && mission.phase !== 'reworking') blockers.add('任务受阻，请先处理阻塞。')
  if (!affectedSteps.length) blockers.add('所选仓库在当前计划中没有可重验的步骤。')
  if (hold) blockers.add('调度已暂缓，请先恢复调度。')
  if (approvals.some(a => a.state === 'pending')) blockers.add('存在待处理审批，请先完成审批。')
  if (pending.length || decisions.pending) blockers.add('存在待答问题或人工裁决，请先处理。')
  if (interfaces.some(i => i.state === 'conflict' || i.state === 'changed')) blockers.add('当前计划有未对齐的接口变更。')
  const running = new Set<string>()
  for (const run of runs) {
    if (['running', 'paused'].includes(run.state)) running.add(run.code)
    else if (['waiting', 'queued', 'blocked'].includes(run.state) || ['pending_dependency', 'review', 'escalated', 'waiting_reply'].includes(run.turn_state)) {
      blockers.add(`${run.code} 有排队、待验收或受阻的回合，请先处理。`)
    }
  }
  for (const step of steps) {
    if (step.state === 'running') running.add(step.projectCode)
    if (step.state === 'blocked') blockers.add(`${step.projectCode} 的步骤「${step.title}」受阻。`)
  }
  const runningProjectCodes = [...running]
  if (running.size) blockers.add(`${runningProjectCodes.join('、')} 仍在执行，重验须等待回合结束，不会强行停止。`)
  for (const code of scope.affectedProjectCodes) {
    const thread = roster.find(t => t.code === code)
    const own = affectedSteps.filter(s => s.projectCode === code)
    if (!thread || own.some(s => !s.threadId || s.threadId !== thread.threadId || s.projectId !== thread.id)) {
      blockers.add(`${code} 未关联到本任务的有效仓库线程。`)
    }
    if (thread?.state && ['escalated', 'waiting_reply', 'waiting_dependency', 'review', 'active'].includes(thread.state)) blockers.add(`${code} 的线程尚未空闲。`)
    if (thread?.writer_lock) blockers.add(`${code} 的仓库写锁尚未释放。`)
    if (plan && !own.length) warnings.push(`${code} 没有计划步骤，仅收到通知。`)
  }
  if (affectedSteps.some(s => s.acceptanceState === 'waived')) blockers.add('影响范围包含人工跳过的步骤，不能自动撤销豁免。')
  if (scope.steps.some(s => s.needsReview)) warnings.push('已验收的受影响步骤将重新执行和验收。')
  if (verifications.length) warnings.push('重验将清除当前计划的旧验证结论，全部参与仓库重新验证。')
  const issued = revision?.split('.')[0] ?? String(Date.now())
  const signature = createHmac('sha256', previewKey).update(JSON.stringify([
    issued, id, input.text, input.messageId, projectCodes, mission.phase, mission.status, mission.intent,
    roster, planId, plan, acks, steps, interfaces, verifications, delivery, hold, runs, pending, approvals, decisions,
  ])).digest('hex')
  const preview: DirectionPreview = {
    revision: `${issued}.${signature}`, projectCodes, ...scope, runningProjectCodes,
    blockers: [...blockers], warnings, canRevalidate: blockers.size === 0, canNotify,
  }
  return { preview, plan, affectedSteps, delivery, verifications, runBoundary: runs.at(-1)?.ordinal ?? 0 }
}

export function validateSubmission(input: DirectionSubmission, preview: DirectionPreview) {
  const revalidate = input.mode === 'revalidate'
  if (revalidate && !input.revision) {
    throw new ApiError(400, 'VALIDATION_ERROR', '重验前请先预览影响范围。', 'A preview revision is required for revalidation.')
  }
  if (input.revision !== undefined) {
    const age = Date.now() - Number(input.revision.split('.')[0])
    if (input.revision !== preview.revision || !Number.isFinite(age) || age < 0 || age > previewLifetime) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '方向预览已失效，请重新预览后提交。', 'The preview is stale. Review the current impact before submitting.')
    }
  }
  if (revalidate ? !preview.canRevalidate : !preview.canNotify) {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', revalidate ? preview.blockers.join(' ') : '仅未结束的开发任务可发送方向通知。',
      'Direction change is unavailable in the current state.', { blockers: preview.blockers })
  }
}
