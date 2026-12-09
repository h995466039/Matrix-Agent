import assert from 'node:assert/strict'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

async function registerProject(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  root: string,
  code: string,
): Promise<{ id: string; code: string }> {
  const repoDir = createTempGitRepo(root, code.toLowerCase())
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: code,
      path: repoDir,
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    },
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().data.project
}

async function getSnapshot(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
): Promise<any> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/missions/${missionId}/collaboration`,
  })
  assert.equal(res.statusCode, 200, res.body)
  return res.json().data
}

async function waitForSnapshot(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
  predicate: (snapshot: any) => boolean,
  timeoutMs = 30_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let latest: any = null
  while (Date.now() < deadline) {
    latest = await getSnapshot(app, missionId)
    if (predicate(latest)) return latest
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for collaboration state; latest=${JSON.stringify(latest)}`)
}

async function waitForAnalysis(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
  timeoutMs = 30_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${missionId}/analysis`,
    })
    const analysis = res.json().data.analysis
    if (analysis.state === 'complete' || analysis.state === 'blocked') return analysis
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error('Timed out waiting for analysis')
}

async function waitForPlanAligned(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
  timeoutMs = 30_000,
): Promise<any> {
  const started = Date.now()
  const deadline = started + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await getSnapshot(app, missionId)
    if (snapshot.plan?.state === 'aligned') return snapshot
    if (Date.now() - started > 8_000 && snapshot.plan?.state !== 'aligned') {
      const approve = await app.inject({
        method: 'POST',
        url: `/api/v1/missions/${missionId}/plan/approve`,
      })
      if (approve.statusCode === 200) {
        const after = await getSnapshot(app, missionId)
        if (after.plan?.state === 'aligned') return after
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('Timed out waiting for an aligned plan')
}

async function createSequencedTask(
  root: string,
  brief: string,
): Promise<{
  instance: Awaited<ReturnType<typeof createTestApp>>
  missionId: string
  apiStepId: string
  webStepId: string
}> {
  const instance = await createTestApp(root)
  const { app } = instance
  const web = await registerProject(app, root, 'WEB')
  const api = await registerProject(app, root, 'API')
  const spaceRes = await app.inject({
    method: 'POST',
    url: '/api/v1/spaces',
    payload: {
      name: 'Acceptance space',
      brief,
      projectIds: [web.id, api.id],
    },
  })
  assert.equal(spaceRes.statusCode, 201, spaceRes.body)
  const space = spaceRes.json().data.space
  const taskRes = await app.inject({
    method: 'POST',
    url: `/api/v1/spaces/${space.id}/tasks`,
    payload: {
      name: 'Acceptance gate',
      owner: 'Ada',
      brief,
    },
  })
  assert.equal(taskRes.statusCode, 201, taskRes.body)
  const missionId = taskRes.json().data.mission.id
  await waitForAnalysis(app, missionId)
  const aligned = await waitForPlanAligned(app, missionId)
  const apiStep = aligned.steps.find((step: any) => step.projectCode === 'API')
  const webStep = aligned.steps.find((step: any) => step.projectCode === 'WEB')
  assert.ok(apiStep, 'API step exists')
  assert.ok(webStep, 'WEB step exists')
  return {
    instance,
    missionId,
    apiStepId: apiStep.id,
    webStepId: webStep.id,
  }
}

test('Completed step result stays in review until accepted and gates dependents', async () => {
  const root = makeTempDir('relay-step-acceptance-')
  const { instance, missionId, apiStepId, webStepId } = await createSequencedTask(
    root,
    'STEP_SEQUENCE MODE:NO_TESTS checkout',
  )
  const { app } = instance
  try {
    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)
    const runs = implementRes.json().data.runs as Array<{ id: string }>
    assert.equal(runs.length, 1, 'only the dependency-free API step may start')

    const reviewed = await waitForSnapshot(
      app,
      missionId,
      (snapshot) =>
        snapshot.steps.find((step: any) => step.id === apiStepId)?.state === 'review',
    )
    const apiStep = reviewed.steps.find((step: any) => step.id === apiStepId)
    assert.equal(apiStep.acceptanceState, 'rework')
    assert.ok(apiStep.acceptanceNote, 'review explains why the result was not accepted')
    assert.ok(
      apiStep.acceptanceChecks.some(
        (check: any) => check.kind === 'evidence' && check.state === 'failed',
      ),
      'missing test evidence is recorded on the step',
    )
    const webBefore = reviewed.steps.find((step: any) => step.id === webStepId)
    assert.equal(webBefore.state, 'pending', 'dependent step must not start before acceptance')

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/steps/${apiStepId}/accept`,
      payload: { note: 'Operator accepted the API result for this round.' },
    })
    assert.equal(acceptRes.statusCode, 200, acceptRes.body)
    const accepted = acceptRes.json().data.step
    assert.equal(accepted.state, 'done')
    assert.equal(accepted.acceptanceState, 'accepted')
    assert.equal(accepted.acceptedBy, 'human')

    const dispatched = await waitForSnapshot(
      app,
      missionId,
      (snapshot) =>
        snapshot.turns.some(
          (turn: any) =>
            turn.turnKind === 'work' &&
            turn.projectCode === 'WEB' &&
            ['queued', 'running', 'waiting', 'completed'].includes(turn.state),
        ),
    )
    const webAfter = dispatched.steps.find((step: any) => step.id === webStepId)
    assert.notEqual(webAfter.state, 'pending', 'acceptance released the dependent step')
  } finally {
    await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/cancel`,
      payload: { reason: 'test cleanup' },
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    await instance.close()
  }
})

test('Verification failure reopens the responsible repository steps', async () => {
  const root = makeTempDir('relay-verify-reopen-')
  const { instance, missionId, apiStepId, webStepId } = await createSequencedTask(
    root,
    'STEP_SEQUENCE VERIFY_FAIL_API checkout',
  )
  const { app } = instance
  try {
    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)

    const reopened = await waitForSnapshot(
      app,
      missionId,
      (snapshot) => {
        const apiStep = snapshot.steps.find((step: any) => step.id === apiStepId)
        return (
          snapshot.mission.phase === 'reworking' &&
          apiStep?.state === 'review' &&
          apiStep?.acceptanceState === 'rework'
        )
      },
      45_000,
    )
    const apiStep = reopened.steps.find((step: any) => step.id === apiStepId)
    assert.match(apiStep.acceptanceNote, /协同验证|返工/)
    const webStep = reopened.steps.find((step: any) => step.id === webStepId)
    assert.equal(webStep.state, 'review', 'dependent steps are invalidated with their upstream')
    assert.equal(webStep.acceptanceState, 'rework')
    assert.match(webStep.acceptanceNote, /上游结果重新打开/)
    assert.ok(
      reopened.verifications.some(
        (item: any) =>
          item.scope === 'repo' &&
          item.subject === 'WEB' &&
          item.state === 'passed',
      ),
      'passing repositories keep their verification verdict',
    )
  } finally {
    await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/cancel`,
      payload: { reason: 'test cleanup' },
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    await instance.close()
  }
})

