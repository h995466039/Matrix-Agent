import type { RelayDatabase } from '../db.js'
import type {
  ConversationCase,
  ConversationCaseEvent,
  ConversationCaseState,
  DeliveryDecision,
  DeliveryEvidenceV5,
  DeliveryRevision,
  DeliveryRevisionState,
  JointTestAttempt,
  JointTestAttemptState,
  JointTestProject,
  JointTestResult,
  PendingDecision,
  ProjectTakeover,
  TakeoverTarget,
  RetryableJob,
  TakeoverNote,
} from '../types.js'
import { nowIso, parseJson, sha256 } from '../util.js'

export interface DeliveryRevisionRow {
  id: string
  work_conversation_id: string
  mission_id: string
  episode: number
  revision: number
  plan_id: string
  plan_version: number
  state: DeliveryRevisionState
  digest: string
  evidence_json: string
  report_seq: number
  action_id: string
  created_at: string
  updated_at: string
  accepted_at: string | null
  decided_at: string | null
  decided_by: string | null
  superseded_at: string | null
}

export interface DeliveryDecisionRow {
  id: string
  delivery_revision_id: string
  work_conversation_id: string
  mission_id: string
  action: DeliveryDecision['action']
  step_id: string | null
  reason: string
  actor: string
  report_seq: number
  revision_digest: string
  evidence_json: string
  created_at: string
}

export interface JointAttemptRow {
  id: string
  mission_id: string
  revision: string
  attempt: number
  generation: number
  runner_digest: string
  manifest_digest: string
  state: JointTestAttemptState
  lease_owner: string | null
  lease_until: string | null
  lease_token: string | null
  result_json: string | null
  error: string | null
  started_at: string | null
  ended_at: string | null
  created_at: string
  updated_at: string
  work_conversation_id: string | null
  delivery_revision_id: string | null
  delivery_digest: string
  pid: number | null
  result_digest: string
  failure_projects_json: string
  manifest_json: string
}

export interface ConversationCaseRow {
  id: string
  work_conversation_id: string
  mission_id: string
  requester_member_id: string | null
  target_member_id: string | null
  purpose: string
  reason: string
  expected_result: string
  related_step_ids_json: string
  dependency_refs_json: string
  evidence_refs_json: string
  blocking: number
  state: ConversationCaseState
  answer: string
  decision: string
  resolution: string
  created_at: string
  updated_at: string
  resolved_at: string | null
}

export interface TakeoverRow {
  id: string
  work_conversation_id: string
  mission_id: string
  project_id: string
  token: string
  initial_revision: string
  final_revision: string | null
  notes_json: string
  started_at: string
  ended_at: string | null
  created_at: string
  updated_at: string
}

export function mapDeliveryRevision(row: DeliveryRevisionRow): DeliveryRevision {
  const fallback: DeliveryEvidenceV5 = {
    version: 1,
    conversationId: row.work_conversation_id,
    missionId: row.mission_id,
    episode: Number(row.episode),
    revision: Number(row.revision),
    planId: row.plan_id,
    planVersion: Number(row.plan_version),
    planDigest: '',
    planSummary: '',
    goal: '',
    generatedAt: row.created_at,
    steps: [],
    contracts: [],
    evidenceItems: [],
    verification: { passed: 0, failed: 0, checks: [] },
    joint: {
      required: false,
      requiredReason: '',
      state: 'not_run',
      attemptId: null,
      attemptRevision: null,
      resultDigest: null,
    },
  }
  const parsedEvidence = parseJson<Partial<DeliveryEvidenceV5>>(row.evidence_json, {})
  const evidence: DeliveryEvidenceV5 = {
    ...fallback,
    ...parsedEvidence,
    steps: Array.isArray(parsedEvidence.steps) ? parsedEvidence.steps : [],
    contracts: Array.isArray(parsedEvidence.contracts) ? parsedEvidence.contracts : [],
    evidenceItems: Array.isArray(parsedEvidence.evidenceItems) ? parsedEvidence.evidenceItems : [],
    verification: {
      ...fallback.verification,
      ...(parsedEvidence.verification ?? {}),
      checks: Array.isArray(parsedEvidence.verification?.checks)
        ? parsedEvidence.verification!.checks
        : [],
    },
    joint: { ...fallback.joint, ...(parsedEvidence.joint ?? {}) },
  }
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    missionId: row.mission_id,
    episode: Number(row.episode),
    revision: Number(row.revision),
    planId: row.plan_id,
    planVersion: Number(row.plan_version),
    state: row.state,
    digest: row.digest,
    evidence,
    reportSeq: Number(row.report_seq),
    actionId: row.action_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    acceptedAt: row.accepted_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  }
}

