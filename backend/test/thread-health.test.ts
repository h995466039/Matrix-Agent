import test from 'node:test'
import assert from 'node:assert/strict'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { threadHealth } from '../src/collaboration/thread-health.js'

test('Operational alerts are scoped to open missions, count each turn once and ignore dependency waits', async t => {
  const root = makeTempDir('relay-watch-')
  const relay = await createTestApp(root)
  t.after(() => relay.close())
  const { db, projects, collaboration, missions, runs } = relay.services
  const project = await projects.register({ name: 'API', code: 'API', path: createTempGitRepo(root, 'api'), allowedHarnesses: ['PI'] })
  const mission = missions.create({ name: 'Order flow', owner: 'Test', brief: 'Check error behavior', projectIds: [project.id], intent: 'build' })
  const thread = collaboration.ensureThreadsForMission(mission.id)[0]!
  const { run } = await runs.createRun({ missionId: mission.id, projectId: project.id, threadId: thread.id, turnKind: 'work',
    turnIndex: 1, turnState: 'pending_dependency', deferStart: true, task: 'Check', prompt: 'MODE:NOOP', skipProbe: true })
  const past = new Date(Date.now() - 700000).toISOString()
  db.prepare('UPDATE runs SET created_at = ? WHERE id = ?').run(past, run.id)
  db.prepare('UPDATE mission_threads SET turn_budget = 1 WHERE id = ?').run(thread.id)
  for (let i = 0; i < 3; i++) collaboration.createMessage({ missionId: mission.id, threadId: thread.id,
    authorType: 'agent', authorName: 'API', type: 'question', topic: 'Order state', body: 'Which state?', requiresHuman: false, round: i + 1 })
  db.prepare('UPDATE mission_messages SET created_at = ? WHERE mission_id = ?').run(past, mission.id)
  const [alert] = threadHealth(db)
  assert.equal(alert!.used, 1)
  assert.equal(alert!.repeatedQuestions, 3)
  assert.deepEqual(alert!.signals, ['question', 'repeat', 'budget'])
  db.prepare("UPDATE mission_threads SET round_grants=1 WHERE id=?").run(thread.id)
  db.prepare("UPDATE mission_messages SET state='resolved' WHERE mission_id=?").run(mission.id)
  db.prepare("UPDATE runs SET turn_state='queued' WHERE id=?").run(run.id)
  assert.deepEqual(threadHealth(db)[0]!.signals, ['queue'])
  db.prepare("UPDATE runs SET state='running', started_at=?, last_output_at=? WHERE id=?").run(past, past, run.id)
  assert.deepEqual(threadHealth(db)[0]!.signals, ['quiet'])
  db.prepare("UPDATE runs SET state='completed', turn_state='completed', elapsed_seconds=100 WHERE id=?").run(run.id)
  assert.equal(threadHealth(db)[0]!.elapsedSeconds, 100)
  db.prepare("UPDATE missions SET phase='completed', status='completed' WHERE id=?").run(mission.id)
  assert.deepEqual(threadHealth(db), [])
})
