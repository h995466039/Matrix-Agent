import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { runMigrations } from '../src/migrations.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext) {
  const root = makeTempDir('relay-unlock-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { projects, missions, runs, config } = instance.services
  const repo = await projects.register({
    code: 'API', name: 'API', path: createTempGitRepo(root), allowedHarnesses: ['PI'],
  })
  const mission = missions.create({
    name: 'Orders', owner: 'Operator', brief: 'Review orders', projectIds: [repo.id],
  })
  const { run } = await runs.createRun({
    missionId: mission.id, projectId: repo.id, baseCommit: repo.lastCommit,
    task: 'Orders', prompt: 'MODE:SLEEP', harness: 'PI',
  })
  await context.waitFor(() => assert.ok(runs.getRunView(run.id).pid), { timeout: 20_000, interval: 40 })
  const expected = {
    force: true, expectedHolderRunId: run.id, expectedAttempt: run.attempt, expectedApprovalRequired: true,
  }
  const unlock = (payload: Record<string, unknown>) => instance.app.inject({
    method: 'POST', url: `/api/v1/projects/${repo.id}/unlock`, payload,
  })
  const disableApproval = () => {
    const next = structuredClone(config.get())
    next.autonomyLevel = 'autonomous-audited'
    next.approvalTriggers.lockRelease = false
    config.replace(next)
  }
  return { ...instance.services, app: instance.app, repo, run, expected, unlock, disableApproval }
}

test('unlock requires a complete matching target and unchanged policy before stopping the holder', async context => {
  const { repo, run, runs, projects, expected, unlock, disableApproval } = await setup(context)
  const invalid = await unlock({ force: true, expectedHolderRunId: run.id })
  assert.ok([400, 422].includes(invalid.statusCode))
  for (const mismatch of [
    { expectedHolderRunId: 'other' }, { expectedAttempt: run.attempt + 1 }, { expectedApprovalRequired: false },
  ]) {
    const response = await unlock({ ...expected, ...mismatch })
    assert.equal(response.statusCode, 409)
    assert.equal(response.json().error.code, 'WRITER_LOCK_CONFLICT')
    assert.equal(runs.getRunView(run.id).state, 'running')
    assert.equal(projects.get(repo.id).writerLock, run.id)
  }
  disableApproval()
  assert.equal((await unlock(expected)).statusCode, 409)
  const result = await unlock({ ...expected, expectedApprovalRequired: false })
  assert.equal(result.statusCode, 200)
  assert.equal(result.json().data.project.writerLock, null)
  assert.equal(result.json().data.approvalCreated, undefined)
  assert.equal(runs.getRunView(run.id).state, 'canceled')
  assert.equal((await unlock(expected)).statusCode, 409)
})

test('pending unlock retains ownership across policy changes and rejection does not restart the run', async context => {
  const { approvals, repo, run, runs, expected, unlock, disableApproval } = await setup(context)
  const response = await unlock(expected)
  assert.equal(response.statusCode, 200)
  const { approvalCreated, project } = response.json().data
  assert.equal(project.writerLock, run.id)
  assert.equal(approvalCreated.holderAttempt, run.attempt)
  assert.equal(approvalCreated.state, 'pending')
  assert.equal(runs.getRunView(run.id).state, 'blocked')
  disableApproval()
  const duplicate = await unlock({ force: true })
  assert.equal(duplicate.statusCode, 409)
  assert.equal(duplicate.json().error.code, 'APPROVAL_ALREADY_PENDING')
  await assert.rejects(runs.cancelRun(run.id, 'duplicate'), { code: 'APPROVAL_ALREADY_PENDING' })
  const rejected = approvals.decide(approvalCreated.id, { decision: 'rejected' })
  assert.equal(rejected.run?.state, 'blocked')
  assert.equal(rejected.project?.id, repo.id)
  assert.equal(rejected.project?.writerLock, run.id)
  assert.equal(runs.getRunView(run.id).pid, undefined)
})

test('expired unlock decisions cannot alter a new holder or a later attempt of the same run', async context => {
  const { db, approvals, projects, repo, run, runs, expected, unlock } = await setup(context)
  const response = await unlock(expected)
  assert.equal(response.statusCode, 200)
  const { approvalCreated } = response.json().data
  const decide = (decision: 'approved' | 'rejected') => approvals.decide(approvalCreated.id, { decision })
  db.prepare('UPDATE projects SET writer_lock = ? WHERE id = ?').run('different-holder', repo.id)
  assert.throws(() => decide('approved'), { code: 'WRITER_LOCK_CONFLICT' })
  assert.equal(projects.get(repo.id).writerLock, 'different-holder')
  db.prepare('UPDATE projects SET writer_lock = ? WHERE id = ?').run(run.id, repo.id)
  db.prepare('UPDATE runs SET attempt = attempt + 1 WHERE id = ?').run(run.id)
  const previous = runs.getRunView(run.id)
  for (const decision of ['approved', 'rejected'] as const) {
    assert.throws(() => decide(decision), { code: 'WRITER_LOCK_CONFLICT' })
    assert.equal(projects.get(repo.id).writerLock, run.id)
    const current = runs.getRunView(run.id)
    assert.equal(current.state, previous.state)
    assert.equal(current.currentActivity, previous.currentActivity)
    assert.equal(current.attempt, previous.attempt)
  }
})

