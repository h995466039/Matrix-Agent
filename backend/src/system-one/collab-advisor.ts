import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import type { StudioEventRecord, StudioEventStore } from '../studio/events.js'
import type { AgentProfile, Assignment, Candidate, CollabAssistance } from '../types/collab-assistance.js'
import { makeId, nowIso, parseJson } from '../util.js'
import type { Batch, BatchResult } from './adapter.js'
import { collabAlerts, collabCandidates, collabProfiles } from './collab-signals.js'
import { resolveBinding } from './config.js'
import { choice, sanitize } from './policy.js'
import type { SystemOneService } from './service.js'
import { digest } from './store.js'
import { assessQuality, qualityBatch } from './task-quality.js'

type Stage = 'match' | 'review'

interface Task {
  id: string
  title: string
  description: string
  labels_json: string
  version: number
  state: string
  assignee_session_id: string | null
  dispatchId: string | null
  dispatchState: string | null
  resultSince: string | null
  fence: number | null
  messageId: string | null
  report: string | null
}

interface Run {
  id: string
  space_id: string
  spaceVersion: number | null
  goal: string
  state: string
  policy_json: string
}

interface Snapshot {
  task: Task
  fingerprint: string
  candidates: Candidate[]
}

interface Saved {
  id: string
  task_id: string
  stage: Stage
  status: Assignment['status']
  fingerprint: string
  result_json: string
}

function matchBatch(goal: string, task: Task, candidates: Candidate[], token: string): Batch {
  // All candidates are available. Reserve the option budget for attributes
  // that distinguish workers, instead of repeating common session metadata.
  const options: Record<string, string> = {}
  const engines = new Set(candidates.map((worker) => worker.model || worker.agentId))
  for (const [index, worker] of candidates.entries()) {
    const specificSkills = worker.skills.filter((skill) => candidates.some((other) => !other.skills.includes(skill)))
    const description = [
      worker.projectCode, worker.title, worker.role === 'coordinator' && '协调员',
      engines.size > 1 && (worker.model || worker.agentId), ...specificSkills.slice(0, 4),
      (worker.settled || worker.failed) && `已结算 ${worker.settled} 次，失败 ${worker.failed} 次`,
    ].filter(Boolean).join(' · ')
    options['a' + index] = sanitize(description, token, 120)
  }
  options.unknown = '无法判断'
  const labels = parseJson<string[]>(task.labels_json, [])
  return {
    state: {
      task: sanitize(task.title, token, 240),
      description: sanitize(task.description || goal, token, 520),
      labels: labels.slice(0, 8).map((label) => sanitize(label, token, 32)),
    },
    questions: {
      assignee: {
        kind: 'choice', prompt: '根据任务要求、技能、所属项目、工作量和历史结果，哪位候选人最适合执行？', options,
      },
    },
  }
}

function matchResult(candidates: Candidate[], result: BatchResult | null) {
  const answer = result?.answers.assignee
  const ids = candidates.map((_, index) => 'a' + index)
  const selected = choice(answer, [...ids, 'unknown'])
  if (selected && answer?.kind === 'choice') {
    const candidate = candidates[ids.indexOf(selected)]
    return { sessionId: candidate?.sessionId ?? null, probability: candidate ? answer.probabilities[selected] : null }
  }
  // A rules-only ranking is useful when the provider is offline or undecided.
  return { sessionId: candidates[0]?.sessionId ?? null, probability: null }
}

function reviewInput(task: Task) {
  const body = task.report ?? ''
  const timedOut = task.dispatchId && body.startsWith(`Dispatch ${task.dispatchId} settled (timeout).`)
  if (task.dispatchState === 'failed' || timedOut) return { fact: 'conflict' as const, report: '' }
  const summary = task.dispatchId ? body.split('\nResult:\n').slice(1).join('\nResult:\n').trim() : body.trim()
  if (!summary || summary.startsWith(`Task ${task.id} (`) || summary.startsWith(`Dispatch ${task.dispatchId} settled (`)) {
    return { fact: 'missing' as const, report: '' }
  }
  return { fact: undefined, report: summary }
}

