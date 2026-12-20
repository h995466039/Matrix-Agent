import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { readMissionReplay } from '../src/conversation/replay.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext) {
  const root = makeTempDir('relay-replay-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { db, projects, missions } = instance.services
  const project = await projects.register({
    code: 'WEB', name: 'Web', path: createTempGitRepo(root), allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const mission = missions.create({ name: '回放任务', owner: 'Operator', brief: '核对历史只读回放', projectIds: [project.id], intent: 'build' })
  function add(kind: string, actor: string, body: string, metadata: object, author = 'Relay') {
    db.prepare(`INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(mission.id, kind, new Date().toISOString(), actor, author, body, JSON.stringify(metadata))
    return Number((db.prepare('SELECT last_insert_rowid() AS seq').get() as { seq: number }).seq)
  }
  const question = add('message', 'agent', 'WEB 问题：过期时间是多少？', {
    state: 'question', sourceId: 'MSG-Q', projectCode: 'WEB', toProjectCode: 'API', topic: '过期',
  }, 'PI')
  const answer = add('message', 'agent', 'API 答复：15 分钟。', {
    state: 'answer', sourceId: 'MSG-A', parentId: 'MSG-Q', projectCode: 'API', toProjectCode: 'WEB', topic: '过期',
  }, 'PI')
  const artifact = add('artifact', 'system', 'login.patch', {
    state: 'patch', sourceId: 'ART-1', projectCode: 'WEB', runId: 'RUN-1', attempt: 1,
  })
  const delivery = add('delivery', 'human', '接受交付', { state: 'accepted', sourceId: 'DEC-1' }, 'Operator')
  return { ...instance.services, project, mission, question, answer, artifact, delivery, add }
}

test('replay at a record never exposes future answers, artifacts or sign-off', async context => {
  const { db, mission, question, answer, artifact, delivery } = await setup(context)
  const before = readMissionReplay(db, mission.id, question, '')
  assert.equal(before.missionId, mission.id)
  assert.equal(before.at, question)
  assert.equal(before.anchor.seq, question)
  assert.equal(before.coverage, 'complete')
  assert.ok(Number.isSafeInteger(before.previous) && before.previous! < question)
  assert.ok(before.goal)
  assert.ok(before.timeline.every(entry => entry.seq <= question))
  assert.ok(!JSON.stringify(before).includes('15 分钟'))
  assert.ok(!JSON.stringify(before).includes('login.patch'))
  assert.ok(!JSON.stringify(before).includes('接受交付'))
  assert.equal(before.delivery, undefined)

  const atAnswer = readMissionReplay(db, mission.id, answer, '')
  assert.equal(atAnswer.previous, question)
  assert.ok(atAnswer.anchor.body.includes('15 分钟'))
  assert.ok(atAnswer.timeline.every(entry => entry.seq <= answer))
  assert.ok(!JSON.stringify(atAnswer).includes('login.patch'))
  assert.ok(!JSON.stringify(atAnswer).includes('接受交付'))
  assert.equal(atAnswer.delivery, undefined)
  assert.ok(atAnswer.relations.some(relation => relation.records.some(record => record.seq === question)))

  const atDelivery = readMissionReplay(db, mission.id, delivery, '')
  assert.equal(atDelivery.delivery?.seq, delivery)
  assert.ok(atDelivery.projects.some(entry => entry.seq === artifact) || atDelivery.timeline.some(entry => entry.seq === artifact))
  assert.ok(atDelivery.timeline.every(entry => entry.seq <= delivery))
  assert.throws(() => readMissionReplay(db, mission.id, 999_999, ''), { statusCode: 404 })
})

test('replay rejects an anchor that belongs to another mission', async context => {
  const { db, project, mission, missions } = await setup(context)
  const other = missions.create({ name: '另一个任务', owner: 'Operator', brief: '隔离', projectIds: [project.id], intent: 'build' })
  db.prepare(`INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    VALUES (?, 'goal', ?, 'system', 'Relay', '其他任务的目标', '{}', NULL)`).run(other.id, new Date().toISOString())
  const foreign = Number((db.prepare('SELECT last_insert_rowid() AS seq').get() as { seq: number }).seq)
  assert.throws(() => readMissionReplay(db, mission.id, foreign, ''), { statusCode: 404 })
})
