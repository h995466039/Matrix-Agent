import type { AssignmentStep, Brief, BriefContent, Confirmation, Proposal, ProposalInput, WorkPackage } from './assignment-types.js'
import { currentPlan, listInterfaces, listSteps } from './collaboration/steps-store.js'
import type { RelayDatabase } from './db.js'
import { ApiError, notFound } from './errors.js'
import { nowIso, sha256 } from './util.js'

interface BriefRow {
  brief_id: string
  space_id: string
  revision: number
  content_json: string
  created_at: string
  proposal_id: string | null
  proposal_revision: number | null
}

interface ProposalRow {
  id: string
  revision: number
  brief_id: string
  brief_revision: number
  content_json: string
  mission_id: string | null
  started_at: string | null
}

const briefSelect = `SELECT brief.*, proposal.id AS proposal_id, proposal.revision AS proposal_revision
  FROM brief_revisions brief LEFT JOIN assignment_proposals proposal ON proposal.id = (
    SELECT id FROM assignment_proposals WHERE brief_id = brief.brief_id AND brief_revision <= brief.revision
    ORDER BY revision DESC LIMIT 1)`

function briefFromRow(row: BriefRow): Brief {
  return {
    ...JSON.parse(row.content_json) as BriefContent,
    briefId: row.brief_id, spaceId: row.space_id, revision: row.revision, createdAt: row.created_at,
    ...(row.proposal_id ? { proposalId: row.proposal_id, proposalRevision: Number(row.proposal_revision) } : {}),
  }
}

export function listBriefs(db: RelayDatabase, spaceId: string) {
  const rows = db.prepare(`${briefSelect} WHERE brief.space_id = ? AND brief.revision =
    (SELECT MAX(revision) FROM brief_revisions WHERE brief_id = brief.brief_id)
    ORDER BY brief.created_at DESC, brief.rowid DESC`).all(spaceId) as unknown as BriefRow[]
  return rows.map(briefFromRow)
}

export function readBrief(db: RelayDatabase, briefId: string, revision?: number): Brief {
  const row = db.prepare(`${briefSelect} WHERE brief.brief_id = ? AND (? IS NULL OR brief.revision = ?)
    ORDER BY brief.revision DESC LIMIT 1`).get(briefId, revision ?? null, revision ?? null) as unknown as BriefRow | undefined
  if (!row) throw notFound('需求版本', briefId)
  return briefFromRow(row)
}

export function assignmentConflict(details?: unknown): ApiError {
  return new ApiError(409, 'INVALID_STATE_TRANSITION', '需求、分工或计划已变化，请核对最新版本并确认分工后再操作。',
    'Review the current brief, assignment and plan and confirm the assignment before proceeding.', details)
}

function sorted(items: string[]) {
  return [...new Set(items.map(item => item.trim()))].sort()
}

function packageScope(item: WorkPackage) {
  return [item.packageId, item.projectId, item.title, item.role, item.agentId ?? null,
    sorted(item.inputs), sorted(item.dependsOn), item.autonomy, sorted(item.deliverables), sorted(item.acceptance)]
}

function packageChanges(db: RelayDatabase, content: ProposalInput): string[] {
  if (!content.baseProposalId) return []
  const base = db.prepare('SELECT content_json FROM assignment_proposals WHERE id = ?').get(content.baseProposalId)
  const previous = JSON.parse(String(base?.content_json)) as ProposalInput
  const before = new Map(previous.workPackages.map(item => [item.packageId, item]))
  const affected = new Set<string>()
  const changes: string[] = []
  for (const item of content.workPackages) {
    const old = before.get(item.packageId)
    if (!old || JSON.stringify(packageScope(old)) !== JSON.stringify(packageScope(item))) {
      changes.push(`${old ? '修改' : '新增'}工作包：${item.title}`)
      affected.add(item.packageId)
    }
    before.delete(item.packageId)
  }
  for (const removed of before.values()) {
    changes.push(`删除工作包：${removed.title}`)
    affected.add(removed.packageId)
  }
  for (const packageId of affected) {
    for (const item of content.workPackages) {
      if (!affected.has(item.packageId) && item.dependsOn.includes(packageId)) {
        changes.push(`下游受影响：${item.title}`)
        affected.add(item.packageId)
      }
    }
  }
  if (content.briefRevision !== previous.briefRevision) changes.push(`需求更新至 v${content.briefRevision}`)
  if (JSON.stringify(sorted(content.contracts)) !== JSON.stringify(sorted(previous.contracts))) changes.push('契约引用已变更')
  return changes
}

