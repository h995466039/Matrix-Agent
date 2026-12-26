import assert from 'node:assert/strict'
import test from 'node:test'
import {
  claimNextForSend,
  commitFollowUpSend,
  emptyFollowUpQueue,
  enqueueFollowUp,
  handleGenerationTerminal,
  markWaitingGeneration,
  moveFollowUp,
  normalizeFollowUpQueue,
  parseFollowUpQueues,
  pauseFollowUpQueue,
  recoverFollowUpQueue,
  removeFollowUp,
  resumeFollowUpQueue,
  rollbackFollowUpSend,
  serializeFollowUpQueues,
  updateFollowUpBody,
} from '../src/studio/conversation/queueModel.ts'

function item(id, body = `message ${id}`, extra = {}) {
  return { id, body, createdAt: 1, ...extra }
}

test('queue persists per tab, drops malformed data and recovers pending sends safely', () => {
  const raw = JSON.stringify({
    'CNV-1': {
      items: [
        item('a', 'first', {
          targetKey: 'model:mdl-chat:1',
          projectIds: ['P1'],
          skillBindings: [{ id: 'SK-1', key: 'review', version: 2, insertedText: '/review do it' }],
        }),
        { id: '', body: 'invalid' },
        { id: 'empty', body: '   ' },
      ],
      paused: false,
      pauseReason: '',
      waitGenId: 'GEN-1',
      pendingSend: false,
    },
    'draft:1': {
      items: [item('b', 'draft follow-up')],
      pendingSend: true,
    },
  })
  const parsed = parseFollowUpQueues(raw)
  assert.equal(parsed['CNV-1'].items.length, 1)
  assert.equal(parsed['CNV-1'].items[0].body, 'first')
  assert.deepEqual(parsed['CNV-1'].items[0].projectIds, ['P1'])
  assert.equal(parsed['draft:1'].pendingSend, true)

  const recovered = recoverFollowUpQueue(parsed['draft:1'])
  assert.equal(recovered.pendingSend, false)
  assert.equal(recovered.paused, true)
  assert.equal(recovered.pauseReason, 'pending_send')
  assert.equal(recovered.items.length, 1)

  assert.deepEqual(parseFollowUpQueues('not json'), {})
  assert.equal(normalizeFollowUpQueue(null).items.length, 0)
  assert.notEqual(serializeFollowUpQueues({ empty: emptyFollowUpQueue() }), '')
  assert.equal(serializeFollowUpQueues({ empty: emptyFollowUpQueue() }), '{}')

  const customReasoning = normalizeFollowUpQueue({
    items: [
      item('x', 'custom effort', { reasoningEffort: 'XHIGH' }),
      item('y', 'invalid effort', { reasoningEffort: 'bad value' }),
    ],
  })
  assert.equal(customReasoning.items[0].reasoningEffort, 'xhigh')
  assert.equal(customReasoning.items[1].reasoningEffort, undefined)
})

test('queue supports enqueue, edit, remove, reorder and binding cleanup', () => {
  let queue = emptyFollowUpQueue()
  queue = enqueueFollowUp(queue, item('a', '/review check this'), 'GEN-1')
  queue = enqueueFollowUp(queue, item('b', 'second'), 'GEN-2')
  assert.deepEqual(queue.items.map((entry) => entry.id), ['a', 'b'])
  assert.equal(queue.waitGenId, 'GEN-1')

  queue = moveFollowUp(queue, 'b', 'up')
  assert.deepEqual(queue.items.map((entry) => entry.id), ['b', 'a'])
  queue = moveFollowUp(queue, 'b', 'up')
  assert.deepEqual(queue.items.map((entry) => entry.id), ['b', 'a'])
  queue = moveFollowUp(queue, 'b', 'down')
  assert.deepEqual(queue.items.map((entry) => entry.id), ['a', 'b'])

  let withBindings = emptyFollowUpQueue()
  withBindings = enqueueFollowUp(
    withBindings,
    item('s', '/review check this', {
      skillBindings: [{ id: 'SK-1', key: 'review', version: 1, insertedText: '/review check this' }],
    }),
  )
  const filtered = updateFollowUpBody(withBindings, 's', 'plain text')
  assert.equal(filtered.items[0].body, 'plain text')
  assert.equal(filtered.items[0].skillBindings, undefined)
  const kept = updateFollowUpBody(withBindings, 's', '/review check this now')
  assert.equal(kept.items[0].skillBindings?.length, 1)

  queue = updateFollowUpBody(queue, 'a', 'edited')
  assert.equal(queue.items.find((entry) => entry.id === 'a')?.body, 'edited')
  queue = removeFollowUp(queue, 'a')
  assert.deepEqual(queue.items.map((entry) => entry.id), ['b'])
  queue = removeFollowUp(queue, 'b')
  assert.deepEqual(queue, emptyFollowUpQueue())
})

