import { CollaborationDomain, type CollaborationContext } from './domain.js'
import type { MissionPlanService } from './plans.js'
import type { Harness, MissionThread, MissionEdge, RelationType, MissionRelation, AnalysisRelation, EdgeState } from '../types.js'
import { ApiError } from '../errors.js'
import { assertAssignmentEditable } from '../assignment-gates.js'
import { parseJson, nowIso, makeId } from '../util.js'
import type { ArtifactView } from '../artifact-service.js'
import { EdgeRow, RelationRow, canonicalPair, mapEdge, mapRelation } from './shared.js'

/**
 * Threads, scheduling edges and repository relations: edges gate dependent
 * turns, relations describe structure, and freezing an edge emits the handoff.
 */
export class MissionThreadService extends CollaborationDomain {
  constructor(ctx: CollaborationContext, private readonly plans: MissionPlanService) {
    super(ctx)
  }

updateThread(
    missionId: string,
    threadId: string,
    patch: {
      role?: string
      harness?: Harness
      initialTask?: string
      currentGoal?: string
      agentId?: string | null
    },
  ): MissionThread {
    const thread = this.requireThreadInMission(missionId, threadId)
    const changingAgent = patch.agentId !== undefined && patch.agentId !== (thread.agentId ?? null)
    if (changingAgent && this.db.prepare(`SELECT 1 FROM runs run
      WHERE run.mission_id = ? AND run.thread_id = ? AND run.turn_kind IN ('work','verify')
        AND (EXISTS (SELECT 1 FROM assignment_missions WHERE mission_id = run.mission_id)
          OR EXISTS (SELECT 1 FROM coordinator_sessions WHERE mission_id = run.mission_id))
        AND run.state NOT IN ('passed','completed','failed','canceled') LIMIT 1`).get(missionId, threadId)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '请先结束或取消当前任务的执行或验证回合，再切换智能体。',
        'Finish or cancel the current work or verification turn before changing agents.',
        { threadId },
      )
    }
    const agent = patch.agentId ? this.requireAgent(patch.agentId) : undefined
    const nextRole = patch.role ?? agent?.name ?? thread.role
    if (changingAgent || nextRole !== thread.role || (patch.initialTask ?? thread.initialTask) !== thread.initialTask ||
        (patch.currentGoal ?? thread.currentGoal) !== thread.currentGoal) {
      assertAssignmentEditable(this.db, missionId)
    }
    const nextHarness = patch.harness ?? (agent ? (agent.harness as Harness) : thread.harness)
    if (nextHarness !== thread.harness) {
      if (this.hasUnfinishedTurn(thread.id)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '线程仍有未结束回合，不能切换执行引擎。',
          'The thread still has an unfinished turn; harness cannot change.',
          { threadId },
        )
      }
      const project = this.db
        .prepare('SELECT allowed_harnesses_json FROM projects WHERE id = ?')
        .get(thread.projectId) as { allowed_harnesses_json: string } | undefined
      const allowed = parseJson<Harness[]>(project?.allowed_harnesses_json, [])
      if (!allowed.includes(nextHarness)) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `仓库未允许使用 ${nextHarness}。`,
          `${nextHarness} is not allowed for this repository.`,
          { threadId, harness: nextHarness, allowed },
        )
      }
    }
    this.db
      .prepare(
        `UPDATE mission_threads SET role = ?, harness = ?, initial_task = ?,
         current_goal = ?, agent_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        nextRole,
        nextHarness,
        patch.initialTask ?? thread.initialTask,
        patch.currentGoal ?? thread.currentGoal,
        patch.agentId === undefined ? thread.agentId ?? null : patch.agentId,
        nowIso(),
        thread.id,
      )
    this.emitThreadUpdated(thread.id)
    return this.getThread(thread.id)
  }

completeThread(missionId: string, threadId: string): MissionThread {
    const thread = this.requireThreadInMission(missionId, threadId)
    if (this.hasUnfinishedTurn(thread.id)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '线程仍有未结束回合，不能标记完成。',
        'The thread still has an unfinished turn and cannot be completed.',
        { threadId },
      )
    }
    this.db
      .prepare(
        `UPDATE mission_threads SET state = 'completed', goal_completed = 1, updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), thread.id)
    this.db
      .prepare(
        `UPDATE mission_edges SET state = 'completed', updated_at = ?
         WHERE mission_id = ? AND to_thread_id = ? AND state IN ('frozen','active','waiting')`,
      )
      .run(nowIso(), missionId, thread.id)
    this.emitThreadUpdated(thread.id)
    this.advanceDependents(missionId)
    this.runs.refreshMissionStatus(missionId)
    this.syncMissionDependencies(missionId)
    return this.getThread(thread.id)
  }

