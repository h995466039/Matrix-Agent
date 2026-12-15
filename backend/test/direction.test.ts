import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'
import { collaborationTools } from '../src/mcp/tools/collaboration.js'
import { finishDirectionTurn, recordDirectionContext } from '../src/collaboration/direction-receipts.js'
import type { DirectionPreview } from '../src/collaboration/direction-types.js'

async function setup(t: TestContext, codes: string[]) {
  const root = makeTempDir('relay-direction-')
  const instance = await createTestApp(root)
  let closed = false
  const close = async () => {
    if (!closed) await instance.close()
    closed = true
  }
  t.after(close)
  const { app, services } = instance
  const { collaboration: service, db } = services
  const projects = await Promise.all(codes.map(code => services.projects.register({
    code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'],
  })))
  const { id } = services.missions.create({
    name: 'Direction test', owner: 'Operator', brief: 'Order status', projectIds: projects.map(p => p.id), intent: 'build',
  })
  const threads = service.ensureThreadsForMission(id)
  const thread = (code: string) => threads.find(item => item.projectCode === code)!
  const snapshot = () => service.getSnapshot(id)
  const createPlan = () => {
    const now = new Date().toISOString()
    const plan = service.createPlanFromAnalysis(id, {
      state: 'complete', candidates: [],
      plan: { summary: 'Orders', participants: codes, skipped: [], interfaces: [], warnings: [], createdAt: now },
      reports: codes.map(code => ({
        projectCode: code, projectName: code, threadId: thread(code).id, runId: '', involved: true,
        confidence: 'high', summary: 'Orders', scope: [], questions: [], risks: [], relations: [],
        state: 'reported', createdAt: now, updatedAt: now,
        steps: Array.from({ length: code === 'SDK' ? 2 : 1 }, (_, index) => ({
          title: `${code} step ${index + 1}`, description: 'Order state', acceptance: ['Orders pass'],
          dependsOn: code === 'WEB' ? ['API'] : code === 'DOC' ? ['SDK'] : [],
        })),
        interfaces: code === 'WEB' && codes.includes('SDK') ? [{
          projectCode: 'SDK', direction: 'provides', topic: 'Order schema', contract: 'status', version: 1, expectation: '',
        }] : [],
      })),
    })!
    service.markPlanAligned(id, plan.id)
    return plan
  }
  const base = `/api/v1/missions/${id}/control`
  const post = (payload: object, preview = false) => app.inject({ method: 'POST', url: base + (preview ? '/preview' : ''), payload })
  const waitForPhase = async (phase: string) => {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (snapshot().mission.phase === phase) return snapshot()
      await delay(80)
    }
    const latest = snapshot()
    assert.fail(`Expected ${phase}, got ${latest.mission.phase}: ${JSON.stringify(latest.escalations)}`)
  }
  return { root, app, services, db, id, service, snapshot, thread, createPlan, close, post, waitForPhase }
}

