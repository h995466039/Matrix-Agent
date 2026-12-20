import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readManagedSession, createManagedTask, submitManagedCommand } from '../src/coordinator-runtime/session.js'
import { managedDeliveryGate, managedDeliveryReport } from '../src/delivery/managed.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function delivery(context: TestContext, joint = false, brief = '实现订单查询') {
  const root = makeTempDir('relay-managed-delivery-')
  const instance = await createTestApp(root, { coordinatorEnabled: true, integrationRequired: joint,
    integrationRunner: joint ? fileURLToPath(new URL('./fixtures/fake-joint.mjs', import.meta.url)) : undefined })
  context.after(() => instance.close())
  const { services, app } = instance
  const { projects, spaces, collaboration } = services
  const repository = createTempGitRepo(root)
  const project = await projects.register({ code: 'API', name: 'API', path: repository, allowedHarnesses: ['PI'], autoCrossReview: false })
  const projectIds = [project.id]
  if (joint) {
    const second = await projects.register({ code: 'WEB', name: 'WEB', path: createTempGitRepo(root, 'web'),
      allowedHarnesses: ['PI'], autoCrossReview: false })
    projectIds.push(second.id)
  }
  const space = spaces.create({ name: '交付检查', projectIds })
  const { id } = createManagedTask(services, space.id, { name: '订单', brief, intent: 'build' })
  const session = () => readManagedSession(services, id)
  const snapshot = () => collaboration.getSnapshot(id)
  const deadline = { timeout: 35_000, interval: 100 }
  const digest = await context.waitFor(() => {
    const current = session()
    assert.ok(!current.job && current.authorization, JSON.stringify(current))
    return current.authorization.digest
  }, deadline)
  await submitManagedCommand(services, id, { kind: 'authorize', digest })
  await context.waitFor(() => {
    const current = session()
    assert.ok(!current.job && current.entries.some(item => item.body.includes('阶段汇报：completed')), JSON.stringify(current))
  }, deadline)
  const action = (kind: 'accept_delivery' | 'rework_delivery' = 'accept_delivery') => snapshot().actions.find(item => item.kind === kind)!
  const report = () => managedDeliveryReport(services, id)
  const url = `/api/v1/missions/${id}`
  const sign = (actionId: string) => app.inject({ method: 'POST', url: `${url}/actions/${actionId}`, payload: { kind: 'accept_delivery' } })
  const main = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
  return { ...instance, ...services, id, project, session, snapshot, action, report, url, sign, main }
}