reopenThread(missionId: string, threadId: string): MissionThread {
    const thread = this.requireThreadInMission(missionId, threadId)
    this.db
      .prepare(
        `UPDATE mission_threads SET state = 'idle', goal_completed = 0, updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), thread.id)
    this.emitThreadUpdated(thread.id)
    this.runs.refreshMissionStatus(missionId)
    return this.getThread(thread.id)
  }

createEdge(
    missionId: string,
    fromThreadId: string,
    toThreadId: string,
    gate: 'upstream_passed' | 'interface' = 'upstream_passed',
  ): MissionEdge {
    if (fromThreadId === toThreadId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '依赖边不能指向自身。',
        'An edge cannot point to the same thread.',
        { fromThreadId, toThreadId },
      )
    }
    const from = this.requireThreadInMission(missionId, fromThreadId)
    const to = this.requireThreadInMission(missionId, toThreadId)
    const existing = this.db
      .prepare(
        'SELECT id FROM mission_edges WHERE mission_id = ? AND from_thread_id = ? AND to_thread_id = ?',
      )
      .get(missionId, from.id, to.id) as { id: string } | undefined
    if (!existing) {
      if (gate === 'upstream_passed') assertAssignmentEditable(this.db, missionId)
      this.db
        .prepare(
          `INSERT INTO mission_edges(
            id, mission_id, from_thread_id, to_thread_id, gate, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          makeId('EDG'),
          missionId,
          from.id,
          to.id,
          gate,
          gate === 'interface' ? 'active' : 'waiting',
          nowIso(),
          nowIso(),
        )
    }
    const edge = this.listEdges(missionId).find(
      (item) => item.fromThreadId === from.id && item.toThreadId === to.id,
    )!
    if (gate === 'upstream_passed') {
      const upstreamHandoff = this.latestHandoffForThread(from.id)
      if (upstreamHandoff) {
        this.freezeEdge(edge.id, upstreamHandoff.id)
        this.createSystemHandoffMessage(missionId, edge.id, from, to, upstreamHandoff)
      }
      this.advanceDependents(missionId)
    }
    this.emitEdgeUpdated(edge.id)
    this.syncMissionDependencies(missionId)
    return this.listEdges(missionId).find((item) => item.id === edge.id)!
  }

deleteEdge(missionId: string, edgeId: string): void {
    const edge = this.listEdges(missionId).find((item) => item.id === edgeId)
    if (!edge) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '依赖边不存在。', 'Edge was not found.', {
        edgeId,
      })
    }
    if (edge.gate === 'upstream_passed') assertAssignmentEditable(this.db, missionId)
    const downstream = this.db
      .prepare(
        `SELECT id FROM runs WHERE thread_id = ? AND turn_state IN ('queued','running','review','waiting_reply','escalated') LIMIT 1`,
      )
      .get(edge.toThreadId) as { id: string } | undefined
    if (downstream) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '下游线程已有进行中的回合，不能删除依赖边。',
        'The downstream thread has an active turn; the edge cannot be deleted.',
        { edgeId, runId: downstream.id },
      )
    }
    this.db.prepare('DELETE FROM mission_edges WHERE id = ?').run(edgeId)
    this.events.emit(
      'edge.updated',
      { edgeId, missionId, removed: true },
      { missionId },
    )
    this.syncMissionDependencies(missionId)
    this.advanceDependents(missionId)
  }

