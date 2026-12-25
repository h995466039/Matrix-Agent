import type { FastifyInstance } from 'fastify'
import type { RelayDatabase } from '../db.js'
import { nowIso, parseJson } from '../util.js'
import { ok, writeSseFrame } from '../routes/helpers.js'

export interface StudioEventScope {
  workspaceId?: string | null
  runId?: string | null
  sessionId?: string | null
  browserId?: string | null
}

export interface StudioEventRecord {
  id: number
  type: string
  workspaceId: string | null
  runId: string | null
  sessionId: string | null
  browserId: string | null
  payload: Record<string, unknown>
  createdAt: string
}

export interface StudioEventQuery {
  after?: number
  since?: string
  workspaceId?: string
  runId?: string
  sessionId?: string
  browserId?: string
  types?: string[]
  limit?: number
}

interface StudioEventRow {
  id: number | bigint
  type: string
  workspace_id: string | null
  run_id: string | null
  session_id: string | null
  browser_id: string | null
  payload_json: string
  created_at: string
}

type Listener = (event: StudioEventRecord) => void

const MAX_REPLAY = 500
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function mapEvent(row: StudioEventRow): StudioEventRecord {
  return {
    id: Number(row.id),
    type: row.type,
    workspaceId: row.workspace_id ?? null,
    runId: row.run_id ?? null,
    sessionId: row.session_id ?? null,
    browserId: row.browser_id ?? null,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
  }
}

/**
 * Unified Studio event log (studio_events) plus SSE fan-out. Payloads are
 * intentionally small summaries; large output and secrets must never be
 * written here by callers.
 */
export class StudioEventStore {
  private readonly listeners = new Set<Listener>()

  constructor(private readonly db: RelayDatabase) {}