test('Direction preview is read-only, traverses only the current plan and enforces gates through REST and MCP', async t => {
  const { id, app, services, db, service, post, createPlan, snapshot } = await setup(t, ['API', 'WEB', 'SDK', 'DOC', 'OTHER'])
  const old = createPlan()
  const plan = createPlan()
  const change = { text: 'Review missing order numbers', projectCodes: ['api', 'API'] }
  assert.equal((await post({ ...change, projectCodes: [] }, true)).statusCode, 400)
  assert.equal((await post({ ...change, projectCodes: ['ABSENT'] }, true)).statusCode, 400)
  const planned = service.previewDirection(id, change)
  assert.equal(planned.canNotify, true)
  assert.equal(planned.canRevalidate, false)
  const control = { action: 'direct', mode: 'revalidate', ...change }
  assert.equal((await post({ ...control, revision: planned.revision })).statusCode, 409)
  db.prepare("UPDATE missions SET phase = 'implementing' WHERE id = ?").run(id)
  db.prepare("UPDATE mission_steps SET state = 'done', acceptance_state = 'accepted' WHERE plan_id = ?").run(plan.id)
  const before = snapshot()
  const res = await post(change, true)
  assert.equal(res.statusCode, 200, res.body)
  const preview: DirectionPreview = res.json().data
  assert.equal(preview.canRevalidate, true, JSON.stringify(preview.blockers))
  assert.deepEqual(preview.projectCodes, ['API'])
  assert.deepEqual(preview.affectedProjectCodes, ['API', 'WEB', 'SDK', 'DOC'])
  assert.deepEqual(preview.steps.map(s => s.reason), ['target', 'dependency', 'interface', 'same_project', 'dependency'])
  assert.ok(preview.steps.every(s => s.needsReview && before.steps.some(step => step.id === s.stepId && step.planId !== old.id)))
  const tools = collaborationTools({ app, services, authToken: '' })
  const mcp = tools.find(tool => tool.name === 'preview_mission_direction')!
  const mcpPreview = await mcp.run({ missionId: id, ...change }) as DirectionPreview
  assert.deepEqual(mcpPreview.steps, preview.steps)
  assert.equal((await post(control)).statusCode, 400)
  for (const patch of [{ text: 'Different' }, { projectCodes: ['OTHER'] }, { revision: 'invalid' }]) {
    assert.equal((await post({ ...control, revision: preview.revision, ...patch })).statusCode, 409)
  }
  assert.deepEqual(snapshot(), before)
  const future = Date.now() + 11 * 60_000
  const clock = t.mock.method(Date, 'now', () => future)
  try {
    assert.equal((await post({ ...control, revision: preview.revision })).statusCode, 409)
  } finally {
    clock.mock.restore()
  }
  const hold = service.controlMission(id, { action: 'hold' })
  const held = service.previewDirection(id, change)
  assert.ok(held.blockers.some(s => s.includes('暂缓')))
  assert.equal((await post({ ...control, revision: held.revision })).statusCode, 409)
  service.controlMission(id, { action: 'resume', holdId: hold.decision.id })
  assert.equal((await post({ ...control, revision: preview.revision })).statusCode, 409)
  db.prepare("UPDATE mission_steps SET state = 'running' WHERE id = ?").run(before.steps[0]!.id)
  const busy = service.previewDirection(id, change)
  assert.deepEqual(busy.runningProjectCodes, ['API'])
  assert.equal((await post({ ...control, revision: busy.revision })).statusCode, 409)
  db.prepare("UPDATE mission_steps SET state = 'blocked' WHERE id = ?").run(before.steps[0]!.id)
  assert.ok(service.previewDirection(id, change).blockers.some(s => s.includes('受阻')))
  assert.equal(snapshot().directions!.length, 0)
})

