import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyMention, buildRelays, mentionQuery, mentionSuggestions, referencedProjects,
  relayForEntry, removeProjectReference, shortPhrase,
} from '../src/components/warroom/relayModel.ts'

const at = '2026-12-19T14:30:00.000Z'
const sent = {
  id: 'CAS-1', missionId: 'M1', requesterProjectId: 'P-WEB', requesterProjectCode: 'WEB',
  targetProjectId: 'P-AUTH', targetProjectCode: 'AUTH', purpose: '登录到期后如何续期？',
  reason: 'WEB 的续期定时器需要字段和单位。', expectedResult: '字段名和单位', relatedStepIds: ['S-WEB', 'S-AUTH'],
  dependencyRefs: ['step:S-WEB:S-AUTH'], evidenceRefs: [], blocking: true, state: 'sent',
  questionMessageId: 'MSG-Q', createdAt: at, updatedAt: at,
  events: [
    { seq: 1, kind: 'requested', runId: 'RUN-WEB', attempt: 2, body: '登录到期后如何续期？', createdAt: at },
    { seq: 2, kind: 'sent', runId: 'RUN-WEB', attempt: 2, messageId: 'MSG-Q', body: '登录到期后如何续期？', createdAt: at },
  ],
}
const answered = {
  ...sent, id: 'CAS-2', state: 'answered', answer: '15 分钟', answerMessageId: 'MSG-A',
  events: [
    ...sent.events,
    { seq: 3, kind: 'answered', runId: 'RUN-AUTH', attempt: 1, messageId: 'MSG-A', body: '15 分钟', createdAt: at },
  ],
}
const resolved = {
  ...answered, id: 'CAS-3', state: 'resolved', resolution: '已按 15 分钟换算', evidenceRefs: ['run:RUN-WEB:2'],
  events: [
    ...answered.events,
    { seq: 4, kind: 'resolved', runId: 'RUN-WEB', attempt: 2, messageId: 'MSG-R', body: '已按 15 分钟换算', createdAt: at,
      consumerStepId: 'S-WEB', checkId: '续期单位换算', contractRevision: 'v3' },
  ],
}
const reused = {
  id: 'CAS-4', missionId: 'M1', requesterProjectId: 'P-WEB', requesterProjectCode: 'WEB',
  targetProjectId: 'P-AUTH', targetProjectCode: 'AUTH', purpose: '登录到期后如何续期？',
  reason: '已有契约可直接回答', expectedResult: '字段名和单位', relatedStepIds: ['S-WEB'],
  dependencyRefs: ['interface:IF-1:v3'], evidenceRefs: ['interface:IF-1:v3'], blocking: false, state: 'answered',
  createdAt: at, updatedAt: at,
  events: [
    { seq: 1, kind: 'requested', runId: 'RUN-WEB', attempt: 1, body: '登录到期后如何续期？', createdAt: at },
    { seq: 2, kind: 'reused', body: '引用 interface:IF-1:v3：15 分钟', createdAt: at },
  ],
}
const messages = [{ id: 'MSG-Q', topic: '确认续期方式' }, { id: 'MSG-A', topic: '续期方式' }]

test('relay projection separates sent, answered, resolved and reused-without-sending states', () => {
  const [sentView, answeredView, resolvedView, reusedView] = [sent, answered, resolved, reused].map(item => buildRelays([item], messages)[0])
  assert.equal(sentView.phase, 'sent')
  assert.equal(sentView.from, 'WEB')
  assert.equal(sentView.to, 'AUTH')
  assert.equal(sentView.title, '确认续期方式')
  assert.equal(sentView.end, 'hollow')
  assert.match(sentView.status.zh, /待 AUTH 答复/)
  assert.equal(sentView.pendingFor, 'AUTH')

  assert.equal(answeredView.phase, 'answered')
  assert.equal(answeredView.answered, true)
  assert.match(answeredView.status.zh, /AUTH 已答复，待 WEB 落实/)
  assert.equal(answeredView.pendingFor, 'WEB')
  assert.deepEqual(answeredView.quotes.map(quote => quote.role), ['question', 'answer'])
  assert.equal(answeredView.quotes[1].projectCode, 'AUTH')

  assert.equal(resolvedView.phase, 'resolved')
  assert.equal(resolvedView.end, 'check')
  assert.match(resolvedView.status.zh, /WEB 已确认落实/)
  assert.equal(resolvedView.evidence.consumerStepId, 'S-WEB')
  assert.equal(resolvedView.evidence.checkId, '续期单位换算')
  assert.equal(resolvedView.evidence.contractRevision, 'v3')
  assert.deepEqual(resolvedView.evidence.attempts.map(item => `${item.projectCode}:${item.runId}:${item.attempt}`),
    ['WEB:RUN-WEB:2', 'AUTH:RUN-AUTH:1'])

  assert.equal(reusedView.phase, 'reused')
  assert.equal(reusedView.reusedWithoutSending, true)
  assert.equal(reusedView.sent, false)
  assert.equal(reusedView.end, 'document')
  assert.equal(reusedView.reuse.kind, 'contract')
  assert.equal(reusedView.reuse.version, '3')
  assert.match(reusedView.status.zh, /未向 AUTH 发问/)
  assert.equal(reusedView.events.some(event => event.kind === 'answered'), false)
  assert.deepEqual(reusedView.quotes.map(quote => quote.role), ['question'])
  assert.equal(reusedView.quotes.some(quote => quote.projectCode === 'AUTH'), false)
})