/** The task board reads snapshots. Only committed work events or explicit operator
 * requests can start an inference, including when the board is closed. */
export class CollabAdvisor {
  private readonly unsubscribe: () => void
  private closed = false

  constructor(
    private db: RelayDatabase,
    private events: StudioEventStore,
    private service: SystemOneService,
    private token: string,
  ) {
    db.exec("UPDATE studio_system_one_collab SET status='unknown' WHERE status='pending'")
    this.unsubscribe = events.subscribe((event) => {
      const sessionChanged = event.type === 'studio.agent.session' && typeof event.payload.state === 'string'
      if (!sessionChanged && (!event.runId || !event.type.startsWith('studio.collab.'))) return
      queueMicrotask(() => {
        if (this.closed) return
        try {
          if (sessionChanged && event.sessionId) {
            const rooms = this.db.prepare(`SELECT run_id FROM studio_collab_participants
              WHERE session_id = ? AND left_at IS NULL AND role != 'observer'`).all(event.sessionId)
            for (const room of rooms) this.onEvent({ ...event, runId: String(room.run_id) })
          } else this.onEvent(event)
        } catch {
          // A room can be removed between commit and notification. Its operations
          // must not depend on the optional advisor.
        }
      })
    })
  }

  close() {
    this.closed = true
    this.unsubscribe()
  }

  private scope(runId: string) {
    const run = this.db.prepare(`SELECT r.id, r.state, r.goal, r.space_id, r.policy_json, s.version AS spaceVersion
      FROM studio_collab_runs r LEFT JOIN studio_spaces s ON s.id = r.space_id AND s.archived_at IS NULL
      WHERE r.id = ?`).get(runId) as unknown as Run | undefined
    if (!run) throw notFound('CollabRun', runId)
    const settings = this.service.store.settings()
    const binding = resolveBinding(settings, 'studio:' + run.space_id)
    const profile = run.spaceVersion === null ? null : binding.profile
    const mode = profile ? binding.mode : 'off'
    return { run, mode, profile, version: settings.version }
  }

  private snapshot(runId: string, taskId: string, stage: Stage, profiles?: AgentProfile[], scope = this.scope(runId)): Snapshot | null {
    const { run, profile, version } = scope
    if (!profile || run.state === 'canceled') return null
    // Bind evidence to the latest attempt, even if a previous attempt had a
    // successful result. An open task may also be completed without a dispatch.
    const task = this.db.prepare(`SELECT t.id, t.title, t.description, t.labels_json, t.state, t.version, t.assignee_session_id,
        d.id AS dispatchId, d.state AS dispatchState, d.fence_epoch AS fence, t.result_since AS resultSince,
        m.id AS messageId, m.body AS report
      FROM studio_collab_tasks t
      LEFT JOIN studio_collab_dispatches d ON d.id = (
        SELECT id FROM studio_collab_dispatches WHERE run_id = t.run_id AND task_id = t.id
          AND (t.result_since IS NULL OR created_at >= t.result_since) ORDER BY created_at DESC, rowid DESC LIMIT 1
      )
      LEFT JOIN studio_collab_messages m ON m.run_id = t.run_id AND m.task_id = t.id AND m.kind = 'result'
        AND m.id = CASE WHEN d.id IS NOT NULL THEN d.result_message_id ELSE (
          SELECT msg.id FROM studio_collab_messages msg
          WHERE msg.run_id = t.run_id AND msg.task_id = t.id AND msg.kind='result' AND msg.from_kind != 'system'
            AND (t.result_since IS NULL OR msg.created_at >= t.result_since)
            AND (msg.from_kind = 'operator' OR msg.from_session_id = t.assignee_session_id OR
              (t.assignee_session_id IS NULL AND EXISTS (
                SELECT 1 FROM studio_collab_participants p WHERE p.run_id = t.run_id AND p.session_id = msg.from_session_id
                  AND p.role != 'observer' AND msg.created_at >= p.joined_at AND (p.left_at IS NULL OR msg.created_at <= p.left_at)
              ))) ORDER BY msg.created_at DESC, msg.rowid DESC LIMIT 1
        ) END
      WHERE t.run_id = ? AND t.id = ?`).get(runId, taskId) as unknown as Task | undefined
    if (!task || task.state === 'canceled') return null
    let candidates: Candidate[] = []
    if (stage === 'match') {
      if (!['open', 'active'].includes(run.state) || !['todo', 'in_progress', 'blocked'].includes(task.state)) return null
      candidates = collabCandidates(this.db, runId, taskId, profiles).slice(0, 8)
      if (!candidates.length) return null
    } else {
      if (task.dispatchState && !['settled', 'failed'].includes(task.dispatchState)) return null
      if (!task.messageId && !task.dispatchId && !['done', 'review'].includes(task.state)) return null
    }
    const fingerprint = digest([version, run.space_id, run.spaceVersion, run.goal, task.id, task.title, task.description,
      task.labels_json, task.assignee_session_id, task.dispatchId, task.dispatchState, task.fence,
      stage === 'match' ? [task.version, run.policy_json, candidates] : [task.resultSince, task.messageId, task.report]])
    return { fingerprint, task, candidates }
  }