test('Only a targeted explicit directionAck records adoption, never a cursor, report or unrelated evidence', async t => {
  const { id, service, app, snapshot, thread, root, close } = await setup(t, ['API', 'WEB'])
  const notify = (text: string, projectCodes?: string[]) => service.controlMission(id, { action: 'direct', text, projectCodes })
  const first = notify('Change only the API response', ['API'])
  assert.equal(first.message.toThreadId, thread('API').id)
  const second = notify('Check errors in both projects')
  assert.equal(second.direction!.receipts.length, 2)
  assert.equal(snapshot().turns.length, 0)
  const start = async (code: string, directionAck: unknown) => {
    const outbox = { status: 'completed', summary: 'All directions acknowledged', directionAck,
      verification: { passed: true, checks: [{ label: 'tests', state: 'passed', detail: '999 passed' }] } }
    const run = await service.createTurn(id, thread(code).id, {
      kind: 'work', task: 'Check order status', skipCoordinator: true,
      prompt: `RELAY_OUTBOX_JSON: ${Buffer.from(JSON.stringify(outbox)).toString('base64')}`,
    })
    return waitForRunState(app, run.id, ['waiting', 'failed'], 20_000)
  }
  const web = await start('WEB', [{ id: first.decision.id }, { id: second.decision.id, accepted: false }])
  assert.equal(web.state, 'waiting')
  assert.ok(!web.prompt.includes(first.memory!.body), 'target-scoped memory must not reach the other worktree')
  assert.ok(web.prompt.includes(`DIRECTION_ID: ${second.decision.id}`))
  const api = await start('API', [{ id: first.decision.id, note: 'Use a distinct error response.' }, { id: 'unknown' }])
  assert.equal(api.state, 'waiting')
  assert.ok(api.prompt.includes(`DIRECTION_ID: ${first.decision.id}`))
  const directions = snapshot().directions!
  const [broadcast, scoped] = directions
  assert.ok(broadcast!.receipts.every(r => r.notifiedAt && r.contextAt && !r.acknowledgedAt && !r.runId && !r.testCounts && !r.artifactIds.length))
  assert.equal(scoped!.receipts.length, 1)
  const receipt = scoped!.receipts[0]!
  assert.equal(receipt.ackNote, 'Use a distinct error response.')
  assert.ok(receipt.acknowledgedAt && receipt.executedAt)
  assert.equal(receipt.runId, api.id)
  assert.equal(receipt.ackRunId, api.id)
  assert.equal(receipt.testRunId, api.id)
  assert.deepEqual(receipt.testCounts, { passed: 3, failed: 0, skipped: 0, total: 3 })
  assert.ok(receipt.artifactIds.includes(api.evidence.artifacts.find((a: { kind: string }) => a.kind === 'test-report').id))
  const later = notify('Leave the completed tests alone')
  assert.ok(later.direction!.receipts.every(r => !r.contextAt && !r.acknowledgedAt && !r.runId && !r.testCounts && !r.artifactIds.length))
  const persisted = snapshot().directions
  await close()
  const restarted = await createTestApp(root)
  t.after(() => restarted.close())
  assert.deepEqual(restarted.services.collaboration.getSnapshot(id).directions, persisted)
})

test('Pending delivery revalidation uses the scheduler, rejects replay and records only new evidence even without adoption', async t => {
  const { id, service, snapshot, post, createPlan, waitForPhase, thread, services } = await setup(t, ['API', 'WEB'])
  createPlan()
  await service.startImplementation(id)
  const initial = await waitForPhase('completed')
  assert.equal(initial.delivery?.state, 'pending')
  const change = { text: 'Check order number is required', projectCodes: ['API'] }
  const preview = service.previewDirection(id, change)
  assert.equal(preview.canNotify, false)
  assert.equal(preview.canRevalidate, true, JSON.stringify(preview.blockers))
  assert.deepEqual(preview.affectedProjectCodes, ['API', 'WEB'])
  assert.equal((await post({ action: 'direct', ...change })).statusCode, 409)
  const payload = { action: 'direct', mode: 'revalidate', revision: preview.revision, ...change }
  const results = await Promise.all([post(payload), post(payload)])
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409], results.map(r => r.body).join('\n'))
  const reset = snapshot()
  assert.equal(reset.delivery?.state, 'reworking')
  assert.deepEqual(reset.verifications, [])
  assert.equal(reset.steps.find(s => s.projectCode === 'WEB')!.state, 'pending')
  assert.ok(reset.steps.every(s => !s.acceptedAt && !s.acceptedBy && s.acceptanceChecks.every(c => c.state === 'pending')))
  assert.ok(reset.directions![0]!.receipts.every(r => !r.runId && !r.testCounts))
  const oldVerify = initial.turns.find(run => run.turnKind === 'verify')!
  await service.finalizeVerificationTurn(oldVerify, thread(oldVerify.projectCode), undefined)
  assert.deepEqual(snapshot().verifications, [])
  await assert.rejects(service.beforeAccept(initial.turns.find(run => run.turnKind === 'work')!))
  const finished = await waitForPhase('completed')
  assert.equal(finished.delivery?.state, 'pending')
  assert.equal(finished.directions!.length, 1)
  assert.ok(finished.verifications.every(v => !initial.verifications.some(old => old.id === v.id)))
  assert.match(finished.verifications.find(v => v.scope === 'integration')!.subject, /非端到端联调/)
  const fresh = finished.turns.filter(run => !initial.turns.some(old => old.id === run.id))
  assert.equal(fresh.length, 4)
  for (const receipt of finished.directions![0]!.receipts) {
    assert.ok(receipt.contextAt && receipt.executedAt && !receipt.acknowledgedAt)
    assert.equal(receipt.runId, fresh.find(r => r.projectCode === receipt.projectCode && r.turnKind === 'work')!.id)
    assert.equal(receipt.verificationRunId, fresh.find(r => r.projectCode === receipt.projectCode && r.turnKind === 'verify')!.id)
    assert.equal(receipt.testCounts?.passed, 3)
    assert.equal(receipt.testRunId, receipt.runId, 'verify reports alone cannot claim CLI measurements')
    assert.ok(receipt.artifactIds.length)
    assert.ok(receipt.artifactIds.every(a => [receipt.runId, receipt.verificationRunId].includes(services.artifacts.get(a).runId)))
  }
  const accept = finished.actions.find(a => a.kind === 'accept_delivery')!
  const stale = service.previewDirection(id, change)
  await service.executeMissionAction(id, accept.id, { kind: 'accept_delivery' })
  assert.equal((await post({ ...payload, revision: stale.revision })).statusCode, 409)
  const accepted = service.previewDirection(id, change)
  assert.equal(accepted.canRevalidate, false)
  assert.equal((await post({ ...payload, revision: accepted.revision })).statusCode, 409)
  assert.equal(snapshot().delivery?.state, 'accepted')
})

