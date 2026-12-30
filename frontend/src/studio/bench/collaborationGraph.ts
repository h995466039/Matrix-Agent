import { pick } from '../../i18n'
import type { ConversationProjection } from '../../types'
import { ACTION_LABEL, INPUT_STATE_LABEL, formatDuration } from '../conversation/helpers'
import type { LastConversationTarget } from '../conversation/targetPolicy'
import { planDependencies } from './flowLayout'
import type { SystemOneDecision, SystemOnePreview } from '../system-one'
import {
  attemptOutcomeLabel, attemptOutcomeTone, deliveryStateLabel, deliveryStateTone,
  planStateLabel, planStateTone, stepStateLabel, stepStateTone,
  type Tone,
} from '../views/viewUtils'

const t = (zh: string, en: string) => pick(document.documentElement.lang.startsWith('en') ? 'en' : 'zh', zh, en)

const statusLabels: Record<string, [string, string]> = {
  idle: ['待命，按需启动', 'Standby, starts on demand'],
  installing: ['正在安装', 'Installing'],
  starting: ['正在启动', 'Starting'],
  ready: ['已就绪', 'Ready'],
  failed: ['启动失败', 'Startup failed'],
  install_disabled: ['自动安装已关闭', 'Auto-install disabled'],
  unsupported_platform: ['当前平台不受支持', 'Unsupported platform'],
  bootstrap_failed: ['环境初始化失败', 'Environment setup failed'],
  dependency_failed: ['依赖安装失败', 'Dependency setup failed'],
  model_failed: ['模型加载失败', 'Model load failed'],
  startup_failed: ['启动失败', 'Startup failed'],
  startup_timeout: ['启动超时', 'Startup timed out'],
  runtime_exited: ['服务已退出', 'Runtime exited'],
  missing: ['缺少凭据', 'Missing credentials'],
  credential_missing: ['缺少凭据', 'Missing credentials'],
  url_mismatch: ['凭据地址不匹配', 'Credential URL mismatch'],
  unauthorized: ['凭据无效', 'Invalid credentials'],
  rate_limited: ['服务限流', 'Rate limited'],
  timeout: ['请求超时', 'Request timed out'],
  unavailable: ['服务不可用', 'Service unavailable'],
  invalid_response: ['响应格式异常', 'Invalid response'],
  model_mismatch: ['模型不匹配', 'Model mismatch'],
  identity_unverified: ['模型身份未确认', 'Unverified model'],
  stale: ['任务或设置已更新', 'Task or settings changed'],
  unknown: ['上次操作未完成', 'Previous operation interrupted'],
  truncated: ['输入被截断', 'Truncated input'],
  unsupported: ['服务不支持该请求', 'Unsupported request'],
  ambiguous: ['结果不明确', 'Ambiguous result'],
  abstained: ['模型未作判断', 'Model abstained'],
}

function modelStatus({ profile, runtime }: SystemOnePreview) {
  if (!profile) return t('待配置', 'Setup required')
  const location = profile.location === 'loopback' ? t('本机', 'Local') : t('远程', 'Remote')
  if (profile.credentialState === 'missing' || profile.credentialState === 'url_mismatch') {
    return t(...statusLabels[profile.credentialState])
  }
  if (!profile.managed || !runtime) return location
  const code = runtime.reason || runtime.status
  const label = statusLabels[code]
  return label ? location + ' · ' + t(...label) : location
}

const decisions = {
  pending: ['判断中', 'Evaluating'],
  completed: ['已完成', 'Completed'],
  partial: ['部分结果', 'Partial'],
  stale: ['已过期', 'Outdated'],
  fallback: ['已回退', 'Fallback'],
  unknown: ['状态未知', 'Unknown'],
} satisfies Record<SystemOneDecision['status'], [string, string]>

