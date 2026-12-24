/**
 * Pure handoff model + Markdown generator for the Review view's
 * "交接 PR / 发布下一步" card. No runtime imports so Node unit tests can load
 * this file directly; every value comes from existing delivery evidence,
 * conversation projections, project metadata or a locally stored URL.
 */

import type {
  ConversationProjection,
  DeliveryRevision,
  V5DeliveryStepEvidence,
} from '../../types'

export interface HandoffProjectLike {
  id: string
  code?: string | null
  name?: string | null
  nameEn?: string | null
  path?: string | null
  branch?: string | null
}

export type HandoffCommitSource = 'delivery' | 'attempt'

export interface HandoffFileEntry {
  path: string
  status: string
  additions: number
  deletions: number
}

export interface HandoffTestEntry {
  passed: number
  failed: number
  total: number
  summary: string
}

export interface HandoffStepEntry {
  stepId: string
  title: string
  description: string
  access: string
  acceptanceState: string
  acceptanceNote: string
  attemptId: string | null
  attemptNo: number | null
  harness: string | null
  outcome: string | null
  worktree: string | null
  baseCommit: string | null
  commit: string | null
  commitSource: HandoffCommitSource | null
  attemptBranch: string | null
  files: HandoffFileEntry[]
  fileCount: number
  additions: number
  deletions: number
  tests: HandoffTestEntry[]
  testPassed: number
  testFailed: number
  testTotal: number
}

export interface HandoffProjectEntry {
  projectId: string
  code: string
  name: string
  repoName: string
  path: string | null
  projectBranch: string | null
  steps: HandoffStepEntry[]
  fileCount: number
  additions: number
  deletions: number
}

export interface HandoffCheck {
  name: string
  passed: boolean
  detail: string
}

export interface HandoffVerification {
  passed: number
  failed: number
  checks: HandoffCheck[]
}

export interface HandoffGate {
  enabled: boolean
  blockers: string[]
  reportSeq: number | null
  actionId: string | null
}

export interface HandoffJoint {
  required: boolean
  requiredReason: string
  state: string
  summary: string | null
  latestAttempt: number | null
  checks: HandoffCheck[]
}

export interface HandoffDecisionEntry {
  id: string
  action: string
  actor: string
  reason: string
  reportSeq: number | null
  revisionDigest: string
  createdAt: string
  stepId: string | null
}

export interface HandoffContractEntry {
  id: string
  topic: string
  fromProjectCode: string
  toProjectCode: string
  state: string
  version: number
}

export interface HandoffModel {
  conversationId: string
  conversationCode: string | null
  conversationTitle: string
  deliveryId: string
  deliveryRevision: number
  deliveryState: string
  deliveryDigest: string
  deliveryCreatedAt: string
  deliveryDecidedAt: string | null
  deliveryDecidedBy: string | null
  deliveryAcceptedAt: string | null
  reportSeq: number | null
  planVersion: number | null
  planSummary: string | null
  goal: string | null
  projects: HandoffProjectEntry[]
  fileCount: number
  additions: number
  deletions: number
  verification: HandoffVerification | null
  gate: HandoffGate
  joint: HandoffJoint | null
  decisions: HandoffDecisionEntry[]
  contracts: HandoffContractEntry[]
  issueUrl: string | null
}

// ------------------------------------------------------------------ helpers

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function trimText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function toNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

function nonNegative(value: unknown): number {
  return Math.max(0, toNumber(value, 0))
}

export function handoffShortId(value: string | null | undefined, length = 8): string {
  if (!value) return '—'
  const trimmed = String(value)
  return trimmed.length <= length ? trimmed : trimmed.slice(0, length)
}

function repoBasename(path: string | null | undefined): string {
  const cleaned = (path ?? '').replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

function formatHandoffTime(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function handoffDeliveryStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'draft':
      return '草稿'
    case 'pending':
      return '待签收'
    case 'accepted':
      return '已签收'
    case 'rework_requested':
      return '已请求返工'
    case 'superseded':
      return '已被取代'
    default:
      return state || '无交付'
  }
}

export function handoffDecisionLabel(action: string | null | undefined): string {
  switch (action) {
    case 'accepted':
      return '签收交付'
    case 'rework':
      return '请求返工'
    case 'continue_revision':
      return '继续修订'
    default:
      return action || '决定'
  }
}