createRelation(
    missionId: string,
    input: {
      fromProjectCode: string
      toProjectCode: string
      type: RelationType
      topic?: string
      detail?: string
      confidence?: number
      source?: MissionRelation['source']
    },
  ): MissionRelation {
    const threads = this.ensureThreadsForMission(missionId)
    const codes = new Set(threads.map((thread) => thread.projectCode.toUpperCase()))
    const from = input.fromProjectCode.trim().toUpperCase()
    const to = input.toProjectCode.trim().toUpperCase()
    if (!codes.has(from) || !codes.has(to)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '关系边必须指向当前任务内的仓库。',
        'A relation must connect repositories in this task.',
        { fromProjectCode: input.fromProjectCode, toProjectCode: input.toProjectCode },
      )
    }
    if (from === to) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '关系边不能指向自身。',
        'A relation cannot point to itself.',
        { fromProjectCode: from, toProjectCode: to },
      )
    }
    const [canonicalFrom, canonicalTo] =
      input.type === 'interface' ? canonicalPair(from, to) : [from, to]
    this.upsertRelations(missionId, [
      {
        fromProjectCode: canonicalFrom,
        toProjectCode: canonicalTo,
        type: input.type,
        topic: (input.topic ?? '').trim(),
        detail: (input.detail ?? '').trim(),
        confidence: Math.max(0, Math.min(1, input.confidence ?? 1)),
      },
    ], input.source ?? 'human')
    this.events.emit('relation.updated', { missionId }, { missionId })
    const relation = this.listRelations(missionId).find(
      (item) =>
        item.fromProjectCode === canonicalFrom &&
        item.toProjectCode === canonicalTo &&
        item.type === input.type &&
        item.topic === (input.topic ?? '').trim(),
    )
    if (!relation) {
      throw new ApiError(
        500,
        'RELATION_PERSIST_FAILED',
        '关系边写入失败。',
        'The relation could not be persisted.',
      )
    }
    return relation
  }

deleteRelation(missionId: string, relationId: string): void {
    const existing = this.db
      .prepare('SELECT id FROM mission_relations WHERE id = ? AND mission_id = ?')
      .get(relationId, missionId) as { id: string } | undefined
    if (!existing) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '关系边不存在。', 'Relation was not found.', {
        relationId,
      })
    }
    this.db.prepare('DELETE FROM mission_relations WHERE id = ?').run(relationId)
    this.events.emit('relation.updated', { missionId, relationId, removed: true }, { missionId })
  }

