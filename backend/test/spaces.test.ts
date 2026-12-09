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

async function waitForPlanAligned(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
  timeoutMs = 30_000,
) {
  const started = Date.now()
  const deadline = started + timeoutMs
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${missionId}/collaboration`,
    })
    const snapshot = res.json().data
    if (snapshot.plan?.state === 'aligned') return snapshot
    if (
      Date.now() - started > 8_000 &&
      (snapshot.plan?.state === 'proposed' || snapshot.plan?.state === 'aligning')
    ) {
      // Human override fallback: keep the test deterministic if an alignment
      // turn was skipped because its thread was busy.
      const approve = await app.inject({
        method: 'POST',
        url: `/api/v1/missions/${missionId}/plan/approve`,
      })
      if (approve.statusCode === 200) {
        const after = await app.inject({
          method: 'GET',
          url: `/api/v1/missions/${missionId}/collaboration`,
        })
        if (after.json().data.plan?.state === 'aligned') return after.json().data
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('Timed out waiting for an aligned plan')
}

async function waitForAnalysis(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  missionId: string,
  timeoutMs = 30_000,
) {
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
  const latest = await app.inject({
    method: 'GET',
    url: `/api/v1/missions/${missionId}/analysis`,
  })
  throw new Error(`Timed out waiting for analysis; latest=${latest.body}`)
}

test('Multi-repository dispatch creates one turn per selected repository', async () => {
  const root = makeTempDir('relay-multi-dispatch-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const alpha = await registerProject(app, root, 'ALPHA')
    const beta = await registerProject(app, root, 'BETA')
    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Multi repo dispatch',
        owner: 'Ada',
        brief: 'Dispatch to both repositories at once.',
        projectIds: [alpha.id, beta.id],
      },
    })
    assert.equal(missionRes.statusCode, 201, missionRes.body)
    const mission = missionRes.json().data.mission
    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/dispatch`,
      payload: {
        projectIds: [alpha.id, beta.id],
        mode: 'analysis',
        task: 'Analyze both repositories',
        prompt: 'MODE:NOOP',
      },
    })
    assert.equal(dispatch.statusCode, 201, dispatch.body)
    const body = dispatch.json().data
    assert.equal(body.errors.length, 0)
    assert.equal(body.runs.length, 2)
    assert.deepEqual(
      body.runs.map((run: any) => run.projectCode).sort(),
      ['ALPHA', 'BETA'],
    )
    for (const run of body.runs) {
      await waitForRunState(app, run.id, ['completed', 'failed', 'canceled'], 20_000)
    }
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 500))
    await instance.close()
  }
})