  preview(runId: string): CollabAssistance {
    const scope = this.scope(runId)
    const { mode, profile } = scope
    const view: CollabAssistance = {
      runId, mode, profile: profile?.name ?? null, agents: [], alerts: [], assignments: [], reviews: [],
    }
    if (mode !== 'assist') return view
    view.agents = collabProfiles(this.db, runId)
    view.alerts = collabAlerts(this.db, runId)
    const rows = this.db.prepare('SELECT * FROM studio_system_one_collab WHERE run_id = ?').all(runId) as unknown as Saved[]
    for (const row of rows) {
      const snapshot = this.snapshot(runId, row.task_id, row.stage, view.agents, scope)
      if (!snapshot || snapshot.fingerprint !== row.fingerprint) continue
      const result = JSON.parse(row.result_json)
      const item = { ...result, status: row.status, taskId: row.task_id, id: row.id }
      if (row.stage === 'match') view.assignments.push({ ...item, candidates: snapshot.candidates })
      else view.reviews.push(item)
    }
    return view
  }

  assertAssignment(runId: string, taskId: string, sessionId: string, recommendationId: string) {
    const row = this.db.prepare(`SELECT fingerprint, result_json FROM studio_system_one_collab
      WHERE id = ? AND run_id = ? AND task_id = ? AND stage = 'match' AND status IN ('completed','fallback')`)
      .get(recommendationId, runId, taskId)
    if (row && this.scope(runId).mode === 'assist' && this.snapshot(runId, taskId, 'match')?.fingerprint === row.fingerprint
      && JSON.parse(String(row.result_json)).sessionId === sessionId) return
    throw new ApiError(409, 'VERSION_CONFLICT', '分工建议已失效，请重新匹配。', 'Assignment changed. Refresh the match.')
  }

