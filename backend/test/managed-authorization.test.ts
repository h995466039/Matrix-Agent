import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { assignmentBlocked } from '../src/assignment-gates.js'
import { planAuthorization, startManaged } from '../src/coordinator-runtime/authorization.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext) {
  const root = makeTempDir('relay-managed-start-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { db, collaboration, missions, projects } = instance.services
  const project = await projects.register({
    code: 'WEB', name: 'Web', path: createTempGitRepo(root), allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const { id } = missions.create({ name: 'Build WEB', owner: 'Operator', brief: 'Build WEB', projectIds: [project.id], intent: 'build' })
  const route = JSON.stringify({ summary: 'Build WEB', candidates: [{ projectCode: 'WEB', focus: 'Web checkout' }] })
  db.prepare('INSERT INTO coordinator_sessions(mission_id, route_json) VALUES (?, ?)').run(id, route)
  const thread = collaboration.ensureThreadsForMission(id)[0]!
  const plan = collaboration.createPlanFromAnalysis(id, {
    state: 'complete', candidates: [], reports: [],
    plan: { summary: 'Web checkout', participants: ['WEB'], skipped: [], interfaces: [], warnings: [], createdAt: new Date().toISOString() },
  })!
  assert.equal(planAuthorization(db, id), undefined)
  collaboration.markPlanAligned(id, plan.id)
  const step = collaboration.listSteps(id)[0]!
  const authorization = planAuthorization(db, id)!
  assert.equal(authorization.authorized, false)
  const rows = () => db.prepare('SELECT * FROM mission_authorizations WHERE mission_id = ? ORDER BY rowid').all(id)
  const start = (digest = authorization.digest) => startManaged(instance.services, id, digest)
  return { id, project, thread, step, plan, authorization, rows, start, ...instance.services, app: instance.app }
}

test('alignment, legacy HTTP, MCP and automatic advancement cannot authorize managed work or bypass routing', async context => {
  const { id, db, project, thread, step, plan, authorization, rows, collaboration, app } = await setup(context)
  const prompt = { task: 'Manual dispatch', prompt: 'Manual dispatch', projectId: project.id, harness: 'PI' }
  const supplied = { expectedPlanId: plan.id, expectedPlanVersion: plan.version, managedStart: authorization.digest }
  async function deny(path: string, payload: object) {
    const response = await app.inject({ method: 'POST', url: `/api/v1/missions/${id}/${path}`, payload })
    assert.equal(response.statusCode, 409, `${path}: ${response.body.slice(0, 300)}`)
  }
  await deny('implement', supplied)
  await deny('actions/start-implementation', supplied)
  await deny('launch', {})
  await deny('dispatch', { ...prompt, mode: 'analysis', projectIds: [project.id] })
  await deny('dispatch', { ...prompt, mode: 'work', projectIds: [project.id] })
  await deny('runs', prompt)
  await deny(`threads/${thread.id}/ask`, { question: 'Manual question' })
  for (const kind of ['work', 'answer', 'reply', 'review']) {
    await deny(`threads/${thread.id}/turns`, { ...prompt, kind, skipCoordinator: true, stepId: step.id })
  }
  const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_implementation', arguments: { missionId: id } } } })
  assert.equal(mcp.json().result.isError, true)
  assert.equal(assignmentBlocked(db, id, { projectId: project.id, turnKind: 'analysis' }), true)
  assert.equal(assignmentBlocked(db, id, { projectId: 'OTHER', turnKind: 'analysis' }), true)
  assert.equal(assignmentBlocked(db, id, { projectId: project.id, turnKind: 'work', stepId: step.id }), true)
  assert.deepEqual(await collaboration.advanceSteps(id), [])
  assert.deepEqual(collaboration.listTurns(id), [])
  assert.deepEqual(rows(), [])
})

test('invalid plans, stale scope and paused missions cannot create a managed start; rejected phase rolls back the grant', async context => {
  const { id, db, step, thread, authorization, start, rows, collaboration } = await setup(context)
  db.prepare('UPDATE mission_steps SET progress = 60, order_index = 3 WHERE id = ?').run(step.id)
  assert.deepEqual(planAuthorization(db, id), authorization)
  const hold = collaboration.controlMission(id, { action: 'hold' })
  await assert.rejects(start(), { statusCode: 409 })
  collaboration.controlMission(id, { action: 'resume', holdId: hold.decision.id })
  db.prepare("UPDATE missions SET phase = 'draft' WHERE id = ?").run(id)
  await assert.rejects(start(), { statusCode: 409 })
  db.prepare("UPDATE missions SET phase = 'planned' WHERE id = ?").run(id)
  db.prepare('UPDATE mission_steps SET acceptance_json = ? WHERE id = ?').run(JSON.stringify(['New requirement']), step.id)
  await assert.rejects(start(), { statusCode: 409 })
  db.prepare('UPDATE mission_steps SET acceptance_json = ? WHERE id = ?').run(JSON.stringify(step.acceptance), step.id)
  collaboration.updateThread(id, thread.id, { currentGoal: 'Change scope' })
  await assert.rejects(start(), { statusCode: 409 })
  db.prepare('UPDATE mission_steps SET depends_on_json = ? WHERE id = ?').run(JSON.stringify([step.id]), step.id)
  assert.equal(planAuthorization(db, id), undefined)
  db.prepare("UPDATE mission_steps SET depends_on_json = '[]' WHERE id = ?").run(step.id)
  db.prepare('UPDATE coordinator_sessions SET route_json = NULL WHERE mission_id = ?').run(id)
  assert.equal(planAuthorization(db, id), undefined)
  assert.deepEqual(rows(), [])
  assert.deepEqual(collaboration.listTurns(id), [])
})

test('one versioned consent dispatches once and remains valid across implementation, verification and finalization', async context => {
  const { id, db, authorization, thread, start, rows, collaboration } = await setup(context)
  const [first, duplicate] = await Promise.all([start(), start()])
  assert.equal(first.length, 1)
  assert.deepEqual(duplicate, [])
  assert.equal(rows().length, 1)
  assert.equal(rows()[0]?.digest, authorization.digest)
  assert.equal(JSON.parse(String(rows()[0]?.scope_json)).planVersion, authorization.planVersion)
  await context.waitFor(() => assert.equal(collaboration.getSnapshot(id).mission.status, 'completed'), { timeout: 30_000, interval: 100 })
  assert.deepEqual(planAuthorization(db, id), { ...authorization, authorized: true })
  assert.throws(() => collaboration.updateThread(id, thread.id, { role: 'Replacement' }), { statusCode: 409 })
  assert.deepEqual(await start(), [])
  assert.deepEqual(collaboration.listTurns(id).map(turn => turn.turnKind).sort(), ['verify', 'work'])
})

test('changed requirements block stale dispatch and automatic verification until reviewed', async context => {
  const { id, db, project, step, thread, start, rows, collaboration, runs } = await setup(context)
  context.mock.method(runs, 'createRun', async () => { throw new Error('Simulated interruption') })
  assert.deepEqual(await start(), [])
  assert.equal(rows().length, 1)
  const target = { projectId: project.id, stepId: step.id, turnKind: 'work' as const }
  assert.equal(assignmentBlocked(db, id, target), false)
  assert.equal(assignmentBlocked(db, id, { ...target, agentId: 'OTHER' }), true)
  assert.equal(assignmentBlocked(db, id, { ...target, runId: 'OLD' }), true)
  assert.equal(assignmentBlocked(db, id, { ...target, stepId: 'OLD' }), true)
  collaboration.updateThread(id, thread.id, { role: 'New owner' })
  assert.equal(assignmentBlocked(db, id, target), true)
  assert.equal(planAuthorization(db, id)?.authorized, false)
  await assert.rejects(start(), { statusCode: 409 })
  assert.deepEqual(await collaboration.advanceSteps(id), [])
  db.prepare("UPDATE mission_steps SET state = 'done', acceptance_state = 'accepted' WHERE id = ?").run(step.id)
  collaboration.startVerification(id)
  assert.notEqual(collaboration.getSnapshot(id).mission.phase, 'verifying')
  assert.deepEqual(collaboration.listTurns(id), [])
})

test('reservation reads the current scope; explicit renewal resumes one queued step without duplication', async context => {
  const { id, db, project, thread, authorization, rows, start, collaboration, missions, runs } = await setup(context)
  const blocker = missions.create({ name: 'Blocker', owner: 'Operator', brief: 'Hold repository', projectIds: [project.id] })
  const { run: holder } = await runs.createRun({
    missionId: blocker.id, projectId: project.id, task: 'Hold the writer lock', prompt: 'MODE:SLEEP', harness: 'PI',
  })
  await context.waitFor(() => assert.ok(runs.getRunView(holder.id).pid), { timeout: 20_000 })
  const [queued] = await start()
  assert.equal(queued?.state, 'queued')
  assert.throws(() => collaboration.updateThread(id, thread.id, { agentId: 'AGT-ATLAS' }), { statusCode: 409 })
  assert.deepEqual(planAuthorization(db, id), { ...authorization, authorized: true })
  collaboration.updateThread(id, thread.id, { role: 'Changed owner' })
  await runs.cancelRun(holder.id, 'Release the repository')
  assert.equal((await runs.tryStart(queued.id)).started, false)
  const revised = planAuthorization(db, id)!
  assert.notEqual(revised.digest, authorization.digest)
  assert.equal(revised.authorized, false)
  await assert.rejects(start(), { statusCode: 409 })
  assert.deepEqual(await start(revised.digest), [])
  assert.deepEqual(rows().map(row => row.digest), [authorization.digest, revised.digest])
  assert.equal(planAuthorization(db, id)?.authorized, true)
  await context.waitFor(() => assert.equal(collaboration.getSnapshot(id).mission.status, 'completed'), { timeout: 30_000, interval: 100 })
  assert.deepEqual(collaboration.listTurns(id).filter(turn => turn.turnKind === 'work').map(turn => turn.id), [queued.id])
})

test('a queued analysis cannot reserve an engine after the coordinator deselects the project', async context => {
  const { id, db, project, thread, runs } = await setup(context)
  db.prepare("UPDATE missions SET phase = 'analyzing' WHERE id = ?").run(id)
  assert.equal(assignmentBlocked(db, id, { projectId: project.id, turnKind: 'analysis' }), false)
  assert.equal(assignmentBlocked(db, id, { projectId: project.id, turnKind: 'answer' }), true)
  assert.equal(assignmentBlocked(db, id, { projectId: 'OTHER', turnKind: 'analysis' }), true)
  const { run } = await runs.createRun({
    missionId: id, projectId: project.id, threadId: thread.id, turnKind: 'analysis', turnIndex: 1,
    task: 'Analyze repository', prompt: 'Inspect repository', harness: 'PI', deferStart: true,
  })
  db.prepare('UPDATE coordinator_sessions SET route_json = NULL WHERE mission_id = ?').run(id)
  const reservation = await runs.tryStart(run.id)
  assert.equal(reservation.started, false)
  assert.equal(runs.getRunView(run.id).state, 'queued')
})

test('agent removal is guarded while managed work is active and preserves historic ownership after completion', async context => {
  const { agents, id, db, thread, collaboration, start } = await setup(context)
  collaboration.updateThread(id, thread.id, { agentId: 'AGT-ATLAS' })
  assert.throws(() => agents.remove('AGT-ATLAS'), { statusCode: 409, code: 'RESOURCE_IN_USE' })
  const current = planAuthorization(db, id)!
  await start(current.digest)
  await context.waitFor(() => assert.equal(collaboration.getSnapshot(id).mission.status, 'completed'), { timeout: 30_000, interval: 100 })
  agents.remove('AGT-ATLAS')
  assert.deepEqual(planAuthorization(db, id), { ...current, authorized: true })
})
