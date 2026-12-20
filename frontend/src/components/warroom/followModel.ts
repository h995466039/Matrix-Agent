import type { Run } from '../../types'

export interface FollowTarget {
  projectCode: string
  projectId: string
  runId: string
  attempt: number
  startedAt?: string
  harness?: string
}

export type FollowRun = Pick<Run, 'id' | 'attempt' | 'projectId' | 'projectCode' | 'startedAt' | 'harness'>

export function followKey(target: Pick<FollowTarget, 'runId' | 'attempt'> | undefined) {
  return target ? `${target.runId}:${target.attempt}` : ''
}

export function sameFollowAttempt(target: FollowTarget, run: Pick<Run, 'id' | 'attempt' | 'projectCode'>) {
  return run.id === target.runId && (run.attempt ?? 1) === target.attempt &&
    run.projectCode.toUpperCase() === target.projectCode.toUpperCase()
}

export function followTargetFromRun(run: FollowRun): FollowTarget {
  return {
    projectCode: run.projectCode,
    projectId: run.projectId,
    runId: run.id,
    attempt: run.attempt ?? 1,
    startedAt: run.startedAt,
    harness: run.harness,
  }
}

/**
 * Returns the earliest attempt that is strictly newer than the followed one
 * for the same project. The caller must not switch automatically: this only
 * feeds the explicit "started attempt N · switch" prompt.
 */
export function nextFollowAttempt(target: FollowTarget, runs: FollowRun[]): FollowRun | undefined {
  const candidates = runs.filter(run => {
    if (run.projectCode.toUpperCase() !== target.projectCode.toUpperCase()) return false
    if (run.id === target.runId) return (run.attempt ?? 1) > target.attempt
    if (run.id !== target.runId) {
      if (target.startedAt && run.startedAt) return run.startedAt > target.startedAt
      return (run.attempt ?? 1) > target.attempt
    }
    return false
  })
  return candidates.toSorted((left, right) =>
    (left.startedAt ?? '').localeCompare(right.startedAt ?? '') || (left.attempt ?? 1) - (right.attempt ?? 1))[0]
}

/** Desktop member band shows at most five members; the rest live in the +N list. */
export function memberBand(codes: string[], limit = 5) {
  const unique = [...new Set(codes.map(code => code.toUpperCase()))]
  return { visible: unique.slice(0, limit), hidden: unique.slice(limit) }
}

export type MemberStatusTone = 'live' | 'waiting' | 'verified' | 'failed' | 'idle'

export interface MemberStatus {
  label: string
  tone: MemberStatusTone
}

export function memberStatus(input: {
  locale: 'zh' | 'en'
  takeover: boolean
  turn?: Pick<Run, 'state' | 'turnKind'>
  stepCount: number
  acceptedSteps: number
}): MemberStatus {
  const zh = input.locale === 'zh'
  if (input.takeover) return { label: zh ? '已接管' : 'Taken over', tone: 'waiting' }
  if (input.turn?.state === 'running') return { label: zh ? '执行中' : 'Running', tone: 'live' }
  if (input.turn?.state === 'queued') return { label: zh ? '排队中' : 'Queued', tone: 'waiting' }
  if (input.turn?.state === 'blocked' || input.turn?.state === 'waiting') {
    return { label: zh ? '等待中' : 'Waiting', tone: 'waiting' }
  }
  if (input.turn?.state === 'failed' || input.turn?.state === 'canceled') {
    return { label: zh ? '未完成' : 'Not completed', tone: 'failed' }
  }
  if (input.stepCount > 0 && input.acceptedSteps >= input.stepCount) {
    return { label: zh ? '已完成' : 'Completed', tone: 'verified' }
  }
  if (input.turn && ['passed', 'completed'].includes(input.turn.state)) {
    return { label: zh ? '已结束' : 'Ended', tone: 'verified' }
  }
  if (input.turn) return { label: input.turn.turnKind === 'align' ? (zh ? '分析中' : 'Analyzing') : (zh ? '等待中' : 'Waiting'), tone: 'idle' }
  return { label: zh ? '尚未派发' : 'Not dispatched', tone: 'idle' }
}
