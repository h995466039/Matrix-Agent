import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { planAuthorization, startManaged } from '../src/coordinator-runtime/authorization.js'
import { readManagedSession } from '../src/coordinator-runtime/session.js'
import { listTakeovers, takenOver } from '../src/coordinator-runtime/takeover.js'
import { RelayDatabase } from '../src/db.js'
import { runMigrations, SCHEMA_VERSION } from '../src/migrations.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext, title?: string) {
  const root = makeTempDir('relay-takeover-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { app, services } = instance
  const { db, collaboration, missions, projects, runs } = services
  const project = await projects.register({
    code: 'WEB', name: 'Web', path: createTempGitRepo(root), allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const mission = missions.create({ name: 'Build WEB', owner: 'Operator', brief: 'Build WEB', projectIds: [project.id], intent: 'build' })
  const id = mission.id
  db.prepare('INSERT INTO coordinator_sessions(mission_id, route_json) VALUES (?, ?)').run(id,
    JSON.stringify({ summary: 'Build WEB', candidates: [{ projectCode: 'WEB', focus: 'Web checkout' }] }))
  db.prepare('UPDATE missions SET project_ids_json = ? WHERE id = ?').run(JSON.stringify([project.id]), id)
  const thread = collaboration.ensureThreadsForMission(id)[0]!
  const plan = collaboration.createPlanFromAnalysis(id, {
    state: 'complete', candidates: [], reports: [],
    plan: { summary: 'Web checkout', participants: ['WEB'], skipped: [], interfaces: [], warnings: [], createdAt: new Date().toISOString() },
  })!
  const step = collaboration.listSteps(id)[0]!
  if (title) db.prepare('UPDATE mission_steps SET title = ? WHERE id = ?').run(title, step.id)
  collaboration.markPlanAligned(id, plan.id)
  db.prepare('UPDATE coordinator_sessions SET reported_seq = target_seq WHERE mission_id = ?').run(id)
  const authorization = planAuthorization(db, id)!
  const session = () => readManagedSession(services, id)
  const view = () => listTakeovers(services, id)[0]!
  const command = (payload: object, key = randomUUID()) => app.inject({ method: 'POST',
    url: `/api/v1/conversations/${id}/commands`, payload, headers: { 'Idempotency-Key': key } })
  const takeover = (revision = view()?.revision ?? '0'.repeat(64), key?: string) =>
    command({ kind: 'takeover', projectId: project.id, revision }, key)
  const handback = (token: string, revision = view()?.revision ?? '0'.repeat(64)) =>
    command({ kind: 'handback', projectId: project.id, token, revision })
  const note = (token: string, text = '补充公开说明') => command({ kind: 'project_note', projectId: project.id, token, text })
  const workRuns = () => db.prepare("SELECT id, state, attempt FROM runs WHERE mission_id = ? AND turn_kind = 'work' ORDER BY rowid").all(id)
  const entries = () => db.prepare('SELECT body, metadata FROM conversation_entries WHERE mission_id = ? ORDER BY seq').all(id)
  const allTakeoverRows = () => db.prepare('SELECT * FROM project_takeovers WHERE mission_id = ? ORDER BY rowid').all(id)
  return { ...instance, ...services, app, services, id, project, thread, plan, step, authorization, session, view, command,
    takeover, handback, note, workRuns, entries, allTakeoverRows, root }
}

test('v21 databases gain takeover tables; empty and repeated migrations stay idempotent', () => {
  const db = new RelayDatabase(':memory:')
  try {
    runMigrations(db)
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
    db.exec(`
      DROP TRIGGER relay_end_takeovers;
      DROP TABLE project_takeovers;
      PRAGMA user_version = 21;
    `)
    runMigrations(db)
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    assert.equal(version, SCHEMA_VERSION)
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_takeovers'").get())
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'relay_end_takeovers'").get())
    const columns = db.prepare("SELECT name FROM pragma_table_info('project_takeovers')").all().map(row => String(row.name))
    assert.deepEqual(columns, ['id', 'mission_id', 'project_id', 'token', 'initial_revision', 'final_revision',
      'notes', 'started_at', 'ended_at'])
    runMigrations(db)
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
  } finally {
    db.close()
  }
})

test('takeover is one idempotent control, blocks new dispatch and keeps its token out of records until handback', async context => {
  const { id, db, project, step, authorization, session, view, command, takeover, handback, note, workRuns, entries,
    collaboration, runs, services, missions, allTakeoverRows } = await setup(context)
  const before = session()
  assert.equal(before.takeovers.length, 1)
  assert.equal(before.takeovers[0]!.projectCode, 'WEB')
  assert.match(before.takeovers[0]!.executor, /PI/)
  assert.equal(before.takeovers[0]!.active, undefined)
  assert.match(before.takeovers[0]!.revision, /^[a-f0-9]{64}$/)
  assert.equal(takenOver(db, id, project.id), false)

  assert.equal((await takeover('0'.repeat(64))).statusCode, 409)
  const [first, second] = await Promise.all([takeover(view().revision, randomUUID()), takeover(view().revision, randomUUID())])
  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 409], `${first.body}\n${second.body}`)
  const active = session().takeovers[0]!
  const token = active.active!.token
  assert.match(token, /^[0-9a-f-]{36}$/)
  assert.equal(active.active!.notes, 0)
  assert.equal(active.active!.changed, false)
  assert.equal(takenOver(db, id, project.id), true)
  assert.equal(allTakeoverRows().length, 1)

  const created = entries()
  assert.ok(created.some(entry => String(entry.body).includes('已接管 WEB 的公开对话')))
  assert.equal(JSON.stringify(created).includes(token), false)

  assert.equal((await note('00000000-0000-4000-8000-000000000000')).statusCode, 409)
  const noted = await note(token, '请优先保持现有接口兼容。')
  assert.equal(noted.statusCode, 200, noted.body)
  const afterNote = session().takeovers[0]!
  assert.equal(afterNote.active!.notes, 1)
  assert.equal(afterNote.active!.token, token)
  const messages = db.prepare("SELECT author_type, type, body FROM mission_messages WHERE mission_id = ? AND type = 'note'").all(id)
  assert.ok(messages.some(message => String(message.body).includes('请优先保持现有接口兼容')))
  assert.ok(entries().some(entry => String(entry.body).includes('给 WEB 的公开说明：请优先保持现有接口兼容。')))
  assert.equal(JSON.stringify(entries()).includes(token), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runs WHERE mission_id = ?').get(id)!.count, 0)

  const authorize = await command({ kind: 'authorize', digest: authorization.digest })
  assert.equal(authorize.statusCode, 200, authorize.body)
  assert.equal(session().authorization?.authorized, true)
  assert.equal(missions.getMissionOnly(id).phase, 'implementing')
  assert.deepEqual(workRuns(), [])
  await assert.rejects(runs.createRun({ missionId: id, projectId: project.id, task: 'Direct work', prompt: 'MODE:NOOP',
    harness: 'PI', stepId: step.id, turnKind: 'work', skipProbe: true }), { statusCode: 409, code: 'PROJECT_TAKEN_OVER' })
  assert.deepEqual(await startManaged(services, id, authorization.digest), [])
  assert.deepEqual(workRuns(), [])

  const capturedToken = token
  assert.equal((await handback(capturedToken, 'f'.repeat(64))).statusCode, 409)
  assert.equal((await handback('00000000-0000-4000-8000-000000000000')).statusCode, 409)
  const returned = await handback(capturedToken)
  assert.equal(returned.statusCode, 200, returned.body)
  assert.equal(session().takeovers[0]!.active, undefined)
  assert.equal(takenOver(db, id, project.id), false)
  assert.ok(session().entries.some(entry => String(entry.body).includes('已将 WEB 交还协调员')))
  assert.equal(JSON.stringify(session()).includes(capturedToken), false)
  await context.waitFor(() => assert.equal(workRuns().length, 1), { timeout: 20_000, interval: 100 })
  assert.equal(workRuns()[0]!.attempt, 1)
  assert.equal(allTakeoverRows().length, 1)
  assert.equal(collaboration.getSnapshot(id).mission.id, id)
})

test('queued work cannot reserve a slot during takeover and resumes exactly once after handback', async context => {
  const { id, project, authorization, session, view, takeover, handback, workRuns, collaboration, missions, runs, services } =
    await setup(context, 'MODE:SLEEP 执行长任务')
  const blocker = missions.create({ name: 'Blocker', owner: 'Operator', brief: 'Hold repository', projectIds: [project.id] })
  const { run: holder } = await runs.createRun({
    missionId: blocker.id, projectId: project.id, task: 'Hold the writer lock', prompt: 'MODE:SLEEP', harness: 'PI',
  })
  await context.waitFor(() => assert.ok(runs.getRunView(holder.id).pid), { timeout: 20_000 })
  const dispatched = await startManaged(services, id, authorization.digest)
  assert.equal(dispatched.length, 1)
  const queuedId = dispatched[0]!.id
  assert.equal(runs.getRunView(queuedId).state, 'queued')
  const taken = await takeover(view().revision)
  assert.equal(taken.statusCode, 200, taken.body)
  const current = session().takeovers[0]!
  assert.deepEqual(current.queued, [queuedId])
  assert.deepEqual(current.running, [])
  await runs.cancelRun(holder.id, 'Release the repository')
  await delay(600)
  assert.equal(runs.getRunView(queuedId).state, 'queued')
  assert.equal((await handback(current.active!.token)).statusCode, 200)
  await context.waitFor(() => assert.equal(runs.getRunView(queuedId).state, 'running'), { timeout: 20_000, interval: 100 })
  assert.deepEqual(workRuns().map(row => row.id), [queuedId])
  await runs.cancelRun(queuedId, '测试结束')
  await context.waitFor(() => assert.ok(['canceled', 'failed', 'waiting', 'passed'].includes(String(runs.getRunView(queuedId).state))))
  assert.equal(collaboration.getSnapshot(id).mission.id, id)
})

test('a running turn keeps running during takeover; its exit does not silently launch another turn', async context => {
  const { id, db, project, authorization, session, view, takeover, handback, workRuns, collaboration, runs, services } =
    await setup(context, 'MODE:SLEEP 执行长任务')
  await startManaged(services, id, authorization.digest)
  await context.waitFor(() => assert.equal(workRuns().length, 1), { timeout: 20_000, interval: 100 })
  const runId = String(workRuns()[0]!.id)
  await context.waitFor(() => assert.equal(runs.getRunView(runId).state, 'running'), { timeout: 20_000, interval: 100 })
  const taken = await takeover(view().revision)
  assert.equal(taken.statusCode, 200, taken.body)
  assert.deepEqual(session().takeovers[0]!.running, [runId])
  assert.equal(runs.getRunView(runId).state, 'running')
  await runs.cancelRun(runId, '模拟接管期间进程退出')
  await delay(800)
  assert.equal(runs.getRunView(runId).state, 'canceled')
  assert.equal(workRuns().length, 1)
  assert.notEqual(session().takeovers[0]!.active, undefined)
  assert.ok(session().entries.some(entry => String(entry.body).includes('已接管 WEB')))
  const handbackResponse = await handback(session().takeovers[0]!.active!.token)
  assert.equal(handbackResponse.statusCode, 200, handbackResponse.body)
  assert.equal(takenOver(db, id, project.id), false)
  assert.equal(collaboration.getSnapshot(id).mission.id, id)
})

test('handback while authorization or dispatch is blocked records that it did not resume; cancel invalidates tokens', async context => {
  const { id, db, project, session, view, takeover, handback, note, workRuns, collaboration, authorization, services, runs } =
    await setup(context, 'MODE:SLEEP 执行长任务')
  const tokenOf = () => session().takeovers[0]!.active!.token
  assert.equal((await takeover(view().revision)).statusCode, 200)
  const token = tokenOf()
  assert.equal(session().takeovers[0]!.blocked, 'authorization')
  const returned = await handback(token)
  assert.equal(returned.statusCode, 200, returned.body)
  assert.match(String(session().entries.at(-1)!.body), /已将 WEB 交还协调员/)
  assert.match(String(session().entries.at(-1)!.body), /仍需处理授权、暂缓或待决事项，暂不续派/)
  assert.deepEqual(workRuns(), [])

  const second = await takeover(view().revision)
  assert.equal(second.statusCode, 200, second.body)
  const pausedToken = tokenOf()
  assert.deepEqual(await startManaged(services, id, authorization.digest), [])
  assert.equal(session().authorization?.authorized, true)
  const hold = collaboration.controlMission(id, { action: 'hold' })
  assert.equal(session().takeovers[0]!.blocked, 'hold')
  const pausedReturn = await handback(pausedToken)
  assert.equal(pausedReturn.statusCode, 200, pausedReturn.body)
  assert.match(String(session().entries.at(-1)!.body), /仍需处理授权、暂缓或待决事项，暂不续派/)
  assert.deepEqual(workRuns(), [])
  collaboration.controlMission(id, { action: 'resume', holdId: hold.decision.id })
  await collaboration.advanceSteps(id)
  assert.equal(workRuns().length, 1)
  const startingId = String(workRuns()[0]!.id)
  await context.waitFor(() => assert.equal(runs.getRunView(startingId).state, 'running'), { timeout: 20_000, interval: 100 })

  const third = await takeover(view().revision)
  assert.equal(third.statusCode, 200, third.body)
  const staleToken = tokenOf()
  await collaboration.cancelMission(id, '测试取消')
  assert.equal(takenOver(db, id, project.id), false)
  assert.equal((await handback(staleToken)).statusCode, 409)
  assert.equal((await note(staleToken)).statusCode, 409)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM project_takeovers WHERE mission_id = ? AND ended_at IS NULL').get(id)!.count, 0)
})
