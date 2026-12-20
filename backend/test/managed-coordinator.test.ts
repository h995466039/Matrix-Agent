import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readManagedSession } from '../src/coordinator-runtime/session.js'
import type { ManagedSession } from '../src/types/conversation.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext, codes = ['API']) {
  const root = makeTempDir('relay-coordinator-')
  const create = () => createTestApp(root, { coordinatorEnabled: true })
  const relay = await create()
  context.after(() => relay.close())
  const { app, services } = relay
  const projectIds: string[] = []
  for (const code of codes) {
    const project = await services.projects.register({
      name: code, code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'], autoCrossReview: false,
    })
    projectIds.push(project.id)
  }
  const space = services.spaces.create({ name: '订单系统', projectIds })
  async function start(brief: string, intent = 'build') {
    const response = await app.inject({ method: 'POST', url: `/api/v1/spaces/${space.id}/tasks`,
      payload: { brief, name: brief, intent, managed: true } })
    assert.equal(response.statusCode, 201, response.body)
    const mission = response.json().data.mission
    assert.equal(mission.managed, true)
    assert.deepEqual(mission.projectIds, [])
    return mission.id as string
  }
  const command = (missionId: string, payload: object, key: string = randomUUID()) => app.inject({ method: 'POST',
    url: `/api/v1/conversations/${missionId}/commands`, payload, headers: { 'Idempotency-Key': key } })
  async function wait(missionId: string, predicate: (session: ManagedSession) => boolean) {
    const deadline = Date.now() + 35_000
    while (Date.now() < deadline) {
      const session = readManagedSession(services, missionId)
      if (predicate(session)) return session
      if (session.job?.state === 'failed') assert.fail(JSON.stringify(session))
      await delay(100)
    }
    const snapshot = services.collaboration.getSnapshot(missionId)
    throw new Error(JSON.stringify({ session: readManagedSession(services, missionId), status: snapshot.mission.status,
      phase: snapshot.mission.phase, analysis: snapshot.mission.analysis, plan: snapshot.plan?.state,
      turns: services.collaboration.listTurns(missionId).map(turn => [turn.turnKind, turn.state, turn.blockedReason]) }))
  }
  return { ...relay, ...services, start, command, wait, create, space }
}

test('PM owns discovery, follow-up, single authorization, execution and verified report without touching unselected repos', async context => {
  const { app, db, start, wait, command, collaboration, services, spaces, space } = await setup(context, ['API','WEB','IDLE'])
  const missionId = await start('实现跨仓库结算')
  spaces.update(space.id, { coordinator: { harness: 'DSH' } })
  const session = await wait(missionId, current => !!current.authorization && !current.job)
  assert.equal(session.harness, 'PI')
  assert.deepEqual(session.selectedProjects.sort(), ['API','WEB'])
  assert.deepEqual(collaboration.getSnapshot(missionId).threads.map(thread => thread.projectCode).sort(), ['API','WEB'])
  assert.match(session.entries.find(entry => entry.state === 'route')!.body, /不派发：IDLE/)
  assert.ok(session.entries.some(entry => entry.state === 'report' && entry.evidenceSeqs?.length))
  assert.ok(session.entries.every(entry => entry.actor !== 'agent'))
  const turns = () => collaboration.listTurns(missionId).map(turn => turn.turnKind).sort()
  assert.deepEqual(turns(), ['align','align','analysis','analysis'])
  const legacy = await app.inject({ method: 'POST', url: `/api/v1/missions/${missionId}/implement`, payload: {} })
  assert.equal(legacy.statusCode, 409)
  assert.equal((await command(missionId, { kind: 'authorize', digest: 'stale' })).statusCode, 409)
  const question = { kind: 'ask', text: '做到哪了？' }
  const ask = await command(missionId, question, 'ask-once')
  assert.equal(ask.statusCode, 200, ask.body)
  assert.equal((await command(missionId, question, 'ask-once')).statusCode, 200)
  const answered = await wait(missionId, current => !current.job)
  assert.equal(answered.entries.filter(entry => entry.state === 'ask').length, 2)
  assert.match(answered.entries.at(-1)!.body, /做到哪了/)
  assert.deepEqual(turns(), ['align','align','analysis','analysis'])
  const auth = { kind: 'authorize', digest: session.authorization!.digest }
  const startWork = await command(missionId, auth, 'authorize-once')
  assert.equal(startWork.statusCode, 200, startWork.body)
  assert.equal((await command(missionId, auth, 'authorize-once')).statusCode, 200)
  const result = await wait(missionId, current => !current.job && current.entries.some(entry => entry.body.includes('阶段汇报：completed')))
  assert.equal(result.authorization?.authorized, true)
  assert.equal(result.entries.filter(entry => entry.state === 'authorize').length, 1)
  assert.equal(db.prepare('SELECT count(*) AS count FROM mission_authorizations').get()?.count, 1)
  assert.deepEqual(turns(), ['align','align','analysis','analysis','verify','verify','work','work'])
  const response = await app.inject({ method: 'GET', url: `/api/v1/missions/${missionId}/coordinator?before=${result.entries.at(-1)!.seq}` })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json().data.entries, result.entries.slice(0, -1))
  const count = result.entries.length
  await delay(700)
  assert.equal(readManagedSession(services, missionId).entries.length, count)
})

