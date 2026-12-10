export type FlakyTriageCategory =
  | 'timing'
  | 'environment'
  | 'data'
  | 'assertion'
  | 'unknown'

export type FlakyTriageTone = 'warn' | 'danger' | 'info'

export interface FlakyTriage {
  category: FlakyTriageCategory
  label: string
  labelEn: string
  reason: string
  reasonEn: string
  suggestion: string
  suggestionEn: string
  tone: FlakyTriageTone
}

export interface FlakyTestInput {
  suite: string
  name: string
  status: string
  errorTrace?: string
  runs: number
  passes: number
  failures: number
  flaky: boolean
}

const RULES: Array<{
  category: FlakyTriageCategory
  tone: FlakyTriageTone
  pattern: RegExp
  label: string
  labelEn: string
  reason: string
  reasonEn: string
  suggestion: string
  suggestionEn: string
}> = [
  {
    category: 'environment',
    tone: 'warn',
    pattern: /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network|socket|\bport\b|connect(?:ion)? (?:refused|failed)|offline|dns|503|502/i,
    label: '环境 / 网络',
    labelEn: 'Environment / network',
    reason: '失败日志出现网络、端口或服务不可达相关字样。',
    reasonEn: 'The trace mentions network, ports, or an unavailable service.',
    suggestion: '检查依赖服务、端口占用、CI 资源和重试策略，先确认环境稳定。',
    suggestionEn: 'Check dependency services, port conflicts, CI capacity, and retries before changing code.',
  },
  {
    category: 'timing',
    tone: 'warn',
    pattern: /timeout|timed out|race|async|await|setTimeout|timer|intermittent|flaky|retry|deadline|ordering/i,
    label: '时序 / 竞态',
    labelEn: 'Timing / race',
    reason: '失败日志出现超时、异步等待或重试相关字样。',
    reasonEn: 'The trace mentions timeouts, async waits, or retries.',
    suggestion: '隔离共享状态，改用确定性等待或显式重试，并检查测试顺序依赖。',
    suggestionEn: 'Isolate shared state, use deterministic waits or explicit retries, and check ordering assumptions.',
  },
  {
    category: 'data',
    tone: 'danger',
    pattern: /fixture|seed|database|sqlite|duplicate|unique|constraint|foreign key|shared state|snapshot data/i,
    label: '数据 / 夹具',
    labelEn: 'Data / fixture',
    reason: '失败日志出现夹具、数据库或唯一约束相关字样。',
    reasonEn: 'The trace mentions fixtures, databases, or uniqueness constraints.',
    suggestion: '固定种子数据，隔离测试数据库，避免用例之间共享可变状态。',
    suggestionEn: 'Pin seed data, isolate the test database, and stop sharing mutable state between cases.',
  },
  {
    category: 'assertion',
    tone: 'danger',
    pattern: /assert|expect|toBe|toEqual|snapshot|mock|spy|stub|contract mismatch/i,
    label: '断言 / 契约',
    labelEn: 'Assertion / contract',
    reason: '失败日志出现断言、快照或 mock 不匹配。',
    reasonEn: 'The trace shows an assertion, snapshot, or mock mismatch.',
    suggestion: '确认预期是否随契约变更；如果是，更新契约测试并通知消费方。',
    suggestionEn: 'Check whether the expectation changed with the contract; if so, update the contract test and notify consumers.',
  },
]

const UNKNOWN: FlakyTriage = {
  category: 'unknown',
  label: '证据不足',
  labelEn: 'Insufficient evidence',
  reason: '没有可识别的失败日志特征。',
  reasonEn: 'No recognizable failure signature was found.',
  suggestion: '先保留失败输出与复现命令，再判断是环境、数据还是代码问题。',
  suggestionEn: 'Capture the failure output and a reproduction command before deciding between environment, data, or code.',
  tone: 'info',
}

const TRIAGE_PRIORITY: FlakyTriageCategory[] = [
  'environment',
  'data',
  'assertion',
  'timing',
]

export function triageFlakyTest(errorTrace?: string): FlakyTriage {
  const trace = errorTrace?.trim()
  if (!trace) return UNKNOWN
  for (const category of TRIAGE_PRIORITY) {
    const rule = RULES.find((candidate) => candidate.category === category)
    if (rule?.pattern.test(trace)) {
      return {
        category: rule.category,
        label: rule.label,
        labelEn: rule.labelEn,
        reason: rule.reason,
        reasonEn: rule.reasonEn,
        suggestion: rule.suggestion,
        suggestionEn: rule.suggestionEn,
        tone: rule.tone,
      }
    }
  }
  return UNKNOWN
}

export function flakyMemoryDraft(
  test: FlakyTestInput,
  repoCode: string,
  locale: 'zh' | 'en',
): { title: string; body: string; category: FlakyTriageCategory } {
  const zh = locale === 'zh'
  const triage = triageFlakyTest(test.errorTrace)
  const lines = zh
    ? [
        `仓库：${repoCode}`,
        `套件：${test.suite}`,
        `结果：${test.passes} 次通过 / ${test.failures} 次失败 / 共 ${test.runs} 次`,
        `分诊：${triage.label}`,
        `原因：${triage.reason}`,
        `建议：${triage.suggestion}`,
      ]
    : [
        `Repository: ${repoCode}`,
        `Suite: ${test.suite}`,
        `Result: ${test.passes} passed / ${test.failures} failed / ${test.runs} runs`,
        `Triage: ${triage.labelEn}`,
        `Reason: ${triage.reasonEn}`,
        `Suggestion: ${triage.suggestionEn}`,
      ]
  if (test.errorTrace) {
    lines.push('', zh ? '失败片段：' : 'Failure excerpt:', test.errorTrace.slice(0, 600))
  }
  return {
    title: zh ? `不稳定测试：${test.name}` : `Flaky test: ${test.name}`,
    body: lines.join('\n'),
    category: triage.category,
  }
}