test('multiple cases on the same pair stay distinct and unresolved blocking cases sort first', () => {
  const olderLater = { ...resolved, id: 'CAS-LATE', updatedAt: '2026-12-19T14:40:00.000Z' }
  const views = buildRelays([olderLater, sent, reused], messages)
  assert.equal(views.length, 3)
  assert.deepEqual(new Set(views.map(view => view.caseId)), new Set(['CAS-LATE', 'CAS-1', 'CAS-4']))
  assert.equal(views[0].caseId, 'CAS-1', 'blocking sent relay leads before reusable and resolved history')
  assert.equal(views.filter(view => view.from === 'WEB' && view.to === 'AUTH').length, 3)
  const request = [reused, sent].map(item => buildRelays([item], messages)[0])
  assert.ok(request.every(view => view.from === 'WEB' && view.to === 'AUTH'))
})

test('source records match relays only by exact ids, never by author or similar text', () => {
  const relays = buildRelays([answered], messages)
  assert.equal(relayForEntry({ seq: 7, kind: 'message', createdAt: at, actor: 'agent', author: 'PI', body: '15 分钟',
    projectCode: 'AUTH', state: 'answer', sourceId: 'MSG-A' }, relays, [answered]).caseId, 'CAS-2')
  assert.equal(relayForEntry({ seq: 8, kind: 'message', createdAt: at, actor: 'agent', author: 'PI', body: '15 分钟',
    projectCode: 'AUTH', state: 'answer', sourceId: 'MSG-OTHER' }, relays, [answered]), undefined)
  assert.equal(relayForEntry({ seq: 9, kind: 'message', createdAt: at, actor: 'coordinator', author: 'Coordinator',
    body: 'WEB → AUTH 已答复', state: 'report', sourceId: 'JOB-1' }, relays, [answered]), undefined)
  assert.equal(relayForEntry({ seq: 10, kind: 'message', createdAt: at, actor: 'system', author: 'Relay',
    body: '答复', state: 'case_answered', sourceId: 'CAS-2' }, relays, [answered]).caseId, 'CAS-2')
  assert.equal(shortPhrase('登录到期后如何续期？还有细节'), '登录到期后如何续期')
})

test('mentions only reference selected projects and preserve surrounding draft text', () => {
  assert.deepEqual(mentionQuery('请核对 @we 现状', 7), { start: 4, query: 'we' })
  assert.equal(mentionQuery('mail@example.com', 16), undefined)
  assert.deepEqual(mentionSuggestions(['WEB', 'API', 'AUTH'], 'a'), ['API', 'AUTH'])
  assert.deepEqual(mentionSuggestions(['WEB', 'API', 'AUTH'], ''), ['API', 'AUTH', 'WEB'])
  const applied = applyMention('请核对 @we 现状', 7, 'web')
  assert.deepEqual(applied, { text: '请核对 @WEB  现状', caret: 9 })
  assert.deepEqual(referencedProjects('请核对 @web 与 @API 的接口，顺便 @IDLE 和 @WEB', ['WEB', 'API', 'AUTH']), ['WEB', 'API'])
  assert.equal(removeProjectReference('请核对 @WEB 与 @API 的接口', 'WEB'), '请核对 与 @API 的接口')
})
