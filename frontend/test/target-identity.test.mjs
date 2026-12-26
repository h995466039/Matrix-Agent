import assert from 'node:assert/strict'
import test from 'node:test'
import {
  conversationMatchesTarget,
  conversationTargetIdentity,
  findTargetByIdentity,
  summaryTargetIdentity,
} from '../src/studio/conversation/targetIdentity.ts'

const listed = (studio = {}) => ({
  conversation: { id: 'CNV-1' },
  studio: {
    lastTargetName: '评审 Bot',
    lastTargetKind: 'bot',
    lastTargetId: 'PRF-BOT',
    lastTargetVersion: 3,
    projectCodes: [],
    activeGenerationId: null,
    pendingReasons: [],
    ...studio,
  },
})

const projectionWithTarget = (target) => ({
  conversation: { id: 'CNV-1' },
  items: [
    {
      seq: 1,
      sourceType: 'studio_user',
      payload: { target, targetName: '评审 Bot' },
    },
  ],
})

test('summary target identity exposes kind/id/version and matches bots by identity, not name alone', () => {
  const summary = summaryTargetIdentity(listed())
  assert.deepEqual(summary, { kind: 'bot', id: 'PRF-BOT', version: 3, name: '评审 Bot' })
  assert.equal(conversationMatchesTarget(listed(), 'bot', 'PRF-BOT'), true)
  assert.equal(conversationMatchesTarget(listed({ lastTargetId: 'PRF-OTHER' }), 'bot', 'PRF-BOT'), false)
  assert.equal(summaryTargetIdentity(listed({ lastTargetKind: null, lastTargetId: null })), null)
  assert.equal(summaryTargetIdentity(null), null)
})

test('projection target wins over list summary and resolves the current Studio target', () => {
  const item = listed({ lastTargetKind: 'bot', lastTargetId: 'PRF-OLD' })
  const projection = projectionWithTarget({ kind: 'agent', id: 'ag-qh', version: 2 })
  const identity = conversationTargetIdentity(item, projection)
  assert.deepEqual(identity, { kind: 'agent', id: 'ag-qh', version: 2, name: '评审 Bot' })
  assert.equal(conversationMatchesTarget(item, 'agent', 'ag-qh', projection), true)
  assert.equal(conversationMatchesTarget(item, 'bot', 'PRF-OLD', projection), false)
  const targets = [
    { kind: 'agent', id: 'ag-other', version: 1 },
    { kind: 'agent', id: 'ag-qh', version: 2 },
  ]
  assert.equal(findTargetByIdentity(targets, identity)?.id, 'ag-qh')
  assert.equal(findTargetByIdentity(targets, { kind: 'bot', id: 'missing' }), null)
  assert.equal(findTargetByIdentity(targets, null), null)
})
