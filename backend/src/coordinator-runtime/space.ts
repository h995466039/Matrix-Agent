import { defaultCoordinator } from '../coordinator-defaults.js'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { effectiveHarness, type RelayServices } from '../routes/types.js'
import type { CoordinatorConfig } from '../types.js'
import type { SpaceCommand, SpaceEntry, SpaceSession } from '../types/conversation.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { CoordinatorBusyError, CoordinatorEngine } from './engine.js'
import { parseReport } from './protocol.js'
import { cleanSpaceText, spaceEvidence, spaceInput } from './space-facts.js'

type SpaceJob = {
  id: string
  space_id: string
  state: 'queued' | 'running' | 'failed'
  question: string
  config_json: string
  error: string | null
}

const interrupted = '协调员回答被中断，未采用本次输出。可手动重试，不会自动重放。'

export function migrateSpaceSession(db: RelayDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS space_coordinator_jobs (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK(state IN ('queued','running','failed','completed','superseded')),
      question TEXT NOT NULL,
      config_json TEXT NOT NULL,
      retry_of TEXT,
      input_refs_json TEXT,
      input_at TEXT,
      error TEXT,
      available_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_space_pm_pending ON space_coordinator_jobs(space_id)
      WHERE state IN ('queued','running','failed');
    CREATE INDEX IF NOT EXISTS idx_space_pm_queue ON space_coordinator_jobs(available_at) WHERE state = 'queued';
    CREATE TABLE IF NOT EXISTS space_coordinator_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES space_coordinator_jobs(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL CHECK(actor IN ('human','system','coordinator')),
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      topic TEXT,
      refs_json TEXT NOT NULL,
      UNIQUE(job_id, actor)
    );
    CREATE INDEX IF NOT EXISTS idx_space_pm_entries ON space_coordinator_entries(space_id, seq);
  `)
}

function pending(db: RelayDatabase, spaceId: string) {
  return db.prepare(`SELECT * FROM space_coordinator_jobs WHERE space_id = ? AND state IN ('queued','running','failed')`)
    .get(spaceId) as SpaceJob | undefined
}

function append(db: RelayDatabase, spaceId: string, jobId: string, actor: SpaceEntry['actor'], state: string, body: string,
  refs: number[] = [], topic?: string) {
  db.prepare(`INSERT INTO space_coordinator_entries(space_id, job_id, created_at, actor, state, body, refs_json, topic)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(spaceId, jobId, nowIso(), actor, state, body, JSON.stringify(refs), topic ?? null)
}

export function readSpaceSession(services: RelayServices, spaceId: string, before = Number.MAX_SAFE_INTEGER): SpaceSession {
  const { db, env } = services
  const space = services.spaces.get(spaceId)
  const job = pending(db, spaceId)
  const config = job ? parseJson<CoordinatorConfig>(job.config_json, space.coordinator) : space.coordinator
  const highWater = Number(db.prepare('SELECT max(seq) AS seq FROM space_coordinator_entries WHERE space_id = ?').get(spaceId)?.seq ?? 0)
  const rows = db.prepare(`SELECT * FROM space_coordinator_entries WHERE space_id = ? AND seq < ? AND seq <= ?
    ORDER BY seq DESC LIMIT 61`).all(spaceId, before, highWater)
  const page = rows.slice(0, 60).reverse().map(row => ({ row, refs: parseJson<number[]>(String(row.refs_json), []) }))
  const citations = spaceEvidence(db, spaceId, page.flatMap(item => item.refs), env.authToken)
  return {
    spaceId, harness: config.harness, model: config.model, highWater, hasMore: rows.length > 60,
    job: job && { id: job.id, kind: 'ask', state: job.state, error: job.error ?? undefined },
    entries: page.map(({ row, refs }) => {
      const actor = row.actor as SpaceEntry['actor']
      const evidence = refs.flatMap(seq => citations.has(seq) ? [citations.get(seq)!] : [])
      return {
        seq: Number(row.seq), createdAt: String(row.created_at), kind: 'message', actor,
        author: actor === 'human' ? 'Operator' : actor === 'coordinator' ? 'Coordinator' : 'Relay',
        body: cleanSpaceText(String(row.body), env.authToken, 8000), state: String(row.state),
        sourceId: String(row.job_id), ...(row.topic ? { topic: String(row.topic) } : {}),
        ...(refs.length ? { evidence, evidenceSeqs: evidence.map(item => item.seq) } : {}),
      }
    }),
  }
}

export function submitSpaceCommand(services: RelayServices, spaceId: string, command: SpaceCommand) {
  const { db, env } = services
  const space = services.spaces.get(spaceId)
  const previous = pending(db, spaceId)
  if (command.kind === 'retry' && (previous?.id !== command.jobId || previous.state !== 'failed')) {
    throw new ApiError(409, 'INVALID_STATE_TRANSITION', '本次调用已变化，请刷新。', 'This turn cannot be retried.')
  }
  if (previous && previous.state !== 'failed') {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '空间协调员正在回答，请稍后再问。', 'A space turn is already in progress.')
  }
  const retry = command.kind === 'retry'
  const selected = retry ? JSON.parse(previous!.config_json) as CoordinatorConfig : space.coordinator
  const engine = effectiveHarness(services.config.harness(selected.harness))
  if (!env.coordinatorEnabled || !space.coordinator.enabled || !engine.enabled) {
    throw new ApiError(409, 'COORDINATOR_BLOCKED', '协调员或引擎未启用。', 'The coordinator or engine is disabled.')
  }
  const snapshot = {
    ...defaultCoordinator(), harness: selected.harness, provider: selected.provider || engine.provider,
    model: selected.model || engine.defaultModel, reasoningEffort: selected.reasoningEffort || engine.reasoningEffort,
    instructions: cleanSpaceText(selected.instructions, env.authToken, 1200),
  }
  const question = cleanSpaceText(retry ? previous!.question : command.text.trim(), env.authToken).trim()
  if (!question) throw new ApiError(400, 'VALIDATION_ERROR', '请输入公开问题。', 'Enter a public question.')
  const jobId = makeId('SPJ')
  const timestamp = nowIso()
  db.transaction(() => {
    if (previous) db.prepare(`UPDATE space_coordinator_jobs SET state = 'superseded', updated_at = ? WHERE id = ? AND state = 'failed'`)
      .run(timestamp, previous.id)
    db.prepare(`INSERT INTO space_coordinator_jobs(id, space_id, state, question, config_json, retry_of, available_at, created_at, updated_at)
      VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)`).run(jobId, spaceId, question, JSON.stringify(snapshot), retry ? previous!.id : null,
      timestamp, timestamp, timestamp)
    append(db, spaceId, jobId, 'human', command.kind, retry ? `重新提问：${question}` : question)
  })
  return readSpaceSession(services, spaceId)
}

