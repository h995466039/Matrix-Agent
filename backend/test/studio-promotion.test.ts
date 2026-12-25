import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { RelayDatabase } from '../src/db.js'
import { StudioEventStore } from '../src/studio/events.js'
import { CollabService } from '../src/studio/collab.js'
import { createTestApp, makeTempDir } from './helper.js'

test('startup retention pruning removes old studio events and finished agent transcripts while keeping active sessions', async () => {
  const root = makeTempDir('relay-studio-retention-')
  const dbPath = path.join(root, 'data', 'relay.db')
  const now = Date.now()
  const oldIso = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString()
  const freshIso = new Date(now - 60_000).toISOString()
  const seed = new RelayDatabase(dbPath)
  try {
    const insertSession = seed.prepare(
      `INSERT INTO studio_agent_sessions(
         id, agent_id, mode, title, state, created_at, updated_at
       ) VALUES (?, 'pi', 'chat', '', ?, ?, ?)`,
    )
    insertSession.run('AGS-OLD-STOPPED', 'stopped', oldIso, oldIso)
    insertSession.run('AGS-OLD-IDLE', 'idle', oldIso, oldIso)
    const insertEvent = seed.prepare(
      `INSERT INTO studio_agent_session_events(session_id, kind, role, payload_json, created_at)
       VALUES (?, 'message', 'assistant', '{}', ?)`,
    )
    insertEvent.run('AGS-OLD-STOPPED', oldIso)
    insertEvent.run('AGS-OLD-IDLE', oldIso)
    insertEvent.run('AGS-OLD-STOPPED', freshIso)
    const insertMessage = seed.prepare(
      `INSERT INTO studio_agent_messages(
         id, session_id, client_request_id, direction, body, state, created_at
       ) VALUES (?, ?, ?, 'out', 'old', 'delivered', ?)`,
    )
    insertMessage.run('MSG-OLD-STOPPED', 'AGS-OLD-STOPPED', 'cli-1', oldIso)
    insertMessage.run('MSG-OLD-IDLE', 'AGS-OLD-IDLE', 'cli-1', oldIso)
    seed
      .prepare(
        `INSERT INTO studio_events(type, payload_json, created_at) VALUES (?, ?, ?)`,
      )
      .run('studio.agent.session', JSON.stringify({ marker: 'old-retention-seed' }), oldIso)
    seed
      .prepare(
        `INSERT INTO studio_events(type, payload_json, created_at) VALUES (?, ?, ?)`,
      )
      .run('studio.agent.session', JSON.stringify({ marker: 'fresh-retention-seed' }), freshIso)
    seed
      .prepare(
        `INSERT INTO studio_agent_session_tokens(token_hash, session_id, created_at, revoked_at)
         VALUES ('hash-old', 'AGS-OLD-STOPPED', ?, ?)`,
      )
      .run(oldIso, oldIso)
  } finally {
    seed.close()
  }

  const instance = await createTestApp(root, { studioRetentionDays: 7 })
  try {
    const db = instance.services.db
    const oldEvents = db
      .prepare("SELECT COUNT(*) AS count FROM studio_events WHERE payload_json LIKE '%old-retention-seed%'")
      .get() as { count: number }
    assert.equal(Number(oldEvents.count), 0, 'old studio_events are pruned')
    const freshEvents = db
      .prepare("SELECT COUNT(*) AS count FROM studio_events WHERE payload_json LIKE '%fresh-retention-seed%'")
      .get() as { count: number }
    assert.equal(Number(freshEvents.count), 1, 'fresh studio_events remain')
    const stoppedEvents = db
      .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-OLD-STOPPED'")
      .get() as { count: number }
    assert.equal(Number(stoppedEvents.count), 1, 'fresh event of finished session is retained')
    const idleEvents = db
      .prepare(
        "SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-OLD-IDLE' AND created_at = ?",
      )
      .get(oldIso) as { count: number }
    assert.equal(Number(idleEvents.count), 1, 'old event of active session is retained')
    const stoppedMessages = db
      .prepare("SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = 'AGS-OLD-STOPPED'")
      .get() as { count: number }
    assert.equal(Number(stoppedMessages.count), 0, 'old outgoing transcript of finished session is pruned')
    const idleMessages = db
      .prepare("SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = 'AGS-OLD-IDLE'")
      .get() as { count: number }
    assert.equal(Number(idleMessages.count), 1, 'active session transcript is preserved')
    const tokens = db.prepare('SELECT COUNT(*) AS count FROM studio_agent_session_tokens').get() as { count: number }
    assert.equal(Number(tokens.count), 0, 'old revoked session token is pruned')
  } finally {
    await instance.close()
  }
})

test('collab dispatch autoSettle column and session idle wait support promotion semantics', async () => {
  const db = new RelayDatabase(':memory:')
  const service = new CollabService({
    db,
    env: {} as never,
    events: new StudioEventStore(db),
    sessions: {
      createSession: async () => ({ session: { id: 'AGS-NEW' } }),
      sendMessage: async () => ({ message: { id: 'MSG-1' }, state: 'delivered', sessionState: 'idle', idempotentReplay: false }),
      action: async () => ({ session: { id: 'AGS-NEW' } }),
      getSession: async (id: string) => ({ session: { id, state: 'idle' } }),
      getSessionRow: () => null,
      listSessions: () => ({ items: [], nextCursor: null }),
      onStateChange: () => () => {},
    } as never,
  })
  try {
    const columns = db.prepare('PRAGMA table_info(studio_collab_dispatches)').all() as Array<{ name: string }>
    assert.ok(columns.some((column) => column.name === 'auto_settle'), 'auto_settle persistence column exists')
    const now = new Date().toISOString()
    const insert = db.prepare(
      `INSERT INTO studio_agent_sessions(id, agent_id, mode, title, state, created_at, updated_at)
       VALUES (?, 'pi', 'chat', '', ?, ?, ?)`,
    )
    insert.run('AGS-RUNNING', 'running', now, now)
    insert.run('AGS-IDLE', 'idle', now, now)

    const timedOut = await service.waitForSessionsIdle(['AGS-RUNNING', 'AGS-IDLE'], 120)
    assert.equal(timedOut.waited, false)
    assert.equal(timedOut.timedOut, true)
    assert.ok(timedOut.sessions.some((entry) => entry.sessionId === 'AGS-RUNNING' && entry.state === 'running'))

    db.prepare("UPDATE studio_agent_sessions SET state = 'idle' WHERE id = 'AGS-RUNNING'").run()
    const settled = await service.waitForSessionsIdle(['AGS-RUNNING', 'AGS-IDLE'], 1000)
    assert.equal(settled.waited, true)
    assert.equal(settled.timedOut, false)
    assert.ok(settled.sessions.every((entry) => entry.state === 'idle'))

    const controller = new AbortController()
    db.prepare("UPDATE studio_agent_sessions SET state = 'running' WHERE id = 'AGS-RUNNING'").run()
    controller.abort()
    const aborted = await service.waitForSessionsIdle(['AGS-RUNNING'], 1000, controller.signal)
    assert.equal(aborted.aborted, true)
    assert.equal(aborted.timedOut, false)
  } finally {
    service.close()
    db.close()
  }
})
