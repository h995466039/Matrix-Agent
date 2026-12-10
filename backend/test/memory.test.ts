import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestApp, createTempGitRepo, makeTempDir } from './helper.js'

async function createProject(app: any, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Service`,
      path: repo,
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    },
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().data.project
}

test('Mission memory: shared blackboard CRUD and snapshot', async () => {
  const root = makeTempDir('relay-memory-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const web = await createProject(app, root, 'WEB')
    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Checkout investigation',
        owner: 'Ada',
        projectIds: [web.id],
        brief: 'Investigate the checkout delay.',
      },
    })
    assert.equal(missionRes.statusCode, 201, missionRes.body)
    const mission = missionRes.json().data.mission

    const openQuestion = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/memory`,
      payload: {
        kind: 'question',
        title: 'Is the timeout caused by the API or the queue?',
        body: 'Need one trace from WEB and one from the worker.',
        ownerProjectCode: 'WEB',
      },
    })
    assert.equal(openQuestion.statusCode, 201, openQuestion.body)
    const question = openQuestion.json().data.memory
    assert.equal(question.kind, 'question')
    assert.equal(question.state, 'open')
    assert.equal(question.ownerProjectCode, 'WEB')

    const fact = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/memory`,
      payload: {
        kind: 'fact',
        title: 'Checkout p95 is 12s',
        body: 'Observed on the current main branch.',
        pinned: true,
      },
    })
    assert.equal(fact.statusCode, 201, fact.body)
    assert.equal(fact.json().data.memory.state, 'confirmed')

    const resolved = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}/memory/${question.id}`,
      payload: { state: 'resolved' },
    })
    assert.equal(resolved.statusCode, 200, resolved.body)
    assert.equal(resolved.json().data.memory.state, 'resolved')
    assert.ok(resolved.json().data.memory.resolvedAt)

    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(snapshot.statusCode, 200, snapshot.body)
    const memory = snapshot.json().data.memory
    assert.equal(memory.length, 2)
    assert.ok(memory.some((item: any) => item.title === 'Checkout p95 is 12s' && item.pinned))

    const invalidOwner = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/memory`,
      payload: {
        kind: 'fact',
        title: 'Wrong owner',
        ownerProjectCode: 'PAY',
      },
    })
    assert.equal(invalidOwner.statusCode, 400, invalidOwner.body)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/missions/${mission.id}/memory/${question.id}`,
    })
    assert.equal(deleted.statusCode, 200, deleted.body)
    assert.equal(deleted.json().data.removed, true)

    const remaining = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/memory`,
    })
    assert.equal(remaining.statusCode, 200)
    assert.equal(remaining.json().data.items.length, 1)
  } finally {
    await instance.close()
  }
})
