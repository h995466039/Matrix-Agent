import assert from 'node:assert/strict'
import path from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import type { RunManager } from '../src/run-manager.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

// nativeDefaults reads process.env independently of the app's CLI overrides.
const home = makeTempDir('relay-concurrency-home-')
const isolated = {
  PI_CODING_AGENT_DIR: home,
  DSH_HOME: home,
  OPENCODE_CONFIG: path.join(home, 'opencode.json'),
}
const previous = Object.keys(isolated).map((key) => [key, process.env[key]] as const)
before(() => { Object.assign(process.env, isolated) })
after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const wait = { timeout: 20_000, interval: 40 }

async function cliRunning(t: TestContext, runs: RunManager, id: string) {
  // A reservation alone already says 'running'. Require a PID and actual
  // protocol output from the sleeping fixture, not just a UI/state change.
  return t.waitFor(() => {
    const run = runs.getRunView(id)
    assert.equal(run.state, 'running', `${id}: ${run.currentActivityEn}`)
    assert.ok(run.pid)
    assert.ok(run.events.some((event) => event.textEn === `${run.harness} session started.`))
    return run
  }, wait)
}

async function setup(t: TestContext, count: number) {
  const root = makeTempDir('relay-concurrency-')
  const instance = await createTestApp(root)
  t.after(() => instance.close())
  const { projects, missions, runs } = instance.services
  const repos = await Promise.all(Array.from({ length: count }, (_, index) => {
    const code = `REPO${index}`
    return projects.register({
      code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI', 'DSH'],
    })
  }))
  const mission = missions.create({
    name: 'Concurrent work', owner: 'Test', brief: 'Independent tasks', projectIds: repos.map((repo) => repo.id),
  })
  const enqueue = async (
    index: number,
    options: Partial<Parameters<RunManager['createRun']>[0]> = {},
  ) => {
    const repo = repos[index]!
    const { run, lockAcquired } = await runs.createRun({
      missionId: mission.id, projectId: repo.id, baseCommit: repo.lastCommit,
      task: repo.name, prompt: 'MODE:SLEEP', harness: 'PI', ...options,
    })
    assert.equal(run.state, 'queued')
    assert.equal(lockAcquired, false)
    return run.id
  }
  return { root, instance, ...instance.services, mission, repos, enqueue }
}

test('Fresh and reset limits are three per engine; startup preserves explicit and legacy limits', async (t) => {
  const instance = await createTestApp(makeTempDir('relay-concurrency-config-'))
  t.after(() => instance.close())
  const { config, db } = instance.services
  const limits = () => Object.fromEntries(config.get().harnesses.map((item) => [item.harness, item.maxConcurrency]))
  const defaults = { PI: 3, DSH: 3, OPENCODE: 3 }
  assert.deepEqual(limits(), defaults)
  const saved = structuredClone(config.get())
  for (const item of saved.harnesses) item.maxConcurrency = item.harness === 'PI' ? 1 : 2
  config.replace(saved)
  config.initialize()
  assert.deepEqual(limits(), { PI: 1, DSH: 2, OPENCODE: 2 })
  // Old JSON has no provenance marker for a stored 1. Only a missing limit
  // should be filled; a full legacy snapshot of ones must also stay unchanged.
  const legacy = structuredClone(config.get())
  for (const item of legacy.harnesses) item.maxConcurrency = 1
  config.replace(legacy)
  config.initialize()
  assert.deepEqual(limits(), { PI: 1, DSH: 1, OPENCODE: 1 })
  const missing = legacy.harnesses.findIndex((item) => item.harness === 'DSH')
  db.prepare("UPDATE platform_config SET value_json = json_remove(value_json, ?) WHERE key = 'platform'")
    .run(`$.harnesses[${missing}].maxConcurrency`)
  config.initialize()
  assert.deepEqual(limits(), { PI: 1, DSH: 3, OPENCODE: 1 })
  config.reset()
  assert.deepEqual(limits(), defaults)
})

