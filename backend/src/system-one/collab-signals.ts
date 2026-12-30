import type { RelayDatabase } from '../db.js'
import { parseDbPolicy, redactCollabSecrets } from '../studio/collab.js'
import type { AgentProfile, Candidate, ExecutionAlert } from '../types/collab-assistance.js'
import { parseJson } from '../util.js'

export const STALL_THRESHOLD_MS = 5 * 60_000
export const REPEATED_FAILURE_THRESHOLD = 2

export function isStalled(lastActivityAt: string, nowMs = Date.now()): boolean {
  return nowMs - Date.parse(lastActivityAt) >= STALL_THRESHOLD_MS
}

// Only the system message written by settleDispatch identifies timeout settlements.
// A worker's free-form summary, or another run's result, cannot establish a timeout.
const resultJoin = `LEFT JOIN studio_collab_messages result
  ON result.id = d.result_message_id AND result.run_id = d.run_id AND result.task_id IS d.task_id
  AND result.from_kind = 'system' AND result.kind = 'result'`
const timeout = `d.state = 'settled' AND instr(COALESCE(result.body, ''), 'Dispatch ' || d.id || ' settled (timeout).') = 1`
const active = `('queued','starting','running')`

function labels(value: string | null) {
  const values = parseJson<unknown>(value, [])
  if (!Array.isArray(values)) return []
  return values.filter((label): label is string => typeof label === 'string' && !!label.trim())
    .map((label) => redactCollabSecrets(label.trim()).slice(0, 64))
}

interface AgentRow {
  session_id: string
  agent_id: string
  title: string
  model: string | null
  role: string
  mode: string
  state: string
  project_code: string | null
  labels_json: string | null
  capabilities_json: string
  available: number
  active: number
}

function agentSkills(row: AgentRow) {
  const caps = parseJson<Record<string, unknown>>(row.capabilities_json, {})
  const skills = new Set(labels(row.labels_json))
  if (row.mode === 'terminal' || caps?.terminal === true) skills.add('终端')
  if (caps?.attachments === true) skills.add('附件')
  if (Array.isArray(caps?.chatModes) && caps.chatModes.includes('structured')) skills.add('结构化对话')
  return Array.from(skills).slice(0, 8)
}

// Session occupancy applies to the session as a whole. Only expose dispatch
// counts, labels and outcomes from the requested run and current membership.
const memberJoins = `FROM studio_collab_participants p
  JOIN studio_collab_runs r ON r.id = p.run_id
  JOIN studio_spaces space ON space.id = r.space_id AND space.archived_at IS NULL
  JOIN studio_agent_sessions s ON s.id = p.session_id AND s.space_id = r.space_id
  LEFT JOIN studio_space_members member ON member.space_id = r.space_id AND member.project_id = s.project_id
  LEFT JOIN projects project ON project.id = member.project_id
  LEFT JOIN studio_workspace_worktrees w ON w.id = s.worktree_id AND w.space_id = r.space_id
    AND w.project_id = project.id AND w.removed_at IS NULL`
const available = `r.state IN ('open','active') AND p.role <> 'observer' AND s.state = 'idle'
  AND (s.project_id IS NULL OR project.id IS NOT NULL)
  AND (s.worktree_id IS NULL OR w.id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM studio_agent_messages pending
    WHERE pending.session_id = s.id AND pending.direction = 'in' AND pending.state = 'queued')
  AND NOT EXISTS (SELECT 1 FROM studio_collab_dispatches d
    WHERE d.worker_session_id = s.id AND d.state IN ${active})`

