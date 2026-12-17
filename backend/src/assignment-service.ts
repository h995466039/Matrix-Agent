import { assignmentConflict, bindAssignment, readBrief, readProposal } from './assignment-store.js'
import type { BriefContent, ConfirmationInput, Proposal, ProposalInput, WorkPackage } from './assignment-types.js'
import { ApiError } from './errors.js'
import type { RelayServices } from './routes/types.js'
import { makeId, nowIso } from './util.js'

function validateDependencies(packages: WorkPackage[]) {
  const dependencies = new Map(packages.map(item => [item.packageId, item.dependsOn]))
  if (dependencies.size !== packages.length) {
    throw new ApiError(400, 'VALIDATION_ERROR', '工作包标识不可重复。', 'Package IDs must be unique.')
  }
  const completed = new Set<string>()
  const visiting = new Set<string>()
  function visit(packageId: string) {
    if (completed.has(packageId)) return
    const upstream = dependencies.get(packageId)
    if (!upstream || visiting.has(packageId)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '工作包前置不存在或形成循环。',
        'A prerequisite is missing or cyclic.', { packageId })
    }
    visiting.add(packageId)
    for (const dependency of upstream) visit(dependency)
    visiting.delete(packageId)
    completed.add(packageId)
  }
  for (const packageId of dependencies.keys()) visit(packageId)
}

function analysisBrief(proposal: Proposal, projects: Map<string, string>) {
  const brief = proposal.brief
  return [brief.goal, `约束：${brief.constraints.join('；')}`, `明确排除：${brief.exclusions.join('；')}`,
    `验收条件：${brief.acceptance.join('；')}`, `待澄清：${brief.openQuestions.join('；')}`,
    `契约：${proposal.contracts.join('；')}`, '提案工作包（只读分析，核对实际范围、前置和验收要求）：',
    ...proposal.workPackages.map(({ stepIds, ...item }) => JSON.stringify({ ...item, projectCode: projects.get(item.projectId) })),
  ].join('\n')
}

export class AssignmentService {
  constructor(private readonly services: RelayServices) {}