test('managed acceptance requires the completed report for this revision and seals its exact matrix without merging', async context => {
  const { id, app, db, snapshot, report, action, sign, url, main, project } = await delivery(context)
  const binding = snapshot().deliveryEvidence!
  const gate = managedDeliveryGate(db, id, binding)!
  assert.ok(gate.enabled, JSON.stringify({ gate, matrix: report().matrix }))
  const receipt = report()
  assert.equal(receipt.state, 'pending')
  assert.equal(receipt.goal, '实现订单查询')
  assert.equal(receipt.report?.seq, gate.reportSeq)
  assert.equal(receipt.revision, binding.revision)
  assert.ok(receipt.matrix.length > 0)
  assert.ok(receipt.matrix.every(row => row.acceptanceState === 'accepted' && row.runId))
  const response = await app.inject({ method: 'GET', url: `${url}/delivery-report` })
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json().data, receipt)
  const accept = action()
  assert.ok(accept.enabled)
  assert.match(accept.id, new RegExp(`report-${gate.reportSeq}$`))
  const update = db.prepare('UPDATE conversation_entries SET metadata = ? WHERE seq = ?')
  const metadata = JSON.parse(String(db.prepare('SELECT metadata FROM conversation_entries WHERE seq = ?').get(gate.reportSeq!)!.metadata))
  for (const patch of [{ deliveryRevision: 'old' }, { sourceId: 'wrong-job' }, { evidenceSeqs: [gate.reportSeq!] }]) {
    update.run(JSON.stringify({ ...metadata, ...patch }), gate.reportSeq!)
    assert.equal(action().enabled, false)
    assert.equal(report().report, undefined)
    assert.equal((await sign(accept.id)).statusCode, 409)
    assert.equal(action('rework_delivery').enabled, true)
  }
  update.run(JSON.stringify(metadata), gate.reportSeq!)
  const first = receipt.matrix[0]!
  const original = db.prepare('SELECT acceptance_checks_json FROM mission_steps WHERE id = ?').get(first.id)!
  const setChecks = db.prepare('UPDATE mission_steps SET acceptance_checks_json = ? WHERE id = ?')
  setChecks.run(JSON.stringify([...first.checks, { label: 'new', state: 'pending', kind: 'manual', detail: '', required: false }]), first.id)
  assert.notEqual(snapshot().deliveryEvidence?.revision, binding.revision)
  assert.equal(action().enabled, false)
  assert.equal((await sign(accept.id)).statusCode, 409)
  setChecks.run(String(original.acceptance_checks_json), first.id)
  assert.equal(action().id, accept.id)
  db.prepare(`INSERT INTO collaboration_cases(id, mission_id, scope_digest, fingerprint, requester_project_id,
    requester_project_code, target_project_code, purpose, reason, expected_result, related_step_ids, dependency_refs,
    blocking, state, created_at, updated_at) VALUES ('CASE-1', ?, 'scope', 'key', ?, 'API', 'TEST', 'test', 'why', 'result', '[]', '[]',
    1, 'answered', 'now', 'now')`).run(id, project.id)
  assert.equal(action().enabled, false)
  assert.match(action().reason, /阻断/)
  assert.equal((await sign(accept.id)).statusCode, 409)
  db.prepare("UPDATE collaboration_cases SET state = 'resolved' WHERE id = 'CASE-1'").run()
  db.prepare(`INSERT INTO mission_decisions(id, mission_id, category, subject_type, decision, state, created_at)
    VALUES ('DEC-1', ?, 'verification', 'step', 'ask', 'needs_human', 'now')`).run(id)
  assert.match(action().reason, /待决/)
  assert.equal((await sign(accept.id)).statusCode, 409)
  db.prepare("UPDATE mission_decisions SET state = 'resolved' WHERE id = 'DEC-1'").run()
  assert.equal(main(), project.lastCommit)
  assert.equal((await sign(accept.id)).statusCode, 200)
  assert.equal((await sign(accept.id)).statusCode, 409)
  assert.equal(main(), project.lastCommit)
  setChecks.run('[]', first.id)
  assert.equal(report().state, 'accepted')
  assert.deepEqual(report().matrix, receipt.matrix)
  assert.deepEqual(report().report, receipt.report)
  assert.equal(report().actions.length, 0)
})

test('a missing PM report never blocks explicit rework of a verified step', async context => {
  const { id, db, app, action, report, url, snapshot } = await delivery(context)
  const seq = report().report!.seq
  db.prepare(`UPDATE conversation_entries SET metadata = json_remove(metadata, '$.deliveryRevision') WHERE seq = ?`).run(seq)
  assert.equal(action().enabled, false)
  const rework = action('rework_delivery')
  assert.ok(rework.enabled)
  const step = snapshot().steps[0]!
  const request = () => app.inject({ method: 'POST', url: `${url}/actions/${rework.id}`,
    payload: { kind: 'rework_delivery', stepId: step.id, reason: '补充订单边界校验' } })
  const response = await request()
  assert.equal(response.statusCode, 200, response.body)
  assert.equal((await request()).statusCode, 409)
  assert.equal(db.prepare(`SELECT count(*) AS total FROM mission_decisions WHERE mission_id = ? AND subject_type = 'delivery'
    AND decision = 'rework' AND source = 'human'`).get(id)!.total, 1)
})

