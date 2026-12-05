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