export function executionScope(db: RelayDatabase, missionId: string) {
  const plan = currentPlan(db, missionId)
  if (!plan) return undefined
  const mission = db.prepare('SELECT brief, name, intent, project_ids_json FROM missions WHERE id = ?').get(missionId)!
  const threads = db.prepare('SELECT id, project_id, role, agent_id, initial_task, current_goal FROM mission_threads WHERE mission_id = ?').all(missionId)
  const byId = new Map(threads.map(thread => [thread.id, thread]))
  const requirements: string[] = []
  const extraChecks: string[] = []
  const plannedSteps = listSteps(db, missionId).filter(step => step.planId === plan.id)
  const steps: AssignmentStep[] = plannedSteps.map(step => {
    const thread = byId.get(step.threadId ?? '')
    requirements.push(JSON.stringify([step.threadId, thread?.initial_task, thread?.current_goal]))
    for (const check of step.acceptanceChecks.filter(check => check.required)) {
      requirements.push(JSON.stringify([step.id, check.label, check.kind]))
      if (check.kind !== 'evidence' && !step.acceptance.includes(check.label)) extraChecks.push(check.label)
    }
    return {
      id: step.id, projectId: step.projectId, title: step.title, description: step.description,
      acceptance: sorted(step.acceptance), dependsOn: sorted(step.dependsOn),
      role: String(thread?.role ?? ''), ...(thread?.agent_id ? { agentId: String(thread.agent_id) } : {}),
    }
  }).sort((left, right) => left.id.localeCompare(right.id))
  const interfaces = listInterfaces(db, missionId).filter(item => item.planId === plan.id)
    .map(item => JSON.stringify([item.fromProjectCode, item.toProjectCode, item.topic, item.ownerProjectCode,
      item.contractRef ?? '', item.contractChecksum, item.version, item.proposal])).sort()
  const edges = db.prepare(`SELECT from_thread_id, to_thread_id, gate FROM mission_edges
    WHERE mission_id = ? AND gate = 'upstream_passed' ORDER BY from_thread_id, to_thread_id`).all(missionId)
  const scope = [mission.name, mission.intent, mission.brief, sorted(JSON.parse(String(mission.project_ids_json))), steps, requirements.sort(), interfaces, edges]
  return { plan, steps, plannedSteps, threads: byId, scope, interfaces, edges, extraChecks }
}

function planProjection(db: RelayDatabase, missionId: string, packages: WorkPackage[], contracts: string[]) {
  const execution = executionScope(db, missionId)
  if (!execution) return undefined
  const { plan, steps, scope, interfaces, edges, extraChecks } = execution
  const differences: string[] = []
  const packageByStep = new Map<string, string>()
  for (const step of steps) {
    const candidates = packages.filter(item => item.projectId === step.projectId)
    const matches = candidates.length > 1 ? candidates.filter(item => item.title === step.title) : candidates
    const target = matches.length === 1 ? matches[0] : undefined
    if (!target) {
      differences.push(`实际计划有未匹配的步骤：${step.title}`)
      continue
    }
    packageByStep.set(step.id, target.packageId)
    target.stepIds.push(step.id)
  }
  for (const item of packages) {
    const matched = steps.filter(step => packageByStep.get(step.id) === item.packageId)
    const changes: string[] = []
    if (matched.length !== 1 || matched.some(step => item.title !== step.title ||
        (step.description && step.description !== item.title && !item.deliverables.includes(step.description)))) changes.push('步骤范围')
    if (matched.some(step => step.role !== item.role || step.agentId !== item.agentId)) changes.push('责任人')
    if (JSON.stringify(sorted(matched.flatMap(step => step.acceptance))) !== JSON.stringify(sorted(item.acceptance))) changes.push('验收条件')
    const dependencies = matched.flatMap(step => step.dependsOn.map(id => packageByStep.get(id) ?? id))
      .filter(id => id !== item.packageId)
    if (JSON.stringify(sorted(dependencies)) !== JSON.stringify(sorted(item.dependsOn))) changes.push('依赖')
    if (changes.length) differences.push(`${item.title}：${changes.join('、')}与提案不同`)
  }
  if (interfaces.length || contracts.length) differences.push('请核对计划中的跨仓契约、责任方与引用')
  if (edges.length) differences.push('请核对实际计划的仓库调度依赖')
  if (extraChecks.length) differences.push(`实际计划新增验收要求：${sorted(extraChecks).join('、')}`)
  return { planId: plan.id, planVersion: plan.version, planSteps: steps, scope, differences }
}