export function handoffAcceptanceLabel(state: string | null | undefined): string {
  switch (state) {
    case 'accepted':
      return '已验收'
    case 'passed':
      return '已通过'
    case 'pending':
    case 'not_started':
      return '待验证'
    case 'failed':
      return '未通过'
    case 'rejected':
    case 'rework':
      return '需返工'
    case 'partial':
      return '部分通过'
    case 'waived':
      return '已豁免'
    case 'blocked':
      return '受阻'
    default:
      return state || '待验证'
  }
}

export function handoffJointStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'not_run':
      return '未运行'
    case 'queued':
      return '排队中'
    case 'running':
      return '运行中'
    case 'passed':
      return '已通过'
    case 'failed':
      return '未通过'
    case 'interrupted':
      return '已中断'
    case 'unknown':
      return '未知'
    case 'unconfigured':
      return '未配置'
    case 'not_ready':
      return '未就绪'
    case 'stale':
      return '已过期'
    default:
      return state || '未运行'
  }
}

// ------------------------------------------------------------- local URL

export const HANDOFF_ISSUE_STORAGE_PREFIX = 'matrixrelay.studio.handoff.issue.'

export interface IssueUrlValidation {
  ok: boolean
  url: string | null
  error: string | null
}

export interface HandoffStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export function issueUrlStorageKey(deliveryId: string): string {
  return `${HANDOFF_ISSUE_STORAGE_PREFIX}${deliveryId}`
}

/** Only absolute http/https URLs are accepted; an empty value means "clear". */
export function validateIssueUrl(raw: string): IssueUrlValidation {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, url: null, error: null }
  if (trimmed.length > 2048) {
    return { ok: false, url: null, error: '链接过长（最多 2048 个字符）。' }
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, url: null, error: '链接不能包含空格或换行。' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, url: null, error: '请输入完整的 http/https 链接。' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: null, error: '仅支持 http 或 https 链接。' }
  }
  if (!parsed.hostname) {
    return { ok: false, url: null, error: '链接缺少主机名。' }
  }
  return { ok: true, url: parsed.href, error: null }
}

function defaultStorage(): HandoffStorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

export function loadSavedIssueUrl(
  deliveryId: string,
  storage?: HandoffStorageLike | null,
): string | null {
  if (!deliveryId) return null
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) return null
  try {
    const raw = store.getItem(issueUrlStorageKey(deliveryId))
    if (!raw) return null
    const validation = validateIssueUrl(raw)
    return validation.ok ? validation.url : null
  } catch {
    return null
  }
}

export function saveIssueUrlForDelivery(
  deliveryId: string,
  raw: string,
  storage?: HandoffStorageLike | null,
): IssueUrlValidation {
  if (!deliveryId) {
    return { ok: false, url: null, error: '缺少交付 ID，链接未保存。' }
  }
  const validation = validateIssueUrl(raw)
  if (!validation.ok) return validation
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) {
    return { ok: false, url: null, error: '当前环境不支持本地存储，链接未保存。' }
  }
  try {
    const key = issueUrlStorageKey(deliveryId)
    if (validation.url) store.setItem(key, validation.url)
    else store.removeItem(key)
    return validation
  } catch {
    return { ok: false, url: null, error: '无法写入本地存储，链接未保存。' }
  }
}

// ------------------------------------------------------------- model build

function parseFiles(value: unknown): HandoffFileEntry[] {
  if (!Array.isArray(value)) return []
  const files: HandoffFileEntry[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (!record) continue
    const path = trimText(record.path)
    if (!path) continue
    files.push({
      path,
      status: trimText(record.status) || 'modified',
      additions: nonNegative(record.additions),
      deletions: nonNegative(record.deletions),
    })
  }
  return files
}

/**
 * Exact-attempt change item fallback: never borrows files or commits from a
 * different attempt in the same conversation.
 */
function changePayloadForAttempt(
  projection: ConversationProjection,
  attemptId: string | null,
): Record<string, unknown> | null {
  if (!attemptId) return null
  const items = projection.items ?? []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (!item || item.kind !== 'change') continue
    const payload = asRecord(item.payload)
    if (!payload) continue
    const payloadAttemptId =
      trimText(payload.attemptId) ||
      (item.sourceType === 'attempt_change' ? trimText(item.sourceId) : '')
    if (payloadAttemptId !== attemptId) continue
    return payload
  }
  return null
}