test('PM rejects invalid scope without fallback, retries only a failed turn and never accepts ungrounded references', async context => {
  const { start, command, wait, collaboration } = await setup(context)
  for (const goal of ['PM_EMPTY','PM_UNKNOWN','PM_INVALID_JSON']) {
    const missionId = await start(goal)
    const failed = await wait(missionId, current => current.job?.state === 'failed')
    assert.deepEqual(failed.selectedProjects, [])
    assert.equal(failed.entries.at(-1)?.state, 'error')
    assert.equal((await command(missionId, { kind: 'retry', jobId: 'wrong' })).statusCode, 409)
    assert.equal((await command(missionId, { kind: 'retry', jobId: failed.job!.id })).statusCode, 200)
    const retried = await wait(missionId, current => current.job?.state === 'failed')
    assert.notEqual(retried.job?.id, failed.job?.id)
    assert.deepEqual(collaboration.listTurns(missionId), [])
  }
  const question = await start('查询现状', 'ask')
  const finished = await wait(question, current => !current.job && current.entries.some(entry => entry.state === 'report'))
  assert.equal(finished.authorization, undefined)
  assert.equal((await command(question, { kind: 'ask', text: 'PM_INVALID_REF' })).statusCode, 200)
  const failed = await wait(question, current => current.job?.state === 'failed')
  assert.ok(!failed.entries.some(entry => entry.evidenceSeqs?.includes(99999999)))
  assert.deepEqual(collaboration.listTurns(question).map(turn => turn.turnKind), ['answer'])
})

test('no participating repository is a blocked managed task, not goal completion', async context => {
  const { start, wait, missions } = await setup(context, ['SKIP'])
  const missionId = await start('无人参与')
  const result = await wait(missionId, current => !current.job && current.entries.some(entry => entry.state === 'report'))
  assert.equal(result.authorization, undefined)
  const mission = missions.getMissionOnly(missionId)
  assert.equal(mission.status, 'blocked')
  assert.equal(mission.analysis.state, 'blocked')
  assert.match(mission.analysis.reason!, /未完成/)
})