test('v14 migration binds only verifiable pending unlocks and closes obsolete requests without releasing', async context => {
  const { db, approvals, repo, projects, run, expected, unlock } = await setup(context)
  const response = await unlock(expected)
  assert.equal(response.statusCode, 200)
  const { approvalCreated } = response.json().data
  db.exec(`ALTER TABLE approvals DROP COLUMN holder_attempt;
    INSERT INTO approvals(
      id, run_id, mission_id, project_code, requested_by, risk, state, title, title_en,
      requested_action, requested_action_en, rationale, rationale_en, trigger_type, requested_at
    ) SELECT 'OLD', run_id, mission_id, project_code, requested_by, risk, state, title, title_en,
      requested_action, requested_action_en, rationale, rationale_en, trigger_type, '2000-01-01T00:00:00.000Z'
      FROM approvals WHERE trigger_type = 'lockRelease';
    PRAGMA user_version = 14;`)
  runMigrations(db)
  const remaining = approvals.list({ state: 'pending' }).items
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0]?.id, approvalCreated.id)
  assert.equal(remaining[0]?.holderAttempt, run.attempt)
  assert.equal(approvals.list({ state: 'resolved' }).items.find(item => item.id === 'OLD')?.state, 'rejected')
  assert.equal(projects.get(repo.id).writerLock, run.id)
  assert.equal(approvals.decide(approvalCreated.id, { decision: 'approved' }).project?.writerLock, null)
})

test('retained writer lock blocks new writers even with one-writer disabled, but not lightweight answers', async context => {
  const { app, approvals, missions, config, projects, repo, run, runs, expected, unlock } = await setup(context)
  const { approvalCreated } = (await unlock(expected)).json().data
  const next = structuredClone(config.get())
  next.oneWriterPerRepo = false
  config.replace(next)
  assert.equal(config.get().oneWriterPerRepo, false)
  const refunds = missions.create({ name: 'Refunds', owner: 'Operator', brief: 'Refunds', projectIds: [repo.id] })
  const input = {
    missionId: refunds.id, projectId: repo.id, baseCommit: repo.lastCommit,
    task: 'Refunds', prompt: 'MODE:SLEEP', harness: 'PI' as const, deferStart: true,
  }
  const writer = (await runs.createRun(input)).run
  const answer = (await runs.createRun({ ...input, turnKind: 'answer' })).run
  const snapshot = (await app.inject('/api/v1/cockpit')).json().data
  const projected = snapshot.runs.find((item: { id: string }) => item.id === writer.id)
  assert.equal(projected.gate.kind, 'writer_lock')
  assert.equal(projected.gate.holderRunId, run.id)
  assert.equal(projected.gate.holderAttempt, run.attempt)
  assert.deepEqual(snapshot.resources.locks[0].waitingRunIds, [writer.id])
  const attempt = await runs.tryStart(writer.id)
  assert.equal(attempt.started, false)
  assert.equal(attempt.reason, projected.currentActivityEn)
  await runs.tryStart(answer.id)
  await context.waitFor(() => assert.ok(runs.getRunView(answer.id).pid), { timeout: 20_000, interval: 40 })
  assert.equal(projects.get(repo.id).writerLock, run.id)
  assert.equal(runs.getRunView(writer.id).state, 'queued')
  approvals.decide(approvalCreated.id, { decision: 'rejected' })
  assert.equal((await runs.tryStart(writer.id)).started, false)
  assert.equal(projects.get(repo.id).writerLock, run.id)
  const replacement = (await unlock(expected)).json().data.approvalCreated
  approvals.decide(replacement.id, { decision: 'approved' })
  await context.waitFor(() => assert.ok(runs.getRunView(writer.id).pid), { timeout: 20_000, interval: 40 })
  assert.equal(projects.get(repo.id).writerLock, writer.id)
})

test('mission cancellation preflights pending unlocks before changing the mission or any sibling run', async context => {
  const { app, approvals, db, missions, projects, repo, run, runs, expected, unlock } = await setup(context)
  const sibling = (await runs.createRun({
    missionId: run.missionId, projectId: repo.id, baseCommit: repo.lastCommit, turnState: 'pending_dependency',
    task: 'Waiting sibling', prompt: 'MODE:SLEEP', harness: 'PI', deferStart: true,
  })).run
  const { approvalCreated } = (await unlock(expected)).json().data
  const before = missions.getMissionOnly(run.missionId)
  const cancel = () => app.inject({ method: 'POST', url: `/api/v1/missions/${run.missionId}/cancel`, payload: {} })
  const failed = await cancel()
  assert.equal(failed.statusCode, 409)
  assert.equal(failed.json().error.code, 'APPROVAL_ALREADY_PENDING')
  assert.equal(failed.json().error.details.approvalId, approvalCreated.id)
  assert.equal(missions.getMissionOnly(run.missionId).phase, before.phase)
  assert.equal(missions.getMissionOnly(run.missionId).status, before.status)
  assert.equal(runs.getRunView(run.id).state, 'blocked')
  assert.equal(runs.getRunView(sibling.id).state, 'queued')
  assert.equal(projects.get(repo.id).writerLock, run.id)
  assert.equal(db.prepare(`SELECT 1 FROM mission_decisions WHERE mission_id = ? AND decision = 'canceled_by_human'`)
    .get(run.missionId), undefined)
  approvals.decide(approvalCreated.id, { decision: 'approved' })
  const succeeded = await cancel()
  assert.equal(succeeded.statusCode, 200)
  assert.equal(succeeded.json().data.mission.phase, 'canceled')
  assert.equal(runs.getRunView(sibling.id).state, 'canceled')
})
