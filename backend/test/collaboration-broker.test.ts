import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { managedStart } from '../src/assignment-types.js'
import { listCollaborationCases, recordCaseDecision } from '../src/collaboration-broker/index.js'
import { caseContext, pendingCases } from '../src/collaboration-broker/confirmation.js'
import { planAuthorization, recordManagedStart } from '../src/coordinator-runtime/authorization.js'
import { readManagedSession } from '../src/coordinator-runtime/session.js'
import { randomUUID } from 'node:crypto'
import type { MissionThread, OutboxDocument, OutboxMessage, Run } from '../src/types.js'
import { createTempGitRepo, createTestApp, fixtureCommand, makeTempDir } from './helper.js'

const question: OutboxMessage = { type: 'question', to: 'API', topic: 'Expiry', body: 'What is the expiry period?',
  reason: 'The checkout form must refresh before expiry.', expectedResult: 'Number of minutes' }

async function setup(context: TestContext, relation: 'step' | 'none' | 'legacy' | 'interface' = 'step') {
  const root = makeTempDir('relay-case-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { db, collaboration, missions, projects, runs } = instance.services
  const participants = ['WEB', 'API', 'OTHER']
  const repositories = await Promise.all(participants.map(code => projects.register({
    code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'], autoCrossReview: false,
  })))
  const { id } = missions.create({ name: 'Broker', owner: 'Operator', brief: 'Checkout', projectIds: repositories.map(repo => repo.id), intent: 'build' })
  if (relation !== 'legacy') {
    const route = { summary: 'Checkout', candidates: participants.map(projectCode => ({ projectCode, focus: 'Checkout' })) }
    db.prepare('INSERT INTO coordinator_sessions(mission_id, route_json) VALUES (?, ?)').run(id, JSON.stringify(route))
  }
  const threads = collaboration.ensureThreadsForMission(id)
  const web = threads.find(thread => thread.projectCode === 'WEB')!
  const api = threads.find(thread => thread.projectCode === 'API')!
  const other = threads.find(thread => thread.projectCode === 'OTHER')!
  const plan = collaboration.createPlanFromAnalysis(id, {
    state: 'complete', candidates: [], reports: [],
    plan: { summary: 'Checkout', participants, skipped: [], interfaces: [], warnings: [], createdAt: new Date().toISOString() },
  })!
  if (relation === 'step') {
    const upstream = collaboration.listSteps(id).find(step => step.projectCode === 'API')!
    db.prepare('UPDATE mission_steps SET depends_on_json = ? WHERE thread_id = ?').run(JSON.stringify([upstream.id]), web.id)
  }
  if (relation === 'interface') {
    db.prepare(`INSERT INTO mission_interfaces(id, mission_id, plan_id, from_project_code, to_project_code, topic, owner_project_code,
      contract_content, contract_checksum, state, version, proposal, created_at, updated_at)
      VALUES ('interface', ?, ?, 'WEB', 'API', 'token', 'API', '15 minutes', 'checksum', 'aligned', 1, '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      .run(id, plan.id)
  }
  collaboration.markPlanAligned(id, plan.id)
  if (relation !== 'legacy') recordManagedStart(db, id, { [managedStart]: planAuthorization(db, id)!.digest })
  db.prepare("UPDATE missions SET phase = 'implementing' WHERE id = ?").run(id)
  const mission = db.prepare('SELECT * FROM missions WHERE id = ?').get(id) as unknown as Parameters<typeof collaboration.recordOutboxMessages>[2]
  let turnIndex = 0
  async function turn(thread: MissionThread) {
    const { run } = await runs.createRun({ missionId: id, projectId: thread.projectId, threadId: thread.id, turnIndex: ++turnIndex,
      turnKind: 'reply', task: 'Review', prompt: 'Review', harness: 'PI', skipProbe: true, deferStart: true, baseCommit: 'test' })
    db.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(run.id)
    return runs.getRunView(run.id)
  }
  async function deliver(run: Run, messages: OutboxMessage[] = [], caseConfirm?: OutboxDocument['caseConfirm']) {
    const thread = threads.find(item => item.id === run.threadId)!
    await collaboration.recordOutboxMessages(run, thread, mission, { messages, caseConfirm })
  }
  const list = () => listCollaborationCases(db, id)
  const messages = (type: string) => db.prepare('SELECT * FROM mission_messages WHERE mission_id = ? AND type = ? ORDER BY seq').all(id, type)
  return { id, db, web, api, other, turn, deliver, list, messages, collaboration, runs }
}

test('authorized question is sent once, explicit reply is not resolution, and a hard dependency requires current evidence', async context => {
  const { id, db, web, api, other, turn, deliver, list, messages, collaboration } = await setup(context)
  const request = await turn(web)
  await deliver(request, [question])
  await deliver(request, [question])
  const initial = list()[0]!
  assert.equal(initial.state, 'sent')
  assert.equal(initial.blocking, true)
  assert.equal(initial.reason, question.reason)
  assert.equal(initial.expectedResult, question.expectedResult)
  assert.equal(initial.relatedStepIds.length, 2)
  assert.equal(initial.events[0]?.runId, request.id)
  assert.equal(initial.events[0]?.attempt, 1)
  assert.deepEqual(initial.events.map(item => item.kind), ['requested', 'sent'])
  await deliver(await turn(web), [{ ...question, topic: 'New title', body: 'WHAT IS THE EXPIRY PERIOD？' }])
  assert.equal(list().length, 1)
  assert.equal(list()[0]?.events.at(-1)?.kind, 'merged')
  assert.equal(messages('question').length, 1)
  const answer: OutboxMessage = { to: 'WEB', type: 'answer', body: '15 minutes', parentId: initial.questionMessageId }
  await deliver(await turn(other), [answer])
  await deliver(await turn(api), [{ ...answer, parentId: undefined, topic: question.topic }])
  assert.equal(messages('answer').length, 0)
  const response = await turn(api)
  await deliver(response, [answer])
  await deliver(response, [answer])
  const answered = list()[0]!
  assert.equal(answered.state, 'answered')
  assert.equal(answered.answer, answer.body)
  assert.equal(answered.events.at(-1)?.runId, response.id)
  assert.equal(messages('answer').length, 1)
  assert.equal(messages('answer')[0]?.parent_id, initial.questionMessageId)
  assert.ok(pendingCases(db, id, web.projectId))
  await deliver(await turn(web), [question])
  assert.equal(list()[0]?.events.at(-1)?.kind, 'reused')
  assert.match(String(messages('note').at(-1)?.body), new RegExp(answered.answerMessageId!))
  assert.equal(messages('question').length, 1)
  const confirmation = { caseId: initial.id, resolution: 'Applied expiry to form' }
  const followup = await turn(web)
  assert.equal(caseContext(db, web, followup.id)[0]?.answer, '15 minutes')
  await deliver(followup, [], [confirmation])
  assert.equal(list()[0]?.state, 'answered')
  const proof = `run:${followup.id}:1`
  db.prepare('UPDATE runs SET evidence_json = ? WHERE id = ?').run(JSON.stringify({ testsPassed: 1, testsFailed: 0 }), followup.id)
  const consumer = collaboration.listSteps(id).find(step => step.projectId === web.projectId)!
  const check = consumer.acceptanceChecks.find(item => item.required)!
  await deliver(followup, [], [{ ...confirmation, evidenceRefs: [proof] }])
  assert.equal(list()[0]?.state, 'answered')
  await deliver(followup, [], [{ ...confirmation, evidenceRefs: [proof], consumerStepId: consumer.id, checkId: '未列出的检查' }])
  assert.equal(list()[0]?.state, 'answered')
  await deliver(followup, [], [{ ...confirmation, evidenceRefs: [proof], consumerStepId: web.id, checkId: check.label }])
  assert.equal(list()[0]?.state, 'answered')
  await deliver(followup, [], [{ ...confirmation, evidenceRefs: [`run:${followup.id}:2`], consumerStepId: consumer.id, checkId: check.label }])
  assert.equal(list()[0]?.state, 'answered')
  await deliver(followup, [], [{ ...confirmation, evidenceRefs: [proof], consumerStepId: consumer.id, checkId: check.label }])
  assert.equal(list()[0]?.state, 'resolved')
  assert.deepEqual(list()[0]?.evidenceRefs, [proof])
  assert.equal(list()[0]?.events.at(-1)?.consumerStepId, consumer.id)
  assert.equal(list()[0]?.events.at(-1)?.checkId, check.label)
  assert.equal(pendingCases(db, id, web.projectId), false)
})

test('unapproved relationships go only to the coordinator and rejection never grants a new turn', async context => {
  const { id, db, web, turn, deliver, list, messages } = await setup(context, 'none')
  await deliver(await turn(web), [question, { ...question, topic: 'Duplicate' }])
  assert.equal(messages('question').length, 0)
  assert.equal(messages('escalation').length, 1)
  const item = list()[0]!
  await deliver(await turn(web), [{ type: 'decision', to: 'API', body: 'Suggestion for checkout' }])
  assert.equal(messages('decision').length, 0)
  assert.equal(messages('note').at(-1)?.body, 'Suggestion for checkout')
  assert.equal(item.state, 'escalated')
  assert.equal(item.escalationMessageId, messages('escalation')[0]?.id)
  recordCaseDecision(db, id, item.escalationMessageId!, 'Do not contact the API team.', 'decision', 'reject')
  recordCaseDecision(db, id, item.escalationMessageId!, 'Stale answer', 'stale')
  assert.equal(list()[0]?.state, 'rejected')
  assert.equal(list()[0]?.events.at(-1)?.decisionId, 'decision')
  assert.equal(list()[0]?.resolution, undefined)
  assert.equal(db.prepare('SELECT count(*) AS total FROM runs WHERE mission_id = ?').get(id)?.total, 2)
  assert.equal(db.prepare('SELECT round_grants FROM mission_threads WHERE id = ?').get(web.id)?.round_grants, 0)
})

test('scope, required metadata and three distinct rounds are enforced without broadcasting questions', async context => {
  const { web, turn, deliver, list, messages } = await setup(context)
  await deliver(await turn(web), [{ ...question, to: '*' }, { ...question, to: 'MISSING' },
    { ...question, reason: undefined, body: 'How long?' }, question])
  assert.equal(messages('escalation').length, 3)
  assert.equal(messages('question').length, 1)
  await deliver(await turn(web), [{ ...question, topic: 'Another topic' }])
  await deliver(await turn(web), [{ ...question, topic: 'Third topic' }])
  assert.equal(messages('escalation').length, 4)
  assert.ok(list().every(item => item.state === 'escalated'))
  assert.equal(messages('question')[0]?.state, 'escalated')
})

test('confirmed knowledge is a cited source, not an invented peer answer; advisory completion requires requester acknowledgment', async context => {
  const { id, db, web, api, turn, deliver, list, messages } = await setup(context, 'interface')
  db.prepare(`INSERT INTO mission_memory(id, mission_id, title, body, state, kind, owner_project_code, created_at, updated_at)
    VALUES ('fact', ?, ?, '15 minutes', 'confirmed', 'fact', 'API', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run(id, question.body)
  await deliver(await turn(web), [question])
  const item = list()[0]!
  assert.equal(item.state, 'answered')
  assert.deepEqual(item.evidenceRefs, ['memory:fact'])
  assert.equal(messages('question').length, 0)
  assert.equal(messages('answer')[0]?.author_type, 'system')
  const other = await turn(api)
  const confirmation = { caseId: item.id, resolution: 'Useful for checkout' }
  assert.deepEqual(caseContext(db, api, other.id), [])
  await deliver(other, [], [confirmation])
  assert.equal(list()[0]?.state, 'answered')
  const followup = await turn(web)
  await deliver(followup, [], [confirmation])
  assert.equal(list()[0]?.state, 'answered')
  caseContext(db, web, followup.id)
  await deliver(followup, [], [confirmation])
  assert.equal(list()[0]?.state, 'resolved')
})

test('ordinary missions retain legacy question and answer handling and never create cases', async context => {
  const { web, api, turn, deliver, list, messages } = await setup(context, 'legacy')
  await deliver(await turn(web), [question])
  await deliver(await turn(api), [{ to: 'WEB', type: 'answer', body: '15 minutes', parentId: String(messages('question')[0]?.id) }])
  assert.equal(messages('question')[0]?.state, 'resolved')
  assert.deepEqual(list(), [])
})

test('concurrent reply sweeps share one trigger, survive stale cursors and do not swallow failed runs', async context => {
  const { id, db, web, api, turn, deliver, list, collaboration, runs } = await setup(context)
  await deliver(await turn(web), [question])
  const original = runs.createRun.bind(runs)
  const requests = context.mock.method(runs, 'createRun', (input: Parameters<typeof original>[0]) =>
    original({ ...input, deferStart: true, skipProbe: true }))
  const trigger = list()[0]!.questionMessageId!
  const dispatch = () => {
    collaboration.maybeDispatchReply(api.id, 'stale-decision')
    collaboration.dispatchPendingReplies(id)
    collaboration.maybeDispatchReply(api.id, trigger)
  }
  const replies = () => db.prepare("SELECT id, trigger_message_id FROM runs WHERE thread_id = ? AND turn_kind = 'reply'").all(api.id)
  dispatch()
  await context.waitFor(() => assert.equal(replies().length, 1))
  assert.equal(requests.mock.callCount(), 1)
  assert.equal(replies()[0]?.trigger_message_id, trigger)
  const update = (state: string) => {
    db.prepare('UPDATE runs SET state = ?, turn_state = ? WHERE thread_id = ?').run(state, state, api.id)
    db.prepare("UPDATE mission_threads SET state = 'idle', last_seen_seq = 0 WHERE id = ?").run(api.id)
  }
  update('completed')
  dispatch()
  update('failed')
  dispatch()
  await context.waitFor(() => assert.equal(replies().length, 2))
  assert.equal(requests.mock.callCount(), 2)
  assert.ok(replies().every(item => item.trigger_message_id === trigger))
})

async function fullMission(context: TestContext, goal: 'CASE_ESCALATE' | 'CASE_DIRECT') {
  const root = makeTempDir('relay-case-integration-')
  const instance = await createTestApp(root, { coordinatorEnabled: true, commandOverrides: {
    PI: fixtureCommand('case-pi'), DSH: fixtureCommand('fake-dsh'), OPENCODE: fixtureCommand('fake-opencode'),
  } })
  context.after(() => instance.close())
  const { services, app } = instance
  const repositories = await Promise.all(['API', 'WEB'].map(code => services.projects.register({
    code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'], autoCrossReview: false,
  })))
  const space = services.spaces.create({ name: 'Checkout', projectIds: repositories.map(repo => repo.id) })
  const result = await app.inject({ method: 'POST', url: `/api/v1/spaces/${space.id}/tasks`,
    payload: { name: goal, brief: `${goal} checkout`, intent: 'build', managed: true } })
  assert.equal(result.statusCode, 201, result.body)
  const missionId = result.json().data.mission.id as string
  const session = () => readManagedSession(services, missionId)
  const turns = () => services.collaboration.listTurns(missionId)
  const command = async (payload: object) => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/conversations/${missionId}/commands`,
      headers: { 'Idempotency-Key': randomUUID() }, payload })
    assert.equal(response.statusCode, 200, response.body)
  }
  const wait = async (ready: (current: ReturnType<typeof session>) => boolean) => {
    try {
      await context.waitFor(() => assert.ok(ready(session())), { timeout: 35_000, interval: 100 })
    } catch {
      throw new Error(JSON.stringify({ job: session().job, cases: session().cases, decisions: session().decisions,
        turns: turns().map(turn => [turn.projectCode, turn.turnKind, turn.state, turn.turnState, turn.blockedReason]) }))
    }
  }
  await wait(current => !current.job && !!current.authorization)
  await command({ kind: 'authorize', digest: session().authorization!.digest })
  return { turns, command, session, wait }
}

test('a work turn reports an unknown relationship only to the PM, who returns the decision before requester confirmation', async context => {
  const { turns, command, session, wait } = await fullMission(context, 'CASE_ESCALATE')
  await wait(current => !!current.decisions[0]?.ready)
  const pending = session()
  assert.equal(pending.cases[0]?.state, 'escalated')
  assert.equal(pending.cases[0]?.targetProjectCode, 'MISSING')
  assert.equal(pending.cases[0]?.questionMessageId, undefined)
  assert.match(pending.decisions[0]!.question, /checkout valid/)
  assert.equal(turns().filter(turn => turn.turnKind === 'reply').length, 0)
  await command({ kind: 'decide', id: pending.decisions[0]!.id, decision: 'answer', text: '15 minutes' })
  await wait(current => current.cases[0]?.state === 'resolved')
  assert.deepEqual(session().cases[0]?.events.map(item => item.kind), ['requested', 'escalated', 'decided', 'resolved'])
  assert.deepEqual(turns().filter(turn => turn.turnKind === 'reply').map(turn => turn.projectCode), ['WEB'])
})

test('authorized peer question reaches the target and only an explicit requester confirmation closes the case', async context => {
  const { turns, session, wait } = await fullMission(context, 'CASE_DIRECT')
  await wait(current => current.cases[0]?.state === 'resolved')
  const item = session().cases[0]!
  assert.deepEqual(item.events.map(event => event.kind), ['requested', 'sent', 'answered', 'resolved'])
  assert.equal(item.answer, '15 minutes')
  assert.ok(item.dependencyRefs.length)
  assert.equal(turns().find(turn => turn.id === item.events[2]?.runId)?.projectCode, 'API')
  assert.equal(turns().find(turn => turn.id === item.events[3]?.runId)?.projectCode, 'WEB')
  assert.equal(session().decisions.length, 0)
})

test('rejection is final for this case and never resumes the blocked turn', async context => {
  const { turns, command, session, wait } = await fullMission(context, 'CASE_ESCALATE')
  await wait(current => !!current.decisions[0]?.ready)
  const pending = session()
  await command({ kind: 'decide', id: pending.decisions[0]!.id, decision: 'reject', text: 'Do not contact that project.' })
  await wait(current => current.cases[0]?.state === 'rejected' && !current.job && !current.decisions.length)
  assert.equal(turns().filter(turn => turn.turnKind === 'reply').length, 0)
  assert.equal(turns().find(turn => turn.turnKind === 'work' && turn.projectCode === 'WEB')?.turnState, 'escalated')
  assert.equal(session().cases[0]?.resolution, undefined)
})