function branchForAttempt(
  projection: ConversationProjection,
  attempt: ConversationProjection['attempts'][number] | null,
): string | null {
  if (!attempt) return null
  const bindings = projection.bindings ?? []
  const binding =
    (attempt.bindingId ? bindings.find((entry) => entry.id === attempt.bindingId) : undefined) ??
    bindings.find(
      (entry) => entry.projectId === attempt.projectId && entry.lastAttemptId === attempt.id,
    ) ??
    bindings.find(
      (entry) =>
        entry.projectId === attempt.projectId &&
        Boolean(attempt.worktree) &&
        entry.worktreePath === attempt.worktree,
    )
  const branch = trimText(binding?.branch)
  return branch || null
}

function checksFrom(value: unknown): HandoffCheck[] {
  if (!Array.isArray(value)) return []
  const checks: HandoffCheck[] = []
  value.forEach((entry, index) => {
    const record = asRecord(entry)
    if (!record) return
    checks.push({
      name: trimText(record.name) || `检查 ${index + 1}`,
      passed: record.passed === true,
      detail: trimText(record.detail),
    })
  })
  return checks
}

export function buildHandoffModel(
  projection: ConversationProjection | null | undefined,
  delivery: DeliveryRevision | null | undefined,
  projects: readonly HandoffProjectLike[] | null | undefined,
  issueUrl?: string | null,
): HandoffModel | null {
  if (!projection || !delivery) return null

  const projectList = projects ?? []
  const attempts = projection.attempts ?? []
  const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]))
  const projectMap = new Map<string, HandoffProjectEntry>()
  const evidenceSteps = (delivery.evidence?.steps ?? []) as V5DeliveryStepEvidence[]

  evidenceSteps.forEach((step, stepIndex) => {
    const projectId = trimText(step.projectId)
    const projectKey = projectId || `code:${trimText(step.projectCode) || stepIndex}`
    const attemptId = trimText(step.attemptId) || null
    const attempt = attemptId ? attemptById.get(attemptId) ?? null : null
    const payload = changePayloadForAttempt(projection, attemptId)

    const stepFiles = parseFiles(step.files)
    const files = stepFiles.length ? stepFiles : parseFiles(payload?.files)

    const evidenceCommit = trimText(step.commit)
    const changeCommit = trimText(payload?.commit)
    const attemptHead = attempt && attempt.id === attemptId ? trimText(attempt.headCommit) : ''
    let commit: string | null = null
    let commitSource: HandoffCommitSource | null = null
    if (evidenceCommit) {
      commit = evidenceCommit
      commitSource = 'delivery'
    } else if (changeCommit) {
      commit = changeCommit
      commitSource = 'delivery'
    } else if (attemptHead) {
      commit = attemptHead
      commitSource = 'attempt'
    }

    const baseCommit =
      trimText(step.baseCommit) ||
      trimText(payload?.baseCommit) ||
      (attempt && attempt.id === attemptId ? trimText(attempt.baseCommit) : '') ||
      null

    const tests = (step.tests ?? []).map((test) => {
      const passed = nonNegative(test.passed)
      const failed = nonNegative(test.failed)
      return {
        passed,
        failed,
        total: Math.max(0, toNumber(test.total, passed + failed)),
        summary: trimText(test.summary),
      }
    })
    const testPassed = tests.reduce((sum, test) => sum + test.passed, 0)
    const testFailed = tests.reduce((sum, test) => sum + test.failed, 0)
    const testTotal = tests.reduce((sum, test) => sum + test.total, 0)
    const additions = files.reduce((sum, file) => sum + file.additions, 0)
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0)

    let project = projectMap.get(projectKey)
    if (!project) {
      const lookup = projectList.find((entry) => entry.id === projectId)
      const member = (projection.members ?? []).find((entry) => entry.projectId === projectId)
      const code =
        trimText(step.projectCode) ||
        trimText(member?.projectCode) ||
        trimText(lookup?.code) ||
        handoffShortId(projectId, 6)
      const name =
        trimText(lookup?.name) ||
        trimText(lookup?.nameEn) ||
        trimText(member?.projectName) ||
        code
      const path = trimText(lookup?.path) || null
      project = {
        projectId,
        code,
        name,
        repoName: repoBasename(path) || name,
        path,
        projectBranch: trimText(lookup?.branch) || null,
        steps: [],
        fileCount: 0,
        additions: 0,
        deletions: 0,
      }
      projectMap.set(projectKey, project)
    }

    project.steps.push({
      stepId: trimText(step.stepId) || `step-${stepIndex + 1}`,
      title: trimText(step.title),
      description: trimText(step.description),
      access: trimText(step.access),
      acceptanceState: trimText(step.acceptanceState),
      acceptanceNote: trimText(step.acceptanceNote),
      attemptId,
      attemptNo: attempt ? attempt.attemptNo : null,
      harness: trimText(step.harness) || trimText(attempt?.harness) || null,
      outcome: trimText(step.attemptOutcome) || trimText(attempt?.outcome) || null,
      worktree: trimText(attempt?.worktree) || null,
      baseCommit,
      commit,
      commitSource,
      attemptBranch: branchForAttempt(projection, attempt),
      files,
      fileCount: files.length,
      additions,
      deletions,
      tests,
      testPassed,
      testFailed,
      testTotal,
    })
    project.fileCount += files.length
    project.additions += additions
    project.deletions += deletions
  })

  const handoffProjects = [...projectMap.values()]
  const fileCount = handoffProjects.reduce((sum, project) => sum + project.fileCount, 0)
  const additions = handoffProjects.reduce((sum, project) => sum + project.additions, 0)
  const deletions = handoffProjects.reduce((sum, project) => sum + project.deletions, 0)

  const rawVerification = delivery.evidence?.verification
  const verification: HandoffVerification | null =
    rawVerification && typeof rawVerification === 'object'
      ? {
          passed: nonNegative(rawVerification.passed),
          failed: nonNegative(rawVerification.failed),
          checks: checksFrom(rawVerification.checks),
        }
      : null

  const gate = projection.deliveryGate
  const gateEnabled = gate?.enabled === true
  const gateBlockers = gateEnabled
    ? (gate?.blockers ?? []).filter(
        (blocker): blocker is string => typeof blocker === 'string' && blocker.trim().length > 0,
      )
    : []

  const jointRaw = projection.jointTest
  const joint: HandoffJoint | null = jointRaw
    ? {
        required: jointRaw.required === true,
        requiredReason: trimText(jointRaw.requiredReason),
        state: trimText(jointRaw.state) || 'unknown',
        summary:
          trimText(jointRaw.latest?.result?.summary) || trimText(jointRaw.latest?.error) || null,
        latestAttempt:
          typeof jointRaw.latest?.attempt === 'number' ? jointRaw.latest.attempt : null,
        checks: checksFrom(jointRaw.latest?.result?.checks),
      }
    : null

  const decisions = (projection.deliveryDecisions ?? [])
    .filter((decision) => decision.deliveryRevisionId === delivery.id)
    .toSorted((left, right) => {
      const lt = Date.parse(left.createdAt)
      const rt = Date.parse(right.createdAt)
      if (Number.isFinite(lt) && Number.isFinite(rt) && lt !== rt) return lt - rt
      return left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
    })
    .map((decision) => ({
      id: decision.id,
      action: trimText(decision.action) || 'decision',
      actor: trimText(decision.actor) || 'user',
      reason: trimText(decision.reason),
      reportSeq: typeof decision.reportSeq === 'number' ? decision.reportSeq : null,
      revisionDigest: trimText(decision.revisionDigest),
      createdAt: trimText(decision.createdAt),
      stepId: decision.stepId ?? null,
    }))

  const contracts = (delivery.evidence?.contracts ?? []).map((contract) => ({
    id: trimText(contract.id),
    topic: trimText(contract.topic),
    fromProjectCode: trimText(contract.fromProjectCode),
    toProjectCode: trimText(contract.toProjectCode),
    state: trimText(contract.state),
    version: toNumber(contract.version, 0),
  }))

  const planSummary =
    trimText(delivery.evidence?.planSummary) || trimText(projection.plan?.summary) || null
  const goal = trimText(delivery.evidence?.goal) || null
  const validatedIssue = issueUrl ? validateIssueUrl(issueUrl) : null
  const safeIssueUrl = validatedIssue?.ok ? validatedIssue.url : null

  return {
    conversationId: trimText(projection.conversation?.id) || delivery.conversationId || '',
    conversationCode: trimText(projection.conversation?.code) || null,
    conversationTitle:
      trimText(projection.conversation?.title) || trimText(projection.conversation?.code) || '未命名会话',
    deliveryId: delivery.id,
    deliveryRevision: delivery.revision,
    deliveryState: trimText(delivery.state) || 'draft',
    deliveryDigest: trimText(delivery.digest),
    deliveryCreatedAt: trimText(delivery.createdAt),
    deliveryDecidedAt: trimText(delivery.decidedAt) || null,
    deliveryDecidedBy: trimText(delivery.decidedBy) || null,
    deliveryAcceptedAt: trimText(delivery.acceptedAt) || null,
    reportSeq:
      typeof delivery.reportSeq === 'number'
        ? delivery.reportSeq
        : typeof gate?.reportSeq === 'number'
          ? gate.reportSeq
          : null,
    planVersion:
      typeof delivery.planVersion === 'number'
        ? delivery.planVersion
        : typeof delivery.evidence?.planVersion === 'number'
          ? delivery.evidence.planVersion
          : null,
    planSummary,
    goal,
    projects: handoffProjects,
    fileCount,
    additions,
    deletions,
    verification,
    gate: {
      enabled: gateEnabled,
      blockers: gateBlockers,
      reportSeq: typeof gate?.reportSeq === 'number' ? gate.reportSeq : null,
      actionId: trimText(delivery.actionId) || trimText(gate?.actionId) || null,
    },
    joint,
    decisions,
    contracts,
    issueUrl: safeIssueUrl,
  }
}