test('Three distinct CLI workers run; a fourth waits and cancellation and failure both backfill automatically', async (t) => {
  const { runs, projects, repos, config, enqueue, instance } = await setup(t, 5)
  const ids: string[] = []
  for (let i = 0; i < 4; i++) ids.push(await enqueue(i))
  const firstThree = await Promise.all(ids.slice(0, 3).map((id) => cliRunning(t, runs, id)))
  assert.equal(new Set(firstThree.map((run) => run.pid)).size, 3)
  assert.equal(new Set(firstThree.map((run) => run.worktree)).size, 3)
  const fourth = runs.getRunView(ids[3]!)
  assert.equal(fourth.state, 'queued')
  assert.match(fourth.currentActivity, /PI.*并发上限.*3\/3/)
  assert.match(fourth.currentActivityEn, /PI concurrency limit reached/)
  assert.equal(fourth.pid, undefined)
  assert.equal(fourth.worktree, '')
  assert.equal(projects.get(fourth.projectId).writerLock, null)
  assert.equal(config.harness('PI').queue, 4, 'legacy queue counts queued and running')
  const other = await enqueue(4, { harness: 'DSH' })
  await cliRunning(t, runs, other)
  assert.equal(runs.listRuns({ harness: 'PI', state: 'running' }).total, 3)
  assert.equal(runs.getRunView(fourth.id).state, 'queued')

  const canceled = await runs.cancelRun(ids[0]!, 'free one slot')
  assert.equal(canceled.run.state, 'canceled')
  assert.equal(canceled.releasedProjectId, repos[0]!.id)
  await cliRunning(t, runs, fourth.id)
  assert.equal(runs.listRuns({ harness: 'PI', state: 'running' }).total, 3)
  const bad = await enqueue(0, { prompt: 'MODE:FAIL' })
  const next = await enqueue(0)
  await t.waitFor(() => assert.match(runs.getRunView(next).currentActivity, /3\/3/), wait)
  await runs.cancelRun(ids[1]!, 'allow failing CLI to start')
  await cliRunning(t, runs, next)
  assert.equal(runs.getRunView(bad).state, 'failed')
  assert.ok(runs.getRunEvents(bad).some((event) => event.textEn === 'PI session started.'))
  assert.equal(projects.get(repos[0]!.id).writerLock, next)
  assert.equal(runs.listRuns({ harness: 'PI', state: 'running' }).total, 3)
  assert.equal(config.harness('PI').queue, 3)

  // A real config update can expand the pool while the three workers remain
  // alive. A successful CLI waiting for evidence review no longer owns a slot.
  const success = await enqueue(1, { prompt: 'MODE:SUCCESS' })
  const successor = await enqueue(1)
  await t.waitFor(() => assert.match(runs.getRunView(successor).currentActivity, /3\/3/), wait)
  const expanded = structuredClone(config.get())
  expanded.harnesses.find((item) => item.harness === 'PI')!.maxConcurrency = 4
  const update = await instance.app.inject({ method: 'PUT', url: '/api/v1/config', payload: { config: expanded } })
  assert.equal(update.statusCode, 200, update.body)
  await cliRunning(t, runs, successor)
  assert.equal(runs.getRunView(success).state, 'waiting')
  assert.equal(runs.listRuns({ harness: 'PI', state: 'running' }).total, 4)
})

