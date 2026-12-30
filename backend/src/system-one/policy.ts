import { redactRuntimeText } from '../logs.js'
import { DecisionError, type Answer, type Batch, type BatchResult, type Question } from './adapter.js'

export interface RouteInput {
  conversationId: string
  missionId: string
  stateId: string
  jobId: string
  goalInputId: string
  generation: number
  goal: string
  requestedAction: string
  projects: Array<{ id: string; code: string; name: string; description?: string }>
  signal?: AbortSignal
  isCurrent: () => boolean
}

export interface RouteAdvice {
  intent?: 'inspect' | 'plan' | 'modify' | 'clarify'
  template?: 'single' | 'parallel' | 'contract' | 'diagnose' | 'clarify'
  risk?: boolean
  projects: Array<{ projectId: string; role: 'inspect' | 'implement_candidate' | 'verify'; probability: number }>
}

export interface Criterion {
  stepId: string
  criterionIndex: number
  criterion: string
  evidence: Array<{ seq: number; summary: string; kind: 'assertion' | 'indirect' | 'failure' }>
}

export interface ReviewInput {
  conversationId: string
  goalInputId: string
  goal: string
  deliveryId: string
  revision: number | string
  evidenceDigest: string
  criteria: Criterion[]
  isCurrent: () => boolean
}

export type Finding = 'missing' | 'indirect' | 'conflict' | 'direct' | 'unknown'

export const probeBatch: Batch = {
  state: { goal: '只调查结算页的重复提交提示。', project: 'WEB' },
  questions: {
    choice: {
      kind: 'choice',
      prompt: '用户要求的动作是什么？',
      options: { inspect: '只调查', modify: '实施修改', unknown: '无法判断' },
    },
    score: {
      kind: 'score',
      prompt: '操作的风险等级？',
      levels: ['只读调查', '可恢复的本机改动', '改变外部系统状态'],
    },
    binary: { kind: 'binary', prompt: '本次请求涉及 WEB 的结算界面吗？' },
  },
}

export function sanitize(value: string, authToken: string, limit: number) {
  const safe = redactRuntimeText(value, authToken)
    .replace(/\bmst_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|root|var|tmp|etc|opt|mnt|private|srv)\/)[^\s，。；]+/gi, '[path]')
  return safe.length <= limit ? safe : safe.slice(0, limit) + '…'
}

export function routeBatches(input: RouteInput, authToken: string): Batch[] {
  const projects = input.projects.map((p, index) => ({
    ref: `r${index}`,
    code: sanitize(p.code, authToken, 32),
    name: sanitize(p.name, authToken, 52),
    ...(p.description && { description: sanitize(p.description, authToken, 80) }),
  }))
  // A clipped request can omit a final exception or negate an earlier instruction.
  const goal = sanitize(input.goal, authToken, 4096)
  if (goal.length > 4096) throw new DecisionError('truncated')
  const batches: Batch[] = []
  // Each project's role and participation question must be answered by the same model.
  for (let offset = 0; offset < projects.length; offset += 8) {
    const group = projects.slice(offset, offset + 8)
    const questions: Record<string, Question> = {}
    if (offset === 0) {
      questions.intent = {
        kind: 'choice',
        prompt: '用户在本轮明确要求完成什么？',
        options: {
          inspect: '只调查或解释',
          plan: '给出方案',
          modify: '修改或实现',
          clarify: '需要澄清',
          unknown: '无法判断',
        },
      }
      questions.template = {
        kind: 'choice',
        prompt: '目标适合哪种拆分方式？',
        options: {
          single: '单仓调查',
          parallel: '并行调查',
          contract: '跨仓接口协作',
          diagnose: '故障定位',
          clarify: '需要补充信息',
          unknown: '无法判断',
        },
      }
      questions.risk = { kind: 'binary', prompt: '目标涉及数据删除、外部系统改动或其他高风险操作吗？' }
    }
    for (const [index, project] of group.entries()) {
      const ref = project.ref + ' (' + project.code + ')'
      questions[`need_${offset + index}`] = { kind: 'binary', prompt: `任务是否需要项目 ${ref} 参与？` }
      questions[`role_${offset + index}`] = {
        kind: 'choice',
        prompt: `项目 ${ref} 最适合负责哪类工作？`,
        options: {
          inspect: '只读调查，查明事实',
          implement_candidate: '负责实现改动',
          verify: '核对契约或验证结果',
          unknown: '信息不足',
        },
      }
    }
    batches.push({ state: { goal, requestedAction: input.requestedAction, projects: group }, questions })
  }
  return batches
}

