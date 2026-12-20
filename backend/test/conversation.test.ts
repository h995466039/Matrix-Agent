import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { appendPublicOutput, readConversation } from '../src/conversation/reader.js'
import type { ConversationPage } from '../src/types/conversation.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

async function until(condition: () => boolean, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('Conversation did not catch up before the deadline')
    await delay(50)
  }
}

test('conversation is transactional, paged, redacted and scoped to the actual request and reply', async context => {
  const root = makeTempDir('relay-conversations-')
  const instance = await createTestApp(root, { authToken: 'fixture-platform-token' })
  context.after(instance.close)
  const { db, collaboration, missions } = instance.services
  for (const code of ['WEB', 'AUTH']) {
    db.prepare(`INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
      last_commit, last_activity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'main', '["PI"]', 'work', '', '1', '1', '1')`)
      .run(code, code, code, code, code)
  }
  const create = (name: string) => missions.create({ name, owner: 'Operator', projectIds: ['WEB', 'AUTH'], brief: '确认登录有效期' })
  const mission = create('统一登录')
  const others = create('不应出现的目标')
  const threads = collaboration.ensureThreadsForMission(mission.id)
  const first = threads.find(thread => thread.projectCode === 'WEB')!
  const second = threads.find(thread => thread.projectCode === 'AUTH')!
  const url = `/api/v1/missions/${mission.id}/conversation`
  const get = (suffix = '') => instance.app.inject({ method: 'GET', url: `${url}${suffix}`, headers: { authorization: 'Bearer fixture-platform-token' } })
  assert.equal((await instance.app.inject({ method: 'GET', url })).statusCode, 401)
  const initial: ConversationPage = (await get()).json().data
  assert.equal(initial.coverage, 'complete')
  assert.deepEqual(initial.entries.map(entry => entry.kind), ['goal', 'mission'])
  const request = { missionId: mission.id, threadId: first.id, toThreadId: second.id, authorType: 'agent', authorName: 'Web',
    type: 'question', topic: '有效期', body: '单位是什么？ fixture-platform-token', round: 1, requiresHuman: false, sourceKey: 'unique-request' } as const
  assert.throws(() => db.transaction(() => {
    collaboration.createMessage(request)
    throw new Error('abort')
  }), /abort/)
  assert.deepEqual((await get()).json().data.entries, initial.entries)
  const question = collaboration.createMessage(request)
  assert.equal(collaboration.createMessage(request).id, question.id)
  collaboration.createMessage({ ...request, missionId: others.id, threadId: undefined, toThreadId: undefined, sourceKey: 'unrelated', body: 'other-mission' })
  const answer = collaboration.createMessage({ ...request, threadId: second.id, toThreadId: first.id, type: 'answer',
    authorName: 'Auth', parentId: question.id, body: '秒。', sourceKey: 'reply' })
  const head = await get('?limit=1')
  assert.equal(head.headers['cache-control'], 'no-store')
  const latest: ConversationPage = head.json().data
  assert.equal(latest.entries[0]?.sourceId, answer.id)
  assert.equal(latest.entries[0]?.parentId, question.id)
  assert.equal(latest.entries[0]?.projectCode, 'AUTH')
  assert.equal(latest.entries[0]?.toProjectCode, 'WEB')
  assert.ok(latest.hasMore)
  const previous: ConversationPage = (await get(`?before=${latest.highWater}&limit=3`)).json().data
  assert.equal(previous.entries.at(-1)?.sourceId, question.id)
  assert.equal(previous.hasMore, false)
  assert.doesNotMatch(JSON.stringify(previous), /other-mission|fixture-platform-token/)
  const next: ConversationPage = (await get(`?after=${initial.highWater}&limit=1`)).json().data
  assert.ok(next.hasMore)
  assert.deepEqual(next.entries, previous.entries.slice(-1))
  assert.equal(next.highWater, latest.highWater)
  assert.equal((await get(`?after=${latest.highWater}`)).json().data.entries.length, 0)
  for (const suffix of ['?limit=0', '?before=1&after=0', '?after=-1', '?after=1.2', '?before=9007199254740992']) {
    assert.equal((await get(suffix)).statusCode, 400, suffix)
  }
})

