import type {
  DecisionCategory,
  DecisionState,
  MissionDecision,
  RepoAnalysis,
} from './types.js'
import type { RelayDatabase } from './db.js'
import type { EventBus } from './events.js'
import { makeId, nowIso, parseJson } from './util.js'

interface DecisionInput {
  missionId: string
  category: DecisionCategory
  subjectType: string
  subjectId?: string
  decision: string
  confidence: number
  reason: string
  evidence?: unknown
  source?: 'rule' | 'model' | 'human'
  model?: string
  state?: DecisionState
}

interface DecisionRow {
  id: string
  mission_id: string
  category: DecisionCategory
  subject_type: string
  subject_id: string | null
  decision: string
  confidence: number
  reason: string
  evidence_json: string
  source: 'rule' | 'model' | 'human'
  model: string | null
  state: DecisionState
  created_at: string
  resolved_at: string | null
}

function mapDecision(row: DecisionRow): MissionDecision {
  return {
    id: row.id,
    missionId: row.mission_id,
    category: row.category,
    subjectType: row.subject_type,
    ...(row.subject_id ? { subjectId: row.subject_id } : {}),
    decision: row.decision,
    confidence: Number(row.confidence),
    reason: row.reason,
    evidence: parseJson<unknown>(row.evidence_json, {}),
    source: row.source,
    ...(row.model ? { model: row.model } : {}),
    state: row.state,
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  }
}

/**
 * Fast, explainable classification kernel for collaboration spaces.
 *
 * It never launches an engine and never writes a plan. It only turns structured
 * observations into one of a small set of decisions, and records the decision
 * with confidence and evidence so a human can review or override it.
 */