test('A slow queued startup reserves one slot without blocking the sweep; cancellation never launches its CLI', async (t) => {
  const { runs, config, collaboration, mission, repos, projects, enqueue } = await setup(t, 4)
  const thread = collaboration.ensureThreadsForMission(mission.id).find((item) => item.projectId === repos[0]!.id)!
  let preparing = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  runs.setCollaborationHooks({ onPrepareTurn: async () => { preparing = true; await gate } })
  try {
    // Exercise the sweep rather than four independent create/start callbacks.
    config.updateHarness('PI', { enabled: false })
    const first = await enqueue(0, { skipProbe: true, threadId: thread.id, turnKind: 'work' })
    const second = await enqueue(1, { skipProbe: true })
    const third = await enqueue(2, { skipProbe: true })
    const fourth = await enqueue(3, { skipProbe: true })
    await t.waitFor(() => assert.match(runs.getRunView(fourth).currentActivity, /停用/), wait)
    config.updateHarness('PI', { enabled: true })
    runs.notifyCapacityReleased()
    runs.notifyCapacityReleased()
    await t.waitFor(() => assert.ok(preparing), wait)
    await Promise.all([cliRunning(t, runs, second), cliRunning(t, runs, third)])
    assert.equal(runs.getRunView(first).pid, undefined)
    assert.match(runs.getRunView(fourth).currentActivity, /3\/3/)
    assert.equal(projects.get(repos[0]!.id).writerLock, first)
    const canceled = runs.cancelRun(first, 'cancel while preparing')
    release()
    assert.equal((await canceled).run.state, 'canceled')
    await cliRunning(t, runs, fourth)
    assert.equal(projects.get(repos[0]!.id).writerLock, null)
    assert.equal(runs.getRunView(first).pid, undefined)
    assert.ok(!runs.getRunEvents(first).some((event) => event.textEn === 'PI CLI started.'))
  } finally {
    release()
  }
})

test('An explicit one, writer lock approval and pending dependencies remain independent across restart', async (t) => {
  const { instance, root, runs, projects, repos, config, approvals, enqueue } = await setup(t, 3)
  config.updateHarness('PI', { maxConcurrency: 1 })
  const owner = await enqueue(0)
  await cliRunning(t, runs, owner)
  const same = await enqueue(0, { harness: 'DSH' })
  const other = await enqueue(1)
  const dependent = await enqueue(2, { harness: 'DSH', turnState: 'pending_dependency', deferStart: true })
  await t.waitFor(() => assert.match(runs.getRunView(other).currentActivity, /1\/1/), wait)
  assert.match(runs.getRunView(same).currentActivity, /写锁/)
  assert.match(runs.getRunView(dependent).currentActivity, /上游依赖/)
  const { approvalCreated } = await projects.requestUnlock(repos[0]!.id, { force: true }, approvals)
  assert.ok(approvalCreated)
  assert.equal(runs.getRunView(owner).state, 'blocked')
  await assert.rejects(runs.retryRun(owner, true), { code: 'WRITER_LOCK_CONFLICT' })
  await cliRunning(t, runs, other)
  assert.equal(projects.get(repos[0]!.id).writerLock, owner)
  assert.equal(runs.getRunView(same).state, 'queued')
  assert.equal(runs.getRunView(dependent).state, 'queued')
  await instance.close()

  const restarted = await createTestApp(root)
  t.after(() => restarted.close())
  const services = restarted.services
  assert.equal(services.config.harness('PI').maxConcurrency, 1)
  assert.equal(services.projects.get(repos[0]!.id).writerLock, owner)
  assert.equal(services.runs.getRunView(same).state, 'queued')
  services.approvals.decide(approvalCreated.id, { decision: 'approved' })
  await cliRunning(t, services.runs, same)
  assert.equal(services.runs.getRunView(dependent).state, 'queued')
  assert.equal(services.projects.get(repos[2]!.id).writerLock, null)
  assert.equal(services.runs.resumeDependentTurn(dependent), true)
  await cliRunning(t, services.runs, dependent)
})

test('A blocked queue prefix cannot starve another engine or resurrect a canceled reassignment', async (t) => {
  const { runs, config, enqueue } = await setup(t, 1)
  config.updateHarness('PI', { enabled: false })
  const moving = await enqueue(0, { skipProbe: true })
  const rejected = assert.rejects(runs.reassignRun(moving, 'DSH', false), { code: 'INVALID_STATE_TRANSITION' })
  await runs.cancelRun(moving, 'cancel during target probe')
  await rejected
  assert.equal(runs.getRunView(moving).state, 'canceled')
  assert.equal(config.harness('PI').queue, 0)
  // The former LIMIT 100 sweep could see only the disabled engine forever.
  for (let i = 0; i < 100; i++) await enqueue(0, { skipProbe: true })
  const eligible = await enqueue(0, { harness: 'DSH' })
  await cliRunning(t, runs, eligible)
  assert.equal(config.harness('PI').queue, 100)
  assert.equal(runs.listRuns({ harness: 'PI', state: 'running' }).total, 0)
})