test('PM groups matching escalations, rejects a stale card and relays one decision once per project', async context => {
  const { start, wait, command, collaboration, services, db, app } = await setup(context, ['API','WEB'])
  const missionId = await start('协调订单超时处理')
  await wait(missionId, current => !!current.authorization && !current.job)
  const threads = collaboration.getSnapshot(missionId).threads
  const issue = { missionId, reason: 'policy', body: '失败后是否自动重试？' }
  const first = collaboration.escalate({ ...issue, threadId: threads[0]!.id })
  const stale = readManagedSession(services, missionId).decisions![0]!
  assert.equal(stale.ready, false)
  collaboration.escalate({ ...issue, threadId: threads[1]!.id })
  const current = await wait(missionId, session => !!session.decisions?.[0]?.ready)
  assert.equal(current.authorization, undefined)
  assert.equal(current.decisions!.length, 1)
  const decision = current.decisions![0]!
  assert.deepEqual(decision.projects.sort(), ['API','WEB'])
  assert.equal(decision.evidenceSeqs.length, 2)
  assert.match(decision.recommendation!, /保留现有约束/)
  assert.equal(collaboration.getInbox().length, 0)
  const old = await app.inject({ method: 'POST', url: `/api/v1/inbox/${first.id}/decide`, payload: { decision: 'answer', body: '跳过协调员' } })
  assert.equal(old.statusCode, 409, old.body)
  const reply = { kind: 'decide', decision: 'answer', text: '不自动重试', id: decision.id }
  assert.equal((await command(missionId, { ...reply, id: stale.id })).statusCode, 409)
  assert.equal((await command(missionId, reply, 'decision-once')).statusCode, 200)
  assert.equal((await command(missionId, reply, 'decision-once')).statusCode, 200)
  assert.equal((await command(missionId, reply)).statusCode, 409)
  const relayed = db.prepare("SELECT * FROM mission_messages WHERE mission_id = ? AND source_key LIKE 'pm-decision:%'").all(missionId)
  assert.equal(relayed.length, 2)
  assert.deepEqual(new Set(relayed.map(row => row.to_thread_id)), new Set(threads.map(thread => thread.id)))
  const final = await wait(missionId, session => !session.job && !!session.authorization)
  assert.equal(final.entries.filter(entry => entry.state === 'decide').length, 1)
  assert.deepEqual(final.decisions, [])
  assert.ok(collaboration.listTurns(missionId).every(turn => ['analysis','align'].includes(turn.turnKind!)))
})

test('rejecting a budget request never grants a turn or schedules replies', async context => {
  const { db, start, wait, command, collaboration } = await setup(context)
  const missionId = await start('约束回答预算')
  await wait(missionId, session => !session.job && !!session.authorization)
  const thread = collaboration.getSnapshot(missionId).threads[0]!
  const turns = collaboration.listTurns(missionId).length
  collaboration.escalate({ missionId, threadId: thread.id, reason: 'turn_budget', body: '请求增加预算' })
  const current = await wait(missionId, session => !!session.decisions?.[0]?.ready)
  const decision = { kind: 'decide', id: current.decisions![0]!.id, text: '不再增加预算' }
  assert.equal((await command(missionId, { ...decision, decision: 'answer' })).statusCode, 409)
  assert.equal((await command(missionId, { ...decision, decision: 'reject' })).statusCode, 200)
  await wait(missionId, session => !session.job && session.entries.some(entry => entry.body.includes('拒绝请求')))
  const after = db.prepare('SELECT turn_budget, round_grants, state FROM mission_threads WHERE id = ?').get(thread.id)!
  assert.equal(after.turn_budget, thread.turnBudget)
  assert.equal(after.round_grants, thread.roundGrants)
  assert.equal(after.state, 'escalated')
  assert.equal(collaboration.listTurns(missionId).length, turns)
})

