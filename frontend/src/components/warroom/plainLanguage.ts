import type { Locale, MissionMessage, Project, Run, TurnKind } from '../../types'

// Translate only known protocol text, not free-form output from a repository.
const PROTOCOL: Record<string, string> = {
  'Plan alignment superseded by a newer plan.': '已由新版计划替代。',
  'Plan alignment recorded.': '已记录方案对齐结果。',
  'Repository analysis recorded.': '已记录仓库分析结果。',
  'Local quick answer': '本地快速回答',
  'Answers received; waiting turn closed.': '已收到答复，等待回合已结束。',
  'Turn completed without review obligations.': '本轮已结束，无需验收。',
  'No plan to verify.': '没有待验证的计划。',
  'Collaborative verification recorded.': '已记录协同验证结果。',
  'Adversarial review queued.': '对抗审查已排队。',
  'Heterogeneous cross-review queued.': '异构审查已排队。',
}

export function runSummary(run: Run, locale: Locale) {
  const localized = (original?: string, english?: string) =>
    (locale === 'en' && english?.trim()) || original?.trim() || english?.trim() || ''
  const blocked = localized(run.blockedReason, run.blockedReasonEn)
  if (blocked) return blocked
  const output = localized(run.engineResult, run.engineResultEn)
  const summary = localized(run.result.summary, run.result.summaryEn)
  const activity = localized(run.currentActivity, run.currentActivityEn) || localized(run.lastEvent, run.lastEventEn)
  const status = locale === 'zh' && Object.hasOwn(PROTOCOL, activity) ? PROTOCOL[activity] : activity
  if (run.state === 'completed' || run.state === 'passed' || run.state === 'waiting') return output || summary || status
  if (run.state === 'failed' || run.state === 'canceled' || run.state === 'blocked') return summary || status || output
  return status || summary || output
}

export function messageTopic(topic: string | undefined, locale: Locale) {
  if (!topic) return ''
  if (topic.startsWith('plan-aligned:')) return locale === 'zh' ? '分工已对齐' : 'Plan aligned'
  if (topic === 'analysis-plan') return locale === 'zh' ? '计划摘要' : 'Plan summary'
  if (topic === 'decision-resolved') return locale === 'zh' ? '决策已记录' : 'Decision recorded'
  if (topic.startsWith('plan-ack:')) return locale === 'zh' ? '方案对齐' : 'Plan alignment'
  if (topic.startsWith('analysis:')) return locale === 'zh' ? '仓库分析' : 'Repository analysis'
  return topic
}

export function reviewInfo(run: Run, project: Project | undefined, turns: Run[], locale: Locale) {
  const zh = locale === 'zh'
  const review = run.result.crossReview
  const child = turns.find(item => item.turnKind === 'review' && item.parentRunId === run.id)
  const available = !!project?.allowedHarnesses.some(engine => engine !== run.harness)
  const manual = child?.task.startsWith('Adversarial review ')
  const reviewer = child?.harness ?? (review.reviewer !== run.harness ? review.reviewer : undefined)
  const label = child ? (manual ? (zh ? '手动发起' : 'Manual review') : (zh ? '验收后自动发起' : 'Automatic after acceptance'))
    : available ? (zh ? '平台与仓库都启用交叉审查时，验收带改动或交接的回合后可自动发起。' : 'Automatic after accepting changes or a handoff when both review policies are enabled.')
    : (zh ? '仓库未允许第二种执行引擎，无法发起异构审查。' : 'Allow another engine for this repository to request a cross-review.')
  return { available, label, reviewer, note: zh ? PROTOCOL[review.note] ?? review.note : review.noteEn || review.note }
}

const TURNS: Record<TurnKind, [string, string]> = {
  analysis: ['需求分析', 'Analyze'], align: ['方案对齐', 'Align'], work: ['执行步骤', 'Work'],
  review: ['审查', 'Review'], verify: ['协同验证', 'Verify'], answer: ['问答', 'Answer'], reply: ['回复', 'Reply'],
}

export function plainTurn(kind: TurnKind | undefined, locale: 'zh' | 'en') {
  return TURNS[kind ?? 'work'][locale === 'zh' ? 0 : 1]
}

