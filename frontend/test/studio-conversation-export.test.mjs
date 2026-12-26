import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildConversationMarkdown,
  conversationMarkdownFilename,
} from '../src/studio/conversation/conversationExport.ts'
import {
  promptHistoryEntries,
  stepPromptHistory,
} from '../src/studio/conversation/promptHistory.ts'

test('conversation Markdown exports ordered messages, targets and attachments', () => {
  const markdown = buildConversationMarkdown({
    conversation: { id: 'CNV-1', code: 'CNV-1', title: '排查订单问题' },
    exportedAt: new Date(2026, 11, 26, 9, 5, 0),
    attachments: [{ id: 'ATT-1', filename: 'screen.png', mime: 'image/png' }],
    items: [
      {
        id: 'r1',
        seq: 2,
        kind: 'message',
        sourceType: 'studio_reply',
        authorRef: 'target:model:mdl-chat',
        body: '## 结论\n\n已定位到 `createOrder`。',
        payload: { targetName: '通用对话', modelId: 'mdl-chat', state: 'completed' },
        createdAt: '2026-12-26T01:02:00',
      },
      {
        id: 'u1',
        seq: 1,
        kind: 'message',
        sourceType: 'studio_user',
        body: '看下这个报错，并附截图：',
        payload: { targetName: '图文对话', modelId: 'mdl-vision', attachmentIds: ['ATT-1', 'MISSING'] },
        createdAt: '2026-12-26T01:01:00',
      },
      {
        id: 'tool1',
        seq: 3,
        kind: 'activity',
        sourceType: 'studio_tool',
        body: 'tool output should not export',
      },
    ],
  })
  assert.match(markdown, /^# 排查订单问题/m)
  assert.match(markdown, /会话代码：CNV-1 · 会话 ID：CNV-1/)
  assert.match(markdown, /> 附件：screen\.png/)
  assert.match(markdown, /> 发给 图文对话 · mdl-vision/)
  assert.match(markdown, /## 我 · 2026-12-26 01:01/)
  assert.match(markdown, /## 通用对话 · 2026-12-26 01:02/)
  assert.ok(markdown.indexOf('看下这个报错') < markdown.indexOf('## 结论'))
  assert.equal(markdown.includes('tool output should not export'), false)
  assert.match(markdown, /已定位到 `createOrder`。/)
})

test('conversation Markdown handles empty conversations and filename sanitization', () => {
  const empty = buildConversationMarkdown({
    conversation: { id: 'CNV-empty', title: '' },
    exportedAt: new Date(2026, 0, 2, 3, 4, 0),
    items: [],
  })
  assert.match(empty, /# 未命名会话/)
  assert.match(empty, /该会话没有可导出的消息/)
  assert.equal(conversationMarkdownFilename('## 排查/订单: 问题?', 'CNV-1'), '排查-订单- 问题.md')
  assert.equal(conversationMarkdownFilename('', 'CNV-9'), 'CNV-9.md')
  assert.equal(conversationMarkdownFilename('   ', ''), 'conversation.md')
})

test('prompt history collects user messages chronologically and cycles draft safely', () => {
  const entries = promptHistoryEntries([
    { id: 'a1', seq: 2, kind: 'message', sourceType: 'studio_reply', body: 'reply' },
    { id: 'u2', seq: 3, kind: 'message', sourceType: 'studio_user', body: '  second  ' },
    { id: 'u1', seq: 1, kind: 'message', sourceType: 'studio_user', body: 'first' },
    { id: 'u3', seq: 4, kind: 'message', sourceType: 'studio_user', body: 'second' },
    { id: 'u4', seq: 5, kind: 'message', sourceType: 'studio_user', body: '   ' },
  ])
  assert.deepEqual(entries, ['first', 'second'])

  const older = stepPromptHistory({
    entries,
    cursor: { index: -1, draft: '' },
    currentValue: '',
    direction: 'older',
  })
  assert.equal(older.moved, true)
  assert.equal(older.body, 'second')
  assert.equal(older.cursor.index, 1)
  const older2 = stepPromptHistory({
    entries,
    cursor: older.cursor,
    currentValue: older.body,
    direction: 'older',
  })
  assert.equal(older2.body, 'first')
  assert.equal(older2.cursor.index, 0)
  const olderAtStart = stepPromptHistory({
    entries,
    cursor: older2.cursor,
    currentValue: older2.body,
    direction: 'older',
  })
  assert.equal(olderAtStart.body, 'first')
  const newer = stepPromptHistory({
    entries,
    cursor: olderAtStart.cursor,
    currentValue: olderAtStart.body,
    direction: 'newer',
  })
  assert.equal(newer.body, 'second')
  const backToDraft = stepPromptHistory({
    entries,
    cursor: newer.cursor,
    currentValue: newer.body,
    direction: 'newer',
  })
  assert.equal(backToDraft.body, '')
  assert.equal(backToDraft.cursor.index, -1)

  const ignored = stepPromptHistory({
    entries,
    cursor: { index: -1, draft: '' },
    currentValue: 'typed text',
    direction: 'older',
  })
  assert.equal(ignored.moved, false)
  assert.equal(ignored.body, 'typed text')
  assert.deepEqual(promptHistoryEntries(null), [])
})
