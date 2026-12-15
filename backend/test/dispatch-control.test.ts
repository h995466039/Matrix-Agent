import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

test('A dispatch hold survives restart; stale releases do not spend a slot or start a worktree', async t => {
  const root = makeTempDir('relay-hold-')
  let relay = await createTestApp(root)
  t.after(() => relay.close())
  const project = await relay.services.projects.register({ code: 'API', name: 'API', path: createTempGitRepo(root, 'api'), allowedHarnesses: ['PI'] })
  const mission = relay.services.missions.create({ name: 'Hold and steer', owner: 'Operator', brief: 'Review the order flow', projectIds: [project.id], intent: 'build' })
  const thread = relay.services.collaboration.ensureThreadsForMission(mission.id)[0]!
  const control = (payload: Record<string, string>) => relay.app.inject({ method: 'POST', url: `/api/v1/missions/${mission.id}/control`, payload })
  const state = () => relay.services.collaboration.getSnapshot(mission.id)
  const hold = await control({ action: 'hold', text: '请等订单规范确认后再开始。' })
  assert.equal(hold.statusCode, 200, hold.body)
  const holdId = state().mission.dispatchHold!.id
  assert.equal((await control({ action: 'hold' })).statusCode, 409)
  assert.equal((await control({ action: 'direct', text: ' ' })).statusCode, 400)
  assert.equal((await control({ action: 'direct', text: 'wrong source', messageId: 'not-in-this-mission' })).statusCode, 404)
  const direction = '本次只修改订单提示，不改扣款流程。'
  const direct = await control({ action: 'direct', text: direction, messageId: hold.json().data.message.id })
  assert.equal(direct.statusCode, 200, direct.body)
  assert.equal(state().turns.length, 0)
  const work = await relay.services.collaboration.createTurn(mission.id, thread.id, {
    kind: 'work', task: 'Check order messages', prompt: 'MODE:NOOP', skipCoordinator: true,
  })
  const checkHeld = async () => {
    const attempt = await relay.services.runs.tryStart(work.id)
    assert.equal(attempt.started, false)
    const view = relay.services.runs.getRunView(work.id)
    assert.equal(view.state, 'queued')
    assert.match(view.currentActivity, /暂缓/)
    assert.ok(!view.pid && !view.worktree)
    assert.equal(relay.services.projects.get(project.id).writerLock, null)
    const bootstrap = (await relay.app.inject({ method: 'GET', url: '/api/v1/bootstrap' })).json().data
    assert.equal(bootstrap.missions[0].dispatchHold.id, holdId)
    assert.equal(bootstrap.missions[0].runningTurns, 0)
    assert.equal(bootstrap.missions[0].queuedTurns, 1)
    assert.deepEqual(bootstrap.capacity, [{ harness: 'PI', running: 0, queued: 1 }])
  }
  await checkHeld()
  await relay.close()
  relay = await createTestApp(root)
  assert.equal((await control({ action: 'resume', holdId: 'stale' })).statusCode, 409)
  await checkHeld()
  const release = await control({ action: 'resume', holdId })
  assert.equal(release.statusCode, 200, release.body)
  assert.equal((await control({ action: 'resume', holdId })).statusCode, 409)
  const done = await waitForRunState(relay.app, work.id, ['completed', 'failed'], 30000)
  assert.equal(done.state, 'completed', done.currentActivity)
  const context = JSON.parse(readFileSync(join(done.worktree, '.relay', 'context.json'), 'utf8'))
  assert.ok(context.memory.some((m: {body: string}) => m.body === direction))
  assert.equal(state().mission.dispatchHold, undefined)
  assert.equal(state().turns.length, 1)
  assert.equal(state().messages.filter(m => m.authorType === 'human').length, 3)
})

test('Questions, answers and broadcast triggers stay inside their own mission', async t => {
  const root = makeTempDir('relay-routing-')
  const relay = await createTestApp(root)
  t.after(() => relay.close())
  const { collaboration, missions, projects } = relay.services
  const register = (code: string) => projects.register({ code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'] })
  const ids = [(await register('WEB')).id, (await register('API')).id]
  const make = (name: string) => missions.create({ name, owner: 'Operator', brief: name, intent: 'build', projectIds: ids })
  const a = make('First mission')
  const b = make('Second mission')
  const threads = collaboration.ensureThreadsForMission(a.id)
  const [web, api] = [threads.find(t => t.projectCode === 'WEB')!, threads.find(t => t.projectCode === 'API')!]
  const unrelated = collaboration.ensureThreadsForMission(b.id)[0]!
  const common = { authorType: 'agent' as const, authorName: 'API', body: 'Confirm error behavior', requiresHuman: false, round: 1 }
  const q = collaboration.createMessage({ ...common, missionId: a.id, threadId: web.id, toThreadId: api.id, type: 'question' })
  collaboration.createMessage({ ...common, missionId: b.id, threadId: unrelated.id, type: 'answer', parentId: q.id })
  collaboration.createMessage({ ...common, missionId: a.id, threadId: web.id, type: 'answer', parentId: q.id })
  assert.equal(collaboration.getSnapshot(a.id).mission.openQuestions, 1)
  collaboration.createMessage({ ...common, missionId: a.id, threadId: api.id, toThreadId: web.id, type: 'answer', parentId: q.id })
  const snapshot = collaboration.getSnapshot(a.id)
  assert.equal(snapshot.mission.openQuestions, 0)
  assert.equal(snapshot.messages.find(m => m.id === q.id)?.state, 'resolved')
  const stale = await relay.app.inject({ method: 'POST', url: `/api/v1/messages/${q.id}/reply`, payload: { body: 'Late answer' } })
  assert.equal(stale.statusCode, 409)
  const c = make('No traffic')
  collaboration.ensureThreadsForMission(c.id)
  collaboration.dispatchPendingReplies(c.id)
  assert.equal(collaboration.getSnapshot(c.id).turns.length, 0)
})