test('claim/commit/rollback never duplicates or loses queued follow-ups', () => {
  let queue = enqueueFollowUp(emptyFollowUpQueue(), item('a'), 'GEN-1')
  queue = enqueueFollowUp(queue, item('b'), 'GEN-1')
  const claimed = claimNextForSend(queue)
  assert.ok(claimed)
  assert.equal(claimed.item.id, 'a')
  assert.equal(claimed.queue.pendingSend, true)
  assert.equal(claimed.queue.waitGenId, null)
  assert.deepEqual(claimed.queue.items.map((entry) => entry.id), ['b'])
  // Cannot claim another while a send is pending.
  assert.equal(claimNextForSend(claimed.queue), null)

  const committed = commitFollowUpSend(claimed.queue, 'GEN-2')
  assert.equal(committed.pendingSend, false)
  assert.equal(committed.waitGenId, 'GEN-2')
  assert.deepEqual(committed.items.map((entry) => entry.id), ['b'])

  const rolledBack = rollbackFollowUpSend(claimed.queue, claimed.item, 'network down')
  assert.equal(rolledBack.pendingSend, false)
  assert.equal(rolledBack.paused, true)
  assert.equal(rolledBack.pauseReason, 'send_failed')
  assert.deepEqual(rolledBack.items.map((entry) => entry.id), ['a', 'b'])
  assert.equal(rolledBack.items[0].error, 'network down')
  assert.equal(claimNextForSend(rolledBack), null)

  const last = claimNextForSend(enqueueFollowUp(emptyFollowUpQueue(), item('only')))
  assert.ok(last)
  assert.deepEqual(last.queue.items, [])
  assert.deepEqual(commitFollowUpSend(last.queue, 'GEN-9'), emptyFollowUpQueue())
})

test('completed generation auto-advances; failed/stopped generation pauses and keeps queue', () => {
  let queue = enqueueFollowUp(emptyFollowUpQueue(), item('a'), 'GEN-1')
  queue = enqueueFollowUp(queue, item('b'), 'GEN-1')
  queue = markWaitingGeneration(queue, 'GEN-2')
  assert.equal(queue.waitGenId, 'GEN-1')

  const stale = handleGenerationTerminal(queue, 'OTHER', 'failed')
  assert.equal(stale.action, 'none')
  assert.equal(stale.queue, queue)

  const completed = handleGenerationTerminal(queue, 'GEN-1', 'completed')
  assert.equal(completed.action, 'send_next')
  assert.equal(completed.queue.waitGenId, null)
  assert.equal(completed.queue.paused, false)
  assert.deepEqual(completed.queue.items.map((entry) => entry.id), ['a', 'b'])

  for (const state of ['failed', 'stopped', 'interrupted', 'unknown']) {
    const paused = handleGenerationTerminal(queue, 'GEN-1', state)
    assert.equal(paused.action, 'paused')
    assert.equal(paused.queue.paused, true)
    assert.equal(paused.queue.pauseReason, state)
    assert.deepEqual(paused.queue.items.map((entry) => entry.id), ['a', 'b'])
    assert.equal(claimNextForSend(paused.queue), null)
    const resumed = resumeFollowUpQueue(paused.queue)
    assert.equal(resumed.paused, false)
    assert.equal(claimNextForSend(resumed)?.item.id, 'a')
  }

  const pausedManually = pauseFollowUpQueue(queue, 'manual')
  const completedWhilePaused = handleGenerationTerminal(pausedManually, 'GEN-1', 'completed')
  assert.equal(completedWhilePaused.action, 'none')
  assert.equal(completedWhilePaused.queue.items.length, 2)
})