// ------------------------------------------------------------- markdown

function oneLine(value: string | null | undefined, fallback = ''): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim()
  return cleaned || fallback
}

function inlineCode(value: string): string {
  const cleaned = value.replace(/\s+/g, ' ').replace(/`/g, "'").trim()
  return `\`${cleaned}\``
}

export function buildHandoffFileName(
  model: Pick<HandoffModel, 'conversationCode' | 'deliveryId' | 'deliveryRevision'>,
): string {
  const base =
    (model.conversationCode || model.deliveryId || 'handoff')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'handoff'
  return `handoff-${base}-v${model.deliveryRevision}.md`
}

/** Deterministic Markdown from real evidence; missing data is stated honestly. */
export function buildHandoffMarkdown(model: HandoffModel): string {
  const lines: string[] = []
  const title = oneLine(model.conversationTitle, '未命名会话')

  lines.push(`# 交接包：${title} · 交付 v${model.deliveryRevision}`)
  lines.push('')
  lines.push(
    '> 由 MatrixRelay Review 视图根据当前交付证据在本地生成；不会联网、推送、合并或创建 PR/Issue。',
  )
  lines.push('')

  lines.push('## 摘要')
  lines.push('')
  lines.push(`- 会话：${title}${model.conversationCode ? `（${model.conversationCode}）` : ''}`)
  if (model.goal) lines.push(`- 交付目标：${oneLine(model.goal)}`)
  if (model.planSummary && model.planSummary !== model.goal) {
    lines.push(`- 方案摘要：${oneLine(model.planSummary)}`)
  }
  if (!model.goal && !model.planSummary) {
    lines.push('- 交付摘要：交付证据未记录目标或方案摘要。')
  }
  lines.push(
    `- 交付修订：v${model.deliveryRevision} · 签收状态：${handoffDeliveryStateLabel(model.deliveryState)}（${model.deliveryState}）`,
  )
  lines.push(`- 交付内容摘要：${model.deliveryDigest ? inlineCode(model.deliveryDigest) : '未记录'}`)
  lines.push(`- 变更规模：${model.fileCount} 个文件 · +${model.additions} −${model.deletions}`)
  lines.push(
    `- 验证结果：${
      model.verification
        ? `${model.verification.passed} 通过、${model.verification.failed} 失败`
        : '交付证据未附带验证结果汇总'
    }`,
  )
  lines.push('')

  lines.push('## 源项目、分支与提交')
  lines.push('')
  lines.push(
    '> 当前会话未提供远端 remote、PR 或 Issue 记录；以下仅列出来自交付证据与本地绑定的项目、分支、worktree 与提交，不代表已推送到远端。',
  )
  lines.push('')
  if (model.projects.length === 0) {
    lines.push('交付证据没有记录项目或步骤。')
    lines.push('')
  } else {
    for (const project of model.projects) {
      lines.push(`### ${project.code} · ${project.name}`)
      lines.push('')
      lines.push(`- 仓库名：${oneLine(project.repoName, '未记录')}`)
      lines.push(`- 仓库目录：${project.path ? inlineCode(project.path) : '未记录'}`)
      lines.push(`- 项目分支：${project.projectBranch ? inlineCode(project.projectBranch) : '未记录'}`)
      lines.push(
        `- 变更文件：${project.fileCount} 个 · +${project.additions} −${project.deletions}`,
      )
      for (const step of project.steps) {
        lines.push(`- 步骤：${oneLine(step.title, step.stepId || '未命名步骤')}`)
        lines.push(
          `  - 执行尝试：${
            step.attemptId
              ? `${step.attemptNo != null ? `#${step.attemptNo} · ` : ''}${inlineCode(step.attemptId)}`
              : '未记录'
          }`,
        )
        lines.push(
          `  - 尝试分支：${
            step.attemptBranch
              ? `${inlineCode(step.attemptBranch)}（尝试绑定记录）`
              : '未在尝试绑定中记录'
          }`,
        )
        lines.push(`  - worktree：${step.worktree ? inlineCode(step.worktree) : '未记录'}`)
        lines.push(`  - 基线提交：${step.baseCommit ? inlineCode(step.baseCommit) : '未记录'}`)
        lines.push(
          `  - 当前尝试提交：${
            step.commit
              ? `${inlineCode(step.commit)}（来源：${
                  step.commitSource === 'attempt' ? '执行尝试 head' : '交付/变更证据'
                }）`
              : '未记录'
          }`,
        )
        lines.push(
          `  - 验收状态：${handoffAcceptanceLabel(step.acceptanceState)}${
            step.acceptanceNote ? ` · ${oneLine(step.acceptanceNote)}` : ''
          }`,
        )
        if (step.tests.length) {
          for (const test of step.tests) {
            lines.push(
              `  - 测试：${oneLine(test.summary, '测试')} · ${test.passed} 通过 / ${test.failed} 失败 / 共 ${test.total}`,
            )
          }
        } else {
          lines.push('  - 测试：未记录测试结果')
        }
      }
      lines.push('')
    }
  }

  lines.push('## 变更列表')
  lines.push('')
  lines.push(`- 合计：${model.fileCount} 个文件 · +${model.additions} −${model.deletions}`)
  lines.push('')
  if (model.fileCount === 0) {
    lines.push(
      '交付证据未记录变更文件（diff 文件清单为空）；这不代表没有代码改动，请以 worktree 与提交为准核对。',
    )
    lines.push('')
  } else {
    for (const project of model.projects) {
      for (const step of project.steps) {
        if (step.files.length === 0) continue
        const attemptLabel = step.attemptId
          ? ` · 尝试 ${handoffShortId(step.attemptId, 10)}`
          : ''
        const commitLabel = step.commit ? ` · commit ${handoffShortId(step.commit, 10)}` : ''
        lines.push(
          `### ${project.code} · ${oneLine(step.title, step.stepId || '步骤')}${attemptLabel}${commitLabel}`,
        )
        lines.push('')
        for (const file of step.files) {
          lines.push(
            `- ${inlineCode(file.path)} · ${file.status || 'modified'} · +${file.additions} −${file.deletions}`,
          )
        }
        lines.push('')
      }
    }
  }

  lines.push('## 测试与验证证据')
  lines.push('')
  if (model.verification) {
    lines.push(
      `- 验证汇总：${model.verification.passed} 通过、${model.verification.failed} 失败`,
    )
    if (model.verification.checks.length) {
      for (const check of model.verification.checks) {
        lines.push(
          `  - [${check.passed ? 'x' : ' '}] ${oneLine(check.name, '检查')}${
            check.detail ? ` · ${oneLine(check.detail)}` : ''
          }`,
        )
      }
    } else {
      lines.push('  - 验证汇总没有逐项检查明细。')
    }
  } else {
    lines.push('- 验证汇总：交付证据未附带验证结果汇总。')
  }
  lines.push(
    `- 交付门禁：${
      model.gate.enabled
        ? model.gate.blockers.length
          ? `已启用 · ${model.gate.blockers.length} 项阻塞`
          : '已启用 · 无阻塞'
        : '未启用'
    }`,
  )
  if (model.gate.enabled && model.gate.blockers.length) {
    for (const blocker of model.gate.blockers) {
      lines.push(`  - 阻塞：${oneLine(blocker)}`)
    }
  }
  if (model.joint) {
    lines.push(
      `- 联调测试：${handoffJointStateLabel(model.joint.state)}（${model.joint.state}）· ${
        model.joint.required ? '必需' : '非必需'
      }${model.joint.requiredReason ? ` · ${oneLine(model.joint.requiredReason)}` : ''}`,
    )
    if (model.joint.summary) lines.push(`  - 最新结果：${oneLine(model.joint.summary)}`)
    for (const check of model.joint.checks) {
      lines.push(
        `  - [${check.passed ? 'x' : ' '}] ${oneLine(check.name, '联调检查')}${
          check.detail ? ` · ${oneLine(check.detail)}` : ''
        }`,
      )
    }
  } else {
    lines.push('- 联调测试：当前会话未配置联调测试。')
  }
  lines.push('')
  if (model.contracts.length) {
    lines.push('### 契约交接')
    lines.push('')
    for (const contract of model.contracts) {
      lines.push(
        `- ${oneLine(contract.topic, contract.id)} · ${contract.fromProjectCode} → ${contract.toProjectCode} · v${contract.version} · ${contract.state || '未记录状态'}`,
      )
    }
    lines.push('')
  }

  lines.push('## 签收记录')
  lines.push('')
  lines.push(`- 交付修订：v${model.deliveryRevision}`)
  lines.push(
    `- 签收状态：${handoffDeliveryStateLabel(model.deliveryState)}（${model.deliveryState}）`,
  )
  lines.push(`- 报告序号：${model.reportSeq != null ? `#${model.reportSeq}` : '未记录'}`)
  lines.push(`- 生成时间：${formatHandoffTime(model.deliveryCreatedAt) || '未记录'}`)
  if (model.deliveryDecidedAt) {
    lines.push(
      `- 决定时间：${formatHandoffTime(model.deliveryDecidedAt)}${
        model.deliveryDecidedBy ? ` · ${model.deliveryDecidedBy}` : ''
      }`,
    )
  }
  if (model.deliveryAcceptedAt) {
    lines.push(`- 签收时间：${formatHandoffTime(model.deliveryAcceptedAt)}`)
  } else {
    lines.push('- 签收时间：尚未签收')
  }
  if (model.decisions.length) {
    lines.push('- 决定记录：')
    for (const decision of model.decisions) {
      lines.push(
        `  - ${handoffDecisionLabel(decision.action)} · ${decision.actor} · ${
          formatHandoffTime(decision.createdAt) || decision.createdAt || '时间未记录'
        } · 报告 #${decision.reportSeq ?? '—'}`,
      )
      if (decision.reason) lines.push(`    - 说明：${oneLine(decision.reason)}`)
    }
  } else {
    lines.push('- 决定记录：尚无交付决定记录。')
  }
  lines.push('')

  lines.push('## 关联链接（本机填写）')
  lines.push('')
  if (model.issueUrl) {
    lines.push(`- Issue / PR：${model.issueUrl}`)
    lines.push(
      '- 说明：该链接由用户在本机填写，仅保存在当前浏览器 localStorage（按交付 ID 区分），未自动联网校验或上传。',
    )
  } else {
    lines.push('未填写关联 Issue / PR 链接。')
  }
  lines.push('')

  lines.push('## 注意事项')
  lines.push('')
  lines.push(
    '- 签收不等于合并或推送：签收只冻结当前交付修订与证据，不会自动合并分支、推送远端或创建 PR/Issue。',
  )
  lines.push(
    '- 变更仍在隔离 worktree / 本地分支中；请按上述分支与提交在目标仓库核对后，再人工执行合并、推送或发布。',
  )
  lines.push(
    '- 当前会话未记录远端 remote、PR 或 Issue 数据；本交接包未编造、未联网查询，也未创建任何远端对象。',
  )
  lines.push(
    '- 本交接包仅基于当前交付证据、会话摘要与本地填写内容生成；如证据缺失，请以实际 worktree 与仓库状态为准。',
  )
  lines.push('')
  return lines.join('\n')
}
