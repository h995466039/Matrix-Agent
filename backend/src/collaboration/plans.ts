import { CollaborationDomain } from './domain.js'
import {
  MAX_MESSAGE_BYTES,
  acceptanceChecksFromStep,
  clampText,
  stepIsSettled,
  text,
} from './shared.js'
import type { MissionInterface, MissionDecision, MissionPlan, MissionStep, MissionStepState, StepAcceptanceCheck, MissionAnalysis, Run, TurnKind, Harness, EdgeState, MissionVerification, MissionThread, MissionMessage, MessageAuthorType, MessageType } from '../types.js'
import { ApiError } from '../errors.js'
import { sha256, nowIso, parseJson, makeId } from '../util.js'
import { type MissionRowLite, type ProjectRowLite, type MessageRow, mapMessage } from './shared.js'

/**
 * Plans, steps, interfaces and verification turns.
 *
 * This is where a mission's proposal becomes an ordered, gated plan: plan
 * versions and acknowledgements, step lifecycle with acceptance gates, interface
 * contracts and the read-only verification rounds that validate them.
 */
export class MissionPlanService extends CollaborationDomain {
  private readonly stepQueueRunning = new Set<string>()
  private readonly stepQueueAgain = new Set<string>()
  private readonly verificationQueueRunning = new Set<string>()

listInterfaces(missionId: string): MissionInterface[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM mission_interfaces WHERE mission_id = ? ORDER BY created_at ASC',
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      from_project_code: string
      to_project_code: string
      topic: string
      owner_project_code: string
      contract_ref: string | null
      contract_content: string
      contract_checksum: string
      state: MissionInterface['state']
      version: number
      proposal: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      fromProjectCode: row.from_project_code,
      toProjectCode: row.to_project_code,
      topic: row.topic,
      ownerProjectCode: row.owner_project_code,
      ...(row.contract_ref ? { contractRef: row.contract_ref } : {}),
      contractContent: row.contract_content,
      contractChecksum: row.contract_checksum,
      state: row.state,
      version: Number(row.version),
      proposal: row.proposal,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

updateInterface(
    missionId: string,
    interfaceId: string,
    patch: {
      topic?: string
      ownerProjectCode?: string
      contractRef?: string
      contractContent?: string
      state?: MissionInterface['state']
    },
  ): MissionInterface {
    const row = this.db
      .prepare('SELECT * FROM mission_interfaces WHERE id = ? AND mission_id = ?')
      .get(interfaceId, missionId) as
      | {
          id: string
          contract_content: string
          contract_ref: string | null
          version: number
          topic: string
          owner_project_code: string
          from_project_code: string
          to_project_code: string
          state: MissionInterface['state']
        }
      | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '接口记录不存在。', 'Interface was not found.', {
        missionId,
        interfaceId,
      })
    }
    const contractContent =
      patch.contractContent !== undefined ? patch.contractContent : row.contract_content
    const contentChanged = contractContent !== row.contract_content
    const state =
      patch.state ??
      (contentChanged ? 'proposed' : row.state)
    const version = contentChanged ? Number(row.version) + 1 : Number(row.version)
    this.db
      .prepare(
        `UPDATE mission_interfaces SET topic = ?, owner_project_code = ?, contract_ref = ?,
         contract_content = ?, contract_checksum = ?, state = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.topic ?? row.topic,
        (patch.ownerProjectCode ?? row.owner_project_code).toUpperCase(),
        patch.contractRef !== undefined ? patch.contractRef : row.contract_ref,
        contractContent,
        contractContent ? sha256(contractContent) : '',
        state,
        version,
        nowIso(),
        interfaceId,
      )
    this.events.emit(
      'interface.updated',
      { missionId, interfaceId, state, version },
      { missionId },
    )
    if (contentChanged) {
      this.invalidateInterfaceConsumers(
        missionId,
        interfaceId,
        row.from_project_code,
        row.to_project_code,
        (patch.ownerProjectCode ?? row.owner_project_code).toUpperCase(),
        row.topic,
      )
    }
    return this.listInterfaces(missionId).find((item) => item.id === interfaceId)!
  }

freezeInterface(missionId: string, interfaceId: string): MissionInterface {
    const current = this.listInterfaces(missionId).find((item) => item.id === interfaceId)
    if (!current) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '接口记录不存在。', 'Interface was not found.', {
        missionId,
        interfaceId,
      })
    }
    if (!current.contractContent.trim()) {
      throw new ApiError(
        422,
        'CONTRACT_REQUIRED',
        '接口还没有契约内容，不能冻结。',
        'The interface has no contract content and cannot be frozen.',
        { interfaceId },
      )
    }
    if (current.state === 'conflict') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '冲突中的接口需要先裁决。',
        'A conflicting interface must be resolved first.',
        { interfaceId },
      )
    }
    return this.updateInterface(missionId, interfaceId, { state: 'frozen' })
  }

resolveDecision(
    missionId: string,
    decisionId: string,
    note: string,
  ): MissionDecision {
    const now = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE mission_decisions SET state = 'resolved', resolved_at = ? WHERE id = ? AND mission_id = ?",
        )
        .run(now, decisionId, missionId)
      // Resolve the inbox escalation that was generated for this decision.
      const messages = this.db
        .prepare(
          `SELECT id FROM mission_messages
           WHERE mission_id = ? AND type = 'escalation' AND state = 'pending'
             AND context_json LIKE ?`,
        )
        .all(missionId, `%${decisionId}%`) as Array<{ id: string }>
      for (const message of messages) {
        this.db
          .prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ?")
          .run(now, message.id)
      }
      if (note.trim()) {
        this.createMessage({
          missionId,
          threadId: undefined,
          authorType: 'human',
          authorName: 'Operator',
          toThreadId: undefined,
          type: 'note',
          topic: 'decision-resolved',
          body: note.trim(),
          requiresHuman: false,
          round: 0,
          sourceKey: `decision-resolve:${decisionId}`,
        })
      }
    })
    this.events.emit('decision.updated', { missionId, decisionId, state: 'resolved' }, { missionId })
    return this.kernel.getDecision(decisionId)
  }

invalidateInterfaceConsumers(
    missionId: string,
    interfaceId: string,
    fromProjectCode: string,
    toProjectCode: string,
    ownerProjectCode: string,
    topic: string,
  ): void {
    const mission = this.missionRow(missionId)
    if (
      !['implementing', 'verifying', 'reworking', 'completed'].includes(
        String(mission.phase ?? ''),
      )
    ) {
      return
    }
    const plan = this.currentPlan(missionId)
    if (!plan || plan.state !== 'aligned') return
    const owner = ownerProjectCode.toUpperCase()
    const consumers = new Set(
      [fromProjectCode.toUpperCase(), toProjectCode.toUpperCase()].filter(
        (code) => code !== owner,
      ),
    )
    if (consumers.size === 0) return
    const steps = this.listSteps(missionId).filter(
      (step) =>
        step.planId === plan.id &&
        consumers.has(step.projectCode.toUpperCase()) &&
        step.state === 'done',
    )
    if (steps.length === 0) return
    const note = `接口契约已变更（${fromProjectCode} ↔ ${toProjectCode} / ${topic || 'interface'}），消费方必须重新确认实现并再次验收。`
    for (const step of steps) {
      this.sqlUpdateStep(step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      this.upsertProgress({ ...step, state: 'review' }, 'rework', 70, note, step.runId)
      this.events.emit(
        'step.updated',
        {
          missionId,
          stepId: step.id,
          state: 'review',
          progress: 70,
          acceptanceState: 'rework',
        },
        { missionId },
      )
    }
    this.invalidateDependentSteps(
      missionId,
      plan.id,
      steps.map((step) => step.id),
      '接口契约变更',
    )
    this.db
      .prepare(
        "DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ? AND scope IN ('interface','integration')",
      )
      .run(missionId, plan.id)
    this.db
      .prepare("UPDATE missions SET phase = 'reworking', status = 'blocked', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'interface_conflict',
      subjectType: 'interface',
      subjectId: interfaceId,
      decision: 'rework',
      confidence: 0.96,
      reason: note,
      evidence: {
        interfaceId,
        fromProjectCode,
        toProjectCode,
        ownerProjectCode,
        affectedSteps: steps.map((step) => step.id),
      },
      state: 'recorded',
    })
    this.events.emit(
      'verification.updated',
      { missionId, planId: plan.id, allPassed: false },
      { missionId },
    )
  }

currentPlan(missionId: string): MissionPlan | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM mission_plans WHERE mission_id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(missionId) as
      | {
          id: string
          mission_id: string
          version: number
          state: MissionPlan['state']
          summary: string
          created_by: string
          created_at: string
          updated_at: string
        }
      | undefined
    return row
      ? {
          id: row.id,
          missionId: row.mission_id,
          version: Number(row.version),
          state: row.state,
          summary: row.summary,
          createdBy: row.created_by,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : undefined
  }

listSteps(missionId: string): MissionStep[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, p.code AS project_code
         FROM mission_steps s JOIN projects p ON p.id = s.project_id
         WHERE s.mission_id = ? ORDER BY s.order_index ASC, s.created_at ASC`,
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      project_id: string
      project_code: string
      thread_id: string | null
      title: string
      description: string
      state: MissionStepState
      depends_on_json: string
      acceptance_json: string
      acceptance_state: string
      acceptance_checks_json: string
      acceptance_note: string
      accepted_at: string | null
      accepted_by: string | null
      order_index: number
      progress: number
      run_id: string | null
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      projectId: row.project_id,
      projectCode: row.project_code,
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      title: row.title,
      description: row.description,
      state: row.state,
      dependsOn: parseJson<string[]>(row.depends_on_json, []),
      acceptance: parseJson<string[]>(row.acceptance_json, []),
      acceptanceState:
        row.acceptance_state === 'accepted' ||
        row.acceptance_state === 'rework' ||
        row.acceptance_state === 'waived'
          ? row.acceptance_state
          : 'pending',
      acceptanceChecks: parseJson<StepAcceptanceCheck[]>(
        row.acceptance_checks_json,
        [],
      ).filter(
        (check) =>
          check &&
          typeof check.label === 'string' &&
          (check.state === 'passed' ||
            check.state === 'failed' ||
            check.state === 'pending'),
      ),
      acceptanceNote: row.acceptance_note,
      ...(row.accepted_at ? { acceptedAt: row.accepted_at } : {}),
      ...(row.accepted_by ? { acceptedBy: row.accepted_by } : {}),
      orderIndex: Number(row.order_index),
      progress: Number(row.progress),
      ...(row.run_id ? { runId: row.run_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

sqlUpdateStep(
    stepId: string,
    patch: {
      state?: MissionStepState
      progress?: number
      run_id?: string | null
      acceptance_state?: MissionStep['acceptanceState']
      acceptance_checks_json?: string
      acceptance_note?: string
      accepted_at?: string | null
      accepted_by?: string | null
    },
  ): void {
    const entries: string[] = []
    const values: Array<string | number | null> = []
    if (patch.state !== undefined) {
      entries.push('state = ?')
      values.push(patch.state)
    }
    if (patch.progress !== undefined) {
      entries.push('progress = ?')
      values.push(patch.progress)
    }
    if (patch.run_id !== undefined) {
      entries.push('run_id = ?')
      values.push(patch.run_id)
    }
    if (patch.acceptance_state !== undefined) {
      entries.push('acceptance_state = ?')
      values.push(patch.acceptance_state)
    }
    if (patch.acceptance_checks_json !== undefined) {
      entries.push('acceptance_checks_json = ?')
      values.push(patch.acceptance_checks_json)
    }
    if (patch.acceptance_note !== undefined) {
      entries.push('acceptance_note = ?')
      values.push(patch.acceptance_note)
    }
    if (patch.accepted_at !== undefined) {
      entries.push('accepted_at = ?')
      values.push(patch.accepted_at)
    }
    if (patch.accepted_by !== undefined) {
      entries.push('accepted_by = ?')
      values.push(patch.accepted_by)
    }
    if (entries.length === 0) return
    entries.push('updated_at = ?')
    values.push(nowIso(), stepId)
    this.db.prepare(`UPDATE mission_steps SET ${entries.join(', ')} WHERE id = ?`).run(...values)
  }

updateStep(
    stepId: string,
    patch: { state?: MissionStepState; progress?: number },
  ): void {
    this.sqlUpdateStep(stepId, { ...(patch.state ? { state: patch.state } : {}), ...(patch.progress !== undefined ? { progress: patch.progress } : {}) })
    const step = this.db
      .prepare(
        `SELECT s.id AS id, s.mission_id AS mission_id, p.code AS project_code
         FROM mission_steps s JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
      )
      .get(stepId) as { id: string; mission_id: string; project_code: string } | undefined
    if (step) {
      this.events.emit(
        'step.updated',
        { missionId: step.mission_id, stepId, state: patch.state, progress: patch.progress },
        { missionId: step.mission_id },
      )
    }
  }

upsertProgress(
    step: MissionStep,
    state: string,
    percent: number,
    summary: string,
    runId?: string,
  ): void {
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO mission_progress(
          id, mission_id, step_id, project_code, state, percent, summary, blocker, run_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT(step_id) DO UPDATE SET
          state = excluded.state, percent = excluded.percent, summary = excluded.summary,
          run_id = excluded.run_id, updated_at = excluded.updated_at`,
      )
      .run(
        makeId('PRG'),
        step.missionId,
        step.id,
        step.projectCode,
        state,
        Math.max(0, Math.min(100, percent)),
        summary,
        runId ?? null,
        now,
        now,
      )
    this.events.emit(
      'progress.updated',
      { missionId: step.missionId, stepId: step.id, state, percent, summary },
      { missionId: step.missionId },
    )
  }

invalidateDependentSteps(
    missionId: string,
    planId: string,
    sourceStepIds: string[],
    reason: string,
  ): number {
    if (sourceStepIds.length === 0) return 0
    const steps = this.listSteps(missionId).filter(
      (step) => step.planId === planId,
    )
    const byId = new Map(steps.map((step) => [step.id, step]))
    const dependents = new Map<string, string[]>()
    for (const step of steps) {
      for (const dependency of step.dependsOn) {
        if (!byId.has(dependency)) continue
        const list = dependents.get(dependency) ?? []
        list.push(step.id)
        dependents.set(dependency, list)
      }
    }
    const queue = [...sourceStepIds]
    const seen = new Set(sourceStepIds)
    const affected: MissionStep[] = []
    while (queue.length > 0) {
      const id = queue.shift()!
      for (const dependentId of dependents.get(id) ?? []) {
        if (seen.has(dependentId)) continue
        seen.add(dependentId)
        queue.push(dependentId)
        const dependent = byId.get(dependentId)
        if (dependent) affected.push(dependent)
      }
    }
    let invalidated = 0
    const invalidatedIds: string[] = []
    const note = `上游结果重新打开，需要重新验收：${reason}`
    for (const step of affected) {
      if (step.state !== 'done') continue
      this.sqlUpdateStep(step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      this.upsertProgress(
        { ...step, state: 'review' },
        'rework',
        70,
        note,
        step.runId,
      )
      this.events.emit(
        'step.updated',
        {
          missionId,
          stepId: step.id,
          state: 'review',
          progress: 70,
          acceptanceState: 'rework',
        },
        { missionId },
      )
      invalidated += 1
      invalidatedIds.push(step.id)
    }
    if (invalidated > 0) {
      this.kernel.recordDecision({
        missionId,
        category: 'progress_drift',
        subjectType: 'plan',
        subjectId: planId,
        decision: 'acceptance_invalidated',
        confidence: 0.92,
        reason: note,
        evidence: {
          sourceStepIds,
          invalidatedSteps: invalidatedIds,
        },
        state: 'recorded',
      })
    }
    return invalidated
  }

getDecisions(missionId: string): MissionDecision[] {
    return this.kernel.listDecisions(missionId)
  }

createPlanFromAnalysis(
    missionId: string,
    analysis: MissionAnalysis,
  ): MissionPlan | undefined {
    const mission = this.missionRow(missionId)
    const threads = this.listThreads(missionId)
    const threadByCode = new Map(
      threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
    )
    const participants = analysis.plan?.participants ?? []
    if (participants.length === 0) return undefined
    const now = nowIso()
    const previous = this.currentPlan(missionId)
    if (previous) {
      this.db
        .prepare("UPDATE mission_plans SET state = 'superseded', updated_at = ? WHERE id = ?")
        .run(now, previous.id)
    }
    const version = (previous?.version ?? 0) + 1
    const planId = makeId('PLN')
    this.db
      .prepare(
        `INSERT INTO mission_plans(id, mission_id, version, state, summary, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'proposed', ?, 'coordinator', ?, ?)`,
      )
      .run(
        planId,
        missionId,
        version,
        analysis.plan?.summary ?? '仓库分析计划',
        now,
        now,
      )
    this.db
      .prepare('UPDATE missions SET plan_id = ?, updated_at = ? WHERE id = ?')
      .run(planId, now, missionId)

    const lastStepByRepo = new Map<string, string>()
    const inserted: Array<{
      id: string
      repo: string
      dependsOn: string[]
    }> = []
    let orderIndex = 0
    for (const code of participants) {
      const thread = threadByCode.get(code.toUpperCase())
      if (!thread) continue
      const report = analysis.reports.find(
        (item) => item.projectCode.toUpperCase() === code.toUpperCase(),
      )
      const proposed =
        report?.steps?.length
          ? report.steps
          : [
              {
                title: `${code} 实现 ${mission.name}`.slice(0, 120),
                description: report?.summary || mission.brief,
                dependsOn: [] as string[],
                acceptance: ['实现通过本仓库测试', '完成与已确认接口的对接'],
              },
            ]
      let previousStep: string | undefined
      for (const step of proposed) {
        const id = makeId('STP')
        const acceptanceChecks = acceptanceChecksFromStep(step)
        const dependsOn = new Set<string>()
        if (previousStep) dependsOn.add(previousStep)
        for (const dependency of step.dependsOn ?? []) {
          const key = dependency.trim().toUpperCase()
          if (key && key !== code.toUpperCase()) dependsOn.add(key)
        }
        this.db
          .prepare(
            `INSERT INTO mission_steps(
              id, mission_id, plan_id, project_id, thread_id, title, description, state,
              depends_on_json, acceptance_json, acceptance_state, acceptance_checks_json,
              order_index, progress, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, 'pending', ?, ?, 0, ?, ?)`,
          )
          .run(
            id,
            missionId,
            planId,
            thread.projectId,
            thread.id,
            (step.title || `${code} step`).slice(0, 200),
            clampText(step.description || '', MAX_MESSAGE_BYTES),
            JSON.stringify(
              (step.acceptance ?? [])
                .slice(0, 12)
                .map((item) => clampText(item, 2_000)),
            ),
            JSON.stringify(acceptanceChecks),
            orderIndex++,
            now,
            now,
          )
        inserted.push({ id, repo: code.toUpperCase(), dependsOn: [...dependsOn] })
        lastStepByRepo.set(code.toUpperCase(), id)
        previousStep = id
      }
    }
    // Resolve repository-level dependencies to that repository's final step and
    // drop dependencies that cannot be satisfied by this plan.
    const validStepIds = new Set(inserted.map((item) => item.id))
    for (const step of inserted) {
      const resolved = step.dependsOn
        .map((dependency) => {
          const repo = dependency.toUpperCase()
          const resolvedStep = lastStepByRepo.get(repo)
          if (resolvedStep) return resolvedStep
          return dependency
        })
        .filter((dependency) => validStepIds.has(dependency))
      this.db
        .prepare('UPDATE mission_steps SET depends_on_json = ? WHERE id = ?')
        .run(JSON.stringify([...new Set(resolved)]), step.id)
    }

    const proposals = new Map<
      string,
      {
        from: string
        to: string
        topic: string
        provider: string
        expectation: string
        contracts: Set<string>
        version: number
      }
    >()
    for (const report of analysis.reports) {
      for (const item of report.interfaces) {
        const ordered = [report.projectCode, item.projectCode].sort((left, right) =>
          left.localeCompare(right),
        )
        const key = `${ordered[0]}::${ordered[1]}::${item.topic}`
        const provider =
          item.direction === 'provides'
            ? report.projectCode
            : item.direction === 'consumes'
              ? item.projectCode
              : ordered[0]!
        const contract = (item.contract ?? '').trim()
        const version = item.version ?? 1
        const existing = proposals.get(key)
        if (existing) {
          if (contract) existing.contracts.add(contract)
          existing.version = Math.max(existing.version, version)
          if (!existing.expectation) existing.expectation = item.expectation
        } else {
          proposals.set(key, {
            from: ordered[0]!,
            to: ordered[1]!,
            topic: item.topic,
            provider: provider.toUpperCase(),
            expectation: item.expectation,
            contracts: new Set(contract ? [contract] : []),
            version,
          })
        }
      }
    }
    for (const proposal of proposals.values()) {
      const contracts = [...proposal.contracts]
      const contract = contracts[0] ?? ''
      const conflict = contracts.length > 1
      this.db
        .prepare(
          `INSERT INTO mission_interfaces(
            id, mission_id, plan_id, from_project_code, to_project_code, topic,
            owner_project_code, contract_ref, contract_content, contract_checksum,
            state, version, proposal, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          makeId('IFC'),
          missionId,
          planId,
          proposal.from,
          proposal.to,
          proposal.topic,
          proposal.provider,
          contract,
          contract ? sha256(contract) : '',
          conflict ? 'conflict' : 'proposed',
          conflict ? Math.max(proposal.version, 2) : proposal.version,
          proposal.expectation,
          now,
          now,
        )
      if (conflict) {
        this.kernel.recordDecision({
          missionId,
          category: 'interface_conflict',
          subjectType: 'interface',
          subjectId: `${proposal.from}::${proposal.to}::${proposal.topic}`,
          decision: 'needs_human',
          confidence: 0.97,
          reason: `${proposal.from} 与 ${proposal.to} 为 ${proposal.topic || '接口'} 提交了不同的契约内容。`,
          evidence: { contracts },
          state: 'needs_human',
        })
      }
    }

    for (const code of participants) {
      const thread = threadByCode.get(code.toUpperCase())
      if (!thread) continue
      this.db
        .prepare(
          `INSERT INTO mission_plan_acks(plan_id, project_id, thread_id, state, note, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', '', ?, ?)
           ON CONFLICT(plan_id, project_id) DO NOTHING`,
        )
        .run(planId, thread.projectId, thread.id, now, now)
    }
    this.events.emit('plan.updated', { missionId, planId, version, state: 'proposed' }, { missionId })
    return this.currentPlan(missionId)
  }

async approvePlan(missionId: string): Promise<MissionPlan | undefined> {
    const plan = this.currentPlan(missionId)
    if (!plan) {
      throw new ApiError(409, 'PLAN_NOT_READY', '还没有可批准的协作计划。', 'No plan is available to approve.', {
        missionId,
      })
    }
    this.markPlanAligned(missionId, plan.id)
    return this.currentPlan(missionId)
  }

async retryStep(missionId: string, stepId: string): Promise<MissionStep> {
    const step = this.listSteps(missionId).find((item) => item.id === stepId)
    if (!step) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '步骤不存在。', 'Step was not found.', {
        missionId,
        stepId,
      })
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'rework')
    }
    this.sqlUpdateStep(stepId, {
      state: 'pending',
      progress: 0,
      run_id: null,
      acceptance_state: 'rework',
      acceptance_note: '人工重试步骤。',
      accepted_at: null,
      accepted_by: null,
    })
    this.invalidateDependentSteps(
      missionId,
      step.planId,
      [stepId],
      `步骤「${step.title}」被人工重试`,
    )
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare("UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step retry failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async acceptStep(
    missionId: string,
    stepId: string,
    note?: string,
    acceptedBy = 'human',
  ): Promise<MissionStep> {
    const step = this.listSteps(missionId).find((item) => item.id === stepId)
    if (!step) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '步骤不存在。', 'Step was not found.', {
        missionId,
        stepId,
      })
    }
    if (step.state !== 'review' && step.state !== 'blocked') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有待验收或受阻的步骤可以人工接受。',
        'Only a review or blocked step can be accepted manually.',
        { missionId, stepId, state: step.state },
      )
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'accepted')
    }
    const acceptanceNote = note?.trim() || `人工接受步骤「${step.title}」。`
    // Accepting a reworked or invalidated step begins a new verification round;
    // stale interface/integration verdicts must not short-circuit it.
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare(
        "UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ? AND phase IN ('reworking','verifying')",
      )
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'verification',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'accepted',
      confidence: 1,
      reason: acceptanceNote,
      evidence: {
        stepId,
        runId: step.runId ?? null,
        acceptanceChecks: step.acceptanceChecks,
      },
      source: 'human',
      state: 'resolved',
    })
    this.markStepAccepted(stepId, step.runId, acceptedBy, acceptanceNote)
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async reworkStep(
    missionId: string,
    stepId: string,
    note?: string,
  ): Promise<MissionStep> {
    const step = this.listSteps(missionId).find((item) => item.id === stepId)
    if (!step) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '步骤不存在。', 'Step was not found.', {
        missionId,
        stepId,
      })
    }
    if (
      step.state !== 'review' &&
      step.state !== 'blocked' &&
      step.state !== 'failed'
    ) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有待验收、受阻或失败的步骤可以返工。',
        'Only a review, blocked or failed step can be reworked.',
        { missionId, stepId, state: step.state },
      )
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'rework')
    }
    const reworkNote = note?.trim() || `人工要求步骤「${step.title}」返工。`
    this.sqlUpdateStep(stepId, {
      state: 'pending',
      progress: 0,
      run_id: null,
      acceptance_state: 'rework',
      acceptance_note: reworkNote,
      accepted_at: null,
      accepted_by: null,
    })
    this.upsertProgress(step, 'rework', 0, reworkNote)
    this.invalidateDependentSteps(
      missionId,
      step.planId,
      [stepId],
      `步骤「${step.title}」被要求返工`,
    )
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare("UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'progress_drift',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'rework',
      confidence: 1,
      reason: reworkNote,
      evidence: {
        stepId,
        runId: step.runId ?? null,
        acceptanceChecks: step.acceptanceChecks,
      },
      source: 'human',
      state: 'resolved',
    })
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step rework failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async skipStep(missionId: string, stepId: string): Promise<MissionStep> {
    const step = this.listSteps(missionId).find((item) => item.id === stepId)
    if (!step) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '步骤不存在。', 'Step was not found.', {
        missionId,
        stepId,
      })
    }
    if (step.runId && step.threadId) {
      await this.releaseStepRun(step.runId, step.threadId, 'waived')
    }
    const note = `人工跳过步骤：${step.title}`
    this.sqlUpdateStep(stepId, {
      state: 'canceled',
      progress: 100,
      acceptance_state: 'waived',
      acceptance_note: note,
      accepted_at: nowIso(),
      accepted_by: 'human',
    })
    this.upsertProgress(step, 'canceled', 100, note)
    this.db
      .prepare('DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ?')
      .run(missionId, step.planId)
    this.db
      .prepare(
        "UPDATE missions SET phase = 'implementing', status = 'watching', updated_at = ? WHERE id = ? AND phase IN ('reworking','verifying')",
      )
      .run(nowIso(), missionId)
    this.kernel.recordDecision({
      missionId,
      category: 'progress_drift',
      subjectType: 'step',
      subjectId: stepId,
      decision: 'skipped_by_human',
      confidence: 1,
      reason: note,
      evidence: { stepId, dependencyWaiver: true },
      source: 'human',
      state: 'resolved',
    })
    void this.advanceSteps(missionId).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Step skip failed')
    })
    return this.listSteps(missionId).find((item) => item.id === stepId)!
  }

async releaseStepRun(
    runId: string,
    threadId: string,
    outcome: 'accepted' | 'rework' | 'waived',
  ): Promise<void> {
    const row = this.db
      .prepare('SELECT state, turn_state FROM runs WHERE id = ?')
      .get(runId) as { state: string; turn_state: string | null } | undefined
    this.db
      .prepare('UPDATE runs SET review_required = 0, updated_at = ? WHERE id = ?')
      .run(nowIso(), runId)
    if (!row) return
    if (
      outcome !== 'accepted' &&
      ['queued', 'running', 'paused'].includes(row.state)
    ) {
      try {
        await this.runs.cancelRun(
          runId,
          outcome === 'waived'
            ? '步骤已被人工跳过。'
            : '步骤结果未接受，需要返工。',
        )
      } catch (error) {
        this.logger.warn(
          { err: error, runId },
          'Unable to cancel step run before rework',
        )
      }
    } else if (row.state === 'waiting') {
      try {
        await this.runs.completeRun(
          runId,
          outcome === 'accepted'
            ? '步骤结果已接受。'
            : '步骤结果未接受，等待返工。',
        )
      } catch (error) {
        this.logger.warn({ err: error, runId }, 'Unable to settle step run')
      }
    } else if (
      row.turn_state &&
      !['completed', 'failed', 'canceled'].includes(row.turn_state)
    ) {
      this.runs.setTurnState(runId, outcome === 'accepted' ? 'completed' : 'canceled')
    }
    if (outcome === 'accepted' || outcome === 'waived') {
      this.db
        .prepare(
          "UPDATE mission_threads SET state = 'idle', goal_completed = 0, updated_at = ? WHERE id = ?",
        )
        .run(nowIso(), threadId)
      this.emitThreadUpdated(threadId)
    }
  }

async advanceSteps(missionId: string): Promise<Run[]> {
    if (this.stepQueueRunning.has(missionId)) {
      this.stepQueueAgain.add(missionId)
      return []
    }
    this.stepQueueRunning.add(missionId)
    const created: Run[] = []
    try {
      const plan = this.currentPlan(missionId)
      if (!plan || plan.state !== 'aligned') return []
      const mission = this.missionRow(missionId)
      let steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      const byId = new Map(steps.map((step) => [step.id, step]))
      const done = new Set(
        steps.filter((step) => stepIsSettled(step)).map((step) => step.id),
      )
      for (const step of steps) {
        if (step.state === 'pending') {
          const ready = step.dependsOn.every((dependency) => done.has(dependency))
          if (ready) {
            this.updateStep(step.id, { state: 'ready', progress: 0 })
          }
        }
      }
      steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      const threads = this.listThreads(missionId)
      const threadById = new Map(threads.map((thread) => [thread.id, thread]))
      for (const step of steps) {
        if (step.state !== 'ready') continue
        const thread = step.threadId ? threadById.get(step.threadId) : undefined
        if (!thread) continue
        if (this.hasUnfinishedTurn(thread.id)) continue
        const prompt = this.buildStepPrompt(mission, plan, step, steps)
        this.sqlUpdateStep(step.id, { state: 'running', progress: 10, run_id: null })
        try {
          const run = await this.createTurn(missionId, thread.id, {
            kind: 'work',
            task: step.title.slice(0, 200),
            prompt,
            stepId: step.id,
            skipCoordinator: true,
          })
          this.sqlUpdateStep(step.id, { run_id: run.id })
          this.upsertProgress(step, 'running', 10, `已派发：${step.title}`, run.id)
          created.push(run)
        } catch (error) {
          this.logger.warn({ err: error, missionId, stepId: step.id }, 'Unable to start step')
          this.sqlUpdateStep(step.id, { state: 'blocked' })
          this.kernel.classifyProgress({
            missionId,
            stepId: step.id,
            stepTitle: step.title,
            state: 'blocked',
            blocker: error instanceof Error ? error.message : String(error),
          })
        }
      }
      const now = this.listSteps(missionId).filter((step) => step.planId === plan.id)
      if (now.every((step) => stepIsSettled(step))) {
        this.startVerification(missionId)
      }
      return created
    } finally {
      this.stepQueueRunning.delete(missionId)
      if (this.stepQueueAgain.delete(missionId)) {
        void this.advanceSteps(missionId).catch((error) => {
          this.logger.error({ err: error, missionId }, 'Queued step advancement failed')
        })
      }
    }
  }

buildStepPrompt(
    mission: MissionRowLite,
    plan: MissionPlan,
    step: MissionStep,
    steps: MissionStep[],
  ): string {
    const interfaces = this.listInterfaces(mission.id).filter(
      (item) =>
        item.fromProjectCode.toUpperCase() === step.projectCode.toUpperCase() ||
        item.toProjectCode.toUpperCase() === step.projectCode.toUpperCase(),
    )
    const dependencies = step.dependsOn
      .map((dependency) => steps.find((candidate) => candidate.id === dependency))
      .filter((candidate): candidate is MissionStep => Boolean(candidate))
    const acceptanceLabels = step.acceptanceChecks
      .filter((check) => check.kind !== 'evidence')
      .map((check) => check.label)
    const criteria = acceptanceLabels.length ? acceptanceLabels : step.acceptance
    return [
      '## Execute one coordination step',
      `Mission: ${mission.name}`,
      `Mission brief: ${mission.brief}`,
      `Plan: v${plan.version} — ${plan.summary}`,
      `Step: ${step.title}`,
      step.description ? `Description: ${step.description}` : '',
      criteria.length
        ? [
            'Acceptance criteria (report each result in outbox.selfCheck):',
            ...criteria.map((item) => `- ${item}`),
          ].join('\n')
        : '',
      dependencies.length
        ? ['Completed prerequisites:', ...dependencies.map((item) => `- ${item.title} (${item.projectCode})`)].join('\n')
        : '',
      interfaces.length
        ? [
            'Interfaces to keep aligned:',
            ...interfaces.map(
              (item) =>
                `- ${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'} (owner: ${item.ownerProjectCode})`,
            ),
          ].join('\n')
        : '',
      'Implement only this step in your repository. Do not expand scope to other steps.',
      'A finished run is only a candidate result. Downstream repositories may not start until this step is accepted.',
      'Write `.relay/outbox.json` with status, summary and any interface/handoff updates when finished.',
      'Include `selfCheck: [{ label, state: "passed" | "failed" | "pending", detail }]` for the acceptance criteria you verified.',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }

async createTurn(
    missionId: string,
    threadId: string,
    input: {
      kind?: TurnKind
      task?: string
      taskEn?: string
      prompt?: string
      harness?: Harness
      agentId?: string
      triggerMessageId?: string
      parentRunId?: string
      stepId?: string
      skipCoordinator?: boolean
    },
  ): Promise<Run> {
    const explicitAgent = input.agentId ? this.requireAgent(input.agentId) : undefined
    const mission = this.missionRow(missionId)
    const thread = this.requireThreadInMission(missionId, threadId)
    if (thread.state === 'escalated') {
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程正在等待人工裁决，不能创建新回合。',
        'The thread is escalated and cannot start a new turn.',
        { threadId },
      )
    }
    if (this.hasUnfinishedTurn(thread.id)) {
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程已有未结束回合。',
        'The thread already has an unfinished turn.',
        { threadId },
      )
    }
    const kind = input.kind ?? 'work'
    const agentId = input.agentId ?? thread.agentId
    const agent = explicitAgent ?? (agentId ? this.requireAgent(agentId) : undefined)
    const harness = input.harness ?? (agent ? (agent.harness as Harness) : thread.harness)
    const project = this.db
      .prepare(
        'SELECT id, code, name, name_en, path, allowed_harnesses_json FROM projects WHERE id = ?',
      )
      .get(thread.projectId) as unknown as (ProjectRowLite & { path: string }) | undefined
    if (!project) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '仓库不存在。', 'Project was not found.', {
        projectId: thread.projectId,
      })
    }
    const allowed = parseJson<Harness[]>(project.allowed_harnesses_json, [])
    if (!allowed.includes(harness)) {
      throw new ApiError(
        400,
        'HARNESS_NOT_ALLOWED',
        `仓库未允许使用 ${harness}。`,
        `${harness} is not allowed for this repository.`,
        { projectId: project.id, harness, allowed },
      )
    }
    const lastRow = this.db
      .prepare(
        'SELECT id, turn_index FROM runs WHERE thread_id = ? ORDER BY turn_index DESC, created_at DESC LIMIT 1',
      )
      .get(thread.id) as { id: string; turn_index: number | null } | undefined
    const turnIndex = Number(lastRow?.turn_index ?? 0) + 1
    const turnCount = Number(
      (
        this.db
          .prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id = ?')
          .get(thread.id) as { count: number }
      ).count,
    )
    const budget = Number(thread.turnBudget) + Number(thread.roundGrants) * 2
    if (turnCount >= budget) {
      this.escalate({
        missionId,
        threadId: thread.id,
        reason: 'turn_budget',
        body: `线程 ${thread.role} 已达到回合预算 ${budget}。请决定是否继续。`,
        suggestedOptions: ['continue', 'stop'],
      })
      throw new ApiError(
        409,
        'TURN_CONFLICT',
        '线程回合预算已用尽，已升级给人工。',
        'The thread turn budget is exhausted and was escalated.',
        { threadId, budget },
      )
    }

    const inbound = this.db
      .prepare(
        "SELECT state FROM mission_edges WHERE to_thread_id = ? AND gate = 'upstream_passed'",
      )
      .all(thread.id) as Array<{ state: EdgeState }>
    const ready =
      kind !== 'work' ||
      inbound.length === 0 ||
      inbound.every((edge) => edge.state === 'frozen' || edge.state === 'completed')
    const task =
      input.task?.trim() ||
      (kind === 'reply' ? '回答协作消息' : thread.currentGoal || thread.initialTask || '协作回合')
    const prompt = input.prompt?.trim() || task
    // Collaboration spaces use the rule-based System 1 kernel. The legacy
    // engine-backed gate is only kept for old missions without a space.
    if (!input.skipCoordinator && !mission.space_id) {
      const decision = await this.coordinator.preflight({
        missionId,
        threadId: thread.id,
        task,
        prompt,
        harness,
      })
      if (decision?.decision === 'block') {
        throw new ApiError(
          409,
          'COORDINATOR_BLOCKED',
          `Coordinator blocked the dispatch: ${decision.reason}`,
          `Coordinator blocked the dispatch: ${decision.reason}`,
          { decision },
        )
      }
    }
    // Adopt the harness used by this turn so the collaboration room shows the
    // engine that actually ran instead of the project default forever.
    this.db
      .prepare(
        'UPDATE mission_threads SET harness = ?, agent_id = COALESCE(?, agent_id), updated_at = ? WHERE id = ?',
      )
      .run(harness, agentId ?? null, nowIso(), thread.id)
    // The registry snapshot can be stale when the repository changed outside
    // RELAY. Branch from the repository's current HEAD, not an old scaffold.
    const projectHead = await this.workspace.headCommit(project.path)
    const baseCommit =
      projectHead ||
      (thread.worktree ? await this.workspace.headCommit(thread.worktree) : undefined)
    if (projectHead) {
      this.db
        .prepare('UPDATE projects SET last_commit = ?, updated_at = ? WHERE id = ?')
        .run(projectHead, nowIso(), project.id)
    }
    const result = await this.runs.createRun({
      missionId,
      projectId: thread.projectId,
      task,
      taskEn: input.taskEn ?? task,
      harness,
      prompt,
      threadId: thread.id,
      turnIndex,
      turnKind: kind,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(agentId ? { agentId } : {}),
      turnState: ready ? 'queued' : 'pending_dependency',
      ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
      ...((input.parentRunId ?? lastRow?.id)
        ? { parentRunId: input.parentRunId ?? lastRow!.id }
        : {}),
      ...(thread.worktree ? { worktree: thread.worktree } : {}),
      ...(thread.branch ? { branch: thread.branch } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      deferStart: !ready,
    })
    this.db
      .prepare(
        `UPDATE mission_threads SET state = ?, current_goal = CASE WHEN current_goal = '' THEN ? ELSE current_goal END,
         updated_at = ? WHERE id = ?`,
      )
      .run(ready ? 'active' : 'waiting_dependency', task, nowIso(), thread.id)
    this.emitThreadUpdated(thread.id)
    this.events.emit(
      'turn.updated',
      { runId: result.run.id, threadId: thread.id, turnIndex, turnKind: kind },
      { missionId, runId: result.run.id },
    )
    return this.runs.getRunView(result.run.id)
  }

startVerification(missionId: string): void {
    const plan = this.currentPlan(missionId)
    if (!plan || plan.state !== 'aligned') return
    const steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
    if (
      steps.length === 0 ||
      !steps.every((step) => stepIsSettled(step))
    ) {
      return
    }
    const existing = this.listVerifications(missionId).filter(
      (item) => item.planId === plan.id,
    )
    if (existing.length > 0) return
    const activeVerify = this.db
      .prepare(
        `SELECT id FROM runs WHERE mission_id = ? AND turn_kind = 'verify'
         AND state NOT IN ('completed','passed','failed','canceled','blocked') LIMIT 1`,
      )
      .get(missionId) as { id: string } | undefined
    if (activeVerify) return
    this.db
      .prepare("UPDATE missions SET phase = 'verifying', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    void this.dispatchVerificationTurns(missionId, plan, steps).catch((error) => {
      this.logger.error({ err: error, missionId }, 'Verification dispatch failed')
    })
  }

listVerifications(missionId: string): MissionVerification[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM mission_verifications WHERE mission_id = ? ORDER BY created_at ASC',
      )
      .all(missionId) as Array<{
      id: string
      mission_id: string
      plan_id: string
      scope: MissionVerification['scope']
      subject: string
      state: MissionVerification['state']
      checks_json: string
      summary: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      missionId: row.mission_id,
      planId: row.plan_id,
      scope: row.scope,
      subject: row.subject,
      state: row.state,
      checks: parseJson<MissionVerification['checks']>(row.checks_json, []),
      summary: row.summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

async dispatchVerificationTurns(
    missionId: string,
    plan: MissionPlan,
    steps: MissionStep[],
  ): Promise<void> {
    if (this.verificationQueueRunning.has(missionId)) return
    this.verificationQueueRunning.add(missionId)
    try {
      const mission = this.missionRow(missionId)
      const threads = this.listThreads(missionId)
      const participants = [...new Set(steps.map((step) => step.projectCode.toUpperCase()))]
      let dispatched = 0
      for (const projectCode of participants) {
        const thread = threads.find(
          (item) => item.projectCode.toUpperCase() === projectCode,
        )
        if (!thread || this.hasUnfinishedTurn(thread.id)) continue
        try {
          await this.createTurn(missionId, thread.id, {
            kind: 'verify',
            task: `Verify ${projectCode}`.slice(0, 200),
            prompt: this.buildVerificationPrompt(mission, plan, thread, steps),
            skipCoordinator: true,
          })
          dispatched += 1
        } catch (error) {
          this.logger.warn(
            { err: error, missionId, projectCode },
            'Unable to dispatch verification turn',
          )
        }
      }
      if (dispatched === 0) {
        this.finalizeVerification(missionId)
      }
    } finally {
      this.verificationQueueRunning.delete(missionId)
    }
  }

buildVerificationPrompt(
    mission: MissionRowLite,
    plan: MissionPlan,
    thread: MissionThread,
    steps: MissionStep[],
  ): string {
    const ownSteps = steps.filter(
      (step) => step.projectCode.toUpperCase() === thread.projectCode.toUpperCase(),
    )
    const interfaces = this.listInterfaces(mission.id).filter(
      (item) =>
        item.planId === plan.id &&
        (item.fromProjectCode.toUpperCase() === thread.projectCode.toUpperCase() ||
          item.toProjectCode.toUpperCase() === thread.projectCode.toUpperCase()),
    )
    return [
      '## Collaborative verification round',
      'Do not modify product code in this turn. Run the repository verification and report evidence.',
      `Mission: ${mission.name}`,
      `Plan: v${plan.version}`,
      `Your repository: ${thread.projectCode}`,
      ownSteps.length
        ? ['Accepted steps:', ...ownSteps.map((step) => `- ${step.title}`)].join('\n')
        : '',
      interfaces.length
        ? [
            'Interfaces to verify:',
            ...interfaces.map(
              (item) =>
                `- ${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'} (owner ${item.ownerProjectCode}, contract ${item.contractChecksum ? item.contractChecksum.slice(0, 12) : 'missing'})`,
            ),
          ].join('\n')
        : '',
      'Run the repository test suite and any interface/contract checks declared by the plan.',
      'Existing behaviour (Pass-to-Pass) must stay green: run the full suite, not only the new tests.',
      'Report any protected files or behaviour that changed, and any diff outside the accepted step scope.',
      'Write `.relay/outbox.json` with:',
      '```json',
      JSON.stringify(
        {
          schemaVersion: 1,
          status: 'completed',
          verification: {
            passed: true,
            summary: 'what was verified',
            checks: [
              { label: 'tests', state: 'passed', detail: '3 passed / 0 failed' },
              { label: 'existing behaviour', state: 'passed', detail: 'regression suite green' },
              { label: 'interface contract', state: 'passed', detail: 'matches owner contract' },
              { label: 'scope', state: 'passed', detail: 'no unrelated files changed' },
            ],
          },
        },
        null,
        2,
      ),
      '```',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }

finalizeVerification(missionId: string): void {
    const plan = this.currentPlan(missionId)
    if (!plan || plan.state !== 'aligned') return
    const steps = this.listSteps(missionId).filter((step) => step.planId === plan.id)
    if (steps.length === 0 || !steps.every((step) => stepIsSettled(step))) {
      return
    }
    const mission = this.missionRow(missionId)
    if (mission.phase === 'completed' || mission.phase === 'reworking') return
    this.db
      .prepare("UPDATE missions SET phase = 'verifying', updated_at = ? WHERE id = ?")
      .run(nowIso(), missionId)
    this.db
      .prepare(
        "DELETE FROM mission_verifications WHERE mission_id = ? AND plan_id = ? AND scope IN ('interface','integration')",
      )
      .run(missionId, plan.id)
    const checksByRepo = new Map<string, MissionVerification['checks']>()
    for (const step of steps) {
      if (!checksByRepo.has(step.projectCode)) checksByRepo.set(step.projectCode, [])
      const run = step.runId
        ? (this.db
            .prepare('SELECT state, evidence_json, handoff_artifact_id FROM runs WHERE id = ?')
            .get(step.runId) as
            | { state: string; evidence_json: string; handoff_artifact_id: string | null }
            | undefined)
        : undefined
      const evidence = parseJson<{
        testsPassed?: number
        testsFailed?: number
        filesTouched?: number
      }>(run?.evidence_json ?? '', {})
      const repoChecks = checksByRepo.get(step.projectCode)!
      const waived =
        step.state === 'canceled' && step.acceptanceState === 'waived'
      repoChecks.push({
        label: `步骤完成：${step.title}`,
        state: step.state === 'done' || waived ? 'passed' : 'failed',
        detail: waived ? `step ${step.id} waived by human` : `step ${step.id}`,
      })
      repoChecks.push({
        label: '测试与变更证据',
        state:
          Number(evidence.testsFailed ?? 0) === 0 &&
          (Number(evidence.testsPassed ?? 0) > 0 || Boolean(run?.handoff_artifact_id))
            ? 'passed'
            : 'failed',
        detail: `tests ${Number(evidence.testsPassed ?? 0)} passed / ${Number(evidence.testsFailed ?? 0)} failed · files ${Number(evidence.filesTouched ?? 0)}`,
      })
    }
    const allChecks: MissionVerification['checks'] = []
    const existingRepo = this.listVerifications(missionId).filter(
      (item) => item.planId === plan.id && item.scope === 'repo',
    )
    for (const [projectCode, checks] of checksByRepo) {
      const reported = existingRepo.find(
        (item) => item.subject.toUpperCase() === projectCode.toUpperCase(),
      )
      const passed = reported
        ? reported.state === 'passed'
        : checks.every((check) => check.state === 'passed')
      if (!reported) {
        this.insertVerification(
          missionId,
          plan.id,
          'repo',
          projectCode,
          passed ? 'passed' : 'failed',
          checks,
          passed ? '仓库实现与证据通过。' : '仓库仍存在失败的验证项。',
        )
      }
      allChecks.push({
        label: `${projectCode} 仓库验证`,
        state: passed ? 'passed' : reported?.state === 'needs_human' ? 'pending' : 'failed',
        detail: reported?.summary ?? `${checks.filter((check) => check.state === 'passed').length}/${checks.length} checks`,
      })
    }
    for (const item of this.listInterfaces(missionId).filter((edge) => edge.planId === plan.id)) {
      const contractReady = Boolean(item.contractChecksum.trim())
      const passed =
        contractReady && (item.state === 'aligned' || item.state === 'frozen')
      this.insertVerification(
        missionId,
        plan.id,
        'interface',
        `${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'}`,
        passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'needs_human',
        [
          {
            label: '接口状态',
            state: passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'pending',
            detail: `${item.state} · owner ${item.ownerProjectCode} · v${item.version}`,
          },
          {
            label: '契约内容',
            state: contractReady ? 'passed' : 'pending',
            detail: contractReady
              ? `${item.contractChecksum.slice(0, 12)}…`
              : '缺少契约内容',
          },
        ],
        passed
          ? '接口与契约已对齐。'
          : item.state === 'conflict'
            ? '接口契约冲突。'
            : '接口契约仍需对齐。',
      )
      allChecks.push({
        label: `${item.fromProjectCode} ↔ ${item.toProjectCode}`,
        state: passed ? 'passed' : item.state === 'conflict' ? 'failed' : 'pending',
        detail: contractReady ? item.topic : `${item.topic} · contract missing`,
      })
    }
    if (checksByRepo.size > 1) {
      const integrationPassed = allChecks.every((check) => check.state === 'passed')
      this.insertVerification(
        missionId,
        plan.id,
        'integration',
        'multi-repository integration',
        integrationPassed ? 'passed' : 'needs_human',
        allChecks,
        integrationPassed
          ? '所有参与仓库与接口验证通过。'
          : '跨仓库验证仍有未通过项，需人工或返工。',
      )
    }
    const decision = this.kernel.classifyVerification({
      missionId,
      planId: plan.id,
      checks: allChecks,
    })
    const verified = this.listVerifications(missionId).filter((item) => item.planId === plan.id)
    const allPassed = verified.length > 0 && verified.every((item) => item.state === 'passed')
    const now = nowIso()
    if (allPassed && decision.decision === 'passed') {
      this.db
        .prepare(
          "UPDATE missions SET phase = 'completed', status = 'completed', updated_at = ? WHERE id = ?",
        )
        .run(now, missionId)
      this.events.emitTicker({
        code: missionId,
        text: '协作任务已通过协同验证并完成。',
        textEn: 'The collaboration task passed collaborative verification and completed.',
        missionId,
      })
    } else {
      this.db
        .prepare("UPDATE missions SET phase = 'reworking', status = 'blocked', updated_at = ? WHERE id = ?")
        .run(now, missionId)
      this.reopenStepsAfterVerification(missionId, plan.id)
      // The kernel already creates a needs_human escalation with evidence.
    }
    this.events.emit('verification.updated', { missionId, planId: plan.id, allPassed }, { missionId })
    this.runs.refreshMissionStatus(missionId)
  }

insertVerification(
    missionId: string,
    planId: string,
    scope: MissionVerification['scope'],
    subject: string,
    state: MissionVerification['state'],
    checks: MissionVerification['checks'],
    summary: string,
  ): void {
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO mission_verifications(
          id, mission_id, plan_id, scope, subject, state, checks_json, summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(makeId('VER'), missionId, planId, scope, subject, state, JSON.stringify(checks), summary, now, now)
  }

reopenStepsAfterVerification(missionId: string, planId: string): void {
    const failedRepos = new Set(
      this.listVerifications(missionId)
        .filter(
          (item) =>
            item.planId === planId &&
            item.scope === 'repo' &&
            (item.state === 'failed' || item.state === 'needs_human'),
        )
        .map((item) => item.subject.toUpperCase()),
    )
    if (failedRepos.size === 0) return
    const steps = this.listSteps(missionId).filter(
      (step) => step.planId === planId,
    )
    let reopened = 0
    const reopenedIds: string[] = []
    for (const step of steps) {
      if (!failedRepos.has(step.projectCode.toUpperCase())) continue
      if (step.state !== 'done' && step.state !== 'review') continue
      const note = `协同验证未通过：仓库 ${step.projectCode} 的步骤必须返工后才能再次验证。`
      this.sqlUpdateStep(step.id, {
        state: 'review',
        progress: 70,
        acceptance_state: 'rework',
        acceptance_note: note,
        accepted_at: null,
        accepted_by: null,
      })
      this.upsertProgress(
        { ...step, state: 'review' },
        'rework',
        70,
        note,
        step.runId,
      )
      this.events.emit(
        'step.updated',
        {
          missionId,
          stepId: step.id,
          state: 'review',
          progress: 70,
          acceptanceState: 'rework',
        },
        { missionId },
      )
      reopened += 1
      reopenedIds.push(step.id)
    }
    if (reopened === 0) return
    this.invalidateDependentSteps(
      missionId,
      planId,
      reopenedIds,
      '协同验证失败后的返工',
    )
    for (const repo of failedRepos) {
      this.db
        .prepare(
          `DELETE FROM mission_verifications
           WHERE mission_id = ? AND plan_id = ? AND scope = 'repo' AND UPPER(subject) = ?`,
        )
        .run(missionId, planId, repo)
      this.kernel.recordDecision({
        missionId,
        category: 'verification',
        subjectType: 'repo',
        subjectId: repo,
        decision: 'rework',
        confidence: 0.95,
        reason: `协同验证未通过：${repo} 的步骤已退回待验收。`,
        evidence: { planId, repo, reopenedSteps: reopened },
        state: 'recorded',
      })
    }
  }

escalate(input: {
    missionId: string
    threadId: string
    runId?: string
    reason: string
    body: string
    parentId?: string
    relatedMessageIds?: string[]
    suggestedOptions?: string[]
  }): MissionMessage {
    const context = {
      reason: input.reason,
      relatedThreadIds: [input.threadId],
      relatedMessageIds: input.relatedMessageIds ?? [],
      suggestedOptions: input.suggestedOptions ?? [],
    }
    const message = this.createMessage({
      missionId: input.missionId,
      threadId: input.threadId,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: input.threadId,
      type: 'escalation',
      body: clampText(input.body, MAX_MESSAGE_BYTES),
      requiresHuman: true,
      round: 1,
      parentId: input.parentId,
      sourceKey: input.runId ? `${input.runId}:escalation` : undefined,
    })
    this.db
      .prepare("UPDATE mission_messages SET context_json = ? WHERE id = ?")
      .run(JSON.stringify(context), message.id)
    this.db
      .prepare("UPDATE mission_threads SET state = 'escalated', updated_at = ? WHERE id = ?")
      .run(nowIso(), input.threadId)
    if (input.runId) {
      void this.runs.markTurnEscalated(input.runId, input.body)
    }
    this.emitThreadUpdated(input.threadId)
    this.events.emit(
      'collaboration.escalation',
      { ...message, context },
      { missionId: input.missionId, ...(input.runId ? { runId: input.runId } : {}) },
    )
    return message
  }

createMessage(input: {
    missionId: string
    threadId?: string
    authorType: MessageAuthorType
    authorName: string
    toThreadId?: string
    type: MessageType
    topic?: string
    body: string
    requiresHuman: boolean
    round: number
    parentId?: string
    sourceKey?: string
    artifactId?: string
  }): MissionMessage {
    const now = nowIso()
    const state =
      input.type === 'question'
        ? 'pending'
        : input.type === 'escalation'
          ? 'pending'
          : 'resolved'
    const id = makeId('MSG')
    if (input.sourceKey) {
      const existing = this.db
        .prepare('SELECT id FROM mission_messages WHERE source_key = ?')
        .get(input.sourceKey) as { id: string } | undefined
      if (existing) {
        const row = this.db
          .prepare(
            `SELECT m.*, p.code AS to_project_code FROM mission_messages m
             LEFT JOIN mission_threads t ON t.id = m.to_thread_id
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE m.id = ?`,
          )
          .get(existing.id) as unknown as MessageRow
        return mapMessage(row)
      }
    }
    this.db
      .prepare(
        `INSERT INTO mission_messages(
          id, mission_id, thread_id, author_type, author_name, to_thread_id, type, topic,
          body, artifact_id, parent_id, source_key, context_json, state, requires_human,
          round, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.missionId,
        input.threadId ?? null,
        input.authorType,
        input.authorName,
        input.toThreadId ?? null,
        input.type,
        input.topic ?? null,
        input.body,
        input.artifactId ?? null,
        input.parentId ?? null,
        input.sourceKey ?? null,
        null,
        state,
        input.requiresHuman ? 1 : 0,
        input.round,
        now,
        state === 'resolved' ? now : null,
      )
    if (input.parentId && (input.type === 'answer' || input.type === 'decision')) {
      this.db
        .prepare("UPDATE mission_messages SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'pending'")
        .run(now, input.parentId)
      const parent = this.db
        .prepare('SELECT thread_id FROM mission_messages WHERE id = ?')
        .get(input.parentId) as { thread_id: string | null } | undefined
      if (parent?.thread_id) {
        void this.resumeAfterAnswers(parent.thread_id)
      }
    }
    const row = this.db
      .prepare(
        `SELECT m.*, p.code AS to_project_code FROM mission_messages m
         LEFT JOIN mission_threads t ON t.id = m.to_thread_id
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE m.id = ?`,
      )
      .get(id) as unknown as MessageRow
    const message = mapMessage(row)
    this.events.emit(
      'collaboration.message',
      message,
      { missionId: input.missionId },
    )
    return message
  }

async resumeAfterAnswers(threadId: string): Promise<void> {
    const open = Number(
      (
        this.db
          .prepare(
            "SELECT COUNT(*) AS count FROM mission_messages WHERE thread_id = ? AND type = 'question' AND state = 'pending'",
          )
          .get(threadId) as { count: number }
      ).count,
    )
    if (open > 0) return
    const waiting = this.db
      .prepare(
        "SELECT id, state FROM runs WHERE thread_id = ? AND turn_state = 'waiting_reply' ORDER BY turn_index DESC LIMIT 1",
      )
      .get(threadId) as { id: string; state: string } | undefined
    if (waiting) {
      if (waiting.state === 'passed') {
        this.runs.setTurnState(waiting.id, 'completed')
      } else {
        await this.runs.completeRun(waiting.id, 'Answers received; waiting turn closed.')
      }
    }
    this.db
      .prepare(
        `UPDATE mission_threads SET state = CASE WHEN goal_completed = 1 THEN 'completed' ELSE 'idle' END,
         updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), threadId)
    this.emitThreadUpdated(threadId)
    this.runs.refreshMissionStatus(
      (this.db.prepare('SELECT mission_id FROM mission_threads WHERE id = ?').get(threadId) as { mission_id: string }).mission_id,
    )
  }

markStepAccepted(
    stepId: string,
    runId: string | undefined,
    acceptedBy: string,
    note: string,
  ): void {
    const step = this.db
      .prepare(
        `SELECT s.*, p.code AS project_code FROM mission_steps s
         JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
      )
      .get(stepId) as
      | {
          id: string
          mission_id: string
          project_id: string
          project_code: string
          title: string
          run_id: string | null
        }
      | undefined
    if (!step) return
    const now = nowIso()
    const acceptanceNote =
      note.trim() || `步骤结果满足接受条件（${acceptedBy}）。`
    this.sqlUpdateStep(stepId, {
      state: 'done',
      progress: 100,
      ...(runId ? { run_id: runId } : {}),
      acceptance_state: 'accepted',
      acceptance_note: acceptanceNote,
      accepted_at: now,
      accepted_by: acceptedBy,
    })
    const mapped: MissionStep = {
      id: step.id,
      missionId: step.mission_id,
      planId: '',
      projectId: step.project_id,
      projectCode: step.project_code,
      title: step.title,
      description: '',
      state: 'done',
      dependsOn: [],
      acceptance: [],
      acceptanceState: 'accepted',
      acceptanceChecks: [],
      acceptanceNote,
      acceptedAt: now,
      acceptedBy,
      orderIndex: 0,
      progress: 100,
      ...(step.run_id ? { runId: step.run_id } : {}),
      createdAt: now,
      updatedAt: now,
    }
    this.upsertProgress(
      mapped,
      'accepted',
      100,
      `步骤已接受：${step.title}`,
      runId ?? step.run_id ?? undefined,
    )
    this.events.emit(
      'step.updated',
      {
        missionId: step.mission_id,
        stepId,
        state: 'done',
        progress: 100,
        acceptanceState: 'accepted',
      },
      { missionId: step.mission_id },
    )
    void this.advanceSteps(step.mission_id).catch((error) => {
      this.logger.error({ err: error, missionId: step.mission_id }, 'Step advancement failed')
    })
  }

markPlanAligned(missionId: string, planId: string): void {
    const now = nowIso()
    this.db
      .prepare(
        "UPDATE mission_plan_acks SET state = 'accepted', updated_at = ? WHERE plan_id = ? AND state != 'accepted'",
      )
      .run(now, planId)
    this.db
      .prepare("UPDATE mission_plans SET state = 'aligned', updated_at = ? WHERE id = ?")
      .run(now, planId)
    this.db
      .prepare(
        "UPDATE mission_interfaces SET state = 'aligned', updated_at = ? WHERE plan_id = ? AND state = 'proposed'",
      )
      .run(now, planId)
    this.db
      .prepare(
        "UPDATE missions SET plan_id = ?, phase = 'planned', status = 'planned', updated_at = ? WHERE id = ?",
      )
      .run(planId, now, missionId)
    this.events.emit('plan.updated', { missionId, planId, state: 'aligned' }, { missionId })
    this.createMessage({
      missionId,
      threadId: undefined,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: undefined,
      type: 'note',
      topic: `plan-aligned:${planId}`,
      body: '协作计划已完成对齐，可以启动实现。',
      requiresHuman: false,
      round: 0,
      sourceKey: `plan-aligned:${planId}`,
    })
    this.runs.refreshMissionStatus(missionId)
  }
}