function confirmationFor(db: RelayDatabase, proposal: Proposal): Confirmation | undefined {
  const stored = db.prepare(`SELECT confirmation.*, binding.plan_id, binding.plan_version, binding.digest AS bound_digest
    FROM assignment_confirmations confirmation LEFT JOIN assignment_bindings binding ON binding.confirmation_id = confirmation.id
    WHERE confirmation.proposal_id = ? ORDER BY confirmation.rowid DESC LIMIT 1`).get(proposal.proposalId)
  if (!stored) return undefined
  const matches = proposal.current || !!proposal.startedAt
  const bound = stored.plan_id === proposal.planId && stored.plan_version === proposal.planVersion &&
    stored.bound_digest === proposal.assignmentDigest
  const pending = !stored.plan_id && !proposal.planId && stored.digest === proposal.assignmentDigest
  return {
    confirmationId: String(stored.id), confirmedBy: String(stored.confirmed_by), confirmedAt: String(stored.confirmed_at),
    briefRevision: proposal.briefRevision, proposalRevision: proposal.revision,
    assignmentDigest: String(stored.bound_digest ?? stored.digest),
    ...(stored.plan_id ? { planId: String(stored.plan_id), planVersion: Number(stored.plan_version) } : {}),
    state: matches && bound ? 'bound' : matches && pending ? 'unbound' : 'invalidated',
  }
}

export function readProposal(db: RelayDatabase, proposalId: string, revision?: number): Proposal {
  const row = db.prepare(`SELECT proposal.*, link.mission_id,
    (SELECT started_at FROM assignment_starts WHERE mission_id = link.mission_id AND confirmation_id = (
      SELECT id FROM assignment_confirmations WHERE proposal_id = proposal.id ORDER BY rowid DESC LIMIT 1
    )) AS started_at
    FROM assignment_proposals proposal LEFT JOIN assignment_missions link ON link.proposal_id = proposal.id
    WHERE proposal.brief_id = (SELECT brief_id FROM assignment_proposals WHERE id = ?)
      AND ((? IS NULL AND proposal.id = ?) OR proposal.revision = ?)`)
    .get(proposalId, revision ?? null, proposalId, revision ?? null) as unknown as ProposalRow | undefined
  if (!row) throw notFound('提案版本', proposalId)
  const latest = readBrief(db, row.brief_id)
  const current = latest.revision === row.brief_revision && latest.proposalId === row.id
  const brief = latest.revision === row.brief_revision ? latest : readBrief(db, row.brief_id, row.brief_revision)
  const content = JSON.parse(row.content_json) as ProposalInput
  const plan = row.mission_id ? planProjection(db, row.mission_id, content.workPackages, content.contracts) : undefined
  const scope = content.workPackages.map(item => JSON.stringify(packageScope(item))).sort()
  const assignmentDigest = sha256(JSON.stringify([brief.goal, sorted(brief.constraints), sorted(brief.exclusions),
    sorted(brief.acceptance), sorted(brief.openQuestions), scope, sorted(content.contracts), plan?.scope]))
  const proposal: Proposal = {
    ...content, proposalId: row.id, revision: row.revision, briefId: row.brief_id,
    brief: { ...brief, proposalId: row.id, proposalRevision: row.revision }, assignmentDigest, current,
    ...(row.mission_id ? { missionId: row.mission_id } : {}), ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(plan ? { planId: plan.planId, planVersion: plan.planVersion, planSteps: plan.planSteps } : {}),
    differences: plan?.differences ?? packageChanges(db, content),
  }
  proposal.confirmation = confirmationFor(db, proposal)
  if (proposal.confirmation?.state === 'invalidated') delete proposal.startedAt
  if (proposal.confirmation?.state === 'invalidated' && proposal.confirmation.planId && !proposal.differences.length) {
    proposal.differences.push('原确认已失效，请重新核对需求、分工和计划版本')
  }
  return proposal
}

export function missionAssignment(db: RelayDatabase, missionId: string): Proposal | undefined {
  const link = db.prepare('SELECT proposal_id FROM assignment_missions WHERE mission_id = ?').get(missionId)
  return link ? readProposal(db, String(link.proposal_id)) : undefined
}

export function bindAssignment(db: RelayDatabase, confirmationId: string, proposal: Proposal): void {
  if (!proposal.planId || !proposal.planVersion) throw assignmentConflict()
  db.prepare(`INSERT INTO assignment_bindings(confirmation_id, plan_id, plan_version, digest, bound_at)
    VALUES (?, ?, ?, ?, ?)`).run(confirmationId, proposal.planId, proposal.planVersion, proposal.assignmentDigest, nowIso())
}

export function bindMatchingAssignment(db: RelayDatabase, missionId: string) {
  const proposal = missionAssignment(db, missionId)
  if (!proposal?.current || !proposal.planId || proposal.planVersion !== 1 || !proposal.confirmation ||
      proposal.confirmation.planId || !proposal.planSteps?.length || proposal.differences.length) return
  bindAssignment(db, proposal.confirmation.confirmationId, proposal)
}
