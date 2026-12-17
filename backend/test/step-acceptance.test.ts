import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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
  options: Parameters<typeof createTestApp>[1] = {},
): Promise<{
  instance: Awaited<ReturnType<typeof createTestApp>>
  missionId: string
  apiStepId: string
  webStepId: string
}> {
  const instance = await createTestApp(root, options)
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

test('Delivery decisions are scoped to a verified build round, audited and durable across restart', async () => {
  const root = makeTempDir('relay-delivery-')
  const { instance, missionId, apiStepId, webStepId } = await createSequencedTask(root, 'STEP_SEQUENCE delivery checkout')
  const { app, services } = instance
  const base = `/api/v1/missions/${missionId}`
  const action = (id: string, payload: Record<string, string>, key?: string) => app.inject({
    method: 'POST', url: `${base}/actions/${id}`, payload,
    ...(key ? { headers: { 'Idempotency-Key': key } } : {}),
  })
  const deliveryActions = (snapshot: any) => snapshot.actions.filter((item: any) => item.kind.endsWith('_delivery'))
  const completed = (snapshot: any) => snapshot.mission.phase === 'completed'
  try {
    const aligned = await getSnapshot(app, missionId)
    assert.equal(aligned.delivery, undefined)
    const start = aligned.actions.find((item: any) => item.kind === 'start_implementation')
    assert.equal(start.label, '确认计划并开始执行')
    assert.match(start.reason, /API/)
    assert.match(start.reason, /WEB/)
    assert.equal((await action('invalid', { kind: 'accept_delivery' })).statusCode, 409)
    const launched = await action(start.id, { kind: start.kind })
    assert.equal(launched.statusCode, 200, launched.body)
    const first = await waitForSnapshot(app, missionId, completed)
    assert.deepEqual(first.delivery, { state: 'pending' })
    assert.equal(first.mission.deliveryState, 'pending')
    assert.equal(first.mission.activeRuns, 0)
    assert.equal(services.spaces.get(first.mission.spaceId).activeTaskCount, 0)
    const [accept, rework] = deliveryActions(first)
    assert.equal(accept.kind, 'accept_delivery')
    assert.equal(rework.kind, 'rework_delivery')
    const summary = (await app.inject({ method: 'GET', url: `${base}/collaboration?view=summary` })).json().data
    assert.deepEqual(summary.delivery, first.delivery)
    assert.deepEqual(deliveryActions(summary), [accept, rework])
    assert.equal((await action(accept.id, {})).statusCode, 400)
    for (const payload of [{ stepId: apiStepId }, { reason: 'redo' }, { stepId: apiStepId, reason: '   ' },
      { stepId: apiStepId, reason: 'a'.repeat(2001) }]) {
      assert.equal((await action(rework.id, { kind: rework.kind, ...payload })).statusCode, 400)
    }
    assert.equal((await action(rework.id, { kind: rework.kind, stepId: 'foreign', reason: 'redo' })).statusCode, 409)
    assert.equal((await action(rework.id, { kind: accept.kind })).statusCode, 409)
    assert.equal((await getSnapshot(app, missionId)).turns.length, first.turns.length)

    const reason = '请补充订单号缺失时的错误处理'
    const payload = { kind: rework.kind, stepId: apiStepId, reason: `  ${reason}  ` }
    const [returned, duplicate] = await Promise.all([action(rework.id, payload), action(rework.id, payload)])
    assert.deepEqual([returned.statusCode, duplicate.statusCode].sort(), [200, 409])
    const result = (returned.statusCode === 200 ? returned : duplicate).json().data
    assert.equal(result.log.reason, reason)
    assert.equal(result.runs.length, 1)
    assert.equal(result.runs[0].stepId, apiStepId)
    const newRun = services.db.prepare('SELECT prompt FROM runs WHERE id = ?').get(result.runs[0].id) as { prompt: string }
    assert.ok(newRun.prompt.includes(reason), 'replacement turn receives the feedback')
    const reopened = await getSnapshot(app, missionId)
    assert.equal(reopened.delivery.state, 'reworking')
    assert.equal(reopened.delivery.reason, reason)
    assert.equal(reopened.delivery.stepId, apiStepId)
    assert.equal(reopened.mission.deliveryState, 'reworking')
    assert.equal(services.spaces.get(first.mission.spaceId).activeTaskCount, 1)
    assert.deepEqual(deliveryActions(reopened), [])
    assert.deepEqual(reopened.verifications, [])
    assert.equal(reopened.steps.find((step: any) => step.id === webStepId).state, 'review')
    assert.equal((await action(accept.id, { kind: accept.kind })).statusCode, 409)
    const ready = await waitForSnapshot(app, missionId, (snapshot) =>
      snapshot.steps.some((step: any) => step.id === apiStepId && step.state === 'done'))
    assert.equal(ready.steps.find((step: any) => step.id === apiStepId).runId, result.runs[0].id)
    const confirmDependent = await app.inject({ method: 'POST', url: `${base}/steps/${webStepId}/accept` })
    assert.equal(confirmDependent.statusCode, 200, confirmDependent.body)
    const second = await waitForSnapshot(app, missionId, completed)
    assert.deepEqual(second.delivery, { state: 'pending' })
    assert.ok(second.verifications.every((item: any) => !first.verifications.some((old: any) => old.id === item.id)))
    const [freshAccept, freshRework] = deliveryActions(second)
    assert.notEqual(freshAccept.id, accept.id)
    assert.equal((await action(accept.id, { kind: accept.kind })).statusCode, 409)
    assert.equal((await action(rework.id, payload)).statusCode, 409)
    const accepted = await action(freshAccept.id, { kind: freshAccept.kind }, 'delivery-confirmation')
    assert.equal(accepted.statusCode, 200, accepted.body)
    assert.deepEqual(accepted.json().data.runs, [])
    const replay = await action(freshAccept.id, { kind: freshAccept.kind }, 'delivery-confirmation')
    assert.equal(replay.json().data.log.id, accepted.json().data.log.id)
    assert.equal((await action(freshAccept.id, { kind: freshAccept.kind })).statusCode, 409)
    assert.equal((await action(freshRework.id, payload)).statusCode, 409)
    for (const suffix of ['/implement', '/plan/approve', `/steps/${apiStepId}/retry`, `/steps/${apiStepId}/skip`, '/cancel']) {
      assert.equal((await app.inject({ method: 'POST', url: base + suffix })).statusCode, 409, suffix)
    }
    const final = await getSnapshot(app, missionId)
    assert.equal(final.delivery.state, 'accepted')
    assert.ok(final.delivery.decidedAt)
    assert.deepEqual(deliveryActions(final), [])
    assert.equal(final.turns.length, second.turns.length)
    const decisions = final.decisions.filter((item: any) => item.subjectType === 'delivery')
    assert.equal(decisions.length, 2)
    assert.equal(decisions.find((item: any) => item.decision === 'rework').evidence.stepId, apiStepId)
    assert.ok(decisions.every((item: any) => item.source === 'human' && item.state === 'resolved'))
    const updates = services.events.replay(0, { missionId }).filter((event) => event.type === 'decision.updated')
    assert.ok(decisions.every((item: any) => updates.some((event) => (event.payload as any).decisionId === item.id)))
    assert.equal(final.actionLog.filter((item: any) => item.kind.endsWith('_delivery')).length, 2)
  } finally {
    await instance.close()
  }
  const restarted = await createTestApp(root)
  try {
    const restored = await getSnapshot(restarted.app, missionId)
    assert.equal(restored.delivery.state, 'accepted')
    assert.deepEqual(deliveryActions(restored), [])
    for (const url of ['/api/v1/missions', '/api/v1/bootstrap']) {
      const data = (await restarted.app.inject({ method: 'GET', url })).json().data
      assert.equal((data.items ?? data.missions).find((item: any) => item.id === missionId).deliveryState, 'accepted')
    }
  } finally {
    await restarted.close()
  }
})

test('Delivery rejects changed attempts, commits and checksums and seals the evidence at sign-off', async context => {
  const root = makeTempDir('relay-bound-evidence-')
  const { instance, missionId, apiStepId } = await createSequencedTask(root, 'STEP_SEQUENCE evidence binding', {
    integrationRunner: fileURLToPath(new URL('./fixtures/fake-joint.mjs', import.meta.url)),
  })
  context.after(() => instance.close())
  const { app, services } = instance
  const { db, collaboration } = services
  const base = `/api/v1/missions/${missionId}`
  const snapshot = () => collaboration.getSnapshot(missionId)
  const accept = () => snapshot().actions.find(action => action.kind === 'accept_delivery')!
  const submit = (actionId: string) => app.inject({ method: 'POST', url: `${base}/actions/${actionId}`, payload: { kind: 'accept_delivery' } })
  await collaboration.startImplementation(missionId)
  await waitForSnapshot(app, missionId, current => current.delivery?.state === 'pending')
  const initial = accept()
  const evidence = snapshot().deliveryEvidence!
  assert.ok(initial.enabled)
  assert.equal(evidence.verification, 'current')
  assert.equal(evidence.joint.required, false)
  assert.equal(evidence.joint.state, 'not_run')
  const step = evidence.steps.find(item => item.id === apiStepId)!
  assert.equal(step.attempt, 1)
  assert.ok(step.commit && step.runId)
  const artifact = step.artifacts.find(item => item.kind === 'patch')!
  assert.ok(artifact.checksum)
  const expectStale = async () => {
    assert.equal(snapshot().deliveryEvidence?.verification, 'stale')
    assert.notEqual(accept().id, initial.id)
    assert.equal(accept().enabled, false)
    assert.equal((await submit(initial.id)).statusCode, 409)
    assert.equal((await submit(accept().id)).statusCode, 409)
    assert.ok(snapshot().actions.find(action => action.kind === 'rework_delivery')?.enabled)
  }
  db.prepare('UPDATE runs SET attempt = 2 WHERE id = ?').run(step.runId)
  await expectStale()
  assert.deepEqual(snapshot().deliveryEvidence!.steps.find(item => item.id === apiStepId)?.artifacts, [])
  db.prepare('UPDATE runs SET attempt = 1 WHERE id = ?').run(step.runId)
  const updateCommit = db.prepare("UPDATE runs SET evidence_json = json_set(evidence_json, '$.commit.sha', ?) WHERE id = ?")
  updateCommit.run('b'.repeat(40), step.runId)
  await expectStale()
  updateCommit.run(step.commit, step.runId)
  const updateChecksum = db.prepare('UPDATE artifacts SET checksum_sha256 = ? WHERE id = ?')
  updateChecksum.run('c'.repeat(64), artifact.id)
  await expectStale()
  updateChecksum.run(artifact.checksum, artifact.id)
  assert.equal(accept().id, initial.id)
  instance.env.integrationRequired = true
  assert.equal(accept().enabled, false)
  assert.equal((await submit(initial.id)).statusCode, 409)
  const checking = collaboration.jointTests.start(missionId, snapshot().deliveryEvidence!.joint.revision)
  assert.equal(snapshot().deliveryEvidence!.joint.state, 'running')
  assert.equal(accept().enabled, false)
  const report = await checking
  assert.equal(report.report?.state, 'passed', JSON.stringify(report))
  const firstApproval = accept()
  assert.ok(firstApproval.enabled)
  assert.equal((await submit(initial.id)).statusCode, 409)
  const rerun = await collaboration.jointTests.start(missionId, report.revision)
  assert.equal(rerun.report?.state, 'passed')
  assert.notEqual(rerun.reportId, report.reportId)
  assert.equal((await submit(firstApproval.id)).statusCode, 409)
  const signed = snapshot().deliveryEvidence!
  assert.equal(signed.joint.reportId, rerun.reportId)
  assert.equal((await submit(accept().id)).statusCode, 200)
  updateChecksum.run('d'.repeat(64), artifact.id)
  const receipt = await getSnapshot(app, missionId)
  assert.equal(receipt.delivery.state, 'accepted')
  assert.deepEqual(receipt.deliveryEvidence, JSON.parse(JSON.stringify(signed)))
  const decision = receipt.decisions.find((item: { subjectType: string }) => item.subjectType === 'delivery')
  assert.equal(decision.evidence.deliveryRevision, signed.revision)
  assert.deepEqual(decision.evidence.deliveryEvidence, receipt.deliveryEvidence)
})

test('Standalone planned builds verify and can redeliver one step without a second implementation request', async () => {
  const root = makeTempDir('relay-standalone-delivery-')
  const instance = await createTestApp(root)
  const { app, services } = instance
  try {
    const repo = await registerProject(app, root, 'SOLO')
    const mission = services.missions.create({ name: 'Single repo', owner: 'Ada', projectIds: [repo.id], brief: 'checkout' })
    await services.collaboration.startAnalysis(mission.id)
    const aligned = await waitForPlanAligned(app, mission.id)
    assert.equal(aligned.mission.phase, 'planned')
    await services.collaboration.startImplementation(mission.id)
    const first = await waitForSnapshot(app, mission.id, (snapshot) => snapshot.mission.phase === 'completed')
    assert.equal(first.delivery?.state, 'pending')
    const rework = first.actions.find((item: any) => item.kind === 'rework_delivery')
    const { runs } = await services.collaboration.executeMissionAction(mission.id, rework.id, {
      kind: rework.kind, stepId: first.steps[0].id, reason: 'add null checks',
    })
    assert.equal(runs.length, 1)
    const second = await waitForSnapshot(app, mission.id, (snapshot) => snapshot.mission.phase === 'completed')
    assert.equal(second.delivery?.state, 'pending')
    assert.equal(second.steps[0].runId, runs[0]!.id)
    assert.notEqual(second.verifications[0].id, first.verifications[0].id)
    assert.equal(second.mission.activeRuns, 0)
  } finally {
    await instance.close()
  }
})

test('Canceled plans stay terminal and never offer implementation or delivery', async () => {
  const root = makeTempDir('relay-delivery-cancel-')
  const { instance, missionId, apiStepId } = await createSequencedTask(root, 'STEP_SEQUENCE cancel checkout')
  const { app } = instance
  const base = `/api/v1/missions/${missionId}`
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await app.inject({ method: 'POST', url: `${base}/cancel` })).statusCode, 200)
    }
    const canceled = await getSnapshot(app, missionId)
    assert.equal(canceled.delivery, undefined)
    assert.equal(canceled.mission.phase, 'canceled')
    assert.equal(canceled.mission.activeRuns, 0)
    assert.deepEqual(canceled.actions, [])
    assert.equal(canceled.decisions.filter((item: any) => item.decision === 'canceled_by_human').length, 1)
    for (const suffix of ['/analysis', '/implement', '/plan/approve', `/steps/${apiStepId}/retry`]) {
      assert.equal((await app.inject({ method: 'POST', url: base + suffix })).statusCode, 409, suffix)
    }
    assert.equal((await getSnapshot(app, missionId)).mission.status, 'canceled')
  } finally {
    await instance.close()
  }
})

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
