import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { resolveJointRunner } from '../collaboration/joint-runner.js'
import type {
  DeliveryContractEvidence,
  DeliveryEvidenceItem,
  DeliveryEvidenceV5,
  DeliveryRevision,
  JointTestProject,
  JointTestStatusView,
  PendingDecision,
  RetryableJob,
  V5DeliveryStepEvidence,
  WorkConversationPlan,
  WorkConversationPlanStep,
} from '../types.js'
import { nowIso, parseJson, sha256 } from '../util.js'
import {
  deliveryDigestFor,
  jointProjectsForDelivery,
  listJointAttempts,
} from './collaboration-store.js'

interface ItemSnapshotRow {
  seq: number
  kind: DeliveryEvidenceItem['kind']
  source_type: string
  source_id: string | null
  body: string | null
  payload_json: string
  created_at: string
}

interface AttemptRow {
  id: string
  outcome: string
  harness: string
  head_commit: string | null
  base_commit: string
  config_snapshot_json: string
  started_at: string
}

interface EvidenceReadItem extends DeliveryEvidenceItem {
  planId: string | null
  contractId: string | null
  sourceId: string | null
}

function readItems(db: RelayDatabase, conversationId: string): EvidenceReadItem[] {
  const rows = db
    .prepare(
      `SELECT seq, kind, source_type, source_id, body, payload_json, created_at
       FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC`,
    )
    .all(conversationId) as unknown as ItemSnapshotRow[]
  return rows.map((row) => {
    const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
    return {
      seq: Number(row.seq),
      kind: row.kind,
      sourceType: row.source_type,
      body: String(row.body ?? '').slice(0, 6000),
      createdAt: row.created_at,
      attemptId: typeof payload.attemptId === 'string' ? payload.attemptId : null,
      stepId: typeof payload.stepId === 'string' ? payload.stepId : null,
      projectId: typeof payload.projectId === 'string' ? payload.projectId : null,
      commit: typeof payload.commit === 'string' ? payload.commit : null,
      patchHash: typeof payload.patchHash === 'string' ? payload.patchHash : null,
      patch: typeof payload.patch === 'string' ? payload.patch.slice(0, 60_000) : null,
      planId: typeof payload.planId === 'string' ? payload.planId : null,
      contractId:
        typeof payload.contractId === 'string'
          ? payload.contractId
          : typeof payload.interfaceId === 'string'
            ? payload.interfaceId
            : null,
      sourceId: row.source_id,
    }
  })
}

function readAttempts(db: RelayDatabase, conversationId: string): AttemptRow[] {
  return db
    .prepare(
      `SELECT id, outcome, harness, head_commit, base_commit, config_snapshot_json, started_at
       FROM run_attempts WHERE work_conversation_id = ? ORDER BY started_at DESC, rowid DESC`,
    )
    .all(conversationId) as unknown as AttemptRow[]
}

function defaultJointEvidence(): DeliveryEvidenceV5['joint'] {
  return {
    required: false,
    requiredReason: '',
    state: 'not_run',
    attemptId: null,
    attemptRevision: null,
    resultDigest: null,
  }
}

