import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readSpaceSession } from '../src/coordinator-runtime/space.js'
import { spaceInput } from '../src/coordinator-runtime/space-facts.js'
import type { SpaceSession } from '../src/types/conversation.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext) {
  const root = makeTempDir('relay-space-pm-')
  const open = () => createTestApp(root, { coordinatorEnabled: true })
  const instance = await open()
  context.after(() => instance.close())
  const { app, services } = instance
  const { projects, spaces } = services
  const project = await projects.register({ code: 'WEB', name: 'Web', path: createTempGitRepo(root), allowedHarnesses: ['PI'] })
  const space = spaces.create({ name: '用户空间', projectIds: [project.id], coordinator: { model: 'test-snapshot' } })
  const url = `/api/v1/spaces/${space.id}/coordinator`
  const command = (payload: object, key: string = randomUUID()) => app.inject({
    method: 'POST', url: `${url}/commands`, payload, headers: { 'Idempotency-Key': key },
  })
  const ask = (text: string, key?: string) => command({ kind: 'ask', text }, key)
  const get = async (before?: number) => {
    const response = await app.inject({ method: 'GET', url: before === undefined ? url : `${url}?before=${before}` })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    return response.json().data as SpaceSession
  }
  const wait = (state?: 'running' | 'failed') => context.waitFor(() => {
    const session = readSpaceSession(services, space.id)
    assert.equal(session.job?.state, state, JSON.stringify(session))
    return session
  }, { timeout: 12_000, interval: 60 })
  return { ...instance, ...services, url, space, project, ask, command, get, wait, open, root }
}

test('space answers cite public events from this space only, using a frozen model and no dispatch', async context => {
  const { db, services, project, spaces, space, ask, get, wait, root, events } = await setup(context)
  const first = spaces.createTask(space.id, { name: '登录', brief: '登录回归' })
  const second = spaces.createTask(space.id, { name: '注册', brief: '注册 API_KEY=private-detail' })
  const other = spaces.create({ name: '其他空间', projectIds: [project.id] })
  const unrelated = spaces.createTask(other.id, { name: '另一个功能', brief: '无关记录' })
  const watermarks = () => db.prepare('SELECT * FROM conversations ORDER BY mission_id').all().map(row => row.high_water)
  const before = watermarks()
  const seen: unknown[] = []
  context.after(events.subscribe(event => { if (event.type === 'space.coordinator.changed') seen.push(event.payload) }))
  assert.deepEqual((await get()).entries, [])
  const question = `这两项进展如何？${root} API_KEY=private-detail`
  const receipt = await ask(question, 'one')
  assert.equal(receipt.statusCode, 200, receipt.body)
  const jobId = receipt.json().data.job.id
  assert.equal(receipt.json().data.job.state, 'queued')
  assert.equal((await ask(question, 'one')).body, receipt.body)
  assert.equal((await ask('不同问题', 'one')).statusCode, 409)
  spaces.update(space.id, { coordinator: { harness: 'DSH', model: 'changed' } })
  const complete = await wait()
  assert.equal(complete.entries.length, 2)
  const answer = complete.entries.at(-1)!
  assert.equal(answer.actor, 'coordinator')
  assert.equal(answer.sourceId, jobId)
  assert.match(answer.body, /登录/)
  assert.match(answer.body, /注册/)
  assert.match(answer.topic!, /截至/)
  assert.deepEqual(new Set(answer.evidence?.map(item => item.missionId)), new Set([first.id, second.id]))
  assert.deepEqual(answer.evidence?.map(item => item.seq), answer.evidenceSeqs)
  assert.deepEqual((await get(answer.seq)).entries, complete.entries.slice(0, 1))
  assert.equal((await get(answer.seq)).highWater, answer.seq)
  const job = db.prepare('SELECT config_json, question, input_refs_json FROM space_coordinator_jobs WHERE id = ?').get(jobId)!
  const snapshot = JSON.parse(String(job.config_json))
  assert.equal(snapshot.harness, 'PI')
  assert.equal(snapshot.model, 'test-snapshot')
  const input = spaceInput(db, space.id, question, '', '')
  const publicData = JSON.stringify([job, complete, receipt.json(), seen])
  assert.doesNotMatch(publicData, /private-detail|另一个功能|无关记录/)
  assert.ok(!publicData.includes(JSON.stringify(root).slice(1, -1)))
  assert.ok(!input.prompt.includes(unrelated.id))
  assert.ok(seen.length >= 3 && seen.every(item => (item as { spaceId: string }).spaceId === space.id))
  assert.deepEqual(readSpaceSession(services, other.id).entries, [])
  assert.equal(services.runs.listRuns({}).total, 0)
  assert.equal(services.projects.get(project.id).writerLock, null)
  assert.deepEqual(watermarks(), before)
})