test('A delayed dispatch cannot finalize early or let a missing repo reuse old passing work tests', async t => {
  const { id, services, service, snapshot, createPlan, waitForPhase, thread } = await setup(t, ['API', 'OTHER'])
  createPlan()
  await service.startImplementation(id)
  const initial = await waitForPhase('completed')
  const otherStep = initial.steps.find(s => s.projectCode === 'OTHER')!
  assert.ok(services.runs.getRunView(otherStep.runId!).evidence.testsPassed > 0)
  const original = services.runs.createRun.bind(services.runs)
  let phaseWhileDispatching: string | undefined
  t.mock.method(services.runs, 'createRun', async (input: Parameters<typeof original>[0]) => {
    if (input.threadId !== thread('OTHER').id || input.turnKind !== 'verify') return original(input)
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const pending = snapshot()
      if (pending.verifications.some(v => v.scope === 'repo' && v.subject === 'API')) {
        phaseWhileDispatching = pending.mission.phase
        break
      }
      await delay(60)
    }
    throw new Error('Simulated verification dispatch failure')
  })
  const change = { text: 'Only API needs implementation changes', projectCodes: ['API'] }
  const preview = service.previewDirection(id, change)
  assert.deepEqual(preview.affectedProjectCodes, ['API'])
  service.controlMission(id, { action: 'direct', mode: 'revalidate', revision: preview.revision, ...change })
  const failed = await waitForPhase('reworking')
  assert.equal(phaseWhileDispatching, 'verifying')
  assert.equal(failed.steps.find(s => s.id === otherStep.id)?.acceptanceState, 'rework')
  const rollup = failed.verifications.find(v => v.scope === 'integration')!
  assert.equal(failed.verifications.find(v => v.scope === 'repo' && v.subject === 'OTHER')?.state, 'needs_human')
  assert.notEqual(rollup.state, 'passed')
  assert.match(rollup.checks.find(check => check.label.includes('OTHER'))!.detail, /缺少/)
  assert.ok(!failed.actions.some(a => a.kind === 'accept_delivery'))
  assert.deepEqual(failed.directions![0]!.projectCodes, ['API'])
})