const suggestionLabels: Record<string, [string, string]> = {
  inspect: ['调查', 'Inspect'], plan: ['计划', 'Plan'], modify: ['修改', 'Modify'],
  clarify: ['澄清需求', 'Clarify'], single: ['单项目', 'Single project'], parallel: ['并行', 'Parallel'],
  contract: ['接口协作', 'Contract'], diagnose: ['诊断', 'Diagnose'],
  implement_candidate: ['实施候选', 'Implementation candidate'], verify: ['验证', 'Verify'],
}

const findingLabels = {
  missing: ['缺少证据', 'No evidence'], indirect: ['间接证据', 'Indirect only'], conflict: ['结果冲突', 'Conflict'],
  unknown: ['待确认', 'Unverified'], direct: ['直接证据', 'Direct evidence'], supported: ['报告有依据', 'Supported'],
} satisfies Record<string, [string, string]>

interface StepSignal {
  kind: 'review' | 'alert'
  label: string
  tone: Tone
  details: string[]
}

export interface FlowNode {
  id: string
  parents: string[]
  kind: 'main' | 'decision' | 'dispatch' | 'worker' | 'plan' | 'step' | 'review' | 'delivery' | 'reply'
  title: string
  subtitle?: string
  executor?: string
  status: string
  tone?: Tone
  signal?: StepSignal
  details?: string[]
  scores?: Array<{ project: string; role: string; percent: number }>
  view?: 'plan' | 'review'
}

type Coordinator = NonNullable<ConversationProjection['coordinator']>
type Plan = NonNullable<ConversationProjection['plan']>
type Step = Plan['steps'][number]
type Generation = NonNullable<ConversationProjection['studio']>['latestGeneration']

function join(...parts: Array<string | undefined | null | false>) {
  return parts.filter(Boolean).join(' · ')
}

function stateLabel(state: string) {
  return t(stepStateLabel(state), state.replaceAll('_', ' '))
}

function judgment(decision: SystemOneDecision) {
  const { status, reason, elapsedMs, requestedModel, resolvedModel } = decision
  const usable = status === 'completed' || status === 'partial'
  const findings = usable || status === 'fallback' ? decision.findings ?? [] : []
  const gaps = findings.some((item) => item.finding !== 'direct')
  const tone: Tone = status === 'pending' ? 'active' : status === 'completed' && !gaps ? 'ok' : 'warn'
  const issue = reason && statusLabels[reason] ? t(...statusLabels[reason]) : reason
  const time = elapsedMs != null ? formatDuration(elapsedMs) : null
  return {
    status: t(...decisions[status]), tone, time, findings,
    advice: usable ? decision.advice : null,
    meta: join(resolvedModel || requestedModel, time, issue),
  }
}

function decisionNode(preview: SystemOnePreview | null, projection: ConversationProjection | null, standby: boolean): FlowNode {
  const profile = preview?.profile
  const name = profile?.managed ? profile.name : profile?.model || profile?.name
  const observed = preview?.mode === 'observe'
  const route = !standby && !observed && projection?.coordinator && preview?.decisions.find((item) =>
    item.stage === 'route' && item.goalInputId === projection.coordinator?.goalInputId,
  )
  const result = route ? judgment(route) : null
  const advice = result?.advice
  const mode = observed ? t('仅观察', 'Observe only') : t('辅助决策', 'Assist')
  const runtime = preview ? modelStatus(preview) : t('读取配置中…', 'Loading…')
  const scores = advice?.projects.map(({ projectId, role, probability }) => ({
    project: projection?.members.find((member) => member.projectId === projectId)?.projectCode || projectId,
    role: t(...suggestionLabels[role]),
    percent: Math.round(probability * 10000) / 100,
  }))
  const suggestion = [advice?.intent, advice?.template].map((key) =>
    key && suggestionLabels[key] && t(...suggestionLabels[key]),
  )
  const issue = preview?.runtime?.status === 'failed' || profile?.credentialState === 'missing' || profile?.credentialState === 'url_mismatch'
  const preparing = preview?.runtime?.status === 'installing' || preview?.runtime?.status === 'starting'
  const startup = preparing && !observed
  const idleStatus = issue || preparing || !preview ? runtime : observed ? mode : t('待命', 'Standby')
  return {
    id: 'system-one', parents: standby ? [] : ['main'], kind: 'decision', title: 'System One',
    subtitle: join(name, result?.time || (profile && !standby && !issue && !observed && mode)),
    status: startup ? runtime : result?.status ?? idleStatus,
    tone: startup ? 'active' : result?.tone ?? (issue ? 'warn' : 'idle'),
    scores,
    details: [
      join(mode, runtime), result?.meta || '', join(...suggestion),
      observed ? t('协调员独立选择项目，模型仅记录建议。', 'The coordinator selects projects independently.') : '',
      advice?.risk ? t('建议复核任务风险', 'Review potential risks') : '',
      ...(scores ?? []).map((score) => join(score.project, score.role, score.percent + '%')),
    ],
  }
}

