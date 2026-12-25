import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ApiError } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { nowIso } from '../util.js'
import { requireAgentControlContext } from './agent-control-auth.js'
import { withStudioIdempotency } from './http.js'

const statusSchema = z
  .object({
    status: z.enum(['working', 'blocked', 'waiting', 'done']),
    note: z.string().max(1000).optional(),
  })
  .strict()

/** Routes for /studio/agent-control/self, /session/status (collab/browser registered separately). */
export function registerStudioAgentControlRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  app.get(`${prefix}/studio/agent-control/self`, async (request, reply) => {
    const ctx = requireAgentControlContext(request, services.db)
    const sessionRow = ctx.session
    let runId = ctx.runId
    let role: string | null = null
    if (runId) {
      const participant = services.db
        .prepare(
          `SELECT role FROM studio_collab_participants
           WHERE run_id = ? AND session_id = ? AND left_at IS NULL
           LIMIT 1`,
        )
        .get(runId, ctx.sessionId) as { role: string } | undefined
      role = participant?.role ?? null
    } else {
      const participant = services.db
        .prepare(
          `SELECT run_id, role FROM studio_collab_participants
           WHERE session_id = ? AND left_at IS NULL
           ORDER BY joined_at DESC LIMIT 1`,
        )
        .get(ctx.sessionId) as { run_id: string; role: string } | undefined
      if (participant) {
        runId = participant.run_id
        role = participant.role
      }
    }
    const workspaceId = (sessionRow.space_id as string | null | undefined) ?? null
    let session: unknown = null
    try {
      const detail = await services.studioAgentSessions.getSession(ctx.sessionId)
      session = detail?.session ?? null
    } catch {
      session = null
    }
    const permissions = {
      canSend: true,
      canRead: true,
      canReadRun: Boolean(runId && role),
      canSendCollab: Boolean(runId && role && role !== 'observer'),
      canCreateTask: role === 'coordinator' || role === 'worker',
      canUpdateOwnTask: role === 'worker',
      canDispatch: role === 'coordinator',
      canCreateGate: role === 'coordinator' || role === 'worker',
      canResolveGate: role === 'coordinator',
      canUseBrowser: Boolean(workspaceId),
    }
    reply.header('Cache-Control', 'no-store')
    return ok({
      session,
      workspaceId,
      runId,
      role,
      scopes: ctx.scopes,
      permissions,
    })
  })

  app.post(`${prefix}/studio/agent-control/session/status`, async (request, reply) => {
    const ctx = requireAgentControlContext(request, services.db)
    // The shared studio_requests idempotency table is keyed by path; make sure
    // one session cannot replay (and observe) another session's cached result.
    const rawKey = request.headers['idempotency-key']
    const key = Array.isArray(rawKey) ? rawKey[0]?.trim() : rawKey?.trim()
    if (key) {
      const cached = services.db
        .prepare(
          `SELECT response_json FROM studio_requests
           WHERE actor = 'local' AND method = 'POST' AND path = ? AND key = ?`,
        )
        .get(request.url.split('?')[0] ?? request.url, key) as { response_json: string } | undefined
      if (cached) {
        try {
          const parsed = JSON.parse(cached.response_json) as { data?: { sessionId?: unknown } }
          if (typeof parsed?.data?.sessionId === 'string' && parsed.data.sessionId !== ctx.sessionId) {
            throw new ApiError(
              409,
              'IDEMPOTENCY_KEY_REUSED',
              '该 Idempotency-Key 已被其他会话使用。',
              'This Idempotency-Key belongs to a different session.',
              { key },
            )
          }
        } catch (error) {
          if (error instanceof ApiError) throw error
        }
      }
    }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(statusSchema, request.body ?? {})
      const note = body.note?.trim() ? body.note.slice(0, 1000) : undefined
      const now = nowIso()
      const sessionRow = ctx.session
      const participant = ctx.runId
        ? undefined
        : (services.db
            .prepare(
              `SELECT run_id FROM studio_collab_participants
               WHERE session_id = ? AND left_at IS NULL
               ORDER BY joined_at DESC LIMIT 1`,
            )
            .get(ctx.sessionId) as { run_id: string } | undefined)
      const runId = ctx.runId ?? participant?.run_id ?? null
      const payload: Record<string, unknown> = {
        status: body.status,
        ...(note !== undefined ? { note } : {}),
      }
      services.db
        .prepare(
          `INSERT INTO studio_agent_session_events(session_id, kind, role, payload_json, created_at)
           VALUES (?, 'status', 'agent', ?, ?)`,
        )
        .run(ctx.sessionId, JSON.stringify(payload), now)
      services.db
        .prepare('UPDATE studio_agent_sessions SET last_activity_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, ctx.sessionId)
      services.studioEvents.emit(
        'studio.agent.session',
        {
          sessionId: ctx.sessionId,
          status: body.status,
          ...(note !== undefined ? { note: note.slice(0, 200) } : {}),
          updatedAt: now,
        },
        {
          workspaceId: (sessionRow.space_id as string | null | undefined) ?? null,
          runId,
          sessionId: ctx.sessionId,
        },
      )
      return { sessionId: ctx.sessionId, status: body.status }
    })
  })
}
