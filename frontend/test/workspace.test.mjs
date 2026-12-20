import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeMissionRuns, resolveRunTarget } from '../src/state/workspace.ts'
import { applyRunEvent } from '../src/state/runUpdates.ts'
import { readStationRoute, stationHash } from '../src/state/stationRoute.ts'
import { recordDispatch } from '../src/state/flightRecorder.ts'
import { replayTicks, validReplay } from '../src/components/warroom/replayModel.ts'
import { projectLinks, projectPositions } from '../src/components/warroom/managedRelations.ts'
import {
  agentResponse,
  answerRoundCollected,
  answerRoundRows,
  answerTargetLabel,
  finalizationIncomplete,
  finalizationLabel,
  finalizationNeedsAttention,
  finalizationTarget,
  matchAnswerRun,
  pendingFinalizations,
} from '../src/components/warroom/finalizationModel.ts'

const first = { id: 'run', missionId: 'mission', attempt: 1, state: 'failed', evidence: { testsFailed: 1 } }
const retry = { ...first, attempt: 2, state: 'running', evidence: { testsFailed: 0 } }
const snapshot = turn => ({ mission: { id: first.missionId }, turns: [turn] })

test('orbit history retains dispatch changes only, with a 30-frame memory bound', () => {
  const state = { coverage: 'complete', generatedAt: 'now', runs: [retry], resources: { engines: [], locks: [] } }
  const initial = recordDispatch([], state)
  assert.equal(recordDispatch(initial, { ...state, generatedAt: 'later' }), initial)
  assert.equal(recordDispatch(initial, { ...state, coverage: 'partial', runs: [] }), initial)
  assert.equal(recordDispatch(initial, { ...state, runs: [first] }).length, 2)
  assert.equal('evidence' in initial[0].runs[0], false)
  let frames = initial
  for (let attempt = 3; attempt <= 40; attempt++) frames = recordDispatch(frames, { ...state, runs: [{ ...retry, attempt }] })
  assert.equal(frames.length, 30)
  assert.equal(frames[0].runs[0].attempt, 11)
})

test('links restore exact attempts, never draft text or ambiguous run ids', () => {
  const target = { page: 'now', space: 'space1', run: 'run1', attempt: 2 }
  assert.deepEqual(readStationRoute(stationHash({ ...target, draft: 'private' })), target)
  assert.equal(readStationRoute('#/now?run=id&attempt=-1').invalid, true)
  assert.equal(readStationRoute('#/unknown'), undefined)
})

test('version links and focused requests restore identity without including message text', () => {
  const route = { page: 'blueprint', space: 's1', brief: 'b1', briefRevision: 2, proposalRevision: 4, package: 'cart & checkout' }
  for (const kind of ['approval', 'decision', 'escalation', 'delivery']) {
    const target = { ...route, inbox: { kind, id: 'item' } }
    const hash = stationHash({ ...target, inbox: { ...target.inbox, title: 'private' } })
    assert.deepEqual(readStationRoute(hash), target)
    assert.ok(!hash.includes('private'))
  }
  const delivery = { page: 'deliveries', mission: 'checkout', deliveryRevision: 'a123', inbox: 'all' }
  assert.deepEqual(readStationRoute(stationHash(delivery)), delivery)
  for (const hash of ['#/now?inbox=approval', '#/now?inbox=unknown&request=id', '#/now?inbox=all&request=id',
    '#/blueprint?brief=b1', '#/blueprint?space=s1&brief=b1&briefRevision=0', '#/blueprint?space=s1&brief=b1&proposalRevision=',
    '#/blueprint?space=s1&brief=b1&proposalRevision=1&proposalRevision=2', '#/blueprint?space=s1&package=cart',
    '#/deliveries?deliveryRevision=old', '#/deliveries?mission=msn&deliveryRevision=']) {
    assert.equal(readStationRoute(hash).invalid, true, hash)
  }
})

test('a newer attempt wins regardless of which snapshot arrives first', () => {
  assert.deepEqual(mergeMissionRuns(snapshot(first), [retry]), [retry])
  assert.deepEqual(mergeMissionRuns(snapshot(retry), [first]), [retry])
  assert.deepEqual(mergeMissionRuns(snapshot(first), [{ ...retry, attempt: 1 }]), [first])
  assert.deepEqual(mergeMissionRuns(snapshot(first), [{ ...retry, missionId: 'other' }]), [first])
})