test('space command API requires explicit idempotency, enforces read-only modes and handles an empty space', async context => {
  const { app, command, ask, get, wait, spaces, space, url } = await setup(context)
  const missingKey = await app.inject({ method: 'POST', url: `${url}/commands`, payload: { kind: 'ask', text: 'hello' } })
  assert.equal(missingKey.statusCode, 400)
  assert.equal((await app.inject({ method: 'GET', url: `${url}?before=-1` })).statusCode, 400)
  assert.equal((await command({ kind: 'authorize', digest: 'invalid' })).statusCode, 400)
  assert.equal((await command({ kind: 'decide', decision: 'accept' })).statusCode, 400)
  assert.equal((await command({ kind: 'ask', text: 'test', spaceId: 'elsewhere' })).statusCode, 400)
  assert.equal((await command({ kind: 'retry', jobId: 'missing' })).statusCode, 409)
  assert.equal((await ask('   ')).statusCode, 400)
  assert.equal((await ask('<think>private</think>')).statusCode, 400)
  assert.equal((await get()).entries.length, 0)
  assert.equal((await ask('有什么任务？')).statusCode, 200)
  const session = await wait()
  assert.equal(session.entries.at(-1)?.actor, 'system')
  assert.match(session.entries.at(-1)!.body, /暂无可引用/)
  spaces.update(space.id, { coordinator: { enabled: false } })
  assert.equal((await ask('还在吗？')).statusCode, 409)
  assert.equal((await get()).entries.length, 2)
})

test('invalid references produce retryable system records, never an invented coordinator answer', async context => {
  const { spaces, space, ask, command, wait, db } = await setup(context)
  spaces.createTask(space.id, { name: '项目', brief: '目标' })
  assert.equal((await ask('PM_INVALID_REF')).statusCode, 200)
  const failed = await wait('failed')
  assert.equal(failed.entries.at(-1)!.actor, 'system')
  assert.match(failed.job!.error!, /证据/)
  assert.equal((await command({ kind: 'retry', jobId: 'wrong' })).statusCode, 409)
  const retry = { kind: 'retry', jobId: failed.job!.id }
  const receipt = await command(retry, 'retry')
  assert.equal(receipt.statusCode, 200)
  assert.equal((await command(retry, 'retry')).body, receipt.body)
  const repeated = await wait('failed')
  assert.notEqual(repeated.job!.id, failed.job!.id)
  assert.ok(repeated.entries.every(entry => entry.actor !== 'coordinator'))
  assert.equal((await command(retry)).statusCode, 409)
  assert.equal((await ask('重新提问')).statusCode, 200)
  assert.equal((await wait()).entries.at(-1)?.actor, 'coordinator')
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM space_coordinator_jobs').get()!.count, 3)
})