test('required joint tests and reruns each invalidate the PM report and old acceptance action', async context => {
  const { id, collaboration, action, report, sign, session } = await delivery(context, true)
  const first = report()
  assert.equal(first.evidence?.joint.required, true)
  assert.ok(first.report)
  assert.equal(action().enabled, false)
  const testJoint = async (oldRevision: string, oldSeq: number, oldAction: string) => {
    const result = await collaboration.jointTests.start(id, collaboration.jointTests.status(id).revision)
    assert.equal(result.report?.state, 'passed')
    assert.notEqual(report().revision, oldRevision)
    assert.equal(report().report, undefined)
    assert.equal(action().enabled, false)
    assert.equal((await sign(oldAction)).statusCode, 409)
    await context.waitFor(() => {
      const latest = report()
      assert.ok(latest.report && latest.report.seq > oldSeq && action().enabled, JSON.stringify(session()))
    }, { timeout: 12_000, interval: 100 })
    assert.equal((await sign(oldAction)).statusCode, 409)
  }
  await testJoint(first.revision!, first.report.seq, action().id)
  const second = report()
  await testJoint(second.revision!, second.report!.seq, action().id)
  assert.equal((await sign(action().id)).statusCode, 200)
  assert.equal(report().state, 'accepted')
})

test('a structured brief acceptance list is audited row by row and missing criteria block sign-off', async context => {
  const { report, action, sign } = await delivery(context, false,
    '实现订单查询\n验收条件：Tests pass；导出审计日志')
  const receipt = report()
  assert.equal(receipt.requirements?.length, 2)
  const passed = receipt.requirements!.find(item => item.text === 'Tests pass')!
  assert.equal(passed.conclusion, 'passed')
  assert.equal(passed.source, 'goal')
  assert.ok(passed.stepIds.length && passed.runs.length)
  const missing = receipt.requirements!.find(item => item.text === '导出审计日志')!
  assert.equal(missing.conclusion, 'unverified')
  assert.deepEqual(missing.stepIds, [])
  assert.match(missing.reason!, /未拆分/)
  const accept = action('accept_delivery')
  assert.equal(accept.enabled, false)
  assert.match(accept.reason, /导出审计日志/)
  assert.equal((await sign(accept.id)).statusCode, 409)
  assert.equal(action('rework_delivery').enabled, true)
})

test('a structured brief whose criteria all map to accepted steps remains eligible for sign-off', async context => {
  const { report, action, sign } = await delivery(context, false,
    '实现订单查询\n验收条件：Tests pass；Interface contract aligned')
  const receipt = report()
  assert.equal(receipt.requirements?.length, 2)
  assert.ok(receipt.requirements!.every(item => item.conclusion === 'passed'))
  const accept = action('accept_delivery')
  assert.ok(accept.enabled)
  assert.equal((await sign(accept.id)).statusCode, 200)
  assert.equal(report().state, 'accepted')
  assert.ok(report().requirements!.every(item => item.conclusion === 'passed'))
})