  saveBrief(content: BriefContent, target: { spaceId: string } | { briefId: string; expectedRevision: number }) {
    const { db, spaces, events } = this.services
    return db.transaction(() => {
      const previous = 'briefId' in target ? readBrief(db, target.briefId) : undefined
      if ('expectedRevision' in target && previous?.revision !== target.expectedRevision) throw assignmentConflict()
      const spaceId = 'spaceId' in target ? target.spaceId : previous!.spaceId
      spaces.get(spaceId)
      const briefId = previous?.briefId ?? makeId('BRF')
      const revision = (previous?.revision ?? 0) + 1
      db.prepare(`INSERT INTO brief_revisions(brief_id, revision, space_id, content_json, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(briefId, revision, spaceId, JSON.stringify(content), nowIso())
      events.emit('brief.updated', { spaceId, briefId, revision, actor: 'Operator' })
      return { brief: readBrief(db, briefId) }
    })
  }

  private checkAssignments(spaceId: string, packages: WorkPackage[]) {
    const { spaces, db } = this.services
    const projects = spaces.projectsFor(spaces.get(spaceId))
    const roster = new Map(projects.map(item => [item.id, item]))
    for (const item of packages) {
      const target = roster.get(item.projectId)
      if (!target) throw new ApiError(409, 'INVALID_STATE_TRANSITION', '仓库不属于此空间。',
        'A package targets a repository outside this space.', { projectId: item.projectId })
      if (!item.agentId) continue
      const agent = db.prepare('SELECT harness, enabled FROM custom_agents WHERE id = ?').get(item.agentId)
      if (!agent?.enabled || !target.allowedHarnesses.some(harness => harness === agent.harness)) {
        throw new ApiError(409, 'CAPABILITY_UNSUPPORTED', '该仓库不可使用所选 Agent。',
          'The selected agent is not available for the target repository.', { agentId: item.agentId, projectId: item.projectId })
      }
    }
    return new Map(projects.map(item => [item.id, item.code]))
  }

  saveProposal(briefId: string, input: ProposalInput) {
    const { db, events } = this.services
    return db.transaction(() => {
      const brief = readBrief(db, briefId)
      if (input.briefRevision !== brief.revision || input.baseProposalId !== brief.proposalId) throw assignmentConflict()
      validateDependencies(input.workPackages)
      this.checkAssignments(brief.spaceId, input.workPackages)
      const proposalId = makeId('PRP')
      const revision = (brief.proposalRevision ?? 0) + 1
      const content = { ...input, workPackages: input.workPackages.map(item => ({ ...item, stepIds: [] })) }
      db.prepare(`INSERT INTO assignment_proposals(id, brief_id, brief_revision, revision, base_proposal_id, content_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(proposalId, briefId, brief.revision, revision,
        input.baseProposalId ?? null, JSON.stringify(content), nowIso())
      events.emit('proposal.updated', { briefId, briefRevision: brief.revision, proposalId, revision, actor: 'Operator' })
      return { proposal: readProposal(db, proposalId) }
    })
  }

  confirm(proposalId: string, input: ConfirmationInput) {
    const { db, events } = this.services
    return db.transaction(() => {
      const proposal = readProposal(db, proposalId)
      if (!proposal.current || proposal.revision !== input.proposalRevision || proposal.briefRevision !== input.briefRevision ||
          proposal.assignmentDigest !== input.assignmentDigest || proposal.planId !== input.planId ||
          proposal.planVersion !== input.planVersion) throw assignmentConflict({ proposalId })
      if (proposal.missionId) {
        const mission = db.prepare('SELECT phase FROM missions WHERE id = ?').get(proposal.missionId)
        if (!mission || mission.phase === 'canceled' || mission.phase === 'completed') throw assignmentConflict()
      }
      this.checkAssignments(proposal.brief.spaceId, proposal.workPackages)
      if (proposal.confirmation && proposal.confirmation.state !== 'invalidated') {
        return { confirmation: proposal.confirmation, proposal }
      }
      const confirmationId = makeId('CNF')
      const snapshot = { ...input, packages: proposal.workPackages, steps: proposal.planSteps, contracts: proposal.contracts }
      db.prepare(`INSERT INTO assignment_confirmations(id, proposal_id, digest, snapshot_json, confirmed_at, confirmed_by)
        VALUES (?, ?, ?, ?, ?, 'Operator')`).run(confirmationId, proposalId, input.assignmentDigest, JSON.stringify(snapshot), nowIso())
      if (proposal.planId) bindAssignment(db, confirmationId, proposal)
      events.emit('assignment.confirmed', { proposalId, confirmationId, ...input, actor: 'Operator' }, { missionId: proposal.missionId })
      const updated = readProposal(db, proposalId)
      return { confirmation: updated.confirmation!, proposal: updated }
    })
  }

  materialize(proposalId: string, input: { expectedRevision: number; confirmationId: string }) {
    const { db, events, spaces, collaboration, missions } = this.services
    const result = db.transaction(() => {
      const proposal = readProposal(db, proposalId)
      if (input.expectedRevision !== proposal.revision) throw assignmentConflict()
      if (proposal.missionId) {
        const original = db.prepare('SELECT confirmation_id FROM assignment_missions WHERE mission_id = ?').get(proposal.missionId)
        if (input.confirmationId !== original?.confirmation_id && input.confirmationId !== proposal.confirmation?.confirmationId) {
          throw assignmentConflict()
        }
        return { missionId: proposal.missionId, created: false }
      }
      if (!proposal.current || proposal.confirmation?.state !== 'unbound' ||
          proposal.confirmation.confirmationId !== input.confirmationId) throw assignmentConflict()
      const projects = this.checkAssignments(proposal.brief.spaceId, proposal.workPackages)
      const mission = spaces.createTask(proposal.brief.spaceId, {
        intent: 'build', name: proposal.brief.goal.split('\n')[0]!.slice(0, 120), brief: analysisBrief(proposal, projects),
      })
      db.prepare(`INSERT INTO assignment_missions(mission_id, proposal_id, confirmation_id, created_at)
        VALUES (?, ?, ?, ?)`).run(mission.id, proposalId, input.confirmationId, nowIso())
      for (const thread of collaboration.ensureThreadsForMission(mission.id)) {
        const item = proposal.workPackages.find(candidate => candidate.projectId === thread.projectId)
        if (item) collaboration.updateThread(mission.id, thread.id, { role: item.role, agentId: item.agentId ?? null })
      }
      events.emit('proposal.materialized', { proposalId, ...input, actor: 'Operator' }, { missionId: mission.id })
      return { missionId: mission.id, created: true }
    })
    const { missionId } = result
    if (result.created) {
      void collaboration.startAnalysis(missionId).catch(() => {
        events.emit('analysis.failed', { missionId, proposalId }, { missionId })
      })
    }
    return { missionId, mission: missions.getMissionOnly(missionId), proposal: readProposal(db, proposalId) }
  }
}