export function buildDeliveryEvidence(input: {
  db: RelayDatabase
  conversationId: string
  missionId: string
  episode: number
  revision: number
  plan: WorkConversationPlan | null
  steps: WorkConversationPlanStep[]
  goal: string
  joint?: DeliveryEvidenceV5['joint']
}): DeliveryEvidenceV5 {
  const { db, conversationId, missionId, episode, revision, plan, steps } = input
  const items = readItems(db, conversationId)
  const attempts = readAttempts(db, conversationId)
  const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]))
  const planId = plan?.id ?? ''
  const stepEvidence: V5DeliveryStepEvidence[] = steps.map((step) => {
    const currentAttempt = planId
      ? (db
          .prepare(
            `SELECT attempt.id
             FROM mission_steps step
             JOIN runs run ON run.id = step.run_id AND run.mission_id = step.mission_id
             JOIN run_attempts attempt ON attempt.id = run.current_attempt_id
             WHERE step.id = ? AND step.mission_id = ? AND step.plan_id = ?`,
          )
          .get(step.id, missionId, planId) as { id: string } | undefined)
      : undefined
    const attempt =
      (step.attemptId ? attemptById.get(step.attemptId) : undefined) ??
      (currentAttempt ? attemptById.get(currentAttempt.id) : undefined)
    const attemptId = attempt?.id ?? step.attemptId ?? null
    const change = attemptId
      ? items.findLast(
          (item) => item.kind === 'change' && item.attemptId === attemptId && item.sourceType === 'attempt_change',
        )
      : undefined
    const changePayload = change
      ? (() => {
          const row = db
            .prepare('SELECT payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND seq = ?')
            .get(conversationId, change.seq) as { payload_json: string } | undefined
          return parseJson<Record<string, unknown>>(row?.payload_json ?? '{}', {})
        })()
      : {}
    const testItems = attemptId
      ? items.filter((item) => item.kind === 'test' && item.attemptId === attemptId)
      : []
    const tests = testItems.map((item) => {
      const row = db
        .prepare('SELECT payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND seq = ?')
        .get(conversationId, item.seq) as { payload_json: string } | undefined
      const payload = parseJson<Record<string, unknown>>(row?.payload_json ?? '{}', {})
      return {
        passed: Number(payload.passed ?? 0),
        failed: Number(payload.failed ?? 0),
        total: Number(payload.total ?? Number(payload.passed ?? 0) + Number(payload.failed ?? 0)),
        summary: String(payload.summary ?? item.body).slice(0, 4000),
      }
    })
    const relatedSeqs = items
      .filter(
        (item) =>
          item.stepId === step.id ||
          (!!attemptId && item.attemptId === attemptId) ||
          (!!attemptId && item.sourceType === 'attempt_reply' && item.attemptId === attemptId),
      )
      .map((item) => item.seq)
    const files = Array.isArray(changePayload.files)
      ? (changePayload.files as Array<Record<string, unknown>>).map((file) => ({
          path: String(file.path ?? ''),
          additions: Number(file.additions ?? 0),
          deletions: Number(file.deletions ?? 0),
          status: String(file.status ?? ''),
        }))
      : []
    const acceptance = db
      .prepare(
        `SELECT acceptance_note FROM mission_steps
         WHERE mission_id = ? AND plan_id = ? AND id = ?`,
      )
      .get(missionId, planId, step.id) as { acceptance_note?: string | null } | undefined
    return {
      stepId: step.id,
      projectId: step.projectId,
      projectCode: step.projectCode,
      title: step.title,
      description: step.description,
      access: step.access ?? 'write',
      acceptance: [...(step.acceptance ?? [])],
      acceptanceState: step.acceptanceState ?? '',
      acceptanceNote: String(acceptance?.acceptance_note ?? ''),
      attemptId,
      attemptOutcome: attempt?.outcome ?? null,
      harness: attempt?.harness ?? null,
      commit: typeof changePayload.commit === 'string' ? changePayload.commit : attempt?.head_commit ?? null,
      baseCommit:
        typeof changePayload.baseCommit === 'string' ? changePayload.baseCommit : attempt?.base_commit ?? null,
      patchHash: typeof changePayload.patchHash === 'string' ? changePayload.patchHash : null,
      files,
      tests,
      evidenceItemSeqs: relatedSeqs,
    }
  })
  const contractRows = planId
    ? (db
        .prepare(
          `SELECT id, topic, from_project_code, to_project_code, provider_step_id, consumer_step_id,
                  version, contract_checksum, state, delivered_attempt_id, verified_attempt_id, delivery_evidence
           FROM mission_interfaces WHERE mission_id = ? AND plan_id = ? ORDER BY rowid ASC`,
        )
        .all(missionId, planId) as Array<{
        id: string
        topic: string
        from_project_code: string
        to_project_code: string
        provider_step_id: string | null
        consumer_step_id: string | null
        version: number
        contract_checksum: string
        state: string
        delivered_attempt_id: string | null
        verified_attempt_id: string | null
        delivery_evidence: string
      }>)
    : []
  const contracts: DeliveryContractEvidence[] = contractRows.map((row) => ({
    id: row.id,
    topic: row.topic,
    fromProjectCode: row.from_project_code,
    toProjectCode: row.to_project_code,
    providerStepId: row.provider_step_id,
    consumerStepId: row.consumer_step_id,
    version: Number(row.version),
    checksum: row.contract_checksum,
    state: row.state,
    deliveredAttemptId: row.delivered_attempt_id,
    verifiedAttemptId: row.verified_attempt_id,
    deliveryEvidence: row.delivery_evidence ?? '',
  }))
  const checks: Array<{ name: string; passed: boolean; detail?: string }> = []
  for (const step of stepEvidence) {
    checks.push({
      name: `${step.projectCode} · ${step.title}`,
      passed: ['accepted', 'waived'].includes(step.acceptanceState),
      detail: step.acceptanceState,
    })
    for (const [index, test] of step.tests.entries()) {
      checks.push({
        name: `${step.projectCode} 测试记录 ${index + 1}`,
        passed: test.failed === 0,
        detail: `${test.passed} 通过 / ${test.failed} 失败`,
      })
    }
  }
  for (const contract of contracts) {
    checks.push({
      name: `契约 ${contract.topic || contract.id} v${contract.version}`,
      passed: contract.state === 'verified',
      detail: contract.state,
    })
  }
  const stepIds = new Set(steps.map((step) => step.id))
  const contractIds = new Set(contracts.map((contract) => contract.id))
  const attemptIds = new Set(
    stepEvidence.map((step) => step.attemptId).filter((value): value is string => !!value),
  )
  const evidenceItems = items
    .filter((item) => {
      if (item.kind === 'delivery') return false
      if (item.kind === 'plan') return item.sourceId === planId || item.planId === planId
      if (item.kind === 'change' || item.kind === 'test') {
        return !!item.attemptId && attemptIds.has(item.attemptId)
      }
      if (item.kind === 'message' && item.sourceType === 'attempt_reply' && item.attemptId && attemptIds.has(item.attemptId)) {
        return true
      }
      if (item.kind === 'decision' || item.kind === 'collaboration') {
        if (item.planId && item.planId !== planId) return false
        if (item.planId === planId) return true
        if (item.stepId && stepIds.has(item.stepId)) return true
        return !!item.contractId && contractIds.has(item.contractId)
      }
      if (item.kind !== 'system') return false
      if (item.planId && item.planId !== planId) return false
      if (item.stepId && stepIds.has(item.stepId)) return true
      if (item.contractId && contractIds.has(item.contractId)) return true
      if (item.sourceType === 'member_include') return true
      return /^contract_|^plan_step_/.test(item.sourceType) && (!item.planId || item.planId === planId)
    })
    .map((item) => ({
      seq: item.seq,
      kind: item.kind,
      sourceType: item.sourceType,
      body: item.body,
      createdAt: item.createdAt,
      attemptId: item.attemptId,
      stepId: item.stepId,
      projectId: item.projectId,
      commit: item.commit,
      patchHash: item.patchHash,
      patch: item.patch,
    }))
    .slice(-160)
  const passed = checks.filter((check) => check.passed).length
  return {
    version: 1,
    conversationId,
    missionId,
    episode,
    revision,
    planId,
    planVersion: plan?.version ?? 0,
    planDigest: plan?.digest ?? '',
    planSummary: plan?.summary ?? '',
    goal: input.goal,
    generatedAt: nowIso(),
    steps: stepEvidence,
    contracts,
    evidenceItems,
    verification: { passed, failed: checks.length - passed, checks },
    joint: input.joint ?? defaultJointEvidence(),
  }
}