function reviewNode(decision: SystemOneDecision, plan: Plan): FlowNode {
  const result = judgment(decision)
  const findings = result.findings.map(({ stepId, criterionIndex, finding }) => {
    const step = plan.steps.find((entry) => entry.id === stepId)
    const criterion = step?.acceptance[criterionIndex]
    return join(step?.projectCode, step?.title || stepId, '#' + (criterionIndex + 1), criterion, t(...findingLabels[finding]))
  })
  const count = findings.length
  const gaps = result.findings.filter((item) => item.finding !== 'direct').length
  return {
    id: 'review', parents: ['delivery'], kind: 'review', title: t('证据复核', 'Evidence review'),
    subtitle: join('System One', count ? t('复核 ' + count + ' 项', count + ' reviewed') : result.meta),
    status: gaps ? t(gaps + ' 项待查', gaps + ' to check') : result.status,
    tone: result.tone, details: [result.meta, ...findings], view: 'review',
  }
}

export function matchesStepReview(item: SystemOneDecision, plan: Plan, step: Step) {
  return item.stage === 'step_review' && item.mode === 'assist' && item.planId === plan.id
    && item.planVersion === plan.version && item.stepId === step.id && !!step.attemptId && item.attemptId === step.attemptId
    && (step.state === 'done' || step.state === 'failed')
}

function stepReview(step: Step, decision?: SystemOneDecision, final?: SystemOneDecision): StepSignal | undefined {
  if (final) {
    const result = judgment(final)
    const findings = result.findings.filter((entry) => entry.stepId === step.id)
    // A direct assertion for one criterion must not mask a gap on another.
    const order = ['conflict', 'missing', 'indirect', 'unknown', 'direct'] as const
    const worst = order.find((key) => findings.some((item) => item.finding === key))
    if (worst) return {
      kind: 'review', label: t(...findingLabels[worst]), tone: worst === 'direct' ? 'ok' : 'warn',
      details: [
        join('System One', t('交付证据复核', 'Delivery evidence review'), result.status, result.meta),
        ...findings.map(({ criterionIndex, finding }) => join('#' + (criterionIndex + 1), t(...findingLabels[finding]))),
      ],
    }
  }
  if (!decision || decision.status === 'stale') return
  const { quality } = decision
  const result = judgment(decision)
  const pending = decision.status === 'pending'
  const incomplete = quality?.checks.some(({ kind, passed }) => kind === 'coverage' && passed === false)
  const label = pending ? t('复核中', 'Reviewing') : incomplete && quality?.finding === 'missing'
    ? t('覆盖不全', 'Incomplete') : t(...findingLabels[quality?.finding ?? 'unknown'])
  const checks = {
    coverage: t('需求覆盖', 'Coverage'), evidence: t('验证证据', 'Evidence'), consistency: t('结果一致性', 'Consistency'),
  }
  return {
    kind: 'review', label, tone: pending ? 'active' : quality?.finding === 'supported' ? 'ok' : 'warn',
    details: [
      join('System One', t('步骤复核', 'Step review'), label, !pending && result.status, result.meta),
      ...(quality?.checks ?? []).map(({ kind, passed, source }) => join(checks[kind],
        source === 'report' ? t('有记录', 'Record found') : passed == null ? t('待确认', 'Unverified')
          : passed ? t('通过', 'Passed') : t('待补充', 'Needs review'))),
    ],
  }
}

