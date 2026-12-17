import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Brief, Proposal, WorkPackage } from '../src/assignment-types.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

function proof(proposal: Proposal) {
  return {
    briefRevision: proposal.briefRevision, proposalRevision: proposal.revision, assignmentDigest: proposal.assignmentDigest,
    planId: proposal.planId, planVersion: proposal.planVersion,
  }
}

function authorization(proposal: Proposal) {
  return {
    confirmationId: proposal.confirmation?.confirmationId,
    expectedPlanId: proposal.planId, expectedPlanVersion: proposal.planVersion,
  }
}

async function setup(context: TestContext, { exact = false, paired = false } = {}) {
  const root = makeTempDir('relay-assignment-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { app, services } = instance
  const repo = await services.projects.register({
    code: paired ? 'API' : 'CART', name: 'Cart', path: createTempGitRepo(root), allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const web = paired ? await services.projects.register({
    code: 'WEB', name: 'Web', path: createTempGitRepo(root, 'web'), allowedHarnesses: ['PI'], autoCrossReview: false,
  }) : undefined
  const space = services.spaces.create({ name: 'Checkout', projectIds: web ? [repo.id, web.id] : [repo.id], brief: 'Checkout' })
  async function request(path: string, payload?: object, expected = 200, key?: string) {
    const result = await app.inject({
      method: payload ? 'POST' : 'GET', url: `/api/v1${path}`, payload,
      headers: key ? { 'idempotency-key': key } : {},
    })
    assert.equal(result.statusCode, expected, `${path}: ${result.body.slice(0, 700)}`)
    return result.json().data
  }
  const briefsPath = `/spaces/${space.id}/briefs`
  const goal = { goal: paired ? 'STEP_SEQUENCE checkout API WEB' : 'Build CART checkout', acceptance: ['Tests pass'] }
  const brief: Brief = (await request(briefsPath, goal, 201, 'save-brief')).brief
  const item: WorkPackage = {
    packageId: 'cart', projectId: repo.id, title: exact ? 'Implement CART checkout slice' : 'Proposed checkout',
    deliverables: ['Deliver the CART part of the checkout task.'], acceptance: ['Tests pass', 'Interface contract aligned'],
    dependsOn: [], inputs: [], role: 'Cart owner', autonomy: '', stepIds: [],
  }
  const proposalPath = `/briefs/${brief.briefId}/proposals`
  const workPackages = web ? [item, { ...item, packageId: 'web', projectId: web.id, title: 'Web checkout',
    role: 'Web owner', dependsOn: ['cart'] }] : [item]
  const proposal: Proposal = (await request(proposalPath, { briefRevision: 1, workPackages }, 201)).proposal
  const confirmPath = `/proposals/${proposal.proposalId}/confirm`
  const materializePath = `/proposals/${proposal.proposalId}/materialize`
  const confirmed: Proposal = (await request(confirmPath, proof(proposal), 201, 'confirm')).proposal
  const materialize = { confirmationId: confirmed.confirmation!.confirmationId, expectedRevision: 1 }
  async function analyze() {
    const { missionId } = await request(materializePath, materialize) as { missionId: string }
    await context.waitFor(() => assert.equal(services.collaboration.currentPlan(missionId)?.state, 'aligned'),
      { timeout: 25_000, interval: 80 })
    const snapshot = services.collaboration.getSnapshot(missionId)
    return { missionId, snapshot, plan: snapshot.assignment!, path: `/missions/${missionId}` }
  }
  return { ...services, app, request, briefsPath, goal, brief, item, proposalPath, proposal, confirmPath, materializePath,
    confirmed, materialize, analyze }
}

test('Briefs and proposals are append-only, idempotent and isolated from runs and missions', async context => {
  const { db, request, goal, brief, briefsPath, proposalPath, proposal, item, confirmPath, materializePath, materialize, confirmed } = await setup(context)
  assert.equal((await request(briefsPath, goal, 201, 'save-brief')).brief.briefId, brief.briefId)
  await request(briefsPath, { goal: 'Another goal' }, 409, 'save-brief')
  assert.equal(confirmed.confirmation?.state, 'unbound')
  assert.equal((await request(confirmPath, proof(proposal), 201, 'confirm')).confirmation.confirmationId, materialize.confirmationId)
  await request(confirmPath, { ...proof(proposal), assignmentDigest: '0'.repeat(64) }, 409)
  await request(materializePath, { ...materialize, confirmationId: 'unknown' }, 409)
  const revisions = `/briefs/${brief.briefId}/revisions`
  const update = { goal: 'Changed goal', expectedRevision: 1 }
  const latest = (await request(revisions, update, 201)).brief
  assert.equal(latest.revision, 2)
  assert.equal(latest.proposalId, proposal.proposalId)
  assert.equal((await request(`/briefs/${brief.briefId}?revision=1`)).brief.goal, goal.goal)
  assert.deepEqual((await request(briefsPath)).items, [latest])
  await request(revisions, update, 409)
  await request(confirmPath, proof(proposal), 409)
  await request(materializePath, materialize, 409)
  const next = { briefRevision: 2, baseProposalId: proposal.proposalId, workPackages: [{ ...item, title: 'Changed package' }] }
  await request(proposalPath, { ...next, workPackages: [{ ...item, dependsOn: ['cart'] }] }, 400)
  await request(proposalPath, { ...next, workPackages: [{ ...item, projectId: 'not-in-this-space' }] }, 409)
  const revised = (await request(proposalPath, next, 201)).proposal
  assert.equal(revised.revision, 2)
  assert.notEqual(revised.proposalId, proposal.proposalId)
  assert.ok(revised.differences.length)
  await request(proposalPath, next, 409)
  const historical = (await request(`/proposals/${revised.proposalId}?revision=1`)).proposal
  assert.equal(historical.confirmation.state, 'invalidated')
  assert.equal(historical.workPackages[0].title, item.title)
  assert.equal(historical.brief.goal, brief.goal)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM missions').get()?.count, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count, 0)
})

test('Materialization only analyzes once; changed plan requires confirmation and a separate versioned start', async context => {
  const { app, db, request, analyze, collaboration, confirmPath, materializePath, materialize, item, confirmed } = await setup(context)
  const { missionId, path, plan, snapshot } = await analyze()
  assert.equal((await request(materializePath, materialize)).missionId, missionId)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM missions').get()?.count, 1)
  assert.equal(snapshot.turns.filter(run => run.turnKind === 'analysis').length, 1)
  assert.equal(plan.confirmation?.state, 'invalidated')
  assert.ok(plan.differences.length)
  const step = snapshot.steps[0]!
  assert.deepEqual(plan.workPackages[0]?.stepIds, [step.id])
  const actions = `${path}/actions/start-implementation`
  await request(`${path}/implement`, {}, 409)
  await request(actions, authorization(plan), 409)
  await request(confirmPath, proof(confirmed), 409)
  await request(`${path}/plan/approve`, {})
  await request(`${path}/runs`, { projectId: item.projectId, task: 'manual', prompt: 'manual', harness: 'PI' }, 409)
  await request(`${path}/dispatch`, { projectIds: [item.projectId], task: 'manual', prompt: 'manual', mode: 'work' }, 409)
  await request(`${path}/steps/${step.id}/retry`, {}, 409)
  const confirmedPlan: Proposal = (await request(confirmPath, proof(plan), 201)).proposal
  assert.equal(confirmedPlan.confirmation?.state, 'bound')
  const start = authorization(confirmedPlan)
  await request(actions, { ...start, expectedPlanVersion: 99 }, 409)
  await request(`${path}/implement`, { ...start, confirmationId: materialize.confirmationId }, 409)
  await request(`${path}/implement`, { ...start, expectedPlanId: 'wrong' }, 409)
  const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_implementation', arguments: { missionId } } } })
  assert.equal(mcp.json().result.isError, true)
  assert.deepEqual(await collaboration.advanceSteps(missionId), [])
  const held = collaboration.controlMission(missionId, { action: 'hold' })
  await request(`${path}/implement`, start, 409)
  collaboration.controlMission(missionId, { action: 'resume', holdId: held.decision.id })
  assert.equal(collaboration.listTurns(missionId).filter(run => run.turnKind === 'work').length, 0)
  db.prepare('UPDATE mission_steps SET progress = 42, order_index = 100 WHERE id = ?').run(step.id)
  assert.equal(collaboration.getSnapshot(missionId).assignment?.confirmation?.state, 'bound')
  db.prepare('UPDATE mission_steps SET acceptance_json = ? WHERE id = ?').run(JSON.stringify(['Changed criteria']), step.id)
  await request(`${path}/implement`, start, 409)
  db.prepare('UPDATE mission_steps SET acceptance_json = ? WHERE id = ?').run(JSON.stringify(step.acceptance), step.id)
  collaboration.updateThread(missionId, step.threadId!, { currentGoal: 'Different scope' })
  await request(`${path}/implement`, start, 409)
  collaboration.updateThread(missionId, step.threadId!, { role: 'Replacement' })
  await request(`${path}/implement`, start, 409)
  await request(confirmPath, proof(confirmedPlan), 409)
  const changed = (await request(`${path}/collaboration?view=summary`)).assignment
  assert.equal(changed.confirmation.state, 'invalidated')
  const rebound = (await request(confirmPath, proof(changed), 201)).proposal
  const payload = { ...authorization(rebound), kind: 'start_implementation' }
  const started = await request(actions, payload, 200, 'start')
  assert.equal(started.runs.length, 1)
  assert.equal((await request(actions, payload, 200, 'start')).runs[0].id, started.runs[0].id)
  await waitForRunState(app, started.runs[0].id, ['waiting', 'passed', 'completed'])
  assert.equal(collaboration.listTurns(missionId).filter(run => run.turnKind === 'work').length, 1)
})

test('A matching assignment binds to the first plan but never implicitly authorizes dispatch', async context => {
  const { app, analyze, db, materialize, request, collaboration } = await setup(context, { exact: true })
  const { path, missionId, plan, snapshot } = await analyze()
  assert.equal(plan.confirmation?.state, 'bound', JSON.stringify(plan.differences))
  assert.equal(plan.confirmation?.confirmationId, materialize.confirmationId)
  assert.equal(plan.confirmation?.planId, snapshot.plan?.id)
  assert.deepEqual(await collaboration.advanceSteps(missionId), [])
  await request(`${path}/implement`, {}, 409)
  const started = await request(`${path}/implement`, authorization(plan))
  assert.equal(started.runs.length, 1)
  await waitForRunState(app, started.runs[0].id, ['waiting', 'passed', 'completed'])
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM assignment_starts').get()?.count, 1)
})

test('Blueprint verification and delivery retain their authorized scope and never fall back to legacy evidence', async context => {
  const { analyze, request, app, collaboration, events, db, agents, confirmPath } = await setup(context, { exact: true })
  const { path, missionId, snapshot } = await analyze()
  const threadId = snapshot.steps[0]!.threadId!
  collaboration.updateThread(missionId, threadId, { agentId: 'AGT-ATLAS' })
  const changed = collaboration.getSnapshot(missionId).assignment!
  const approved = (await request(confirmPath, proof(changed), 201)).proposal
  const conflicts = { statusCode: 409, code: 'INVALID_STATE_TRANSITION' }
  assert.throws(() => agents.remove('AGT-ATLAS'), { statusCode: 409, code: 'RESOURCE_IN_USE' })
  let verifiedScope = false
  const unsubscribe = events.subscribe(event => {
    if (event.type !== 'turn.updated' || event.missionId !== missionId || (event.payload as { turnKind: string }).turnKind !== 'verify') return
    assert.throws(() => collaboration.updateThread(missionId, threadId, { role: 'Replacement' }), conflicts)
    assert.throws(() => collaboration.updateThread(missionId, threadId, { currentGoal: 'Another goal' }), conflicts)
    verifiedScope = true
  })
  context.after(unsubscribe)
  await request(`${path}/implement`, authorization(approved))
  await context.waitFor(() => assert.equal(collaboration.getSnapshot(missionId).delivery?.state, 'pending'), { timeout: 30_000, interval: 100 })
  assert.ok(verifiedScope)
  for (const [target, payload] of [
    [`${path}/threads/${threadId}`, { initialTask: 'New task' }],
    [`${path}/threads/${threadId}`, { role: 'New role' }],
    [`${path}/threads/${threadId}`, { agentId: null }],
    [path, { brief: 'New brief' }],
  ] as const) {
    const result = await app.inject({ method: 'PATCH', url: `/api/v1${target}`, payload })
    assert.equal(result.statusCode, 409, result.body)
  }
  agents.remove('AGT-ATLAS')
  const original = collaboration.getSnapshot(missionId)
  assert.equal(original.deliveryEvidence?.assignment?.confirmationId, approved.confirmation.confirmationId)
  assert.equal(original.deliveryEvidence?.verification, 'current')
  assert.ok(original.actions.some(action => action.kind === 'accept_delivery' && action.enabled))
  db.prepare(`UPDATE mission_decisions SET evidence_json = '{}' WHERE mission_id = ? AND subject_type = 'plan'
    AND category = 'verification' AND decision = 'passed'`).run(missionId)
  const incomplete = collaboration.getSnapshot(missionId)
  assert.equal(incomplete.deliveryEvidence?.verification, 'stale')
  const action = incomplete.actions.find(item => item.kind === 'accept_delivery')!
  assert.equal(action.enabled, false)
  await request(`${path}/actions/${action.id}`, { kind: action.kind }, 409)
})

test('A queued step rechecks authorization on reservation and resumes only after an explicit new start', async context => {
  const { app, analyze, request, confirmPath, collaboration, missions, runs, item } = await setup(context, { exact: true })
  const { path, missionId, plan, snapshot } = await analyze()
  const blocker = missions.create({ name: 'Blocker', owner: 'Operator', brief: 'Hold repository', projectIds: [item.projectId] })
  const { run: holder } = await runs.createRun({
    missionId: blocker.id, projectId: item.projectId, task: 'Hold the writer lock', prompt: 'MODE:SLEEP', harness: 'PI',
  })
  await context.waitFor(() => assert.ok(runs.getRunView(holder.id).pid), { timeout: 20_000 })
  const started = await request(`${path}/implement`, authorization(plan))
  const queuedId = started.runs[0].id
  assert.equal(runs.getRunView(queuedId).state, 'queued')
  const threadId = snapshot.steps[0]!.threadId!
  const rejected = await app.inject({
    method: 'PATCH', url: `/api/v1${path}/threads/${threadId}`, payload: { agentId: 'AGT-ATLAS' },
  })
  assert.equal(rejected.statusCode, 409, rejected.body)
  const unchanged = collaboration.getSnapshot(missionId)
  assert.equal(unchanged.threads.find(thread => thread.id === threadId)?.agentId, undefined)
  assert.equal(unchanged.assignment?.confirmation?.state, 'bound')
  collaboration.updateThread(missionId, threadId, { agentId: null, role: 'Review changed assignment' })
  await runs.cancelRun(holder.id, 'Release the repository')
  assert.equal((await runs.tryStart(queuedId)).started, false)
  const cockpit = await request('/cockpit')
  assert.equal(cockpit.runs.find((run: { id: string }) => run.id === queuedId)?.gate?.kind, 'assignment')
  const changed = collaboration.getSnapshot(missionId).assignment!
  assert.equal(changed.confirmation?.state, 'invalidated')
  const rebound = (await request(confirmPath, proof(changed), 201)).proposal
  assert.equal((await runs.tryStart(queuedId)).started, false)
  await request(`${path}/actions/start-implementation`, { ...authorization(rebound), kind: 'start_implementation' })
  await waitForRunState(app, queuedId, ['waiting', 'passed', 'completed'])
  assert.equal(collaboration.listTurns(missionId).filter(run => run.turnKind === 'work').length, 1)
})

test('Reauthorizing a changed contract keeps the consumer pending manual review without duplicate work', async context => {
  const { analyze, request, confirmPath, collaboration } = await setup(context, { paired: true })
  const { path, missionId, plan } = await analyze()
  const approved = (await request(confirmPath, proof(plan), 201)).proposal
  await request(`${path}/implement`, authorization(approved))
  const waitForDelivery = () => context.waitFor(() => {
    const snapshot = collaboration.getSnapshot(missionId)
    assert.equal(snapshot.delivery?.state, 'pending')
    assert.equal(snapshot.deliveryEvidence?.verification, 'current')
  }, { timeout: 45_000, interval: 100 })
  await waitForDelivery()
  const original = collaboration.getSnapshot(missionId)
  assert.throws(() => collaboration.updateInterface(missionId, original.interfaces[0]!.id, { contractRef: 'new-ref' }), { statusCode: 409 })
  const [source, target] = original.threads
  assert.throws(() => collaboration.createEdge(missionId, target!.id, source!.id), { statusCode: 409 })
  collaboration.updateInterface(missionId, original.interfaces[0]!.id, {
    contractContent: 'POST /checkout { cartId, guest: true } -> { orderId, status }', state: 'aligned',
  })
  const invalidated = collaboration.getSnapshot(missionId)
  assert.equal(invalidated.mission.phase, 'reworking')
  assert.equal(invalidated.assignment?.confirmation?.state, 'invalidated')
  const consumer = invalidated.steps.find(step => step.state === 'review')!
  assert.equal(consumer.projectCode, 'WEB')
  const rebound = (await request(confirmPath, proof(invalidated.assignment!), 201)).proposal
  const accept = `${path}/steps/${consumer.id}/accept`
  await request(accept, { note: 'Checked the new contract' }, 409)
  const reviewed = collaboration.getSnapshot(missionId)
  assert.ok(reviewed.actions.some(action => action.kind === 'start_implementation' && action.enabled))
  await request(`${path}/actions/start-implementation`, { ...authorization(rebound), kind: 'start_implementation' })
  const resumed = collaboration.getSnapshot(missionId)
  assert.ok(resumed.assignment?.startedAt)
  assert.equal(resumed.steps.find(step => step.id === consumer.id)?.state, 'review')
  assert.equal(resumed.turns.filter(run => run.turnKind === 'work').length, 2)
  await request(accept, { note: 'Checked the new contract' })
  await waitForDelivery()
})