export function deliveryGateBlockers(input: {
  db: RelayDatabase
  conversationId: string
  missionId: string
  plan: WorkConversationPlan | null
  steps: WorkConversationPlanStep[]
  delivery: DeliveryRevision | null
  pendingDecisions: PendingDecision[]
  retryableJobs: RetryableJob[]
}): string[] {
  const blockers: string[] = []
  const { db, conversationId, missionId, plan, steps, delivery, pendingDecisions, retryableJobs } = input
  if (delivery?.state === 'accepted') return blockers
  if (!plan) {
    blockers.push('尚未生成可交付方案。')
    return blockers
  }
  if (!plan.authorized) blockers.push('当前方案尚未授权。')
  if (!['implemented', 'completed', 'verify', 'verifying'].includes(plan.state)) {
    blockers.push('当前方案尚未完成全部已授权步骤。')
  }
  if (!steps.length || steps.some((step) => step.state !== 'done' || !['accepted', 'waived'].includes(step.acceptanceState ?? ''))) {
    blockers.push('仍有步骤未完成、未验收或被返工。')
  }
  if (!delivery) {
    blockers.push('尚未形成当前交付修订。')
  } else if (delivery.state !== 'pending') {
    blockers.push(`当前交付 v${delivery.revision} 状态为 ${delivery.state}，不能签收。`)
  } else if (!delivery.reportSeq || !delivery.digest || !delivery.actionId) {
    blockers.push('交付报告或签收动作标识缺失，请刷新后重试。')
  } else {
    const report = db
      .prepare('SELECT payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND seq = ?')
      .get(conversationId, delivery.reportSeq) as { payload_json: string } | undefined
    const payload = parseJson<Record<string, unknown>>(report?.payload_json ?? '{}', {})
    if (
      !report ||
      payload.deliveryRevisionId !== delivery.id ||
      payload.digest !== delivery.digest ||
      payload.actionId !== delivery.actionId
    ) {
      blockers.push('交付报告与当前修订或摘要不一致，请刷新。')
    }
    if (delivery.evidence.planId !== plan.id || delivery.evidence.planDigest !== plan.digest) {
      blockers.push('交付证据绑定的方案版本已变化，请重新生成交付报告。')
    }
    if (deliveryDigestFor(delivery.evidence) !== delivery.digest) {
      blockers.push('交付证据摘要校验失败，请重新生成交付报告。')
    }
    for (const step of delivery.evidence.steps) {
      if (
        (step.access ?? 'write') === 'write' &&
        step.acceptanceState === 'accepted' &&
        (!step.attemptId || !step.commit)
      ) {
        blockers.push(`步骤“${step.title}”缺少可验证的提交或执行证据。`)
      }
    }
  }
  if (delivery && delivery.evidence.verification.failed > 0) {
    blockers.push('仍有验证或契约核对失败项。')
  }
  if (pendingDecisions.length > 0) {
    blockers.push(`仍有 ${pendingDecisions.length} 项待决策或未解决协作事项。`)
  }
  const activeAttempts = db
    .prepare(
      "SELECT COUNT(*) AS count FROM run_attempts WHERE work_conversation_id = ? AND outcome = 'pending'",
    )
    .get(conversationId) as { count: number | bigint }
  if (Number(activeAttempts.count) > 0) blockers.push('仍有在途执行尝试。')
  if (retryableJobs.length > 0) blockers.push(`仍有 ${retryableJobs.length} 个失败作业待处理或重试。`)
  const activeTakeovers = db
    .prepare(
      `SELECT project.code
       FROM conversation_project_takeovers takeover
       JOIN projects project ON project.id = takeover.project_id
       WHERE takeover.work_conversation_id = ? AND takeover.ended_at IS NULL`,
    )
    .all(conversationId) as Array<{ code: string }>
  for (const takeover of activeTakeovers) {
    blockers.push(`项目 ${takeover.code} 正由用户接管中，交还前不能签收。`)
  }
  const unreviewedRecovery = db
    .prepare(
      `SELECT COUNT(*) AS count FROM run_attempts
       WHERE work_conversation_id = ? AND recovery_state <> 'none'
         AND recovery_review_state IN ('unreviewed','cleanup_required')`,
    )
    .get(conversationId) as { count: number | bigint }
  if (Number(unreviewedRecovery.count) > 0) {
    blockers.push('仍有未核对或待清理的恢复记录。')
  }
  const activeJoint = delivery
    ? (db
        .prepare(
          `SELECT state FROM joint_test_attempts WHERE work_conversation_id = ? AND delivery_revision_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(conversationId, delivery.id) as { state: string } | undefined)
    : undefined
  if (activeJoint && ['queued', 'running'].includes(activeJoint.state)) {
    blockers.push('联调正在进行中，请等待本轮完成。')
  }
  return [...new Set(blockers)]
}

export function buildJointTestStatus(input: {
  db: RelayDatabase
  env: RuntimeEnvironment
  conversationId: string
  missionId: string
  planId: string
  steps: WorkConversationPlanStep[]
  delivery: DeliveryRevision | null
  blockers: string[]
}): JointTestStatusView {
  const { db, env, conversationId, missionId, planId, steps, delivery } = input
  const acceptedWriteProjects = new Set(
    steps
      .filter(
        (step) =>
          (step.access ?? 'write') === 'write' &&
          step.state === 'done' &&
          step.acceptanceState === 'accepted',
      )
      .map((step) => step.projectCode),
  )
  const multiRepoRequired = acceptedWriteProjects.size >= 2
  const required = multiRepoRequired || env.integrationRequired
  const requiredReason = env.integrationRequired
    ? '环境配置要求真实端到端联调。'
    : multiRepoRequired
      ? '多仓已验收步骤需要真实端到端联调；仓库检查汇总不计作联调。'
      : '单仓交付不强制端到端联调；仓库检查汇总不计作联调。'
  const runner = resolveJointRunner(env)
  const projects = delivery && planId ? jointProjectsForDelivery(db, missionId, planId) : []
  const blockers = [...input.blockers]
  if (!delivery) {
    blockers.push('尚未形成可联调的交付修订。')
  } else if (!['pending', 'accepted'].includes(delivery.state)) {
    blockers.push(`交付 v${delivery.revision} 当前为 ${delivery.state}，不能启动新的联调。`)
  }
  if (planId) {
    if (required && acceptedWriteProjects.size < 2) blockers.push('至少需要两个项目的已验收提交才能联调。')
    if (acceptedWriteProjects.size > projects.length) {
      blockers.push('部分已验收项目缺少可验证的提交或执行证据。')
    }
    if (required && projects.length < 2) blockers.push('至少需要两个可验证提交的项目才能联调。')
  }
  if (required && !runner.valid) {
    blockers.push(
      runner.reason === 'unconfigured'
        ? '尚未配置联调程序（RELAY_INTEGRATION_RUNNER）。'
        : '联调程序配置无效或不可读。',
    )
  }
  const activeTakeoverCodes = new Set(
    (
      db
        .prepare(
          `SELECT project.code FROM conversation_project_takeovers takeover
           JOIN projects project ON project.id = takeover.project_id
           WHERE takeover.work_conversation_id = ? AND takeover.ended_at IS NULL`,
        )
        .all(conversationId) as Array<{ code: string }>
    ).map((row) => row.code),
  )
  for (const code of activeTakeoverCodes) {
    if (projects.some((project) => project.code === code)) {
      blockers.push(`项目 ${code} 正由用户接管中，交还前不能启动联调。`)
    }
  }
  const uniqueBlockers = [...new Set(blockers)]
  const revision = sha256(
    JSON.stringify({
      conversationId,
      deliveryRevisionId: delivery?.id ?? null,
      deliveryDigest: delivery?.digest ?? '',
      projects,
      runnerDigest: runner.digest,
      required,
    }),
  )
  const history = delivery ? listJointAttempts(db, conversationId, delivery.id) : []
  const latest = history[0] ?? null
  const stale =
    !!latest &&
    (latest.revision !== revision || latest.deliveryDigest !== (delivery?.digest ?? ''))
  let state: JointTestStatusView['state']
  if (!delivery || !planId) state = 'not_ready'
  else if (latest) state = stale ? 'stale' : latest.state
  else if (required && !runner.valid) state = 'unconfigured'
  else if (!runner.valid && projects.length > 0) state = 'unconfigured'
  else if (uniqueBlockers.length > 0) state = 'not_ready'
  else state = 'not_run'
  const ready = uniqueBlockers.length === 0 && (!required || runner.valid)
  const terminalLatest = !latest || ['passed', 'failed', 'interrupted', 'unknown'].includes(latest.state)
  const canRun =
    ready &&
    runner.valid &&
    !!delivery &&
    delivery.state === 'pending' &&
    projects.length > 0 &&
    terminalLatest
  const reason =
    uniqueBlockers[0] ??
    (stale ? '交付修订或联调程序已变化，需要重新联调。' : undefined) ??
    (runner.reason && !runner.valid ? runner.reason : undefined)
  return {
    required,
    requiredReason,
    runner: {
      configured: runner.configured,
      valid: runner.valid,
      digest: runner.digest,
      ...(runner.reason ? { reason: runner.reason } : {}),
    },
    deliveryRevisionId: delivery?.id ?? null,
    deliveryDigest: delivery?.digest ?? '',
    revision,
    projects,
    ready,
    blockers: uniqueBlockers,
    state,
    latest,
    history,
    canRun,
    canRerun: canRun && !!latest,
    ...(reason ? { reason } : {}),
  }
}

export function jointEvidenceFromStatus(status: JointTestStatusView): DeliveryEvidenceV5['joint'] {
  return {
    required: status.required,
    requiredReason: status.requiredReason,
    state: status.state,
    attemptId: status.latest?.id ?? null,
    attemptRevision: status.latest?.revision ?? null,
    resultDigest: status.latest?.resultDigest ?? null,
  }
}

export function deliveryGateWithJoint(
  baseBlockers: string[],
  joint: JointTestStatusView,
  accepted = false,
): string[] {
  if (accepted) return [...new Set(baseBlockers)]
  const blockers = [...baseBlockers]
  if (['queued', 'running'].includes(joint.state)) blockers.push('联调正在进行中，请等待本轮完成。')
  else if (joint.required && joint.state !== 'passed') {
    blockers.push(
      joint.state === 'failed'
        ? '本轮必需的联调未通过，请查看失败检查并返工或重新联调。'
        : joint.state === 'unknown' || joint.state === 'interrupted'
          ? '最新联调结果未知或已中断，请重新联调后再签收。'
          : '本轮必需的端到端联调尚未通过。',
    )
  }
  return [...new Set(blockers)]
}