listEdges(missionId: string): MissionEdge[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, pf.code AS from_project_code, pt.code AS to_project_code,
                COALESCE(a.title, a.name) AS handoff_title, a.checksum_sha256 AS handoff_checksum
         FROM mission_edges e
         JOIN mission_threads tf ON tf.id = e.from_thread_id
         JOIN projects pf ON pf.id = tf.project_id
         JOIN mission_threads tt ON tt.id = e.to_thread_id
         JOIN projects pt ON pt.id = tt.project_id
         LEFT JOIN artifacts a ON a.id = e.handoff_artifact_id
         WHERE e.mission_id = ? ORDER BY e.created_at ASC`,
      )
      .all(missionId) as unknown as EdgeRow[]
    return rows.map(mapEdge)
  }

listRelations(missionId: string): MissionRelation[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM mission_relations WHERE mission_id = ? ORDER BY created_at ASC',
      )
      .all(missionId) as unknown as RelationRow[]
    return rows.map(mapRelation)
  }

syncMissionDependencies(missionId: string): void {
    const edges = this.listEdges(missionId).filter(
      (edge) => edge.gate === 'upstream_passed',
    )
    const dependencies = edges.map((edge) => {
      const downstreamActive = Boolean(
        (
          this.db
            .prepare(
              "SELECT 1 AS active FROM runs WHERE thread_id = ? AND state IN ('queued','running','paused','waiting','blocked') LIMIT 1",
            )
            .get(edge.toThreadId) as { active: number } | undefined
        )?.active,
      )
      const upstreamActive = Boolean(
        (
          this.db
            .prepare(
              "SELECT 1 AS active FROM runs WHERE thread_id = ? AND state = 'running' LIMIT 1",
            )
            .get(edge.fromThreadId) as { active: number } | undefined
        )?.active,
      )
      const state: 'frozen' | 'active' | 'waiting' | 'blocked' | 'completed' =
        edge.state === 'completed'
          ? 'completed'
          : edge.state === 'frozen'
            ? downstreamActive
              ? 'active'
              : 'frozen'
            : edge.state === 'active'
              ? 'active'
              : edge.state === 'blocked'
                ? 'blocked'
                : upstreamActive
                  ? 'active'
                  : 'waiting'
      const detail = edge.handoffChecksum
        ? `handoff ${edge.handoffChecksum.slice(0, 12)}…`
        : ''
      return {
        id: edge.id,
        label: `${edge.fromProjectCode} → ${edge.toProjectCode}`,
        labelEn: `${edge.fromProjectCode} → ${edge.toProjectCode}`,
        from: edge.fromProjectCode,
        to: edge.toProjectCode,
        state,
        detail,
        detailEn: detail,
      }
    })
    this.db
      .prepare('UPDATE missions SET dependencies_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(dependencies), nowIso(), missionId)
  }

upsertRelations(
    missionId: string,
    relations: AnalysisRelation[],
    source: MissionRelation['source'],
  ): void {
    if (relations.length === 0) return
    const now = nowIso()
    const statement = this.db.prepare(
      `INSERT INTO mission_relations(
        id, mission_id, from_project_code, to_project_code, relation_type,
        topic, detail, source, confidence, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)
      ON CONFLICT(mission_id, from_project_code, to_project_code, relation_type, topic)
      DO UPDATE SET
        detail = excluded.detail,
        source = CASE
          WHEN mission_relations.source = 'human' AND excluded.source != 'human'
            THEN mission_relations.source
          ELSE excluded.source
        END,
        confidence = CASE
          WHEN mission_relations.source = 'human' AND excluded.source != 'human'
            THEN mission_relations.confidence
          ELSE excluded.confidence
        END,
        updated_at = excluded.updated_at
      WHERE mission_relations.source != 'human' OR excluded.source = 'human'`,
    )
    this.db.transaction(() => {
      for (const relation of relations) {
        const from = relation.fromProjectCode.trim().toUpperCase()
        const to = relation.toProjectCode.trim().toUpperCase()
        if (!from || !to || from === to) continue
        statement.run(
          makeId('REL'),
          missionId,
          from,
          to,
          relation.type,
          (relation.topic ?? '').trim(),
          (relation.detail ?? '').trim(),
          source,
          Math.max(0, Math.min(1, relation.confidence ?? 0.5)),
          now,
          now,
        )
      }
    })
  }

advanceDependents(missionId: string): void {
    const pending = this.db
      .prepare(
        `SELECT runs.id, runs.thread_id FROM runs JOIN mission_threads t ON t.id = runs.thread_id
         WHERE runs.mission_id = ? AND runs.turn_state = 'pending_dependency'`,
      )
      .all(missionId) as Array<{ id: string; thread_id: string }>
    for (const row of pending) {
      const inbound = this.db
        .prepare(
          "SELECT state FROM mission_edges WHERE to_thread_id = ? AND gate = 'upstream_passed'",
        )
        .all(row.thread_id) as Array<{ state: EdgeState }>
      if (inbound.every((edge) => edge.state === 'frozen' || edge.state === 'completed')) {
        this.runs.resumeDependentTurn(row.id)
        this.db
          .prepare("UPDATE mission_threads SET state = 'active', updated_at = ? WHERE id = ?")
          .run(nowIso(), row.thread_id)
        this.emitThreadUpdated(row.thread_id)
      }
    }
  }

latestHandoffForThread(threadId: string): ArtifactView | undefined {
    const row = this.db
      .prepare(
        `SELECT handoff_artifact_id FROM runs WHERE thread_id = ? AND handoff_artifact_id IS NOT NULL
         ORDER BY turn_index DESC LIMIT 1`,
      )
      .get(threadId) as { handoff_artifact_id: string } | undefined
    return row?.handoff_artifact_id ? this.artifacts.get(row.handoff_artifact_id) : undefined
  }

freezeEdge(edgeId: string, artifactId: string): void {
    this.db
      .prepare(
        `UPDATE mission_edges SET state = 'frozen', handoff_artifact_id = ?, frozen_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(artifactId, nowIso(), nowIso(), edgeId)
    this.events.emit('edge.updated', { edgeId, state: 'frozen', artifactId })
    const edge = this.db
      .prepare('SELECT mission_id FROM mission_edges WHERE id = ?')
      .get(edgeId) as { mission_id: string } | undefined
    if (edge) this.syncMissionDependencies(edge.mission_id)
  }

createSystemHandoffMessage(
    missionId: string,
    edgeId: string,
    from: MissionThread,
    to: MissionThread,
    artifact: ArtifactView,
  ): void {
    this.plans.createMessage({
      missionId,
      threadId: from.id,
      authorType: 'system',
      authorName: 'RELAY',
      toThreadId: to.id,
      type: 'handoff',
      topic: '交接已就绪',
      body: `${from.projectCode} 已交付给 ${to.projectCode}：${artifact.summary || artifact.name}`,
      context: { origin: 'handoff', edgeId, runId: artifact.runId },
      artifactId: artifact.id,
      requiresHuman: false,
      round: 0,
      sourceKey: `edge:${edgeId}:handoff:${artifact.id}`,
    })
  }

emitEdgeUpdated(edgeId: string): void {
    this.events.emit('edge.updated', { edgeId })
  }
}
