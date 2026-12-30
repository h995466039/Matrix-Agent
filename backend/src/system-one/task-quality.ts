import type { QualityFinding, TaskReview } from '../types/collab-assistance.js'
import type { Batch, BatchResult } from './adapter.js'
import { choice, sanitize } from './policy.js'

const TASK_LIMIT = 720
const REPORT_LIMIT = 1100

export interface StepReviewInput {
  conversationId: string
  goalInputId: string
  planId: string
  planVersion: number
  stepId: string
  attemptId: string
  task: string
  report: string
  fact?: 'missing' | 'conflict'
  isCurrent: () => boolean
}

export function qualityBatch(task: string, report: string, authToken: string): Batch {
  return {
    state: {
      task: sanitize(task, authToken, TASK_LIMIT),
      report: sanitize(report, authToken, REPORT_LIMIT),
    },
    questions: {
      coverage: {
        kind: 'choice', prompt: '报告是否覆盖任务要求？',
        options: { pass: '已覆盖', fail: '存在遗漏', unknown: '无法判断' },
      },
      evidence: {
        kind: 'choice', prompt: '执行报告中是否提供了验证证据？',
        options: { pass: '有测试结果或可核查的具体输出', fail: '只有笼统描述', unknown: '无法判断' },
      },
      consistency: {
        kind: 'choice', prompt: '报告中的结果与任务目标是否一致？',
        options: { pass: '一致', fail: '有冲突或失败', unknown: '无法判断' },
      },
    },
  }
}

export function assessQuality(result: BatchResult | null, input: { task?: string; report: string; fact?: 'missing' | 'conflict' }) {
  const { fact, report, task = '' } = input
  const truncated = task.length > TASK_LIMIT || report.length > REPORT_LIMIT
  // A bare completion claim cannot by itself substantiate a result, even if
  // the classifier is confident. A concrete reference still needs review.
  const hasAssertion = /\b(?:assert(?:\.\w+)?|expect)\s*\(|断言[^。\n]{1,80}(?:等于|为|[=<>])\s*\S/.test(report)
  const hasCount = /\d+\s*(?:项|条|个)?\s*(?:通过|失败|passed|failed)|(?:通过|失败)\s*\d+\s*项/i.test(report)
  const failedTests = /(?:^|[^.\d])[1-9]\d*\s*(?:项|条|个)?\s*(?:失败|failed\b)|失败\s*[1-9]\d*\s*项/i.test(report)
  const hasReference = hasAssertion || hasCount || /验证记录|测试结果|输出|\b(output|HTTP \d{3})\b|\w+\.\w+/i.test(report)
  const checks = (['coverage', 'evidence', 'consistency'] as const).map((kind) => {
    const answer = choice(result?.answers[kind], ['pass', 'fail'])
    let passed: boolean | null = answer ? answer === 'pass' : null
    if (truncated && passed) passed = null
    if (kind === 'evidence') {
      if (fact === 'missing' || (passed && !hasReference)) passed = false
      // Surface concrete records even when the model abstains. They only
      // establish evidence presence, never coverage or successful execution.
      if (passed === null && (hasAssertion || hasCount)) return { kind, passed: true, source: 'report' as const }
    }
    if (kind === 'consistency' && (fact === 'conflict' || failedTests)) passed = false
    return { kind, passed }
  })
  let finding: QualityFinding = 'unknown'
  if (fact) finding = fact
  else if (checks.some((check) => check.kind === 'consistency' && check.passed === false)) finding = 'conflict'
  else if (checks.some((check) => check.kind === 'coverage' && check.passed === false)) finding = 'missing'
  else if (checks.some((check) => check.kind === 'evidence' && check.passed === false)) finding = 'indirect'
  else if (checks.every((check) => check.passed)) finding = 'supported'
  return { checks, finding } satisfies Pick<TaskReview, 'checks' | 'finding'>
}