async function threeRepoDelivery(context: TestContext, codes: string[]) {
  const root = makeTempDir('relay-joint-three-')
  const runner = path.join(root, 'three-repo-joint.mjs')
  fs.writeFileSync(runner, `import { readFileSync } from 'node:fs'
const { revision, projects } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const failed = projects.some(project => project.code === 'AUTH')
console.log(JSON.stringify({ revision, checks: projects.map(project => ({
  name: project.code + ' joint', passed: !failed, detail: failed ? 'auth contract mismatch' : 'joint flow verified',
})) }))
`)
  const instance = await createTestApp(root, { coordinatorEnabled: true, integrationRequired: true, integrationRunner: runner })
  context.after(() => instance.close())
  const { services } = instance
  const { projects, spaces, collaboration } = services
  const projectIds: string[] = []
  for (const code of codes) {
    const project = await projects.register({ code, name: code, path: createTempGitRepo(root, code),
      allowedHarnesses: ['PI'], autoCrossReview: false })
    projectIds.push(project.id)
  }
  const space = spaces.create({ name: '三仓联调', projectIds })
  const { id } = createManagedTask(services, space.id, { name: '联调任务', brief: '完成三仓联合交付', intent: 'build' })
  const session = () => readManagedSession(services, id)
  const deadline = { timeout: 35_000, interval: 100 }
  const digest = await context.waitFor(() => {
    const current = session()
    assert.ok(!current.job && current.authorization, JSON.stringify(current))
    return current.authorization.digest
  }, deadline)
  await submitManagedCommand(services, id, { kind: 'authorize', digest })
  await context.waitFor(() => {
    const current = session()
    assert.ok(!current.job && current.entries.some(item => item.body.includes('阶段汇报：completed')), JSON.stringify(current))
  }, deadline)
  const snapshot = () => collaboration.getSnapshot(id)
  const action = (kind: 'accept_delivery' | 'rework_delivery') => snapshot().actions.find(item => item.kind === kind)!
  const sign = (actionId: string) => instance.app.inject({ method: 'POST', url: `/api/v1/missions/${id}/actions/${actionId}`,
    payload: { kind: 'accept_delivery' } })
  return { ...instance, ...services, id, session, snapshot, action, sign, collaboration }
}

test('three-repository delivery requires a passing joint run over the accepted commits', async context => {
  const { id, snapshot, action, sign, collaboration } = await threeRepoDelivery(context, ['AUTH', 'WEB', 'API'])
  assert.equal(snapshot().deliveryEvidence?.joint.required, true)
  assert.equal(action('accept_delivery').enabled, false)
  await context.waitFor(() => {
    const current = collaboration.jointTests.status(id)
    assert.ok(!current.running && current.ready, JSON.stringify(current))
  }, { timeout: 10_000, interval: 100 })
  const joint = collaboration.jointTests.status(id)
  assert.equal(joint.reason, undefined)
  assert.equal(joint.projects.length, 3)
  const failed = await collaboration.jointTests.start(id, joint.revision)
  assert.equal(failed.report?.state, 'failed')
  assert.equal(failed.report?.checks.length, 3)
  await context.waitFor(() => {
    const updated = snapshot()
    assert.ok(updated.deliveryEvidence?.joint.state === 'failed', JSON.stringify(updated.deliveryEvidence?.joint))
    assert.equal(action('accept_delivery').enabled, false)
  }, { timeout: 15_000, interval: 100 })
  assert.match(action('accept_delivery').reason, /联调|验收/)
  assert.equal(action('rework_delivery').enabled, true)
  assert.equal((await sign(action('accept_delivery').id)).statusCode, 409)
})

test('three-repository delivery signs off only after a passing joint report and refreshed coordinator report', async context => {
  const { id, snapshot, action, sign, collaboration, session } = await threeRepoDelivery(context, ['CART', 'WEB', 'API'])
  const before = snapshot().deliveryEvidence!
  assert.equal(before.joint.required, true)
  assert.equal(action('accept_delivery').enabled, false)
  await context.waitFor(() => assert.ok(collaboration.jointTests.status(id).ready), { timeout: 10_000, interval: 100 })
  const joint = await collaboration.jointTests.start(id, collaboration.jointTests.status(id).revision)
  assert.equal(joint.report?.state, 'passed')
  await context.waitFor(() => {
    const updated = snapshot()
    assert.ok(updated.deliveryEvidence?.joint.state === 'passed', JSON.stringify(updated.deliveryEvidence?.joint))
    assert.ok(action('accept_delivery').enabled, JSON.stringify({ evidence: updated.deliveryEvidence, actions: updated.actions }))
  }, { timeout: 25_000, interval: 100 })
  assert.equal((await sign(action('accept_delivery').id)).statusCode, 200)
  assert.equal(snapshot().delivery?.state, 'accepted')
})