test('Pending risk approval invalidates the revision and cannot be bypassed by a new preview', async t => {
  const { id, services, service, post, createPlan, waitForPhase } = await setup(t, ['API'])
  createPlan()
  await service.startImplementation(id)
  const initial = await waitForPhase('completed')
  const change = { text: 'Clarify error state' }
  const old = service.previewDirection(id, change)
  const run = initial.turns.find(r => r.turnKind === 'work')!
  const approval = services.approvals.createRiskApproval({ run, project: services.projects.get(run.projectId),
    trigger: 'contractChange', reason: 'Contract review', evidence: [], evidenceEn: [] })
  const current = service.previewDirection(id, change)
  assert.ok(current.blockers.some(s => s.includes('审批')))
  for (const { revision } of [old, current]) {
    assert.equal((await post({ ...change, action: 'direct', mode: 'revalidate', revision })).statusCode, 409)
  }
  assert.equal(services.approvals.get(approval.id).approval.state, 'pending')
  assert.deepEqual(service.getSnapshot(id).directions, [])
})

test('A new contract risk during revalidation stops auto-accept and the next dependent step', async t => {
  const { id, app, service, snapshot, createPlan, waitForPhase } = await setup(t, ['API', 'WEB'])
  const config = (await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })).json().data.config
  const saved = await app.inject({ method: 'PUT', url: '/api/v1/config', payload: {
    config: { ...config, approvalTriggers: { ...config.approvalTriggers, contractChange: true } },
  } })
  assert.equal(saved.statusCode, 200)
  createPlan()
  await service.startImplementation(id)
  const initial = await waitForPhase('completed')
  const change = { text: 'MODE:CONTRACT_CHANGE adjust order API', projectCodes: ['API'] }
  const { revision } = service.previewDirection(id, change)
  service.controlMission(id, { action: 'direct', mode: 'revalidate', revision, ...change })
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && !snapshot().turns.some(r => r.state === 'blocked')) await delay(80)
  const gated = snapshot()
  const step = gated.steps.find(s => s.projectCode === 'API')!
  assert.equal(step.state, 'blocked')
  assert.equal(gated.steps.find(s => s.projectCode === 'WEB')?.state, 'pending')
  assert.equal(gated.turns.length, initial.turns.length + 1)
  await assert.rejects(service.acceptStep(id, step.id))
  await assert.rejects(service.skipStep(id, step.id))
  assert.equal(service.previewDirection(id, change).canRevalidate, false)
})

test('A live inbox write alone is not a read, and a live ack cannot claim earlier work and tests', async t => {
  const { id, service, services, snapshot, db, thread } = await setup(t, ['API'])
  const api = thread('API')
  const { run } = await services.runs.createRun({
    missionId: id, projectId: api.projectId, task: 'Simulate an active turn', prompt: 'MODE:NOOP',
    turnKind: 'work', threadId: api.id, turnIndex: 1, deferStart: true, skipProbe: true,
  })
  db.prepare("UPDATE runs SET state = 'running', turn_state = 'running' WHERE id = ?").run(run.id)
  const { direction } = service.controlMission(id, { action: 'direct', text: 'Please address errors' })
  assert.equal(snapshot().turns[0]!.state, 'running')
  assert.equal(service.previewDirection(id, { text: 'More changes' }).canRevalidate, false)
  recordDirectionContext(db, api, run.id, [direction!.id], true)
  const receipt = () => snapshot().directions![0]!.receipts[0]!
  assert.ok(receipt().notifiedAt && !receipt().contextAt && !receipt().acknowledgedAt)
  db.prepare("UPDATE runs SET state = 'completed', turn_state = 'completed' WHERE id = ?").run(run.id)
  const finished = services.runs.getRunView(run.id)
  finishDirectionTurn(db, { ...finished, startedAt: 'another attempt' }, [{ id: direction!.id }])
  assert.ok(!receipt().acknowledgedAt)
  finishDirectionTurn(db, finished, [{ id: direction!.id }])
  assert.ok(receipt().acknowledgedAt && receipt().contextAt)
  assert.ok(!receipt().executedAt && !receipt().runId && !receipt().testCounts)
  assert.deepEqual(receipt().artifactIds, [])
})