export function mapDeliveryDecision(row: DeliveryDecisionRow): DeliveryDecision {
  return {
    id: row.id,
    deliveryRevisionId: row.delivery_revision_id,
    conversationId: row.work_conversation_id,
    missionId: row.mission_id,
    action: row.action,
    stepId: row.step_id,
    reason: row.reason,
    actor: row.actor,
    reportSeq: Number(row.report_seq),
    revisionDigest: row.revision_digest,
    createdAt: row.created_at,
  }
}

export function mapJointAttempt(row: JointAttemptRow): JointTestAttempt {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    missionId: row.mission_id,
    deliveryRevisionId: row.delivery_revision_id,
    deliveryDigest: row.delivery_digest ?? '',
    revision: row.revision,
    attempt: Number(row.attempt),
    generation: Number(row.generation),
    runnerDigest: row.runner_digest ?? '',
    manifestDigest: row.manifest_digest ?? '',
    resultDigest: row.result_digest ?? '',
    state: row.state,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    pid: row.pid,
    result: row.result_json ? parseJson<JointTestResult | null>(row.result_json, null) : null,
    error: row.error ?? '',
    failureProjects: parseJson<string[]>(row.failure_projects_json ?? '[]', []),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listDeliveryRevisions(db: RelayDatabase, conversationId: string): DeliveryRevision[] {
  return (
    db
      .prepare('SELECT * FROM delivery_revisions WHERE work_conversation_id = ? ORDER BY revision ASC')
      .all(conversationId) as unknown as DeliveryRevisionRow[]
  ).map(mapDeliveryRevision)
}

export function currentDeliveryRevision(db: RelayDatabase, conversationId: string): DeliveryRevision | null {
  const row = db
    .prepare('SELECT * FROM delivery_revisions WHERE work_conversation_id = ? ORDER BY revision DESC LIMIT 1')
    .get(conversationId) as unknown as DeliveryRevisionRow | undefined
  return row ? mapDeliveryRevision(row) : null
}

export function currentDeliveryRow(db: RelayDatabase, conversationId: string): DeliveryRevisionRow | undefined {
  return db
    .prepare('SELECT * FROM delivery_revisions WHERE work_conversation_id = ? ORDER BY revision DESC LIMIT 1')
    .get(conversationId) as unknown as DeliveryRevisionRow | undefined
}

export function listDeliveryDecisions(db: RelayDatabase, conversationId: string): DeliveryDecision[] {
  return (
    db
      .prepare('SELECT * FROM delivery_decisions WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(conversationId) as unknown as DeliveryDecisionRow[]
  ).map(mapDeliveryDecision)
}

export function listJointAttempts(
  db: RelayDatabase,
  conversationId: string,
  deliveryRevisionId?: string,
): JointTestAttempt[] {
  const rows = (
    deliveryRevisionId
      ? db
          .prepare(
            `SELECT * FROM joint_test_attempts
             WHERE work_conversation_id = ? AND delivery_revision_id = ?
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(conversationId, deliveryRevisionId)
      : db
          .prepare(
            `SELECT * FROM joint_test_attempts
             WHERE work_conversation_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 100`,
          )
          .all(conversationId)
  ) as unknown as JointAttemptRow[]
  return rows.map(mapJointAttempt)
}

export function latestJointAttemptForDelivery(
  db: RelayDatabase,
  deliveryRevisionId: string,
): JointTestAttempt | null {
  const row = db
    .prepare(
      `SELECT * FROM joint_test_attempts WHERE delivery_revision_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(deliveryRevisionId) as unknown as JointAttemptRow | undefined
  return row ? mapJointAttempt(row) : null
}

export function listConversationCases(db: RelayDatabase, conversationId: string): ConversationCase[] {
  const rows = db
    .prepare('SELECT * FROM conversation_cases WHERE work_conversation_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(conversationId) as unknown as ConversationCaseRow[]
  const events = db
    .prepare(
      `SELECT event.* FROM conversation_case_events event
       JOIN conversation_cases item ON item.id = event.case_id
       WHERE item.work_conversation_id = ? ORDER BY event.created_at ASC, event.rowid ASC`,
    )
    .all(conversationId) as Array<{
    id: string
    case_id: string
    kind: string
    body: string
    actor: string
    created_at: string
  }>
  const byCase = new Map<string, ConversationCaseEvent[]>()
  for (const event of events) {
    const list = byCase.get(event.case_id) ?? []
    list.push({
      id: event.id,
      caseId: event.case_id,
      kind: event.kind,
      body: event.body,
      actor: event.actor,
      createdAt: event.created_at,
    })
    byCase.set(event.case_id, list)
  }
  return rows.map((row) => ({
    id: row.id,
    conversationId: row.work_conversation_id,
    missionId: row.mission_id,
    requesterMemberId: row.requester_member_id,
    targetMemberId: row.target_member_id,
    purpose: row.purpose,
    reason: row.reason,
    expectedResult: row.expected_result,
    relatedStepIds: parseJson<string[]>(row.related_step_ids_json, []),
    dependencyRefs: parseJson<string[]>(row.dependency_refs_json, []),
    evidenceRefs: parseJson<string[]>(row.evidence_refs_json, []),
    blocking: Number(row.blocking) === 1,
    state: row.state,
    answer: row.answer,
    decision: row.decision,
    resolution: row.resolution,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    events: byCase.get(row.id) ?? [],
  }))
}

export function listPendingDecisions(
  db: RelayDatabase,
  conversationId: string,
  missionId: string | null,
): PendingDecision[] {
  const result: PendingDecision[] = []
  for (const item of listConversationCases(db, conversationId)) {
    if (item.state === 'resolved' || item.state === 'rejected' || item.state === 'decided') continue
    result.push({
      id: item.id,
      kind: 'case',
      targetId: item.id,
      title: item.purpose,
      body: [item.reason, item.expectedResult].filter(Boolean).join(' · '),
      state: item.state,
      blocking: item.blocking,
      projectCode: null,
      createdAt: item.createdAt,
      actor: item.requesterMemberId,
    })
  }
  if (!missionId) return result
  const messages = db
    .prepare(
      `SELECT id, topic, body, state, created_at, author_name, thread_id
       FROM mission_messages WHERE mission_id = ? AND state = 'pending'
         AND (type = 'escalation' OR requires_human = 1)
       ORDER BY seq ASC LIMIT 50`,
    )
    .all(missionId) as Array<{
    id: string
    topic: string | null
    body: string
    state: string
    created_at: string
    author_name: string
    thread_id: string | null
  }>
  for (const row of messages) {
    result.push({
      id: row.id,
      kind: 'message',
      targetId: row.id,
      title: row.topic || '待人工确认',
      body: row.body,
      state: row.state,
      blocking: true,
      projectCode: null,
      createdAt: row.created_at,
      actor: row.author_name,
    })
  }
  const decisions = db
    .prepare(
      `SELECT id, subject_type, reason, state, created_at, source
       FROM mission_decisions WHERE mission_id = ? AND state = 'needs_human'
       ORDER BY rowid ASC LIMIT 50`,
    )
    .all(missionId) as Array<{
    id: string
    subject_type: string
    reason: string
    state: string
    created_at: string
    source: string
  }>
  for (const row of decisions) {
    result.push({
      id: row.id,
      kind: 'decision',
      targetId: row.id,
      title: `待决事项 · ${row.subject_type}`,
      body: row.reason,
      state: row.state,
      blocking: true,
      projectCode: null,
      createdAt: row.created_at,
      actor: row.source,
    })
  }
  const approvals = db
    .prepare(
      `SELECT id, title, rationale, state, requested_at, project_code, requested_by
       FROM approvals WHERE mission_id = ? AND state = 'pending'
       ORDER BY requested_at ASC LIMIT 50`,
    )
    .all(missionId) as Array<{
    id: string
    title: string
    rationale: string
    state: string
    requested_at: string
    project_code: string
    requested_by: string
  }>
  for (const row of approvals) {
    result.push({
      id: row.id,
      kind: 'approval',
      targetId: row.id,
      title: row.title,
      body: row.rationale,
      state: row.state,
      blocking: true,
      projectCode: row.project_code,
      createdAt: row.requested_at,
      actor: row.requested_by,
    })
  }
  return result
}

export function computeImpactRevision(
  db: RelayDatabase,
  conversationId: string,
  missionId: string,
  projectId: string,
): string {
  const mission = db
    .prepare('SELECT plan_id, phase, status FROM missions WHERE id = ?')
    .get(missionId) as { plan_id: string | null; phase: string | null; status: string } | undefined
  const planId = mission?.plan_id ?? ''
  const steps = db
    .prepare(
      `SELECT id, state, acceptance_state, run_id, depends_on_json, acceptance_json, updated_at
       FROM mission_steps WHERE mission_id = ? AND plan_id = ? AND project_id = ?
       ORDER BY order_index ASC, rowid ASC`,
    )
    .all(missionId, planId, projectId)
  const attempts = db
    .prepare(
      `SELECT id, outcome, generation, head_commit, base_commit, updated_at
       FROM run_attempts WHERE work_conversation_id = ? AND project_id = ?
       ORDER BY started_at DESC LIMIT 50`,
    )
    .all(conversationId, projectId)
  const project = db.prepare('SELECT code FROM projects WHERE id = ?').get(projectId) as
    | { code: string }
    | undefined
  const code = project?.code ?? ''
  const interfaces = db
    .prepare(
      `SELECT id, version, state, contract_checksum, provider_step_id, consumer_step_id,
              delivered_attempt_id, verified_attempt_id, updated_at
       FROM mission_interfaces WHERE mission_id = ? AND plan_id = ?
         AND (from_project_code = ? OR to_project_code = ? OR owner_project_code = ?)
       ORDER BY id ASC`,
    )
    .all(missionId, planId, code, code, code)
  const memberIds = (
    db
      .prepare('SELECT id FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?')
      .all(conversationId, projectId) as Array<{ id: string }>
  ).map((row) => row.id)
  const openCases = memberIds.length
    ? db
        .prepare(
          `SELECT id, state, blocking, updated_at FROM conversation_cases
           WHERE work_conversation_id = ? AND state NOT IN ('resolved','rejected','decided')
             AND (requester_member_id IN (${memberIds.map(() => '?').join(',')})
               OR target_member_id IN (${memberIds.map(() => '?').join(',')}))
           ORDER BY id ASC`,
        )
        .all(conversationId, ...memberIds, ...memberIds)
    : []
  const hold = db
    .prepare(
      `SELECT id FROM conversation_dispatch_controls WHERE work_conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(conversationId) as { id: string } | undefined
  const holdActive = hold
    ? (db
        .prepare(
          `SELECT action FROM conversation_dispatch_controls WHERE work_conversation_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(conversationId) as { action: string } | undefined)?.action === 'hold'
    : false
  return sha256(
    JSON.stringify({
      conversationId,
      missionId,
      projectId,
      phase: mission?.phase ?? '',
      status: mission?.status ?? '',
      planId,
      steps,
      attempts,
      interfaces,
      openCases,
      holdId: holdActive ? hold?.id ?? null : null,
    }),
  )
}

export function listProjectTakeovers(
  db: RelayDatabase,
  conversationId: string,
  missionId: string | null,
): ProjectTakeover[] {
  if (!missionId) return []
  const members = db
    .prepare(
      `SELECT member.project_id, member.id AS member_id, project.code
       FROM work_conversation_members member JOIN projects project ON project.id = member.project_id
       WHERE member.work_conversation_id = ? ORDER BY project.code ASC`,
    )
    .all(conversationId) as Array<{ project_id: string; member_id: string; code: string }>
  const rows = db
    .prepare(
      `SELECT * FROM conversation_project_takeovers WHERE work_conversation_id = ?
       ORDER BY started_at DESC, rowid DESC LIMIT 100`,
    )
    .all(conversationId) as unknown as TakeoverRow[]
  const byProject = new Map<string, TakeoverRow[]>()
  for (const row of rows) {
    const list = byProject.get(row.project_id) ?? []
    list.push(row)
    byProject.set(row.project_id, list)
  }
  const hold = db
    .prepare(
      `SELECT action FROM conversation_dispatch_controls WHERE work_conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(conversationId) as { action: string } | undefined
  const pendingCaseCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_cases
         WHERE work_conversation_id = ? AND blocking = 1 AND state NOT IN ('resolved','rejected','decided')`,
      )
      .get(conversationId) as { count: number | bigint }
  ).count
  const result: ProjectTakeover[] = []
  for (const member of members) {
    const impact = computeImpactRevision(db, conversationId, missionId, member.project_id)
    const history = byProject.get(member.project_id) ?? []
    const visible = history.filter((row) => row.ended_at === null).concat(history.slice(0, 5))
    const unique = new Map<string, TakeoverRow>()
    for (const row of visible) unique.set(row.id, row)
    const runningAttemptIds = (
      db
        .prepare(
          "SELECT id FROM run_attempts WHERE work_conversation_id = ? AND project_id = ? AND outcome = 'pending' ORDER BY started_at ASC",
        )
        .all(conversationId, member.project_id) as Array<{ id: string }>
    ).map((row) => row.id)
    const queuedInputCount = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM user_input_queue
             WHERE work_conversation_id = ? AND state = 'queued' AND delivery_stage = 'idle'
               AND (resolved_recipient = ? OR json_extract(recipient_json, '$.memberId') = ?)`,
          )
          .get(conversationId, member.member_id, member.member_id) as { count: number | bigint }
      ).count,
    )
    for (const row of unique.values()) {
      const active = row.ended_at === null
      result.push({
        id: row.id,
        conversationId: row.work_conversation_id,
        missionId: row.mission_id,
        projectId: row.project_id,
        projectCode: member.code,
        token: row.token,
        initialRevision: row.initial_revision,
        finalRevision: row.final_revision,
        notes: parseJson<TakeoverNote[]>(row.notes_json, []),
        startedAt: row.started_at,
        endedAt: row.ended_at,
        active,
        currentImpactRevision: impact,
        changed: active && row.initial_revision !== impact,
        blocked: hold?.action === 'hold' ? 'hold' : Number(pendingCaseCount) > 0 ? 'decision' : null,
        runningAttemptIds: active ? runningAttemptIds : [],
        queuedInputCount: active ? queuedInputCount : 0,
      })
    }
  }
  return result.sort((left, right) => Number(right.active) - Number(left.active) || left.projectCode.localeCompare(right.projectCode))
}

export function listTakeoverTargets(
  db: RelayDatabase,
  conversationId: string,
  missionId: string | null,
): TakeoverTarget[] {
  if (!missionId) return []
  const members = db
    .prepare(
      `SELECT member.id AS member_id, member.project_id, member.display_name,
              project.code, project.name AS project_name
       FROM work_conversation_members member
       JOIN projects project ON project.id = member.project_id
       WHERE member.work_conversation_id = ?
       ORDER BY project.code ASC`,
    )
    .all(conversationId) as Array<{
    member_id: string
    project_id: string
    display_name: string
    code: string
    project_name: string
  }>
  const activeRows = db
    .prepare(
      `SELECT id, project_id FROM conversation_project_takeovers
       WHERE work_conversation_id = ? AND ended_at IS NULL`,
    )
    .all(conversationId) as Array<{ id: string; project_id: string }>
  const activeByProject = new Map(activeRows.map((row) => [row.project_id, row.id]))
  return members.map((member) => ({
    projectId: member.project_id,
    projectCode: member.code,
    projectName: member.project_name,
    memberId: member.member_id,
    displayName: member.display_name,
    currentImpactRevision: computeImpactRevision(db, conversationId, missionId, member.project_id),
    activeTakeoverId: activeByProject.get(member.project_id) ?? null,
  }))
}

export function listRetryableJobs(
  db: RelayDatabase,
  missionId: string | null,
): RetryableJob[] {
  if (!missionId) return []
  const result: RetryableJob[] = []
  const coordinator = db
    .prepare(
      `SELECT id, kind, state, error, question, updated_at FROM coordinator_jobs
       WHERE mission_id = ? AND state = 'failed' ORDER BY updated_at ASC`,
    )
    .all(missionId) as Array<{
    id: string
    kind: string
    state: string
    error: string | null
    question: string | null
    updated_at: string
  }>
  for (const row of coordinator) {
    result.push({
      id: row.id,
      kind: 'coordinator_job',
      missionId,
      state: row.state,
      error: row.error ?? '',
      label: `${row.kind}${row.question ? ` · ${row.question.slice(0, 80)}` : ''}`,
      updatedAt: row.updated_at,
    })
  }
  const finalization = db
    .prepare(
      `SELECT job.run_id, job.attempt, job.state, job.last_error, job.updated_at, run.task
       FROM run_finalization_jobs job JOIN runs run ON run.id = job.run_id
       WHERE run.mission_id = ? AND job.state IN ('failed','retrying') ORDER BY job.updated_at ASC`,
    )
    .all(missionId) as Array<{
    run_id: string
    attempt: number
    state: string
    last_error: string | null
    updated_at: string
    task: string
  }>
  for (const row of finalization) {
    result.push({
      id: `${row.run_id}:${row.attempt}`,
      kind: 'run_finalization_job',
      missionId,
      state: row.state,
      error: row.last_error ?? '',
      label: `结果归档 · ${row.task.slice(0, 80)}`,
      updatedAt: row.updated_at,
    })
  }
  const v5Jobs = db
    .prepare(
      `SELECT job.id, job.kind, job.state, job.error, job.project_code, job.focus, job.updated_at
       FROM conversation_coordinator_jobs job
       JOIN conversation_coordinator_states state ON state.id = job.state_id
       WHERE state.mission_id = ? AND state.state <> 'canceled' AND job.state = 'failed'
       ORDER BY job.updated_at ASC`,
    )
    .all(missionId) as Array<{
    id: string
    kind: string
    state: string
    error: string
    project_code: string
    focus: string
    updated_at: string
  }>
  for (const row of v5Jobs) {
    const kindLabel =
      row.kind === 'route'
        ? '自动选仓'
        : row.kind === 'investigate'
          ? '只读调查'
          : row.kind === 'plan'
            ? '方案起草'
            : '协调汇报'
    const subject = [row.project_code, row.focus].filter(Boolean).join(' · ').slice(0, 80)
    result.push({
      id: row.id,
      kind: 'v5_coordinator_job',
      missionId,
      state: row.state,
      error: row.error,
      label: `${kindLabel}${subject ? ` · ${subject}` : ''}`,
      updatedAt: row.updated_at,
    })
  }
  return result
}

export function jointProjectsForDelivery(
  db: RelayDatabase,
  missionId: string,
  planId: string,
): JointTestProject[] {
  if (!planId) return []
  const rows = db
    .prepare(
      `SELECT step.id AS step_id, step.project_id, project.code, step.run_id,
              run.current_attempt_id, attempt.head_commit, attempt.outcome
       FROM mission_steps step
       JOIN projects project ON project.id = step.project_id
       JOIN runs run ON run.id = step.run_id AND run.mission_id = step.mission_id
       JOIN run_attempts attempt ON attempt.id = run.current_attempt_id
       WHERE step.mission_id = ? AND step.plan_id = ?
         AND step.state = 'done' AND step.acceptance_state = 'accepted'
         AND COALESCE(step.access, 'write') = 'write'
       ORDER BY step.order_index DESC, step.rowid DESC`,
    )
    .all(missionId, planId) as Array<{
    step_id: string
    project_id: string
    code: string
    run_id: string
    current_attempt_id: string
    head_commit: string | null
    outcome: string
  }>
  const byCode = new Map<string, JointTestProject>()
  for (const row of rows) {
    if (byCode.has(row.code)) continue
    if (!row.head_commit || !['completed', 'passed'].includes(row.outcome)) continue
    byCode.set(row.code, {
      code: row.code,
      runId: row.run_id,
      attemptId: row.current_attempt_id,
      commit: row.head_commit,
    })
  }
  return [...byCode.values()].sort((left, right) => left.code.localeCompare(right.code))
}

export function listReplaySnapshots(
  db: RelayDatabase,
  conversationId: string,
): Array<{ cursor: number; label: string; createdAt: string }> {
  const rows = (
    db
      .prepare(
        `SELECT cursor, label, created_at FROM conversation_collaboration_snapshots
         WHERE work_conversation_id = ? ORDER BY cursor DESC, rowid DESC LIMIT 200`,
      )
      .all(conversationId) as Array<{ cursor: number; label: string; created_at: string }>
  ).reverse()
  return rows.map((row) => ({
    cursor: Number(row.cursor),
    label: row.label,
    createdAt: row.created_at,
  }))
}

export function latestReplayCursor(db: RelayDatabase, conversationId: string): number | null {
  const row = db
    .prepare(
      'SELECT MAX(cursor) AS cursor FROM conversation_collaboration_snapshots WHERE work_conversation_id = ?',
    )
    .get(conversationId) as { cursor: number | bigint | null } | undefined
  return row?.cursor === null || row?.cursor === undefined ? null : Number(row.cursor)
}

export function saveReplaySnapshot(
  db: RelayDatabase,
  conversationId: string,
  cursor: number,
  label: string,
  projection: unknown,
): void {
  const now = nowIso()
  db.prepare(
    `INSERT INTO conversation_collaboration_snapshots(
      id, work_conversation_id, cursor, label, as_of, projection_json, complete, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(work_conversation_id, cursor) DO NOTHING`,
  ).run(`SNAP-${sha256(`${conversationId}:${cursor}:${label}`).slice(0, 24)}`, conversationId, cursor, label, now, JSON.stringify(projection), now)
}

export function deliveryDigestFor(evidence: Omit<DeliveryEvidenceV5, 'generatedAt'> & { generatedAt?: string }): string {
  const stable = {
    version: evidence.version,
    conversationId: evidence.conversationId,
    missionId: evidence.missionId,
    episode: evidence.episode,
    revision: evidence.revision,
    planId: evidence.planId,
    planVersion: evidence.planVersion,
    planDigest: evidence.planDigest,
    planSummary: evidence.planSummary,
    goal: evidence.goal,
    steps: evidence.steps,
    contracts: evidence.contracts,
    evidenceItems: evidence.evidenceItems,
    verification: evidence.verification,
  }
  return sha256(JSON.stringify(stable))
}