function executionAlert(projection: ConversationProjection, plan: Plan, step: Step): StepSignal | undefined {
  if (!step.attemptId || (step.state !== 'running' && step.state !== 'failed') || step.blockedBy?.length
    || !plan.authorized || projection.conversation.state !== 'active' || projection.activeHoldId) return
  const waiting = projection.decisions?.some((entry) => {
    if (!entry.blocking || (entry.projectCode && entry.projectCode !== step.projectCode)) return false
    if (entry.kind !== 'case') return true
    const related = projection.cases?.find((item) => item.id === entry.targetId)?.relatedStepIds
    return !related?.length || related.includes(step.id)
  })
  if (waiting || projection.takeovers?.some((entry) => entry.active && entry.projectId === step.projectId)) return

  // The ledger returns attempts newest first. Never carry a warning across retries or plan revisions.
  const attempts = projection.attempts.filter(({ projectId, configSnapshot: config }) =>
    projectId === step.projectId && config.planId === plan.id && config.stepId === step.id
      && (config.planVersion == null || config.planVersion === plan.version),
  )
  const current = attempts[0]
  if (current?.id !== step.attemptId) return
  // A failed step can itself put the entire plan into the blocked state.
  if (current.outcome === 'failed' && step.state === 'failed') {
    let count = 0
    for (const attempt of attempts) {
      if (attempt.outcome !== 'failed') break
      count++
    }
    if (count < 2) return
    const label = t('连续失败 ' + count + ' 次', count + ' failures')
    return { kind: 'alert', label, tone: 'warn', details: [t('此步骤已' + label, count + ' consecutive attempts failed on this step.')] }
  }
  if (plan.state !== 'executing' || step.state !== 'running' || current.outcome !== 'pending'
    || !projection.activeAttemptIds.includes(current.id)) return
  const lastActivity = Math.max(...[current.progressAt, current.lastOutputAt, current.startedAt]
    .map((at) => Date.parse(at ?? '')).filter(Number.isFinite))
  const minutes = Math.floor((Date.now() - lastActivity) / 60_000)
  if (!Number.isFinite(minutes) || minutes < 5) return
  return {
    kind: 'alert', label: t('停滞 ' + minutes + ' 分钟', 'Stalled ' + minutes + 'm'), tone: 'warn',
    details: [t('执行停滞，已有 ' + minutes + ' 分钟没有进展或输出。', 'No progress or output for ' + minutes + ' minutes.')],
  }
}

function executor(projection: ConversationProjection, assignment: { projectId: string; attemptId?: string | null }) {
  const attempt = projection.attempts.find((item) =>
    item.id === assignment.attemptId && item.projectId === assignment.projectId,
  )
  const model = attempt?.configSnapshot?.model
  return join(attempt?.harness, typeof model === 'string' && model.trim())
}

function investigationNodes(projection: ConversationProjection, coordinator: Coordinator, observed: boolean) {
  const job = coordinator.jobs.findLast((entry) => entry.kind === 'route')
  const name = (coordinator.coordinator ?? projection.coordinatorInfo)?.name
  const route = projection.items.findLast((item) => item.sourceType === 'coordinator_route'
    && item.sourceId === coordinator.id && item.payload.goalInputId === coordinator.goalInputId)?.payload
  const model = join(
    typeof route?.routingHarness === 'string' && route.routingHarness,
    typeof route?.routingModel === 'string' && route.routingModel,
  )
  const dispatch: FlowNode = {
    id: 'dispatch', parents: [observed ? 'main' : 'system-one'], kind: 'dispatch',
    title: join(name, t('项目分发', 'Routing')),
    status: job ? stateLabel(job.state) : '', tone: stepStateTone(job?.state),
    details: [
      model, coordinator.summary, job?.error || coordinator.error,
      ...coordinator.excluded.map((entry) => join(t('未选项目', 'Excluded'), entry.projectCode, entry.reason)),
    ],
  }
  const workers = coordinator.selected.map((project): FlowNode => {
    const member = projection.members.find((item) => item.id === project.memberId)
    const investigate = coordinator.jobs.findLast((item) => item.kind === 'investigate' && item.projectCode === project.projectCode)
    return {
      id: 'investigate:' + project.projectId, parents: ['dispatch'], kind: 'worker',
      title: project.projectCode,
      subtitle: join(t('只读调查', 'Investigate'), member?.displayName !== project.projectCode && member?.displayName),
      executor: executor(projection, project),
      status: stateLabel(project.status), tone: stepStateTone(project.status),
      details: [project.reason, project.focus, project.summary, investigate?.error || ''],
    }
  })
  return { dispatch, workers, model, name }
}