test('pinning an evidence tab retains only the exact selected run across route changes', () => {
  const link = { id: first.id, missionId: first.missionId, projectId: 'project', attempt: 1 }
  const selected = { ...first, projectId: link.projectId, capabilities: ['guide'] }
  assert.equal(resolveRunTarget(link, selected), selected)
  assert.equal(resolveRunTarget(link), link)
  for (const patch of [{ attempt: 2 }, { attempt: undefined }, { id: 'other' }, { missionId: 'other' }, { projectId: 'other' }]) {
    assert.equal(resolveRunTarget(link, { ...selected, ...patch }), link)
  }
})

test('replay record strip lists only real deduped records at or before its anchor', () => {
  const entry = (seq, kind = 'message') => ({ seq, kind, createdAt: '2026-12-19T00:00:00.000Z', actor: 'system',
    author: 'Relay', body: `#${seq}`, ...(kind === 'mission' ? { state: 'implementing' } : {}) })
  const snapshot = {
    missionId: 'm1', at: 5, anchor: entry(5), coverage: 'complete', limited: false,
    goal: entry(1, 'goal'),
    timeline: [entry(3), entry(4), entry(6)],
    projects: [entry(2, 'run'), entry(5)],
    relations: [{ id: 'r1', kind: 'message', records: [entry(4), entry(7)] }],
  }
  assert.deepEqual(replayTicks(snapshot, 5).map(item => item.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(replayTicks(snapshot, 4), [], 'a stale snapshot is never used for another anchor')
  assert.equal(replayTicks(undefined, 5).length, 0)
  assert.equal(validReplay(snapshot, 'm1', 5), false, 'future records invalidate a historical snapshot')
  assert.equal(validReplay({ ...snapshot, timeline: [entry(3), entry(4)],
    relations: [{ id: 'r1', kind: 'message', records: [entry(4)] }] }, 'm1', 5), true)
})

test('partial run events cannot mix attempts or reuse old evidence', () => {
  const update = (run, attempt) => applyRunEvent([run], 'run.updated', { runId: run.id, patch: { attempt, state: 'waiting' } })[0]
  assert.equal(update(retry, 1), retry)
  assert.equal(update(first, 2), first)
  assert.equal(update(retry, 2).state, 'waiting')
})

test('finalization views explain unfinished archiving and stay attempt scoped', () => {
  const finalization = {
    state: 'retrying',
    attempts: 2,
    lastError: 'artifact store unavailable',
    nextRetryAt: '2026-12-17T12:00:00.000Z',
    startedAt: '2026-12-17T11:59:00.000Z',
    updatedAt: '2026-12-17T11:59:05.000Z',
  }
  const update = (attempt) => applyRunEvent([retry], 'run.finalization.updated', {
    runId: retry.id,
    attempt,
    finalization,
  })[0]
  assert.equal(update(1), retry)
  assert.equal(update(2).finalization, finalization)
  assert.equal(finalizationIncomplete(update(2)), true)
  assert.equal(finalizationNeedsAttention(update(2)), true)
  assert.equal(finalizationIncomplete({ finalization: { ...finalization, state: 'completed' } }), false)
  assert.equal(finalizationLabel('pending', 'zh'), '结果归档排队中')
  assert.equal(finalizationLabel('running', 'en'), 'Finalizing result')
  assert.equal(finalizationLabel('retrying', 'zh'), '结果归档未完成，正在重试')
  assert.equal(finalizationLabel('completed', 'en'), 'Result finalized')
})

test('overview prioritizes retrying turns, pins the attempt and previews available replies only', () => {
  const working = { ...retry, state: 'waiting', projectId: 'repo', finalization: { state: 'running' }, result: { summary: 'Tests passed' } }
  const pending = { ...working, id: 'older', finalization: { state: 'pending' } }
  const affected = { ...working, id: 'answer', turnKind: 'answer', state: 'completed', finalization: { state: 'retrying' },
    result: { summary: '已收到。', summaryEn: 'Received.' } }
  const turns = [working, first, pending, affected, { ...working, id: 'done', finalization: { state: 'completed' } }]
  assert.deepEqual(pendingFinalizations(turns), [affected, working, pending])
  assert.equal(turns[0], working)
  assert.deepEqual(readStationRoute(stationHash(finalizationTarget(affected))), {
    page: 'missions', mission: 'mission', project: 'repo', run: 'answer', attempt: 2,
  })
  assert.equal(finalizationTarget({ ...affected, attempt: undefined }), undefined)
  assert.equal(agentResponse(working, 'en'), '')
  assert.equal(agentResponse(affected, 'zh'), '已收到。')
  assert.equal(agentResponse(affected, 'en'), 'Received.')
  assert.equal(agentResponse({ ...affected, engineResult: '  Engine output  ' }, 'en'), 'Engine output')
})

test('answer round statuses bind to the first-round run and attempt instead of the newest follow-up', () => {
  const firstRound = {
    ...retry,
    id: 'answer-first',
    projectId: 'repo',
    threadId: 'thread',
    turnIndex: 1,
    turnKind: 'answer',
    state: 'completed',
    attempt: 2,
    engineResult: '首轮回答',
    result: { summary: '首轮回答', summaryEn: 'First answer' },
    finalization: {
      state: 'retrying',
      attempts: 1,
      lastError: 'artifact store offline',
      startedAt: '2026-12-17T11:59:00.000Z',
      updatedAt: '2026-12-17T11:59:05.000Z',
    },
  }
  const newerAttempt = { ...firstRound, attempt: 3, engineResult: '较新的尝试' }
  const followUp = {
    ...firstRound,
    id: 'follow-up',
    turnIndex: 9,
    attempt: 1,
    engineResult: '后续追问',
    finalization: { state: 'completed' },
  }
  const target = {
    projectId: 'repo',
    threadId: 'thread',
    projectCode: 'API',
    runId: 'answer-first',
    attempt: 2,
    state: 'finalizing',
  }
  assert.equal(matchAnswerRun(target, [followUp, newerAttempt, firstRound]), firstRound)
  assert.equal(matchAnswerRun({ ...target, runId: 'missing' }, [followUp, firstRound]), undefined)

  const round = {
    questionId: 'question-1',
    targets: [
      target,
      {
        projectId: 'repo-2',
        threadId: 'thread-2',
        projectCode: 'WEB',
        runId: 'web-failed',
        attempt: 1,
        state: 'failed',
        reason: 'provider quota exhausted',
      },
    ],
  }
  const rows = answerRoundRows(round, [followUp, newerAttempt, firstRound], 'zh')
  assert.equal(rows[0].run, firstRound)
  assert.equal(rows[0].response, '')
  assert.match(rows[0].reason, /artifact store offline/)
  assert.equal(rows[1].run, undefined)
  assert.equal(rows[1].reason, 'provider quota exhausted')
  assert.equal(answerRoundCollected(round), 0)
  assert.equal(answerTargetLabel('finalizing', 'zh'), '结果归档中')
  assert.equal(answerTargetLabel('finalizing', 'en'), 'Finalizing')
})

test('managed relations keep direction, evidence state and omit unselected projects', () => {
  const snapshot = {
    mission: { id: 'm1', managed: true, phase: 'implementing' },
    plan: { id: 'p1', state: 'aligned', version: 1 },
    relations: [
      { id: 'rel1', missionId: 'm1', fromProjectCode: 'WEB', toProjectCode: 'API', type: 'depends_on', state: 'confirmed',
        source: 'analysis', topic: 'checkout', detail: 'WEB depends on API', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'rel-unselected', missionId: 'm1', fromProjectCode: 'WEB', toProjectCode: 'IDLE', type: 'depends_on',
        state: 'confirmed', source: 'analysis', topic: 'x', detail: 'x', updatedAt: '2026-01-01T00:00:00.000Z' },
    ],
    interfaces: [{ id: 'if1', missionId: 'm1', planId: 'p1', fromProjectCode: 'WEB', toProjectCode: 'API', state: 'aligned',
      ownerProjectCode: 'API', version: 3, topic: 'token', contractContent: '15m', proposal: '', updatedAt: '2026-01-01T00:00:00.000Z' }],
    edges: [{ id: 'e1', missionId: 'm1', fromProjectCode: 'API', toProjectCode: 'WEB', state: 'waiting', gate: 'upstream_passed',
      handoffTitle: '', updatedAt: '2026-01-01T00:00:00.000Z' }],
    steps: [
      { id: 's1', missionId: 'm1', planId: 'p1', projectCode: 'WEB', dependsOn: ['s2'], state: 'ready', title: 'login',
        updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's2', missionId: 'm1', planId: 'p1', projectCode: 'API', dependsOn: [], state: 'done', title: 'token',
        updatedAt: '2026-01-01T00:00:00.000Z' },
    ],
    threads: [{ id: 't1', missionId: 'm1', projectCode: 'WEB' }, { id: 't2', missionId: 'm1', projectCode: 'API' }],
    messages: [{ id: 'msg1', missionId: 'm1', authorType: 'agent', authorName: 'PI', requiresHuman: false, type: 'question',
      state: 'pending', threadId: 't1', toProjectCode: 'API', topic: 'expiry', body: 'What is the expiry?',
      createdAt: '2026-01-01T00:00:00.000Z' }],
  }
  const session = { missionId: 'm1', selectedProjects: ['WEB', 'API'], cases: [{
    id: 'CAS-1', missionId: 'm1', requesterProjectCode: 'WEB', targetProjectCode: 'API', reason: 'why',
    expectedResult: 'result', state: 'answered', events: [
      { seq: 1, kind: 'sent', messageId: 'q1', body: 'question', createdAt: '2026-01-01T00:00:00.000Z' },
      { seq: 2, kind: 'answered', messageId: 'a1', body: 'answer', createdAt: '2026-01-01T00:00:01.000Z' },
    ],
  }] }
  const links = projectLinks(snapshot, session, 'en')
  assert.ok(links.every(link => link.from !== 'IDLE' && link.to !== 'IDLE'))
  const relation = links.find(link => link.facts.some(fact => fact.key === 'rel1'))
  assert.equal(relation.from, 'WEB')
  assert.equal(relation.to, 'API')
  assert.equal(relation.facts.find(fact => fact.key === 'rel1').state, 'confirmed')
  assert.equal(relation.state, 'pending')
  const edge = links.find(link => link.facts.some(fact => fact.key === 'e1'))
  assert.equal(edge.from, 'API')
  assert.equal(edge.to, 'WEB')
  assert.equal(edge.state, 'pending')
  const dependency = links.find(link => link.facts.some(fact => fact.key === 's1 / s2'))
  assert.equal(dependency.facts.find(fact => fact.key === 's1 / s2').state, 'confirmed')
  assert.equal(links.find(link => link.facts.some(fact => fact.key === 'q1')).state, 'pending')
  const answer = links.find(link => link.facts.some(fact => fact.key === 'a1'))
  assert.equal(answer.from, 'API')
  assert.equal(answer.to, 'WEB')
  assert.equal(answer.facts.find(fact => fact.key === 'a1').state, 'history')
  assert.equal(answer.state, 'pending')
  const finished = projectLinks({ ...snapshot, mission: { ...snapshot.mission, phase: 'completed' } }, session, 'en')
  assert.ok(finished.every(link => link.state === 'history'))
  assert.equal(projectPositions(['WEB', 'API']).length, 2)
  assert.equal(projectPositions(['A', 'B', 'C', 'D', 'E', 'F']).length, 6)
  assert.deepEqual(projectPositions(['A', 'B', 'C', 'D', 'E', 'F', 'G']), [])
})

test('answer round only counts answered targets and exposes failed target reasons', () => {
  const answered = {
    ...retry,
    id: 'answer-answered',
    projectId: 'repo-1',
    turnIndex: 4,
    turnKind: 'answer',
    state: 'completed',
    attempt: 1,
    engineResult: '回答',
    engineResultEn: 'Answer',
    result: { summary: '回答', summaryEn: 'Answer' },
    finalization: { state: 'completed' },
  }
  const failed = {
    ...retry,
    id: 'answer-failed',
    projectId: 'repo-2',
    turnIndex: 4,
    turnKind: 'answer',
    state: 'failed',
    attempt: 1,
    blockedReason: '仓库额度已用尽',
    blockedReasonEn: 'Repository quota exhausted',
    result: { summary: '', summaryEn: '' },
  }
  const round = {
    questionId: 'question-2',
    targets: [
      { projectId: 'repo-1', threadId: 't1', projectCode: 'API', runId: answered.id, attempt: 1, state: 'answered' },
      { projectId: 'repo-2', threadId: 't2', projectCode: 'WEB', runId: failed.id, attempt: 1, state: 'failed' },
      { projectId: 'repo-3', threadId: 't3', projectCode: 'APP', state: 'missing' },
    ],
  }
  const rows = answerRoundRows(round, [answered, failed], 'en')
  assert.equal(rows[0].response, 'Answer')
  assert.equal(rows[1].reason, 'Repository quota exhausted')
  assert.equal(rows[2].response, '')
  assert.match(rows[2].reason, /No first-round turn/)
  assert.equal(answerRoundCollected(round), 1)
  assert.deepEqual(answerRoundRows(undefined, [answered, failed], 'zh'), [])
  assert.equal(answerRoundCollected(undefined), 0)
})
