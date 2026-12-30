import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RelayDatabase } from '../src/db.js'
import { loadEnvironment } from '../src/env.js'
import { ApiError } from '../src/errors.js'
import { nowIso, parseJson } from '../src/util.js'
import { StudioEventStore } from '../src/studio/events.js'
import { CollabService, DEFAULT_COLLAB_POLICY } from '../src/studio/collab.js'
import type { AgentSessionPort, SessionStateChangeEvent } from '../src/studio/contracts.js'
import { issueSessionControlToken, revokeSessionTokens } from '../src/studio/agent-token.js'
import { createTestApp, makeTempDir } from './helper.js'

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

async function expectApiError(
  fn: () => unknown | Promise<unknown>,
  status: number,
  code: string,
): Promise<any> {
  let captured: any = null
  await assert.rejects(
    async () => {
      await fn()
    },
    (err: any) => {
      captured = err
      assert.equal(err?.statusCode, status, `expected status ${status} but got ${err?.statusCode} (${err?.code}: ${err?.message})`)
      assert.equal(err?.code, code, `expected code ${code} but got ${err?.code} (${err?.message})`)
      return true
    },
  )
  return captured
}

function seedSpace(db: RelayDatabase, id: string, name = id): void {
  const now = nowIso()
  db.prepare(
    `INSERT INTO studio_spaces(id, name, exchange_parent_dir, exchange_dir, version, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, NULL, ?, ?)`,
  ).run(id, name, path.join('C:\\temp', id), path.join('C:\\temp', id, 'exchange'), now, now)
}