function planNodes(projection: ConversationProjection, plan: Plan, upstream: string[], preview: SystemOnePreview | null) {
  const nodes: FlowNode[] = [{
    id: 'plan', parents: upstream, kind: 'plan', title: t('执行计划', 'Execution plan') + ' v' + plan.version,
    subtitle: plan.summary, status: t(planStateLabel(plan.state), plan.state), tone: planStateTone(plan.state), view: 'plan',
  }]
  const current = projection.currentDelivery
  const delivery = current?.planId === plan.id && current.planVersion === plan.version ? current : null
  const inactive = ['canceled', 'returned', 'superseded'].includes(plan.state)
  const assist = preview?.enabled && preview.mode === 'assist' && !inactive && projection.replay?.mode !== 'replay'
  const review = assist && delivery ? preview.decisions.find((item) => item.mode === 'assist' && item.stage === 'evidence_review'
    && item.deliveryId === delivery.id && Number(item.revision) === delivery.revision) : undefined
  const { entries, leaves } = planDependencies(plan.steps)
  for (const { id, parents, step } of entries) {
    const decision = assist ? preview.decisions.find((item) => matchesStepReview(item, plan, step)) : undefined
    const delivered = review && step.state === 'done' && step.attemptId && delivery?.evidence?.steps.some((entry) =>
      entry.stepId === step.id && entry.projectId === step.projectId && entry.attemptId === step.attemptId,
    )
    const assessment = stepReview(step, decision, delivered ? review : undefined)
    const warning = assist ? executionAlert(projection, plan, step) : undefined
    nodes.push({
      id, parents, kind: 'step', title: step.projectCode, subtitle: step.title,
      status: stateLabel(step.state), tone: stepStateTone(step.state),
      executor: executor(projection, step), view: 'plan', signal: warning ?? assessment,
      details: [
        ...(warning?.details ?? []), ...(assessment?.details ?? []),
        step.description,
        ...(step.blockedBy ?? []).map((block) => join(block.reason, block.resolveWhen)),
        ...step.acceptance.map((criterion, index) => join(t('验收', 'Acceptance'), delivered && '#' + (index + 1), criterion)),
        step.acceptanceNote || '',
      ],
    })
  }
  if (delivery) {
    nodes.push({
      id: 'delivery', parents: leaves, kind: 'delivery', title: t('交付', 'Delivery') + ' r' + delivery.revision,
      subtitle: t('汇总执行证据', 'Collected evidence'), status: t(deliveryStateLabel(delivery.state), delivery.state.replaceAll('_', ' ')),
      tone: deliveryStateTone(delivery.state), view: 'review',
    })
    if (review) nodes.push(reviewNode(review, plan))
  } else if (entries.length && !inactive) {
    nodes.push({
      id: 'merge', parents: leaves, kind: 'delivery', title: t('汇总与验收', 'Verification'),
      subtitle: t('收集各步骤的执行证据', 'Collect evidence from each step'),
      status: plan.state === 'implemented' ? t('待验收', 'Awaiting review') : t('待汇总', 'Waiting'),
    })
  }
  return nodes
}

