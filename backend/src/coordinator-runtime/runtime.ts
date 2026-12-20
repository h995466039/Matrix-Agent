import { getDispatchHold } from '../collaboration/dispatch-control.js'
import type { RelayServices } from '../routes/types.js'
import { nowIso, parseJson } from '../util.js'
import { CoordinatorBusyError, CoordinatorEngine } from './engine.js'
import { buildContext, parseReport, parseRouting } from './protocol.js'
import { mainEntry, queueJob, type CoordinatorJob, type ProjectRef } from './session.js'

type Logger = { warn: (details: unknown, message: string) => void }
type ActiveTurn = { controller: AbortController; done: Promise<void> }
const interrupted = '协调员调用被中断，未采用本次结果。请重试，已派发的项目工作不会重复执行。'
class PermanentWriteError extends Error {}

export function startCoordinatorRuntime(services: RelayServices, logger: Logger) {
  const { db } = services
  const engine = new CoordinatorEngine(services)
  const active = new Map<string, ActiveTurn>()
  const pendingWrites = new Map<string, () => void>()
  const followUps = new Set<Promise<void>>()
  let closing = false

  function fail(job: CoordinatorJob, message: string) {
    db.transaction(() => {
      const result = db.prepare(`UPDATE coordinator_jobs SET state = 'failed', error = ?, updated_at = ?
        WHERE id = ? AND state = 'running'`).run(message, nowIso(), job.id)
      if (result.changes) mainEntry(db, job.missionId, { actor: 'system', state: 'error', sourceId: job.id, body: message })
    })
  }

  function defer(job: CoordinatorJob) {
    db.prepare(`UPDATE coordinator_jobs SET state = 'queued', updated_at = ?, available_at = ?
      WHERE id = ? AND state = 'running'`).run(nowIso(), new Date(Date.now() + 1500).toISOString(), job.id)
  }

  function finish(job: CoordinatorJob) {
    db.prepare(`UPDATE coordinator_jobs SET state = 'completed', updated_at = ? WHERE id = ? AND state = 'running'`)
      .run(nowIso(), job.id)
  }

  // A model result that has already been produced is too expensive to throw
  // away because SQLite was briefly busy. Retry saving the same validated output
  // without calling the model again; only a stale job is dropped.
  function persist(job: CoordinatorJob, write: () => boolean | void, after?: () => Promise<void> | void) {
    const attempt = () => {
      let applied: boolean | void
      try {
        applied = db.transaction(write)
      } catch (error) {
        if (error instanceof PermanentWriteError) {
          pendingWrites.delete(job.id)
          fail(job, error.message)
          return
        }
        if (!isCurrent(job)) {
          pendingWrites.delete(job.id)
          return
        }
        if (!pendingWrites.has(job.id)) logger.warn({ err: error, jobId: job.id }, 'Coordinator persistence deferred')
        pendingWrites.set(job.id, attempt)
        return
      }
      pendingWrites.delete(job.id)
      if (applied === false || !after) return
      const task: Promise<void> = Promise.resolve().then(after)
        .catch(error => logger.warn({ err: error, jobId: job.id }, 'Coordinator follow-up failed'))
        .finally(() => { followUps.delete(task) })
      followUps.add(task)
    }
    attempt()
  }

  function isCurrent(job: CoordinatorJob) {
    return !!db.prepare(`SELECT 1 FROM coordinator_jobs job JOIN missions mission ON job.mission_id = mission.id
      WHERE job.id = ? AND job.state = 'running' AND mission.status <> 'canceled' AND mission.phase <> 'canceled'`).get(job.id)
  }

  async function continueRoute(job: CoordinatorJob) {
    if (!isCurrent(job)) return
    const { missionId } = job
    if (getDispatchHold(db, missionId)) {
      defer(job)
      return
    }
    try {
      const mission = services.missions.getMissionOnly(missionId)
      if (mission.phase === 'draft') {
        if (mission.intent === 'ask') await services.collaboration.startAnswerRound(missionId)
        else await services.collaboration.startAnalysis(missionId)
      }
      if (isCurrent(job)) finish(job)
    } catch {
      fail(job, '已保留选仓结果，未能启动项目调查。重试只会补齐尚未开始的工作。')
    }
  }

  function selectProjects(job: CoordinatorJob, roster: ProjectRef[], text: string) {
    const { route, ids } = parseRouting(text, roster)
    const selected = route.candidates.map(candidate => candidate.projectCode)
    const excluded = roster.filter(project => !ids.includes(project.id)).map(project => project.code)
    const body = [route.summary, ...route.candidates.map(candidate => `${candidate.projectCode}：${candidate.focus}`),
      ...(excluded.length ? [`本轮不派发：${excluded.join('、')}`] : [])].join('\n')
    persist(job, () => {
      if (!isCurrent(job)) return false
      const matches = ids.every((projectId, index) => projectId && db.prepare('SELECT 1 FROM projects WHERE id = ? AND upper(code) = ?')
        .get(projectId, selected[index]!))
      if (!matches) throw new PermanentWriteError('仓库清单已变化，未派发。请核对任务范围。')
      const update = db.prepare(`UPDATE missions SET project_ids_json = ?, summary = ?, summary_en = ?, updated_at = ?
        WHERE id = ? AND phase = 'draft'`).run(JSON.stringify(ids), `${selected.join(' / ')} 只读调查`,
        `Read-only discovery: ${selected.join(' / ')}`, nowIso(), job.missionId)
      if (!update.changes) throw new PermanentWriteError('任务已变化，未采用这次选仓结果。')
      db.prepare('UPDATE coordinator_sessions SET route_json = ? WHERE mission_id = ?').run(JSON.stringify(route), job.missionId)
      mainEntry(db, job.missionId, { actor: 'coordinator', state: 'route', body, sourceId: job.id })
      return true
    }, () => continueRoute(job))
  }

  async function execute(job: CoordinatorJob, signal: AbortSignal) {
    const { missionId } = job
    let failure = '协调员无法核对当前任务记录，请检查任务状态后重试。'
    try {
      const session = db.prepare('SELECT roster_json, route_json FROM coordinator_sessions WHERE mission_id = ?').get(missionId)!
      const mission = services.missions.getMissionOnly(missionId)
      if (job.kind !== 'route' || !session.route_json) {
        const roster = parseJson<ProjectRef[]>(String(session.roster_json), [])
        const input = buildContext(services, mission, job, roster)
        db.prepare(`UPDATE coordinator_jobs SET input_seq = ? WHERE id = ? AND state = 'running'`).run(input.highWater, job.id)
        let output: string
        try {
          output = await engine.run(mission.coordinator, input.prompt, signal)
        } catch (error) {
          if (error instanceof CoordinatorBusyError) return defer(job)
          failure = '协调员未返回有效结果，请检查引擎与模型配置后重试。'
          throw error
        }
        if (signal.aborted || closing || !isCurrent(job)) return
        if (job.kind !== 'route') {
          failure = '协调员汇报格式错误，或未引用这次调用可核实的记录。请重试。'
          let report: ReturnType<typeof parseReport>
          try {
            report = parseReport(output, input.facts, input.decisions)
          } catch (error) {
            if (error instanceof Error && error.message) failure = `协调员汇报未通过校验：${error.message}`
            throw error
          }
          persist(job, () => {
            if (!isCurrent(job)) return false
            const stale = db.prepare('SELECT 1 FROM coordinator_sessions WHERE mission_id = ? AND target_seq > ?')
              .get(missionId, input.highWater)
            mainEntry(db, missionId, {
              actor: 'coordinator', state: job.kind, sourceId: job.id, evidenceSeqs: report.evidenceSeqs,
              recommendations: stale ? undefined : report.recommendations,
              deliveryRevision: !stale && job.kind === 'report' ? input.deliveryRevision : undefined,
              topic: `截至记录 #${input.highWater}`, body: stale ? `截至记录 #${input.highWater}，此后已有新进展。\n${report.summary}` : report.summary,
            })
            if (job.kind === 'report') db.prepare(`UPDATE coordinator_sessions SET reported_seq = max(reported_seq, ?) WHERE mission_id = ?`)
              .run(input.highWater, missionId)
            finish(job)
            return true
          })
          return
        }
        failure = '协调员未能确认有效的项目清单及分工，没有派发任何项目。请重试。'
        try {
          selectProjects(job, roster, output)
        } catch (error) {
          if (error instanceof Error && error.message) failure = `协调员选仓未通过校验：${error.message}`
          throw error
        }
        return
      }
      await continueRoute(job)
    } catch {
      fail(job, closing ? interrupted : failure)
    }
  }

  function scheduleReports() {
    const due = db.prepare(`SELECT session.mission_id FROM coordinator_sessions session
      JOIN missions mission ON mission.id = session.mission_id
      JOIN conversation_entries target ON target.seq = session.target_seq
      WHERE session.target_seq > session.reported_seq AND session.route_json IS NOT NULL
        AND mission.phase NOT IN ('draft','canceled') AND mission.status <> 'canceled'
        AND NOT EXISTS (SELECT 1 FROM coordinator_jobs job WHERE job.mission_id = session.mission_id AND job.state IN ('queued','running','failed'))
        AND (mission.status = 'blocked' OR target.kind IN ('approval','message','finalization') OR target.created_at < ?
          OR NOT EXISTS (SELECT 1 FROM runs run LEFT JOIN run_finalization_jobs finalization ON finalization.run_id = run.id
            AND finalization.attempt = run.attempt WHERE run.mission_id = session.mission_id
            AND (run.state IN ('queued','running') OR finalization.state IN ('pending','running'))))
      ORDER BY session.target_seq LIMIT 16`).all(new Date(Date.now() - 600_000).toISOString())
    for (const row of due) queueJob(db, String(row.mission_id), 'report')
  }

  function tick() {
    if (closing || !services.env.coordinatorEnabled) return
    try {
      for (const [jobId, turn] of active) {
        if (!db.prepare("SELECT 1 FROM coordinator_jobs WHERE id = ? AND state = 'running'").get(jobId)) turn.controller.abort()
      }
      if (active.size >= 4) return
      for (const [jobId, retry] of pendingWrites) {
        if (!db.prepare("SELECT 1 FROM coordinator_jobs WHERE id = ? AND state = 'running'").get(jobId)) {
          pendingWrites.delete(jobId)
          continue
        }
        retry()
      }
      scheduleReports()
      const queued = db.prepare(`SELECT id, kind, question, mission_id AS missionId FROM coordinator_jobs
        WHERE state = 'queued' AND available_at <= ? ORDER BY available_at, rowid LIMIT ?`)
        .all(nowIso(), 4 - active.size) as unknown as CoordinatorJob[]
      for (const job of queued) {
        const result = db.prepare(`UPDATE coordinator_jobs SET state = 'running', updated_at = ? WHERE id = ? AND state = 'queued'`)
          .run(nowIso(), job.id)
        if (!result.changes) continue
        const controller = new AbortController()
        const done = execute(job, controller.signal)
          .catch(error => logger.warn({ err: error, jobId: job.id }, 'Coordinator persistence failed'))
          .finally(() => active.delete(job.id))
        active.set(job.id, { controller, done })
      }
    } catch (error) {
      logger.warn({ err: error }, 'Coordinator queue scan failed')
    }
  }

  db.transaction(() => {
    const previous = db.prepare(`SELECT job.id, job.kind, job.mission_id AS missionId, session.route_json
      FROM coordinator_jobs job JOIN coordinator_sessions session ON session.mission_id = job.mission_id
      WHERE job.state = 'running'`).all() as unknown as Array<CoordinatorJob & { route_json: string | null }>
    for (const job of previous) {
      if (job.kind === 'route' && job.route_json) defer(job)
      else fail(job, interrupted)
    }
  })
  const timer = setInterval(tick, 300)
  timer.unref()
  return async () => {
    closing = true
    clearInterval(timer)
    for (const turn of active.values()) turn.controller.abort()
    await Promise.allSettled([...active.values()].map(turn => turn.done))
    await Promise.allSettled([...followUps])
    for (const [jobId, retry] of pendingWrites) {
      if (!db.prepare("SELECT 1 FROM coordinator_jobs WHERE id = ? AND state = 'running'").get(jobId)) {
        pendingWrites.delete(jobId)
        continue
      }
      retry()
    }
    await Promise.allSettled([...followUps])
  }
}
