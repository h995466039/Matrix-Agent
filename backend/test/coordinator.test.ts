import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTempGitRepo,
  createTestApp,
  makeTempDir,
  waitForRunState,
} from './helper.js'

async function registerProject(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  repo: string,
  code: string,
): Promise<{ id: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: code,
      path: repo,
      allowedHarnesses: ['PI'],
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

async function createMission(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  projectId: string,
  brief: string,
): Promise<{ id: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/missions',
    payload: {
      name: `Coordinator ${brief}`,
      owner: 'Ada',
      projectIds: [projectId],
      brief,
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.mission
}

test('coordinator allows dispatch and records the decision on the mission', async () => {
  const root = makeTempDir('relay-coord-allow-')
  const repo = createTempGitRepo(root, 'allow-repo')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  const { app } = instance
  try {
    const project = await registerProject(app, repo, 'ALLOW')
    const mission = await createMission(app, project.id, 'Ship the feature')
    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Noop',
        harness: 'PI',
        prompt: 'MODE:NOOP',
      },
    })
    assert.equal(dispatch.statusCode, 201, dispatch.body)
    const missionRes = await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}` })
    const coordinator = missionRes.json().data.mission.coordinator
    assert.equal(coordinator.lastDecision.decision, 'allow')
    assert.equal(coordinator.lastDecision.phase, 'dispatch')
    assert.equal(coordinator.history.length, 1)
  } finally {
    await instance.close()
  }
})

test('coordinator blocks dispatch when the mission asks it to', async () => {
  const root = makeTempDir('relay-coord-block-')
  const repo = createTempGitRepo(root, 'block-repo')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  const { app } = instance
  try {
    const project = await registerProject(app, repo, 'BLOCK')
    const mission = await createMission(app, project.id, 'COORDINATOR_BLOCK dependency order')
    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Blocked task',
        harness: 'PI',
        prompt: 'MODE:NOOP',
      },
    })
    assert.equal(dispatch.statusCode, 409, dispatch.body)
    assert.equal(dispatch.json().error.code, 'COORDINATOR_BLOCKED')
    const runs = await app.inject({ method: 'GET', url: `/api/v1/runs?missionId=${mission.id}` })
    assert.equal(runs.json().data.total, 0)
    const missionRes = await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}` })
    assert.equal(
      missionRes.json().data.mission.coordinator.lastDecision.decision,
      'block',
    )
  } finally {
    await instance.close()
  }
})

test('coordinator approves a waiting run and completes the thread', async () => {
  const root = makeTempDir('relay-coord-approve-')
  const repo = createTempGitRepo(root, 'approve-repo')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  const { app } = instance
  try {
    const project = await registerProject(app, repo, 'APPROVE')
    const mission = await createMission(app, project.id, 'Implement the approved change')
    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Implement change',
        harness: 'PI',
        prompt: 'MODE:SUCCESS',
      },
    })
    assert.equal(dispatch.statusCode, 201, dispatch.body)
    const runId = dispatch.json().data.run.id
    const settled = await waitForRunState(app, runId, ['passed'], 30_000)
    assert.equal(settled.coordinator.decision, 'approve')
    assert.equal(settled.reviewRequired, false)
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(snapshot.json().data.threads[0].state, 'completed')
    assert.equal(snapshot.json().data.mission.status, 'completed')
  } finally {
    await instance.close()
  }
})

test('coordinator approval synthesizes a handoff and freezes the dependency edge', async () => {
  const root = makeTempDir('relay-coord-handoff-')
  const alphaRepo = createTempGitRepo(root, 'alpha-repo')
  const betaRepo = createTempGitRepo(root, 'beta-repo')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  const { app } = instance
  try {
    const alpha = await registerProject(app, alphaRepo, 'ALPHA1')
    const beta = await registerProject(app, betaRepo, 'BETA1')
    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Coordinator handoff mission',
        owner: 'Ada',
        projectIds: [alpha.id, beta.id],
        brief: 'AUTH produces the contract for API.',
      },
    })
    assert.equal(missionRes.statusCode, 201, missionRes.body)
    const mission = missionRes.json().data.mission
    const alphaThread = mission.threads.find(
      (thread: { projectCode: string }) => thread.projectCode === 'ALPHA1',
    )
    const betaThread = mission.threads.find(
      (thread: { projectCode: string }) => thread.projectCode === 'BETA1',
    )
    assert.ok(alphaThread)
    assert.ok(betaThread)
    const edgeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/edges`,
      payload: { fromThreadId: alphaThread.id, toThreadId: betaThread.id },
    })
    assert.equal(edgeRes.statusCode, 201, edgeRes.body)
    const edgeId = edgeRes.json().data.edge.id
    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${alphaThread.id}/turns`,
      payload: {
        task: 'Publish the contract',
        prompt: 'MODE:SUCCESS publish contract',
        harness: 'PI',
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    const runId = turnRes.json().data.run.id
    const settled = await waitForRunState(app, runId, ['passed'], 30_000)
    assert.equal(settled.coordinator.decision, 'approve')
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const snapshotData = snapshot.json().data
    const edge = snapshotData.edges.find((item: { id: string }) => item.id === edgeId)
    assert.equal(edge.state, 'frozen')
    assert.ok(edge.handoffArtifactId, 'coordinator synthesized a handoff')
    assert.equal(
      snapshotData.threads.find((item: { id: string }) => item.id === alphaThread.id).state,
      'completed',
    )
  } finally {
    await instance.close()
  }
})

test('coordinator rework leaves the run waiting for a human', async () => {
  const root = makeTempDir('relay-coord-rework-')
  const repo = createTempGitRepo(root, 'rework-repo')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  const { app } = instance
  try {
    const project = await registerProject(app, repo, 'REWORK')
    const mission = await createMission(app, project.id, 'COORDINATOR_REWORK missing evidence')
    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Implement change',
        harness: 'PI',
        prompt: 'MODE:SUCCESS',
      },
    })
    assert.equal(dispatch.statusCode, 201, dispatch.body)
    const runId = dispatch.json().data.run.id
    const waiting = await waitForRunState(app, runId, ['waiting'], 30_000)
    const deadline = Date.now() + 20_000
    let latest = waiting
    while (Date.now() < deadline) {
      const response = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
      latest = response.json().data.run
      if (latest.coordinator?.decision) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(latest.state, 'waiting')
    assert.equal(latest.coordinator.decision, 'rework')
    assert.match(latest.result.summary, /Coordinator requested rework/)
  } finally {
    await instance.close()
  }
})
