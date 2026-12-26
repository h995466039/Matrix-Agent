import test from 'node:test'
import assert from 'node:assert/strict'
import { extractGroupMentionIds } from '../src/studio/conversation/groupMentions.ts'

const members = [
  { profileId: 'b1', name: '评审 Bot' },
  { profileId: 'b2', name: '测试 Bot' },
  { profileId: 'b3', name: 'Bot' },
]

test('group mentions preserve mention order, dedupe and ignore plain @ signs', () => {
  assert.deepEqual(
    extractGroupMentionIds('@测试 Bot 请检查，然后 @评审 Bot 复核，@测试 Bot 再确认', members),
    ['b2', 'b1'],
  )
  assert.deepEqual(extractGroupMentionIds('@someone 你好', members), [])
  assert.deepEqual(extractGroupMentionIds('没有提及', members), [])
  assert.deepEqual(extractGroupMentionIds('', members), [])
})

test('group mentions prefer the longest member name and ignore ASCII case', () => {
  assert.deepEqual(extractGroupMentionIds('@bot 你好', members), ['b3'])
  assert.deepEqual(extractGroupMentionIds('@评审 bot 看一下', members), ['b1'])
})

test('group mention parser tolerates empty member lists and names', () => {
  assert.deepEqual(extractGroupMentionIds('@ anyone', []), [])
  assert.deepEqual(
    extractGroupMentionIds('@ 空名', [{ profileId: 'x', name: '   ' }]),
    [],
  )
})
