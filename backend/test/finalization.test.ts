import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { createRelayApp } from '../src/app.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

async function waitForFinalization(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  runId: string,
  state: 'retrying' | 'completed',
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const response = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
    if (response.statusCode === 200) {
      const run = response.json().data.run
      if (run.finalization?.state === state) return run
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  const latest = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
  throw new Error(`Timed out waiting for finalization ${state}: ${latest.body}`)
}

test('failed run finalization stays visible, retries on demand and resumes after restart', async () => {
  const root = makeTempDir('relay-finalization-')
  const repoDir = createTempGitRepo(root, 'finalization-repo')
  const dataDir = path.join(root, 'data')
  const first = await createTestApp(root)
  let runId = ''
  let missionId = ''
  let hookCalls = 0
  first.services.collaboration.afterRunFinalized = async () => {
    hookCalls += 1
    if (hookCalls <= 2) throw new Error('simulated collaboration summary outage')
  }

  try {
    const projectResponse = await first.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'FIN',
        name: 'Finalization Repo',
        path: repoDir,
        allowedHarnesses: ['PI'],
      },
    })
    assert.equal(projectResponse.statusCode, 201, projectResponse.body)
    const project = projectResponse.json().data.project

    const missionResponse = await first.app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Finalization recovery',
        owner: 'Operator',
        projectIds: [project.id],
        brief: 'Prove that completed work cannot lose its summary.',
      },
    })
    assert.equal(missionResponse.statusCode, 201, missionResponse.body)
    missionId = missionResponse.json().data.mission.id

    const runResponse = await first.app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/runs`,
      payload: {
        projectId: project.id,
        task: 'Produce evidence and complete summary',
        harness: 'PI',
        prompt: 'MODE:SUCCESS produce reviewable work and tests',
      },
    })
    assert.equal(runResponse.statusCode, 201, runResponse.body)
    runId = runResponse.json().data.run.id
    const settled = await waitForRunState(first.app, runId, ['waiting', 'failed'])
    assert.equal(settled.state, 'waiting')

    const failed = await waitForFinalization(first.app, runId, 'retrying')
    assert.equal(failed.finalization.attempts, 1)
    assert.match(failed.finalization.lastError, /simulated collaboration summary outage/)
    assert.ok(Date.parse(failed.finalization.nextRetryAt) > Date.now())

    const events = await first.app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/events?limit=50`,
    })
    assert.equal(events.statusCode, 200)
    assert.ok(
      events.json().data.items.some((event: { text: string }) =>
        event.text.includes('will retry automatically') || event.text.includes('自动重试'),
      ),
      'a durable run event must explain the pending summary',
    )

    const manual = await first.app.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/retry-finalization`,
      payload: {},
    })
    assert.equal(manual.statusCode, 200, manual.body)
    assert.equal(manual.json().data.run.finalization.state, 'retrying')
    assert.equal(manual.json().data.run.finalization.attempts, 2)
    assert.equal(hookCalls, 2)
  } finally {
    await first.close()
  }

  // Make the persisted retry due immediately, then boot a fresh server with a
  // healthy collaboration hook. Recovery must finish the same job without
  // re-running the agent.
  const raw = new DatabaseSync(path.join(dataDir, 'relay.db'))
  try {
    raw
      .prepare('UPDATE run_finalization_jobs SET next_retry_at = ? WHERE run_id = ? AND attempt = 1')
      .run('2000-01-01T00:00:00.000Z', runId)
  } finally {
    raw.close()
  }

  const second = await createRelayApp({
    env: {},
    dataDir,
    host: '127.0.0.1',
    port: 0,
    probeOnStart: false,
    probeIntervalSec: 0,
    coordinatorEnabled: false,
    logger: false,
  })
  try {
    const recovered = await waitForFinalization(second.app, runId, 'completed')
    assert.equal(recovered.finalization.attempts, 3)
    assert.equal(recovered.finalization.lastError, undefined)
    assert.equal(recovered.state, 'waiting')
    const collaboration = await second.app.inject({
      method: 'GET',
      url: `/api/v1/missions/${missionId}/collaboration`,
    })
    assert.equal(collaboration.statusCode, 200, collaboration.body)
    const thread = collaboration.json().data.threads.find(
      (item: { id: string }) => item.id === recovered.threadId,
    )
    assert.ok(['review', 'waiting_reply', 'completed'].includes(thread.state),
      'the recovered hook must update collaboration state')

    const history = await second.app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/events?limit=100`,
    })
    assert.ok(
      history.json().data.items.some((event: { text: string }) =>
        event.text.includes('completed on attempt 3') || event.text.includes('第 3 次尝试时完成'),
      ),
      'recovery completion must remain in the durable run history',
    )
  } finally {
    await second.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('automatic finalization retry completes without operator action', async () => {
  const root = makeTempDir('relay-finalization-auto-')
  const repoDir = createTempGitRepo(root, 'auto-retry-repo')
  const instance = await createTestApp(root)
  let hookCalls = 0
  instance.services.collaboration.afterRunFinalized = async () => {
    hookCalls += 1
    if (hookCalls === 1) throw new Error('temporary summary failure')
  }

  try {
    const project = (
      await instance.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: {
          code: 'AUTO',
          name: 'Auto Retry Repo',
          path: repoDir,
          allowedHarnesses: ['PI'],
        },
      })
    ).json().data.project
    const mission = (
      await instance.app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Automatic retry',
          owner: 'Operator',
          projectIds: [project.id],
          brief: 'Retry a transient summary failure automatically.',
        },
      })
    ).json().data.mission
    const runId = (
      await instance.app.inject({
        method: 'POST',
        url: `/api/v1/missions/${mission.id}/runs`,
        payload: {
          projectId: project.id,
          task: 'Complete without manual retry',
          harness: 'PI',
          prompt: 'MODE:SUCCESS complete with transient summary error',
        },
      })
    ).json().data.run.id
    const waiting = await waitForRunState(instance.app, runId, ['waiting', 'failed'])
    assert.equal(waiting.state, 'waiting')
    await waitForFinalization(instance.app, runId, 'retrying')
    const completed = await waitForFinalization(instance.app, runId, 'completed', 10_000)
    assert.equal(completed.finalization.attempts, 2)
    assert.equal(hookCalls, 2)
  } finally {
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

async function finalizationFixture(context: TestContext) {
  const root = makeTempDir('relay-finalization-fault-')
  const { app, services, close } = await createTestApp(root)
  context.after(async () => {
    context.mock.timers.reset()
    await close()
  })
  const project = await services.projects.register({
    code: 'FAULT', name: 'Test repo', path: createTempGitRepo(root), allowedHarnesses: ['PI', 'DSH'],
    autoCrossReview: false,
  })
  const mission = services.missions.create({
    name: 'Result recovery', owner: 'Operator', brief: 'Deliver once', projectIds: [project.id],
  })
  return { ...services, app, mission, project }
}

test('notification failure after saving an answer cannot change success or discard the reply', async context => {
  const { db, missions, collaboration, runs, project } = await finalizationFixture(context)
  const mission = missions.create({ name: 'Reply after outage', brief: 'Answer once', owner: 'Operator',
    projectIds: [project.id], intent: 'ask' })
  db.exec(`CREATE TEMP TRIGGER drop_terminal_notification BEFORE INSERT ON run_events
    WHEN NEW.text = '快速问答回合已完成。' BEGIN SELECT RAISE(ABORT, 'simulated notification failure'); END`)
  const [answer] = await collaboration.startAnswerRound(mission.id)
  assert.ok(answer)
  await context.waitFor(() => assert.equal(runs.getRunView(answer.id).finalization?.state, 'completed'), { timeout: 12_000 })
  const snapshot = collaboration.getSnapshot(mission.id)
  assert.equal(snapshot.mission.phase, 'completed')
  assert.equal(snapshot.answerRound?.targets[0]?.state, 'answered')
  assert.equal(snapshot.turns[0]?.state, 'completed')
  assert.equal(snapshot.messages.filter(message => message.authorType === 'agent').length, 1)
  assert.match(snapshot.turns[0]?.engineResult ?? '', /Completed fake PI run/)
})

test('early operator retry keeps the automatic retry at lease expiry and the terminal turn visible', async context => {
  const { runs, collaboration, mission, project, app, events } = await finalizationFixture(context)
  const { run } = await runs.createRun({
    projectId: project.id, missionId: mission.id, baseCommit: project.lastCommit, harness: 'PI',
    task: 'Canceled before dispatch', prompt: 'MODE:SLEEP', deferStart: true, skipProbe: true,
  })
  const late = Promise.withResolvers<void>()
  let calls = 0
  collaboration.afterRunFinalized = async () => {
    if (++calls === 1) await late.promise
  }
  const post = (action: string, payload = {}) => app.inject({
    method: 'POST', url: `/api/v1/runs/${run.id}/${action}`, payload,
  })
  const clock = context.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await runs.cancelRun(run.id, 'Canceled by operator')
  await flush()
  assert.equal(runs.getRunView(run.id).finalization?.state, 'running')
  const cockpit = (await app.inject('/api/v1/cockpit')).json().data
  assert.equal(cockpit.summary.running, 0)
  assert.equal(cockpit.runs[0]?.id, run.id)
  assert.equal(cockpit.runs[0].state, 'canceled')
  assert.equal(cockpit.runs[0].finalization.state, 'running')
  assert.equal((await post('retry-finalization')).json().data.run.finalization.state, 'running')
  clock.tick(90_000)
  await flush()
  const timedOut = runs.getRunView(run.id).finalization
  assert.equal(timedOut?.state, 'retrying')
  assert.ok(timedOut.nextRetryAt)
  assert.equal(Date.parse(timedOut.nextRetryAt) - Date.now(), 30_000)
  const early = await post('retry-finalization')
  assert.equal(early.statusCode, 200, early.body)
  assert.equal(early.json().data.run.finalization.nextRetryAt, timedOut.nextRetryAt)
  clock.tick(29_999)
  await flush()
  assert.equal(calls, 1)
  clock.tick(1)
  await flush()
  assert.equal(calls, 2)
  const recovered = runs.getRunView(run.id)
  assert.equal(recovered.finalization?.state, 'completed')
  assert.equal(recovered.attempt, 1)
  assert.equal(recovered.state, 'canceled')
  assert.deepEqual((await app.inject('/api/v1/cockpit')).json().data.runs, [])
  late.reject(new Error('late failure from expired worker'))
  await flush()
  assert.deepEqual(runs.getRunView(run.id).finalization, recovered.finalization)
  assert.equal((await post('retry-finalization')).statusCode, 200)
  assert.equal(calls, 2)
  const states = events.replay(0, { runId: run.id }).filter(event => event.type === 'run.finalization.updated')
    .map(event => (event.payload as { finalization: { state: string } }).finalization.state)
  assert.deepEqual(states, ['running', 'retrying', 'running', 'completed'])
})

test('a failed completion write retries the same evidence without duplicating handoffs or accepting early',
  { timeout: 20_000 }, async context => {
    const { db, app, collaboration, mission, project, runs, events } = await finalizationFixture(context)
    db.exec(`CREATE TEMP TRIGGER reject_completion BEFORE UPDATE OF state ON run_finalization_jobs
      WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'simulated completion write failure'); END`)
    const outbox = Buffer.from(JSON.stringify({
      schemaVersion: 1, status: 'completed', summary: 'Built the report',
      handoff: { content: 'A single deliverable' },
      messages: [{ type: 'note', to: '*', body: 'The report is ready.' }],
    })).toString('base64')
    const clock = context.mock.timers
    const started = Promise.withResolvers<void>()
    const unsubscribe = events.subscribe(event => {
      if (event.type !== 'run.finalization.updated') return
      unsubscribe()
      clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
      started.resolve()
    })
    const { run } = await collaboration.createTurnForProject(mission.id, project.id, {
      task: 'Work once', harness: 'PI', prompt: `RELAY_OUTBOX_JSON: ${outbox}`,
    })
    await started.promise
    await flush()
    const failed = runs.getRunView(run.id)
    assert.equal(failed.state, 'waiting')
    assert.equal(failed.finalization?.state, 'retrying')
    assert.match(failed.finalization.lastError ?? '', /simulated completion write failure/)
    assert.ok(failed.finalization.nextRetryAt)
    assert.ok(failed.handoffArtifactId)
    const accept = () => app.inject({ method: 'POST', url: `/api/v1/runs/${run.id}/accept-evidence`, payload: {} })
    assert.equal((await accept()).statusCode, 409)
    db.exec('DROP TRIGGER reject_completion')
    clock.tick(Date.parse(failed.finalization.nextRetryAt) - Date.now())
    await flush()
    const recovered = runs.getRunView(run.id)
    assert.equal(recovered.finalization?.state, 'completed')
    assert.equal(recovered.finalization.attempts, 2)
    assert.equal(recovered.attempt, 1)
    assert.equal(recovered.handoffArtifactId, failed.handoffArtifactId)
    assert.deepEqual(recovered.evidence.artifacts.map(item => item.id), failed.evidence.artifacts.map(item => item.id))
    assert.equal(collaboration.listMessages(mission.id).filter(message => message.body === 'The report is ready.').length, 1)
    assert.equal((await accept()).statusCode, 200)
  })

test('retry and reassignment cannot replace the attempt before collaboration finalization settles', async context => {
  const { app, runs, collaboration, mission, project } = await finalizationFixture(context)
  const { run } = await runs.createRun({
    projectId: project.id, missionId: mission.id, baseCommit: project.lastCommit, harness: 'PI',
    task: 'Canceled before dispatch', prompt: 'MODE:SLEEP', deferStart: true, skipProbe: true,
  })
  const pending = Promise.withResolvers<void>()
  collaboration.afterRunFinalized = () => pending.promise
  await runs.cancelRun(run.id, 'Operator canceled')
  const assertGuards = async () => {
    const retry = await app.inject({ method: 'POST', url: `/api/v1/runs/${run.id}/retry`, payload: {} })
    assert.equal(retry.statusCode, 409, retry.body)
    const reassign = await app.inject({
      method: 'POST', url: `/api/v1/runs/${run.id}/reassign`, payload: { harness: 'DSH' },
    })
    assert.equal(reassign.statusCode, 409, reassign.body)
    assert.equal(runs.getRunView(run.id).attempt, 1)
  }
  try {
    await assertGuards()
  } finally {
    pending.reject(new Error('transient failure'))
    await flush()
  }
  assert.equal(runs.getRunView(run.id).finalization?.state, 'retrying')
  await assertGuards()
})