test('cancel aborts PM; shutdown and stale jobs require an explicit retry, not a silent paid replay', async context => {
  const { app, start, wait, command, close, create, db } = await setup(context)
  const canceled = await start('PM_SLOW 取消')
  await wait(canceled, session => session.job?.state === 'running')
  const response = await app.inject({ method: 'POST', url: `/api/v1/missions/${canceled}/cancel`, payload: {} })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal((await command(canceled, { kind: 'ask', text: '再问一次' })).statusCode, 409)
  const interrupted = await start('PM_SLOW 中断')
  await wait(interrupted, session => session.job?.state === 'running')
  const stale = await start('模拟突然断电')
  db.prepare("UPDATE coordinator_jobs SET state = 'running' WHERE mission_id = ?").run(stale)
  await close()
  const reopened = await create()
  context.after(() => reopened.close())
  await delay(600)
  for (const id of [interrupted, stale]) {
    const session = readManagedSession(reopened.services, id)
    assert.equal(session.job?.state, 'failed')
    assert.match(session.entries.at(-1)!.body, /中断/)
  }
  assert.equal(readManagedSession(reopened.services, canceled).job, undefined)
  assert.equal(reopened.services.db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count, 0)
})

test('transient write failure keeps a paid coordinator answer and retries saving it without another model call', async context => {
  const { start, wait, command, db, events, services } = await setup(context)
  const missionId = await start('阶段汇报写入重试')
  const ready = await wait(missionId, session => !session.job && !!session.authorization)
  assert.equal((await command(missionId, { kind: 'authorize', digest: ready.authorization!.digest }, 'authorize-write-retry')).statusCode, 200)
  await wait(missionId, session => !session.job && session.entries.some(entry => entry.body.includes('阶段汇报：completed')))
  db.exec(`CREATE TEMP TRIGGER reject_coordinator_answer BEFORE INSERT ON conversation_entries
    WHEN NEW.actor = 'coordinator' AND json_extract(NEW.metadata, '$.state') = 'ask'
    BEGIN SELECT RAISE(ABORT, 'simulated answer write failure'); END`)
  const usage: number[] = []
  const unsubscribe = events.subscribe(event => {
    if (event.type === 'coordinator.capacity') usage.push((event.payload as { coordinatorRunning: number }).coordinatorRunning)
  })
  context.after(unsubscribe)
  assert.equal((await command(missionId, { kind: 'ask', text: '请核对当前进展' }, 'ask-write-retry')).statusCode, 200)
  await context.waitFor(() => assert.deepEqual(usage, [1, 0]), { timeout: 20_000 })
  await delay(1_200)
  const pending = services.db.prepare("SELECT id, state FROM coordinator_jobs WHERE mission_id = ? AND kind = 'ask'").get(missionId)!
  assert.equal(pending.state, 'running')
  assert.equal(readManagedSession(services, missionId).job?.state, 'running')
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM conversation_entries WHERE mission_id = ? AND actor = 'coordinator' AND json_extract(metadata, '$.state') = 'ask'").get(missionId)!.count, 0)
  db.exec('DROP TRIGGER reject_coordinator_answer')
  const saved = await wait(missionId, session => !session.job && session.entries.some(entry => entry.state === 'ask' && entry.actor === 'coordinator'))
  assert.ok(saved.entries.some(entry => entry.actor === 'coordinator' && entry.state === 'ask'))
  assert.deepEqual(usage, [1, 0])
})

test('agreeing words in an ordinary question never authorize managed work', async context => {
  const { start, wait, command, db, services } = await setup(context)
  const missionId = await start('可以继续开发吗')
  const ready = await wait(missionId, session => !session.job && !!session.authorization)
  let replies = 0
  for (const text of ['可以', '继续', '好的，开始吧']) {
    const response = await command(missionId, { kind: 'ask', text })
    assert.equal(response.statusCode, 200, response.body)
    replies += 1
    await wait(missionId, session => !session.job &&
      session.entries.filter(entry => entry.state === 'ask' && entry.actor === 'coordinator').length >= replies)
  }
  const after = readManagedSession(services, missionId)
  assert.equal(after.authorization?.digest, ready.authorization!.digest)
  assert.equal(after.authorization?.authorized, false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM mission_authorizations WHERE mission_id = ?').get(missionId)!.count, 0)
  assert.equal(services.collaboration.listTurns(missionId).filter(turn => turn.turnKind === 'work').length, 0)
})
