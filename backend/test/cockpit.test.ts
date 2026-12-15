import assert from 'node:assert/strict'
import path from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import type { CockpitSnapshot } from '../src/cockpit-types.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const home = makeTempDir('relay-cockpit-home-')
const isolated = { PI_CODING_AGENT_DIR: home, DSH_HOME: home, OPENCODE_CONFIG: path.join(home, 'opencode.json') }
const previous = Object.keys(isolated).map((key) => [key, process.env[key]] as const)
before(() => { Object.assign(process.env, isolated) })
after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function setup(context: TestContext) {
  const root = makeTempDir('relay-cockpit-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { projects, spaces } = instance.services
  const repo = await projects.register({ code: 'API', name: 'API', path: createTempGitRepo(root), allowedHarnesses: ['PI'] })
  const createMission = (name: string) => {
    const space = spaces.create({ name, projectIds: [repo.id] })
    return spaces.createTask(space.id, { name, brief: name, intent: 'build' })
  }
  const snapshot = async (spaceId?: string): Promise<CockpitSnapshot> => {
    const response = await instance.app.inject({ method: 'GET', url: `/api/v1/cockpit${spaceId ? `?spaceId=${spaceId}` : ''}` })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.ok(!response.body.includes('MODE:SLEEP'))
    return response.json().data
  }
  return { ...instance.services, app: instance.app, repo, createMission, snapshot }
}

test('Scoped cockpit uses real global slots, first dispatch gate and the out-of-space writer attempt', async (context) => {
  const { runs, projects, approvals, repo, config, db, createMission, snapshot } = await setup(context)
  const orders = createMission('Orders')
  const refunds = createMission('Refunds')
  const enqueue = async (missionId: string) => (await runs.createRun({
    missionId, projectId: repo.id, task: 'Build API', harness: 'PI', prompt: 'MODE:SLEEP', baseCommit: repo.lastCommit,
  })).run.id
  const holderId = await enqueue(orders.id)
  await context.waitFor(() => {
    const holder = runs.getRunView(holderId)
    assert.equal(holder.state, 'running')
    assert.ok(holder.pid)
  }, { timeout: 20_000, interval: 40 })
  const waitingId = await enqueue(refunds.id)
  const waiter = await runs.tryStart(waitingId)
  const scoped = await snapshot(refunds.spaceId)
  assert.equal(scoped.coverage, 'complete')
  assert.deepEqual(scoped.summary, { running: 0, queued: 1, waiting: 0, blocked: 0, paused: 0, pendingActions: 0 })
  assert.deepEqual(scoped.externalHolders.map((run) => run.id), [holderId])
  assert.equal(scoped.externalHolders[0]?.spaceId, orders.spaceId)
  assert.equal(scoped.runs[0]?.currentActivityEn, waiter.reason)
  assert.equal(scoped.runs[0]?.queuedSince, runs.getRunView(waitingId).startedAt)
  assert.equal(scoped.externalHolders[0]?.queuedSince, undefined)
  assert.deepEqual(scoped.runs[0]?.gate, {
    kind: 'writer_lock', hard: true, checkedAt: scoped.generatedAt, resourceId: repo.id, holderRunId: holderId, holderAttempt: 1,
  })
  assert.deepEqual(scoped.resources.locks[0]?.waitingRunIds, [waitingId])
  assert.equal(scoped.resources.engines.find((engine) => engine.harness === 'PI')?.running, 1)
  assert.equal((await snapshot()).summary.running, 1)

  const limits = structuredClone(config.get())
  limits.harnesses.find((engine) => engine.harness === 'PI')!.maxConcurrency = 1
  config.replace(limits)
  const capacity = await snapshot(refunds.spaceId)
  assert.equal(capacity.runs[0]?.gate?.kind, 'capacity')
  assert.equal(capacity.runs[0]?.queuedSince, scoped.runs[0]?.queuedSince)
  assert.equal(capacity.runs[0]?.currentActivityEn, (await runs.tryStart(waitingId)).reason)
  assert.deepEqual(capacity.resources.locks[0]?.waitingRunIds, [])
  db.prepare(`INSERT INTO mission_decisions(id, mission_id, category, subject_type, decision, source, created_at)
    VALUES ('hold-1', ?, 'dispatch', 'dispatch_control', 'hold', 'human', datetime('now'))`).run(refunds.id)
  const held = await snapshot(refunds.spaceId)
  assert.equal(held.runs[0]?.gate?.kind, 'dispatch_hold')
  assert.equal(held.runs[0]?.gate?.holdId, 'hold-1')
  assert.equal(held.runs[0]?.currentActivityEn, (await runs.tryStart(waitingId)).reason)
  const { approvalCreated } = await projects.requestUnlock(repo.id, { force: true }, approvals)
  assert.ok(approvalCreated)
  const pending = await snapshot(refunds.spaceId)
  assert.equal(pending.summary.pendingActions, 1)
  assert.equal(pending.requests[0]?.id, approvalCreated.id)
  assert.equal(pending.externalHolders[0]?.state, 'blocked')
  assert.equal(pending.externalHolders[0]?.gate?.approvalId, approvalCreated.id)
  assert.equal(pending.resources.locks[0]?.holderRunId, holderId)
  assert.equal(pending.resources.engines.find((engine) => engine.harness === 'PI')?.running, 0)
})

test('Cockpit is read-only, omits history and raw content, and retains old attempts across all five active states', async (context) => {
  const { db, app, createMission, repo, snapshot } = await setup(context)
  const mission = createMission('Track work')
  const insert = db.prepare(`INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness,
    state, phase, phase_en, branch, worktree, started_at, base_commit, created_at, updated_at, agent_id, agent_name, attempt)
    VALUES (?, ?, ?, 'work', 'Work', 'Work', 'MODE:SLEEP', 'PI', ?, '', '', '', '', ?, 'commit', ?, ?, ?, ?, 3)`)
  const start = '2026-01-01T00:00:00.000Z'
  const recent = '2026-01-02T00:00:00.000Z'
  for (const state of ['running', 'queued', 'waiting', 'paused', 'blocked']) {
    const known = state === 'running' || state === 'queued'
    insert.run(state, mission.id, repo.id, state, start, start, start, known ? 'actual' : null, known ? 'API worker' : null)
  }
  for (let index = 0; index < 125; index++) {
    insert.run(`old-${index}`, mission.id, repo.id, 'passed', recent, recent, recent, null, null)
  }
  const before = db.prepare('SELECT total_changes() AS changes, MAX(seq) AS seq FROM sse_events').get()
  const data = await snapshot()
  assert.deepEqual(db.prepare('SELECT total_changes() AS changes, MAX(seq) AS seq FROM sse_events').get(), before)
  assert.equal(data.snapshotSeq, before?.seq)
  assert.ok(Number.isFinite(Date.parse(data.generatedAt)))
  assert.equal(data.coverage, 'complete')
  assert.deepEqual(data.summary, { running: 1, queued: 1, waiting: 1, paused: 1, blocked: 1, pendingActions: 0 })
  assert.equal(data.runs.length, 5)
  assert.ok(data.runs.every((run) => run.attempt === 3 && !('prompt' in run) && !('events' in run) && !('worktree' in run)))
  assert.deepEqual(data.agents, [{ id: 'actual', name: 'API worker', running: 1, queued: 1, runIds: ['running', 'queued'] }])
  assert.ok(data.runs.every((run) => !run.gate))
  db.prepare("UPDATE projects SET writer_lock = 'gone' WHERE id = ?").run(repo.id)
  assert.equal((await snapshot()).coverage, 'partial')
  assert.equal((await app.inject('/api/v1/cockpit?spaceId=unknown')).statusCode, 404)
  assert.equal((await app.inject('/api/v1/cockpit?spaceId=')).statusCode, 400)
  assert.equal((await snapshot(mission.spaceId)).runs.length, 5)
})

test('Global actions collapse linked decisions, exclude questions and only include eligible pending deliveries', async (context) => {
  const { db, createMission, repo, snapshot } = await setup(context)
  const selected = createMission('No local work')
  const mission = createMission('Human review')
  const delivery = createMission('Deliver API')
  for (const id of ['linked', 'standalone']) {
    db.prepare(`INSERT INTO mission_decisions(id, mission_id, category, subject_type, decision, state, reason, created_at)
      VALUES (?, ?, 'review', 'step', 'verify', 'needs_human', 'Review', datetime('now'))`).run(id, mission.id)
  }
  for (const kind of ['question', 'escalation']) {
    db.prepare(`INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, body, requires_human, context_json, created_at)
      VALUES (?, ?, 'coordinator', 'Relay', ?, 'Review', 1, ?, datetime('now'))`)
      .run(kind, mission.id, kind, JSON.stringify({ decisionId: 'linked', details: 'MODE:SLEEP' }))
  }
  db.prepare("UPDATE missions SET phase = 'completed', status = 'completed' WHERE id = ?").run(delivery.id)
  db.prepare(`INSERT INTO mission_plans(id, mission_id, state, created_at, updated_at)
    VALUES ('plan', ?, 'aligned', datetime('now'), datetime('now'))`).run(delivery.id)
  db.prepare(`INSERT INTO mission_steps(id, mission_id, plan_id, project_id, title, state, acceptance_state, created_at, updated_at)
    VALUES ('done', ?, 'plan', ?, 'API', 'done', 'accepted', datetime('now'), datetime('now'))`).run(delivery.id, repo.id)
  assert.equal((await snapshot(selected.spaceId)).summary.pendingActions, 2)
  db.prepare(`INSERT INTO mission_verifications(id, mission_id, plan_id, scope, subject, state, created_at, updated_at)
    VALUES ('checked', ?, 'plan', 'plan', 'API', 'passed', datetime('now'), datetime('now'))`).run(delivery.id)
  const data = await snapshot(selected.spaceId)
  assert.equal(data.runs.length, 0)
  assert.equal(data.summary.pendingActions, 3)
  assert.deepEqual(data.requests[1]?.decision, {
    id: 'standalone', missionId: mission.id, category: 'review', decision: 'verify', reason: 'Review', createdAt: data.requests[1]?.createdAt,
  })
  assert.deepEqual(data.requests.map((request) => [request.kind, request.id]), [
    ['escalation', 'escalation'], ['decision', 'standalone'], ['delivery', 'plan'],
  ])
  db.prepare(`INSERT INTO mission_decisions(id, mission_id, category, subject_type, subject_id, decision, source, created_at)
    VALUES ('signed', ?, 'review', 'delivery', 'plan', 'accepted', 'human', datetime('now'))`).run(delivery.id)
  assert.equal((await snapshot()).summary.pendingActions, 2)
})