export function startSpaceSession(services: RelayServices, logger: { error: (details: unknown, message: string) => void }) {
  const { db, env, events } = services
  const engine = new CoordinatorEngine(services)
  const controller = new AbortController()
  const active = new Set<Promise<void>>()
  const pendingWrites = new Map<string, () => void>()
  const changed = (spaceId: string) => events.emitTransient('space.coordinator.changed', { spaceId })

  function persist(job: SpaceJob, write: () => void) {
    const attempt = () => {
      try {
        db.transaction(write)
        pendingWrites.delete(job.id)
        changed(job.space_id)
      } catch (error) {
        if (!pendingWrites.has(job.id)) logger.error({ err: error, jobId: job.id }, 'Space coordinator write deferred')
        pendingWrites.set(job.id, attempt)
      }
    }
    attempt()
  }

  function finish(job: SpaceJob, actor: 'system' | 'coordinator', body: string, refs: number[] = [], topic?: string, failed = false) {
    persist(job, () => {
      const result = db.prepare(`UPDATE space_coordinator_jobs SET state = ?, error = ?, updated_at = ?
        WHERE id = ? AND state = 'running'`).run(failed ? 'failed' : 'completed', failed ? body : null, nowIso(), job.id)
      if (result.changes) append(db, job.space_id, job.id, actor, failed ? 'error' : 'answer', body, refs, topic)
    })
  }

  async function execute(job: SpaceJob) {
    let failure = '协调员未能读取本空间的公开记录，请稍后重试。'
    try {
      const config = JSON.parse(job.config_json) as CoordinatorConfig
      const timestamp = nowIso()
      const input = spaceInput(db, job.space_id, job.question, config.instructions, env.authToken)
      db.prepare(`UPDATE space_coordinator_jobs SET input_refs_json = ?, input_at = ? WHERE id = ? AND state = 'running'`)
        .run(JSON.stringify(input.refs), timestamp, job.id)
      if (!input.refs.length) return finish(job, 'system', '本空间暂无可引用的公开任务记录，未调用模型，也没有派发任务。')
      failure = '协调员未返回有效结果，请检查引擎与模型配置后重试。'
      if (!services.spaces.get(job.space_id).coordinator.enabled) throw new Error(failure)
      const text = await engine.run(config, input.prompt, controller.signal)
      controller.signal.throwIfAborted()
      failure = '答复格式错误或证据不属于本次空间快照，请重试。'
      const report = parseReport(text, input.refs)
      const summary = cleanSpaceText(report.summary, env.authToken, 8000).trim()
      if (!summary || spaceEvidence(db, job.space_id, report.evidenceSeqs, env.authToken).size !== report.evidenceSeqs.length) {
        throw new Error(failure)
      }
      finish(job, 'coordinator', summary, report.evidenceSeqs, `截至 ${timestamp}，仅依据本空间近期公开记录`)
    } catch (error) {
      if (error instanceof CoordinatorBusyError && !controller.signal.aborted) {
        persist(job, () => {
          db.prepare(`UPDATE space_coordinator_jobs SET state = 'queued', available_at = ?, updated_at = ?,
            input_at = NULL, input_refs_json = NULL WHERE id = ? AND state = 'running'`)
            .run(new Date(Date.now() + 1500).toISOString(), nowIso(), job.id)
        })
        return
      }
      finish(job, 'system', controller.signal.aborted ? interrupted : failure, [], undefined, true)
    }
  }

  function tick() {
    if (controller.signal.aborted) return
    for (const retry of pendingWrites.values()) retry()
    const available = 4 - active.size - pendingWrites.size
    if (available <= 0) return
    try {
      const jobs = db.prepare(`SELECT * FROM space_coordinator_jobs WHERE state = 'queued' AND available_at <= ?
        ORDER BY available_at, rowid LIMIT ?`).all(nowIso(), available) as unknown as SpaceJob[]
      for (const job of jobs) {
        const claim = db.prepare(`UPDATE space_coordinator_jobs SET state = 'running', updated_at = ? WHERE id = ? AND state = 'queued'`)
          .run(nowIso(), job.id)
        if (!claim.changes) continue
        changed(job.space_id)
        const done = execute(job).catch(error => logger.error({ err: error, jobId: job.id }, 'Space coordinator persistence failed'))
          .finally(() => active.delete(done))
        active.add(done)
      }
    } catch (error) {
      logger.error({ err: error }, 'Space coordinator queue scan failed')
    }
  }

  const previous = db.prepare(`SELECT * FROM space_coordinator_jobs WHERE state = 'running'`).all() as unknown as SpaceJob[]
  for (const job of previous) finish(job, 'system', interrupted, [], undefined, true)
  const timer = setInterval(tick, 350)
  timer.unref()
  return async () => {
    clearInterval(timer)
    controller.abort()
    await Promise.allSettled(active)
    for (const retry of pendingWrites.values()) retry()
  }
}