export function choice<T extends string>(answer: Answer | undefined, values: readonly T[]): T | undefined {
  if (answer?.kind !== 'choice') return
  const probability = answer.probabilities[answer.value]!
  const runnerUp = Math.max(
    ...Object.entries(answer.probabilities)
      .filter(([id]) => id !== answer.value)
      .map(([, p]) => p),
  )
  if (probability >= 0.8 && probability - runnerUp >= 0.2) return values.find((v) => v === answer.value)
}

export function routeAdvice(input: RouteInput, answers: BatchResult['answers']): RouteAdvice | null {
  const inspectOnly = ['investigate', 'inspect', 'ask'].includes(input.requestedAction)
  const advice: RouteAdvice = {
    projects: [],
    intent: choice(answers.intent, ['inspect', 'plan', 'modify', 'clarify']),
    template: choice(answers.template, ['single', 'parallel', 'contract', 'diagnose', 'clarify']),
  }
  if (inspectOnly && advice.intent === 'modify') delete advice.intent
  if (answers.risk?.kind === 'binary' && answers.risk.probabilityYes >= 0.8) advice.risk = true
  for (const [index, project] of input.projects.entries()) {
    const need = answers[`need_${index}`]
    const role = choice(answers[`role_${index}`], ['inspect', 'implement_candidate', 'verify'])
    if (!role || need?.kind !== 'binary' || need.probabilityYes < 0.8) continue
    if (role === 'implement_candidate' && (inspectOnly || advice.intent === 'inspect' || advice.intent === 'plan'))
      continue
    advice.projects.push({ projectId: project.id, role, probability: need.probabilityYes })
  }
  return advice.projects.length || advice.intent || advice.template || advice.risk ? advice : null
}

export function reviewBatch(input: ReviewInput, criterion: Criterion, authToken: string): Batch {
  const evidence = criterion.evidence.slice(0, 6).map((e, i) => ({
    ref: `e${i}`,
    kind: e.kind,
    summary: sanitize(e.summary, authToken, 120),
  }))
  return {
    state: {
      goal: sanitize(input.goal, authToken, 180),
      criterion: sanitize(criterion.criterion, authToken, 240),
      evidence,
    },
    questions: {
      finding: {
        kind: 'choice',
        prompt: '这些证据对本条验收要求的支持程度如何？',
        options: {
          direct: '有直接断言',
          indirect: '只有间接证据',
          conflict: '存在矛盾或失败',
          missing: '缺少相关证据',
          unknown: '无法判断',
        },
      },
    },
  }
}

export function reviewFinding(criterion: Criterion, answer?: Answer) {
  const { stepId, criterionIndex, evidence } = criterion
  const failed = evidence.some((e) => e.kind === 'failure')
  let finding: Finding = choice(answer, ['direct', 'indirect', 'missing', 'conflict']) ?? 'unknown'
  if (!evidence.length) finding = 'missing'
  else if (failed) finding = 'conflict'
  else if (
    !evidence.slice(0, 6).some((e) => e.kind === 'assertion') &&
    (finding === 'direct' || finding === 'unknown')
  )
    finding = 'indirect'
  const refs = failed ? evidence.filter((e) => e.kind === 'failure') : evidence.slice(0, 6)
  return {
    stepId,
    criterionIndex,
    finding,
    evidenceSeqs: refs.filter((e) => finding !== 'direct' || e.kind === 'assertion').map((e) => e.seq),
  }
}
