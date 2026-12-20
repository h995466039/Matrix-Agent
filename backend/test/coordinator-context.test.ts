import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { buildContext, parseReport, parseRouting } from '../src/coordinator-runtime/protocol.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function setup(context: TestContext) {
  const root = makeTempDir('relay-context-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { db, projects, missions, spaces, services } = { ...instance, ...instance.services }
  const project = await projects.register({
    code: 'API', name: 'API', path: createTempGitRepo(root), allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const space = spaces.create({ name: '上下文', projectIds: [project.id] })
  const mission = spaces.createTask(space.id, { name: '上下文任务', brief: '核对上下文覆盖与未决事项', intent: 'build' })
  db.prepare(`INSERT INTO coordinator_sessions(mission_id, roster_json, route_json) VALUES (?, ?, ?)`)
    .run(mission.id, JSON.stringify([{ id: project.id, code: 'API', name: 'API' }]),
      JSON.stringify({ summary: 'API', candidates: [{ projectCode: 'API', focus: '核对接口' }] }))
  return { ...instance, ...instance.services, project, space, mission, services }
}

function entry(db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } }, missionId: string, body: string, kind = 'run') {
  db.prepare(`INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    VALUES (?, ?, ?, 'system', 'Relay', ?, ?, NULL)`).run(missionId, kind, new Date().toISOString(), body,
    JSON.stringify({ state: 'running' }))
  return Number((db.prepare('SELECT last_insert_rowid() AS seq').get() as { seq: number }).seq)
}

test('context keeps an old unresolved blocker inside the fact budget and reports omitted coverage', async context => {
  const { db, mission, collaboration, services } = await setup(context)
  const pending = collaboration.createMessage({
    missionId: mission.id, authorType: 'system', authorName: 'Relay', type: 'escalation', topic: '旧升级',
    body: '旧升级仍待用户裁决。', requiresHuman: true, round: 1,
  })
  const pendingSeq = Number((db.prepare(`SELECT seq FROM conversation_entries WHERE mission_id = ?
    AND json_extract(metadata, '$.sourceId') = ?`).get(mission.id, pending.id) as { seq: number }).seq)
  const omitted: number[] = []
  for (let index = 0; index < 40; index += 1) {
    const seq = entry(db, mission.id, `普通进展 #${index}`)
    if (index < 20) omitted.push(seq)
  }
  const latestSeq = entry(db, mission.id, '最新进展')
  const built = buildContext(services, services.missions.getMissionOnly(mission.id),
    { id: 'JOB-1', missionId: mission.id, kind: 'ask', state: 'running' }, [])
  assert.equal(built.coverage.throughSeq, Number((db.prepare('SELECT high_water FROM conversations WHERE mission_id = ?')
    .get(mission.id) as { high_water: number }).high_water))
  assert.ok(built.coverage.total > 28)
  assert.ok(built.coverage.included <= 28)
  assert.equal(built.coverage.omitted, built.coverage.total - built.coverage.included)
  assert.equal(built.coverage.partial, true)
  assert.ok(built.facts.includes(pendingSeq), 'unresolved blocker must stay in context')
  assert.ok(built.facts.includes(latestSeq), 'latest progress is included')
  assert.ok(built.facts.length <= 28)
  assert.deepEqual(built.facts, [...built.facts].sort((left, right) => left - right))
  assert.equal(built.facts.length, new Set(built.facts).size)
  assert.equal(built.coverage.coveredFromSeq, built.facts[0])
  assert.equal(built.coverage.coveredToSeq, built.facts.at(-1))
  assert.ok(built.prompt.includes('"omitted"'))
  assert.ok(built.prompt.includes('不得声称没有风险'))
  assert.ok(built.prompt.includes('1 至 12 个去重整数'), 'prompt states the evidenceSeqs upper bound')
  const accepted = parseReport(JSON.stringify({ summary: '旧升级仍待裁决，其余为普通进展。', evidenceSeqs: [pendingSeq] }), built.facts)
  assert.deepEqual(accepted.evidenceSeqs, [pendingSeq])
  const fenced = parseReport('先给结论：\n```json\n' + JSON.stringify({ summary: '围栏内的汇报也能解析。', evidenceSeqs: [pendingSeq] }) + '\n```', built.facts)
  assert.equal(fenced.summary, '围栏内的汇报也能解析。')
  assert.throws(() => parseReport(JSON.stringify({ summary: '多出字段。', evidenceSeqs: [pendingSeq], extra: 1 }), built.facts),
    /额外字段\(extra\)/)
  assert.throws(() => parseReport(JSON.stringify({ summary: '引用了未提供的记录。', evidenceSeqs: [omitted[0]!] }), built.facts))
  assert.throws(() => parseReport(JSON.stringify({ summary: '引用了不存在的序号。', evidenceSeqs: [999999] }), built.facts))
  assert.throws(() => parseReport(JSON.stringify({ summary: '引用太多记录。',
    evidenceSeqs: Array.from({ length: 13 }, () => pendingSeq) }), built.facts), /evidenceSeqs\(too_big\)/)
})

test('small conversations report complete coverage without omission', async context => {
  const { db, mission, services } = await setup(context)
  const seq = entry(db, mission.id, '唯一一条进展')
  const built = buildContext(services, services.missions.getMissionOnly(mission.id),
    { id: 'JOB-2', missionId: mission.id, kind: 'ask', state: 'running' }, [])
  assert.equal(built.coverage.partial, false)
  assert.equal(built.coverage.omitted, 0)
  assert.ok(built.facts.includes(seq))
  assert.equal(built.coverage.coveredToSeq, built.facts.at(-1))
})

test('routing validation rejects empty, duplicate and unknown project selections', () => {
  const roster = [{ id: 'p1', code: 'API', name: 'API' }, { id: 'p2', code: 'WEB', name: 'WEB' }]
  assert.deepEqual(parseRouting(JSON.stringify({ summary: '只查 API', candidates: [{ projectCode: 'api', focus: '接口' }] }), roster),
    { route: { summary: '只查 API', candidates: [{ projectCode: 'API', focus: '接口' }] }, ids: ['p1'] })
  for (const invalid of [
    { summary: '空', candidates: [] },
    { summary: '重复', candidates: [{ projectCode: 'API', focus: 'a' }, { projectCode: 'api', focus: 'b' }] },
    { summary: '越界', candidates: [{ projectCode: 'IDLE', focus: 'a' }] },
    { summary: '额外字段', candidates: [{ projectCode: 'API', focus: 'a', projectId: 'p1' }] },
  ]) {
    assert.throws(() => parseRouting(JSON.stringify(invalid), roster), /未提供|重复|不属于/)
  }
})
