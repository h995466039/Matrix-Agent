import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createTestApp, createTempGitRepo, makeTempDir, waitForRunState } from './helper.js'

async function registerProject(app: any, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Repo`,
      path: repo,
      allowedHarnesses: ['PI'],
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

test('A no-op work turn auto-completes instead of parking in review forever', async () => {
  const root = makeTempDir('relay-noop-turn-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const project = await registerProject(app, root, 'NOOP')
    const mission = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'No-op mission',
          owner: 'Ada',
          projectIds: [project.id],
          brief: 'A legitimate turn that changes nothing.',
        },
      })
    ).json().data.mission
    const thread = mission.threads[0]
    const turn = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
        payload: { kind: 'work', task: 'Inspect only', prompt: 'MODE:NOOP do not modify files' },
      })
    ).json().data.run

    const settled = await waitForRunState(app, turn.id, ['completed', 'failed'], 20_000)
    assert.equal(settled.state, 'completed')
    assert.equal(settled.turnState, 'completed')
    assert.equal(settled.reviewRequired, false)
    assert.equal(settled.evidence.filesTouched, 0)
    assert.equal(settled.evidence.testsPassed, 0)
    assert.equal(Boolean(settled.handoffArtifactId), false)

    const snapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
    ).json().data
    assert.equal(snapshot.threads[0].state, 'idle')
  } finally {
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('Launch creates the first work turn from a thread initial task', async () => {
  const root = makeTempDir('relay-launch-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const project = await registerProject(app, root, 'LAUNCH')
    const mission = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Launch mission',
          owner: 'Ada',
          projectIds: [project.id],
          brief: 'Launch from a thread goal.',
        },
      })
    ).json().data.mission
    const thread = mission.threads[0]

    const update = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}`,
      payload: { initialTask: 'Implement launch flow', currentGoal: 'Implement launch flow' },
    })
    assert.equal(update.statusCode, 200, update.body)

    const launch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/launch`,
    })
    assert.equal(launch.statusCode, 200, launch.body)
    const runs = launch.json().data.runs
    assert.equal(runs.length, 1)
    assert.ok(runs[0].threadId)
    assert.equal(runs[0].turnKind, 'work')
  } finally {
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('Restart preserves waiting runs and resumes queued runs', async () => {
  const root = makeTempDir('relay-restart-')
  const dataDir = path.join(root, 'data')
  const first = await createTestApp(root, { dataDir })
  let waitingId = ''
  let queuedId = ''
  try {
    const project = await registerProject(first.app, root, 'RESTART')
    const mission = (
      await first.app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Restart mission',
          owner: 'Ada',
          projectIds: [project.id],
          brief: 'Restart semantics.',
        },
      })
    ).json().data.mission
    const now = new Date().toISOString()
    const insert = first.services.db.prepare(
      `INSERT INTO runs(
        id, mission_id, project_id, task_id, task, task_en, prompt, harness, state,
        phase, phase_en, branch, worktree, elapsed_seconds, started_at, base_commit,
        capabilities_json, current_activity, current_activity_en, last_event, last_event_en,
        evidence_json, result_json, attempt, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PI', ?, ?, ?, ?, '', 5, ?, ?, '[]', ?, ?, ?, ?, '{}', '{}', 1, ?, ?)`,
    )
    waitingId = 'RUN-WAITING-1'
    insert.run(
      waitingId,
      mission.id,
      project.id,
      'TSK-WAITING',
      'Waiting run',
      'Waiting run',
      'MODE:NOOP waiting',
      'waiting',
      '等待验收',
      'Waiting',
      'relay/waiting',
      now,
      project.lastCommit,
      'waiting',
      'waiting',
      'waiting',
      'waiting',
      now,
      now,
    )
    queuedId = 'RUN-QUEUED-1'
    insert.run(
      queuedId,
      mission.id,
      project.id,
      'TSK-QUEUED',
      'Queued run',
      'Queued run',
      'MODE:SUCCESS queued',
      'queued',
      '排队中',
      'Queued',
      'relay/queued',
      now,
      project.lastCommit,
      'queued',
      'queued',
      'queued',
      'queued',
      now,
      now,
    )
  } finally {
    first.services.probes.stop()
    await first.app.close()
    first.services.db.close()
  }

  const second = await createTestApp(root, { dataDir })
  try {
    const waiting = (await second.app.inject({ method: 'GET', url: `/api/v1/runs/${waitingId}` })).json().data.run
    assert.equal(waiting.state, 'waiting')

    const queued = await waitForRunState(second.app, queuedId, ['waiting', 'failed', 'completed'], 20_000)
    assert.notEqual(queued.state, 'queued')
  } finally {
    await second.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('Human message replies and manual escalations are auditable through the API', async () => {
  const root = makeTempDir('relay-human-routing-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const project = await registerProject(app, root, 'HUMAN')
    const mission = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Human routing mission',
          owner: 'Ada',
          projectIds: [project.id],
          brief: 'Human message and escalation paths.',
        },
      })
    ).json().data.mission
    const thread = mission.threads[0]

    const note = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/messages`,
      payload: { toThreadId: thread.id, type: 'note', body: 'Please confirm the interface.' },
    })
    assert.equal(note.statusCode, 201, note.body)
    const noteId = note.json().data.message.id

    const reply = await app.inject({
      method: 'POST',
      url: `/api/v1/messages/${noteId}/reply`,
      payload: { body: 'The interface is confirmed.' },
    })
    assert.equal(reply.statusCode, 201, reply.body)
    assert.equal(reply.json().data.message.type, 'answer')
    assert.equal(reply.json().data.message.parentId, noteId)

    const escalation = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/escalations`,
      payload: { threadId: thread.id, body: 'The callback URL owner is unclear.' },
    })
    assert.equal(escalation.statusCode, 201, escalation.body)
    assert.equal(escalation.json().data.escalation.type, 'escalation')
    assert.equal(escalation.json().data.escalation.requiresHuman, true)

    const inbox = await app.inject({ method: 'GET', url: '/api/v1/inbox?state=pending' })
    assert.equal(inbox.statusCode, 200)
    assert.equal(inbox.json().data.items.length, 1)

    const snapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
    ).json().data
    assert.equal(snapshot.threads[0].state, 'escalated')
  } finally {
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})
