import type { AnswerRound, Locale, Run, RunFinalizationState } from '../../types'
import type { StationRoute } from '../../state/stationRoute'

const LABELS: Record<RunFinalizationState, [string, string]> = {
  pending: ['结果归档排队中', 'Result handoff queued'],
  running: ['正在归档结果', 'Finalizing result'],
  retrying: ['结果归档未完成，正在重试', 'Result handoff failed; retrying'],
  completed: ['结果已归档', 'Result finalized'],
}

export type AnswerRoundTarget = AnswerRound['targets'][number]
export type AnswerRoundState = AnswerRoundTarget['state']

export interface AnswerRoundRow {
  target: AnswerRoundTarget
  run?: Run
  response: string
  reason: string
}

const ANSWER_STATE_LABELS: Record<AnswerRoundState, [string, string]> = {
  answered: ['已回复', 'Answered'],
  failed: ['执行失败', 'Failed'],
  empty: ['无正文', 'No answer'],
  active: ['处理中', 'In progress'],
  finalizing: ['结果归档中', 'Finalizing'],
  missing: ['未派发', 'Not dispatched'],
}

export function finalizationLabel(state: RunFinalizationState, locale: Locale): string {
  return LABELS[state][locale === 'zh' ? 0 : 1]
}

export function answerTargetLabel(state: AnswerRoundState, locale: Locale): string {
  return ANSWER_STATE_LABELS[state][locale === 'zh' ? 0 : 1]
}

export function finalizationIncomplete(run: Pick<Run, 'finalization'> | undefined): boolean {
  return Boolean(run?.finalization && run.finalization.state !== 'completed')
}

export function finalizationNeedsAttention(run: Pick<Run, 'finalization'> | undefined): boolean {
  return run?.finalization?.state === 'retrying'
}

export function pendingFinalizations(turns: Run[]): Run[] {
  return turns.filter(finalizationIncomplete).toSorted((left, right) =>
    Number(finalizationNeedsAttention(right)) - Number(finalizationNeedsAttention(left)))
}

export function finalizationTarget(run: Run): StationRoute | undefined {
  if (!run.attempt) return
  return { page: 'missions', mission: run.missionId, project: run.projectId, run: run.id, attempt: run.attempt }
}

export function agentResponse(run: Run, locale: Locale): string {
  const output = (locale === 'en' && run.engineResultEn?.trim()) || run.engineResult?.trim()
  if (output) return output
  if (run.turnKind !== 'answer' || run.state !== 'completed') return ''
  return (locale === 'en' && run.result.summaryEn.trim()) || run.result.summary.trim()
}

export function matchAnswerRun(target: AnswerRoundTarget, turns: readonly Run[]): Run | undefined {
  if (!target.runId) return undefined
  return turns.find(run =>
    run.id === target.runId &&
    run.projectId === target.projectId &&
    (target.attempt === undefined || (run.attempt ?? 1) === target.attempt),
  )
}

function localizedReason(run: Run | undefined, locale: Locale): string {
  if (!run) return ''
  const pick = (zh?: string, en?: string) =>
    ((locale === 'en' && en?.trim()) || zh?.trim() || en?.trim() || '')
  return pick(run.blockedReason, run.blockedReasonEn) ||
    pick(run.result.summary, run.result.summaryEn) ||
    pick(run.currentActivity, run.currentActivityEn) ||
    pick(run.lastEvent, run.lastEventEn)
}

function answerTargetReason(
  target: AnswerRoundTarget,
  run: Run | undefined,
  locale: Locale,
): string {
  const explicit = target.reason?.trim() || ''
  const fallback = localizedReason(run, locale)
  switch (target.state) {
    case 'answered':
      if (explicit) return explicit
      if (!run) return locale === 'zh' ? '回复已收到，正文正在同步。' : 'Reply received. Loading its text.'
      return locale === 'zh' ? '回复已收到。' : 'Reply received.'
    case 'failed':
      return explicit || fallback || (locale === 'zh' ? '本仓库执行失败，尚未返回有效回复。' : 'This repository failed before returning a reply.')
    case 'finalizing':
      return run?.finalization?.lastError?.trim() || explicit ||
        (locale === 'zh' ? '引擎已结束，结果尚未归档，暂不计为已收齐。' : 'The engine finished, but finalization is incomplete; this reply is not counted as collected yet.')
    case 'active':
      return explicit || fallback || (locale === 'zh' ? '正在等待仓库回复。' : 'Waiting for the repository reply.')
    case 'empty':
      return explicit || (locale === 'zh' ? '仓库没有返回回答正文。' : 'The repository returned no answer text.')
    case 'missing':
      return explicit || (locale === 'zh' ? '首轮尚未派发这个仓库。' : 'No first-round turn has been dispatched to this repository.')
  }
}

export function answerRoundRows(
  answerRound: AnswerRound | undefined,
  turns: readonly Run[],
  locale: Locale,
): AnswerRoundRow[] {
  if (!answerRound) return []
  return answerRound.targets.map(target => {
    const run = matchAnswerRun(target, turns)
    const response = target.state === 'answered' && run ? agentResponse(run, locale) : ''
    return {
      target,
      ...(run ? { run } : {}),
      response,
      reason: answerTargetReason(target, run, locale),
    }
  })
}

export function answerRoundCollected(answerRound: AnswerRound | undefined): number {
  return answerRound?.targets.filter(target => target.state === 'answered').length ?? 0
}
