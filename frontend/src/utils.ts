import { DEFAULT_LOCALE, copy } from './i18n'
import type {
  AcceptanceCheckState,
  AcceptanceGateState,
  ApprovalState,
  ArtifactKind,
  AutonomyLevel,
  Capability,
  CrossReviewState,
  DependencyState,
  EventKind,
  Harness,
  HarnessMode,
  Locale,
  MissionStatus,
  NodeStep,
  RiskLevel,
  RunState,
  RunnerStatus,
  StepState,
  TestCaseStatus,
} from './types'

export function formatElapsed(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = Math.floor(totalSeconds % 60)
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':')
}

export function formatClock(date: Date) {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

export function nowTime() {
  const now = new Date()
  return now.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function formatTimeOfDay(date: Date) {
  return date.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/**
 * Render backend RFC3339 timestamps as compact local date-time labels. Storage
 * keeps UTC; the desktop shell presents the operator's local clock instead of
 * leaking raw ISO strings into the UI.
 */
/**
 * Turn a raw engine JSON line into a short operator-readable preview. The
 * RunDrawer still shows the raw protocol lines for debugging; this helper is
 * only for compact live panels.
 */
export function formatEngineOutputLine(
  value: string | undefined,
  locale: Locale = DEFAULT_LOCALE,
) {
  if (!value) return '—'
  let event: Record<string, unknown>
  try {
    event = JSON.parse(value) as Record<string, unknown>
  } catch {
    return value.slice(0, 220)
  }
  const type = String(event.type ?? event.event ?? event.kind ?? '')
  const asRecord = (input: unknown) =>
    input && typeof input === 'object' ? (input as Record<string, unknown>) : null
  if (type === 'message_update') {
    const assistant = asRecord(event.assistantMessageEvent)
    const delta = assistant?.delta
    if (typeof delta === 'string' && delta.trim()) {
      return `${locale === 'zh' ? '文本' : 'Text'} · ${delta.trim().slice(0, 200)}`
    }
    return locale === 'zh' ? '助手输出中…' : 'Assistant responding…'
  }
  if (type === 'tool_execution_start' || type === 'tool_call' || type === 'tool') {
    const tool = String(event.toolName ?? event.tool ?? event.name ?? '')
    const args = asRecord(event.args) ?? asRecord(event.input) ?? asRecord(event.arguments)
    const detail =
      args?.command ?? args?.path ?? args?.file ?? args?.filePath ?? args?.description ?? ''
    return `${locale === 'zh' ? '工具' : 'Tool'} ${tool}${
      detail ? ` · ${String(detail).slice(0, 160)}` : ''
    }`
  }
  if (type === 'tool_execution_end' || type === 'tool_result' || type === 'tool-result') {
    return locale === 'zh' ? '工具返回结果' : 'Tool result'
  }
  if (type === 'status') {
    const message = String(event.message ?? event.phase ?? event.status ?? '')
    return message || (locale === 'zh' ? '引擎状态更新' : 'Engine status')
  }
  if (type === 'step_start' || type === 'step-start') {
    return locale === 'zh' ? '开始步骤' : 'Step started'
  }
  if (type === 'step_finish' || type === 'step-finish') {
    return locale === 'zh' ? '步骤完成' : 'Step finished'
  }
  if (type === 'final') {
    return locale === 'zh' ? '引擎最终结果' : 'Engine final result'
  }
  return type ? `${type}${value.length > 220 ? '…' : ''}` : value.slice(0, 220)
}

export function formatTimestamp(value: string | undefined, locale: Locale = DEFAULT_LOCALE) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

export const statusLabels: Record<RunState, string> = {
  running: 'Running',
  waiting: 'Waiting',
  blocked: 'Blocked',
  paused: 'Paused',
  passed: 'Passed',
  failed: 'Failed',
  canceled: 'Canceled',
  queued: 'Queued',
  completed: 'Completed',
}

export function harnessOrder(harness: Harness) {
  return ['DSH', 'OPENCODE', 'PI'].indexOf(harness)
}

export function pluralize(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`
}

export function addSecondsToTimeLabel(time: string, secondsToAdd: number) {
  const [hours = '0', minutes = '0', seconds = '0'] = time.split(':')
  const start = new Date()
  start.setHours(Number(hours), Number(minutes), Number(seconds), 0)
  start.setSeconds(start.getSeconds() + secondsToAdd)
  return formatClock(start)
}

export function getRunStateLabel(state: RunState, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].states.run[state]
}

export function getMissionStatusLabel(
  status: MissionStatus,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.mission[status]
}

export function getStepStateLabel(state: StepState, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].states.step[state]
}

export function getArtifactKindLabel(kind: ArtifactKind, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].artifactKinds[kind]
}

export function getEventKindLabel(kind: EventKind, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].eventKinds[kind]
}

export function getRiskLabel(risk: RiskLevel, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].risks[risk]
}

export function getCapabilityLabel(
  capability: Capability,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].capabilities[capability]
}

export function getCrossReviewLabel(
  state: CrossReviewState,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.crossReview[state]
}

export function getDependencyStateLabel(
  state: DependencyState,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.dependency[state]
}

export function getAcceptanceGateStateLabel(
  state: AcceptanceGateState,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.gate[state]
}

export function getAcceptanceCheckStateLabel(
  state: AcceptanceCheckState,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.acceptanceCheck[state]
}

export function getTestCaseStatusLabel(
  status: TestCaseStatus,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.testCase[status]
}

export function getApprovalStateLabel(
  state: ApprovalState,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.approval[state]
}

export function getRunnerStatusLabel(
  status: RunnerStatus,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].states.runner[status]
}

export function getHarnessModeLabel(mode: HarnessMode, locale: Locale = DEFAULT_LOCALE): string {
  return copy[locale].harnessModes[mode].label
}

export function getAutonomyLevelLabel(
  level: AutonomyLevel,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return copy[locale].autonomyLevels[level].label
}

export interface StepProgressCounts {
  done: number
  total: number
  activeLabel: string | null
  activeLabelEn: string | null
  blockedCount: number
  failedCount: number
}

export function getStepProgressCounts(steps: NodeStep[]): StepProgressCounts {
  let done = 0
  let blockedCount = 0
  let failedCount = 0
  let activeStep: NodeStep | undefined
  let blockedStep: NodeStep | undefined
  let failedStep: NodeStep | undefined

  for (const step of steps) {
    if (step.state === 'done') {
      done += 1
    } else if (step.state === 'active' && !activeStep) {
      activeStep = step
    } else if (step.state === 'blocked') {
      blockedCount += 1
      if (!blockedStep) blockedStep = step
    } else if (step.state === 'failed') {
      failedCount += 1
      if (!failedStep) failedStep = step
    }
  }

  const focusStep = activeStep ?? blockedStep ?? failedStep

  return {
    done,
    total: steps.length,
    activeLabel: focusStep ? focusStep.label : null,
    activeLabelEn: focusStep ? focusStep.labelEn : null,
    blockedCount,
    failedCount,
  }
}