  emit(
    type: string,
    payload: Record<string, unknown>,
    scope: StudioEventScope = {},
  ): StudioEventRecord {
    const createdAt = nowIso()
    const safePayload = sanitizeEventPayload(payload)
    let id = 0
    try {
      const result = this.db
        .prepare(
          `INSERT INTO studio_events(type, workspace_id, run_id, session_id, browser_id, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          type,
          scope.workspaceId ?? null,
          scope.runId ?? null,
          scope.sessionId ?? null,
          scope.browserId ?? null,
          JSON.stringify(safePayload),
          createdAt,
        )
      id = Number(result.lastInsertRowid)
    } catch {
      // Event logging must never break the primary operation.
      id = 0
    }
    const record: StudioEventRecord = {
      id,
      type,
      workspaceId: scope.workspaceId ?? null,
      runId: scope.runId ?? null,
      sessionId: scope.sessionId ?? null,
      browserId: scope.browserId ?? null,
      payload: safePayload,
      createdAt,
    }
    if (id > 0) {
      for (const listener of this.listeners) {
        try {
          listener(record)
        } catch {
          // listener failures are isolated
        }
      }
    }
    return record
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list(query: StudioEventQuery = {}): {
    items: StudioEventRecord[]
    nextAfter: number
    resyncRequired: boolean
  } {
    const clauses: string[] = []
    const params: Array<string | number> = []
    let after = typeof query.after === 'number' && Number.isFinite(query.after) ? Math.max(0, Math.trunc(query.after)) : 0
    if (query.since) {
      const sinceMs = parseSince(query.since)
      if (sinceMs > 0) {
        clauses.push('created_at >= ?')
        params.push(new Date(sinceMs).toISOString())
      }
    }
    if (query.workspaceId) {
      clauses.push('workspace_id = ?')
      params.push(query.workspaceId)
    }
    if (query.runId) {
      clauses.push('run_id = ?')
      params.push(query.runId)
    }
    if (query.sessionId) {
      clauses.push('session_id = ?')
      params.push(query.sessionId)
    }
    if (query.browserId) {
      clauses.push('browser_id = ?')
      params.push(query.browserId)
    }
    if (query.types && query.types.length > 0) {
      clauses.push(`(${query.types.map(() => 'type = ?').join(' OR ')})`)
      params.push(...query.types)
    }
    const scopeWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(query.limit ?? MAX_REPLAY, MAX_REPLAY))
    let resyncRequired = false

    // Detect unreplayable gaps: older than retention, or more than the replay cap.
    if (after > 0) {
      const cutoff = new Date(Date.now() - RETENTION_MS).toISOString()
      const retentionParams = [...params]
      const retentionClauses = [...clauses]
      retentionClauses.push('id <= ?')
      retentionParams.push(after)
      retentionClauses.push('created_at < ?')
      retentionParams.push(cutoff)
      const pruned = this.db
        .prepare(
          `SELECT 1 AS ok FROM studio_events ${retentionClauses.length ? `WHERE ${retentionClauses.join(' AND ')}` : ''} LIMIT 1`,
        )
        .get(...retentionParams) as { ok: number } | undefined
      if (pruned?.ok) resyncRequired = true
      const afterClauses = [...clauses, 'id > ?']
      const afterParams = [...params, after]
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM studio_events ${afterClauses.length ? `WHERE ${afterClauses.join(' AND ')}` : ''}`,
        )
        .get(...afterParams) as { count: number | bigint }
      if (Number(countRow.count) > MAX_REPLAY) resyncRequired = true
    }
    const pageClauses = [...clauses]
    const pageParams = [...params]
    if (after > 0) {
      pageClauses.push('id > ?')
      pageParams.push(after)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_events ${pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : ''}
         ORDER BY id ASC LIMIT ?`,
      )
      .all(...pageParams, limit) as unknown as StudioEventRow[]
    const items = rows.map(mapEvent)
    const nextAfter = items.length > 0 ? items[items.length - 1]!.id : after
    return { items, nextAfter, resyncRequired }
  }

  prune(retentionDays = 7): void {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
    try {
      this.db.prepare('DELETE FROM studio_events WHERE created_at < ?').run(cutoff)
    } catch {
      // ignore prune failures
    }
  }
}

const SECRET_KEY = /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)/i

/** Shallow secret scrubber for event payloads. */
export function sanitizeEventPayload(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value ?? {})) {
    if (SECRET_KEY.test(key)) continue
    if (typeof entry === 'string') {
      out[key] = entry.length > 4000 ? `${entry.slice(0, 4000)}…` : entry
    } else if (entry === null || typeof entry !== 'object') {
      out[key] = entry
    } else if (Array.isArray(entry)) {
      out[key] = entry.slice(0, 100).map((item) =>
        typeof item === 'string' && item.length > 1000 ? `${item.slice(0, 1000)}…` : item,
      )
    } else {
      out[key] = sanitizeEventPayload(entry as Record<string, unknown>)
    }
  }
  return out
}

function parseSince(raw: string): number {
  const value = raw.trim().toLowerCase()
  const match = /^(\d+(?:\.\d+)?)\s*(m|h|d)$/.exec(value)
  if (match) {
    const amount = Number(match[1])
    const unit = match[2]
    const ms = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return Date.now() - amount * ms
  }
  const parsed = Date.parse(raw)
  if (Number.isFinite(parsed)) return parsed
  return 0
}

export function registerStudioEventRoutes(
  app: FastifyInstance,
  services: { db: RelayDatabase; studioEvents: StudioEventStore },
  prefix: string,
): void {
  app.get(`${prefix}/studio/events`, async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>
    const typesRaw = typeof query.types === 'string' ? query.types : undefined
    return ok(
      services.studioEvents.list({
        ...(query.after !== undefined ? { after: Number(query.after) } : {}),
        ...(typeof query.since === 'string' ? { since: query.since } : {}),
        ...(typeof query.workspaceId === 'string' ? { workspaceId: query.workspaceId } : {}),
        ...(typeof query.runId === 'string' ? { runId: query.runId } : {}),
        ...(typeof query.sessionId === 'string' ? { sessionId: query.sessionId } : {}),
        ...(typeof query.browserId === 'string' ? { browserId: query.browserId } : {}),
        ...(typesRaw ? { types: typesRaw.split(',').map((entry) => entry.trim()).filter(Boolean) } : {}),
        ...(query.limit !== undefined ? { limit: Number(query.limit) } : {}),
      }),
    )
  })

  app.get(`${prefix}/studio/stream`, async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>
    const typesRaw = typeof query.types === 'string' ? query.types : undefined
    const types = typesRaw ? typesRaw.split(',').map((entry) => entry.trim()).filter(Boolean) : []
    const rawLastId = request.headers['last-event-id']
    const lastIdValue = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId
    const cursorRaw = lastIdValue ?? (typeof query.since === 'string' ? query.since : undefined)
    const after = cursorRaw !== undefined && /^\d+$/.test(cursorRaw) ? Number(cursorRaw) : 0
    const scope = {
      ...(typeof query.workspaceId === 'string' ? { workspaceId: query.workspaceId } : {}),
      ...(typeof query.runId === 'string' ? { runId: query.runId } : {}),
      ...(typeof query.sessionId === 'string' ? { sessionId: query.sessionId } : {}),
      ...(typeof query.browserId === 'string' ? { browserId: query.browserId } : {}),
      ...(types.length > 0 ? { types } : {}),
    }

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(': connected\n\n')

    const replay = services.studioEvents.list({ ...scope, after })
    if (replay.resyncRequired) {
      reply.raw.write(
        `event: studio.resync\ndata: ${JSON.stringify({ resyncRequired: true, nextAfter: replay.nextAfter })}\n\n`,
      )
    }
    let lastSent = after
    for (const event of replay.items) {
      const frame = {
        type: event.type,
        id: event.id,
        ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.browserId ? { browserId: event.browserId } : {}),
        payload: event.payload,
        createdAt: event.createdAt,
      }
      writeSseFrame(reply, event.id, event.type, frame)
      lastSent = Math.max(lastSent, event.id)
    }

    const matches = (event: StudioEventRecord): boolean => {
      if (event.id <= lastSent) return false
      if (scope.workspaceId && event.workspaceId && event.workspaceId !== scope.workspaceId) return false
      if (scope.runId && event.runId && event.runId !== scope.runId) return false
      if (scope.sessionId && event.sessionId && event.sessionId !== scope.sessionId) return false
      if (scope.browserId && event.browserId && event.browserId !== scope.browserId) return false
      if (scope.types && scope.types.length > 0 && !scope.types.includes(event.type)) return false
      return true
    }
    const unsubscribe = services.studioEvents.subscribe((event) => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      if (!matches(event)) return
      lastSent = Math.max(lastSent, event.id)
      const frame = {
        type: event.type,
        id: event.id,
        ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.browserId ? { browserId: event.browserId } : {}),
        payload: event.payload,
        createdAt: event.createdAt,
      }
      writeSseFrame(reply, event.id, event.type, frame)
    })
    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      reply.raw.write(': ping\n\n')
    }, 15_000)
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
