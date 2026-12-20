import { z } from 'zod'
import { publicEntry } from '../conversation/reader.js'
import { redactPublicText } from '../conversation/public-text.js'
import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import type { RelayServices } from '../routes/types.js'
import type { ConversationEntry, ManagedCommand, ManagedSession } from '../types/conversation.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { planAuthorization, startManaged } from './authorization.js'
import { decisionCards, recordDecision } from './decisions.js'
import { listCollaborationCases } from '../collaboration-broker/index.js'
import { listTakeovers, submitTakeover } from './takeover.js'

export const routeResult = z.object({
  summary: z.string().trim().min(1).max(2400),
  candidates: z.array(z.object({
    projectCode: z.string().trim().min(1).max(100).transform(code => code.toUpperCase()),
    focus: z.string().trim().min(1).max(600),
  }).strict()).min(1).max(64),
}).strict()

export type Routing = z.infer<typeof routeResult>
export type ProjectRef = { id: string; code: string; name: string }
export type CoordinatorJob = NonNullable<ManagedSession['job']> & { missionId: string; question?: string }

export function managedRouting(db: RelayDatabase, missionId: string): Routing | undefined {
  const row = db.prepare('SELECT route_json FROM coordinator_sessions WHERE mission_id = ?').get(missionId)
  if (!row) return undefined
  const route = routeResult.safeParse(parseJson(String(row.route_json), null))
  if (!route.success) throw new ApiError(409, 'COORDINATOR_BLOCKED', '协调员还没有确认参与范围。', 'Coordinator routing is not ready.')
  return route.data
}

export function mainEntry(db: RelayDatabase, missionId: string, entry: Pick<ConversationEntry, 'actor' | 'body' | 'state' | 'topic' | 'sourceId' | 'evidenceSeqs'> & { recommendations?: { id: string; advice: string }[]; deliveryRevision?: string }) {
  const { actor, body, ...metadata } = entry
  const author = actor === 'human' ? 'Operator' : actor === 'coordinator' ? 'Coordinator' : 'Relay'
  db.prepare(`INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    VALUES (?, 'message', ?, ?, ?, ?, ?, ?)`).run(missionId, nowIso(), actor, author, body, JSON.stringify(metadata), `pm:${makeId('MSG')}:${missionId}`)
}

export function queueJob(db: RelayDatabase, missionId: string, kind: CoordinatorJob['kind'], question?: string) {
  const timestamp = nowIso()
  const jobId = makeId('PMJ')
  db.prepare(`INSERT INTO coordinator_jobs(id, mission_id, kind, state, question, available_at, created_at, updated_at)
    VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`).run(jobId, missionId, kind, question ?? null, timestamp, timestamp, timestamp)
  return jobId
}

export function createManagedTask(services: RelayServices, spaceId: string, input: Parameters<RelayServices['spaces']['createTask']>[1]) {
  const { db, spaces, missions } = services
  const space = spaces.get(spaceId)
  if (!services.env.coordinatorEnabled || !space.coordinator.enabled || !services.config.harness(space.coordinator.harness).enabled) {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '协调员或所选引擎未启用，请先检查空间配置。', 'Enable the coordinator and selected engine first.')
  }
  const roster = spaces.projectsFor(space).map(({ id, code, name }) => ({ id, code, name }))
  if (!roster.length || roster.length > 64 || roster.length !== space.projectIds.length) {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '请核对空间仓库清单，托管范围为 1 至 64 个仓库。', 'Managed tasks require 1 to 64 available repositories.')
  }
  return db.transaction(() => {
    const mission = spaces.createTask(spaceId, input)
    db.prepare('INSERT INTO coordinator_sessions(mission_id, roster_json, created_at) VALUES (?, ?, ?)')
      .run(mission.id, JSON.stringify(roster), nowIso())
    db.prepare(`UPDATE missions SET project_ids_json = '[]', summary = '等待协调员确认参与范围', summary_en = 'Awaiting coordinator routing' WHERE id = ?`).run(mission.id)
    queueJob(db, mission.id, 'route')
    return missions.getMissionOnly(mission.id)
  })
}

export function mainHistory(db: RelayDatabase, missionId: string, authToken: string, before: number, limit: number) {
  const rows = db.prepare(`SELECT * FROM conversation_entries WHERE mission_id = ? AND seq < ?
    AND (kind IN ('goal','delivery') OR source_key GLOB 'pm:*') ORDER BY seq DESC LIMIT ?`)
    .all(missionId, before, limit + 1) as unknown as Array<Parameters<typeof publicEntry>[0]>
  return { entries: rows.slice(0, limit).reverse().map(row => publicEntry(row, authToken)), hasMore: rows.length > limit }
}

function pendingJob(db: RelayDatabase, missionId: string) {
  return db.prepare(`SELECT id, kind, state, error, question FROM coordinator_jobs WHERE mission_id = ?
    AND state IN ('queued','running','failed')`).get(missionId) as CoordinatorJob | undefined
}