test('Changing a contract invalidates the consumer acceptance', async () => {
  const root = makeTempDir('relay-interface-invalidate-')
  const { instance, missionId, apiStepId, webStepId } = await createSequencedTask(
    root,
    'STEP_SEQUENCE contract change checkout',
  )
  const { app } = instance
  try {
    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)
    const settled = await waitForSnapshot(
      app,
      missionId,
      (snapshot) =>
        snapshot.steps.find((step: any) => step.id === apiStepId)?.state === 'done' &&
        snapshot.steps.find((step: any) => step.id === webStepId)?.state === 'done',
      45_000,
    )
    const contract = settled.interfaces[0]
    assert.ok(contract, 'interface exists')

    const update = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${missionId}/interfaces/${contract.id}`,
      payload: {
        contractContent: 'POST /checkout { cartId, guest: true } -> { orderId, status }',
      },
    })
    assert.equal(update.statusCode, 200, update.body)

    const invalidated = await waitForSnapshot(
      app,
      missionId,
      (snapshot) => {
        const webStep = snapshot.steps.find((step: any) => step.id === webStepId)
        return (
          snapshot.mission.phase === 'reworking' &&
          webStep?.state === 'review' &&
          webStep?.acceptanceState === 'rework'
        )
      },
    )
    const webStep = invalidated.steps.find((step: any) => step.id === webStepId)
    assert.match(webStep.acceptanceNote, /接口契约已变更/)
    const apiStep = invalidated.steps.find((step: any) => step.id === apiStepId)
    assert.equal(apiStep.state, 'done', 'the contract owner keeps its accepted step')
  } finally {
    await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/cancel`,
      payload: { reason: 'test cleanup' },
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    await instance.close()
  }
})