function seedSession(
  db: RelayDatabase,
  input: {
    id: string
    spaceId?: string | null
    projectId?: string | null
    agentId?: string
    mode?: 'chat' | 'terminal'
    state?: string
    title?: string
    model?: string | null
    effort?: string | null
    profileId?: string | null
    worktreePath?: string | null
    pid?: number | null
  },
): string {
  const now = nowIso()
  db.prepare(
    `INSERT INTO studio_agent_sessions(
       id, space_id, project_id, worktree_path, agent_id, profile_id, mode, title, state, model, effort, pid, created_at, updated_at, last_activity_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.spaceId ?? null,
    input.projectId ?? null,
    input.worktreePath ?? null,
    input.agentId ?? 'fake-agent',
    input.profileId ?? null,
    input.mode ?? 'chat',
    input.title ?? input.id,
    input.state ?? 'idle',
    input.model ?? null,
    input.effort ?? null,
    input.pid ?? null,
    now,
    now,
    now,
  )
  return input.id
}

class FakeSessionPort implements AgentSessionPort {
  readonly createCalls: any[] = []
  readonly sendCalls: Array<{ sessionId: string; input: any }> = []
  readonly actionCalls: Array<{ sessionId: string; input: any }> = []
  readonly listeners = new Set<(event: SessionStateChangeEvent) => void>()
  failNextCreate: Error | null = null
  failNextSend: any = null
  restartState: string = 'idle'
  private nextId = 1
  private nextMessageId = 1
  private nextOutId = 1

  constructor(private readonly db: RelayDatabase) {}

  private row(sessionId: string): any | null {
    return (this.db.prepare('SELECT * FROM studio_agent_sessions WHERE id = ?').get(sessionId) as any) ?? null
  }

  view(sessionId: string): any {
    const row = this.row(sessionId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'session not found', 'session not found', { sessionId })
    return {
      id: row.id,
      spaceId: row.space_id ?? null,
      projectId: row.project_id ?? null,
      agentId: row.agent_id,
      mode: row.mode,
      state: row.state,
      title: row.title,
      model: row.model ?? null,
      effort: row.effort ?? null,
      profileId: row.profile_id ?? null,
      worktreePath: row.worktree_path ?? null,
      pid: row.pid ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async createSession(input: any): Promise<any> {
    this.createCalls.push(input)
    if (this.failNextCreate) {
      const error = this.failNextCreate
      this.failNextCreate = null
      throw error
    }
    const id = `AGS-FAKE-${String(this.nextId++).padStart(4, '0')}`
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_agent_sessions(
           id, space_id, project_id, worktree_path, agent_id, profile_id, mode, title, state, model, effort, pid, created_at, updated_at, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.spaceId ?? null,
        input.projectId ?? null,
        input.worktreePath ?? `/tmp/fake-worktree/${id}`,
        input.agentId,
        input.profileId ?? null,
        input.mode ?? 'chat',
        input.title ?? '',
        input.model ?? null,
        input.effort ?? null,
        now,
        now,
        now,
      )
    return { session: this.view(id) }
  }

  async sendMessage(sessionId: string, input: any): Promise<any> {
    this.sendCalls.push({ sessionId, input })
    if (this.failNextSend) {
      const error = this.failNextSend
      this.failNextSend = null
      throw error
    }
    const row = this.row(sessionId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'session not found', 'session not found', { sessionId })
    if (['exited', 'failed', 'stopped', 'unknown'].includes(row.state)) {
      throw new ApiError(409, 'AGENT_SESSION_NOT_RUNNING', '会话未运行。', 'Session is not running.', { sessionId })
    }
    const messageId = `AMSG-${String(this.nextMessageId++).padStart(4, '0')}`
    if (row.state === 'idle') {
      const now = nowIso()
      this.db
        .prepare("UPDATE studio_agent_sessions SET state = 'running', updated_at = ?, last_activity_at = ? WHERE id = ?")
        .run(now, now, sessionId)
      return {
        message: { id: messageId, state: 'delivered' },
        state: 'delivered',
        sessionState: 'running',
        idempotentReplay: false,
      }
    }
    return {
      message: { id: messageId, state: 'queued' },
      state: 'queued',
      sessionState: row.state,
      idempotentReplay: false,
    }
  }

  async action(sessionId: string, input: any): Promise<any> {
    this.actionCalls.push({ sessionId, input })
    const row = this.row(sessionId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'session not found', 'session not found', { sessionId })
    if (input.action === 'stop' || input.action === 'close') {
      this.setSessionState(sessionId, 'stopped')
    } else if (input.action === 'restart') {
      this.setSessionState(sessionId, this.restartState)
    }
    return { session: this.view(sessionId), action: input.action, applied: true }
  }

  async getSession(sessionId: string): Promise<any> {
    return { session: this.view(sessionId) }
  }

  getSessionRow(sessionId: string): any | null {
    return this.row(sessionId)
  }

  listSessions(): any {
    return { items: [], nextCursor: null }
  }

  onStateChange(listener: (event: SessionStateChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setSessionState(sessionId: string, state: string): SessionStateChangeEvent {
    const row = this.row(sessionId)
    if (!row) throw new Error(`fake session missing: ${sessionId}`)
    const previousState = row.state
    const now = nowIso()
    this.db
      .prepare('UPDATE studio_agent_sessions SET state = ?, updated_at = ?, last_activity_at = ? WHERE id = ?')
      .run(state, now, now, sessionId)
    const event: SessionStateChangeEvent = {
      sessionId,
      state,
      previousState,
      at: now,
    }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event)
      } catch {
        // ignore listener failures in fake
      }
    }
    return event
  }

  appendAssistantOutput(sessionId: string, body: string): string {
    const id = `AOUT-${String(this.nextOutId++).padStart(4, '0')}`
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_agent_messages(id, session_id, client_request_id, direction, body, attachments_json, state, created_at)
         VALUES (?, ?, ?, 'out', ?, '[]', 'delivered', ?)`,
      )
      .run(id, sessionId, `fake-out-${id}`, body, now)
    return id
  }

  appendSessionEvent(sessionId: string, kind: string, role: string, payload: Record<string, unknown>): number {
    const now = nowIso()
    const result = this.db
      .prepare(
        `INSERT INTO studio_agent_session_events(session_id, kind, role, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, kind, role, JSON.stringify(payload), now)
    return Number(result.lastInsertRowid)
  }
}

interface ServiceHarness {
  root: string
  db: RelayDatabase
  events: StudioEventStore
  sessions: FakeSessionPort
  service: CollabService
  spaceId: string
  close: () => void
}

function createServiceHarness(options: { dispatchTimeoutMs?: number; spaceId?: string } = {}): ServiceHarness {
  const root = makeTempDir('relay-collab-')
  const db = new RelayDatabase(path.join(root, 'relay.db'))
  const events = new StudioEventStore(db)
  const env = loadEnvironment({ env: {}, dataDir: path.join(root, 'data') })
  const sessions = new FakeSessionPort(db)
  const service = new CollabService({
    db,
    env,
    events,
    sessions,
    ...(options.dispatchTimeoutMs !== undefined ? { dispatchTimeoutMs: options.dispatchTimeoutMs } : {}),
  })
  const spaceId = options.spaceId ?? 'SPC-TEST'
  seedSpace(db, spaceId, 'Test Workspace')
  let closed = false
  return {
    root,
    db,
    events,
    sessions,
    service,
    spaceId,
    close: () => {
      if (closed) return
      closed = true
      service.close()
      db.close()
    },
  }
}

function runEvents(db: RelayDatabase, runId: string): any[] {
  const rows = db
    .prepare('SELECT * FROM studio_events WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as any[]
  return rows.map((row) => ({
    id: Number(row.id),
    type: row.type,
    runId: row.run_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    payload: parseJson<Record<string, any>>(row.payload_json, {}),
    payloadRaw: row.payload_json,
    createdAt: row.created_at,
  }))
}

function eventCount(db: RelayDatabase, type: string, predicate?: (payload: any) => boolean): number {
  const rows = db.prepare('SELECT payload_json FROM studio_events WHERE type = ?').all(type) as any[]
  let count = 0
  for (const row of rows) {
    if (!predicate) {
      count += 1
      continue
    }
    const payload = parseJson<Record<string, any>>(row.payload_json, {})
    if (predicate(payload)) count += 1
  }
  return count
}

async function seedBasicRun(
  harness: ServiceHarness,
  options: { withCoordinator?: boolean; coordinatorSessionId?: string; policy?: Record<string, unknown> } = {},
): Promise<{ runId: string; coordId: string; workerId: string }> {
  const { db, service, spaceId } = harness
  const coordId = options.coordinatorSessionId ?? 'AGS-COORD'
  const workerId = 'AGS-WORK'
  seedSession(db, { id: coordId, spaceId, agentId: 'codex', mode: 'chat', state: 'idle', title: 'Coord' })
  seedSession(db, { id: workerId, spaceId, agentId: 'claude', mode: 'chat', state: 'idle', title: 'Worker' })
  const created = await service.createRun(
    {
      spaceId,
      title: 'Test Run',
      goal: 'Ship the fix',
      ...(options.policy ? { policy: options.policy } : {}),
      ...(options.withCoordinator === false ? {} : { coordinatorSessionId: coordId }),
    },
    { kind: 'operator' },
  )
  const runId = created.run.id as string
  if (options.withCoordinator !== false) {
    await service.addParticipant(runId, { sessionId: workerId, role: 'worker' }, { kind: 'operator' })
  }
  return { runId, coordId, workerId }
}

// ---------------------------------------------------------------------------
// Service tests
// ---------------------------------------------------------------------------

test('service: run lifecycle, default policy, optimistic version, participants and reset', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    seedSession(db, { id: 'AGS-COORD', spaceId, agentId: 'codex', state: 'idle' })
    seedSession(db, { id: 'AGS-WORK', spaceId, agentId: 'claude', state: 'idle' })
    seedSession(db, { id: 'AGS-EXTRA', spaceId, agentId: 'gemini', state: 'idle' })
    seedSpace(db, 'SPC-OTHER', 'Other')
    seedSession(db, { id: 'AGS-OTHER', spaceId: 'SPC-OTHER', agentId: 'claude', state: 'idle' })

    const first = await service.createRun({ spaceId, title: 'Run one', goal: 'Goal one' }, { kind: 'operator' })
    assert.equal(first.run.state, 'open')
    assert.equal(first.run.version, 1)
    assert.equal(first.run.createdBy, 'operator')
    assert.deepEqual(first.run.policy, DEFAULT_COLLAB_POLICY)
    assert.equal(first.run.participantCount, 0)
    assert.deepEqual(first.run.taskStats, {
      todo: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      done: 0,
      canceled: 0,
    })
    assert.equal(eventCount(db, 'studio.collab.run', (p) => p.runId === first.run.id && p.action === 'created'), 1)

    const withCoord = await service.createRun(
      { spaceId, title: 'Run with coord', coordinatorSessionId: 'AGS-COORD', policy: { maxParticipants: 2, maxMessageHops: 5 } },
      { kind: 'operator' },
    )
    assert.equal(withCoord.run.coordinatorSessionId, 'AGS-COORD')
    assert.equal(withCoord.run.policy.maxParticipants, 2)
    assert.equal(withCoord.run.policy.maxMessageHops, 5)
    assert.equal(withCoord.run.policy.rateLimitPerMinute, 60)
    assert.equal(withCoord.run.version, 1)
    const detail = service.getRun(withCoord.run.id)
    assert.equal(detail.run.coordinatorSessionId, 'AGS-COORD')
    assert.equal(detail.participants.length, 1)
    assert.equal(detail.participants[0].role, 'coordinator')
    assert.equal(detail.participants[0].agentId, 'codex')
    assert.equal(detail.participants[0].state, 'idle')

    await service.createRun({ spaceId, title: 'Run three' }, { kind: 'operator' })
    const page1 = service.listRuns({ spaceId, limit: 2 })
    assert.equal(page1.items.length, 2)
    assert.ok(page1.nextCursor)
    const page2 = service.listRuns({ spaceId, limit: 2, cursor: page1.nextCursor })
    assert.ok(page2.items.length >= 1)
    const allIds = new Set([...page1.items, ...page2.items].map((item) => item.id))
    assert.equal(allIds.size, page1.items.length + page2.items.length)
    assert.equal(service.listRuns({ spaceId, state: 'open' }).items.length >= 3, true)
    await expectApiError(() => service.listRuns({ state: 'bogus' }), 400, 'VALIDATION_ERROR')

    await expectApiError(
      () => service.updateRun(first.run.id, { title: 'Nope', expectedVersion: 99 }, { kind: 'operator' }),
      409,
      'VERSION_CONFLICT',
    )
    await expectApiError(
      () => service.updateRun(first.run.id, { title: 'Nope' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.updateRun(first.run.id, { policy: { maxParticipants: 0 } }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )
    await expectApiError(
      () => service.updateRun(first.run.id, { policy: { unknownField: true } }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )
    await expectApiError(
      () => service.updateRun(first.run.id, { bogus: 1 }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )
    const updated = await service.updateRun(
      first.run.id,
      { title: 'Renamed', policy: { rateLimitPerMinute: 10 }, state: 'active', expectedVersion: 1 },
      { kind: 'operator' },
    )
    assert.equal(updated.run.title, 'Renamed')
    assert.equal(updated.run.version, 2)
    assert.equal(updated.run.state, 'active')
    assert.equal(updated.run.policy.rateLimitPerMinute, 10)
    assert.equal(updated.run.policy.maxParticipants, 8)

    const completed = await service.updateRun(first.run.id, { state: 'completed', expectedVersion: 2 }, { kind: 'operator' })
    assert.ok(completed.run.closedAt)
    assert.equal(completed.run.version, 3)
    const reopened = await service.updateRun(first.run.id, { state: 'active', expectedVersion: 3 }, { kind: 'operator' })
    assert.equal(reopened.run.closedAt, null)
    assert.equal(reopened.run.version, 4)

    // Participants: cap, cross-space rejection, coordinator assignment, removal.
    await service.addParticipant(first.run.id, { sessionId: 'AGS-COORD', role: 'coordinator' }, { kind: 'operator' })
    const afterCoord = service.getRun(first.run.id)
    assert.equal(afterCoord.run.coordinatorSessionId, 'AGS-COORD')
    await service.addParticipant(first.run.id, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    await expectApiError(
      () => service.addParticipant(first.run.id, { sessionId: 'AGS-OTHER', role: 'worker' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    assert.equal(service.getRun(first.run.id).run.participantCount, 2)
    // The policy-capped run rejects an additional participant once at maxParticipants (2).
    await service.addParticipant(withCoord.run.id, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    await expectApiError(
      () => service.addParticipant(withCoord.run.id, { sessionId: 'AGS-EXTRA', role: 'worker' }, { kind: 'operator' }),
      409,
      'RESOURCE_IN_USE',
    )
    await expectApiError(
      () => service.addParticipant(first.run.id, { sessionId: 'AGS-WORK', role: 'observer' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    const removed = service.removeParticipant(first.run.id, 'AGS-COORD', { kind: 'operator' })
    assert.ok(removed.participant.leftAt)
    assert.equal(service.getRun(first.run.id).run.coordinatorSessionId, null)
    assert.ok(db.prepare('SELECT 1 AS ok FROM studio_agent_sessions WHERE id = ?').get('AGS-COORD'))
    assert.equal(service.getRun(first.run.id).run.participantCount, 1)

    // Reset cancels active tasks/dispatches and marks participants left while retaining history.
    const resetHarnessRun = await service.createRun({ spaceId, title: 'Reset me', coordinatorSessionId: 'AGS-COORD' }, { kind: 'operator' })
    const resetRunId = resetHarnessRun.run.id
    await service.addParticipant(resetRunId, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    const task = service.createTask(resetRunId, { title: 'Reset task', assigneeSessionId: 'AGS-WORK' }, { kind: 'operator' }).task
    const dispatch = await service.createDispatch(
      resetRunId,
      { mode: 'session', recipientSessionId: 'AGS-WORK', taskId: task.id, prompt: 'go' },
      { kind: 'operator' },
    )
    assert.equal(dispatch.dispatch.state, 'running')
    await expectApiError(() => service.resetRun(resetRunId, {}, { kind: 'operator' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.resetRun(resetRunId, { confirm: true }, { kind: 'session', sessionId: 'AGS-WORK' }), 403, 'FORBIDDEN')
    const reset = await service.resetRun(resetRunId, { confirm: true }, { kind: 'operator' })
    assert.equal(reset.canceledTasks, 1)
    assert.equal(reset.canceledDispatches, 1)
    assert.equal(reset.removedParticipants, 2)
    const resetDetail = service.getRun(resetRunId)
    assert.equal(resetDetail.tasks[0].state, 'canceled')
    assert.equal(resetDetail.dispatches[0].state, 'canceled')
    assert.equal(resetDetail.dispatches[0].fenceEpoch, 1)
    assert.ok(resetDetail.dispatches[0].settledAt)
    assert.equal(resetDetail.participants.every((p) => p.leftAt), true)
    assert.equal(eventCount(db, 'studio.collab.run', (p) => p.runId === resetRunId && p.action === 'reset'), 1)
    assert.ok(sessions.sendCalls.length >= 1)
  } finally {
    h.close()
  }
})

test('service: coordinator spawn, reuse worktree mode and failure rollback', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    await expectApiError(() => service.createRun({ spaceId: 'SPC-MISSING', title: 'x' }, { kind: 'operator' }), 404, 'RESOURCE_NOT_FOUND')
    await expectApiError(
      () => service.createRun({ spaceId, title: 'x', startCoordinator: true }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )

    const created = await service.createRun(
      {
        spaceId,
        title: 'Coordinated Run',
        goal: 'Ship it',
        coordinator: {
          agentId: 'codex',
          mode: 'chat',
          model: 'gpt-x',
          effort: 'high',
          profileId: 'PROF-1',
          worktreeMode: 'new',
          title: 'Boss',
          prompt: 'Be thorough',
        },
      },
      { kind: 'operator' },
    )
    assert.ok(created.coordinatorSession)
    assert.equal(created.run.coordinatorSessionId, created.coordinatorSession.id)
    assert.equal(sessions.createCalls.length, 1)
    const call = sessions.createCalls[0]
    assert.equal(call.spaceId, spaceId)
    assert.equal(call.agentId, 'codex')
    assert.equal(call.mode, 'chat')
    assert.equal(call.model, 'gpt-x')
    assert.equal(call.effort, 'high')
    assert.equal(call.profileId, 'PROF-1')
    assert.equal(call.runId, created.run.id)
    assert.equal(call.role, 'coordinator')
    assert.equal(call.dedicatedWorktree, true)
    assert.equal(call.worktreeMode, 'new')
    assert.equal(call.title, 'Boss')
    assert.ok(call.prompt.includes('Coordinated Run'))
    assert.ok(call.prompt.includes('Ship it'))
    assert.ok(call.prompt.includes('Be thorough'))
    assert.ok(call.prompt.includes('matrix collab'))
    assert.equal(call.prompt.includes('RELAY_AUTH_TOKEN'), false)
    const detail = service.getRun(created.run.id)
    assert.equal(detail.participants.length, 1)
    assert.equal(detail.participants[0].sessionId, created.coordinatorSession.id)
    assert.equal(detail.participants[0].role, 'coordinator')

    const reused = await service.createRun(
      { spaceId, title: 'Reuse Run', coordinator: { agentId: 'codex', worktreeMode: 'reuse' } },
      { kind: 'operator' },
    )
    assert.equal(sessions.createCalls[1].dedicatedWorktree, false)
    assert.equal(sessions.createCalls[1].worktreeMode, 'reuse')
    assert.equal(reused.run.coordinatorSessionId, reused.coordinatorSession.id)

    // Failure during session creation rolls the run row and participant back.
    const runsBefore = (db.prepare('SELECT COUNT(*) AS c FROM studio_collab_runs').get() as any).c
    sessions.failNextCreate = new Error('spawn coordinator exploded')
    await assert.rejects(
      () => service.createRun({ spaceId, title: 'Broken Run', coordinator: { agentId: 'codex' } }, { kind: 'operator' }),
      /spawn coordinator exploded/,
    )
    const runsAfter = (db.prepare('SELECT COUNT(*) AS c FROM studio_collab_runs').get() as any).c
    assert.equal(runsAfter, runsBefore)
    const orphanParticipants = db
      .prepare(
        `SELECT COUNT(*) AS c FROM studio_collab_participants p
         LEFT JOIN studio_collab_runs r ON r.id = p.run_id WHERE r.id IS NULL`,
      )
      .get() as any
    assert.equal(Number(orphanParticipants.c), 0)

    // Wrong-workspace coordinator session is rejected and rolled back.
    seedSpace(db, 'SPC-OTHER', 'Other')
    seedSession(db, { id: 'AGS-OTHER', spaceId: 'SPC-OTHER', agentId: 'codex', state: 'idle' })
    await expectApiError(
      () => service.createRun({ spaceId, title: 'Bad coord', coordinatorSessionId: 'AGS-OTHER' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM studio_collab_runs').get() as any).c, runsBefore)
  } finally {
    h.close()
  }
})

test('service: task board permissions, optimistic versions and delete protection', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    seedSession(db, { id: 'AGS-COORD', spaceId, agentId: 'codex' })
    seedSession(db, { id: 'AGS-WORK', spaceId, agentId: 'claude' })
    seedSession(db, { id: 'AGS-WORK2', spaceId, agentId: 'gemini' })
    seedSession(db, { id: 'AGS-OBS', spaceId, agentId: 'pi' })
    seedSession(db, { id: 'AGS-OUT', spaceId, agentId: 'pi' })
    const run = await service.createRun({ spaceId, title: 'Tasks' }, { kind: 'operator' })
    const runId = run.run.id
    await service.addParticipant(runId, { sessionId: 'AGS-COORD', role: 'coordinator' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-WORK2', role: 'worker' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-OBS', role: 'observer' }, { kind: 'operator' })

    const operatorTask = service.createTask(
      runId,
      { title: 'Operator task', description: 'desc', priority: 3, labels: ['api', 'urgent'], assigneeSessionId: 'AGS-WORK' },
      { kind: 'operator' },
    ).task
    assert.equal(operatorTask.state, 'todo')
    assert.equal(operatorTask.version, 1)
    assert.equal(operatorTask.sortOrder, 1)
    assert.equal(operatorTask.createdBy, 'operator')
    assert.deepEqual(operatorTask.labels, ['api', 'urgent'])
    assert.equal(operatorTask.priority, 3)
    const secondTask = service.createTask(runId, { title: 'Second task' }, { kind: 'operator' }).task
    assert.equal(secondTask.sortOrder, 2)

    // Invalid assignee / parent / fields.
    await expectApiError(
      () => service.createTask(runId, { title: 'Bad', assigneeSessionId: 'AGS-OUT' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    await expectApiError(() => service.createTask(runId, { title: 'Bad', parentTaskId: 'CT-missing' }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.createTask(runId, { title: '' }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.createTask(runId, { title: 'x', bogus: 1 }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')

    // Worker task creation per policy and role.
    const workerTask = service.createTask(runId, { title: 'Worker task' }, { kind: 'session', sessionId: 'AGS-WORK' }).task
    assert.equal(workerTask.createdBy, 'session:AGS-WORK')
    await service.updateRun(runId, { policy: { allowWorkerCreateTasks: false } }, { kind: 'operator' })
    await expectApiError(
      () => service.createTask(runId, { title: 'Blocked worker task' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.createTask(runId, { title: 'Observer task' }, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )
    // Coordinator can still create even with worker creation disabled.
    const coordTask = service.createTask(runId, { title: 'Coord task' }, { kind: 'session', sessionId: 'AGS-COORD' }).task
    assert.equal(coordTask.createdBy, 'session:AGS-COORD')

    // Update permissions and versioning.
    await expectApiError(
      () => service.updateTask(operatorTask.id, { description: 'stale', expectedVersion: 9 }, { kind: 'operator' }),
      409,
      'VERSION_CONFLICT',
    )
    const assigned = service.updateTask(operatorTask.id, { description: 'start', expectedVersion: 1 }, { kind: 'operator' }).task
    assert.equal(assigned.version, 2)
    const working = service.updateTask(
      operatorTask.id,
      { state: 'in_progress', description: 'working', expectedVersion: 2 },
      { kind: 'session', sessionId: 'AGS-WORK' },
    ).task
    assert.equal(working.state, 'in_progress')
    assert.equal(working.description, 'working')
    assert.equal(working.version, 3)
    const done = service.updateTask(operatorTask.id, { state: 'done' }, { kind: 'session', sessionId: 'AGS-WORK' }).task
    assert.ok(done.completedAt)
    const review = service.updateTask(operatorTask.id, { state: 'review' }, { kind: 'session', sessionId: 'AGS-WORK' }).task
    assert.equal(review.completedAt, null)
    await expectApiError(
      () => service.updateTask(operatorTask.id, { title: 'Worker rename' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.updateTask(secondTask.id, { state: 'blocked' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.updateTask(operatorTask.id, { state: 'blocked' }, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )
    const coordinated = service.updateTask(
      operatorTask.id,
      { title: 'Coordinator renamed', assigneeSessionId: 'AGS-WORK2' },
      { kind: 'session', sessionId: 'AGS-COORD' },
    ).task
    assert.equal(coordinated.title, 'Coordinator renamed')
    assert.equal(coordinated.assigneeSessionId, 'AGS-WORK2')
    await expectApiError(
      () => service.updateTask(operatorTask.id, { state: 'blocked' }, { kind: 'session', sessionId: 'AGS-WORK' }),
      403,
      'FORBIDDEN',
    )
    const filtered = service.listTasks(runId, { state: 'review' })
    assert.equal(filtered.items.length, 1)
    assert.equal(filtered.items[0].id, operatorTask.id)

    // Delete: operator only; active dispatch protection and force cancellation.
    await expectApiError(() => service.deleteTask(secondTask.id, {}, { kind: 'session', sessionId: 'AGS-COORD' }), 403, 'FORBIDDEN')
    await expectApiError(() => service.deleteTask(secondTask.id, {}, { kind: 'session', sessionId: 'AGS-WORK' }), 403, 'FORBIDDEN')
    const dispatch = await service.createDispatch(
      runId,
      { mode: 'session', recipientSessionId: 'AGS-WORK2', taskId: operatorTask.id, prompt: 'run it' },
      { kind: 'operator' },
    )
    assert.equal(dispatch.dispatch.state, 'running')
    await expectApiError(() => service.deleteTask(operatorTask.id, {}, { kind: 'operator' }), 409, 'RESOURCE_IN_USE')
    const forced = service.deleteTask(operatorTask.id, { force: true }, { kind: 'operator' })
    assert.equal(forced.deleted, true)
    assert.equal(forced.canceledDispatchIds.length, 1)
    assert.equal((service.getDispatch(dispatch.dispatch.id).dispatch as any).state, 'canceled')
    assert.equal(eventCount(db, 'studio.collab.task', (p) => p.taskId === operatorTask.id && p.action === 'deleted'), 1)
    const deleted = service.deleteTask(secondTask.id, {}, { kind: 'operator' })
    assert.equal(deleted.deleted, true)
    await expectApiError(() => service.getTask(secondTask.id), 404, 'RESOURCE_NOT_FOUND')

    // Paused/closed run blocks agent task writes, operator still allowed while paused.
    await service.updateRun(runId, { state: 'paused' }, { kind: 'operator' })
    await expectApiError(
      () => service.createTask(runId, { title: 'Paused worker task' }, { kind: 'session', sessionId: 'AGS-COORD' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    service.createTask(runId, { title: 'Paused operator task' }, { kind: 'operator' })
    await service.updateRun(runId, { state: 'completed' }, { kind: 'operator' })
    await expectApiError(() => service.createTask(runId, { title: 'Closed' }, { kind: 'operator' }), 409, 'INVALID_STATE_TRANSITION')
    assert.ok(sessions.actionCalls.length >= 0)
  } finally {
    h.close()
  }
})

test('service: message delivery, idempotency, reply hops, rate/body limits and targets', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    const { runId, coordId, workerId } = await seedBasicRun(h)
    seedSession(db, { id: 'AGS-WORK2', spaceId, agentId: 'gemini', state: 'idle' })
    seedSession(db, { id: 'AGS-OBS', spaceId, agentId: 'pi', state: 'idle' })
    seedSession(db, { id: 'AGS-OUT', spaceId, agentId: 'pi', state: 'idle' })
    await service.addParticipant(runId, { sessionId: 'AGS-WORK2', role: 'worker' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-OBS', role: 'observer' }, { kind: 'operator' })

    // Direct delivery + idempotent replay.
    const sent = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'hello worker', clientId: 'op-1', deliver: true },
      { kind: 'operator' },
    )
    assert.equal(sent.idempotentReplay, false)
    assert.equal(sent.message.state, 'delivered')
    assert.equal(sent.message.fromKind, 'operator')
    assert.equal(sent.message.toKind, 'session')
    assert.equal(sent.message.toSessionId, workerId)
    assert.equal(sent.delivery.attempted, true)
    assert.equal(sent.delivery.state, 'delivered')
    assert.equal(sent.delivery.targetSessionId, workerId)
    assert.equal(sessions.sendCalls.length, 1)
    const call = sessions.sendCalls[0]!
    assert.equal(call.sessionId, workerId)
    assert.equal(call.input.clientId, `collab:${sent.message.id}`)
    assert.equal(call.input.timing, 'auto')
    assert.ok(call.input.body.includes('hello worker'))
    assert.ok(call.input.body.includes(runId))
    assert.ok(call.input.body.includes(sent.message.id))
    const replay = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'hello worker', clientId: 'op-1', deliver: true },
      { kind: 'operator' },
    )
    assert.equal(replay.idempotentReplay, true)
    assert.equal(replay.message.id, sent.message.id)
    assert.equal(replay.delivery.replayed, true)
    assert.equal(sessions.sendCalls.length, 1)

    // Coordinator target when bound vs shared inbox when absent.
    const toCoord = await service.sendMessage(runId, { kind: 'ask', to: '@coordinator', body: 'status?' }, { kind: 'operator' })
    assert.equal(toCoord.message.toKind, 'coordinator')
    assert.equal(toCoord.message.toSessionId, coordId)
    assert.equal(toCoord.message.state, 'delivered')
    assert.equal(sessions.sendCalls[1]!.sessionId, coordId)
    const runNoCoord = await service.createRun({ spaceId, title: 'No coordinator' }, { kind: 'operator' })
    const shared = await service.sendMessage(
      runNoCoord.run.id,
      { kind: 'ask', to: { kind: 'coordinator' }, body: 'anyone?' },
      { kind: 'operator' },
    )
    assert.equal(shared.message.toSessionId, null)
    assert.equal(shared.message.state, 'queued')
    assert.equal(shared.delivery.reason, 'no_coordinator')

    // Interrupt semantics: coordinator can steer, worker is downgraded to auto.
    await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK2' }, body: 'coord steer', interrupt: true, deliver: true },
      { kind: 'session', sessionId: coordId },
    )
    assert.equal(sessions.sendCalls[sessions.sendCalls.length - 1]!.input.timing, 'steer')
    await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK2' }, body: 'worker steer', interrupt: true, deliver: true },
      { kind: 'session', sessionId: workerId },
    )
    assert.equal(sessions.sendCalls[sessions.sendCalls.length - 1]!.input.timing, 'auto')

    // Broadcast defaults to no delivery and excludes sender from own inbox view.
    const broadcast = await service.sendMessage(
      runId,
      { kind: 'info', to: '@broadcast', body: 'operator broadcast' },
      { kind: 'operator' },
    )
    assert.equal(broadcast.message.toKind, 'broadcast')
    assert.equal(broadcast.message.toSessionId, null)
    assert.equal(broadcast.message.state, 'delivered')
    assert.equal(broadcast.delivery.attempted, false)
    const workerBroadcast = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'broadcast' }, body: 'worker broadcast' },
      { kind: 'session', sessionId: workerId },
    )
    assert.equal(workerBroadcast.message.fromKind, 'session')
    assert.equal(workerBroadcast.message.fromSessionId, workerId)
    assert.equal(workerBroadcast.delivery.attempted, false)
    const workerInbox = service.inbox(workerId, { runId })
    assert.equal(workerInbox.messages.some((m: any) => m.id === broadcast.message.id), true)
    assert.equal(workerInbox.messages.some((m: any) => m.id === workerBroadcast.message.id), false)
    const worker2Inbox = service.inbox('AGS-WORK2', { runId })
    assert.equal(worker2Inbox.messages.some((m: any) => m.id === workerBroadcast.message.id), true)
    const coordInbox = service.inbox(coordId, { runId })
    assert.equal(coordInbox.messages.some((m: any) => m.id === toCoord.message.id), true)

    // Invalid targets / roles.
    await expectApiError(
      () => service.sendMessage(runId, { kind: 'info', to: { kind: 'session', sessionId: 'AGS-OUT' }, body: 'x' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    await expectApiError(
      () => service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'x' }, { kind: 'session', sessionId: 'AGS-OUT' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'x' }, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )

    // Reply marking, hop increments and loop guard.
    await service.addParticipant(runNoCoord.run.id, { sessionId: 'AGS-WORK2', role: 'worker' }, { kind: 'operator' })
    const chainRun = await service.createRun({ spaceId, title: 'Chain', coordinatorSessionId: coordId }, { kind: 'operator' })
    await service.addParticipant(chainRun.run.id, { sessionId: workerId, role: 'worker' }, { kind: 'operator' })
    const rootMsg = await service.sendMessage(
      chainRun.run.id,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'root', deliver: true },
      { kind: 'operator' },
    )
    const reply1 = await service.replyToMessage(chainRun.run.id, rootMsg.message.id, { body: 'reply one' }, { kind: 'session', sessionId: workerId })
    assert.equal(reply1.message.kind, 'reply')
    assert.equal(reply1.message.replyToMessageId, rootMsg.message.id)
    assert.equal(reply1.message.hops, 1)
    assert.equal(reply1.message.toKind, 'coordinator')
    assert.equal(reply1.message.toSessionId, coordId)
    const parentAfter = service.getMessage(chainRun.run.id, rootMsg.message.id).message
    assert.equal(parentAfter.state, 'replied')
    assert.ok(parentAfter.repliedAt)
    const reply2 = await service.replyToMessage(chainRun.run.id, reply1.message.id, { body: 'reply two' }, { kind: 'session', sessionId: coordId })
    assert.equal(reply2.message.hops, 2)
    assert.equal(reply2.message.kind, 'reply')
    assert.equal(reply2.message.toKind, 'session')
    assert.equal(reply2.message.toSessionId, workerId)
    await service.updateRun(chainRun.run.id, { policy: { maxMessageHops: 2 } }, { kind: 'operator' })
    await expectApiError(
      () => service.replyToMessage(chainRun.run.id, reply2.message.id, { body: 'reply three' }, { kind: 'session', sessionId: workerId }),
      409,
      'COLLAB_LOOP_GUARD',
    )
    assert.equal(eventCount(db, 'studio.collab.message', (p) => p.system === true && p.action === 'loop_guard' && p.runId === chainRun.run.id), 1)
    await expectApiError(
      () => service.sendMessage(chainRun.run.id, { kind: 'reply', to: '@coordinator', body: 'no parent' }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )
    await expectApiError(
      () => service.sendMessage(chainRun.run.id, { kind: 'reply', to: '@coordinator', body: 'bad parent', replyTo: 'CMSG-missing' }, { kind: 'operator' }),
      404,
      'RESOURCE_NOT_FOUND',
    )
    await service.updateRun(chainRun.run.id, { policy: { maxMessageHops: 0 } }, { kind: 'operator' })
    const chainRun2 = await service.createRun({ spaceId, title: 'Handoffs', coordinatorSessionId: coordId, policy: { maxMessageHops: 1 } }, { kind: 'operator' })
    await service.addParticipant(chainRun2.run.id, { sessionId: workerId, role: 'worker' }, { kind: 'operator' })
    const handoff1 = await service.sendMessage(
      chainRun2.run.id,
      { kind: 'handoff', to: '@coordinator', body: 'handoff 1', deliver: false },
      { kind: 'session', sessionId: workerId },
    )
    assert.equal(handoff1.message.hops, 1)
    await expectApiError(
      () => service.sendMessage(
        chainRun2.run.id,
        { kind: 'handoff', to: '@coordinator', body: 'handoff 2', replyTo: handoff1.message.id, deliver: false },
        { kind: 'session', sessionId: workerId },
      ),
      409,
      'COLLAB_LOOP_GUARD',
    )

    // Rate limiting (fresh session to keep count clean).
    seedSession(db, { id: 'AGS-RATE', spaceId, agentId: 'claude', state: 'idle' })
    const rateRun = await service.createRun({ spaceId, title: 'Rate', coordinatorSessionId: coordId, policy: { rateLimitPerMinute: 2 } }, { kind: 'operator' })
    await service.addParticipant(rateRun.run.id, { sessionId: 'AGS-RATE', role: 'worker' }, { kind: 'operator' })
    await service.sendMessage(rateRun.run.id, { kind: 'info', to: { kind: 'broadcast' }, body: 'one' }, { kind: 'session', sessionId: 'AGS-RATE' })
    await service.sendMessage(rateRun.run.id, { kind: 'info', to: { kind: 'broadcast' }, body: 'two' }, { kind: 'session', sessionId: 'AGS-RATE' })
    await expectApiError(
      () => service.sendMessage(rateRun.run.id, { kind: 'info', to: { kind: 'broadcast' }, body: 'three' }, { kind: 'session', sessionId: 'AGS-RATE' }),
      429,
      'COLLAB_RATE_LIMITED',
    )
    assert.equal(eventCount(db, 'studio.collab.message', (p) => p.action === 'rate_limited' && p.runId === rateRun.run.id), 1)
    // Operator is not subject to session rate limits.
    await service.sendMessage(rateRun.run.id, { kind: 'info', to: '@broadcast', body: 'operator 1' }, { kind: 'operator' })
    await service.sendMessage(rateRun.run.id, { kind: 'info', to: '@broadcast', body: 'operator 2' }, { kind: 'operator' })
    await service.sendMessage(rateRun.run.id, { kind: 'info', to: '@broadcast', body: 'operator 3' }, { kind: 'operator' })
    await service.updateRun(rateRun.run.id, { policy: { maxMessageBody: 10 } }, { kind: 'operator' })
    await expectApiError(
      () => service.sendMessage(rateRun.run.id, { kind: 'info', to: '@broadcast', body: '01234567890' }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )

    // Offline target stays queued; wake policy restarts and delivers.
    await service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'before offline' }, { kind: 'operator' })
    sessions.setSessionState('AGS-WORK2', 'exited')
    const sendsBefore = sessions.sendCalls.length
    const offline = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK2' }, body: 'are you there?', deliver: true },
      { kind: 'operator' },
    )
    assert.equal(offline.message.state, 'queued')
    assert.equal(offline.delivery.attempted, false)
    assert.equal(offline.delivery.reason, 'session_offline')
    assert.equal(sessions.sendCalls.length, sendsBefore)
    const actionsBefore = sessions.actionCalls.length
    await service.updateRun(runId, { policy: { allowWorkerWakeAgents: true } }, { kind: 'operator' })
    const woke = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK2' }, body: 'wake up', deliver: true },
      { kind: 'operator' },
    )
    assert.equal(sessions.actionCalls.length, actionsBefore + 1)
    assert.equal(sessions.actionCalls[sessions.actionCalls.length - 1]!.input.action, 'restart')
    assert.equal(woke.delivery.attempted, true)
    assert.equal(woke.message.state, 'delivered')

    // Paused blocks agent sends but allows operator; closed blocks everyone.
    await service.updateRun(runId, { state: 'paused' }, { kind: 'operator' })
    await expectApiError(
      () => service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'paused worker' }, { kind: 'session', sessionId: workerId }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    await service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'paused operator' }, { kind: 'operator' })
    await service.updateRun(runId, { state: 'completed' }, { kind: 'operator' })
    await expectApiError(
      () => service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'closed' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )

    // Message listing pagination and filters.
    const listRun = await service.createRun({ spaceId, title: 'Messages list', coordinatorSessionId: coordId }, { kind: 'operator' })
    await service.addParticipant(listRun.run.id, { sessionId: workerId, role: 'worker' }, { kind: 'operator' })
    const m1 = await service.sendMessage(listRun.run.id, { kind: 'info', to: '@broadcast', body: 'm1' }, { kind: 'operator' })
    const m2 = await service.sendMessage(listRun.run.id, { kind: 'ask', to: { kind: 'session', sessionId: workerId }, body: 'm2', deliver: false }, { kind: 'operator' })
    const m3 = await service.sendMessage(listRun.run.id, { kind: 'info', to: '@coordinator', body: 'm3', deliver: false }, { kind: 'operator' })
    const page1 = service.listMessages(listRun.run.id, { limit: 2 })
    assert.equal(page1.items.length, 2)
    assert.ok(page1.nextCursor)
    assert.equal(page1.items[0]!.id, m1.message.id)
    const page2 = service.listMessages(listRun.run.id, { limit: 2, after: page1.nextCursor! })
    assert.equal(page2.items.length, 1)
    assert.equal(page2.items[0]!.id, m3.message.id)
    assert.equal(page2.nextCursor, null)
    assert.equal(service.listMessages(listRun.run.id, { kind: 'ask' }).items[0]!.id, m2.message.id)
    assert.equal(service.listMessages(listRun.run.id, { to: workerId }).items.some((m: any) => m.id === m2.message.id), true)
    assert.equal(service.listMessages(listRun.run.id, { to: '@broadcast' }).items[0]!.id, m1.message.id)
    assert.equal(service.listMessages(listRun.run.id, { after: m1.message.id }).items.length, 2)
    await expectApiError(() => service.listMessages(listRun.run.id, { after: 'CMSG-nope' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.listMessages(listRun.run.id, { kind: 'bogus' }), 400, 'VALIDATION_ERROR')
  } finally {
    h.close()
  }
})

test('service: session dispatch, auto-settle, explicit result, stop/abandon/keep_open/release', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    const { runId, coordId, workerId } = await seedBasicRun(h)
    seedSession(db, { id: 'AGS-OBS', spaceId, agentId: 'pi', state: 'idle' })
    await service.addParticipant(runId, { sessionId: 'AGS-OBS', role: 'observer' }, { kind: 'operator' })
    const task1 = service.createTask(runId, { title: 'Fix bug', description: 'Fix the callback retry bug', assigneeSessionId: workerId }, { kind: 'operator' }).task

    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session', recipientSessionId: workerId, prompt: 'nope' }, { kind: 'session', sessionId: workerId }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session', recipientSessionId: workerId, prompt: 'nope' }, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session' }, { kind: 'operator' }),
      400,
      'VALIDATION_ERROR',
    )
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session', recipientSessionId: 'AGS-OBS' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )

    const first = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task1.id, recipientSessionId: workerId, prompt: 'please fix it', autoSettle: true },
      { kind: 'operator' },
    )
    assert.equal(first.dispatch.state, 'running')
    assert.equal(first.dispatch.mode, 'session')
    assert.equal(first.dispatch.taskId, task1.id)
    assert.equal(first.dispatch.workerSessionId, workerId)
    assert.equal(first.dispatch.recipientSessionId, workerId)
    assert.equal(first.dispatch.fenceEpoch, 0)
    assert.ok(first.dispatch.deliveredAt)
    assert.equal(sessions.sendCalls.length, 1)
    const dispatchCall = sessions.sendCalls[0]!
    assert.equal(dispatchCall.sessionId, workerId)
    assert.equal(dispatchCall.input.clientId, `dispatch:${first.dispatch.id}`)
    assert.ok(dispatchCall.input.body.includes('Fix bug'))
    assert.ok(dispatchCall.input.body.includes('Fix the callback retry bug'))
    assert.ok(dispatchCall.input.body.includes('please fix it'))
    assert.ok(dispatchCall.input.body.includes(first.dispatch.id))
    assert.equal(eventCount(db, 'studio.collab.dispatch', (p) => p.dispatchId === first.dispatch.id && p.action === 'created'), 1)
    const promptMessage = service.listMessages(runId, { to: workerId }).items.find((m: any) => m.clientRequestId === `dispatch:${first.dispatch.id}`)
    assert.ok(promptMessage)
    assert.equal(promptMessage.kind, 'info')
    assert.equal(promptMessage.toSessionId, workerId)

    // Duplicate dispatch on same task and concurrency limit.
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session', taskId: task1.id, recipientSessionId: workerId }, { kind: 'operator' }),
      409,
      'RESOURCE_IN_USE',
    )
    const task2 = service.createTask(runId, { title: 'Second' }, { kind: 'operator' }).task
    await service.updateRun(runId, { policy: { maxActiveDispatches: 1 } }, { kind: 'operator' })
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'session', taskId: task2.id, recipientSessionId: workerId }, { kind: 'operator' }),
      409,
      'RESOURCE_IN_USE',
    )
    await service.updateRun(runId, { policy: { maxActiveDispatches: 4 } }, { kind: 'operator' })

    // Idle without worker activity does not auto-settle.
    sessions.setSessionState(workerId, 'idle')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(service.getDispatch(first.dispatch.id).dispatch.state, 'running')

    // Assistant output + idle settles, summarizes with redaction/truncation, writes system result to coordinator.
    sessions.appendAssistantOutput(workerId, `assistant result: mst_SUPERSECRET12345 fixed ${'x'.repeat(5000)}`)
    sessions.setSessionState(workerId, 'running')
    const sendCountBeforeSettle = sessions.sendCalls.length
    sessions.setSessionState(workerId, 'idle')
    await new Promise((resolve) => setImmediate(resolve))
    const settled = service.getDispatch(first.dispatch.id).dispatch
    assert.equal(settled.state, 'settled')
    assert.ok(settled.settledAt)
    assert.ok(settled.resultMessageId)
    const resultMessage = service.getMessage(runId, settled.resultMessageId).message
    assert.equal(resultMessage.fromKind, 'system')
    assert.equal(resultMessage.toKind, 'coordinator')
    assert.equal(resultMessage.toSessionId, coordId)
    assert.equal(resultMessage.kind, 'result')
    assert.equal(resultMessage.taskId, task1.id)
    assert.ok(resultMessage.body.includes('settled (idle)'))
    assert.ok(resultMessage.body.includes('mst_[redacted]'))
    assert.equal(resultMessage.body.includes('mst_SUPERSECRET12345'), false)
    assert.ok(resultMessage.body.length <= 4096)
    assert.equal(resultMessage.state, 'delivered')
    assert.equal(sessions.sendCalls.length, sendCountBeforeSettle + 1)
    assert.equal(sessions.sendCalls[sessions.sendCalls.length - 1]!.sessionId, coordId)
    assert.equal(eventCount(db, 'studio.collab.dispatch', (p) => p.dispatchId === first.dispatch.id && p.action === 'settled'), 1)
    // Fence: late settlement attempts cannot override settled state.
    const late = await service.settleDispatch(first.dispatch.id, { reason: 'idle', fenceEpoch: 0 })
    assert.equal(late, null)
    sessions.setSessionState(workerId, 'running')
    sessions.setSessionState(workerId, 'idle')
    assert.equal(service.getDispatch(first.dispatch.id).dispatch.state, 'settled')

    // autoSettle:false waits for an explicit result message from the worker.
    sessions.setSessionState(workerId, 'idle')
    const second = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task2.id, recipientSessionId: workerId, prompt: 'second job', autoSettle: false },
      { kind: 'operator' },
    )
    assert.equal(second.dispatch.state, 'running')
    sessions.appendAssistantOutput(workerId, 'working on second')
    sessions.setSessionState(workerId, 'idle')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(service.getDispatch(second.dispatch.id).dispatch.state, 'running')
    const explicitResult = await service.sendMessage(
      runId,
      { kind: 'result', to: '@coordinator', body: 'explicit done for second', deliver: false, taskId: task2.id },
      { kind: 'session', sessionId: workerId },
    )
    assert.equal(explicitResult.idempotentReplay, false)
    const secondSettled = service.getDispatch(second.dispatch.id).dispatch
    assert.equal(secondSettled.state, 'settled')
    assert.ok(secondSettled.resultMessageId)
    const secondResult = service.getMessage(runId, secondSettled.resultMessageId).message
    assert.ok(secondResult.body.includes('explicit done for second'))
    assert.ok(secondResult.body.includes('settled (result)'))
    assert.equal(eventCount(db, 'studio.collab.dispatch', (p) => p.dispatchId === second.dispatch.id && p.action === 'settled'), 1)

    // Fence mismatch and stop behavior.
    const task3 = service.createTask(runId, { title: 'Third' }, { kind: 'operator' }).task
    sessions.setSessionState(workerId, 'idle')
    const third = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task3.id, recipientSessionId: workerId, prompt: 'third job' },
      { kind: 'operator' },
    )
    assert.equal(third.dispatch.state, 'running')
    await expectApiError(
      () => service.dispatchAction(third.dispatch.id, { action: 'stop', fenceEpoch: 99 }, { kind: 'operator' }),
      409,
      'VERSION_CONFLICT',
    )
    await expectApiError(
      () => service.dispatchAction(third.dispatch.id, { action: 'abandon' }, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )
    const actionsBeforeStop = sessions.actionCalls.length
    const stopped = await service.dispatchAction(third.dispatch.id, { action: 'stop', fenceEpoch: 0 }, { kind: 'session', sessionId: workerId })
    assert.equal(stopped.dispatch.state, 'canceled')
    assert.equal(stopped.dispatch.fenceEpoch, 1)
    assert.ok(stopped.dispatch.settledAt)
    assert.equal(stopped.session.state, 'stopped')
    assert.equal(sessions.actionCalls.length, actionsBeforeStop + 1)
    assert.equal(sessions.actionCalls[sessions.actionCalls.length - 1]!.input.action, 'stop')
    assert.equal(eventCount(db, 'studio.collab.dispatch', (p) => p.dispatchId === third.dispatch.id && p.action === 'stopped'), 1)
    await expectApiError(
      () => service.dispatchAction(third.dispatch.id, { action: 'stop' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    // Late session event after stop must not change the fenced dispatch.
    sessions.setSessionState(workerId, 'idle')
    assert.equal(service.getDispatch(third.dispatch.id).dispatch.state, 'canceled')

    // Abandon does not touch the session process and fences the epoch.
    const task4 = service.createTask(runId, { title: 'Fourth' }, { kind: 'operator' }).task
    sessions.setSessionState(workerId, 'idle')
    const fourth = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task4.id, recipientSessionId: workerId, prompt: 'fourth job', autoSettle: false },
      { kind: 'operator' },
    )
    assert.equal(fourth.dispatch.state, 'running')
    const actionsBeforeAbandon = sessions.actionCalls.length
    const abandoned = await service.dispatchAction(fourth.dispatch.id, { action: 'abandon' }, { kind: 'operator' })
    assert.equal(abandoned.dispatch.state, 'abandoned')
    assert.equal(abandoned.dispatch.fenceEpoch, 1)
    assert.equal(sessions.actionCalls.length, actionsBeforeAbandon)
    sessions.setSessionState(workerId, 'failed')
    assert.equal(service.getDispatch(fourth.dispatch.id).dispatch.state, 'abandoned')

    // keep_open and release rules.
    const kept = await service.dispatchAction(second.dispatch.id, { action: 'keep_open' }, { kind: 'operator' })
    assert.equal(kept.dispatch.keepOpen, true)
    await expectApiError(
      () => service.dispatchAction(second.dispatch.id, { action: 'retry' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )

    // Create an active dispatch and ensure release rejects active state.
    sessions.setSessionState(workerId, 'idle')
    const task5 = service.createTask(runId, { title: 'Fifth' }, { kind: 'operator' }).task
    const activeDispatch = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task5.id, recipientSessionId: workerId, prompt: 'active job', autoSettle: false },
      { kind: 'operator' },
    )
    await expectApiError(
      () => service.dispatchAction(activeDispatch.dispatch.id, { action: 'release' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )

    // Release a settled dispatch: closes session, archives summary event, removes worker participant.
    const actionsBeforeRelease = sessions.actionCalls.length
    const released = await service.dispatchAction(first.dispatch.id, { action: 'release' }, { kind: 'operator' })
    assert.equal(released.released, true)
    assert.equal(released.participantReleased, true)
    assert.equal(sessions.actionCalls.length, actionsBeforeRelease + 1)
    assert.equal(sessions.actionCalls[sessions.actionCalls.length - 1]!.sessionId, workerId)
    assert.equal(sessions.actionCalls[sessions.actionCalls.length - 1]!.input.action, 'close')
    const archiveEvent = db
      .prepare("SELECT * FROM studio_agent_session_events WHERE session_id = ? AND kind = 'status' AND role = 'system' ORDER BY id DESC LIMIT 1")
      .get(workerId) as any
    assert.ok(archiveEvent)
    const archivePayload = parseJson<Record<string, any>>(archiveEvent.payload_json, {})
    assert.equal(archivePayload.source, 'collab.release')
    assert.equal(archivePayload.dispatchId, first.dispatch.id)
    assert.ok(typeof archivePayload.summary === 'string')
    assert.match(archivePayload.summary, /assistant result/)
    assert.doesNotMatch(archivePayload.summary, /working on second/)
    assert.equal(archivePayload.summary.includes('mst_SUPERSECRET12345'), false)
    const participant = db
      .prepare('SELECT * FROM studio_collab_participants WHERE run_id = ? AND session_id = ?')
      .get(runId, workerId) as any
    assert.ok(participant.left_at)
    const workers = service.listWorkers({ runId, includeLeft: true })
    const releasedWorker = workers.items.find((item) => item.sessionId === workerId)
    assert.ok(releasedWorker)
    assert.ok(releasedWorker.leftAt)
    assert.equal(service.listWorkers({ runId }).items.some((item) => item.sessionId === workerId), false)
  } finally {
    h.close()
  }
})

test('service: a delayed result cannot settle a replacement dispatch for the same task', async (context) => {
  const h = createServiceHarness()
  context.after(h.close)
  const { service, sessions } = h
  const { runId, coordId, workerId } = await seedBasicRun(h)
  const taskId = service.createTask(runId, { title: 'Retry' }).task.id
  const request = { mode: 'session', recipientSessionId: workerId, taskId }
  const first = await service.createDispatch(runId, request)
  const delivered = Promise.withResolvers<void>()
  const send = sessions.sendMessage.bind(sessions)
  context.mock.method(sessions, 'sendMessage', async (id: string, input: unknown) => {
    if (id === coordId) await delivered.promise
    return send(id, input)
  })
  const report = service.sendMessage(runId, {
    to: '@coordinator', kind: 'result', taskId, body: 'Old result',
  }, { kind: 'session', sessionId: workerId })
  await service.dispatchAction(first.dispatch.id, { action: 'abandon' })
  const replacement = await service.createDispatch(runId, request)
  delivered.resolve()
  await report
  assert.equal(service.getDispatch(first.dispatch.id).dispatch.state, 'abandoned')
  assert.equal(service.getDispatch(replacement.dispatch.id).dispatch.state, 'running')
  assert.equal(service.getDispatch(replacement.dispatch.id).dispatch.resultMessageId, null)
})

test('service: concurrent tasks on one session require task-specific results', async (context) => {
  const h = createServiceHarness()
  context.after(h.close)
  const { service, sessions } = h
  const { runId, workerId } = await seedBasicRun(h)
  async function dispatch(title: string) {
    const taskId = service.createTask(runId, { title }).task.id
    const { dispatch } = await service.createDispatch(runId, { mode: 'session', taskId, recipientSessionId: workerId })
    assert.ok(sessions.sendCalls.at(-1)!.input.body.includes('--kind result --task ' + taskId))
    return dispatch
  }
  const first = await dispatch('First')
  const second = await dispatch('Second')
  const worker = { kind: 'session', sessionId: workerId }
  const result = { to: '@coordinator', kind: 'result', body: 'First task complete', deliver: false }
  await service.sendMessage(runId, result, worker)
  sessions.appendAssistantOutput(workerId, result.body)
  sessions.setSessionState(workerId, 'idle')
  assert.equal(service.getDispatch(first.id).dispatch.state, 'running')
  assert.equal(service.getDispatch(second.id).dispatch.state, 'running')

  await service.sendMessage(runId, { ...result, taskId: first.taskId }, worker)
  assert.equal(service.getDispatch(first.id).dispatch.state, 'settled')
  sessions.setSessionState(workerId, 'idle')
  assert.equal(service.getDispatch(second.id).dispatch.state, 'running')
  await service.settleDispatch(second.id, { reason: 'timeout' })
  const timeout = service.getDispatch(second.id).dispatch
  assert.doesNotMatch(service.getMessage(runId, timeout.resultMessageId).message.body, /First task complete/)
})

test('service: spawn dispatch, failure handling, retry and session failure/unknown states', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    seedSession(db, { id: 'AGS-COORD', spaceId, agentId: 'codex', state: 'idle' })
    db.prepare('INSERT INTO studio_space_members(space_id, project_id, target_json, tree_mode) VALUES (?, ?, ?, ?)').run(
      spaceId,
      'PRJ-1',
      JSON.stringify({ kind: 'agent', id: 'a', version: 1 }),
      'base',
    )
    const created = await service.createRun({ spaceId, title: 'Spawn Run', goal: 'Spawn things', coordinatorSessionId: 'AGS-COORD' }, { kind: 'operator' })
    const runId = created.run.id
    const task1 = service.createTask(runId, { title: 'Spawn task 1', description: 'Do the thing' }, { kind: 'operator' }).task

    const spawned = await service.createDispatch(
      runId,
      {
        mode: 'spawn',
        taskId: task1.id,
        prompt: 'extra instructions',
        autoSettle: true,
        spawn: {
          agentId: 'claude',
          mode: 'chat',
          model: 'model-x',
          effort: 'high',
          profileId: 'PROF-9',
          worktreeMode: 'new',
          title: 'Spawned Worker',
        },
      },
      { kind: 'operator' },
    )
    assert.equal(spawned.dispatch.state, 'running')
    assert.equal(spawned.dispatch.mode, 'spawn')
    assert.equal(spawned.dispatch.workerSessionId, spawned.session.id)
    assert.equal(spawned.dispatch.recipientSessionId, spawned.session.id)
    assert.equal(spawned.dispatch.fenceEpoch, 0)
    assert.ok(spawned.dispatch.deliveredAt)
    assert.equal(sessions.createCalls.length, 1)
    const createInput = sessions.createCalls[0]
    assert.equal(createInput.spaceId, spaceId)
    assert.equal(createInput.projectId, 'PRJ-1')
    assert.equal(createInput.agentId, 'claude')
    assert.equal(createInput.mode, 'chat')
    assert.equal(createInput.model, 'model-x')
    assert.equal(createInput.effort, 'high')
    assert.equal(createInput.profileId, 'PROF-9')
    assert.equal(createInput.runId, runId)
    assert.equal(createInput.role, 'worker')
    assert.equal(createInput.taskId, task1.id)
    assert.equal(createInput.dispatchId, spawned.dispatch.id)
    assert.equal(createInput.dedicatedWorktree, true)
    assert.equal(createInput.worktreeMode, 'new')
    assert.equal(createInput.title, 'Spawned Worker')
    assert.ok(createInput.prompt.includes('Spawn task 1'))
    assert.ok(createInput.prompt.includes('Do the thing'))
    assert.ok(createInput.prompt.includes('extra instructions'))
    assert.ok(createInput.prompt.includes(spawned.dispatch.id))
    assert.ok(createInput.prompt.includes('matrix collab'))
    const workerParticipant = service.getRun(runId).participants.find((p: any) => p.sessionId === spawned.session.id)
    assert.equal(workerParticipant.role, 'worker')
    const assignedTask = service.getTask(task1.id).task
    assert.equal(assignedTask.state, 'in_progress')
    assert.equal(assignedTask.assigneeSessionId, spawned.session.id)
    assert.equal(assignedTask.version, 2)
    assert.equal(eventCount(db, 'studio.collab.task', (p) => p.taskId === task1.id && p.action === 'updated'), 1)

    // Reuse worktree mode.
    const task2 = service.createTask(runId, { title: 'Spawn task 2' }, { kind: 'operator' }).task
    const spawnedReuse = await service.createDispatch(
      runId,
      { mode: 'spawn', taskId: task2.id, spawn: { agentId: 'gemini', mode: 'terminal', worktreeMode: 'reuse' } },
      { kind: 'operator' },
    )
    assert.equal(sessions.createCalls[1].dedicatedWorktree, false)
    assert.equal(sessions.createCalls[1].worktreeMode, 'reuse')
    assert.equal(sessions.createCalls[1].mode, 'terminal')
    assert.equal(spawnedReuse.session.id, spawnedReuse.dispatch.workerSessionId)

    // maxParticipants enforcement before session creation.
    await service.updateRun(runId, { policy: { maxParticipants: 3 } }, { kind: 'operator' })
    const task3 = service.createTask(runId, { title: 'Too many' }, { kind: 'operator' }).task
    const createsBeforeLimit = sessions.createCalls.length
    await expectApiError(
      () => service.createDispatch(runId, { mode: 'spawn', taskId: task3.id, spawn: { agentId: 'codex' } }, { kind: 'operator' }),
      409,
      'RESOURCE_IN_USE',
    )
    assert.equal(sessions.createCalls.length, createsBeforeLimit)
    assert.equal(service.getTask(task3.id).task.assigneeSessionId, null)
    await service.updateRun(runId, { policy: { maxParticipants: 8 } }, { kind: 'operator' })

    // Spawn failure marks dispatch failed and does not touch the task.
    const task4 = service.createTask(runId, { title: 'Will fail' }, { kind: 'operator' }).task
    sessions.failNextCreate = new Error('spawn boom')
    await assert.rejects(
      () => service.createDispatch(runId, { mode: 'spawn', taskId: task4.id, spawn: { agentId: 'claude' } }, { kind: 'operator' }),
      /spawn boom/,
    )
    const failedSpawn = service.listDispatches(runId, { taskId: task4.id }).items[0]
    assert.equal(failedSpawn.state, 'failed')
    assert.ok(failedSpawn.settledAt)
    assert.equal(failedSpawn.workerSessionId, null)
    assert.equal(failedSpawn.error.reason, 'spawn_failed')
    assert.ok(String(failedSpawn.error.message).includes('spawn boom'))
    assert.equal(service.getTask(task4.id).task.state, 'todo')
    assert.equal(service.getTask(task4.id).task.assigneeSessionId, null)
    await expectApiError(
      () => service.dispatchAction(failedSpawn.id, { action: 'retry' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )

    // Session failure transitions: failed -> dispatch failed; unknown -> abandoned.
    sessions.setSessionState(spawned.session.id, 'failed')
    const failedByState = service.getDispatch(spawned.dispatch.id).dispatch
    assert.equal(failedByState.state, 'failed')
    assert.equal(failedByState.error.reason, 'session_failed')
    assert.ok(failedByState.settledAt)
    sessions.setSessionState(spawnedReuse.session.id, 'unknown')
    const abandonedByState = service.getDispatch(spawnedReuse.dispatch.id).dispatch
    assert.equal(abandonedByState.state, 'abandoned')
    assert.equal(abandonedByState.error.reason, 'session_unknown')

    // Retry a failed dispatch that has a worker session: new dispatch, old preserved, task reassigned.
    const task5 = service.createTask(runId, { title: 'Retry task' }, { kind: 'operator' }).task
    const retrySource = await service.createDispatch(
      runId,
      {
        mode: 'spawn',
        taskId: task5.id,
        prompt: 'retry me',
        spawn: { agentId: 'claude', mode: 'chat', model: 'model-y', effort: 'low', profileId: 'PROF-3', title: 'Retry Worker' },
      },
      { kind: 'operator' },
    )
    assert.equal(retrySource.dispatch.state, 'running')
    sessions.setSessionState(retrySource.session.id, 'failed')
    assert.equal(service.getDispatch(retrySource.dispatch.id).dispatch.state, 'failed')
    const retried = await service.dispatchAction(retrySource.dispatch.id, { action: 'retry' }, { kind: 'operator' })
    assert.notEqual(retried.dispatch.id, retrySource.dispatch.id)
    assert.equal(retried.retriedFrom, retrySource.dispatch.id)
    assert.equal(retried.dispatch.state, 'running')
    assert.equal(retried.dispatch.taskId, task5.id)
    assert.equal(service.getDispatch(retrySource.dispatch.id).dispatch.state, 'failed')
    const retryCreate = sessions.createCalls[sessions.createCalls.length - 1]
    assert.equal(retryCreate.agentId, 'claude')
    assert.equal(retryCreate.mode, 'chat')
    assert.equal(retryCreate.model, 'model-y')
    assert.equal(retryCreate.effort, 'low')
    assert.equal(retryCreate.profileId, 'PROF-3')
    assert.equal(retryCreate.projectId, 'PRJ-1')
    assert.equal(retryCreate.worktreeMode, 'new')
    assert.equal(retryCreate.taskId, task5.id)
    assert.equal(retryCreate.runId, runId)
    assert.equal(retryCreate.role, 'worker')
    assert.ok(retryCreate.prompt.includes('retry me'))
    assert.equal(retryCreate.prompt.includes('retry me\n\nretry me'), false)
    const retriedTask = service.getTask(task5.id).task
    assert.equal(retriedTask.assigneeSessionId, retried.dispatch.workerSessionId)
    assert.equal(retriedTask.state, 'in_progress')
    await expectApiError(
      () => service.dispatchAction(retried.dispatch.id, { action: 'retry' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
    sessions.setSessionState(retried.dispatch.workerSessionId, 'exited')
    assert.equal(service.getDispatch(retried.dispatch.id).dispatch.state, 'failed')
    assert.equal(service.getDispatch(retried.dispatch.id).dispatch.error.reason, 'session_exited')

    // Dispatcher permission: allowWorkerDispatch enables workers on a fresh run.
    seedSession(db, { id: 'AGS-DISPATCH-W', spaceId, agentId: 'claude', state: 'idle' })
    const permRun = await service.createRun(
      { spaceId, title: 'Worker dispatch perms', coordinatorSessionId: 'AGS-COORD', policy: { allowWorkerDispatch: true } },
      { kind: 'operator' },
    )
    await service.addParticipant(permRun.run.id, { sessionId: 'AGS-DISPATCH-W', role: 'worker' }, { kind: 'operator' })
    const workerDispatch = await service.createDispatch(
      permRun.run.id,
      { mode: 'session', recipientSessionId: 'AGS-DISPATCH-W', prompt: 'self assign' },
      { kind: 'session', sessionId: 'AGS-DISPATCH-W' },
    )
    assert.equal(workerDispatch.dispatch.state, 'running')
    await service.updateRun(permRun.run.id, { state: 'paused' }, { kind: 'operator' })
    await expectApiError(
      () => service.createDispatch(permRun.run.id, { mode: 'session', recipientSessionId: 'AGS-DISPATCH-W' }, { kind: 'operator' }),
      409,
      'INVALID_STATE_TRANSITION',
    )
  } finally {
    h.close()
  }
})

test('service: dispatch timeout settles automatically and close cleans timers', async () => {
  const h = createServiceHarness({ dispatchTimeoutMs: 40 })
  try {
    const { db, service, spaceId } = h
    seedSession(db, { id: 'AGS-COORD', spaceId, agentId: 'codex', state: 'idle' })
    seedSession(db, { id: 'AGS-WORK', spaceId, agentId: 'claude', state: 'idle' })
    const run = await service.createRun({ spaceId, title: 'Timeout Run', coordinatorSessionId: 'AGS-COORD' }, { kind: 'operator' })
    await service.addParticipant(run.run.id, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    const task = service.createTask(run.run.id, { title: 'Slow task' }, { kind: 'operator' }).task
    const dispatch = await service.createDispatch(
      run.run.id,
      { mode: 'session', taskId: task.id, recipientSessionId: 'AGS-WORK', prompt: 'slow' },
      { kind: 'operator' },
    )
    assert.equal(dispatch.dispatch.state, 'running')
    await delay(120)
    const settled = service.getDispatch(dispatch.dispatch.id).dispatch
    assert.equal(settled.state, 'settled')
    assert.ok(settled.settledAt)
    const result = service.getMessage(run.run.id, settled.resultMessageId).message
    assert.ok(result.body.includes('settled (timeout)'))
    assert.equal(eventCount(db, 'studio.collab.dispatch', (p) => p.dispatchId === dispatch.dispatch.id && p.action === 'settled' && p.reason === 'timeout'), 1)
  } finally {
    // close must clear timers/waiters idempotently
    h.close()
    h.close()
  }
})

test('service: workers listing, bounded redacted worker read and permissions', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    seedSession(db, { id: 'AGS-COORD', spaceId, agentId: 'codex', state: 'idle', title: 'Coord' })
    seedSession(db, {
      id: 'AGS-WORK',
      spaceId,
      agentId: 'claude',
      state: 'idle',
      title: 'Worker 1',
      model: 'model-1',
      worktreePath: '/wt/w1',
      projectId: 'PRJ-1',
      pid: 4321,
    })
    seedSession(db, { id: 'AGS-WORK2', spaceId, agentId: 'gemini', state: 'idle', title: 'Worker 2' })
    seedSession(db, { id: 'AGS-OBS', spaceId, agentId: 'pi', state: 'idle', title: 'Observer' })
    seedSession(db, { id: 'AGS-OUT', spaceId, agentId: 'pi', state: 'idle', title: 'Outsider' })
    seedSession(db, { id: 'AGS-COORD2', spaceId, agentId: 'codex', state: 'idle', title: 'Other Coord' })
    const run = await service.createRun({ spaceId, title: 'Workers', coordinatorSessionId: 'AGS-COORD' }, { kind: 'operator' })
    const runId = run.run.id
    await service.addParticipant(runId, { sessionId: 'AGS-WORK', role: 'worker' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-WORK2', role: 'worker' }, { kind: 'operator' })
    await service.addParticipant(runId, { sessionId: 'AGS-OBS', role: 'observer' }, { kind: 'operator' })
    const otherRun = await service.createRun({ spaceId, title: 'Other', coordinatorSessionId: 'AGS-COORD2' }, { kind: 'operator' })

    const task = service.createTask(runId, { title: 'Worker task' }, { kind: 'operator' }).task
    const dispatch = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task.id, recipientSessionId: 'AGS-WORK', prompt: 'work' },
      { kind: 'operator' },
    )
    const list = service.listWorkers({ runId })
    assert.equal(list.nextCursor, null)
    const w1 = list.items.find((item) => item.sessionId === 'AGS-WORK')
    const w2 = list.items.find((item) => item.sessionId === 'AGS-WORK2')
    assert.ok(w1)
    assert.ok(w2)
    assert.equal(list.items.some((item) => item.sessionId === 'AGS-COORD'), false)
    assert.equal(list.items.some((item) => item.sessionId === 'AGS-OBS'), false)
    assert.equal(w1.runId, runId)
    assert.equal(w1.role, 'worker')
    assert.equal(w1.agentId, 'claude')
    assert.equal(w1.title, 'Worker 1')
    assert.equal(w1.state, 'running')
    assert.equal(w1.mode, 'chat')
    assert.equal(w1.model, 'model-1')
    assert.equal(w1.worktreePath, '/wt/w1')
    assert.equal(w1.pid, 4321)
    assert.equal(w1.currentDispatch.id, dispatch.dispatch.id)
    assert.equal(w1.latestDispatch.id, dispatch.dispatch.id)
    assert.equal(w1.resource.worktreePath, '/wt/w1')
    assert.equal(w1.resource.pid, 4321)
    assert.equal(w1.resource.activeDispatchCount, 1)
    assert.equal(w2.currentDispatch, null)
    assert.equal(w2.latestDispatch, null)
    assert.equal(service.listWorkers({ spaceId }).items.length, 2)
    assert.equal(service.listWorkers({ sessionId: 'AGS-WORK' }).items.length, 1)
    assert.equal(service.getWorker('AGS-WORK').worker.sessionId, 'AGS-WORK')

    // Remove participant -> excluded by default, included with includeLeft.
    service.removeParticipant(runId, 'AGS-WORK2', { kind: 'operator' })
    assert.equal(service.listWorkers({ runId }).items.some((item) => item.sessionId === 'AGS-WORK2'), false)
    const withLeft = service.listWorkers({ runId, includeLeft: true }).items.find((item) => item.sessionId === 'AGS-WORK2')
    assert.ok(withLeft)
    assert.ok(withLeft.leftAt)

    // Worker read: bounded, paginated, redacted.
    const seq1 = sessions.appendSessionEvent('AGS-WORK', 'message', 'assistant', {
      text: `mst_READSECRET12345 Bearer abc.def hello ${'a'.repeat(3000)}`,
    })
    const seq2 = sessions.appendSessionEvent('AGS-WORK', 'tool', 'agent', {
      text: 'run tool password=topsecretvalue',
    })
    const seq3 = sessions.appendSessionEvent('AGS-WORK', 'state', 'system', { state: 'running' })
    const page1 = service.readWorker('AGS-WORK', { limit: 1 }, { kind: 'operator' })
    assert.equal(page1.sessionId, 'AGS-WORK')
    assert.equal(page1.items.length, 1)
    assert.equal(page1.hasMore, true)
    assert.equal(page1.items[0].seq, seq1)
    assert.ok(page1.items[0].summary.length <= 2048)
    assert.equal(page1.items[0].summary.includes('mst_READSECRET12345'), false)
    assert.ok(page1.items[0].summary.includes('mst_[redacted]'))
    assert.equal(page1.items[0].summary.includes('Bearer abc.def'), false)
    assert.equal(page1.nextAfter, seq1)
    const page2 = service.readWorker('AGS-WORK', { after: page1.nextAfter, limit: 10 }, { kind: 'operator' })
    assert.equal(page2.items.length, 2)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.items[0].seq, seq2)
    assert.ok(page2.items[0].summary.includes('[redacted]'))
    assert.equal(page2.items[0].summary.includes('topsecretvalue'), false)
    assert.equal(page2.items[1].seq, seq3)
    assert.equal(page2.items[1].summary, 'running')
    assert.equal(page2.nextAfter, seq3)

    // Permissions: self, coordinator, operator allowed; other worker/observer/other coordinator/outsider denied.
    assert.equal(service.readWorker('AGS-WORK', {}, { kind: 'session', sessionId: 'AGS-WORK' }).items.length, 3)
    assert.equal(service.readWorker('AGS-WORK', {}, { kind: 'session', sessionId: 'AGS-COORD' }).items.length, 3)
    assert.equal(service.readWorker('AGS-WORK', {}, { kind: 'operator' }).items.length, 3)
    await expectApiError(
      () => service.readWorker('AGS-WORK', {}, { kind: 'session', sessionId: 'AGS-WORK2' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.readWorker('AGS-WORK', {}, { kind: 'session', sessionId: 'AGS-OBS' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.readWorker('AGS-WORK', {}, { kind: 'session', sessionId: 'AGS-COORD2' }),
      403,
      'FORBIDDEN',
    )
    await expectApiError(
      () => service.readWorker('AGS-OUT', {}, { kind: 'operator' }),
      404,
      'RESOURCE_NOT_FOUND',
    )
    assert.equal(otherRun.run.id !== runId, true)
  } finally {
    h.close()
  }
})

test('service: gates creation, listing, resolution permissions and policy', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    const { runId, coordId, workerId } = await seedBasicRun(h)
    seedSession(db, { id: 'AGS-OBS', spaceId, agentId: 'pi', state: 'idle' })
    await service.addParticipant(runId, { sessionId: 'AGS-OBS', role: 'observer' }, { kind: 'operator' })
    const task = service.createTask(runId, { title: 'Gate task' }, { kind: 'operator' }).task

    const gate = service.createGate(
      runId,
      { title: 'Need a decision', description: 'pick an option', taskId: task.id, options: ['A', { label: 'B', value: 2 }] },
      { kind: 'operator' },
    ).gate
    assert.equal(gate.state, 'open')
    assert.equal(gate.requestedBySessionId, null)
    assert.deepEqual(gate.options, ['A', { label: 'B', value: 2 }])
    assert.equal(eventCount(db, 'studio.collab.gate', (p) => p.gateId === gate.id && p.action === 'created'), 1)

    const workerGate = service.createGate(runId, { title: 'Worker blocker' }, { kind: 'session', sessionId: workerId }).gate
    assert.equal(workerGate.requestedBySessionId, workerId)
    const coordGate = service.createGate(runId, { title: 'Coord gate' }, { kind: 'session', sessionId: coordId }).gate
    assert.equal(coordGate.requestedBySessionId, coordId)
    await expectApiError(() => service.createGate(runId, { title: 'Observer gate' }, { kind: 'session', sessionId: 'AGS-OBS' }), 403, 'FORBIDDEN')
    await expectApiError(() => service.createGate(runId, { title: 'Bad task', taskId: 'CT-missing' }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.createGate(runId, { title: 'Bad options', options: 'nope' as any }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')
    await expectApiError(() => service.createGate(runId, { title: '' }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')

    const openGates = service.listGates(runId, { state: 'open' })
    assert.equal(openGates.items.length, 3)
    assert.equal(service.listGates(runId, { state: 'resolved' }).items.length, 0)
    await expectApiError(() => service.listGates(runId, { state: 'bogus' }), 400, 'VALIDATION_ERROR')

    // Worker / observer cannot resolve; coordinator only with policy or gate:resolve scope.
    await expectApiError(() => service.resolveGate(gate.id, { resolution: 'A' }, { kind: 'session', sessionId: workerId }), 403, 'FORBIDDEN')
    await expectApiError(() => service.resolveGate(gate.id, { resolution: 'A' }, { kind: 'session', sessionId: 'AGS-OBS', scopes: ['gate:resolve'] }), 403, 'FORBIDDEN')
    await expectApiError(() => service.resolveGate(gate.id, { resolution: 'A' }, { kind: 'session', sessionId: coordId }), 403, 'FORBIDDEN')

    const resolved = service.resolveGate(gate.id, { resolution: 'A', note: 'operator chose A', expectedVersion: 42 }, { kind: 'operator' }).gate
    assert.equal(resolved.state, 'resolved')
    assert.equal(resolved.resolvedBy, 'operator')
    assert.ok(resolved.resolvedAt)
    assert.deepEqual(resolved.resolution, {
      resolution: 'A',
      note: 'operator chose A',
      by: 'operator',
      at: resolved.resolvedAt,
    })
    assert.equal(eventCount(db, 'studio.collab.gate', (p) => p.gateId === gate.id && p.action === 'resolved'), 1)
    await expectApiError(() => service.resolveGate(gate.id, { resolution: 'B' }, { kind: 'operator' }), 409, 'INVALID_STATE_TRANSITION')
    await expectApiError(() => service.resolveGate(workerGate.id, { resolution: '' }, { kind: 'operator' }), 400, 'VALIDATION_ERROR')

    await service.updateRun(runId, { policy: { allowCoordinatorResolveGates: true } }, { kind: 'operator' })
    const coordResolved = service.resolveGate(workerGate.id, { resolution: 'fixed', note: 'ok' }, { kind: 'session', sessionId: coordId }).gate
    assert.equal(coordResolved.state, 'resolved')
    assert.equal(coordResolved.resolvedBy, `session:${coordId}`)
    assert.equal(coordResolved.resolution.by, `session:${coordId}`)

    const scopedGate = service.createGate(runId, { title: 'Scoped gate' }, { kind: 'operator' }).gate
    const scoped = service.resolveGate(scopedGate.id, { resolution: 'go' }, { kind: 'session', sessionId: workerId, scopes: ['gate:resolve'] }).gate
    assert.equal(scoped.state, 'resolved')
    assert.equal(scoped.resolvedBy, `session:${workerId}`)

    // Cross-run gate resolution is rejected.
    const run2 = await service.createRun({ spaceId, title: 'Gate other run' }, { kind: 'operator' })
    const otherGate = service.createGate(run2.run.id, { title: 'Other gate' }, { kind: 'operator' }).gate
    await expectApiError(() => service.resolveGate(otherGate.id, { resolution: 'x' }, { kind: 'session', sessionId: coordId }), 403, 'FORBIDDEN')

    // Paused run blocks agent gate creation but allows operator.
    await service.updateRun(runId, { state: 'paused' }, { kind: 'operator' })
    await expectApiError(() => service.createGate(runId, { title: 'Paused agent gate' }, { kind: 'session', sessionId: workerId }), 409, 'INVALID_STATE_TRANSITION')
    service.createGate(runId, { title: 'Paused operator gate' }, { kind: 'operator' })
    assert.ok(sessions.actionCalls.length >= 0)
  } finally {
    h.close()
  }
})

test('service: inbox snapshots, unread filter and long-poll waits', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId, sessions } = h
    const { runId, coordId, workerId } = await seedBasicRun(h)
    seedSession(db, { id: 'AGS-WORK2', spaceId, agentId: 'gemini', state: 'idle' })
    seedSession(db, { id: 'AGS-OUT', spaceId, agentId: 'pi', state: 'idle' })
    await service.addParticipant(runId, { sessionId: 'AGS-WORK2', role: 'worker' }, { kind: 'operator' })
    const task = service.createTask(runId, { title: 'Inbox task', assigneeSessionId: workerId }, { kind: 'operator' }).task
    const gate = service.createGate(runId, { title: 'Inbox gate' }, { kind: 'operator' }).gate
    const dispatch = await service.createDispatch(
      runId,
      { mode: 'session', taskId: task.id, recipientSessionId: workerId, prompt: 'inbox dispatch' },
      { kind: 'operator' },
    )

    const empty = service.inbox(workerId, { runId })
    assert.equal(empty.sessionId, workerId)
    assert.equal(empty.runId, runId)
    assert.equal(empty.role, 'worker')
    assert.equal(empty.run.id, runId)
    assert.equal(empty.tasks.some((t: any) => t.id === task.id), true)
    assert.equal(empty.gates.some((g: any) => g.id === gate.id), true)
    assert.equal(empty.dispatches.some((d: any) => d.id === dispatch.dispatch.id), true)
    assert.equal(empty.messages.length, 1) // dispatch prompt message row is addressed to the worker
    assert.equal(empty.messages[0].toSessionId, workerId)
    assert.ok(empty.cursor > 0)
    assert.equal(empty.changed, false)
    assert.ok(typeof empty.serverTime === 'string')

    const direct = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'direct to worker', deliver: false },
      { kind: 'operator' },
    )
    const toCoord = await service.sendMessage(
      runId,
      { kind: 'ask', to: { kind: 'coordinator' }, body: 'only coordinator', deliver: false },
      { kind: 'operator' },
    )
    const toOther = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK2' }, body: 'only worker2', deliver: false },
      { kind: 'operator' },
    )
    const bcast = await service.sendMessage(runId, { kind: 'info', to: '@broadcast', body: 'everyone' }, { kind: 'operator' })
    const workerBcast = await service.sendMessage(
      runId,
      { kind: 'info', to: '@broadcast', body: 'from worker' },
      { kind: 'session', sessionId: workerId },
    )
    const workerInbox = service.inbox(workerId, { runId })
    const workerMsgIds = workerInbox.messages.map((m: any) => m.id)
    assert.equal(workerMsgIds.includes(direct.message.id), true)
    assert.equal(workerMsgIds.includes(bcast.message.id), true)
    assert.equal(workerMsgIds.includes(toCoord.message.id), false)
    assert.equal(workerMsgIds.includes(toOther.message.id), false)
    assert.equal(workerMsgIds.includes(workerBcast.message.id), false)
    assert.ok(workerInbox.cursor >= 1)
    assert.equal(workerInbox.changed, false) // no after param

    const coordInbox = service.inbox(coordId, { runId })
    const coordMsgIds = coordInbox.messages.map((m: any) => m.id)
    assert.equal(coordMsgIds.includes(toCoord.message.id), true)
    assert.equal(coordMsgIds.includes(bcast.message.id), true)
    assert.equal(coordMsgIds.includes(direct.message.id), false)
    assert.equal(coordMsgIds.includes(workerBcast.message.id), true)

    // after cursor returns only newer messages.
    const cursor = workerInbox.cursor as number
    const afterFirst = service.inbox(workerId, { runId, after: cursor })
    assert.equal(afterFirst.messages.length, 0)
    assert.equal(afterFirst.changed, false)
    assert.equal(afterFirst.cursor, cursor)
    const newer = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'newer direct', deliver: false },
      { kind: 'operator' },
    )
    const afterNewer = service.inbox(workerId, { runId, after: cursor })
    assert.equal(afterNewer.messages.length, 1)
    assert.equal(afterNewer.messages[0].id, newer.message.id)
    assert.equal(afterNewer.changed, true)
    assert.ok(afterNewer.cursor > cursor)

    // unread filter excludes replied messages.
    const reply = await service.replyToMessage(runId, direct.message.id, { body: 'worker reply' }, { kind: 'session', sessionId: workerId })
    assert.equal(reply.message.kind, 'reply')
    const unreadInbox = service.inbox(workerId, { runId, unread: true })
    assert.equal(unreadInbox.messages.some((m: any) => m.id === direct.message.id), false)
    assert.equal(unreadInbox.messages.some((m: any) => m.id === newer.message.id), true)
    assert.equal(unreadInbox.messages.some((m: any) => m.id === bcast.message.id), true)

    // Long poll: immediate return when new messages exist after cursor.
    const oldCursor = 0
    const immediate = await service.waitForInbox(workerId, { runId, after: oldCursor }, 5)
    assert.equal(immediate.changed, true)
    assert.equal(immediate.timedOut, false)
    assert.ok(immediate.messages.length > 0)

    // Long poll wakes on new message event.
    const baselineCursor = service.inbox(workerId, { runId }).cursor as number
    const waitPromise = service.waitForInbox(workerId, { runId, after: baselineCursor }, 5)
    await delay(30)
    const added = await service.sendMessage(
      runId,
      { kind: 'info', to: { kind: 'session', sessionId: workerId }, body: 'wake message', deliver: false },
      { kind: 'operator' },
    )
    const waitResult = await waitPromise
    assert.equal(waitResult.changed, true)
    assert.equal(waitResult.timedOut, false)
    assert.equal(waitResult.messages.some((m: any) => m.id === added.message.id), true)

    // Long poll wakes on task changes even without messages.
    const taskCursor = service.inbox(workerId, { runId }).cursor as number
    const taskWait = service.waitForInbox(workerId, { runId, after: taskCursor }, 5)
    await delay(30)
    service.updateTask(task.id, { state: 'in_progress' }, { kind: 'operator' })
    const taskWaitResult = await taskWait
    assert.equal(taskWaitResult.changed, true)
    assert.equal(taskWaitResult.messages.length, 0)
    assert.equal(taskWaitResult.tasks.find((t: any) => t.id === task.id).state, 'in_progress')

    // Long poll timeout.
    const timeoutCursor = service.inbox(workerId, { runId }).cursor as number
    const timedOut = await service.waitForInbox(workerId, { runId, after: timeoutCursor }, 0.08)
    assert.equal(timedOut.changed, false)
    assert.equal(timedOut.timedOut, true)

    // Abort signal cancels wait.
    const controller = new AbortController()
    const abortWait = service.waitForInbox(workerId, { runId, after: timeoutCursor }, 5, controller.signal)
    setTimeout(() => controller.abort(), 25)
    const aborted = await abortWait
    assert.equal(aborted.aborted, true)
    assert.equal(aborted.timedOut, true)

    // Wait=0 returns immediately.
    const zero = await service.waitForInbox(workerId, { runId, after: timeoutCursor }, 0)
    assert.equal(zero.timedOut, false)

    // Non-participant / left participant / missing session denied.
    await expectApiError(() => service.inbox('AGS-OUT', { runId }), 403, 'FORBIDDEN')
    await expectApiError(() => service.inbox('AGS-MISSING', { runId }), 404, 'RESOURCE_NOT_FOUND')
    service.removeParticipant(runId, 'AGS-WORK2', { kind: 'operator' })
    await expectApiError(() => service.inbox('AGS-WORK2', { runId }), 403, 'FORBIDDEN')

    // Service close resolves in-flight waits.
    const pending = service.waitForInbox(workerId, { runId, after: timeoutCursor }, 5)
    setTimeout(() => h.service.close(), 20)
    const closed = await pending
    assert.equal(closed.aborted, true)
    assert.ok(sessions.listeners.size >= 0)
  } finally {
    h.close()
  }
})

test('service: event emission summaries are scoped and redacted', async () => {
  const h = createServiceHarness()
  try {
    const { db, service, spaceId } = h
    const { runId } = await seedBasicRun(h)
    const task = service.createTask(runId, { title: 'Event task' }, { kind: 'operator' }).task
    service.updateTask(task.id, { state: 'in_progress' }, { kind: 'operator' })
    service.createGate(runId, { title: 'Event gate' }, { kind: 'operator' })
    await service.sendMessage(
      runId,
      { kind: 'info', to: '@broadcast', body: 'event body mst_EVENTTOKEN123456 Bearer supersecret' },
      { kind: 'operator' },
    )
    const events = runEvents(db, runId)
    const types = new Set(events.map((event) => event.type))
    for (const expected of [
      'studio.collab.run',
      'studio.collab.task',
      'studio.collab.message',
      'studio.collab.gate',
    ]) {
      assert.equal(types.has(expected), true, `missing ${expected}`)
    }
    for (const event of events) {
      assert.equal(event.runId, runId)
      if (event.workspaceId) assert.equal(event.workspaceId, spaceId)
      assert.ok(event.payloadRaw.length < 5000)
      assert.equal(event.payloadRaw.includes('mst_EVENTTOKEN123456'), false)
    }
    const messageEvent = events.find((event) => event.type === 'studio.collab.message' && event.payload.action === 'created')
    assert.ok(messageEvent)
    assert.ok(String(messageEvent.payload.summary).includes('[redacted]'))
    assert.equal(String(messageEvent.payload.summary).includes('supersecret'), false)
  } finally {
    h.close()
  }
})

// ---------------------------------------------------------------------------
// Route tests (real Fastify app via createTestApp / createRelayApp)
// ---------------------------------------------------------------------------

async function api(
  app: any,
  method: string,
  url: string,
  options: { token?: string; idem?: string; payload?: unknown } = {},
): Promise<any> {
  const headers: Record<string, string> = {}
  if (options.token) headers.authorization = `Bearer ${options.token}`
  if (options.idem) headers['idempotency-key'] = options.idem
  return app.inject({
    method,
    url,
    headers,
    ...(options.payload !== undefined ? { payload: options.payload as any } : {}),
  })
}

let idemSeq = 1
function idem(prefix = 'k'): string {
  return `${prefix}-${Date.now()}-${idemSeq++}`
}

test('Collab System One matches current participants, validates adoption and reviews each result once', async (context) => {
  const requests: string[] = []
  const held = Promise.withResolvers<void>()
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    requests.push(body)
    if (body.includes('DELAY')) await held.promise
    const { questions } = JSON.parse(body)
    const answers = Object.fromEntries(Object.keys(questions).map((key) => {
      const choice = key === 'assignee' ? 'a0' : key === 'evidence' ? 'fail' : 'pass'
      const options = Object.keys(questions[key].criteria)
      return [key, { type: 'choice', choice, probabilities: Object.fromEntries(options.map(id => [id, Number(id === choice)])) }]
    }))
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ model: 'multilingual', answers }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    held.resolve()
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const { app, services, close } = await createTestApp(makeTempDir('studio-collab-assist-'))
  context.after(close)
  const db = services.db
  const collab = services.studioCollab
  const spaceId = 'SPACE-COLLAB'
  seedSpace(db, spaceId)
  const config = {
    enabled: true,
    profiles: [{ id: 'test', name: 'Local', preset: 'laya', driver: 'systemone-http-v1', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      model: 'multilingual', credentialSlot: null, timeoutMs: 5000 }],
    defaultBinding: { mode: 'assist', profileId: 'test' }, overrides: [],
  }
  const settings = '/api/v1/studio/settings/system-one'
  const save = async (payload: object) => {
    const result = await api(app, 'PUT', settings, { idem: idem(), payload: { ...config, ...payload } })
    assert.equal(result.statusCode, 200, result.body)
  }
  await save({ expectedVersion: 0 })
  const { run } = await collab.createRun({ spaceId, title: 'Checkout' })
  const path = '/api/v1/studio/collab/runs/' + run.id
  for (const [id, title] of [['client', 'React'], ['server', 'SQL'], ['audit', 'PRIVATE OBSERVER']] as const) {
    seedSession(db, { id, spaceId, title })
    collab.addParticipant(run.id, { sessionId: id, role: id === 'audit' ? 'observer' : 'worker' })
  }
  async function read() {
    const result = await api(app, 'GET', path + '/system-one')
    assert.equal(result.statusCode, 200, result.body)
    return result.json().data
  }
  async function until(check: () => boolean | Promise<boolean>) {
    for (let retry = 0; retry < 120; retry++) {
      if (await check()) return
      await delay(30)
    }
    assert.fail('Expected System One event did not arrive')
  }
  const secret = crypto.randomUUID()
  const { task } = collab.createTask(run.id, { title: 'React checkout', description: 'token=' + secret })
  await until(async () => (await read()).assignments[0]?.status === 'completed')
  const match = (await read()).assignments[0]
  assert.equal(match.sessionId, 'client')
  assert.equal(match.candidates.length, 2)
  assert.equal(match.probability, 1)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0]!, /PRIVATE OBSERVER/)
  assert.equal(requests[0]!.includes(secret), false)
  const send = context.mock.method(services.studioAgentSessions, 'sendMessage', async () => ({ state: 'delivered' }))
  const payload = { mode: 'session', taskId: task.id, recipientSessionId: 'client', recommendationId: match.id }
  const wrong = await api(app, 'POST', path + '/dispatches', { idem: idem(), payload: { ...payload, recipientSessionId: 'server' } })
  assert.equal(wrong.statusCode, 409)
  assert.equal(send.mock.calls.length, 0)
  const key = idem()
  for (let i = 0; i < 2; i++) {
    const delivery = await api(app, 'POST', path + '/dispatches', { idem: key, payload })
    assert.equal(delivery.statusCode, 201, delivery.body)
  }
  assert.equal(send.mock.calls.length, 1)
  assert.equal(collab.getTask(task.id).task.assigneeSessionId, 'client')
  assert.equal((await read()).assignments.length, 0)
  await collab.sendMessage(run.id, { kind: 'result', taskId: task.id, body: 'Checkout changed', to: '@coordinator', deliver: false },
    { kind: 'session', sessionId: 'client' })
  collab.updateTask(task.id, { state: 'done' })
  await until(async () => (await read()).reviews[0]?.status === 'completed')
  const assessment = (await read()).reviews[0]
  assert.equal(assessment.finding, 'indirect')
  assert.equal(assessment.checks.length, 3)
  assert.equal(requests.length, 2)
  assert.match(requests[1]!, /Checkout changed/)
  collab.updateTask(task.id, { state: 'in_progress' })
  assert.equal((await read()).reviews.length, 0)
  collab.updateTask(task.id, { state: 'done' })
  await until(async () => (await read()).reviews[0]?.finding === 'missing')
  assert.equal((await read()).reviews[0].model, null)
  const child = collab.createTask(run.id, { title: 'Verify', parentTaskId: task.id, assigneeSessionId: 'server' }).task
  collab.updateTask(child.id, { state: 'done' })
  await until(async () => (await read()).reviews.some((r: any) => r.taskId === child.id && r.finding === 'missing'))
  assert.equal(requests.length, 2)
  const delayed = collab.createTask(run.id, { title: 'DELAY React' }).task
  await until(() => requests.length === 3)
  collab.removeParticipant(run.id, 'client')
  held.resolve()
  await until(async () => (await read()).assignments.some((a: any) => a.taskId === delayed.id && a.sessionId === 'server'))
  assert.equal((await read()).assignments.length, 1)
  await save({ expectedVersion: 1, overrides: [{ scopeKey: 'studio:' + spaceId, mode: 'observe', profileId: 'test' }] })
  collab.createTask(run.id, { title: 'Observe only' })
  await until(() => requests.some(request => request.includes('Observe only')))
  assert.equal((await read()).mode, 'observe')
  assert.deepEqual((await read()).assignments, [])
  await save({ expectedVersion: 2, enabled: false })
  const previous = requests.length
  collab.createTask(run.id, { title: 'Disabled' })
  assert.equal((await read()).mode, 'off')
  assert.equal(requests.length, previous)
  await until(() => !db.prepare("SELECT 1 FROM studio_system_one_collab WHERE status='pending'").get())

  await save({ expectedVersion: 3 })
  const another = (await collab.createRun({ spaceId, title: 'Parallel work' })).run
  for (const sessionId of ['client', 'server']) collab.addParticipant(another.id, { sessionId, role: 'worker' })
  const first = collab.createTask(another.id, { title: 'React form', labels: ['forms'] }).task
  const second = collab.createTask(another.id, { title: 'React validation' }).task
  const matches = () => services.systemOne.collab.preview(another.id).assignments
  await until(() => matches().filter((a) => a.sessionId === 'client').length === 2)
  const accepted = matches().find((a) => a.taskId === first.id)!
  const old = matches().find((a) => a.taskId === second.id)!
  const delivery = await collab.createDispatch(another.id, {
    mode: 'session', taskId: first.id, recipientSessionId: 'client', recommendationId: accepted.id,
  })
  await until(() => matches().some((a) => a.taskId === second.id && a.sessionId === 'server'))
  assert.throws(() => services.systemOne.collab.assertAssignment(another.id, second.id, 'client', old.id), ApiError)
  await collab.settleDispatch(delivery.dispatch.id, { summary: 'Form tests passed.' })
  collab.updateTask(first.id, { state: 'done' })
  await until(() => matches().some((a) => a.taskId === second.id && a.sessionId === 'client'
    && a.candidates[0]?.skills.includes('forms') === true))
})

test('routes: operator API, idempotency, auth isolation and agent-control permissions (no-auth mode)', async () => {
  const root = makeTempDir('relay-collab-routes-')
  const instance = await createTestApp(root)
  const app = instance.app
  const db = instance.services.db
  try {
    seedSpace(db, 'SPC-ROUTE', 'Route Space')
    seedSpace(db, 'SPC-OTHER', 'Other Space')
    seedSession(db, { id: 'AGS-COORD', spaceId: 'SPC-ROUTE', agentId: 'codex', state: 'exited', title: 'Coord' })
    seedSession(db, { id: 'AGS-COORD2', spaceId: 'SPC-ROUTE', agentId: 'codex', state: 'exited', title: 'Coord 2' })
    seedSession(db, { id: 'AGS-WORK', spaceId: 'SPC-ROUTE', agentId: 'claude', state: 'exited', title: 'Worker' })
    seedSession(db, { id: 'AGS-OUT', spaceId: 'SPC-OTHER', agentId: 'claude', state: 'exited', title: 'Outsider' })

    // Writes require Idempotency-Key.
    const noKey = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      payload: { spaceId: 'SPC-ROUTE', title: 'No key' },
    })
    assert.equal(noKey.statusCode, 400)
    assert.equal(noKey.json().error.code, 'VALIDATION_ERROR')

    const key = idem('run')
    const created = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      idem: key,
      payload: { spaceId: 'SPC-ROUTE', title: 'Route Run', goal: 'Route goal' },
    })
    assert.equal(created.statusCode, 201, created.body)
    const run = created.json().data.run
    assert.equal(run.state, 'open')
    assert.deepEqual(run.policy, DEFAULT_COLLAB_POLICY)
    const runId = run.id as string
    const replay = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      idem: key,
      payload: { spaceId: 'SPC-ROUTE', title: 'Route Run', goal: 'Route goal' },
    })
    assert.equal(replay.statusCode, 201)
    assert.equal(replay.json().data.run.id, runId)
    const reused = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      idem: key,
      payload: { spaceId: 'SPC-ROUTE', title: 'Different body' },
    })
    assert.equal(reused.statusCode, 409)
    assert.equal(reused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

    // Participants: coordinator + worker + wrong workspace rejection.
    const addCoord = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/participants`, {
      idem: idem('part'),
      payload: { sessionId: 'AGS-COORD', role: 'coordinator' },
    })
    assert.equal(addCoord.statusCode, 201, addCoord.body)
    assert.equal(addCoord.json().data.participant.role, 'coordinator')
    const addWorker = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/participants`, {
      idem: idem('part'),
      payload: { sessionId: 'AGS-WORK', role: 'worker' },
    })
    assert.equal(addWorker.statusCode, 201, addWorker.body)
    const addWrongSpace = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/participants`, {
      idem: idem('part'),
      payload: { sessionId: 'AGS-OUT', role: 'worker' },
    })
    assert.equal(addWrongSpace.statusCode, 409)
    assert.equal(addWrongSpace.json().error.code, 'INVALID_STATE_TRANSITION')

    const runDetail = await api(app, 'GET', `/api/v1/studio/collab/runs/${runId}`)
    assert.equal(runDetail.statusCode, 200)
    assert.equal(runDetail.json().data.run.coordinatorSessionId, 'AGS-COORD')
    assert.equal(runDetail.json().data.participants.length, 2)
    const listedRuns = await api(app, 'GET', '/api/v1/studio/collab/runs?spaceId=SPC-ROUTE&state=open')
    assert.equal(listedRuns.statusCode, 200)
    assert.equal(listedRuns.json().data.items.some((item: any) => item.id === runId), true)

    // PATCH run policy / version conflict.
    const patched = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      idem: idem('patch'),
      payload: { title: 'Renamed Route Run', expectedVersion: 2 },
    })
    assert.equal(patched.statusCode, 200, patched.body)
    assert.equal(patched.json().data.run.title, 'Renamed Route Run')
    assert.equal(patched.json().data.run.version, 3)
    const stalePatch = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      idem: idem('patch'),
      payload: { title: 'Stale', expectedVersion: 2 },
    })
    assert.equal(stalePatch.statusCode, 409)
    assert.equal(stalePatch.json().error.code, 'VERSION_CONFLICT')
    const policyPatch = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      idem: idem('patch'),
      payload: { policy: { maxMessageHops: 6 } },
    })
    assert.equal(policyPatch.statusCode, 200)
    assert.equal(policyPatch.json().data.run.policy.maxMessageHops, 6)

    // Tasks via both routes.
    const taskCreate = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/tasks`, {
      idem: idem('task'),
      payload: { title: 'Route task', priority: 2, assigneeSessionId: 'AGS-WORK' },
    })
    assert.equal(taskCreate.statusCode, 201, taskCreate.body)
    const task = taskCreate.json().data.task
    assert.equal(task.state, 'todo')
    const taskCreate2 = await api(app, 'POST', '/api/v1/studio/collab/tasks', {
      idem: idem('task'),
      payload: { runId, title: 'Route task 2' },
    })
    assert.equal(taskCreate2.statusCode, 201, taskCreate2.body)
    const task2 = taskCreate2.json().data.task
    const taskList = await api(app, 'GET', `/api/v1/studio/collab/runs/${runId}/tasks?state=todo`)
    assert.equal(taskList.statusCode, 200)
    assert.equal(taskList.json().data.items.length, 2)
    const taskPatch = await api(app, 'PATCH', `/api/v1/studio/collab/tasks/${task.id}`, {
      idem: idem('task-patch'),
      payload: { state: 'in_progress', expectedVersion: 1 },
    })
    assert.equal(taskPatch.statusCode, 200, taskPatch.body)
    assert.equal(taskPatch.json().data.task.state, 'in_progress')
    const taskShow = await api(app, 'GET', `/api/v1/studio/collab/tasks/${task.id}`)
    assert.equal(taskShow.statusCode, 200)
    assert.equal(taskShow.json().data.task.id, task.id)
    const taskDelete = await api(app, 'DELETE', `/api/v1/studio/collab/tasks/${task2.id}`, { idem: idem('task-del') })
    assert.equal(taskDelete.statusCode, 200, taskDelete.body)
    assert.equal(taskDelete.json().data.deleted, true)

    // Gates.
    const gateCreate = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/gates`, {
      idem: idem('gate'),
      payload: { title: 'Route gate', description: 'decide', taskId: task.id, options: ['yes', 'no'] },
    })
    assert.equal(gateCreate.statusCode, 201, gateCreate.body)
    const gate = gateCreate.json().data.gate
    const gatesList = await api(app, 'GET', `/api/v1/studio/collab/runs/${runId}/gates?state=open`)
    assert.equal(gatesList.statusCode, 200)
    assert.equal(gatesList.json().data.items.some((g: any) => g.id === gate.id), true)
    const gateResolve = await api(app, 'POST', `/api/v1/studio/collab/gates/${gate.id}/resolve`, {
      idem: idem('gate-resolve'),
      payload: { resolution: 'yes', note: 'operator' },
    })
    assert.equal(gateResolve.statusCode, 200, gateResolve.body)
    assert.equal(gateResolve.json().data.gate.state, 'resolved')

    // Operator message + dispatch routes (offline worker session stays queued; no real CLI spawn).
    const opMessage = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/messages`, {
      idem: idem('msg'),
      payload: { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK' }, body: 'operator hello' },
    })
    assert.equal(opMessage.statusCode, 201, opMessage.body)
    const opMsg = opMessage.json().data.message
    assert.equal(opMsg.state, 'queued') // session state is exited in this route fixture
    const messagesList = await api(app, 'GET', `/api/v1/studio/collab/runs/${runId}/messages`)
    assert.equal(messagesList.statusCode, 200)
    assert.equal(messagesList.json().data.items.some((m: any) => m.id === opMsg.id), true)
    const dispatchCreate = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/dispatches`, {
      idem: idem('dispatch'),
      payload: { mode: 'session', recipientSessionId: 'AGS-WORK', taskId: task.id, prompt: 'route dispatch' },
    })
    assert.equal(dispatchCreate.statusCode, 201, dispatchCreate.body)
    const dispatch = dispatchCreate.json().data.dispatch
    assert.equal(dispatch.state, 'queued')
    const dispatchKeep = await api(app, 'POST', `/api/v1/studio/collab/dispatches/${dispatch.id}/actions`, {
      idem: idem('dispatch-act'),
      payload: { action: 'keep_open' },
    })
    assert.equal(dispatchKeep.statusCode, 200, dispatchKeep.body)
    assert.equal(dispatchKeep.json().data.dispatch.keepOpen, true)
    const dispatchStop = await api(app, 'POST', `/api/v1/studio/collab/dispatches/${dispatch.id}/actions`, {
      idem: idem('dispatch-act'),
      payload: { action: 'stop' },
    })
    assert.equal(dispatchStop.statusCode, 200, dispatchStop.body)
    assert.equal(dispatchStop.json().data.dispatch.state, 'canceled')
    assert.equal(dispatchStop.json().data.dispatch.fenceEpoch, 1)
    const dispatchesList = await api(app, 'GET', `/api/v1/studio/collab/runs/${runId}/dispatches`)
    assert.equal(dispatchesList.statusCode, 200)
    assert.equal(dispatchesList.json().data.items.length, 1)
    const workersList = await api(app, 'GET', `/api/v1/studio/collab/workers?runId=${runId}`)
    assert.equal(workersList.statusCode, 200, workersList.body)
    assert.equal(workersList.json().data.items.some((w: any) => w.sessionId === 'AGS-WORK'), true)
    const workerRead = await api(app, 'GET', `/api/v1/studio/collab/workers/AGS-WORK/read`)
    assert.equal(workerRead.statusCode, 200)
    assert.equal(workerRead.json().data.sessionId, 'AGS-WORK')

    // Run reset route.
    const resetBad = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/reset`, {
      idem: idem('reset'),
      payload: { confirm: false },
    })
    assert.equal(resetBad.statusCode, 400)
    const reset = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/reset`, {
      idem: idem('reset'),
      payload: { confirm: true },
    })
    assert.equal(reset.statusCode, 200, reset.body)
    assert.equal(reset.json().data.canceledDispatches, 0) // dispatch was already canceled
    assert.ok(reset.json().data.removedParticipants >= 2)

    // Session token on operator API -> 403.
    const workerToken = issueSessionControlToken(db, { sessionId: 'AGS-WORK', runId }).rawToken
    const sessionOnOperator = await api(app, 'GET', '/api/v1/studio/collab/runs', { token: workerToken })
    assert.equal(sessionOnOperator.statusCode, 403)
    assert.equal(sessionOnOperator.json().error.code, 'FORBIDDEN')
    const sessionWriteOperator = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      token: workerToken,
      idem: idem('denied'),
      payload: { spaceId: 'SPC-ROUTE', title: 'Denied' },
    })
    assert.equal(sessionWriteOperator.statusCode, 403)

    // Operator token/absence on agent-control -> 401.
    const noTokenAgent = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox')
    assert.equal(noTokenAgent.statusCode, 401)
    const bogusTokenAgent = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox', { token: 'not-a-session-token' })
    assert.equal(bogusTokenAgent.statusCode, 401)

    // Need a fresh active run for agent-control tests (first run was reset, participants left).
    const run2 = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      idem: idem('run2'),
      payload: { spaceId: 'SPC-ROUTE', title: 'Agent Control Run', coordinatorSessionId: 'AGS-COORD' },
    })
    assert.equal(run2.statusCode, 201, run2.body)
    const run2Id = run2.json().data.run.id
    await api(app, 'POST', `/api/v1/studio/collab/runs/${run2Id}/participants`, {
      idem: idem('part'),
      payload: { sessionId: 'AGS-WORK', role: 'worker' },
    })
    const coordToken = issueSessionControlToken(db, { sessionId: 'AGS-COORD', runId: run2Id }).rawToken
    const workerToken2 = issueSessionControlToken(db, { sessionId: 'AGS-WORK', runId: run2Id }).rawToken

    const inbox = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox?wait=0', { token: workerToken2 })
    assert.equal(inbox.statusCode, 200, inbox.body)
    assert.equal(inbox.json().data.runId, run2Id)
    assert.equal(inbox.json().data.role, 'worker')
    assert.ok(Array.isArray(inbox.json().data.tasks))

    // Worker creates and updates own task; cannot update an unassigned task.
    const agentTaskRes = await api(app, 'POST', '/api/v1/studio/agent-control/collab/tasks', {
      token: workerToken2,
      idem: idem('agent-task'),
      payload: { title: 'Worker route task', assigneeSessionId: 'AGS-WORK' },
    })
    assert.equal(agentTaskRes.statusCode, 201, agentTaskRes.body)
    const agentTask = agentTaskRes.json().data.task
    assert.equal(agentTask.createdBy, 'session:AGS-WORK')
    const agentTaskPatch = await api(app, 'PATCH', `/api/v1/studio/agent-control/collab/tasks/${agentTask.id}`, {
      token: workerToken2,
      idem: idem('agent-task-patch'),
      payload: { state: 'in_progress', description: 'progress' },
    })
    assert.equal(agentTaskPatch.statusCode, 200, agentTaskPatch.body)
    assert.equal(agentTaskPatch.json().data.task.state, 'in_progress')
    const otherTaskRes = await api(app, 'POST', `/api/v1/studio/collab/runs/${run2Id}/tasks`, {
      idem: idem('op-task'),
      payload: { title: 'Unassigned task' },
    })
    const otherTask = otherTaskRes.json().data.task
    const forbiddenPatch = await api(app, 'PATCH', `/api/v1/studio/agent-control/collab/tasks/${otherTask.id}`, {
      token: workerToken2,
      idem: idem('agent-task-patch'),
      payload: { state: 'done' },
    })
    assert.equal(forbiddenPatch.statusCode, 403)
    assert.equal(forbiddenPatch.json().error.code, 'FORBIDDEN')
    const forbiddenCreate = await api(app, 'PATCH', `/api/v1/studio/agent-control/collab/tasks/${otherTask.id}`, {
      token: workerToken2,
      idem: idem('agent-task-patch'),
      payload: { title: 'rename' },
    })
    assert.equal(forbiddenCreate.statusCode, 403)

    // Worker dispatch denied by default; coordinator allowed (offline recipient -> queued).
    const workerDispatch = await api(app, 'POST', '/api/v1/studio/agent-control/collab/dispatches', {
      token: workerToken2,
      idem: idem('agent-dispatch'),
      payload: { mode: 'session', recipientSessionId: 'AGS-WORK', prompt: 'nope' },
    })
    assert.equal(workerDispatch.statusCode, 403)
    const coordDispatch = await api(app, 'POST', '/api/v1/studio/agent-control/collab/dispatches', {
      token: coordToken,
      idem: idem('agent-dispatch'),
      payload: { mode: 'session', recipientSessionId: 'AGS-WORK', taskId: otherTask.id, prompt: 'coord dispatch' },
    })
    assert.equal(coordDispatch.statusCode, 201, coordDispatch.body)
    assert.equal(coordDispatch.json().data.dispatch.state, 'queued')

    // Gates: worker create allowed; worker resolve denied; coordinator resolve requires policy.
    const workerGateRes = await api(app, 'POST', '/api/v1/studio/agent-control/collab/gates', {
      token: workerToken2,
      idem: idem('agent-gate'),
      payload: { title: 'Worker question' },
    })
    assert.equal(workerGateRes.statusCode, 201, workerGateRes.body)
    const workerGate = workerGateRes.json().data.gate
    assert.equal(workerGate.requestedBySessionId, 'AGS-WORK')
    const workerResolve = await api(app, 'POST', `/api/v1/studio/agent-control/collab/gates/${workerGate.id}/resolve`, {
      token: workerToken2,
      idem: idem('agent-gate-resolve'),
      payload: { resolution: 'self' },
    })
    assert.equal(workerResolve.statusCode, 403)
    const coordResolveDenied = await api(app, 'POST', `/api/v1/studio/agent-control/collab/gates/${workerGate.id}/resolve`, {
      token: coordToken,
      idem: idem('agent-gate-resolve'),
      payload: { resolution: 'coord' },
    })
    assert.equal(coordResolveDenied.statusCode, 403)
    const policyUpdate = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${run2Id}`, {
      idem: idem('policy'),
      payload: { policy: { allowCoordinatorResolveGates: true } },
    })
    assert.equal(policyUpdate.statusCode, 200, policyUpdate.body)
    const coordResolveAllowed = await api(app, 'POST', `/api/v1/studio/agent-control/collab/gates/${workerGate.id}/resolve`, {
      token: coordToken,
      idem: idem('agent-gate-resolve'),
      payload: { resolution: 'coord resolution', note: 'ok' },
    })
    assert.equal(coordResolveAllowed.statusCode, 200, coordResolveAllowed.body)
    assert.equal(coordResolveAllowed.json().data.gate.state, 'resolved')
    assert.equal(coordResolveAllowed.json().data.gate.resolvedBy, 'session:AGS-COORD')

    // Agent-control messages: broadcast, idempotency, reply and parent state.
    const broadcastRes = await api(app, 'POST', '/api/v1/studio/agent-control/collab/messages', {
      token: workerToken2,
      idem: idem('agent-msg'),
      payload: { kind: 'info', to: '@broadcast', body: 'worker broadcast' },
    })
    assert.equal(broadcastRes.statusCode, 201, broadcastRes.body)
    const broadcastMsg = broadcastRes.json().data.message
    assert.equal(broadcastMsg.fromKind, 'session')
    assert.equal(broadcastMsg.fromSessionId, 'AGS-WORK')
    assert.equal(broadcastMsg.toKind, 'broadcast')
    const broadcastReplayKey = idem('agent-msg-replay')
    const broadcastRes2 = await api(app, 'POST', '/api/v1/studio/agent-control/collab/messages', {
      token: workerToken2,
      idem: broadcastReplayKey,
      payload: { kind: 'info', to: '@broadcast', body: 'worker broadcast 2' },
    })
    assert.equal(broadcastRes2.statusCode, 201, broadcastRes2.body)
    const broadcastRes2Replay = await api(app, 'POST', '/api/v1/studio/agent-control/collab/messages', {
      token: workerToken2,
      idem: broadcastReplayKey,
      payload: { kind: 'info', to: '@broadcast', body: 'worker broadcast 2' },
    })
    assert.equal(broadcastRes2Replay.statusCode, 201)
    assert.equal(broadcastRes2Replay.json().data.message.id, broadcastRes2.json().data.message.id)

    const parentOp = await api(app, 'POST', `/api/v1/studio/collab/runs/${run2Id}/messages`, {
      idem: idem('op-msg'),
      payload: { kind: 'info', to: { kind: 'session', sessionId: 'AGS-WORK' }, body: 'operator asks worker', deliver: false },
    })
    assert.equal(parentOp.statusCode, 201, parentOp.body)
    const parentMsg = parentOp.json().data.message
    const replyRes = await api(app, 'POST', `/api/v1/studio/agent-control/collab/messages/${parentMsg.id}/reply`, {
      token: workerToken2,
      idem: idem('agent-reply'),
      payload: { body: 'worker replies' },
    })
    assert.equal(replyRes.statusCode, 201, replyRes.body)
    const replyMsg = replyRes.json().data.message
    assert.equal(replyMsg.kind, 'reply')
    assert.equal(replyMsg.replyToMessageId, parentMsg.id)
    assert.equal(replyMsg.hops, 1)
    assert.equal(replyMsg.toKind, 'coordinator')
    const parentAfter = await api(app, 'GET', `/api/v1/studio/collab/runs/${run2Id}/messages`)
    const parentRow = parentAfter.json().data.items.find((m: any) => m.id === parentMsg.id)
    assert.equal(parentRow.state, 'replied')

    // Run scope enforcement: worker token bound to run2 cannot see/patch another run's task.
    const run3 = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      idem: idem('run3'),
      payload: { spaceId: 'SPC-ROUTE', title: 'Other Run', coordinatorSessionId: 'AGS-COORD2' },
    })
    assert.equal(run3.statusCode, 201, run3.body)
    const run3Id = run3.json().data.run.id
    const run3TaskRes = await api(app, 'POST', `/api/v1/studio/collab/runs/${run3Id}/tasks`, {
      idem: idem('run3-task'),
      payload: { title: 'Run3 task' },
    })
    const run3Task = run3TaskRes.json().data.task
    const crossRunPatch = await api(app, 'PATCH', `/api/v1/studio/agent-control/collab/tasks/${run3Task.id}`, {
      token: workerToken2,
      idem: idem('agent-task-patch'),
      payload: { state: 'done' },
    })
    assert.equal(crossRunPatch.statusCode, 403)
    assert.equal(crossRunPatch.json().error.code, 'FORBIDDEN')
    const run3GateRes = await api(app, 'POST', `/api/v1/studio/collab/runs/${run3Id}/gates`, {
      idem: idem('run3-gate'),
      payload: { title: 'Run3 gate' },
    })
    const run3Gate = run3GateRes.json().data.gate
    const crossRunGate = await api(app, 'POST', `/api/v1/studio/agent-control/collab/gates/${run3Gate.id}/resolve`, {
      token: workerToken2,
      idem: idem('agent-gate-resolve'),
      payload: { resolution: 'nope' },
    })
    assert.equal(crossRunGate.statusCode, 403)
    const run3Tasks = await api(app, 'GET', '/api/v1/studio/agent-control/collab/tasks', { token: workerToken2 })
    assert.equal(run3Tasks.statusCode, 200)
    assert.equal(run3Tasks.json().data.items.some((t: any) => t.id === run3Task.id), false)

    // Non-participant session token denied on agent-control.
    const outsiderToken = issueSessionControlToken(db, { sessionId: 'AGS-OUT', runId: run3Id }).rawToken
    const outsiderInbox = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox', { token: outsiderToken })
    assert.equal(outsiderInbox.statusCode, 403)

    // Revoked token -> 401.
    revokeSessionTokens(db, 'AGS-WORK')
    const revokedInbox = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox', { token: workerToken2 })
    assert.equal(revokedInbox.statusCode, 401)
    // Raw token is never stored; only its hash is.
    const tokenRow = db.prepare('SELECT control_token_hash FROM studio_agent_sessions WHERE id = ?').get('AGS-WORK') as any
    assert.ok(tokenRow.control_token_hash)
    assert.notEqual(tokenRow.control_token_hash, workerToken)
  } finally {
    await instance.close()
  }
})

test('routes: relay auth mode rejects operator tokens on agent-control and session tokens on operator API', async () => {
  const root = makeTempDir('relay-collab-auth-')
  const operatorToken = 'operator-secret-token'
  const instance = await createTestApp(root, { authToken: operatorToken })
  const app = instance.app
  const db = instance.services.db
  try {
    seedSpace(db, 'SPC-AUTH', 'Auth Space')
    seedSession(db, { id: 'AGS-ACOORD', spaceId: 'SPC-AUTH', agentId: 'codex', state: 'exited' })
    seedSession(db, { id: 'AGS-AWORK', spaceId: 'SPC-AUTH', agentId: 'claude', state: 'exited' })

    const noAuth = await api(app, 'GET', '/api/v1/studio/collab/runs')
    assert.equal(noAuth.statusCode, 401)
    const wrongAuth = await api(app, 'GET', '/api/v1/studio/collab/runs', { token: 'wrong-operator-token' })
    assert.equal(wrongAuth.statusCode, 401)
    const opRuns = await api(app, 'GET', '/api/v1/studio/collab/runs', { token: operatorToken })
    assert.equal(opRuns.statusCode, 200, opRuns.body)
    const opCreate = await api(app, 'POST', '/api/v1/studio/collab/runs', {
      token: operatorToken,
      idem: idem('auth-run'),
      payload: { spaceId: 'SPC-AUTH', title: 'Auth Run', coordinatorSessionId: 'AGS-ACOORD' },
    })
    assert.equal(opCreate.statusCode, 201, opCreate.body)
    const runId = opCreate.json().data.run.id
    const addWorker = await api(app, 'POST', `/api/v1/studio/collab/runs/${runId}/participants`, {
      token: operatorToken,
      idem: idem('auth-part'),
      payload: { sessionId: 'AGS-AWORK', role: 'worker' },
    })
    assert.equal(addWorker.statusCode, 201, addWorker.body)
    const workerToken = issueSessionControlToken(db, { sessionId: 'AGS-AWORK', runId }).rawToken
    const coordToken = issueSessionControlToken(db, { sessionId: 'AGS-ACOORD', runId }).rawToken

    // Session token on operator management API -> 403.
    const sessionOp = await api(app, 'GET', '/api/v1/studio/collab/runs', { token: workerToken })
    assert.equal(sessionOp.statusCode, 403)
    assert.equal(sessionOp.json().error.code, 'FORBIDDEN')

    // Operator token / no token on agent-control -> 401 (never falls back).
    const noTokenAgent = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox')
    assert.equal(noTokenAgent.statusCode, 401)
    const operatorOnAgent = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox', { token: operatorToken })
    assert.equal(operatorOnAgent.statusCode, 401)
    assert.equal(operatorOnAgent.json().error.code, 'UNAUTHORIZED')
    const operatorOnAgentWrite = await api(app, 'POST', '/api/v1/studio/agent-control/collab/messages', {
      token: operatorToken,
      idem: idem('op-agent-msg'),
      payload: { kind: 'info', to: '@broadcast', body: 'should fail' },
    })
    assert.equal(operatorOnAgentWrite.statusCode, 401)

    // Session token works on agent-control.
    const inbox = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox', { token: workerToken })
    assert.equal(inbox.statusCode, 200, inbox.body)
    assert.equal(inbox.json().data.runId, runId)
    const send = await api(app, 'POST', '/api/v1/studio/agent-control/collab/messages', {
      token: workerToken,
      idem: idem('auth-msg'),
      payload: { kind: 'info', to: '@broadcast', body: 'worker auth message' },
    })
    assert.equal(send.statusCode, 201, send.body)
    const coordInbox = await api(app, 'GET', '/api/v1/studio/agent-control/collab/inbox?wait=0', { token: coordToken })
    assert.equal(coordInbox.statusCode, 200, coordInbox.body)
    assert.equal(coordInbox.json().data.messages.some((m: any) => m.body === 'worker auth message'), true)

    // Worker cannot close run or change policy through operator API with session token.
    const closeAttempt = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      token: workerToken,
      idem: idem('close-attempt'),
      payload: { state: 'canceled' },
    })
    assert.equal(closeAttempt.statusCode, 403)
    const policyAttempt = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      token: workerToken,
      idem: idem('policy-attempt'),
      payload: { policy: { allowWorkerDispatch: true } },
    })
    assert.equal(policyAttempt.statusCode, 403)
    // Operator can still close it.
    const closeOk = await api(app, 'PATCH', `/api/v1/studio/collab/runs/${runId}`, {
      token: operatorToken,
      idem: idem('close-ok'),
      payload: { state: 'canceled' },
    })
    assert.equal(closeOk.statusCode, 200, closeOk.body)
    assert.equal(closeOk.json().data.run.state, 'canceled')
    assert.ok(closeOk.json().data.run.closedAt)
  } finally {
    await instance.close()
  }
})