function replyNode(generation: Generation): FlowNode {
  const state = generation?.state
  const status = state && t({
    queued: '排队中', streaming: '回复中', stopping: '停止中', stopped: '已停止', completed: '已回复',
    failed: '回复失败', interrupted: '已中断', unknown: '状态未知',
  }[state], state)
  const tone = state === 'streaming' ? 'active' : state === 'completed' ? 'ok' : state === 'failed' ? 'error' : 'idle'
  return {
    id: 'reply', parents: ['main'], kind: 'reply', title: t('直接回复', 'Direct reply'),
    subtitle: t('本轮由会话对象直接回复', 'This turn goes directly to the target'),
    status: status || '', tone, details: [generation?.error?.message || ''],
  }
}

interface GraphInput {
  projection: ConversationProjection | null
  preview: SystemOnePreview | null
  turn: LastConversationTarget | null
  target: string
  model: string
  unavailable: boolean
}

export function collaborationGraph({ projection, preview, turn, target, model, unavailable }: GraphInput) {
  const studio = projection?.studio
  const generation = studio?.activeGeneration ?? (studio?.latestGeneration?.turnId === studio?.latestTurnId ? studio?.latestGeneration : null)
  const direct = turn?.route === 'reply' || (!turn?.route && !projection?.coordinator && !projection?.plan && !!generation)
  const coordinator = direct ? null : projection?.coordinator
  const plan = !coordinator || projection?.plan?.id === coordinator.planId ? projection?.plan : null
  const single = turn?.route === 'task' && !coordinator && !plan ? projection?.inputs.at(-1) : null
  const idle = !direct && !coordinator && !plan && !single
  const phase = coordinator ?? projection
  const observed = preview?.mode === 'observe'
  const main: FlowNode = {
    id: 'main', parents: [], kind: 'main', title: target,
    subtitle: model || (coordinator ? t('任务协调', 'Coordinator') : t('会话对象', 'Target')),
    status: unavailable ? t('不可用', 'Unavailable') : t('主控', 'Primary'),
    tone: unavailable ? 'warn' : 'info',
  }
  const standby = !idle && !coordinator
  const decision = decisionNode(preview, projection, standby)
  const nodes = [main]
  if (!standby) nodes.push(decision)
  if (direct) {
    nodes.push(replyNode(generation ?? null))
  } else if (single && projection) {
    const attempt = projection.attempts.find((item) => item.id === single.deliveredAttemptId)
    nodes.push({
      id: 'input', parents: ['main'], kind: 'step', title: t(ACTION_LABEL[single.requestedAction], single.requestedAction),
      status: attempt ? t(attemptOutcomeLabel(attempt.outcome), attempt.outcome) : t(INPUT_STATE_LABEL[single.state], single.state),
      tone: attemptOutcomeTone(attempt?.outcome), executor: attempt && executor(projection, { projectId: attempt.projectId, attemptId: attempt.id }),
      subtitle: single.reason,
    })
  } else if (projection) {
    let parents = ['main']
    if (coordinator) {
      const { dispatch, workers, name, model: routingModel } = investigationNodes(projection, coordinator, observed)
      if (!turn && name) main.title = name
      if (routingModel && main.title === name) main.subtitle = routingModel
      nodes.push(dispatch, ...workers)
      parents = workers.length ? workers.map((worker) => worker.id) : [dispatch.id]
      const job = coordinator.jobs.findLast((item) => item.kind === 'plan' || item.kind === 'report')
      if (!plan && (job || coordinator.reportItemSeq)) {
        const report = job?.kind === 'report' || !!coordinator.reportItemSeq
        nodes.push({
          id: 'summary', parents, kind: 'plan', title: report ? t('汇总报告', 'Report') : t('拆分计划', 'Planning'),
          status: stateLabel(job?.state ?? 'completed'), tone: stepStateTone(job?.state ?? 'completed'),
          subtitle: job?.focus || coordinator.summary, details: [job?.error || ''],
        })
      }
    }
    if (plan) nodes.push(...planNodes(projection, plan, parents, preview))
  }
  const label = idle ? '' : direct ? t('直接回复', 'Direct reply')
    : phase && t(phase.phaseLabel, phase.phaseLabelEn)
  return { nodes, label, standby: standby ? decision : null }
}
