import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeScrollMetrics,
  formatUnseenCount,
  jumpButtonState,
  messageIdsOf,
  newMessageIds,
  NEAR_BOTTOM_THRESHOLD,
} from '../src/studio/conversation/scrollModel.ts'
import { copyTextToClipboard } from '../src/studio/conversation/clipboard.ts'

test('scroll metrics distinguish near-bottom, small overflow and jump eligibility', () => {
  assert.deepEqual(computeScrollMetrics({ scrollHeight: 1000, scrollTop: 900, clientHeight: 200 }), {
    distance: 0,
    nearBottom: true,
    showJump: false,
  })
  assert.deepEqual(computeScrollMetrics({ scrollHeight: 500, scrollTop: 0, clientHeight: 200 }), {
    distance: 300,
    nearBottom: false,
    showJump: true,
  })
  // Overflow shorter than JUMP_MIN_OVERFLOW should not show the pill.
  assert.deepEqual(computeScrollMetrics({ scrollHeight: 300, scrollTop: 0, clientHeight: 200 }), {
    distance: 100,
    nearBottom: false,
    showJump: false,
  })
  assert.equal(
    computeScrollMetrics({
      scrollHeight: 1000,
      scrollTop: 1000 - 200 - NEAR_BOTTOM_THRESHOLD + 1,
      clientHeight: 200,
    }).nearBottom,
    true,
  )
  assert.equal(
    computeScrollMetrics({
      scrollHeight: 1000,
      scrollTop: 1000 - 200 - NEAR_BOTTOM_THRESHOLD,
      clientHeight: 200,
    }).nearBottom,
    false,
  )
})

test('unseen message tracking counts only newly appended message items', () => {
  const items = [
    { id: 'u1', kind: 'message' },
    { id: 't1', kind: 'activity' },
    { id: 'r1', kind: 'message' },
    { id: '', kind: 'message' },
    { id: 's1', kind: 'system' },
  ]
  assert.deepEqual(messageIdsOf(items), ['u1', 'r1'])
  assert.deepEqual(messageIdsOf(null), [])
  assert.deepEqual(newMessageIds(new Set(['u1', 'r1']), items), [])
  assert.deepEqual(
    newMessageIds(new Set(['u1', 'r1']), [...items, { id: 'r2', kind: 'message' }]),
    ['r2'],
  )
  assert.deepEqual(
    newMessageIds(new Set(), [...items, { id: 'r2', kind: 'message' }]),
    ['u1', 'r1', 'r2'],
  )
})

test('jump button labels communicate new messages and active generation states', () => {
  assert.deepEqual(jumpButtonState({ unseenCount: 0, generationState: null }), {
    label: '回到最新',
    ariaLabel: '回到最新消息',
    live: false,
    unseenCount: 0,
  })
  const one = jumpButtonState({ unseenCount: 1, generationState: null })
  assert.equal(one.label, '1 条新消息')
  assert.equal(one.live, true)
  assert.match(one.ariaLabel, /1 条新消息/)
  assert.equal(formatUnseenCount(250), '99+')
  assert.equal(jumpButtonState({ unseenCount: 250 }).label, '99+ 条新消息')
  assert.equal(jumpButtonState({ unseenCount: -3 }).label, '回到最新')
  assert.equal(jumpButtonState({ unseenCount: Number.NaN }).unseenCount, 0)

  for (const [generationState, expected] of [
    ['queued', '排队生成中'],
    ['streaming', '正在生成回复'],
    ['stopping', '正在停止回复'],
  ]) {
    const state = jumpButtonState({ unseenCount: 0, generationState })
    assert.equal(state.label, expected)
    assert.equal(state.live, true)
    assert.match(state.ariaLabel, new RegExp(expected))
  }
  assert.equal(jumpButtonState({ unseenCount: 0, generationState: 'completed' }).live, false)
  // Completed messages win over an active generation label once counted.
  assert.equal(
    jumpButtonState({ unseenCount: 2, generationState: 'streaming' }).label,
    '2 条新消息',
  )
})

test('pending approvals take priority over unread count and streaming until resolved', () => {
  const pending = jumpButtonState({ unseenCount: 3, generationState: 'streaming', approvals: 2 })
  assert.equal(pending.label, '2 项待审批')
  assert.match(pending.ariaLabel, /2 项待审批/)
  assert.match(pending.ariaLabel, /3 条新消息/)
  assert.equal(pending.live, true)
  assert.equal(pending.unseenCount, 3)
  const resolved = jumpButtonState({ unseenCount: 3, generationState: 'streaming', approvals: 0 })
  assert.equal(resolved.label, '3 条新消息')
  assert.equal(resolved.unseenCount, 3)
  assert.equal(jumpButtonState({ unseenCount: 0, generationState: 'streaming', approvals: 0 }).label, '正在生成回复')
})

test('clipboard helper falls back after async rejection and reports failures honestly', async () => {
  let clipboardWrites = []
  let legacyCopies = []
  const success = await copyTextToClipboard('hello', {
    writeText: async (text) => {
      clipboardWrites.push(text)
    },
    execCommandCopy: (text) => {
      legacyCopies.push(text)
      return false
    },
  })
  assert.equal(success, true)
  assert.deepEqual(clipboardWrites, ['hello'])
  assert.deepEqual(legacyCopies, [])

  legacyCopies = []
  const fallback = await copyTextToClipboard('fallback text', {
    writeText: async () => {
      throw new Error('permission denied')
    },
    execCommandCopy: (text) => {
      legacyCopies.push(text)
      return true
    },
  })
  assert.equal(fallback, true)
  assert.deepEqual(legacyCopies, ['fallback text'])

  assert.equal(
    await copyTextToClipboard('nope', {
      writeText: async () => {
        throw new Error('blocked')
      },
      execCommandCopy: () => false,
    }),
    false,
  )
  assert.equal(await copyTextToClipboard('none', {}), false)
  assert.equal(
    await copyTextToClipboard('throws', {
      execCommandCopy: () => {
        throw new Error('detached')
      },
    }),
    false,
  )
  assert.equal(await copyTextToClipboard(null, { writeText: async () => {} }), false)
  assert.equal(
    await copyTextToClipboard('', {
      writeText: async (text) => {
        assert.equal(text, '')
      },
    }),
    true,
  )
})