  request(runId: string, taskId: string, stage: Stage) {
    const { run, mode } = this.scope(runId)
    if (mode !== 'assist' || !['open', 'active'].includes(run.state) || !this.schedule(runId, taskId, stage, true)) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION',
        stage === 'match' ? '当前任务没有可用的派发候选。' : '当前任务缺少可复核的交付结果。',
        'This task is not available for the requested assessment.')
    }
    return this.preview(runId)
  }

  private onEvent({ type, runId, payload }: StudioEventRecord) {
    if (!runId) return
    const scope = this.scope(runId)
    const { profile, run } = scope
    if (!profile || !['open', 'active'].includes(run.state)) return
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : null
    if (taskId && type === 'studio.collab.task') {
      if (payload.state === 'todo') this.schedule(runId, taskId, 'match')
      if (payload.state === 'review' || payload.state === 'done') this.schedule(runId, taskId, 'review')
    }
    if (taskId && type === 'studio.collab.message' && payload.action === 'created' && payload.kind === 'result') {
      this.schedule(runId, taskId, 'review')
    }
    if (type === 'studio.collab.dispatch' && taskId && ['settled', 'failed'].includes(String(payload.state))) {
      this.schedule(runId, taskId, 'review')
    }
    const availabilityChanged = type === 'studio.agent.session' || type === 'studio.collab.dispatch' ||
      (type === 'studio.collab.run' && payload.action !== 'created') ||
      (type === 'studio.collab.task' && payload.state === 'done')
    if (!availabilityChanged) return

    // New participants and released slots can unblock tasks created before a
    // worker was available. Never automatically propose retrying finished work.
    const waiting = this.db.prepare(`SELECT t.id FROM studio_collab_tasks t WHERE t.run_id = ? AND t.state = 'todo'
      AND t.assignee_session_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM studio_collab_dispatches d WHERE d.run_id=t.run_id AND d.task_id=t.id
          AND (t.result_since IS NULL OR d.created_at >= t.result_since)
      )`).all(runId)
    if (!waiting.length) return
    const profiles = collabProfiles(this.db, runId)
    for (const task of waiting) this.schedule(runId, String(task.id), 'match', false, profiles, scope)
  }

  private schedule(runId: string, taskId: string, stage: Stage, explicit = false, profiles?: AgentProfile[], scope = this.scope(runId)) {
    const { profile, run } = scope
    const snapshot = this.snapshot(runId, taskId, stage, profiles, scope)
    if (!profile || !snapshot) return false
    const { task, fingerprint, candidates } = snapshot
    if (!explicit && stage === 'match' && (task.assignee_session_id || task.dispatchId)) return false
    const id = makeId('SOA')
    const start = Date.now()
    const input = { ...reviewInput(task), task: task.title + '\n' + task.description }
    const initial = {
      model: profile.model, elapsedMs: null, reason: null,
      ...(stage === 'match' ? { sessionId: null, probability: null } : {
        dispatchId: task.dispatchId, messageId: task.messageId, finding: 'unknown', checks: [],
      }),
    }
    const inserted = this.db.prepare(`INSERT INTO studio_system_one_collab
      (id, run_id, task_id, stage, fingerprint, status, result_json, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(task_id, stage) DO UPDATE SET id=excluded.id, fingerprint=excluded.fingerprint,
      status='pending', result_json=excluded.result_json, updated_at=excluded.updated_at
      WHERE fingerprint != excluded.fingerprint OR (? AND status != 'pending')`)
      .run(id, runId, taskId, stage, fingerprint, JSON.stringify(initial), nowIso(), Number(explicit))
    if (!inserted.changes) return true
    const notify = (status: string) => this.events.emit('studio.system_one.decision',
      { id, runId, taskId, stage: 'collab_' + stage, status }, { runId, workspaceId: run.space_id })
    const current = () => {
      if (this.closed || !this.db.prepare("SELECT 1 FROM studio_system_one_collab WHERE id=? AND status='pending'").get(id)) return false
      return this.snapshot(runId, taskId, stage)?.fingerprint === fingerprint
    }
    const finish = (result: BatchResult | null, reason: string | null) => {
      if (reason === 'stale') {
        // Release only this generation of work. A reassessment may already
        // have replaced the same task's record while the call was in flight.
        this.db.prepare("DELETE FROM studio_system_one_collab WHERE id = ? AND status = 'pending'").run(id)
        return
      }
      const selection = stage === 'match' ? matchResult(candidates, result) : null
      if (selection?.sessionId && selection.probability === null) reason ??= 'ambiguous'
      const status = reason ? 'fallback' : 'completed'
      const assessment = {
        ...initial, model: stage === 'review' && input.fact ? null : result?.resolvedModel ?? profile.model,
        reason, elapsedMs: Date.now() - start,
        ...(selection ?? assessQuality(result, input)),
      }
      const updated = this.db.prepare(`UPDATE studio_system_one_collab SET status=?, result_json=?, updated_at=?
        WHERE id=? AND status='pending'`).run(status, JSON.stringify(assessment), nowIso(), id)
      if (updated.changes) notify(status)
    }
    if (stage === 'review' && input.fact) {
      finish(null, null)
      return true
    }
    notify('pending')
    const batch = stage === 'match' ? matchBatch(run.goal, task, candidates, this.token)
      : qualityBatch(input.task, input.report, this.token)
    this.service.assess(profile, batch, current, finish)
    return true
  }
}