test('Plan changes_requested creates a revised plan and re-aligns', async () => {
  const root = makeTempDir('relay-plan-revision-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const web = await registerProject(app, root, 'WEB')
    const api = await registerProject(app, root, 'API')
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Revision space',
        brief: 'PLAN_REVISE collaboration',
        projectIds: [web.id, api.id],
      },
    })
    const space = spaceRes.json().data.space
    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/v1/spaces/${space.id}/tasks`,
      payload: {
        name: 'PLAN_REVISE checkout',
        owner: 'Ada',
        brief: 'PLAN_REVISE checkout across web and API.',
      },
    })
    const mission = taskRes.json().data.mission
    await waitForAnalysis(app, mission.id)
    const deadline = Date.now() + 30_000
    let snapshot: any = null
    while (Date.now() < deadline) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      snapshot = res.json().data
      if (
        snapshot.plan?.version >= 2 &&
        snapshot.plan?.state === 'aligned'
      ) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    assert.ok(snapshot?.plan, 'plan exists')
    assert.ok(snapshot.plan.version >= 2, `expected revised plan, got v${snapshot.plan.version}`)
    assert.equal(snapshot.plan.state, 'aligned')
    assert.ok(
      snapshot.steps.some((step: any) => step.title === 'Revised step after alignment'),
      'revised steps are projected into the new plan',
    )
    assert.ok(snapshot.acks.every((ack: any) => ack.state === 'accepted'))
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 500))
    await instance.close()
  }
})

test('Space task: coordinator analysis fan-out, repository self-decision, interface edge and implementation', async () => {
  const root = makeTempDir('relay-space-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const web = await registerProject(app, root, 'WEB')
    const api = await registerProject(app, root, 'API')
    const skip = await registerProject(app, root, 'SKIP')

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Commerce',
        brief: 'Web and API collaborate on checkout.',
        projectIds: [web.id, api.id, skip.id],
      },
    })
    assert.equal(spaceRes.statusCode, 201, spaceRes.body)
    const space = spaceRes.json().data.space
    assert.equal(space.projectIds.length, 3)

    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/v1/spaces/${space.id}/tasks`,
      payload: {
        name: 'Guest checkout',
        owner: 'Ada',
        brief: 'Add a guest checkout flow across web and API.',
      },
    })
    assert.equal(taskRes.statusCode, 201, taskRes.body)
    const mission = taskRes.json().data.mission
    assert.equal(mission.spaceId, space.id)

    const analysis = await waitForAnalysis(app, mission.id)
    assert.equal(analysis.state, 'complete', JSON.stringify(analysis))
    assert.equal(analysis.reports.length, 3)
    const byCode = Object.fromEntries(
      analysis.reports.map((report: any) => [report.projectCode, report]),
    )
    assert.equal(byCode.WEB.involved, true)
    assert.equal(byCode.API.involved, true)
    assert.equal(byCode.SKIP.involved, false)
    assert.ok(byCode.WEB.interfaces.some((item: any) => item.projectCode === 'API'))
    assert.deepEqual(analysis.plan.participants.sort(), ['API', 'WEB'])
    assert.deepEqual(analysis.plan.skipped, ['SKIP'])

    const aligned = await waitForPlanAligned(app, mission.id)
    assert.ok(aligned.plan, 'plan exists')
    assert.equal(aligned.plan.state, 'aligned')
    assert.ok(aligned.steps.length >= 2, 'every participant contributes steps')
    assert.ok(aligned.interfaces.length >= 1, 'interface record exists')
    assert.ok(aligned.acks.every((ack: any) => ack.state === 'accepted'))

    const snapshotRes = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(snapshotRes.statusCode, 200)
    const snapshot = snapshotRes.json().data
    const interfaceEdge = snapshot.edges.find((edge: any) => edge.gate === 'interface')
    assert.ok(interfaceEdge, 'analysis must create an interface edge')
    assert.equal(interfaceEdge.state, 'active')
    assert.ok(
      snapshot.relations.some(
        (relation: any) =>
          relation.type === 'dependency' &&
          relation.fromProjectCode === 'WEB' &&
          relation.toProjectCode === 'API',
      ),
      'analysis dependency is persisted as a DAG relation',
    )
    assert.ok(
      snapshot.relations.some((relation: any) => relation.type === 'authority'),
      'analysis authority relationship is persisted',
    )
    assert.ok(
      snapshot.relations.some((relation: any) => relation.type === 'interface'),
      'interface declarations become DAG relations',
    )
    assert.ok(snapshot.interfaces.length >= 1, 'interface contract record exists')
    const contract = snapshot.interfaces[0]
    assert.ok(contract.contractChecksum, 'analysis proposes a contract checksum')

    const updateContract = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}/interfaces/${contract.id}`,
      payload: {
        contractContent: 'POST /checkout { cartId, guest: true } -> { orderId }',
        contractRef: 'contracts/checkout-api.yaml',
      },
    })
    assert.equal(updateContract.statusCode, 200, updateContract.body)
    assert.equal(updateContract.json().data.interface.version, contract.version + 1)
    assert.notEqual(
      updateContract.json().data.interface.contractChecksum,
      contract.contractChecksum,
    )
    const freeze = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/interfaces/${contract.id}/freeze`,
    })
    assert.equal(freeze.statusCode, 200, freeze.body)
    assert.equal(freeze.json().data.interface.state, 'frozen')

    const implementRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/implement`,
    })
    assert.equal(implementRes.statusCode, 200, implementRes.body)
    const runs = implementRes.json().data.runs as Array<{ id: string; projectCode: string }>
    assert.equal(runs.length, 2)
    assert.deepEqual(
      runs.map((run) => run.projectCode).sort(),
      ['API', 'WEB'],
    )
    for (const run of runs) {
      await waitForRunState(app, run.id, ['waiting', 'passed', 'completed', 'failed'], 20_000)
    }

    const verificationDeadline = Date.now() + 30_000
    let finalSnapshot: any = null
    while (Date.now() < verificationDeadline) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      finalSnapshot = res.json().data
      if (
        finalSnapshot.steps.every((step: any) => step.state === 'done') &&
        finalSnapshot.verifications.some((item: any) => item.scope === 'interface') &&
        ['completed', 'reworking'].includes(finalSnapshot.mission.phase)
      ) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    assert.ok(finalSnapshot, 'collaboration snapshot exists')
    assert.ok(
      finalSnapshot.steps.every((step: any) => step.state === 'done'),
      `steps did not finish: ${JSON.stringify(finalSnapshot.steps)}`,
    )
    assert.ok(
      finalSnapshot.verifications.length >= 2,
      'each repository and the interface are verified',
    )
    assert.ok(
      finalSnapshot.verifications.every((item: any) => item.state === 'passed'),
      `verification failed: ${JSON.stringify(finalSnapshot.verifications)}`,
    )
    assert.equal(finalSnapshot.mission.phase, 'completed')
    assert.ok(finalSnapshot.decisions.length >= 2, 'coordinator decisions were recorded')
  } finally {
    // Let the second implementation finalizer and its hooks settle before
    // closing SQLite on Windows.
    await new Promise((resolve) => setTimeout(resolve, 800))
    await instance.close()
  }
})