export function readManagedSession(services: RelayServices, missionId: string, before = Number.MAX_SAFE_INTEGER): ManagedSession {
  const { db, env } = services
  const row = db.prepare(`SELECT session.route_json, session.reported_seq, session.target_seq, conversation.high_water
    FROM coordinator_sessions session JOIN conversations conversation ON conversation.mission_id = session.mission_id
    WHERE session.mission_id = ?`).get(missionId)
  if (!row) throw notFound('托管会话', missionId)
  const mission = services.missions.getMissionOnly(missionId)
  const route = parseJson<Routing | null>(String(row.route_json), null)
  const job = pendingJob(db, missionId)
  const current = Number(row.target_seq) <= Number(row.reported_seq)
  const canceled = mission.status === 'canceled' || mission.phase === 'canceled'
  const decisions = decisionCards(db, missionId, env.authToken, current && !job && !canceled)
  const authorization = !canceled && current && !decisions.length && mission.intent === 'build' ? planAuthorization(db, missionId) : undefined
  const renewal = authorization && !authorization.authorized && !!db.prepare('SELECT 1 FROM mission_authorizations WHERE mission_id = ? LIMIT 1').get(missionId)
  return {
    missionId, harness: mission.coordinator.harness, model: mission.coordinator.model,
    takeovers: listTakeovers(services, missionId),
    decisions, cases: listCollaborationCases(db, missionId, env.authToken),
    selectedProjects: route?.candidates.map(candidate => candidate.projectCode) ?? [],
    highWater: Number(row.high_water), ...mainHistory(db, missionId, env.authToken, before, 60),
    job: job && !canceled ? { id: job.id, state: job.state, kind: job.kind, error: job.error ?? undefined } : undefined,
    authorization: authorization && { ...authorization, renewal },
  }
}

export async function submitManagedCommand(services: RelayServices, missionId: string, command: ManagedCommand) {
  const { db } = services
  const mission = services.missions.getMissionOnly(missionId)
  if (!mission.managed) throw notFound('托管会话', missionId)
  if (mission.status === 'canceled' || mission.phase === 'canceled') {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', '任务已取消，会话只读。', 'Canceled mission conversations are read-only.')
  }
  if (command.kind === 'takeover' || command.kind === 'project_note' || command.kind === 'handback') {
    await submitTakeover(services, missionId, command)
    return readManagedSession(services, missionId)
  }
  const job = pendingJob(db, missionId)
  if (command.kind === 'retry') {
    if (job?.state !== 'failed' || job.id !== command.jobId) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '该次协调员调用已变化，请刷新。', 'This coordinator turn is no longer eligible for retry.')
    }
    db.transaction(() => {
      db.prepare(`UPDATE coordinator_jobs SET state = 'canceled', updated_at = ? WHERE id = ?`).run(nowIso(), job.id)
      const sourceId = queueJob(db, missionId, job.kind, job.question)
      mainEntry(db, missionId, { actor: 'human', body: '重试本次协调员调用，不重复已派发的项目工作。', state: 'retry', sourceId })
    })
  } else if (job) {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '还有待处理的协调员调用，请稍后再试或重试失败的调用。', 'Wait for the current coordinator turn, or retry the failed turn.')
  } else if (command.kind === 'decide') {
    const result = db.transaction(() => {
      const decision = recordDecision(services, missionId, command)
      mainEntry(db, missionId, { actor: 'human', state: 'decide', body: `${decision.question}\n${decision.body}`,
        sourceId: command.id, evidenceSeqs: decision.evidenceSeqs })
      db.prepare(`UPDATE coordinator_sessions SET target_seq = (SELECT high_water FROM conversations WHERE mission_id = ?) WHERE mission_id = ?`)
        .run(missionId, missionId)
      return decision
    })
    services.events.emit('collaboration.escalation.resolved', { missionId, messageId: result.messageId, relatedThreadIds: result.resume }, { missionId })
    for (const threadId of result.resume) {
      const current = services.missions.getMissionOnly(missionId)
      if (current.dispatchHold || !planAuthorization(db, missionId)?.authorized || current.phase !== 'implementing') continue
      if (db.prepare(`SELECT 1 FROM approvals WHERE mission_id = ? AND state = 'pending' LIMIT 1`).get(missionId)) continue
      const blocked = db.prepare(`SELECT id, attempt FROM runs WHERE mission_id = ? AND thread_id = ?
        AND turn_state = 'escalated' AND state = 'blocked'`).all(missionId, threadId)
      for (const turn of blocked) {
        await services.runs.completeRun(String(turn.id), '协调员已转达用户决策，后续落实仍需确认。', Number(turn.attempt))
      }
      services.collaboration.maybeDispatchReply(threadId, result.messageId)
    }
  } else if (command.kind === 'ask') {
    const question = redactPublicText(command.text.trim(), services.env.authToken)
    if (!question.trim()) throw new ApiError(400, 'VALIDATION_ERROR', '请输入公开问题。', 'Enter a public question.')
    db.transaction(() => {
      const sourceId = queueJob(db, missionId, 'ask', question)
      mainEntry(db, missionId, { actor: 'human', body: question, state: 'ask', sourceId })
    })
  } else if (command.kind === 'authorize') {
    const authorization = readManagedSession(services, missionId).authorization
    if (!authorization || authorization.digest !== command.digest) {
      throw new ApiError(409, 'PLAN_NOT_READY', '计划未就绪或已变化，请核对最新汇报。', 'Review the latest plan and coordinator report.')
    }
    await startManaged(services, missionId, command.digest)
  }
  return readManagedSession(services, missionId)
}
