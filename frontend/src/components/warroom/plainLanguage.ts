import type { MissionMessage } from '../../types'

const RUN_STATE_PLAIN: Record<string, [string, string]> = {
  running: ['正在干活', 'Working'],
  active: ['正在干活', 'Working'],
  queued: ['排队等着', 'Queued'],
  waiting: ['做完了，等你确认', 'Ready to check'],
  review: ['做完了，等你确认', 'Ready to check'],
  blocked: ['卡住了', 'Stuck'],
  escalated: ['需要你拍板', 'Needs your call'],
  waiting_reply: ['等对方回复', 'Waiting for reply'],
  waiting_dependency: ['等前置仓库做完', 'Waiting on another repo'],
  paused: ['已暂停', 'Paused'],
  passed: ['已通过', 'Passed'],
  completed: ['已完成', 'Done'],
  done: ['已完成', 'Done'],
  failed: ['出错了', 'Failed'],
  canceled: ['已取消', 'Canceled'],
  idle: ['待命中', 'Standby'],
  ready: ['准备开工', 'Ready'],
  pending: ['还没开始', 'Not started'],
}

const MSG_TYPE_PLAIN: Record<MissionMessage['type'], [string, string]> = {
  handoff: ['交接成果', 'Handoff'],
  question: ['发来提问', 'Question'],
  answer: ['回复确认', 'Answer'],
  decision: ['敲定方案', 'Decision'],
  note: ['同步进展', 'Update'],
  escalation: ['请你拍板', 'Needs you'],
}

const INTERFACE_STATE_PLAIN: Record<string, [string, string]> = {
  proposed: ['刚提出，待确认', 'Proposed'],
  aligned: ['双方已同意', 'Agreed'],
  frozen: ['已锁定，按此开发', 'Locked in'],
  conflict: ['两边没谈拢', 'Conflict'],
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
  if (!state) return locale === 'zh' ? '待命中' : 'Standby'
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