test('space turns serialize across capacity waits and interrupted calls require explicit retry after restart', async context => {
  const { spaces, space, runs, config, ask, wait, db, open, close, url } = await setup(context)
  spaces.createTask(space.id, { name: '进度', brief: '查询进度' })
  config.updateHarness('PI', { maxConcurrency: 1 })
  const gate = Promise.withResolvers<string>()
  const slot = runs.runCoordinator('PI', signal => {
    signal.addEventListener('abort', () => gate.resolve('stop'))
    return gate.promise
  })
  assert.equal((await ask('PM_SLOW', 'slow')).statusCode, 200)
  await context.waitFor(() => {
    const job = db.prepare('SELECT state, available_at, created_at FROM space_coordinator_jobs').get()!
    assert.equal(job.state, 'queued')
    assert.notEqual(job.available_at, job.created_at)
  }, { timeout: 6000 })
  assert.equal((await ask('another question')).statusCode, 409)
  gate.resolve('free')
  await slot
  const active = await wait('running')
  assert.equal((await ask('busy')).statusCode, 409)
  await close()
  const restarted = await open()
  context.after(() => restarted.close())
  const session = readSpaceSession(restarted.services, space.id)
  assert.equal(session.job?.id, active.job?.id)
  assert.equal(session.job?.state, 'failed')
  assert.match(session.job!.error!, /中断/)
  await delay(650)
  assert.equal(restarted.services.runs.coordinatorRunning('PI'), 0)
  const retry = await restarted.app.inject({ method: 'POST', url: `${url}/commands`,
    payload: { kind: 'retry', jobId: active.job!.id }, headers: { 'Idempotency-Key': 'manual' } })
  assert.equal(retry.statusCode, 200)
  assert.notEqual(retry.json().data.job.id, active.job?.id)
})

test('startup identifies abandoned turns once, paginates history and does not replay them', async context => {
  const { db, open, close, space, url, spaces } = await setup(context)
  spaces.createTask(space.id, { name: '已有任务', brief: '有可查询的记录' })
  const timestamp = new Date().toISOString()
  const insert = db.prepare(`INSERT INTO space_coordinator_jobs(id, space_id, question, state, config_json,
    available_at, created_at, updated_at) VALUES (?, ?, 'PM_SLOW', ?, ?, ?, ?, ?)`)
  const append = db.prepare(`INSERT INTO space_coordinator_entries(space_id, job_id, created_at, actor, state, body, refs_json)
    VALUES (?, ?, ?, 'human', 'ask', 'PM_SLOW', '[]')`)
  for (let index = 0; index <= 60; index++) {
    const jobId = `fixture-${index}`
    insert.run(jobId, space.id, index === 60 ? 'running' : 'completed', JSON.stringify(space.coordinator), timestamp, timestamp, timestamp)
    append.run(space.id, jobId, timestamp)
  }
  await close()
  const restarted = await open()
  context.after(() => restarted.close())
  await delay(450)
  const latest = readSpaceSession(restarted.services, space.id)
  assert.equal(latest.job?.state, 'failed')
  assert.equal(latest.entries.at(-1)?.state, 'error')
  assert.equal(latest.entries.length, 60)
  assert.equal(latest.hasMore, true)
  const earlier = await restarted.app.inject({ method: 'GET', url: `${url}?before=${latest.entries[0]!.seq}` })
  assert.equal(earlier.statusCode, 200)
  const page = earlier.json().data as SpaceSession
  assert.equal(page.entries.length, 2)
  assert.equal(page.hasMore, false)
  assert.equal(page.highWater, latest.highWater)
  assert.equal(restarted.services.runs.coordinatorRunning('PI'), 0)
  assert.equal(new Set([...page.entries, ...latest.entries].map(entry => entry.seq)).size, 62)
})

test('transient answer persistence failures retry the write without repeating a paid model call', async context => {
  const { spaces, space, ask, db, events, wait } = await setup(context)
  spaces.createTask(space.id, { name: '检查报告', brief: '查询进度' })
  const usage: number[] = []
  context.after(events.subscribe(event => {
    if (event.type === 'coordinator.capacity') usage.push((event.payload as { coordinatorRunning: number }).coordinatorRunning)
  }))
  db.exec(`CREATE TEMP TRIGGER reject_space_answer BEFORE INSERT ON space_coordinator_entries
    WHEN NEW.actor = 'coordinator' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`)
  assert.equal((await ask('最新情况？')).statusCode, 200)
  await context.waitFor(() => assert.deepEqual(usage, [1, 0]), { timeout: 10_000 })
  await delay(450)
  assert.equal(db.prepare('SELECT state FROM space_coordinator_jobs').get()!.state, 'running')
  db.exec('DROP TRIGGER reject_space_answer')
  const session = await wait()
  assert.equal(session.entries.length, 2)
  assert.equal(session.entries.at(-1)?.actor, 'coordinator')
  assert.deepEqual(usage, [1, 0])
})