test('A failed self-check blocks acceptance even when tests pass', async () => {
  const root = makeTempDir('relay-selfcheck-fail-')
  const { instance, missionId, apiStepId } = await createSequencedTask(
    root,
    'STEP_SEQUENCE MODE:SELFCHECK_FAIL checkout',
  )
  const { app } = instance
  try {
    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)

    const reviewed = await waitForSnapshot(
      app,
      missionId,
      (snapshot) =>
        snapshot.steps.find((step: any) => step.id === apiStepId)?.state === 'review',
    )
    const apiStep = reviewed.steps.find((step: any) => step.id === apiStepId)
    assert.equal(apiStep.acceptanceState, 'rework')
    assert.ok(
      apiStep.acceptanceChecks.some(
        (check: any) =>
          check.kind === 'manual' && check.state === 'failed',
      ),
      'the agent self-report is preserved on the step',
    )
    assert.match(apiStep.acceptanceNote, /未通过|人工验收/)
  } finally {
    await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/cancel`,
      payload: { reason: 'test cleanup' },
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    await instance.close()
  }
})

test('Skipping a step records an explicit waiver so dependents can proceed', async () => {
  const root = makeTempDir('relay-step-waiver-')
  const { instance, missionId, apiStepId, webStepId } = await createSequencedTask(
    root,
    'STEP_SEQUENCE waiver checkout',
  )
  const { app } = instance
  try {
    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)
    const runs = implementRes.json().data.runs as Array<{ id: string }>
    assert.equal(runs.length, 1, 'only the API step starts before the dependency is settled')

    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/steps/${apiStepId}/skip`,
    })
    assert.equal(skipRes.statusCode, 200, skipRes.body)
    const skipped = skipRes.json().data.step
    assert.equal(skipped.state, 'canceled')
    assert.equal(skipped.acceptanceState, 'waived')
    assert.equal(skipped.acceptedBy, 'human')

    const dispatched = await waitForSnapshot(
      app,
      missionId,
      (snapshot) =>
        snapshot.turns.some(
          (turn: any) =>
            turn.turnKind === 'work' &&
            turn.projectCode === 'WEB' &&
            ['queued', 'running', 'waiting', 'completed'].includes(turn.state),
        ),
    )
    const webStep = dispatched.steps.find((step: any) => step.id === webStepId)
    assert.notEqual(webStep.state, 'pending', 'explicit waiver releases the dependent step')

    const decisions = dispatched.decisions.filter(
      (decision: any) => decision.subjectId === apiStepId,
    )
    assert.ok(
      decisions.some((decision: any) => decision.decision === 'skipped_by_human'),
      'the waiver is audited as a human decision',
    )
  } finally {
    await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${missionId}/cancel`,
      payload: { reason: 'test cleanup' },
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    await instance.close()
  }
})