export class CoordinatorKernel {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
  ) {}

  recordDecision(input: DecisionInput): MissionDecision {
    const id = makeId('DEC')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO mission_decisions(
          id, mission_id, category, subject_type, subject_id, decision, confidence,
          reason, evidence_json, source, model, state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.missionId,
        input.category,
        input.subjectType,
        input.subjectId ?? null,
        input.decision,
        Math.max(0, Math.min(1, input.confidence)),
        input.reason,
        JSON.stringify(input.evidence ?? {}),
        input.source ?? 'rule',
        input.model ?? null,
        input.state ?? 'recorded',
        now,
      )
    const state = input.state ?? 'recorded'
    if (state === 'needs_human') {
      // Surface System 1 decisions that need a human in the same inbox as
      // collaboration escalations, so the operator is not required to watch
      // every task cockpit.
      const messageId = makeId('MSG')
      const context = JSON.stringify({
        reason: input.category,
        decisionId: id,
        relatedThreadIds: [],
        suggestedOptions: [],
      })
      this.db
        .prepare(
          `INSERT INTO mission_messages(
            id, mission_id, thread_id, author_type, author_name, to_thread_id, type,
            topic, body, artifact_id, parent_id, source_key, context_json, state,
            requires_human, round, created_at, resolved_at
          ) VALUES (?, ?, NULL, 'system', 'RELAY', NULL, 'escalation', ?, ?, NULL, NULL, ?, ?, 'pending', 1, 1, ?, NULL)`,
        )
        .run(
          messageId,
          input.missionId,
          input.category,
          input.reason,
          `decision:${id}:escalation`,
          context,
          now,
        )
      this.events.emit(
        'collaboration.escalation',
        {
          id: messageId,
          missionId: input.missionId,
          decisionId: id,
          type: 'escalation',
          body: input.reason,
        },
        { missionId: input.missionId },
      )
    }
    this.events.emit(
      'decision.updated',
      {
        missionId: input.missionId,
        decisionId: id,
        category: input.category,
        decision: input.decision,
        state,
      },
      { missionId: input.missionId },
    )
    return this.getDecision(id)
  }

  classifyRepoRouting(input: {
    missionId: string
    repositories: Array<{ code: string; name: string }>
    task: string
    brief: string
  }): MissionDecision {
    // Safe System 1 default: every repository in the space is asked to analyze
    // the task and self-declare involvement. Narrowing this set by keyword is
    // an optimisation, not a correctness requirement.
    const candidates = input.repositories.map((repo) => ({
      projectCode: repo.code,
      focus: input.brief || input.task,
    }))
    return this.recordDecision({
      missionId: input.missionId,
      category: 'repo_routing',
      subjectType: 'analysis_round',
      decision: 'analyze_all',
      confidence: 0.92,
      reason:
        '协作空间内的全部仓库都收到只读分析请求；各仓库自行判断是否参与及需要与谁对接。',
      evidence: { candidates },
    })
  }

  classifyPlanAlignment(input: {
    missionId: string
    planId: string
    reports: RepoAnalysis[]
    interfaces: Array<{ from: string; to: string; topic: string }>
  }): MissionDecision {
    const conflicts: string[] = []
    const byCode = new Map(
      input.reports.map((report) => [report.projectCode.toUpperCase(), report]),
    )
    for (const report of input.reports) {
      for (const item of report.interfaces) {
        const target = byCode.get(item.projectCode.toUpperCase())
        if (target && !target.involved) {
          conflicts.push(`${report.projectCode} 需要 ${item.projectCode} 对接，但后者判定不参与`)
        }
      }
    }
    const decision = conflicts.length ? 'needs_human' : 'aligned'
    return this.recordDecision({
      missionId: input.missionId,
      category: 'plan_alignment',
      subjectType: 'plan',
      subjectId: input.planId,
      decision,
      confidence: conflicts.length ? 0.98 : 0.86,
      reason: conflicts.length
        ? conflicts.join('；')
        : `计划包含 ${input.interfaces.length} 条接口与 ${input.reports.filter((item) => item.involved).length} 个参与仓库。`,
      evidence: { conflicts, interfaces: input.interfaces },
      state: conflicts.length ? 'needs_human' : 'recorded',
    })
  }

  classifyEvidence(input: {
    missionId: string
    runId: string
    stepId?: string
    testsPassed: number
    testsFailed: number
    filesTouched: number
    hasHandoff: boolean
  }): MissionDecision {
    let decision = 'needs_human'
    let confidence = 0.55
    let reason = '没有足够的测试或变更证据。'
    if (input.testsFailed > 0) {
      decision = 'rework'
      confidence = 0.96
      reason = `测试失败 ${input.testsFailed} 项，需要返工。`
    } else if (input.testsPassed > 0 || input.hasHandoff) {
      decision = 'accept'
      confidence = 0.9
      reason =
        input.testsPassed > 0
          ? `测试通过 ${input.testsPassed} 项，允许进入下一步。`
          : '存在可用的 handoff，允许进入下一步。'
    } else if (input.filesTouched > 0) {
      decision = 'needs_human'
      confidence = 0.6
      reason = `检测到 ${input.filesTouched} 个文件变更，但没有通过的测试或 handoff。`
    }
    return this.recordDecision({
      missionId: input.missionId,
      category: 'verification',
      subjectType: 'step',
      ...(input.stepId ? { subjectId: input.stepId } : {}),
      decision,
      confidence,
      reason,
      evidence: {
        runId: input.runId,
        testsPassed: input.testsPassed,
        testsFailed: input.testsFailed,
        filesTouched: input.filesTouched,
        hasHandoff: input.hasHandoff,
      },
      state: decision === 'needs_human' ? 'needs_human' : 'recorded',
    })
  }

  classifyProgress(input: {
    missionId: string
    stepId: string
    stepTitle: string
    state: string
    blocker?: string
  }): MissionDecision {
    const blocked = ['failed', 'blocked', 'canceled'].includes(input.state)
    return this.recordDecision({
      missionId: input.missionId,
      category: 'progress_drift',
      subjectType: 'step',
      subjectId: input.stepId,
      decision: blocked ? 'needs_human' : 'on_track',
      confidence: blocked ? 0.95 : 0.82,
      reason: blocked
        ? `步骤「${input.stepTitle}」进入 ${input.state}${input.blocker ? `：${input.blocker}` : ''}`
        : `步骤「${input.stepTitle}」按计划推进。`,
      evidence: { state: input.state, blocker: input.blocker ?? null },
      state: blocked ? 'needs_human' : 'recorded',
    })
  }

  classifyVerification(input: {
    missionId: string
    planId: string
    checks: Array<{ label: string; state: string; detail: string }>
  }): MissionDecision {
    const failed = input.checks.filter((check) => check.state === 'failed')
    const pending = input.checks.filter((check) => check.state !== 'passed')
    const decision = failed.length ? 'failed' : pending.length ? 'needs_human' : 'passed'
    return this.recordDecision({
      missionId: input.missionId,
      category: 'verification',
      subjectType: 'plan',
      subjectId: input.planId,
      decision,
      confidence: decision === 'passed' ? 0.94 : decision === 'failed' ? 0.97 : 0.6,
      reason:
        decision === 'passed'
          ? `协同验证 ${input.checks.length} 项全部通过。`
          : decision === 'failed'
            ? `协同验证失败 ${failed.length} 项：${failed.map((item) => item.label).join('、')}`
            : `协同验证仍有 ${pending.length} 项待处理。`,
      evidence: { checks: input.checks },
      state: decision === 'passed' ? 'resolved' : 'needs_human',
    })
  }

  listDecisions(missionId: string, limit = 100): MissionDecision[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM mission_decisions WHERE mission_id = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(missionId, Math.max(1, Math.min(limit, 500))) as unknown as DecisionRow[]
    return rows.map(mapDecision)
  }

  getDecision(decisionId: string): MissionDecision {
    const row = this.db
      .prepare('SELECT * FROM mission_decisions WHERE id = ?')
      .get(decisionId) as unknown as DecisionRow | undefined
    if (!row) throw new Error(`Decision ${decisionId} was not found.`)
    return mapDecision(row)
  }
}
