import assert from 'node:assert/strict'
import test from 'node:test'
import { conversationCursor, conversationRows, mergeConversationPage } from '../src/state/conversationHistory.ts'

function page(sequences, hasMore = false, highWater = 1000) {
  return {
    missionId: 'login', entries: sequences.map(seq => ({ seq, body: `item ${seq}` })),
    highWater, hasMore, coverage: 'complete', archive: { state: 'pending', throughSeq: 0 },
  }
}

test('conversation pagination follows the last loaded sequence, not a future watermark or an SSE sequence', () => {
  assert.equal(conversationCursor(undefined, 'latest'), undefined)
  const recent = page([4, 10, 12], true, 12)
  assert.deepEqual(conversationCursor(recent, 'earlier'), { before: 4 })
  const replay = mergeConversationPage('login', recent, page([12, 18], true), 'latest')
  assert.deepEqual(replay.entries.map(entry => entry.seq), [4, 10, 12, 18])
  assert.deepEqual(conversationCursor(replay, 'latest'), { after: 18 })
  const current = mergeConversationPage('login', replay, page([21, 1000]), 'latest')
  assert.equal(current.hasMore, true)
  const all = mergeConversationPage('login', current, page([1, 3, 4]), 'earlier')
  assert.equal(all.hasMore, false)
  assert.deepEqual(all.entries.map(entry => entry.seq), [1, 3, 4, 10, 12, 18, 21, 1000])
  assert.deepEqual(conversationCursor(all, 'latest'), { after: 1000 })
})

test('reconnection updates the archive without replaying messages or deleting earlier records', () => {
  const previous = page([1, 7], true, 7)
  const updated = page([7], false, 7)
  updated.archive = { state: 'current', throughSeq: 7 }
  const result = mergeConversationPage('login', previous, updated, 'latest')
  assert.equal(result.entries, previous.entries)
  assert.deepEqual(result.archive, updated.archive)
  assert.equal(result.hasMore, true)
  assert.throws(() => mergeConversationPage('login', previous, page([7], true), 'latest'), /stalled/)
})

test('a mismatched response or stale task history is rejected', () => {
  const previous = page([3])
  const other = { ...page([6]), missionId: 'checkout' }
  assert.throws(() => mergeConversationPage('login', undefined, other, 'latest'), /Wrong conversation/)
  assert.throws(() => mergeConversationPage('login', other, previous, 'earlier'), /Wrong conversation/)
})

test('only adjacent public chunks of the same attempt are joined; retries and interruptions keep separate records', () => {
  const piece = { actor: 'agent', runId: 'run', projectCode: 'WEB', attempt: 1, kind: 'output', state: 'partial' }
  const history = [
    { ...piece, seq: 1, body: '中断' },
    { ...piece, seq: 2, attempt: 2, body: '新的' },
    { ...piece, seq: 3, attempt: 2, body: '回复\n', state: 'final' },
    { ...piece, seq: 4, attempt: 2, body: '文件' },
    { kind: 'artifact', seq: 5, body: 'report.md' },
    { ...piece, seq: 6, attempt: 2, body: '已归档' },
    { ...piece, seq: 7, projectCode: 'API', attempt: 2, body: '另一个项目' },
  ]
  const rows = conversationRows(history)
  assert.deepEqual(rows.map(entry => entry.body), ['中断', '新的回复\n', '文件', 'report.md', '已归档', '另一个项目'])
  assert.equal(rows[1].state, 'final')
  assert.equal(rows[1].seq, 2)
  assert.equal(history[1].body, '新的')
  assert.equal(conversationRows([{ ...piece, outputGroup: 1 }, { ...piece, outputGroup: 2 }]).length, 2)
  assert.equal(conversationRows([{ ...piece, attempt: undefined }, { ...piece, attempt: undefined }]).length, 2)
})