export function collabProfiles(db: RelayDatabase, runId: string): AgentProfile[] {
  const rows = db.prepare(`
    SELECT p.session_id, p.role, s.agent_id, s.title, s.state, s.mode, s.model, s.capabilities_json,
      project.code AS project_code, w.labels_json, (${available}) AS available,
      (SELECT COUNT(*) FROM studio_collab_dispatches d
        WHERE d.run_id = p.run_id AND d.worker_session_id = s.id AND d.state IN ${active}) AS active
    ${memberJoins}
    WHERE p.run_id = ? AND p.left_at IS NULL
    ORDER BY p.joined_at, p.session_id`).all(runId) as unknown as AgentRow[]
  if (!rows.length) return []
  const profiles = new Map<string, AgentProfile>()
  for (const row of rows) {
    profiles.set(row.session_id, {
      sessionId: row.session_id, agentId: row.agent_id, title: redactCollabSecrets(row.title || row.agent_id),
      role: row.role, state: row.state, model: row.model && redactCollabSecrets(row.model),
      projectCode: row.project_code, skills: agentSkills(row), available: Boolean(row.available),
      activeDispatches: row.active, settled: 0, failed: 0,
    })
  }
  const history = db.prepare(`
    SELECT p.session_id, (d.state = 'failed' OR (${timeout})) AS failed,
      CASE WHEN t.state = 'done' THEN t.labels_json END AS labels
    FROM studio_collab_dispatches d
    JOIN studio_collab_participants p ON p.run_id = d.run_id AND p.session_id = d.worker_session_id
    LEFT JOIN studio_collab_tasks t ON t.id = d.task_id AND t.run_id = d.run_id
    ${resultJoin}
    WHERE d.run_id = ? AND d.state IN ('failed','settled') AND p.left_at IS NULL
      AND COALESCE(d.delivered_at, d.created_at) >= p.joined_at
    ORDER BY d.created_at DESC, d.rowid DESC`).all(runId) as Array<{ session_id: string; failed: number; labels: string | null }>
  for (const entry of history) {
    const profile = profiles.get(entry.session_id)
    if (!profile) continue
    if (entry.failed) {
      profile.failed++
    } else {
      profile.settled++
      if (entry.labels && profile.skills.length < 8) {
        profile.skills = Array.from(new Set([...profile.skills, ...labels(entry.labels)])).slice(0, 8)
      }
    }
  }
  return Array.from(profiles.values())
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function keywords(text: string) {
  const words = new Set<string>()
  for (const { segment, isWordLike } of segmenter.segment(text.toLowerCase())) {
    if (isWordLike && segment.length > 1) words.add(segment)
  }
  return words
}

export function collabCandidates(db: RelayDatabase, runId: string, taskId: string, profiles?: AgentProfile[]): Candidate[] {
  const task = db.prepare(`
    SELECT t.title, t.description, t.labels_json, t.assignee_session_id, r.policy_json,
      (SELECT COUNT(*) FROM studio_collab_dispatches d WHERE d.run_id = r.id AND d.state IN ${active}) AS load
    FROM studio_collab_tasks t JOIN studio_collab_runs r ON r.id = t.run_id
    WHERE t.run_id = ? AND t.id = ? AND r.state IN ('open','active')
      AND t.state IN ('todo','in_progress','blocked')
      AND NOT EXISTS (SELECT 1 FROM studio_collab_dispatches d
        WHERE d.run_id = t.run_id AND d.task_id = t.id AND d.state IN ${active})`).get(runId, taskId)
  if (!task || Number(task.load) >= parseDbPolicy(String(task.policy_json)).maxActiveDispatches) return []

  // Reuse already aggregated profiles on the board, but still check current eligibility.
  const eligible = db.prepare(`SELECT p.session_id ${memberJoins}
    WHERE p.run_id = ? AND p.left_at IS NULL AND ${available}`).all(runId)
  const ids = new Set(eligible.map((entry) => entry.session_id))
  const text = String(task.title) + ' ' + String(task.description).slice(0, 4096)
  const terms = keywords(text)
  // Keep complete project codes like WEB-APP alongside the segmented words.
  for (const code of text.toLowerCase().match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? []) terms.add(code)
  for (const label of labels(String(task.labels_json))) terms.add(label.toLowerCase())
  const candidates: Candidate[] = []
  for (const agent of profiles ?? collabProfiles(db, runId)) {
    if (!agent.available || !ids.has(agent.sessionId)) continue
    if (task.assignee_session_id && agent.sessionId !== task.assignee_session_id) continue
    const reasons = [task.assignee_session_id ? '任务指定负责人' : agent.role === 'worker' ? '空闲执行者' : '空闲协调员']
    let score = agent.role === 'worker' ? 45 : 30
    if (agent.projectCode && terms.has(agent.projectCode.toLowerCase())) {
      score += 25
      reasons.push('项目匹配 ' + agent.projectCode)
    }
    const skills = agent.skills.filter((skill) => terms.has(skill.toLowerCase()))
    if (skills.length) {
      score += 15
      reasons.push('能力匹配 ' + skills.join('、'))
    }
    if (terms.has(agent.agentId.toLowerCase()) || (agent.model && terms.has(agent.model.toLowerCase()))) {
      score += 10
      reasons.push('任务提及该引擎或模型')
    } else if (Array.from(keywords(agent.title)).some((word) => terms.has(word))) {
      score += 10
      reasons.push('会话名称与任务相关')
    }
    if (agent.settled || agent.failed) {
      // Small, damped tie-breaker. Settlement alone is not a quality verdict.
      score += Math.round(5 * (agent.settled - agent.failed) / (agent.settled + agent.failed + 2))
      reasons.push(`本轮已结算 ${agent.settled} 次，失败 ${agent.failed} 次`)
    }
    candidates.push({ ...agent, score, reasons })
  }
  return candidates.toSorted((a, b) => b.score - a.score)
}

interface DispatchSignal {
  id: string
  task_id: string | null
  session_id: string | null
  state: string
  timed_out: number
  waiting: number | null
  current_member: number | null
  last_progress: string
  settled_at: string | null
  task_updated: string | null
}

export function collabAlerts(db: RelayDatabase, runId: string, nowMs = Date.now()): ExecutionAlert[] {
  const rows = db.prepare(`
    SELECT d.id, d.task_id, d.worker_session_id AS session_id, d.state, d.settled_at, t.updated_at AS task_updated,
      (${timeout}) AS timed_out,
      (d.worker_session_id IS NULL OR (p.left_at IS NULL AND COALESCE(d.delivered_at, d.created_at) >= p.joined_at)) AS current_member,
      CASE WHEN d.state IN ${active} THEN
        t.state = 'blocked' OR EXISTS (SELECT 1 FROM studio_collab_gates g
          WHERE g.run_id = r.id AND g.state = 'open' AND (g.task_id IS NULL OR g.task_id = d.task_id))
      END AS waiting,
      CASE WHEN d.state IN ${active} THEN
        MAX(d.created_at, COALESCE(d.delivered_at, ''), COALESCE(t.updated_at, ''),
          COALESCE((SELECT MAX(m.created_at) FROM studio_collab_messages m
            WHERE m.run_id = r.id AND m.task_id IS d.task_id AND m.from_session_id = s.id
              AND m.state <> 'failed' AND m.created_at >= d.created_at), ''),
          CASE WHEN d.state = 'running' AND NOT EXISTS (
            SELECT 1 FROM studio_collab_dispatches other WHERE other.worker_session_id = s.id
              AND other.state IN ${active} AND other.id <> d.id
          ) THEN COALESCE(s.last_activity_at, '') ELSE '' END)
      ELSE d.created_at END AS last_progress
    FROM studio_collab_dispatches d
    JOIN studio_collab_runs r ON r.id = d.run_id
    JOIN studio_spaces space ON space.id = r.space_id AND space.archived_at IS NULL
    LEFT JOIN studio_collab_tasks t ON t.id = d.task_id AND t.run_id = d.run_id
    LEFT JOIN studio_agent_sessions s ON s.id = d.worker_session_id AND s.space_id = r.space_id
    LEFT JOIN studio_collab_participants p ON p.run_id = r.id AND p.session_id = s.id
    ${resultJoin}
    WHERE d.run_id = ? AND r.state IN ('open','active')
      AND (d.task_id IS NULL OR t.state IN ('todo','in_progress','blocked'))
    ORDER BY d.created_at, d.rowid`).all(runId) as unknown as DispatchSignal[]

  // A retry can spawn a new worker. Only dispatches for the same task form a
  // failure streak. A later dispatch supersedes warnings about earlier attempts.
  const alerts = new Map<string, ExecutionAlert>()
  const failures = new Map<string, number>()
  for (const row of rows) {
    const key = row.task_id ?? row.id
    alerts.delete(key)
    // Apply membership after ordering so removing a newer worker cannot revive
    // a superseded failure from an earlier worker.
    if (!row.current_member) {
      failures.delete(key)
      continue
    }
    const failed = row.state === 'failed' || row.timed_out
    const count = failed ? (failures.get(key) ?? 0) + 1 : 0
    failures.set(key, count)
    let kind: ExecutionAlert['kind']
    if (failed) {
      if (row.task_updated && row.settled_at && row.task_updated > row.settled_at) continue
      if (count >= REPEATED_FAILURE_THRESHOLD) kind = 'repeated_failure'
      else if (row.timed_out) kind = 'timeout'
      else continue
    } else {
      if (!['queued', 'starting', 'running'].includes(row.state) || row.waiting || !isStalled(row.last_progress, nowMs)) continue
      kind = 'stalled'
    }
    alerts.set(key, {
      kind, taskId: row.task_id, dispatchId: row.id, sessionId: row.session_id,
      count: count || 1, lastActivityAt: row.settled_at || row.last_progress,
    })
  }
  return Array.from(alerts.values())
}