test('interrupted CLI retains public text and original attempt after retry, SSE pruning, shutdown and restart', async context => {
  const root = makeTempDir('relay-conversation-retry-')
  const repo = createTempGitRepo(root)
  const first = await createTestApp(root)
  context.after(first.close)
  const { app, services } = first
  const post = async (url: string, payload: object) => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/${url}`, payload })
    assert.ok(response.statusCode < 300, response.body)
    return response.json().data
  }
  const { project } = await post('projects', { code: 'WEB', name: 'Web', path: repo, allowedHarnesses: ['PI'] })
  const { mission } = await post('missions', { name: '恢复会话', owner: 'Operator', projectIds: [project.id], brief: '保留每一次尝试' })
  const read = () => readConversation(services.db, mission.id, { limit: 100 })
  const notifications: number[] = []
  const unsubscribe = services.events.subscribe(event => {
    if (event.type === 'conversation.updated' && event.missionId === mission.id) notifications.push((event.payload as ConversationPage).highWater)
  })
  const { run } = await post(`missions/${mission.id}/runs`, { projectId: project.id, task: '保留中断前的回答',
    harness: 'PI', prompt: 'MODE:SLEEP private-prompt-text' })
  const hasReply = (attempt: number) => read().entries.some(entry => entry.kind === 'output' && entry.attempt === attempt)
  await until(() => hasReply(1))
  await until(() => notifications.includes(read().highWater))
  await post(`runs/${run.id}/cancel`, { reason: '中断现场检查' })
  await waitForRunState(app, run.id, ['canceled'])
  await until(() => services.db.prepare(`SELECT state FROM run_finalization_jobs WHERE run_id = ? AND attempt = 1`).get(run.id)?.state === 'completed')
  await post(`runs/${run.id}/retry`, { preserveHistory: false })
  await until(() => hasReply(2))
  appendPublicOutput(services.db, run.id, 1, 99, 'late-first-attempt', 'final')
  appendPublicOutput(services.db, run.id, 2, 1, 'duplicate-output', 'final')
  await post(`runs/${run.id}/cancel`, { reason: '结束重试' })
  await waitForRunState(app, run.id, ['canceled'])
  const snapshot = read()
  const outputs = snapshot.entries.filter(entry => entry.kind === 'output')
  assert.deepEqual(outputs.map(entry => [entry.runId, entry.attempt, entry.body]), [
    [run.id, 1, 'Waiting on long-running task'], [run.id, 2, 'Waiting on long-running task'],
  ])
  assert.ok(snapshot.entries.some(entry => entry.kind === 'run' && entry.attempt === 1 && entry.state === 'canceled'))
  assert.doesNotMatch(JSON.stringify(snapshot), /private-prompt-text|sleeping until terminated|late-first-attempt|duplicate-output/)
  services.db.exec('DELETE FROM sse_events')
  unsubscribe()
  await first.close()
  const folder = path.join(first.env.dataDir, 'archives', 'spaces', 'unscoped', 'missions', mission.id)
  assert.match(fs.readFileSync(path.join(folder, 'STATUS.md'), 'utf8'), /恢复会话/)
  assert.match(fs.readFileSync(path.join(folder, 'CONVERSATION.md'), 'utf8'), /尝试 1[\s\S]*尝试 2/)
  const resumed = await createTestApp(root)
  context.after(resumed.close)
  const restored = readConversation(resumed.services.db, mission.id, { limit: 100 })
  assert.deepEqual(restored.entries.slice(0, snapshot.entries.length), snapshot.entries)
  assert.ok(restored.archive.throughSeq >= snapshot.highWater)
})

test('failed archive leaves the database readable, retries and publishes the latest checkpoint', async context => {
  const root = makeTempDir('relay-conversation-blocked-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const blocker = path.join(instance.env.dataDir, 'archives')
  fs.writeFileSync(blocker, 'occupied')
  const { db } = instance.services
  db.exec(`INSERT INTO missions(id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at)
    VALUES ('MSN-A', 'A', '旧目标', 'A', 'planned', 'user', 'now', '[]', 'now')`)
  const read = () => readConversation(db, 'MSN-A', { limit: 100 })
  await until(() => read().archive.state === 'retrying')
  db.exec(`UPDATE missions SET brief = '新目标' WHERE id = 'MSN-A'`)
  assert.equal(read().entries.at(-1)?.body, '新目标')
  assert.equal(read().archive.throughSeq, 0)
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'occupied')
  fs.unlinkSync(blocker)
  await until(() => read().archive.state === 'current')
  assert.equal(read().archive.throughSeq, read().highWater)
  assert.match(fs.readFileSync(path.join(blocker, 'spaces', 'unscoped', 'missions', 'MSN-A', 'STATUS.md'), 'utf8'), /新目标/)
})
