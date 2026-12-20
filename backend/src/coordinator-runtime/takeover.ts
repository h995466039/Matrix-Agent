import { randomUUID } from 'node:crypto'
import { getDispatchHold } from '../collaboration/dispatch-control.js'
import { listSteps } from '../collaboration/steps-store.js'
import { redactPublicText } from '../conversation/public-text.js'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import type { ManagedCommand, ManagedTakeover } from '../types/conversation.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { planAuthorization } from './authorization.js'
import { mainEntry } from './session.js'

type Command = Extract<ManagedCommand, { kind: 'takeover' | 'project_note' | 'handback' }>

export function migrateTakeovers(db: RelayDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_takeovers (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES coordinator_sessions(mission_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id),
      token TEXT NOT NULL UNIQUE,
      initial_revision TEXT NOT NULL,
      final_revision TEXT,
      notes INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_takeover_active ON project_takeovers(mission_id,project_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_project_takeover_history ON project_takeovers(mission_id,project_id);
    CREATE TRIGGER IF NOT EXISTS relay_end_takeovers AFTER UPDATE OF status,phase ON missions
      WHEN NEW.status IN ('completed','canceled') OR NEW.phase IN ('completed','canceled') BEGIN
        UPDATE project_takeovers SET ended_at = NEW.updated_at WHERE mission_id = NEW.id AND ended_at IS NULL;
      END;
  `)
}

export function takenOver(db: RelayDatabase, missionId: string, projectId: string) {
  return !!db.prepare('SELECT 1 FROM project_takeovers WHERE mission_id = ? AND project_id = ? AND ended_at IS NULL')
    .get(missionId, projectId)
}

function review(services: RelayServices, missionId: string) {
  const { db, env } = services
  const mission = db.prepare(`SELECT phase, status, intent, plan_id, project_ids_json, route_json FROM missions
    JOIN coordinator_sessions ON mission_id = missions.id WHERE mission_id = ?`).get(missionId)
  if (!mission || mission.intent !== 'build' || ['canceled','completed'].includes(String(mission.status)) ||
      !['planned','implementing','reworking','verifying'].includes(String(mission.phase))) return []
  const route = parseJson<{ candidates?: { projectCode: string }[] } | null>(String(mission.route_json), null)
  if (!Array.isArray(route?.candidates)) return []
  const selected = new Set(route.candidates.map(candidate => candidate.projectCode))
  const authorization = planAuthorization(db, missionId)
  const projectIds = parseJson<string[]>(String(mission.project_ids_json), [])
  const threads = services.collaboration.listThreads(missionId).filter(thread => selected.has(thread.projectCode) && projectIds.includes(thread.projectId))
  const steps = listSteps(db, missionId).filter(step => step.planId === mission.plan_id)
  const edges = db.prepare(`SELECT from_thread_id, to_thread_id FROM mission_edges WHERE mission_id = ? ORDER BY id`).all(missionId)
  const interfaces = db.prepare(`SELECT from_project_code, to_project_code, state, version, contract_checksum FROM mission_interfaces
    WHERE mission_id = ? AND plan_id = ? ORDER BY id`).all(missionId, String(mission.plan_id))
  const turns = db.prepare(`SELECT id, project_id, turn_kind, turn_state, attempt, state, checkpoint_commit, evidence_json
    FROM runs WHERE mission_id = ? ORDER BY rowid`).all(missionId)
  const artifacts = db.prepare(`SELECT item.id, item.attempt, item.checksum_sha256, source.project_id FROM artifacts item
    JOIN runs source ON source.id = item.run_id WHERE item.mission_id = ? ORDER BY item.id`).all(missionId)
  const approvals = db.prepare(`SELECT id, project_code FROM approvals WHERE mission_id = ? AND state = 'pending' ORDER BY id`).all(missionId)
  const pending = db.prepare(`SELECT id, thread_id FROM mission_messages WHERE mission_id = ? AND type = 'escalation'
    AND state = 'pending' ORDER BY seq`).all(missionId)
  const hold = getDispatchHold(db, missionId)
  const history = db.prepare(`SELECT * FROM project_takeovers WHERE mission_id = ? ORDER BY rowid`).all(missionId)
  return threads.flatMap(thread => {
    const { projectId, projectCode } = thread
    const last = history.findLast(entry => entry.project_id === projectId)
    const active = last && !last.ended_at ? last : undefined
    const own = steps.filter(step => step.projectId === projectId)
    if (!active && (!own.length || !authorization || mission.phase === 'verifying')) return []
    const work = turns.filter(turn => turn.project_id === projectId)
    const running = work.filter(turn => ['running','paused','waiting','blocked'].includes(String(turn.state))).map(turn => String(turn.id))
    const queued = work.filter(turn => turn.state === 'queued').map(turn => String(turn.id))
    const dependencies = threads.filter(peer => peer.id !== thread.id && (
      edges.some(edge => (edge.from_thread_id === thread.id && edge.to_thread_id === peer.id) ||
        (edge.from_thread_id === peer.id && edge.to_thread_id === thread.id)) ||
      interfaces.some(item => (item.from_project_code === projectCode && item.to_project_code === peer.projectCode) ||
        (item.from_project_code === peer.projectCode && item.to_project_code === projectCode)) ||
      steps.some(step => step.projectId === peer.projectId && own.some(local => step.dependsOn.includes(local.id) || local.dependsOn.includes(step.id)))
    )).map(peer => peer.projectCode).sort()
    const executor = redactPublicText(`${thread.role} · ${thread.harness}`, env.authToken)
    const gates = [...approvals.filter(item => item.project_code === projectCode), ...pending.filter(item => !item.thread_id || item.thread_id === thread.id)]
    const impact = sha256(JSON.stringify([missionId, projectId, mission.phase, executor, authorization, own, dependencies, work,
      artifacts.filter(item => item.project_id === projectId), interfaces, gates, hold?.id]))
    const revision = sha256(JSON.stringify([impact, last?.id, last?.notes, last?.ended_at]))
    const blocked = gates.length ? 'decision' : hold ? 'hold' : !authorization?.authorized ? 'authorization' : undefined
    const view: ManagedTakeover = { projectId, projectCode, executor, running, queued, dependencies, revision, blocked,
      active: active ? { token: String(active.token), startedAt: String(active.started_at), notes: Number(active.notes),
        changed: active.initial_revision !== impact || Number(active.notes) > 0 } : undefined }
    return [{ view, impact, threadId: thread.id, phase: String(mission.phase) }]
  })
}

export function listTakeovers(services: RelayServices, missionId: string): ManagedTakeover[] {
  return review(services, missionId).map(item => item.view)
}

function stale() {
  return new ApiError(409, 'INVALID_STATE_TRANSITION', '项目范围或接管状态已变化，请刷新后重新核对。',
    'The project scope or takeover changed. Refresh and review before continuing.')
}

export async function submitTakeover(services: RelayServices, missionId: string, command: Command) {
  const { db, collaboration, runs } = services
  const resume = db.transaction(() => {
    const current = review(services, missionId).find(item => item.view.projectId === command.projectId)
    if (!current) throw stale()
    const { view, threadId, impact, phase } = current
    const { projectId, projectCode, active } = view
    const timestamp = nowIso()
    if (command.kind !== 'project_note' && view.revision !== command.revision) throw stale()
    if (command.kind === 'takeover') {
      if (active) throw stale()
      const id = makeId('TKO')
      db.prepare(`INSERT INTO project_takeovers(id, mission_id, project_id, token, initial_revision, started_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, missionId, projectId, randomUUID(), impact, timestamp)
      mainEntry(db, missionId, { actor: 'human', state: 'takeover', sourceId: id,
        body: `已接管 ${projectCode} 的公开对话。暂缓该项目的新回合；已启动 ${view.running.length} 个，排队 ${view.queued.length} 个。` })
      return
    }
    if (!active || active.token !== command.token) throw stale()
    if (command.kind === 'project_note') {
      const body = redactPublicText(command.text.trim(), services.env.authToken).trim()
      if (!body || body.length > 2000) throw new ApiError(400, 'VALIDATION_ERROR', '请填写 1 到 2000 字的公开说明。', 'Enter 1 to 2000 public characters.')
      const message = collaboration.createMessage({ missionId, authorName: 'Operator', authorType: 'human', toThreadId: threadId,
        type: 'note', topic: '接管补充说明', body, requiresHuman: false, round: 0, context: { origin: 'takeover' } })
      db.prepare('UPDATE project_takeovers SET notes = notes + 1 WHERE token = ? AND ended_at IS NULL').run(active.token)
      mainEntry(db, missionId, { actor: 'human', state: 'project_note', sourceId: message.id, body: `给 ${projectCode} 的公开说明：${body}` })
      return
    }
    db.prepare('UPDATE project_takeovers SET ended_at = ?, final_revision = ? WHERE token = ? AND ended_at IS NULL')
      .run(timestamp, view.revision, active.token)
    const changed = active.changed ? '期间有变化，已复核计划、回合和证据' : '期间未发现计划、回合或证据变化'
    mainEntry(db, missionId, { actor: 'human', state: 'handback', sourceId: projectId,
      body: `已将 ${projectCode} 交还协调员。${changed}。${view.blocked ? '仍需处理授权、暂缓或待决事项，暂不续派。' : '按已有授权和依赖继续，不重复执行已完成步骤。'}` })
    return view.blocked ? undefined : { phase }
  })
  if (!resume) return
  runs.notifyCapacityReleased()
  if (resume.phase === 'implementing') await collaboration.advanceSteps(missionId)
  if (resume.phase === 'verifying') collaboration.startVerification(missionId)
  collaboration.dispatchPendingReplies(missionId)
}
