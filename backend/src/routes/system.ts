import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { cockpitSnapshot } from '../cockpit.js'
import { clampInt } from '../util.js'
import { ok, okCompressed, parseWith, writeSseFrame, matchesSseScope } from './helpers.js'
import { configView } from './types.js'
import type { RelayServices } from './types.js'
import { threadHealth } from '../collaboration/thread-health.js'

export function registerSystemRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {


  app.get('/health', async () => {
    const activeRuns = Number(
      (
        services.db
          .prepare("SELECT COUNT(*) AS count FROM runs WHERE state IN ('running','queued','waiting','paused')")
          .get() as { count: number }
      ).count,
    )
    return ok({
      status: 'nominal',
      uptimeSec: Math.floor((Date.now() - services.startedAtMs) / 1000),
      activeRuns,
      dbOk: true,
    })
  })



  app.get(`${prefix}/health`, async () => {
    let dbOk = true
    let activeRuns = 0
    try {
      const row = services.db
        .prepare("SELECT COUNT(*) AS count FROM runs WHERE state IN ('running','queued','waiting','paused')")
        .get() as { count: number }
      activeRuns = Number(row.count)
    } catch {
      dbOk = false
    }
    const harnesses = services.config.get().harnesses.filter((item) => item.enabled)
    const anyOnline = harnesses.some((item) => item.status === 'online')
    const status = !dbOk || (harnesses.length > 0 && !anyOnline && harnesses.some((item) => item.lastProbeAt !== ''))
      ? 'degraded'
      : 'nominal'
    return ok({
      status,
      uptimeSec: Math.floor((Date.now() - services.startedAtMs) / 1000),
      activeRuns,
      dbOk,
    })
  })



  app.get(`${prefix}/cockpit`, async (request, reply) => {
    const { spaceId } = parseWith(z.object({ spaceId: z.string().trim().min(1).max(128).optional() }), request.query)
    reply.header('Cache-Control', 'no-store')
    return okCompressed(request, reply, cockpitSnapshot(services.db, services.config.get(), spaceId,
      harness => services.runs.coordinatorRunning(harness)))
  })

  app.get(`${prefix}/bootstrap`, async (request, reply) => {
    // Bootstrap feeds the shell on every reconnect. It must stay cheap: use the
    // registered Git snapshot instead of spawning git per repository, and send
    // run summaries; full event/log history is loaded when a drawer opens.
    const projects = await services.projects.list(false)
    const missions = services.missions.list()
    const runs = services.runs.listRuns({ limit: 120, detail: false }).items
    const approvals = services.approvals.list({ state: 'all' }).items
    const config = configView(services.config.get())
    // The global run list is capped. Count occupied slots and queued work in
    // SQLite, not from recent runs or the historical combined `queue` field.
    const capacity = services.db.prepare(`SELECT harness,
      SUM(state = 'running') AS running, SUM(state = 'queued') AS queued
      FROM runs WHERE state IN ('running','queued') GROUP BY harness`).all()
    for (const { harness } of config.harnesses) {
      const coordinatorRunning = services.runs.coordinatorRunning(harness)
      if (!coordinatorRunning) continue
      const item = capacity.find(row => row.harness === harness)
      if (item) {
        item.running = Number(item.running) + coordinatorRunning
        item.coordinatorRunning = coordinatorRunning
      } else {
        capacity.push({ harness, running: coordinatorRunning, queued: 0, coordinatorRunning })
      }
    }
    const ticker = services.events.listTicker(30)
    const inbox = services.collaboration.getInbox('pending')
    const agents = services.agents.list()
    const spaces = services.spaces.list()
    return okCompressed(request, reply, {
      missions,
      runs,
      approvals,
      projects,
      capacity,
      threadHealth: threadHealth(services.db),
      config,
      ticker,
      inbox,
      agents,
      spaces,
    })
  })



  app.get(`${prefix}/ticker`, async (request) => {
    const query = request.query as { limit?: string }
    const limit = clampInt(query.limit, 30, 1, 200)
    return ok({ items: services.events.listTicker(limit) })
  })



  app.get(`${prefix}/events/stream`, async (request, reply) => {
    const query = request.query as {
      missionId?: string
      runId?: string
      conversationId?: string
      after?: string
    }
    const missionId = query.missionId?.trim() || undefined
    const runId = query.runId?.trim() || undefined
    const conversationId = query.conversationId?.trim() || undefined
    const rawLastId = request.headers['last-event-id']
    const lastIdValue = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId
    const cursorValue = lastIdValue ?? query.after
    const afterSeq = cursorValue ? clampInt(cursorValue, 0, 0, Number.MAX_SAFE_INTEGER) : undefined

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(': connected\n\n')

    let lastSentSeq = 0
    // A fresh stream (no Last-Event-ID) still receives the retained history so
    // late subscribers can reconstruct state; reconnects only receive the gap.
    const missed = services.events.replay(afterSeq ?? 0, { missionId, runId, conversationId })
    for (const item of missed) {
      // A fresh console connection restores state from bootstrap and loads
      // run logs through the paginated API; replaying every historical chunk
      // would flood the stream without adding information.
      if (afterSeq === undefined && item.type === 'run.log.chunk') {
        lastSentSeq = Math.max(lastSentSeq, item.seq)
        continue
      }
      writeSseFrame(reply, item.seq, item.type, item.payload)
      lastSentSeq = Math.max(lastSentSeq, item.seq)
    }

    const unsubscribe = services.events.subscribe((event) => {
      if (event.seq <= lastSentSeq) return
      if (!matchesSseScope(event, missionId, runId, conversationId)) return
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      lastSentSeq = event.seq
      writeSseFrame(reply, event.seq, event.type, event.payload)
    })

    const heartbeatSeconds = (() => {
      const enabled = services.config
        .get()
        .harnesses.filter((item) => item.enabled)
        .map((item) => item.heartbeatSec)
        .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
      return enabled.length ? Math.min(...enabled) : 15
    })()
    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      reply.raw.write(': ping\n\n')
    }, heartbeatSeconds * 1000)
    heartbeat.unref?.()

    const cleanup = () => {
      clearInterval(heartbeat)
      unsubscribe()
    }
    request.raw.once('close', cleanup)
    reply.raw.once('close', cleanup)
    reply.raw.once('error', cleanup)
  })
}
