import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext, participants: string[], name = 'Recover verification') {
  const root = makeTempDir('relay-verification-recovery-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { collaboration, missions, projects, runs } = instance.services
  const repositories = await Promise.all(participants.map(code => projects.register({
    code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'], autoCrossReview: false,
  })))
  const { id } = missions.create({ name, owner: 'Operator', brief: name, projectIds: repositories.map(repo => repo.id), intent: 'build' })
  const threads = collaboration.ensureThreadsForMission(id)
  const plan = collaboration.createPlanFromAnalysis(id, {
    state: 'complete', candidates: [], reports: [],
    plan: { summary: name, participants, skipped: [], interfaces: [], warnings: [], createdAt: new Date().toISOString() },
  })!
  collaboration.markPlanAligned(id, plan.id)
  const original = runs.createRun.bind(runs)
  let missed = false
  context.mock.method(runs, 'createRun', async (input: Parameters<typeof original>[0]) => {
    if (!missed && input.turnKind === 'verify' && input.threadId === threads.find(thread => thread.projectCode === 'WEB')!.id) {
      missed = true
      throw new Error('Verification dispatch interrupted')
    }
    return original(input)
  })
  const snapshot = () => collaboration.getSnapshot(id)
  await collaboration.startImplementation(id)
  await context.waitFor(() => {
    assert.ok(missed)
    const current = snapshot()
    assert.ok(!current.mission.activeRuns && current.turns.every(run => run.finalization?.state === 'completed'))
    assert.ok(participants.length === 1 || current.verifications.length > 0)
  }, { timeout: 30_000, interval: 100 })
  return { app: instance.app, id, snapshot, collaboration }
}

test('continue_mission keeps accepted steps and passed reports and dispatches only the missing repository', async context => {
  const { app, id, snapshot, collaboration } = await setup(context, ['API', 'WEB'])
  collaboration.finalizeVerification(id)
  const partial = snapshot()
  assert.equal(partial.mission.phase, 'verifying')
  assert.equal(partial.mission.status, 'watching')
  assert.ok(partial.steps.every(step => step.state === 'done' && step.acceptanceState === 'accepted'))
  assert.deepEqual(partial.verifications.map(report => [report.scope, report.subject, report.state]), [['repo', 'API', 'passed']])
  assert.deepEqual(partial.escalations, [])
  const action = partial.actions.find(candidate => candidate.kind === 'continue_mission')
  assert.ok(action?.enabled)
  assert.match(action.reason, /WEB/)
  assert.doesNotMatch(action.reason, /API/)

  const result = await app.inject({
    method: 'POST', url: `/api/v1/missions/${id}/actions/${action.id}`, payload: { kind: action.kind },
  })
  assert.equal(result.statusCode, 200, result.body)
  await context.waitFor(() => assert.equal(snapshot().mission.status, 'completed'), { timeout: 30_000, interval: 100 })
  const finished = snapshot()
  assert.deepEqual(finished.steps, partial.steps)
  assert.deepEqual(finished.verifications.find(report => report.subject === 'API'), partial.verifications[0])
  assert.deepEqual(finished.turns.filter(turn => turn.turnKind === 'verify').map(turn => turn.projectCode).sort(), ['API', 'WEB'])
  assert.equal(finished.turns.length, partial.turns.length + 1)
  assert.ok(finished.verifications.every(report => report.state === 'passed'))
})

test('zero verification starts cannot reuse successful implementation evidence', async context => {
  const { snapshot } = await setup(context, ['WEB'])
  const current = snapshot()
  assert.equal(current.mission.phase, 'verifying')
  assert.deepEqual(current.verifications, [])
  assert.match(current.actions.find(action => action.kind === 'continue_mission')?.reason ?? '', /WEB/)
})

test('a real failed report still reopens its repository, not an independent missing one', async context => {
  const { snapshot } = await setup(context, ['API', 'WEB'], 'VERIFY_FAIL_API')
  const current = snapshot()
  assert.equal(current.mission.phase, 'reworking')
  assert.equal(current.steps.find(step => step.projectCode === 'API')?.acceptanceState, 'rework')
  assert.equal(current.steps.find(step => step.projectCode === 'WEB')?.acceptanceState, 'accepted')
  assert.ok(current.escalations.length)
  assert.ok(!current.actions.some(action => action.kind === 'continue_mission'))
})