const RUN_STATE_PLAIN: Record<string, [string, string]> = {
  draft: ['草稿', 'Draft'],
  analyzing: ['分析中', 'Analyzing'],
  aligning: ['对齐中', 'Aligning'],
  planned: ['计划已就绪', 'Planned'],
  implementing: ['执行中', 'Implementing'],
  verifying: ['验证中', 'Verifying'],
  reworking: ['返工中', 'Reworking'],
  running: ['执行中', 'Working'],
  active: ['执行中', 'Working'],
  queued: ['排队中', 'Queued'],
  waiting: ['待验收', 'Ready to check'],
  review: ['待验收', 'Ready to check'],
  blocked: ['已阻塞', 'Stuck'],
  escalated: ['待决策', 'Needs your call'],
  waiting_reply: ['等待回复', 'Waiting for reply'],
  waiting_dependency: ['等待前置任务', 'Waiting on another repo'],
  paused: ['已暂停', 'Paused'],
  passed: ['已通过', 'Passed'],
  completed: ['已完成', 'Done'],
  done: ['已完成', 'Done'],
  failed: ['失败', 'Failed'],
  canceled: ['已取消', 'Canceled'],
  idle: ['待命', 'Standby'],
  ready: ['已就绪', 'Ready'],
  pending: ['未开始', 'Not started'],
}

const MSG_TYPE_PLAIN: Record<MissionMessage['type'], [string, string]> = {
  handoff: ['交接成果', 'Handoff'],
  question: ['发来提问', 'Question'],
  answer: ['回复确认', 'Answer'],
  decision: ['敲定方案', 'Decision'],
  note: ['同步进展', 'Update'],
  escalation: ['请求决策', 'Needs you'],
}

const INTERFACE_STATE_PLAIN: Record<string, [string, string]> = {
  proposed: ['刚提出，待确认', 'Proposed'],
  aligned: ['双方已同意', 'Agreed'],
  frozen: ['已锁定，按此开发', 'Locked in'],
  conflict: ['存在分歧', 'Conflict'],
}

const PLAN_STATE_PLAIN: Record<string, [string, string]> = {
  draft: ['草稿中', 'Draft'],
  aligning: ['正在对齐', 'Aligning'],
  aligned: ['已对齐，可开工', 'Aligned'],
  superseded: ['已被新方案替代', 'Superseded'],
}

const DECISION_CATEGORY_PLAIN: Record<string, [string, string]> = {
  repo_routing: ['分配参与仓库', 'Repo assignment'],
  plan_alignment: ['对齐整体方案', 'Plan check'],
  interface_conflict: ['协调接口分歧', 'Interface conflict'],
  progress_drift: ['进度提醒', 'Progress alert'],
  verification: ['结果检查', 'Result check'],
  risk_routing: ['风险提醒', 'Risk alert'],
}

const EVENT_KIND_PLAIN: Record<string, [string, string]> = {
  tool: ['操作代码', 'Code action'],
  test: ['跑测试', 'Test'],
  commit: ['提交改动', 'Commit'],
  signal: ['状态变化', 'Signal'],
  state: ['阶段切换', 'Stage'],
  artifact: ['产出文件', 'Output'],
  approval: ['等待确认', 'Approval'],
  probe: ['环境检查', 'Check'],
}

export function plainState(state: string | undefined, locale: 'zh' | 'en'): string {
  if (!state) return locale === 'zh' ? '待命' : 'Standby'
  const pair = RUN_STATE_PLAIN[state]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : state
}

export function plainMessageType(
  type: MissionMessage['type'],
  locale: 'zh' | 'en',
): string {
  const pair = MSG_TYPE_PLAIN[type]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : type
}

export function plainInterfaceState(state: string, locale: 'zh' | 'en'): string {
  const pair = INTERFACE_STATE_PLAIN[state]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : state
}

export function plainPlanState(state: string, locale: 'zh' | 'en'): string {
  const pair = PLAN_STATE_PLAIN[state]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : state
}

export function plainDecisionCategory(category: string, locale: 'zh' | 'en'): string {
  const pair = DECISION_CATEGORY_PLAIN[category]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : category
}

export function plainEventKind(kind: string, locale: 'zh' | 'en'): string {
  const pair = EVENT_KIND_PLAIN[kind]
  return pair ? (locale === 'zh' ? pair[0] : pair[1]) : kind
}

export function summarizeForPill(
  topic: string | undefined,
  body: string | undefined,
  fallback: string,
  maxChars = 22,
): string {
  const raw = (topic?.trim() || body?.split('\n')[0]?.trim() || fallback)
    .replace(/^(?:msg|run|esc|art|thr|trn)[-_][a-z0-9]+\s*[:：\-–]?\s*/i, '')
    .replace(/^(?:\d+\s*[.)、]\s*)/, '')
    .replace(/^[#>*\-\d.\s]+/, '')
    .replace(/\s+/g, ' ')
  return raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw
}
