import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanTitle } from '../src/studio/titleText.ts'
import {
  conversationTurnTargets,
  dayKeyOf,
  estimateVisualLines,
  formatDaySeparator,
  neighborIndex,
  searchItemIds,
  searchableItemText,
  shouldCollapseMessageBody,
  turnTargetOfItem,
  userMessageIds,
} from '../src/studio/conversation/conversationPresentation.ts'

test('long message collapse uses visual line and character thresholds', () => {
  assert.equal(estimateVisualLines('one\ntwo'), 2)
  assert.equal(estimateVisualLines('x'.repeat(241)), 3)
  assert.equal(shouldCollapseMessageBody('短消息'), false)
  assert.equal(shouldCollapseMessageBody(Array.from({ length: 14 }, () => 'line').join('\n')), false)
  assert.equal(shouldCollapseMessageBody(Array.from({ length: 15 }, () => 'line').join('\n')), true)
  assert.equal(shouldCollapseMessageBody('a'.repeat(1401)), true)
  assert.equal(shouldCollapseMessageBody('a'.repeat(1400)), false)
  assert.equal(shouldCollapseMessageBody(''), false)
})

test('user message navigation finds chronological user turns and wraps neighbors', () => {
  const items = [
    { id: 'u1', kind: 'message', sourceType: 'studio_user', body: 'first' },
    { id: 'a1', kind: 'message', sourceType: 'studio_reply', body: 'reply' },
    { id: 't1', kind: 'activity', body: 'tool' },
    { id: 'u2', kind: 'message', sourceType: 'user_input', body: 'second' },
    { id: 'u3', kind: 'message', authorRef: 'user', body: 'third' },
    { id: 'sys', kind: 'message', authorRef: 'system', body: 'system' },
  ]
  assert.deepEqual(userMessageIds(items), ['u1', 'u2', 'u3'])
  assert.equal(neighborIndex(0, 'next', 3), 1)
  assert.equal(neighborIndex(2, 'next', 3), 0)
  assert.equal(neighborIndex(0, 'prev', 3), 2)
  assert.equal(neighborIndex(-1, 'next', 3), 0)
  assert.equal(neighborIndex(-1, 'prev', 3), 2)
  assert.equal(neighborIndex(0, 'next', 0), -1)
})

test('conversation search matches bodies and payload summaries with case folding', () => {
  const items = [
    { id: 'u1', kind: 'message', body: 'Fix the ORDER flow' },
    {
      id: 't1',
      kind: 'activity',
      body: '',
      payload: { tool: 'bash', summary: 'npm test passed', argsPreview: 'npm test' },
    },
    { id: 'a1', kind: 'message', body: 'done' },
  ]
  assert.deepEqual(searchItemIds(items, ''), [])
  assert.deepEqual(searchItemIds(items, '   '), [])
  assert.deepEqual(searchItemIds(items, 'order'), ['u1'])
  assert.deepEqual(searchItemIds(items, 'NPM TEST'), ['t1'])
  assert.deepEqual(searchItemIds(items, 'missing'), [])
  assert.match(searchableItemText(items[1]), /npm test passed/)
})

test('turn target descriptors dedupe targets and expose model labels', () => {
  const items = [
    {
      id: 'u1',
      kind: 'message',
      sourceType: 'studio_user',
      payload: { targetName: '通用对话', modelId: 'mdl-chat' },
    },
    {
      id: 'a1',
      kind: 'message',
      sourceType: 'studio_reply',
      payload: { targetName: '通用对话', modelId: 'mdl-chat' },
    },
    {
      id: 'u2',
      kind: 'message',
      sourceType: 'studio_user',
      payload: { targetName: '代码助手', modelId: 'coder-2' },
    },
    {
      id: 'u3',
      kind: 'message',
      sourceType: 'studio_user',
      payload: { targetName: '代码助手', modelId: 'coder-2' },
    },
  ]
  assert.deepEqual(conversationTurnTargets(items).map((entry) => entry.label), [
    '通用对话 · mdl-chat',
    '代码助手 · coder-2',
  ])
  assert.equal(turnTargetOfItem(items[1]), null)
  assert.deepEqual(turnTargetOfItem({ id: 'x', kind: 'message', sourceType: 'studio_user', payload: {} }), null)
})

test('conversation display titles strip markdown wrappers without mangling identifiers', () => {
  assert.equal(cleanTitle('## 结果汇总'), '结果汇总')
  assert.equal(cleanTitle('- **重点** 标题'), '重点 标题')
  assert.equal(cleanTitle('> 引用标题'), '引用标题')
  assert.equal(cleanTitle('V5_FILE_MARKER 为什么失败'), 'V5_FILE_MARKER 为什么失败')
  assert.equal(cleanTitle('  \n  '), '')
  assert.equal(cleanTitle(null), '')
})

test('day separators handle today, yesterday, same-year dates and invalid input', () => {
  const now = new Date(2026, 11, 26, 10, 0, 0)
  assert.equal(dayKeyOf('2026-12-26T08:00:00'), '2026-12-26')
  assert.equal(dayKeyOf('not-a-date'), null)
  assert.match(formatDaySeparator(new Date(2026, 11, 26, 1, 0).toISOString(), now), /^今天 · 周/)
  assert.match(formatDaySeparator(new Date(2026, 11, 25, 1, 0).toISOString(), now), /^昨天 · 周/)
  const older = formatDaySeparator(new Date(2026, 10, 20, 12, 0).toISOString(), now)
  assert.match(older, /^11月20日 · 周/)
  assert.match(older, /周五/)
  const priorYear = formatDaySeparator(new Date(2025, 4, 1, 12, 0).toISOString(), now)
  assert.match(priorYear, /^2025年5月1日 · 周/)
  assert.equal(formatDaySeparator('bad', now), '')
})
